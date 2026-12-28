# Public Audit Worker — Deployment Runbook (Option A)

Deploys `workers/public-audit/` as the complete execution boundary for the free
AI visibility audit and routes `milogrowth.com/api/public-audit` to it.
The production build without a Turnstile site key serves the browser-only homepage copy checker.

Architecture: `docs/adr/ADR-0001-public-audit-boundary.md`
Safety contract: `docs/PUBLIC-AUDIT-SAFETY.md`

[Production checks](DECISION-LOG.md#public-scanner-release) · 28 December 2026 · **Public scanner live**

[Private verification and cutover plan](PUBLIC-AUDIT-RELEASE-REVIEW-2026-12-28.md)

[Previous review and verified rollback source](PUBLIC-AUDIT-RELEASE-REVIEW-2026-12-27.md)

## 0. Prerequisites

- Follow the release requirements under issue #43. Obtain separate approval for production.
- Verify the Cloudflare zone, the proxy status of both web records and the hosting provider's proxy configuration. DNS delegation alone cannot route requests to a Worker. Save a working copy-check build and record the web records, SSL mode, redirects and routes for rollback.
- Confirm the database can be restored. Keep authentication, checkout and normal pages in the preflight and rollback checks.
- Wrangler authenticated: `cd workers/public-audit && bunx wrangler login`.
- A Turnstile widget (Managed) with action `public_audit`, hostnames
  `milogrowth.com` and `www.milogrowth.com`.
- A paid Gemini API key (native `generateContent`, not the Lovable gateway).

## 1. Apply the database migrations

Run in order on the approved isolated database. Check for collisions before applying. The third migration replaces only the cache-completion function.

1. `supabase/migrations/20260727220000_public_audit_safety.sql`
2. `supabase/migrations/20260727223000_public_audit_fetch_budget.sql`
3. `workers/public-audit/migrations/20261227204000_public_audit_lease.sql`
4. `workers/public-audit/migrations/20261228001500_public_audit_retention.sql`

Verify three RLS tables and five functions executable only by the service role among API roles. Run `scripts/test-public-audit-lease.sql` on an isolated test database. It rolls back all claims. A missing budget RPC stops the audit. Provider failure after a successful budget claim uses the deterministic report.

### Cleanup and recovery

1. Confirm the target database, owner, row counts and recovery point. For a brand-new empty scanner, record zero rows and rehearse all four versioned migrations in a transaction ending in rollback before committing. This recovers the empty schema only. Never treat this as a backup of an active database.
2. Run `scripts/test-public-audit-retention.sql` on empty isolated staging only. It tests expiry, lease handling, rate limits, UTC dates and access, then rolls back.
3. With approval for deletion, enable `pg_cron` and run `scripts/schedule-public-audit-retention.sql` as the migration owner on each isolated scanner database. The fourth migration alone schedules nothing. Keep new scanner migrations in the Worker folder so the main application cannot pick them up automatically. Check for one active job at minute 46 each hour. The Worker has no maintenance grants.
4. After the first run, run `scripts/verify-public-audit-retention.sql`. Require both flags true, a recent completion time and all four counts zero. Investigate missed runs, conflicting jobs, overdue rows or unexpected privileges before accepting traffic. Cache reads expire at 24 hours. The next successful sweep removes expired reports, abandoned leases, rate events aged at least one hour and daily counts older than the last 30 UTC dates. Locked rows wait for another pass.
5. On recovery, keep the scanner unavailable and serve the copy checker. Restore a verified business backup if data exists. Recheck privileges, counters and expired rows before reconnecting. Never reset a live budget by rebuilding empty tables. If today's counts cannot be verified, keep provider calls off through the next UTC reset and confirm the monthly cap separately. Rotate compromised secrets. Check the scheduled job after restoring and confirm notices before traffic.

The scanner runs only in an isolated project. Never apply the scanner migration chain or enable its job on the main application database.

## 2. Worker secrets

Before using any command that can create a Worker version, confirm the approved target is the isolated production scanner and has no traffic. Verify each binding by name and presence only. Keep the staging credentials revoked. Run from `workers/public-audit/` after authorization.

```
bunx wrangler secret put SUPABASE_URL
bunx wrangler secret put SUPABASE_SERVICE_ROLE_KEY
bunx wrangler secret put PUBLIC_AUDIT_IP_SALT      # >= 24 random chars
bunx wrangler secret put TURNSTILE_SECRET_KEY
bunx wrangler secret put GEMINI_API_KEY
```

Non-secret vars (`PUBLIC_AUDIT_ALLOWED_HOSTS`, `PUBLIC_AUDIT_ALLOWED_ORIGINS`)
are already committed in `wrangler.jsonc`. Optional override:
`PUBLIC_AUDIT_AI_MODEL` (bounded Gemini model id; default
`gemini-3.1-flash-lite`).

Never configure these values in Lovable — they belong to the Worker only.

## 3. Verify, then deploy

```
cd workers/public-audit
bun install
bun run typecheck && bun run test
bun run build            # dry run, production allowlists only
bun run build:staging    # dry run, empty staging values and no routes
```

The two builds inherit the same pinned compatibility date, `2026-06-16`, without extra flags. Check the effective date in Cloudflare as well. Run the app's `src/lib/public-audit-boundary.test.ts` before any change to the date or flags. Repeat runtime verification for any change to the deployed bundle or runtime settings.

The committed config carries the production routes
(`milogrowth.com/api/public-audit`, `www.milogrowth.com/api/public-audit`),
so a production deploy creates them. Verify the approved SHA, compatibility date, both dry runs and independent review before any release. Only after explicit production approval run `bunx wrangler deploy --config ./wrangler.jsonc --env=""` from the Worker directory. Keep public previews, invocation logs and traces disabled.

## 4. App-side configuration

The reviewed production build supplies one public value through Vite’s `.env.production`. The same-origin endpoint requires no override.

- `VITE_TURNSTILE_SITE_KEY` — the Turnstile **site** key. Without it the production page shows the copy checker.
- `VITE_PUBLIC_AUDIT_API_URL` — leave unset; the same-origin
  `/api/public-audit` path is the default.

Verify the built assets include the public identifier and do not contain server credentials. Publish only after both deployed routes return the expected response to the empty JSON check. The copy-only rollback is a forward commit removing the single public setting from `.env.production`, with no other site-key override, followed by a republish. An empty build environment override also takes priority. Do not rewrite history.

## 5. Post-deploy verification

1. Before enabling the site key, confirm a same-origin POST with an empty JSON object returns a bounded 400 JSON error on each served host. Check canonical redirects separately.
2. Load `/free-ai-visibility-audit` and confirm Run activates after a successful check. Test that an unavailable bot check offers retry and the copy checker.
3. Use an approved synthetic site. Confirm one provider request, a generated result with eight explained scores, and the recomputed total. Incomplete data or provider timeouts must return the approximate fallback.
4. Re-run the same URL within 24h → served from cache, no extra AI claim.
5. Confirm the sixth attempt within the rolling hour is refused during protected staging.
6. Check Worker logs: only event type, result class, duration and a 12-char
   salted client key prefix. No raw IPs, URLs with query strings, HTML or
   tokens.

## 6. After it is live

- Record the verified scanner status, deployed SHA and date in the G1 row of
  `product/LAUNCH_READINESS.md`. Keep the broader launch decision separate.
- Update the status header of `docs/PUBLIC-AUDIT-SAFETY.md`.
- Record the release in `docs/DECISION-LOG.md`.

## Rollback

1. Stop the scanner by detaching both audit routes. Keep the Worker and database intact for diagnosis.
2. Restore the verified copy-check build without `VITE_TURNSTILE_SITE_KEY`. Route removal alone leaves the scanner visible. Restore any changed proxy and TLS configuration to the recorded baseline.
3. Check both HTTPS hosts, homepage, sign-in, audit page and checkout entry without initiating payment. Confirm the copy checker works without an API call and scanner counters stop.
4. Disconnect affected credentials, keep redacted evidence and require a fresh release decision.

## Integration record

Codex integrated the provider response validation, bounded dependency calls, lease ownership check, production logging settings and bot-check recovery for the Sprint 1 verification. Codex also aligned the runtime date with the private test and added a regression check as a release integration change. Codex integrated the scanner retention checks and the corresponding service notices. Codex also isolated the scanner-only SQL from the app migration chain, added a replay test and aligned conditional payment wording across service pages. This document describes the candidate. A successful dry run does not deploy it.
