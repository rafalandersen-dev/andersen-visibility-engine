# Milo deployed source verification, 29 November 2026

Lovable inserted a single setting into the browser's Supabase client when it published PRs #215 and #216. The browser connects through Lovable's proxy. The setting preserves the original Supabase project's sign-in storage name across that change of hostname.

## Exact reconstruction

In the committed `src/integrations/supabase/client.ts`, append one ASCII space and the following text immediately after the opening brace on the existing `    auth: {` line. Substitute the public `project_id` from the same commit's `supabase/config.toml`. Preserve the comma and the original newline.

```ts
storageKey: "sb-<project_id>-auth-token",
```

Using the original Git objects, this single insertion reproduced the complete live fingerprint and all nine component fingerprints for each build.

| Release | Live build | Reconstructed and observed SHA-256 |
| --- | --- | --- |
| PR #215, `75dc9eb90235982044b83c9f1246b3375225be98` | `1795963724440` | `dd6e7f436de58416ff2f6e41aade92b4d9ec0f0934dd7494f01de2bad0225db7` |
| PR #216, `fc7cbba8ddab96e39b48ac02e57bea8021e8d415` | `1795967166541` | `300f5ba22ca936d7ad6011c2a877f9c28571734d634ce2f606cf1f9c21894e1c` |

Both builds had the same application source fingerprint, `b618509febd48ec81d6ea3661b410c045e5028d4c1931387021a0b10fc376516`. PR #216's live file records matched all 2,020 reconstructed inputs, including the modified client (`94d9e5f33ed04ae286e5a44c1b14a014f475f5acf84fdb6d8f3d7743684a9227`). The other 2,019 files matched Git directly.

## Corrective release

Milo now supplies the original session storage name itself when using the Lovable proxy. Direct Supabase connections and local development keep the SDK's hostname-based default. The existing preview storage broker, session persistence, automatic refresh and backend selection are preserved.

The release check reads the running server's build identity and its fingerprint-named file records, then compares them with the original Git objects for the specified commit. Run it after publication from the repository checkout.

```sh
bun scripts/verify-deployed-source.ts <full-merge-commit> https://milogrowth.com
```

Acceptance requires all file records, all nine components and the full raw fingerprint to match Git. The hosted build may omit Git revision metadata. The live outcome is recorded in the private go-live tracker.
