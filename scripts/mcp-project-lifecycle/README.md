# Single-project access review

This branch is for isolated validation. No public route, production migration, provider change, or live credential is involved. Keep every SQL file in this directory out of the migration pipeline. The early fixture deliberately removes existing service privileges. The newer rehearsal separates credential storage. Neither version is a production migration.

## What an owner can review in the test

The owner must explicitly choose a project by name and ID, even when only one is available. The review screen identifies the signed-in account, project, requesting app, client ID, exact read permissions and two deadlines. The decision must arrive within ten minutes. The test grant expires within 24 hours, including offline access. These ceilings are provisional. The screen resets on a change of identity or request and accepts only a matching server receipt. Owner consent does not automatically include any child record.

A project grants access to its name and ID. Individual versions of content, opportunities and authority opportunities need separate decisions. The five supported tools are listed in [the projection contract](PROJECTION.md). They can return approved titles and, for one selected content item, its approved text. Readiness, analytics, services, audits, proposals, images and all writes and publishing are excluded. Existing account-wide connections are unchanged.

## From selection to read

1. The service prepares a single-use project selection against a pending request and registered client. The owner sees a subset of the review. The callback address and state stay on the server. The server verifies the owner, handle and version on the decision. [Binding design](BINDING.md) explains the transaction, code exchange and refresh flow.
2. The database tracks the original owner, project key and generation. Deletion or change of identity retires a watched key. Other changes to project data expire the decision. This policy may be too restrictive for real edits. Legacy content cannot establish its own origin from a reused project ID.
3. [Record approval](RECORDS.md) covers an exact version of a selected record, even when it predates the grant. It never asserts historical ownership. The [owner controls](OWNER.md) display only the fields the app could read. The decision names the ticket, without resending the record. A matching receipt enables withdrawal on the same screen. Revoking the entire grant retires its consent, code and tokens without affecting other grants for that app. Approved projections exclude open-ended JSON, unrelated fields and hidden records.
4. The unmounted Request handler accepts a project-only bearer with a domain-separated digest. It rejects a change of binding during a batch. The service resolves the bound access digest independently of the message. Each tool call checks its limit and writes an audit outcome with an allowlisted tool name. The projection rechecks identity, audience, scopes, consent, client, expiry, generation and record versions within the same transaction. An unavailable check or busy row withholds the result. A caller cannot switch to an unrestricted path.
5. [Disconnect](DISCONNECT.md) and issuance share an owner and client lock. A commit retires old credentials. A rollback preserves the prior state. The original model and its separate grants are used only by the earlier, isolated test suites.

## Rehearsing a separate credential store

[Side-by-side storage](ISOLATED.md) keeps existing OAuth data and grants intact. The new synthetic requests, single-use codes, consents and tokens have private stores. The two OAuth stores share a client registry. Both still depend on the same users and workspace. The fixture installs three triggers on the workspace entity table. The project resource is fixed to `https://milogrowth.com/api/mcp/project` in the test. There is no such live endpoint. The original connector retains its existing audience.

The service validates a registered callback, state, client, read scopes and PKCE. The owner approves a versioned review. Only the server handles the one-use return target. Its host must withhold the target from logs, cache, analytics and the review component. The [exchange transaction](EXCHANGE.md) derives the owner internally and returns the actual scope and expiration. Token replay can retire a refresh family. Recheck permissions for every request and every message. Failure must never dispatch to the older handler.

The historical consent and transport integration suite uses the new audience over the older disposable schema. Its tests are independent of the rollback rehearsal. The latter uses all seven SQL models plus a server-only return context and two owner listing functions. It installs and removes only its own disposable objects.

## Owner access and limits

[Saved decisions](MANAGE.md) remain available for withdrawal and grant revocation after navigation, even if the host pauses new approvals. The manager checks the signed-in identity, loads up to five grants or record decisions per page and asks for confirmation on an exact target. A confirmed change discards the old page. Losing a response requires a fresh read before another attempt. The list records decisions. It cannot certify current access.

The owner adapter expects a trusted host to supply authenticated context. It checks the origin, method and expected owner independently of the connector. A paused host will accept only listing, cancellation of pending record reviews, withdrawal and revocation. No caller-provided identity or project credential can replace the host session. This contract does not authenticate a browser by itself.

The request and exchange adapters reuse the existing hourly limits of 30 per source and 15 per client, with separate keys for each operation. Counters run before any transaction. Unavailable counters stop work. A lost audit acknowledgement after an operation leaves the outcome unconfirmed. Verify state before retrying. Logs use only operation and outcome. No integration test sends a credential or calls a provider.

## Verification

Run the following from the repository root with the locked dependencies.

- `node scripts/mcp-project-lifecycle/exercise.mjs --records` runs 28 synthetic project and record checks.
- `node scripts/mcp-project-lifecycle/exercise-disconnect.mjs` runs 15 synthetic issuance and disconnect checks.
- `npm test -- src/lib/project-access.integration.test.ts src/lib/project-request.test.ts src/components/ProjectAccessReview.test.ts src/components/ProjectAccessChooser.test.ts src/components/ProjectRecordReview.test.ts` exercises the service, consent component, dispatcher and in-memory database together. The integration suite loads 14 repository schema files followed by all six designs. All fixture data is synthetic.
- `node scripts/mcp-project-lifecycle/exercise-isolated.mjs` checks coexistence, refresh rotation, a blocked rollback and a clean teardown.
- `npm test -- src/lib/project-isolation.integration.test.ts src/lib/project-exchange.test.ts src/lib/project-endpoint.test.ts src/lib/project-management.test.ts src/components/ProjectAccessManager.test.ts` runs the authorization, exchange, request and owner services with synthetic credentials. One test follows the code through approval, exchange, limited reads, rotation and revocation.
- `npm test` also runs the hosted PostgreSQL test on supported GitHub runners. Five disposable databases cover 12 project cases, 14 record cases, 12 disconnect cases, 15 combined cases, 10 owner approval and revocation cases, and 10 separate-store exchange, refresh and disconnect cases. A sixth checks full installation and teardown in one session with existing credentials and workspace data. The in-memory test additionally holds a dependent view open to check that a failed removal preserves all owner controls. A skipped suite supplies no evidence of real contention. Verify both jobs and the exact commit.

## Before a live release

Connect the owner checks to actual authenticated middleware and server-side callback delivery. Implement project-specific discovery, operational limits, permanent counters and an audit sink. The current service uses injected dependencies. No web request can reach the new path.

Measure contention, retirements, orphan retention, simultaneous insertions and recovery after partial outages. Review authorization during suspension and account deletion. Plan, test and approve a compatible migration and rollback before any change to live grants. Keep the existing connector available throughout. The test configuration grants no permission to enable project writes.
