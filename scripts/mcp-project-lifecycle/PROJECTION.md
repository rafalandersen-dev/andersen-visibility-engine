# Reviewed project reads in the disposable database

`pilot_bound.project_read(owner, project, client, grant, accessHash, tool, contentId DEFAULT NULL)` returns one JSON snapshot for one tool. The experiment adds no application route, migration or connection. Load `projection-design.sql` after the lifecycle, record, disconnect and binding designs in the same disposable fixture. It requires the fixture marker and checks that the service cannot call either private read helper directly.

Only the trusted service can invoke the function. It must derive the first five arguments from the authenticated connection and pass a digest, never a raw credential. Only `get_content` accepts a content ID and it requires an exact key. The server must reject a conflicting project selection before dispatch.

## Data boundary

Every result requires `milo.projects.read` and contains one project with only `id` and `name`. Each child contains `id`, `projectId` and `title`. Only the single-item read can include the reviewed Markdown string.

| Tool                           | Additional permission | Reviewed child collection                   |
| ------------------------------ | --------------------- | ------------------------------------------- |
| `list_projects`                | None                  | None                                        |
| `list_content`                 | `milo.content.read`   | `content`, titles only                      |
| `get_content`                  | `milo.content.read`   | One `content` item with optional `markdown` |
| `list_opportunities`           | `milo.content.read`   | `opportunities`                             |
| `list_authority_opportunities` | `milo.authority.read` | `authorityOpportunities`                    |

The snapshot always has the six arrays `projects`, `services`, `content`, `opportunities`, `audits` and `authorityOpportunities`. Unrequested arrays are empty. An empty reviewed list says nothing about the number of records in the workspace. Project brief, readiness, services, latest audit, Search Console, pending actions and all writes are unsupported. No status, score, connector details, nested fields or metadata are inferred.

## How a read fails

- The private `authorized` helper checks the connection and permissions in the same transaction before reading and again before returning. Use READ COMMITTED. The project key and string identity must match. A conflicting project alias invalidates even a project-only read.
- Each list starts from open, approved tickets for the exact grant and collection. The function pins tickets, calls `pilot_life.read_record` for each exact key, reconstructs the allowlisted fields and checks ticket membership again. A stale record invalidates the entire result. A withdrawn or pending item is omitted from lists and cannot be fetched individually.
- Lists use bytewise ID order. A list over 50 reviewed items or a snapshot exceeding 131,072 bytes of PostgreSQL JSON text in the UTF-8 fixture fails in full. An exact content lookup does not enumerate other records.
- Denial, mismatched input, overflow and unavailable exact records return SQL NULL. A lock conflict can raise SQLSTATE 55P03. Roll back on any database error. Never reuse an earlier snapshot, return partial data or fall back to a workspace read. If retrying contention, rerun the entire operation in a fresh transaction.

## Before integration

The current workspace renderers can fill absent values with defaults such as a connector type or publishing status. A future adapter must advertise only the supported reads, preserve the exact selector, return only the allowed fields and distinguish an empty selection from an empty workspace. This fixture is unsuitable for direct use as a complete workspace. The service must also isolate owner review actions from connector requests, treat all returned text as untrusted data and enforce transport byte and time limits.

The concurrent alias limitation in [the record experiment](RECORDS.md) still applies when a writer started before a canonical key existed. The selection reflects the final membership check. A later approval can appear on the next read. In-memory checks alone cannot prove concurrent lock behavior. Test competing reads, approval changes, revocation and expiry in independent sessions before rollout.
