# Owner-reviewed record access experiment

Run `node scripts/mcp-project-lifecycle/exercise.mjs --records` from the repository root. This option extends the in-memory test with synthetic records. The original command continues to test the identity-only design. Neither command connects to a customer database.

A surviving record with the same project ID may come from an older project. This design makes no claim about that history. It models the owner's explicit decision to make a named version available to a named client now. Every record starts private. Knowing a project ID or an asset ID conveys no permission.

## Four operations in the disposable database

| Operation        | Boundary                                                                                                                                                                                   |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `preview_record` | Owner chooses a collection and one exact key. Return a short-lived ticket, project, client, scope, deadlines and the exact fields to be shared. No listings or automatic approvals.        |
| `decide_record`  | Owner approves or denies one pending ticket for that exact client, grant, project, collection and key. A denial cannot be replayed as approval.                                            |
| `revoke_record`  | Owner withdraws a single decision without affecting other records or grants.                                                                                                               |
| `read_record`    | Simulated connector read. Return the approved fields after a fresh parent, generation, scope, key, version and deadline check in the same transaction. An unavailable record returns null. |

Each projection includes a matching string ID and project ID. Content exposes title and optional Markdown. Services expose name and optional description. Opportunities and authority opportunities expose title. Audits expose summary. Nested values, invalid IDs and duplicate identities are rejected. The database retains a digest of the complete row data and exact projection, with no raw text in the permission. An extra trigger clears decisions on every update or deletion, even a same-value save. This prevents a restored record inheriting an earlier decision.

## Concurrent access

The hosted PostgreSQL test adds 14 cases covering record edits, withdrawal, deletion, key reuse and conflicting identities. It checks which session blocked before allowing a commit or rollback. The model pins existing project and record rows, then checks for conflicting identities using a fresh READ COMMITTED snapshot. If it cannot lock the reviewed record it refuses access. A malformed alias writer locks the canonical row when that row exists.

The lock cannot cover a row that was absent when an older transaction wrote an alias. An older transaction spanning the creation of a new canonical record still needs a separate test. Costs of the extra trigger, the policy for imported rows and a rollback plan need review before any migration.

## Limits before integration

- The service role is the trusted SQL caller. A real authenticated owner interface must reserve preview, approval and revocation for the correct owner. A connector must never be able to invoke those operations.
- The project lifecycle and record approvals are synthetic. OAuth scope and audience issuance, client status, rotation, revocation and each runtime read still need an integrated transactional check. Existing grants are unchanged.
- These are individual projections. The current dispatcher hook has no exact asset selector. A complete workspace, bulk listing, latest audit ranking, write access and account-wide fallback are outside the experiment.
- PGlite serializes statements. Verify the hosted database test ran, then measure trigger costs, logging, rate limits, permission retention and rollback before any rollout. Never fall back to broader access on a failed check.
