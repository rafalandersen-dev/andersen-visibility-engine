# Milo public scanner release review

27 December 2026 · Andersen Innovations · [Issue #43](https://github.com/rafalandersen-dev/andersen-visibility-engine/issues/43)

**Decision — hold production activation.** Keep the browser-only homepage copy checker available. The runtime mismatch is resolved. No production deployment, route change, database migration or payment was made during this review.

## Release identity

| Component | Evidence |
| --- | --- |
| Public site | The fingerprint at `/api/app-version` matches the 2,099 app inputs from `15144cffef6869d865a80522afb9972f01f8d00e`. Rebuilding locally without a site key reproduced `bb93864387c662a6517b339d59c15314faf03aa6a53e78abf7848f74f4804cf2`. This identifies source inputs. Preserve the hosted deployment and environment separately. |
| Main | `07effa74cca3875b1a0b3d1c0bc20f358d3a2d6b`. Differences from the matched public revision are the staging guide, a boundary test and the Worker configuration. Lovable reports unpublished changes. |
| Private test | Worker source at `d8e24da0214e52badf371020224fb9b8c918d4e3`. Both Wrangler dry runs at the corrected date reproduced the 408,780-byte staging JavaScript, SHA-256 `b9efd9bcd6b77978afba20e8679b8e009562f6eb50e110e856e83e6e90ab06cf`. |
| Review update | Codex aligned the inherited Worker date with Cloudflare's verified `2026-06-16` setting and added a regression check for the date and flags. No change to the Worker implementation, application behavior or SQL relative to the private test. The candidate app input fingerprint including the new test is `a077f6cf9d295af554eb26273dd1c8bc4a27247917f9b8014661073e9512c436`. |

Use the exact reviewed branch commit and compare the deployable tree again before release. A source fingerprint excludes runtime secrets and hosting settings. The Worker has its own configuration and bundle check.

## Verification

- **Private run.** The first form submission stopped at an expired Access session. A fresh ledger check showed zero requests and zero claims. After sign-in, one synthetic audit completed in 4,536 ms. The Worker reported `generated`, the provider daily count rose by one, and storage recorded one request, one fetch, one AI claim and one report. Eight category explanations were present. The weighted result for the placeholder website was 1/100. The cache RPC returned the same report with a 24-hour lifetime. No second paid scan was run.
- **Shutdown.** Both staging URLs stopped serving the Worker. All nine runtime settings were removed. The temporary keys and widget were revoked or deleted. The three synthetic rows were cleared. Three protected tables and five private functions remained. Access restrictions stayed in place.
- **Offline checks.** Worker type checking and 84 tests passed. Wrangler 4.114.0 dry runs produced identical bundles. With external network disabled, workerd 2026-07-22 using the June 16 date passed 43 scenarios and five timeout checks. The production client was also paired with the bundle in memory for both exact origins. The checks covered a generated result, repeat cache hit, proof replay rejection, incomplete output fallback, empty input, absent staging UI and HTML in place of the API.
- **Application.** Type checking, changed-test lint and formatting, a local production build and 452 tests in 11 focused files passed. These include client, copy checker, homepage and simulated Stripe lifecycle tests. Local builds used installed dependencies and verified source files. Build warnings included existing server function deprecations and chunk sizes. This was a targeted test run.
- **Database.** All three migrations were applied twice in memory. Role access, fifth and sixth requests, 50th and 51st daily claims, lease takeover, duplicate completions, expiry and rollback passed. The new in-memory checks were serial. The earlier overlapping transaction checks used isolated staging.
- **Public checks.** Both HTTPS hosts reached the primary site. The copy checker accepted synthetic text, returned recommendations and cleared the input. Pricing and signed-in billing loaded. The business tester was shown test checkout, consistent with the server's tester allowlist. No paid checkout, webhook, entitlement or fresh sign-in was exercised.

## Required before exposure

| Area | Finding and next check |
| --- | --- |
| Domains | Both web A records match Lovable and are DNS-only. Cloudflare shows Full TLS and no Worker routes. Lovable lists the primary domain including www and a separate active notification sender. Its existing settings show no proxy CNAME. Obtain the project-specific proxy target or a supported in-place conversion procedure before changing either record. Preserve all mail records. |
| Data | The app database has zero scanner tables and functions. Confirm an isolated production store and recovery procedure. Apply the three migrations in [runbook](PUBLIC-AUDIT-DEPLOY-RUNBOOK.md) order only after authorization. Check permissions and a restore rehearsal. Never use the staging database or its credentials. |
| Access and costs | The business account showed only the staging scanner Worker and no production widget. Verify a dedicated production Worker, managed Turnstile for both web hosts and the `public_audit` action, and the five secret names in the [safety contract](PUBLIC-AUDIT-SAFETY.md). Document the production Gemini allocation within the existing monthly ceiling. The 50-per-day limit counts claims and cannot enforce a currency budget. Keep auto-reload off. |
| Retention and transparency | Cache reads stop at 24 hours. Physical deletion is separate. Approve a schedule covering reports, abandoned leases, rate events, counters and logs. Verify deletion and monitoring. Resolve published privacy placeholders, add Cloudflare and Turnstile data handling, and correct the payment provider entry that still describes billing as inactive. |
| Release control | Name the release and rollback operator, confirm the prior hosted build is recoverable, record the exact web records and redirects privately, and obtain the product owner's approval for the final commit, window, scope and spend. No other launch gate is cleared by this review. |

## Staged activation and rollback

1. After approval, keep the copy checker active while validating proxy, TLS, redirects and normal navigation. Verify no impact on auth, billing or email. Stop and restore prior settings on any regression.
2. Expose only the two exact API paths from the runbook. Leave public Worker previews and the staging harness disabled. Check a bounded JSON 400 on both served origins without an Access redirect. The production client omits cookies and rejects redirects.
3. Enable only the public Turnstile site key in the UI when those checks pass. Leave the endpoint override unset. Verify the real browser flow, a repeat with a fresh proof and no second provider claim, failure recovery, redacted logs and counters. Use an approved synthetic target within the agreed limit.
4. On failure, detach both routes, restore the previous copy-check build and original DNS, TLS and redirect settings, and recheck both hosts, sign-in, copy check and billing. Verify counters stop. Leave the database intact for diagnosis.

References include [Cloudflare compatibility dates](https://developers.cloudflare.com/workers/configuration/compatibility-dates/), [Cloudflare route prerequisites](https://developers.cloudflare.com/workers/configuration/routing/routes/) and [Lovable's proxy connection guidance](https://docs.lovable.dev/changelog).
