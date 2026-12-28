# Single-project token exchange experiment

Load `exchange-design.sql` once immediately after `owner-design.sql` in an empty disposable fixture, before preparing any review. The same fixture marker is required. This overlay withdraws service access to the direct mint routine. Keep it outside migrations and production accounts. The ordinary audience and OAuth table names in this source match the isolated binding fixture. They do not isolate credentials from an existing workspace-wide service.

## Trusted caller

Only the service can invoke `pilot_bound.exchange`. Run each call in a fresh, short READ COMMITTED transaction. The database derives the owner, project and grant from the client and source digest. Never accept these identities from the requesting app.

| Position | Argument         | Required value                                                                                                        |
| -------- | ---------------- | --------------------------------------------------------------------------------------------------------------------- |
| 1        | `p_client`       | Exact public client ID                                                                                                |
| 2        | `p_kind`         | `authorization_code` or `refresh_token`                                                                               |
| 3        | `p_source_hash`  | Digest of the presented code or refresh token                                                                         |
| 4        | `p_access_hash`  | Fresh access digest                                                                                                   |
| 5        | `p_refresh_hash` | Fresh refresh digest for offline access. A precomputed refresh candidate is discarded when offline access was absent. |
| 6        | `p_redirect`     | Exact registered and reviewed redirect for a code. SQL NULL for refresh.                                              |
| 7        | `p_challenge`    | Unpadded 43-character S256 challenge computed by the service from the presented verifier. SQL NULL for refresh.       |
| 8        | `p_resource`     | Exact audience of this fixture                                                                                        |
| 9        | `p_scope`        | Optional exact assertion, including order and spacing. Omit or pass SQL NULL to retain the reviewed scope.            |

The service validates request parameters and computes purpose-specific, 64-character lowercase hexadecimal digests. It keeps all raw credentials and the verifier outside SQL, logs and receipts. Generate independent, fresh candidates for each attempt. A public client's current registration must allow the requested grants and code response. Where the client has a registered scope ceiling, it must still cover the complete approved scope. Individual record approvals remain separate.

## Finalizing a decision

1. The source lookup identifies the owner and client pair to lock. The transaction verifies the original request, client, project generation, consent, binding and source under the lock. The private mint routine performs the one-time claim or rotation.
2. On success, the database returns only `{scope, expiresAt}`. The timestamp is the stored access deadline in UTC, capped at one hour and the project's fixed grant deadline. Refresh cannot extend that deadline. Calculate remaining whole seconds at response time and release credentials only after commit. Return a refresh credential only for `offline_access`.
3. Commit a normal SQL NULL result and release no credentials. It can signal a replay that revoked the matching refresh family. Bad inputs leave a valid source unclaimed. A uniqueness failure, mismatched issued token or less than a second of remaining access rolls back the claim and any insert together.
4. A database exception, busy row or uncertain commit must withhold credentials. Never switch to the unrestricted reader or automatically retry with a different grant. A lost response after commit requires recovery outside this fixture.

## Verification limits

The local PGlite checks use synthetic reviews and credentials. They exercise service permissions, the authorization code and refresh paths, registration changes, a short fixed deadline, failed insertion rollback, rotated-family replay, project replacement and disconnect. PGlite serializes statements. Use independent PostgreSQL sessions to check simultaneous claims, rotation, disconnect and rollback. Real client authentication, PKCE verifier processing, credential generation, audit, rate limits, delivery and operational recovery belong to the surrounding service.
