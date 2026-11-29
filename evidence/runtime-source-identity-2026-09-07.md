# Runtime source identity

September 7, 2026. R00/R24 application release verification; no public-audit Worker changes.

The existing `/api/app-version` exposed only a build timestamp. That helped detect a stale browser bundle but could not compare the deployed application with source. It now preserves `buildId` and adds `source` with:

- `fingerprint`: deterministic SHA-256 of sorted named application inputs, using the versioned `milo-source-v1` framing. Paths, lengths and bytes are included, so renamed files and dependency lock changes affect identity.
- `revision`: the actual checkout's 40-character Git HEAD when Git metadata is available, otherwise null. No commit is guessed from an unrelated environment variable or previous release record.
- `modified`: whether selected application inputs differ from that checkout, or null without Git metadata. A commit plus modified=true does not prove a clean source release.

Inputs cover src (including tests/declarations), public, build helpers, Vite/TypeScript config, package metadata and both existing lockfile formats. Runtime secrets/environment files, node_modules, Git internals, evidence and documentation are excluded. Symlinks and incomplete trees produce unknown identity rather than reading external paths or fabricating a fingerprint. This is a source-input identity, not an attestation of environment configuration, installed dependencies, external resources or database state.

The existing browser stale-bundle guard still compares buildId. Public response remains no-store. No filesystem or Git command runs on a production request: identity is baked during the build.

Validation on #69 baseline: 1,347 tests across 105 files, TypeScript, production build, focused lint and diff checks. Eight new tests cover source edits, renames, lock changes, secret/dependency/document exclusions, missing Git metadata, unsupported symlinks/incomplete sources and real clean/modified Git checkouts. Production comparison remains pending until this change is merged and published.

To compute the expected identity with Node 22+ on a verified checkout, run:

```sh
node --experimental-strip-types --input-type=module -e 'import {releaseIdentity} from "./build/release-identity.ts"; console.log(JSON.stringify(releaseIdentity()))'
```

After deployment, compare fingerprint and algorithm to the custom-domain response. Compare revision too when available, and reject a clean-release claim if modified=true. A null or mismatched fingerprint is unresolved evidence, not success. This check supplements authenticated journey, migration/configuration and provider acceptance; it cannot replace them.

## Adjacent release state

PR #69 is live: verified Lovable merge `2738d14495e26e31dba1282764f2ad3eda95607d`, deployment `f6936938-a888-494a-89ce-53113f9d3ffe`, domain build `1788784740863`. Its 15-minute private in-app scan is cron job 150; request 14400 scanned five accounts without failure. Four active alerts were observed; no email or publishing occurred.

PR #70 email migration `20260907170000` is now applied and recorded. A real SQL queue/dedupe/lease/prepare/unknown-outcome test was fully rolled back. Afterwards: zero opted-in accounts, zero queued digests, synthetic fixture absent; anon/authenticated cannot claim deliveries. This does not activate customer email. User authorized one test to rafi@anderseninnovations.com, but that address has no Milo auth account. Clarification about account-address migration versus transport-only acceptance is pending; no mail has been sent and the original verified-account condition has not been bypassed.

## Built-handler verification

The clean source commit `030f383b59326c2431ac508e8c09d8b144b46a87` built successfully with fingerprint `bb9b677171dbb9b965066592c2041aaa45e87e62b149df36872072a132339496`. Invoking the actual compiled Cloudflare-module fetch handler locally returned HTTP 200 with that exact fingerprint, revision and modified=false. This checks the baked server response, not only the helper function.

The generic `vite preview` command looked for a missing TanStack `dist/server/server.js` although this project produces a Nitro Cloudflare-module artifact. That preview was stopped; verification used the actual `.output/server/index.mjs` fetch export instead. No production runtime failure is inferred from the incompatible local preview command, and no protected journey is claimed.

## Byte-level comparison against a clean commit (added after PR #215)

Two component hashes cannot say which file differs when a managed, gitless build reports a fingerprint that differs from a clean archive. The client build now also emits `assets/milo-source-<full fingerprint>.json` (served from `.output/public` next to the ordinary static assets, outside every fingerprint input, never imported by client code, absent from `/api/app-version`). It is produced from the same single read of the inputs as the fingerprint and carries `schema`, `algorithm`, `fingerprint`, `components` and one row per file: `[sha256("milo-source-path-v1\0" + path), sha256("milo-source-file-v1\0" + path + "\0" + bytes)]`, in framing order (about 270 KB). It holds no file names, source, bare content hashes, environment values or Git details, and is not emitted for an incomplete or symlinked tree or for non-client environments. The `milo-source-v1` framing, exclusions, null semantics and `/api/app-version` response are unchanged. The artifact exists only for builds made after this change, and the hashes are guessable for known paths and contents, so it is an integrity aid, not a secret.

Operator check (Bun, from any checkout that contains the commit; uncommitted files are never read). The verifier reads the commit's raw blobs with `git ls-tree -r` and `git cat-file --batch`, re-hashes each against its Git object id, and does not use `git archive`, so tracked or local `export-ignore` / `export-subst` attributes cannot hide or rewrite committed source. Symlinks and submodules inside the inputs, unreadable objects, and path collisions fail closed; `.env*`, `node_modules` and `.git` names are skipped exactly as in the fingerprint (SHA-1, 40-digit repositories only):

```sh
bun scripts/verify-deployed-source.ts <commit> https://<custom-domain>          # fetches /api/app-version, then the manifest named by its fingerprint
bun scripts/verify-deployed-source.ts <commit> app-version.json manifest.json   # saved artifacts
# optional: --repo <path-to-checkout>
```

Exit 0 means the aggregate, every component and every file row match, and any reported revision equals the commit with modified=false. Exit 1 lists mismatching groups, modified and missing paths by name (from the commit) and added files only as opaque path IDs. Exit 2 means unusable input: null or malformed identity, unsupported algorithm, an unknown commit, or a manifest that does not match the reported fingerprint/components (stale or foreign). Aggregate/row contradictions fail too. Absent Git metadata (revision and modified both null) is accepted when the source matches. A pass proves source-input equality only, with the same limits stated above.
