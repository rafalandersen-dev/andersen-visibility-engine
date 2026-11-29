import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { execFileSync } from "node:child_process";
export interface ReleaseIdentity {
  fingerprint: string | null;
  algorithm: "milo-source-v1";
  revision: string | null;
  modified: boolean | null;
  /** Fixed public input groups; hashes only, no file contents or environment. */
  components: Record<string, string | null> | null;
}
export interface SourceFile {
  /** Normalized, root-relative path. Never published; only its hash is. */
  name: string;
  pathId: string;
  fileId: string;
}
export interface SourceObservation {
  fingerprint: string;
  components: Record<string, string | null>;
  /** Sorted by name: the same order the aggregate framing consumes. */
  files: SourceFile[];
}
/** Standalone build artifact: hashes only, no file names, bytes, environment or Git details. */
export interface SourceManifest {
  schema: "milo-source-manifest-v1";
  algorithm: "milo-source-v1";
  fingerprint: string;
  components: Record<string, string | null>;
  /** [sha256(path), sha256(path + NUL + bytes)] rows, domain-separated, in framing order. */
  files: [string, string][];
}
// Deliberately excludes environment files, credentials, .git contents and dependencies.
// This identifies bundled application inputs; it cannot prove runtime configuration.
export const sourceInputs = [
  "src",
  "public",
  "build",
  "vite.config.ts",
  "tsconfig.json",
  "package.json",
  "package-lock.json",
  "bun.lock",
  "bunfig.toml",
] as const;
const inputs: readonly string[] = sourceInputs;
const excluded = (name: string) =>
  name.startsWith(".env") || name === "node_modules" || name === ".git";
const digest = (...parts: (string | Uint8Array)[]) => {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(part);
  return hash.digest("hex");
};
/** Static, immutable, fingerprint-qualified location inside the client build output. */
export const manifestPath = (fingerprint: string) => `assets/milo-source-${fingerprint}.json`;
/**
 * One pass over the selected inputs: every file is read exactly once and the
 * aggregate, per-group and per-file digests all come from those same bytes.
 */
export function observeSource(
  root: string,
  selected: readonly string[] = inputs,
): SourceObservation {
  const found: string[] = [];
  const walk = (path: string) => {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) throw new Error("source_identity_symlink");
    if (stat.isDirectory()) {
      for (const name of readdirSync(path).sort()) if (!excluded(name)) walk(join(path, name));
    } else if (stat.isFile()) found.push(path);
  };
  for (const name of selected) if (existsSync(join(root, name))) walk(join(root, name));
  if (!existsSync(join(root, "src")) || !existsSync(join(root, "package.json")))
    throw new Error("source_identity_incomplete");
  const entries = found
    .map((path) => ({ path, name: relative(root, path).split(sep).join("/") }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const framed = () => createHash("sha256").update("milo-source-v1\0");
  const total = framed();
  const groups = new Map(
    selected.filter((name) => existsSync(join(root, name))).map((name) => [name, framed()]),
  );
  const files: SourceFile[] = [];
  for (const entry of entries) {
    const data = readFileSync(entry.path);
    const group = groups.get(
      selected.find((n) => entry.name === n || entry.name.startsWith(`${n}/`))!,
    );
    for (const hash of group ? [total, group] : [total]) {
      hash.update(entry.name);
      hash.update("\0");
      hash.update(String(data.byteLength));
      hash.update("\0");
      hash.update(data);
      hash.update("\0");
    }
    files.push({
      name: entry.name,
      pathId: digest("milo-source-path-v1\0", entry.name),
      fileId: digest("milo-source-file-v1\0", entry.name, "\0", data),
    });
  }
  return {
    fingerprint: total.digest("hex"),
    components: Object.fromEntries(
      selected.map((name) => [name, groups.get(name)?.digest("hex") ?? null]),
    ),
    files,
  };
}
export function sourceFingerprint(root: string, selected: readonly string[] = inputs): string {
  return observeSource(root, selected).fingerprint;
}
export function releaseObservation(root = process.cwd()): {
  identity: ReleaseIdentity;
  manifest: SourceManifest | null;
} {
  const identity: ReleaseIdentity = {
    fingerprint: null,
    algorithm: "milo-source-v1",
    revision: null,
    modified: null,
    components: null,
  };
  let manifest: SourceManifest | null = null;
  try {
    const seen = observeSource(resolve(root));
    identity.fingerprint = seen.fingerprint;
    identity.components = seen.components;
    manifest = {
      schema: "milo-source-manifest-v1",
      algorithm: "milo-source-v1",
      fingerprint: seen.fingerprint,
      components: seen.components,
      files: seen.files.map((file) => [file.pathId, file.fileId]),
    };
  } catch {
    /* expose unknown, never fabricate an identity */
  }
  if (existsSync(join(root, ".git"))) {
    try {
      const options = {
        cwd: root,
        encoding: "utf8" as const,
        stdio: ["ignore", "pipe", "ignore"] as ["ignore", "pipe", "ignore"],
        timeout: 2000,
      };
      const revision = execFileSync("git", ["rev-parse", "HEAD"], options).trim();
      if (/^[a-f0-9]{40}$/.test(revision)) {
        identity.revision = revision;
        identity.modified =
          execFileSync(
            "git",
            ["status", "--porcelain", "--untracked-files=all", "--", ...inputs],
            options,
          ).trim().length > 0;
      }
    } catch {
      /* exported source archives may not carry Git metadata */
    }
  }
  return { identity, manifest };
}
export function releaseIdentity(root = process.cwd()): ReleaseIdentity {
  return releaseObservation(root).identity;
}
