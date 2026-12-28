# Scheduled version binding, isolated review

These SQL files are a paired staging experiment outside the migration directory. Vitest loads both into a disposable database with synthetic workspaces and a fake WordPress transport. No live send or deployment is part of this test.

## What changes

The manual scheduling RPC and the RPC shared by monthly and weekly preparation admit pending rows under a workspace lock. A new trigger runs after the existing approval trigger. It reads the saved asset and project to bind the approved version, first-send or update operation, and destination fingerprint to the queue row. The original slot, owner, project, asset and binding remain fixed through retries. A deliberate reschedule creates a new row.

The runner requires an exact match to the claimed version. An update also requires its matching editor intent. A lost or mismatched intent goes to review. A first publication that went live manually retires as cancelled in the queue and counts as already live. That path leaves the workspace untouched, including any old schedule mirror, and never records a connector receipt or changes the linked opportunity. Hold and skip writes require the exact active claim timestamp.

Before admitting a scheduled receipt, the database checks the queue and target under lock and compares the dispatch read's workspace revision against the current one. Even an unrelated workspace save during preflight can therefore require review. The binding ends at admission. It cannot retract a request once sent. The trusted application supplies the scheduled queue ID and workspace revision. Older runners omit those fields, so mixed deployments are unsafe. Interactive receipts are unchanged. This design does not classify historical automation modes or change live permissions.

## Staging and rollback

1. Stop scheduling and claims and drain old workers before changing either side. Both SQL scripts refuse any pending or publishing row across the database. Leave such bookings intact. Never infer a historical digest from the latest approval.
2. On an idle isolated staging copy, use the complete stage.sql transaction with the matching application. Refresh the API schema cache. Verify the claim exposes approved_version_hash, approved_dispatch and claimed_at before resuming workers. A newer runner with an older schema parks unbound claims for review.
3. For rollback, again stop scheduling and workers and confirm no pending or publishing rows. Revert the application and use the complete rollback.sql transaction. The new columns and their values are dropped. Existing queue rows, held dates and immutable publication evidence remain. If a transaction fails, roll it back before proceeding.

Run the offline proof with `node_modules/.bin/vitest run src/lib/scheduled-first-version.integration.test.ts`. PGlite serializes statements. The additional test in `src/lib/publication-send-holds-concurrency.test.ts` uses the existing hosted-only PostgreSQL guard to prove real lock contention. It advances a synthetic row to the claimed state without changing the machine clock. The due-time RPC is tested in PGlite. Hosted results and staging verification of schema visibility remain separate requirements.
