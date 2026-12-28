# Owner controls in the disposable project fixture

Load `owner-design.sql` once immediately after `projection-design.sql` in the isolated owner integration suite, before seeding any grants or reviews. The same disposable fixture marker is required. This overlay removes direct service access to the three earlier record review helpers. Older suites keep their original fixtures.

Only `service_role` can call these four operations in `pilot_bound`. A trusted adapter must derive the owner from a separately authenticated owner session, check the exact displayed grant and ticket, and require explicit confirmation. A connector token cannot establish owner identity. Never pass through owner IDs from tool inputs. Each call runs in one short READ COMMITTED transaction.

| Operation                                | Effect                                                                                                                                               |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `preview(owner, grant, collection, key)` | Create one pending review and return its fields or SQL NULL. This grants no record access.                                                           |
| `decide(owner, grant, ticket, include)`  | Approve or decline that pending version once. Return true only if the decision took effect.                                                          |
| `withdraw(owner, grant, ticket)`         | Close that one open review, pending or approved.                                                                                                     |
| `revoke(owner, grant)`                   | Close one grant and its open tickets, consume any unused code and revoke its exact consent and all linked tokens. Sibling grants remain independent. |

Preview returns `ticket`, `grantId`, `projectId`, `name`, `clientId`, `clientName`, `collection`, `scope`, `record`, `decideUntil` and `grantUntil`. The scope is the permission for this collection. The record contains only ID, project ID, title and any content markdown. Render all text as untrusted data. No OAuth secrets or raw workspace objects are included.

Preview and decision require exactly one live, unrotated access token on the grant. The service resolves it internally and checks the owner, project generation, client, consent, approved scope and deadlines through the same authorization routine as the read. All three collections require `milo.projects.read`. Content and opportunities additionally require `milo.content.read`. Authority opportunities require `milo.authority.read`.

A pending review expires in at most ten minutes or at the grant deadline, whichever comes first. An expired token still blocks a decision. A replacement record requires fresh review, even when the data matches. Approval runs the actual list projection and the exact content read where applicable. If either fails, the transaction rolls back the inclusion and preserves prior access. The owner can decline or withdraw the pending ticket.

Withdrawal and revocation remain available after expiry, client disablement or suspension when the service can still verify the owner. A false result means no action took effect. Treat lock conflicts as unavailable and retry only from fresh authenticated state. Never fall back to account-wide access.

This is an isolated SQL model. Production requires a separately reviewed owner authentication flow, role isolation, retention policy and multi-session PostgreSQL checks for simultaneous inclusion, refresh and revocation.
