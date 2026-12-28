# Scheduled publication transition rehearsal

This is an isolated successor to the empty-queue experiment. Do not merge or deploy this branch. No script here belongs in automatic migrations. All tests use synthetic records. There is no live connector.

## Why split the transition

A scheduled publication needs the approved content version and destination from the moment the slot was booked. An approval saved later cannot tell us what an earlier booking meant. The original staging experiment therefore required an empty queue. This rehearsal tests whether new bookings can accumulate trustworthy evidence while old bookings continue under the existing rules.

| Phase                | Existing bookings                                                                                                                               | New bookings                                                         | Worker                                                                               |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Capture              | Preserve the queue, original claim response and existing send checks                                                                            | Store an immutable observation in a private table, outside the queue | Existing worker only                                                                 |
| Activation rehearsal | Refuse while any pending row lacks a matching observation, any observation is withdrawn, a publication is in flight or an attempt is unresolved | Require the binding to exist by commit                               | Stop old workers first. The replacement calls a separate service-only claim function |
| Rollback rehearsal   | Preserve queue and receipt rows                                                                                                                 | Discard the private experiment only                                  | Rollback after activation requires no active jobs or unresolved attempts             |

## Evidence and boundaries

- Capture requires a successful original booking RPC. Manual bookings match the returned ID. Automatic bookings require the original success result and match the unique active asset, owner, project and time under the same lock. No historical digest or preparation mode is inferred. A failed observation leaves a sticky error flag and prevents activation even after that slot leaves the queue.
- Old workers retain the original behavior during capture. Capture does not protect against content changing on an unbound booking. A read of the aggregate readiness view alone is insufficient. Verify both booking paths, any observation failures, the exact production role and API response shape, and a fresh schema cache in a disposable hosted environment before any release decision.
- Pausing the scheduler or leaving Autopilot withdraws earlier automatic admissions. An explicit booking remains subject to checks of live permission, approval, version and target. Deletion invalidates an in-flight binding. Re-creating the same ID cannot authorize the old claim.
- The replacement checks the original claim timestamp at full database precision when admitting evidence. It matches the same identity for each queue result and checks the status actually written. If a second worker gets a newer claim, the first cannot overwrite it. A connector request already admitted cannot be recalled.
- The service-only v2 endpoint is required for the replacement worker. There is no automatic fallback to the old claim function. Original version-only fixtures use a test adapter. The transition integration cases invoke the new SQL endpoint through the runner, using the service role in a disposable local database and a fake WordPress transport. Hosted HTTP, provider receipts and customer data are outside this test.
- The original queue still owns cancellation and rescheduling. Never clear or move pending production bookings to satisfy a test. Old bookings may take time to finish. A transition under contention must stop without partial installation. After enforcement, reversal with active protected work needs a separate plan.

## Automated coverage

Run `node_modules/.bin/vitest run scripts/scheduled-transition/transition.test.ts src/lib/scheduled-first-version.integration.test.ts src/lib/publish-cron.server.test.ts` from the checkout. The hosted-only PostgreSQL test in `src/lib/publication-send-holds-concurrency.test.ts` runs in the existing GitHub workflow. It uses a fresh database in a disposable Unix-socket cluster for the new transition, separate from the older tests. The PostgreSQL session test and the synthetic local tests do not establish hosted API compatibility.
