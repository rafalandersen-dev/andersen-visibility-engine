// Compares a clean Git commit (raw committed blobs, never the working tree) with the
// identity a deployment reports and with its hash-only source manifest.
//
//   bun scripts/verify-deployed-source.ts <commit> <app-version.json | https-url> [manifest.json | https-url] [--repo <path>]
//
// With an https origin/URL the manifest is fetched from its fingerprint-qualified path.
// Exit 0 only when everything matches; 1 on any mismatch; 2 on unusable input or data.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  manifestPath,
  observeSource,
  sourceInputs,
  type SourceManifest,
  type SourceObservation,
} from "../build/release-identity";

export interface Report {
  ok: boolean;
  lines: string[];
}
type Json = Record<string, unknown>;
const sha256 = /^[a-f0-9]{64}$/;
const isRecord = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const bad = (code: string): never => {
  throw new Error(code);
};

function parseComponents(value: unknown, code: string): Record<string, string | null> {
  if (!isRecord(value)) return bad(code);
  const keys = Object.keys(value).sort();
  if (keys.join("\0") !== [...sourceInputs].sort().join("\0")) return bad(code);
  for (const hash of Object.values(value))
    if (hash !== null && !(typeof hash === "string" && sha256.test(hash))) return bad(code);
  return value as Record<string, string | null>;
}

/** Validates the `source` of an /api/app-version response; null/unknown identity is rejected. */
export function parseAppVersion(body: unknown) {
  if (!isRecord(body) || !isRecord(body.source)) return bad("app_version_malformed");
  const source = body.source;
  if (source.algorithm !== "milo-source-v1") return bad("algorithm_unsupported");
  if (typeof source.fingerprint !== "string" || !sha256.test(source.fingerprint))
    return bad("fingerprint_unknown_or_malformed");
  const components = parseComponents(source.components, "components_unknown_or_malformed");
  const { revision, modified } = source;
  if (revision !== null && !(typeof revision === "string" && /^[a-f0-9]{40}$/.test(revision)))
    return bad("revision_malformed");
  if (modified !== null && typeof modified !== "boolean") return bad("modified_malformed");
  if ((revision === null) !== (modified === null)) return bad("git_metadata_inconsistent");
  return {
    fingerprint: source.fingerprint,
    components,
    revision: revision as string | null,
    modified: modified as boolean | null,
  };
}

export function parseManifest(body: unknown): SourceManifest {
  if (!isRecord(body) || body.schema !== "milo-source-manifest-v1")
    return bad("manifest_malformed");
  if (body.algorithm !== "milo-source-v1") return bad("algorithm_unsupported");
  if (typeof body.fingerprint !== "string" || !sha256.test(body.fingerprint))
    return bad("manifest_fingerprint_malformed");
  const components = parseComponents(body.components, "manifest_components_malformed");
  if (!Array.isArray(body.files) || body.files.length > 50_000)
    return bad("manifest_files_malformed");
  const seen = new Set<string>();
  for (const row of body.files) {
    if (!Array.isArray(row) || row.length !== 2) return bad("manifest_files_malformed");
    for (const hash of row)
      if (typeof hash !== "string" || !sha256.test(hash)) return bad("manifest_files_malformed");
    if (seen.has(row[0])) return bad("manifest_duplicate_path_id");
    seen.add(row[0]);
  }
  return {
    schema: body.schema,
    algorithm: body.algorithm,
    fingerprint: body.fingerprint,
    components,
    files: body.files as [string, string][],
  };
}

// Same exclusions as observeSource: such a name is never part of the observed source.
const isExcluded = (path: string) =>
  path
    .split("/")
    .some((name) => name.startsWith(".env") || name === "node_modules" || name === ".git");

/**
 * Observation of the committed tree only; uncommitted files and Git metadata never participate.
 *
 * The raw blobs are read straight from the object database (`ls-tree` + `cat-file`), never via
 * `git archive`: tracked or local (`info/attributes`) `export-ignore` / `export-subst` would
 * otherwise hide or rewrite committed source. Every blob is re-hashed against its Git object id.
 */
