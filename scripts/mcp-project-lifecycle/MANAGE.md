# Recovering owner controls after navigation

Load `manage-design.sql` as the fixture owner after `isolatedDesign()`. This optional overlay is for disposable databases only. Keep the existing fixture marker. Remove both functions as the fixture owner before `isolatedRollback()`.

```sql
DROP FUNCTION pilot_bound.connections(uuid,uuid,int) RESTRICT;
DROP FUNCTION pilot_bound.tickets(uuid,uuid,uuid,int) RESTRICT;
```

## Owner service

Only the trusted service can execute the two functions. Derive the owner UUID from a separately authenticated owner session. Always verify the echoed owner, cursor and selected grant before rendering results. Clear prior pages on owner changes. Never accept a connector credential as owner identity.

- `pilot_bound.connections(owner, after, limit)` returns `ownerId`, `after`, `connections` and `next`. Each connection contains `grantId`, `projectId`, `name`, `clientId`, `clientName`, `scope` and `grantUntil`. The two labels and scope come from the original review. Only open, approved grants appear, including those awaiting their first code exchange.
- `pilot_bound.tickets(owner, grant, after, limit)` returns `ownerId`, `grantId`, `after`, `tickets` and `next`. Each ticket contains `ticket`, `collection`, `key`, `decideUntil` and `approved`. Only open tickets for content, opportunities and authority opportunities appear. The result excludes record text, OAuth material and version hashes.

Use a null initial cursor and an integer limit from 1 to 50. A non-null `next` is the UUID of the last returned item. Pass it as `after` to continue in strictly ascending UUID order. A closed cursor still works. A deleted cursor requires a fresh first page. SQL NULL indicates an invalid selector, unavailable grant or wrong owner. An empty array indicates a valid page. Each call observes its own snapshot. Refresh from the start to pick up concurrent additions that sort before the cursor.

## Decisions

The pages show what the owner reviewed. They do not prove a connector can currently read anything. An approved ticket remains visible after its decision deadline. A pending ticket can be cancelled even after expiry if it is still open. Account suspension, client disablement, missing credentials or an invalidated project must leave owners able to reduce access when the service can verify their identity.

Confirm the exact displayed identifiers before calling the existing `pilot_bound.withdraw(owner, grant, ticket)` or `pilot_bound.revoke(owner, grant)`. Refresh after a change or stale result. A false result warrants no success message. Never approve from this list, which intentionally omits the record preview.
