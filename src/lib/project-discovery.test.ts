import { it, expect } from "vitest";
import {
  projectDiscovery,
  PROJECT_CHALLENGE,
  PROJECT_METADATA,
  PROJECT_ISSUER_METADATA,
} from "./project-discovery.server";
import { PROJECT_RESOURCE_URL } from "./project-resource";
import { handleProjectRequest } from "./project-request.server";
import { PROJECT_AUTHORIZATION_URL, PROJECT_TOKEN_URL } from "./project-endpoint.server";
import { reviewedScopes } from "./mcp-reviewed.server";
import { authorizationServerMetadata, protectedResourceMetadata } from "./oauth.server";

const base = "https://milogrowth.com";
const project = base + "/api/mcp/project";
const permissions = ["milo.projects.read", "milo.content.read", "milo.authority.read"];
const metadata = base + "/.well-known/oauth-protected-resource/api/mcp/project";
const issuer = project + "/oauth";
const authorization = base + "/.well-known/oauth-authorization-server/api/mcp/project/oauth";

it("follows a project challenge to the matching issuer and the reviewed endpoints only", async () => {
  let lookups = 0;
  const response = await handleProjectRequest(new Request(project, { method: "POST" }), {
    one: async () => {
      lookups++;
      return null;
    },
    audit: async () => {},
    bump: async () => 1,
    sourceKey: "fixture",
  });
  expect(lookups).toBe(0);
  expect(response.status).toBe(401);
  const challenge = response.headers.get("WWW-Authenticate");
  expect(challenge).toBe(PROJECT_CHALLENGE);
  expect(challenge).toBe(`Bearer resource_metadata="${metadata}", scope="milo.projects.read"`);
  const target = challenge!.match(/resource_metadata="([^"]+)"/)![1];
  const resource = await projectDiscovery(new Request(target)).json();
  expect(resource).toEqual({
    resource: project,
    authorization_servers: [issuer],
    scopes_supported: permissions,
    bearer_methods_supported: ["header"],
  });
  expect(resource.resource).toBe(PROJECT_RESOURCE_URL);
  const address = new URL(resource.authorization_servers[0]);
  address.pathname = "/.well-known/oauth-authorization-server" + address.pathname;
  const provider = await projectDiscovery(new Request(address)).json();
  expect(provider).toEqual({
    issuer: resource.authorization_servers[0],
    authorization_endpoint: project + "/authorize",
    token_endpoint: project + "/token",
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    token_endpoint_auth_methods_supported: ["none"],
    code_challenge_methods_supported: ["S256"],
    scopes_supported: [...permissions, "offline_access"],
  });
  expect(provider.authorization_endpoint).toBe(PROJECT_AUTHORIZATION_URL);
  expect(provider.token_endpoint).toBe(PROJECT_TOKEN_URL);
  expect(reviewedScopes.safeParse(provider.scopes_supported).success).toBe(true);
  expect(authorizationServerMetadata().issuer).not.toBe(provider.issuer);
  expect(protectedResourceMetadata().resource).not.toBe(resource.resource);
});
it("serves only public discovery fields and ignores caller-controlled identity and hosts", async () => {
  expect(PROJECT_METADATA).toBe(metadata);
  expect(PROJECT_ISSUER_METADATA).toBe(authorization);
  for (const endpoint of [metadata, authorization]) {
    const response = projectDiscovery(
      new Request(endpoint, {
        headers: {
          Host: "other.invalid",
          "X-Forwarded-Host": "other.invalid",
          Authorization: "Bearer private",
        },
      }),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    expect(response.headers.has("access-control-allow-credentials")).toBe(false);
    expect(response.headers.has("set-cookie")).toBe(false);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(await response.text()).not.toMatch(
      /private|other.invalid|write|publish|register|propose|revoke/,
    );
    const preflight = projectDiscovery(new Request(endpoint, { method: "OPTIONS" }));
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-methods")).toBe("GET, OPTIONS");
    expect(projectDiscovery(new Request(endpoint, { method: "POST" })).status).toBe(405);
  }
});
it("ignores account-wide paths, other origins and extra parameters", async () => {
  for (const url of [
    base + "/.well-known/oauth-protected-resource",
    base + "/.well-known/oauth-authorization-server",
    project,
    issuer,
    metadata + "/",
    metadata + "?client=other",
    authorization + "?scope=write",
    authorization.replace("https:", "http:"),
    metadata.replace("milogrowth.com", "elsewhere.invalid"),
  ]) {
    const res = projectDiscovery(new Request(url));
    expect(res.status).toBe(404);
    expect(await res.text()).toBe("");
  }
});
