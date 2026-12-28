import {
  PROJECT_RESOURCE_URL,
  PROJECT_AUTHORIZATION_URL,
  PROJECT_TOKEN_URL,
} from "./project-resource";

// The older account-wide resource has different metadata at the origin root.
// Use only the fixed project path, independently of incoming Host or forwarded headers.
const { origin, pathname } = new URL(PROJECT_RESOURCE_URL);
export const PROJECT_ISSUER = PROJECT_RESOURCE_URL + "/oauth";
export const PROJECT_METADATA = origin + "/.well-known/oauth-protected-resource" + pathname;
export const PROJECT_ISSUER_METADATA =
  origin + "/.well-known/oauth-authorization-server" + new URL(PROJECT_ISSUER).pathname;
const read = ["milo.projects.read", "milo.content.read", "milo.authority.read"] as const;
export const PROJECT_CHALLENGE = `Bearer resource_metadata="${PROJECT_METADATA}", scope="${read[0]}"`;

// These handlers are unmounted. A server must independently gate the pilot,
// authorization, token exchange and every resource call. This private flow
// expects a pre-registered public client and never offers dynamic registration.
export function projectDiscovery(request: Request) {
  const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
  if (
    request.signal.aborted ||
    (request.url !== PROJECT_METADATA && request.url !== PROJECT_ISSUER_METADATA)
  )
    return new Response(null, { status: 404, headers });
  const allow = "GET, OPTIONS";
  const cors = {
    ...headers,
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": allow,
  };
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (request.method !== "GET")
    return new Response(null, { status: 405, headers: { ...cors, Allow: allow } });
  const body =
    request.url === PROJECT_METADATA
      ? {
          resource: PROJECT_RESOURCE_URL,
          authorization_servers: [PROJECT_ISSUER],
          scopes_supported: read,
          bearer_methods_supported: ["header"],
        }
      : {
          issuer: PROJECT_ISSUER,
          authorization_endpoint: PROJECT_AUTHORIZATION_URL,
          token_endpoint: PROJECT_TOKEN_URL,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          token_endpoint_auth_methods_supported: ["none"],
          code_challenge_methods_supported: ["S256"],
          scopes_supported: [...read, "offline_access"],
        };
  return Response.json(body, { headers: cors });
}