export function archiveObservation(
  repo: string,
  rev: string,
): { commit: string; observation: SourceObservation } {
  if (!rev || rev.startsWith("-")) return bad("commit_invalid");
  const run = (args: string[], input?: string) =>
    execFileSync("git", ["--no-replace-objects", "-C", repo, ...args], {
      input,
      maxBuffer: 1 << 30,
      timeout: 120_000,
      stdio: [input === undefined ? "ignore" : "pipe", "pipe", "ignore"],
    });
  let commit: string;
  try {
    commit = run(["rev-parse", "--verify", "--quiet", `${rev}^{commit}`])
      .toString()
      .trim();
  } catch {
    return bad("commit_not_found");
  }
  if (!/^[a-f0-9]{40}$/.test(commit)) return bad("commit_not_found");
  const dir = mkdtempSync(join(tmpdir(), "milo-source-"));
  try {
    const rows: { path: string; id: string }[] = [];
    const listing = run(["ls-tree", "-r", "-z", "--full-tree", commit, "--", ...sourceInputs]);
    const listingText = listing.toString("utf8");
    if (!Buffer.from(listingText).equals(listing)) return bad("source_identity_unreadable");
    for (const record of listingText.split("\0").filter(Boolean)) {
      const tab = record.indexOf("\t");
      const [mode, type, id] = record.slice(0, tab).split(" ");
      const path = record.slice(tab + 1);
      if (tab < 0 || !/^[a-f0-9]{40}$/.test(id ?? "")) return bad("source_identity_unreadable");
      if (isExcluded(path)) continue;
      if (mode === "120000") return bad("source_identity_symlink");
      if (type === "commit" || mode === "160000") return bad("source_identity_submodule");
      if (type !== "blob" || (mode !== "100644" && mode !== "100755"))
        return bad("source_identity_unreadable");
      if (path.split("/").some((name) => name === "" || name === "." || name === ".."))
        return bad("source_identity_unreadable");
      rows.push({ path, id });
    }
    if (
      !rows.some((row) => row.path === "package.json") ||
      !rows.some((row) => row.path.startsWith("src/"))
    )
      return bad("source_identity_incomplete");
    const blobs = run(["cat-file", "--batch"], rows.map((row) => `${row.id}\n`).join(""));
    let at = 0;
    for (const row of rows) {
      const eol = blobs.indexOf(0x0a, at);
      const [id, type, size]: (string | undefined)[] =
        eol < 0 ? [] : blobs.toString("latin1", at, eol).split(" ");
      const length = Number(size);
      if (id !== row.id || type !== "blob" || !Number.isSafeInteger(length))
        return bad("source_identity_unreadable");
      const data = blobs.subarray(eol + 1, eol + 1 + length);
      const actual = createHash("sha1").update(`blob ${length}\0`).update(data).digest("hex");
      if (data.byteLength !== length || actual !== row.id) return bad("source_identity_unreadable");
      at = eol + 1 + length + 1;
      try {
        mkdirSync(dirname(join(dir, row.path)), { recursive: true });
        // "wx": a case-folding collision must fail, not silently overwrite another file.
        writeFileSync(join(dir, row.path), data, { flag: "wx" });
      } catch {
        return bad("source_identity_path_conflict");
      }
    }
    return { commit, observation: observeSource(dir) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const groupOf = (name: string) => sourceInputs.find((n) => name === n || name.startsWith(`${n}/`));

export function compareDeployedSource(
  commit: string,
  expected: SourceObservation,
  appVersion: unknown,
  manifestBody: unknown,
): Report {
  const deployed = parseAppVersion(appVersion);
  const manifest = parseManifest(manifestBody);
  // The manifest must describe the very build the host reports; otherwise it is stale or foreign.
  if (
    manifest.fingerprint !== deployed.fingerprint ||
    sourceInputs.some((name) => manifest.components[name] !== deployed.components[name])
  )
    return bad("manifest_contradicts_app_version");
  const lines: string[] = [];
  let ok = true;
  const fail = (message: string) => {
    ok = false;
    lines.push(`FAIL ${message}`);
  };

  if (deployed.revision === null)
    lines.push("note: no Git metadata reported; comparing source only");
  else if (deployed.revision !== commit)
    fail(`reported revision ${deployed.revision} is not ${commit}`);
  if (deployed.modified === true) fail("deployment reports modified=true (not a clean release)");

  const rows = new Map(manifest.files);
  const wanted = new Map(expected.files.map((file) => [file.pathId, file]));
  const added = [...rows.keys()].filter((id) => !wanted.has(id));
  const missing = expected.files.filter((file) => !rows.has(file.pathId));
  const modified = expected.files.filter(
    (file) => rows.has(file.pathId) && rows.get(file.pathId) !== file.fileId,
  );
  const differing = missing.length + modified.length + added.length > 0;

  const sameTotal = deployed.fingerprint === expected.fingerprint;
  if (!sameTotal)
    fail(`fingerprint deployed ${deployed.fingerprint} != commit ${expected.fingerprint}`);
  if (sameTotal && differing) fail("contradiction: aggregate matches but per-file rows differ");
  if (!sameTotal && !differing) fail("contradiction: aggregate differs but per-file rows match");

  for (const name of sourceInputs) {
    const left = deployed.components[name] ?? null;
    const right = expected.components[name] ?? null;
    const known = [...missing, ...modified].some((file) => groupOf(file.name) === name);
    if (left !== right) {
      fail(`component ${name}: deployed ${left} != commit ${right}`);
      if (!known && added.length === 0)
        fail(`contradiction: component ${name} differs without file differences`);
    } else if (known) fail(`contradiction: component ${name} matches but its files differ`);
  }
  for (const id of added) fail(`added (opaque path id) ${id}`);
  for (const file of missing) fail(`missing ${file.name}`);
  for (const file of modified) fail(`modified ${file.name}`);

  lines.push(
    ok
      ? `PASS ${commit} matches deployed source ${deployed.fingerprint} (${expected.files.length} files)`
      : `FAIL deployed source does not match ${commit}`,
  );
  return { ok, lines };
}

async function load(location: string): Promise<unknown> {
  let text: string;
  if (/^https?:\/\//i.test(location)) {
    const url = new URL(location);
    if (url.protocol !== "https:") return bad("https_required");
    if (url.username || url.password) return bad("url_credentials_rejected");
    const response = await fetch(url, {
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) return bad(`http_${response.status}`);
    text = await response.text();
  } else {
    text = readFileSync(location, "utf8");
  }
  if (text.length > 2_000_000) return bad("artifact_too_large");
  try {
    return JSON.parse(text);
  } catch {
    return bad("json_malformed");
  }
}

async function main(argv: string[]): Promise<number> {
  const args = [...argv];
  const flag = args.indexOf("--repo");
  const repo = flag >= 0 ? (args.splice(flag, 2)[1] ?? ".") : ".";
  const [rev, appSource, manifestSource] = args;
  if (!rev || !appSource || args.length > 3) return bad("usage");
  let appLocation = appSource;
  const live = /^https:\/\//i.test(appSource);
  if (live && new URL(appSource).pathname === "/")
    appLocation = new URL("/api/app-version", appSource).href;
  const { commit, observation } = archiveObservation(repo, rev);
  const appVersion = await load(appLocation);
  let manifestLocation = manifestSource;
  if (!manifestLocation) {
    if (!live) return bad("manifest_required");
    // parseAppVersion guarantees a 64-hex fingerprint before it can reach a URL.
    manifestLocation = new URL(
      `/${manifestPath(parseAppVersion(appVersion).fingerprint)}`,
      appLocation,
    ).href;
  }
  const report = compareDeployedSource(
    commit,
    observation,
    appVersion,
    await load(manifestLocation),
  );
  console.log(report.lines.join("\n"));
  return report.ok ? 0 : 1;
}

if ((import.meta as { main?: boolean }).main) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error: unknown) => {
      // Only our own short codes are echoed; fs/network errors may carry paths or URLs.
      const message = error instanceof Error ? error.message : "";
      console.error(`verify-deployed-source: ${/^[a-z0-9_]+$/.test(message) ? message : "failed"}`);
      if (message === "usage")
        console.error(
          "usage: bun scripts/verify-deployed-source.ts <commit> <app-version.json|https-url> [manifest.json|https-url] [--repo <path>]",
        );
      process.exit(2);
    },
  );
}
