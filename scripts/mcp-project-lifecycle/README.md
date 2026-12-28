# Single-project access lifecycle experiment

This is a disposable database model. It has no OAuth endpoints, token issuance, MCP tools or production access. Keep it outside the application and migration directory.

From the repository root, run `node scripts/mcp-project-lifecycle/exercise.mjs` with the existing local dependencies. Each run creates a fresh in-memory PGlite database and closes it. The fixture loads 14 repository SQL files, including the workspace entity table, the latest batch write routine, and the original OAuth tables. Supabase authentication, role signals, an owner cap exemption, a timestamp trigger helper and browser DML permissions are simulated. All rows are synthetic. Use `node scripts/mcp-project-lifecycle/exercise.mjs --records` to include the owner review experiment in [RECORDS.md](RECORDS.md). The standard test suite runs the extended set and checks its completion.

## What the tests establish

Only the service role gets the four entry points. Even that role has no direct access to either experiment table. The authenticated owner and registered client must come from the trusted service. The database binds a single-use selection to the owner, project, generation, request, client and fixed deadline. The model tests a ten-minute selection window and a 24-hour ceiling, both provisional. Denial and grant revocation are separate terminal transitions.

A foreign key that loses its parent leaves a permanent retirement marker for the watched key. Recreating that key cannot turn the marker back on. One experimental AFTER UPDATE trigger detects in-place changes that the key alone cannot see. A changed ID, name, business name or website disables future enrollment of the watched key. Even cosmetic edits to those fields have this consequence. Other project JSON changes require fresh consent. An unchanged save retains consent. No project columns, backfilled rows or legacy OAuth grants are added or changed by the design.

## Open release gates

- Case 15 demonstrates a hard limit. Earlier reuse of an untracked ID cannot be reconstructed. Surviving child rows have only a JSON project ID. The lifecycle result covers identity only and cannot authorize reading content, services or any project children.
- Display the actual project and expiry from the same database transaction that prepares the selection. Bind the real authenticated request, client, read scopes, audience and code issuance atomically. Recheck the live grant inside each refresh and data projection transaction. A successful boolean followed by a separate read leaves a race.
- PGlite serializes statements. The hosted GitHub test exercises 12 project races and 14 record races using disposable PostgreSQL sessions. Confirm execution on both jobs since the test skips when the binaries are unavailable. The record model checks for aliases of existing keys under READ COMMITTED. See RECORDS.md for limitations. Review trigger and FK lock impact, consent retention, handle limits, expiry policy, restoration after suspension, permanent key retirement, grants, audit and rollback. This experiment provides no production deployment evidence.

## Relationship to the read tools

The dispatcher tests use a synthetic service reader. A new project binding requires an owner, client, grant ID, project ID and explicit read scopes. It disables all write and proposal tools. Each permitted read asks a dedicated reader for the project. Without that reader it denies the call. Existing unbound grants still follow their original access rules. Existing account access has not been narrowed.

The SQL experiment does not implement that reader. Before enabling the option, establish provenance for child rows and verify active consent, grant, client, resource, exact scope and project identity in the transaction that reads the selected fields. Never compose an identity check with a later unrestricted workspace read. Deny missing or ambiguous bindings, token replay and project reuse. Exercise exchange, refresh, revocation, project deletion and simultaneous requests. Live trial and migration require separate review.


The synthetic reader receives the exact content ID for a single-item read. No production service supplies this reader. The optional record model tests a separate owner decision for each selected child. It never uses the presence of a project grant to infer ownership of unreviewed content. A live implementation also needs field-level review for nested data and cross-record joins. Never expose a full workspace or infer which import a project owns from array order.

## Disconnect during issuance

The separate [disconnect experiment](DISCONNECT.md) uses three real schema files in a disposable database with synthetic owners. It tests how an authorization decision, code exchange or refresh can be serialized with disconnect. It has no application caller and its privilege changes are safe only in that isolated fixture. It does not supply or replace a production migration.
