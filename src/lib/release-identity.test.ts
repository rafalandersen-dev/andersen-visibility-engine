import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  cpSync,
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  renameSync,
  symlinkSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import {
  manifestPath,
  observeSource,
  releaseIdentity,
  releaseObservation,
  sourceFingerprint,
} from "../../build/release-identity";
import {
  archiveObservation,
  compareDeployedSource,
  parseAppVersion,
} from "../../scripts/verify-deployed-source";
let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "milo-identity-"));
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "package.json"), '{"name":"fixture"}');
  writeFileSync(join(root, "src", "app.ts"), "export const answer=42;");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
describe("release identity", () => {
  it("produces stable fingerprints without inventing a commit for exported sources", () => {
    const one = releaseIdentity(root);
    expect(one.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(releaseIdentity(root)).toEqual(one);
    expect(one.revision).toBeNull();
    expect(one.modified).toBeNull();
  });
  it("locates changed input groups without disclosing their contents", () => {
    const before = releaseIdentity(root);
    writeFileSync(join(root, "package-lock.json"), '{"version":2}');
    const after = releaseIdentity(root);
    expect(after.components?.src).toBe(before.components?.src);
    expect(before.components?.["package-lock.json"]).toBeNull();
    expect(after.components?.["package-lock.json"]).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(after)).not.toContain('"version"');
    writeFileSync(join(root, "src", ".env.local"), "PRIVATE=test-fixture");
    expect(releaseIdentity(root).components).toEqual(after.components);
    expect(Object.keys(after.components!)).not.toContain(".env.local");
  });
  it("detects changed bundled source", () => {
    const before = sourceFingerprint(root);
    writeFileSync(join(root, "src", "app.ts"), "export const answer=43;");
    expect(sourceFingerprint(root)).not.toBe(before);
  });
  it("detects file renames even when their content is unchanged", () => {
    const before = sourceFingerprint(root);
    renameSync(join(root, "src", "app.ts"), join(root, "src", "other.ts"));
    expect(sourceFingerprint(root)).not.toBe(before);
  });
  it("includes lockfile changes", () => {
    const before = sourceFingerprint(root);
    writeFileSync(join(root, "package-lock.json"), '{"version":2}');
    expect(sourceFingerprint(root)).not.toBe(before);
  });
  it("ignores credentials/environment, dependency trees and evidence documents", () => {
    const before = sourceFingerprint(root);
    writeFileSync(join(root, ".env"), "PRIVATE=test-fixture");
    writeFileSync(join(root, "src", ".env.local"), "PRIVATE=other-test-fixture");
    mkdirSync(join(root, "node_modules"));
    writeFileSync(join(root, "node_modules", "example"), "ignored");
    mkdirSync(join(root, "evidence"));
    writeFileSync(join(root, "evidence", "report.md"), "notes");
    expect(sourceFingerprint(root)).toBe(before);
  });
  it("refuses to fingerprint symlinks outside the input tree", () => {
    symlinkSync(join(root, "package.json"), join(root, "src", "linked"));
    expect(() => sourceFingerprint(root)).toThrow("source_identity_symlink");
    expect(releaseIdentity(root).fingerprint).toBeNull();
  });
  it("does not provide a false identity for an incomplete checkout", () => {
    rmSync(join(root, "package.json"));
    expect(releaseIdentity(root).fingerprint).toBeNull();
  });
  it("reports a real commit and marks changed application inputs separately", () => {
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: root, stdio: "pipe", encoding: "utf8" });
    git("init", "--quiet");
    git("config", "user.email", "fixture@example.test");
    git("config", "user.name", "Fixture");
    git("config", "commit.gpgsign", "false");
    git("config", "core.hooksPath", "/dev/null");
    git("add", ".");
    git("commit", "-m", "fixture");
    const clean = releaseIdentity(root);
    expect(clean.revision).toBe(git("rev-parse", "HEAD").trim());
    expect(clean.modified).toBe(false);
    writeFileSync(join(root, "src", "app.ts"), "modified");
    expect(releaseIdentity(root)).toMatchObject({ revision: clean.revision, modified: true });
  });
});

const sha = (...parts: (string | Buffer)[]) => {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(part);
  return hash.digest("hex");
};
// Independent restatement of the milo-source-v1 framing, so a change to it fails here.
const frame = (files: [string, string][]) =>
  sha(
    "milo-source-v1\0",
    ...files.flatMap(([name, data]) => [
      name,
      "\0",
      String(Buffer.byteLength(data)),
      "\0",
      data,
      "\0",
    ]),
  );
const PACKAGE: [string, string] = ["package.json", '{"name":"fixture"}'];
const APP: [string, string] = ["src/app.ts", "export const answer=42;"];

