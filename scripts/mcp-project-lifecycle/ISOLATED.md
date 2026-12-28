# Side-by-side project OAuth storage

Run `node scripts/mcp-project-lifecycle/exercise-isolated.mjs` with the repository dependencies. This opens a fresh in-memory PGlite database, loads the 14 complete migration inputs used by the owner review suite and seeds synthetic legacy rows before installing the experiment. No network, production route, database URL or credential is needed.

## Fixture contract

`isolated-design.mjs` reads only pinned fixture and migration sources. Changed file bytes, ambiguous prefixes, new migrations referencing OAuth storage, unexpected identifier counts or an unconverted legacy audience stop generation. The private tables reuse the migration column definitions, primary keys, unique constraints and rotation marker. Secondary indexes, retention and operational sizing remain outside this experiment.

- `isolatedInputs()` returns the ordered SQL strings for an empty disposable database with the same role and auth stubs as the test. Never replay these baseline inputs against an existing installation.
- `isolatedDesign()` returns one transaction for the fixture owner. Set `pilot_disconnect.fixture` to `local-pglite` or `hosted-disposable-pg` first in a disposable session. It creates `pilot_oauth`, `pilot_life`, `pilot_disconnect` and `pilot_bound`, plus workspace lifecycle triggers and a session-local installation receipt. It includes the owner controls, return context and exchange models.
- `isolatedRollback()` returns one transaction for that same setup session after resetting the role. It checks the marker and schema identities, removes the fixture triggers and drops explicit objects with `RESTRICT`. An outside dependency blocks removal and requires a transaction rollback. The same transaction includes the two owner listing functions and the return context. A dependency must leave all three intact after rollback. Run this only on disposable data because teardown discards all project grants.

The registry stays in `public.oauth_clients`. Project requests, codes, consents and tokens are separate under `pilot_oauth`. The service has no direct table access there. Public OAuth rows and their grants, including `public.consume_refresh_token`, stay intact. The exercise compares snapshots before, during and after teardown and tests legacy rotation inside a rolled-back transaction. Project disconnect never revokes the legacy client connection. Shared client disablement still applies to both flows.

## Service adapter

The isolated installer includes 15 named functions from `rpc-design.mjs` in the fixture's public schema. Each uses invoker privileges, an empty search path and a single explicit call. Only the service role among the three application roles can execute them. Installation refuses pre-existing overloads. Removal checks the installed object IDs and stops if a dependency remains.

`project-rpc.server.ts` maps exact internal statements to these functions and requires every named parameter, including a null cursor. It accepts a server-side client and cancellation signal. Each call is independent. A failed or late response leaves the outcome unknown. No transaction is retried. The integration suite serializes all fifteen methods through the installed Supabase client, then substitutes an in-memory transport that runs the named calls under the PostgreSQL service role. This exercises the SQL and JSON contract. Real PostgREST schema discovery, network policy and production privileges still need private verification.

## Request and exchange

The service calls `pilot_bound.request(client, redirect, scope, challenge, state)` with text parameters and receives a UUID or SQL NULL. The client must be an enabled public client with the exact registered redirect, allowed grant types and a 43-character S256 challenge. The state may be null. The scope requires `milo.projects.read` and may add `milo.content.read`, `milo.authority.read` and `offline_access` once each, in the submitted order. SQL sets a ten-minute deadline and fixes the resource to `https://milogrowth.com/api/mcp/project`.

Use `pilot_bound.prepare`, `review` and `approve` with an independently authenticated owner. Only `pilot_bound.exchange` can redeem a code or refresh token through the service. An adapter must verify the exact incoming audience and redirect policy before creating a request, separate project credentials from legacy credentials, and reject failures without trying another store. The exercise uses synthetic digest-shaped counters. It does not expose a server or verify real concurrent sessions, deployment roles, billing, data migration or rollback of a live service.
