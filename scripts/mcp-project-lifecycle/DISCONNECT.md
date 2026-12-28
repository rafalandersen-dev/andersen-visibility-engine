# Owner disconnect during OAuth issuance

This is an isolated lifecycle experiment. Run `node scripts/mcp-project-lifecycle/exercise-disconnect.mjs` from the repository root with Node 22 or later and the existing dependencies. It creates a new in-memory PGlite database, loads the three repository migrations for OAuth tables, authorization requests and refresh rotation, then applies the experimental SQL to the empty fixture. The script closes the database even on failure. All identities and digest-shaped values are synthetic. URLs are comparison strings only.

**Keep the SQL outside the deployment pipeline.** It checks for a local PGlite or hosted disposable PostgreSQL fixture marker and empty OAuth tables before changing privileges. It deliberately removes direct service writes and use of the old refresh helper in the disposable database. Applying these permissions alone to a running app would break its current writer paths.

## What the proof checks

All four operations take a transaction lock by writing the same private row for one owner and registered client. An operation that waited for the lock sees the committed state before proceeding under PostgreSQL's default read-committed isolation. A disconnected pair keeps its row. There is no global lock across accounts.

| Operation  | State that must commit together                                                                                                                                                                                                                             |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Prepare    | Read the current generation for an eligible request. The service must bind this value to the exact request, owner and client it shows.                                                                                                                      |
| Approve    | Recheck the generation and request, claim it once, record the approved scope and insert a short-lived code.                                                                                                                                                 |
| Mint       | Recheck and claim an unspent code or rotate a live refresh token, then insert the successor with the original scope and audience. Reusing a rotated refresh token revokes only its matching family and returns failure normally so that revocation commits. |
| Disconnect | Rotate the generation, record a cutoff, consume every remaining authorization code and revoke every token and consent for that pair. This includes legacy codes without a consent receipt.                                                                  |

When issuance commits first, disconnect retires its output. When disconnect commits first, the earlier operation cannot mint anything. Pending OAuth requests have no owner. The cutoff rejects a request created at or before that owner's disconnect without cancelling it for another owner. A new authorization request and explicit approval are required to reconnect. Old codes and refresh tokens stay unusable after reconnection.

The harness starts a transaction, holds it after the first operation, submits the second operation, then releases the first transaction. It tests both orders for approval, code exchange and refresh without sleeps. Other checks cover permissions, replay, owner and client separation, expiry, an offline scope omission, and rollback after forced insert and disconnect errors. The test for refresh replay expects the entire affected family to be retired.

## Remaining work before a release

- PGlite queues operations on one connection. These barriers establish the two serialized outcomes. Run independent PostgreSQL sessions with lock waits, deadlocks, transaction retries and timeouts before relying on the locking design. Review the extra row writes, retained cutoff history, lock ordering and account deletion policy.
- The service supplies a trusted owner and client, validates the requested public scopes, binds the consent screen to its request, checks the verifier and supplies its S256 challenge, and generates the digests. This model limits new approvals to read scopes and optional offline access. No real credentials, owner authentication, browser flow, provider, API route or transport is exercised.
- All grant writers must participate. A production change needs coordinated handling for pending request creation, denial, token revocation, client suspension, audit and last-used updates, existing grant compatibility and rollback. Fixture setup creates pending requests under the database owner. The service can only read the four OAuth state tables and use the four lifecycle functions for this experiment.
- Require a trusted database clock for request creation and expiration. Generation checks protect a reviewed decision across disconnect. The timestamp cutoff additionally excludes older ownerless requests. Evaluate clock rollback and imported legacy data before rollout.
- This controls issuance and durable revocation only. A separate check must govern an MCP operation authorized before disconnect. It does not change project permissions, developer tokens, schedules or the running application.

## Hosted database test

The hosted PostgreSQL test uses a second empty database in its private cluster for the disconnect proof. Twelve cases require a real lock wait between independent sessions. They cover both arrival orders and both commit and rollback for approval, code exchange and refresh. Each case checks stored state and retries a stale operation after disconnect. A skipped run provides no contention evidence.