describe("source manifest", () => {
  it("leaves the milo-source-v1 aggregate and component framing unchanged", () => {
    const seen = observeSource(root);
    expect(seen.fingerprint).toBe(frame([PACKAGE, APP]));
    expect(sourceFingerprint(root)).toBe(seen.fingerprint);
    expect(seen.components.src).toBe(frame([APP]));
    expect(seen.components["package.json"]).toBe(frame([PACKAGE]));
    expect(seen.components["bun.lock"]).toBeNull();
    expect(releaseIdentity(root)).toEqual({
      fingerprint: seen.fingerprint,
      algorithm: "milo-source-v1",
      revision: null,
      modified: null,
      components: seen.components,
    });
  });

  it("publishes only domain-separated hashes of the same observation", () => {
    const { identity, manifest } = releaseObservation(root);
    expect(manifest).toEqual({
      schema: "milo-source-manifest-v1",
      algorithm: identity.algorithm,
      fingerprint: identity.fingerprint,
      components: identity.components,
      files: [PACKAGE, APP].map(([name, data]) => [
        sha("milo-source-path-v1\0", name),
        sha("milo-source-file-v1\0", name, "\0", data),
      ]),
    });
    expect(manifestPath(identity.fingerprint!)).toBe(
      `assets/milo-source-${identity.fingerprint}.json`,
    );
    // The outer component map retains the existing public group names.
    const text = JSON.stringify(manifest!.files);
    for (const secret of ["app.ts", "package.json", "answer", "fixture", ".env", root])
      expect(text).not.toContain(secret);
    // Neither a bare content hash nor a bare path hash is exposed.
    expect(text).not.toContain(sha(APP[1]));
    expect(text).not.toContain(sha(APP[0]));
    expect(JSON.stringify(identity)).not.toContain(manifest!.files[0][0]);
  });

  it("ignores a credentials symlink but refuses a symlink inside the inputs", () => {
    const before = releaseObservation(root);
    symlinkSync(join(root, "package.json"), join(root, "src", ".env.local"));
    expect(releaseObservation(root)).toEqual(before);
    symlinkSync(join(root, "package.json"), join(root, "src", "linked"));
    expect(releaseObservation(root).manifest).toBeNull();
    expect(releaseObservation(root).identity.fingerprint).toBeNull();
  });

  it("emits no manifest for an incomplete tree", () => {
    rmSync(join(root, "package.json"));
    expect(releaseObservation(root).manifest).toBeNull();
  });
});

