import * as oauth from "./oauth.server";

// Recheck the exact request on both review and decision. The version detects
// stale UI. It is not a credential and never substitutes for authentication.
export async function reviewPendingConsent(req: string, ownerId: string) {
  const missing = { ok: false, reason: "not_found" } as const;
  if (!oauth.isOAuthEnabled()) return missing;
  const request = await oauth.getAuthorizationRequest(req);
  if (!request || request.id !== req || typeof request.client_id !== "string" || !request.client_id)
    return missing;
  const client = await oauth.getOAuthClient(request.client_id);
  const c = oauth.classifyConsentRequest(request, client, Date.now());
  if (!c.ok) return c;
  const n = c.normalized;
  const scopes = oauth.parseScopes(n.scope);
  if (
    !client ||
    client.client_id !== n.clientId ||
    !oauth.validateRedirectUri(n.redirectUri) ||
    !client.redirect_uris.includes(n.redirectUri) ||
    request.resource !== oauth.MCP_RESOURCE_URL ||
    request.code_challenge_method !== "S256" ||
    typeof request.code_challenge !== "string" ||
    !request.code_challenge.trim() ||
    !scopes.length ||
    !oauth.validateScopes(scopes, oauth.issuableScopes(oauth.isWriteToolsEnabled())).ok
  )
    return missing;
  const reviewVersion = await oauth.sha256Hex(
    JSON.stringify([
      req,
      ownerId,
      client.client_name ?? null,
      n.clientId,
      n.scope,
      n.redirectUri,
      n.state ?? null,
      request.code_challenge,
      request.code_challenge_method,
      request.resource,
      request.expires_at,
    ]),
  );
  return {
    ok: true as const,
    request,
    normalized: n,
    reviewVersion,
    clientName: client.client_name ?? undefined,
  };
}
