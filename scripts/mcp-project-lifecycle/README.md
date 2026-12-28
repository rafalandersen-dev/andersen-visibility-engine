# Single-project access review

This branch is for isolated validation. No public route, production migration, provider change, or live credential is involved. Keep every SQL file in this directory out of the migration pipeline. The fixture deliberately removes existing service privileges and would interrupt the current application if copied to a live database.

## What an owner can review in the test

The owner must explicitly choose a project by name and ID, even when only one is available. The review screen identifies the signed-in account, project, requesting app, client ID, exact read permissions and two deadlines. The decision must arrive within ten minutes. The test grant expires within 24 hours, including offline access. These ceilings are provisional. The screen resets on a change of identity or request and accepts only a matching server receipt. Owner consent does not automatically include any child record.

A project grants access to its name and ID. Individual versions of content, opportunities and authority opportunities need separate decisions. The five supported tools are listed in [the projection contract](PROJECTION.md). They can return approved titles and, for one selected content item, its approved text. Readiness, analytics, services, audits, proposals, images and all writes and publishing are excluded. Existing account-wide connections are unchanged.

## From selection to read

1. The service prepares a single-use project selection against a pending request and registered client. The owner sees a subset of the review. The callback address and state stay on the server. The server verifies the owner, handle and version on the decision. [Binding design](BINDING.md) explains the transaction, code exchange and refresh flow.
2. The database tracks the original owner, project key and generation. Deletion or change of identity retires a watched key. Other changes to project data expire the decision. This policy may be too restrictive for real edits. Legacy content cannot establish its own origin from a reused project ID.
3. [Record approval](RECORDS.md) covers an exact version of a selected record, even when it predates the grant. It never asserts historical ownership. The [owner controls](OWNER.md) display only the fields the app could read. The decision names the ticket, without resending the record. A matching receipt enables withdrawal on the same screen. Revoking the entire grant retires its consent, code and tokens without affecting other grants for that app. Approved projections exclude open-ended JSON, unrelated fields and hidden records.
4. The unmounted Request handler accepts a project-only bearer with a domain-separated digest. It rejects a change of binding during a batch. The service resolves the bound access digest independently of the message. Each tool call checks its limit and writes an audit outcome with an allowlisted tool name. The projection rechecks identity, audience, scopes, consent, client, expiry, generation and record versions within the same transaction. An unavailable check or busy row withholds the result. A caller cannot switch to an unrestricted path.
5. [Disconnect](DISCONNECT.md) and issuance share an owner and client lock. A commit retires old credentials. A rollback preserves the prior state. The original model and its separate grants are used only by the earlier, isolated test suites.

## Verification

Run the following from the repository root with the locked dependencies.

- `node scripts/mcp-project-lifecycle/exercise.mjs --records` runs 28 synthetic project and record checks.
- `node scripts/mcp-project-lifecycle/exercise-disconnect.mjs` runs 15 synthetic issuance and disconnect checks.
- `npm test -- src/lib/project-access.integration.test.ts src/lib/project-request.test.ts src/components/ProjectAccessReview.test.ts src/components/ProjectAccessChooser.test.ts src/components/ProjectRecordReview.test.ts` exercises the service, consent component, dispatcher and in-memory database together. The integration suite loads 14 repository schema files followed by all six designs. All fixture data is synthetic.
- `npm test` also runs the hosted PostgreSQL test on supported GitHub runners. Its four disposable databases cover 12 project cases, 14 record cases, 12 disconnect cases, 15 combined cases and 10 owner approval, withdrawal and grant revocation cases. A skipped suite supplies no evidence of real contention. Verify both jobs and the exact commit.

## Before a live release

The owner still needs a way to reopen previously approved records and manage existing grants after navigating away. The credential channel must be isolated from existing bearer-token lookup, with no silent upgrade or fallback. The synthetic Request and issuer currently use the established MCP audience. A real integration needs dedicated credentials, a separately pinned audience across issuer, discovery and request verification, authenticated owner routes, a tested token and refresh endpoint, a reliable rate store and an audit sink. The current service uses injected dependencies. No web request can reach the new path.

Measure contention, retirements, orphan retention, simultaneous insertions and recovery after partial outages. Review authorization during suspension and account deletion. Plan, test and approve a compatible migration and rollback before any change to live grants. Keep the existing connector available throughout. The test configuration grants no permission to enable project writes.