describe("deployed source verification", () => {
  const scratch: string[] = [];
  afterEach(() => {
    for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const git = (dir: string, ...args: string[]) =>
    execFileSync("git", args, { cwd: dir, stdio: "pipe", encoding: "utf8" });
  /** A committed copy of the fixture; returns the repository and its commit. */
  const committedCopy = (edit: (dir: string) => void = () => {}) => {
    const repo = mkdtempSync(join(tmpdir(), "milo-repo-"));
    scratch.push(repo);
    cpSync(root, repo, { recursive: true });
    edit(repo);
    git(repo, "init", "--quiet");
    git(repo, "config", "user.email", "fixture@example.test");
    git(repo, "config", "user.name", "Fixture");
    git(repo, "config", "commit.gpgsign", "false");
    git(repo, "config", "core.hooksPath", "/dev/null");
    git(repo, "add", "-f", ".");
    git(repo, "commit", "-m", "fixture");
    return { repo, commit: git(repo, "rev-parse", "HEAD").trim() };
  };
  const reported = (dir: string) => {
    const { identity, manifest } = releaseObservation(dir);
    return { body: { buildId: "1", source: identity }, manifest };
  };

  it("passes for a matching source with or without Git metadata", () => {
    const { repo, commit } = committedCopy();
    const archived = archiveObservation(repo, "HEAD");
    expect(archived.commit).toBe(commit);
    const bare = reported(root);
    expect(
      compareDeployedSource(commit, archived.observation, bare.body, bare.manifest),
    ).toMatchObject({
      ok: true,
    });
    const withGit = reported(repo);
    expect(withGit.body.source.revision).toBe(commit);
    expect(
      compareDeployedSource(commit, archived.observation, withGit.body, withGit.manifest).ok,
    ).toBe(true);
  });

  it("checks the reported revision and modified flag when present", () => {
    const { repo, commit } = committedCopy();
    const { observation } = archiveObservation(repo, commit);
    const { body, manifest } = reported(repo);
    const wrong = { ...body, source: { ...body.source, revision: "a".repeat(40) } };
    expect(compareDeployedSource(commit, observation, wrong, manifest).ok).toBe(false);
    const dirty = { ...body, source: { ...body.source, modified: true } };
    const report = compareDeployedSource(commit, observation, dirty, manifest);
    expect(report.ok).toBe(false);
    expect(report.lines.join("\n")).toContain("modified=true");
  });

  it("names modified/missing paths and lists added files only as opaque ids", () => {
    const { repo, commit } = committedCopy((dir) =>
      writeFileSync(join(dir, "src", "gone.ts"), "gone"),
    );
    writeFileSync(join(root, "src", "app.ts"), "export const answer=0;");
    writeFileSync(join(root, "src", "extra.ts"), "extra");
    const { observation } = archiveObservation(repo, commit);
    const { body, manifest } = reported(root);
    const report = compareDeployedSource(commit, observation, body, manifest);
    const text = report.lines.join("\n");
    expect(report.ok).toBe(false);
    expect(text).toContain("modified src/app.ts");
    expect(text).toContain("missing src/gone.ts");
    expect(text).toContain(
      `added (opaque path id) ${sha("milo-source-path-v1\0", "src/extra.ts")}`,
    );
    expect(text).not.toContain("extra.ts");
    expect(text).toContain("component src:");
    expect(text).not.toContain("component package.json");
  });

  it("rejects null, malformed, stale or foreign data instead of comparing it", () => {
    const { repo, commit } = committedCopy();
    const { observation } = archiveObservation(repo, commit);
    const { body, manifest } = reported(root);
    const broken = releaseObservation(join(root, "missing"));
    expect(() => parseAppVersion({ buildId: "1", source: broken.identity })).toThrow(
      "fingerprint_unknown_or_malformed",
    );
    expect(() => parseAppVersion({ source: { ...body.source, components: null } })).toThrow(
      "components_unknown_or_malformed",
    );
    expect(() => parseAppVersion({ source: { ...body.source, algorithm: "v2" } })).toThrow(
      "algorithm_unsupported",
    );
    expect(() =>
      parseAppVersion({ source: { ...body.source, revision: "abc", modified: false } }),
    ).toThrow("revision_malformed");
    expect(() => parseAppVersion({ source: { ...body.source, revision: "a".repeat(40) } })).toThrow(
      "git_metadata_inconsistent",
    );
    expect(() => compareDeployedSource(commit, observation, body, null)).toThrow(
      "manifest_malformed",
    );
    expect(() =>
      compareDeployedSource(commit, observation, body, { ...manifest!, files: [["x", "y"]] }),
    ).toThrow("manifest_files_malformed");
    expect(() =>
      compareDeployedSource(commit, observation, body, {
        ...manifest!,
        files: [manifest!.files[0], manifest!.files[0]],
      }),
    ).toThrow("manifest_duplicate_path_id");
    writeFileSync(join(root, "src", "app.ts"), "export const answer=1;");
    const stale = reported(root);
    expect(() => compareDeployedSource(commit, observation, body, stale.manifest)).toThrow(
      "manifest_contradicts_app_version",
    );
  });

  it("fails when the aggregate and the per-file rows contradict each other", () => {
    const { repo, commit } = committedCopy();
    const { observation } = archiveObservation(repo, commit);
    writeFileSync(join(root, "src", "app.ts"), "export const answer=1;");
    const { body, manifest } = reported(root);
    const forged = { ...manifest!, files: observation.files.map((f) => [f.pathId, f.fileId]) };
    const report = compareDeployedSource(commit, observation, body, forged);
    expect(report.ok).toBe(false);
    expect(report.lines.join("\n")).toContain("aggregate differs but per-file rows match");
    const mirrored = reported(repo);
    const rows = { ...mirrored.manifest!, files: [...mirrored.manifest!.files] };
    rows.files[1] = [rows.files[1][0], "0".repeat(64)];
    expect(
      compareDeployedSource(commit, observation, mirrored.body, rows).lines.join("\n"),
    ).toContain("aggregate matches but per-file rows differ");
  });

  it("archives only committed content", () => {
    const { repo, commit } = committedCopy((dir) =>
      writeFileSync(join(dir, ".env"), "PRIVATE=test"),
    );
    const committed = archiveObservation(repo, commit).observation.fingerprint;
    expect(committed).toBe(sourceFingerprint(root));
    writeFileSync(join(repo, "src", "app.ts"), "uncommitted");
    writeFileSync(join(repo, "src", "untracked.ts"), "untracked");
    expect(archiveObservation(repo, "HEAD").observation.fingerprint).toBe(committed);
    expect(() => archiveObservation(repo, "does-not-exist")).toThrow("commit_not_found");
    expect(() => archiveObservation(repo, "--output=x")).toThrow("commit_invalid");
  });

  it("rejects a commit that contains a symlink in the inputs", () => {
    const { repo } = committedCopy((dir) =>
      symlinkSync("../package.json", join(dir, "src", "linked")),
    );
    expect(() => archiveObservation(repo, "HEAD")).toThrow("source_identity_symlink");
  });
});
