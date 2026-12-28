import { createClient } from "@supabase/supabase-js";
import { describe, expect, it, vi } from "vitest";
import type { Database } from "@/integrations/supabase/types";
import { projectControls, projectRequestServices } from "./project-controls.server";
import { projectEndpoint, PROJECT_AUTHORIZATION_URL } from "./project-endpoint.server";
import { handleProjectRequest, PROJECT_RESOURCE_URL } from "./project-request.server";
import { ownerOperation } from "./project-owner.server";
import { RATE_BUCKETS, rateLimitKey } from "./oauth.server";

const source = "fixture-source";
const digest = "a".repeat(64),
  start = "2026-10-10T12:00:00.000Z";
const id = "c99d1649-c3ac-4803-bc7b-02531ced1241";
type Reply = (url: string, body: Record<string, unknown>) => Response;
function fixture(reply: Reply) {
  const calls = vi.fn(reply);
  const control = new AbortController();
  const client = createClient<Database>("https://project-fixture.invalid", "local-fixture", {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: {
      fetch: async (url, init) => {
        if (init?.method !== "POST" || typeof init.body !== "string")
          throw Error("Unexpected request");
        return calls(new URL(String(url)).pathname, JSON.parse(init.body));
      },
    },
  });
  const deps = projectRequestServices(client, control.signal, source);
  if (!deps) throw Error("No service");
  return { client, control, calls, deps };
}
const auth = () =>
  new Request(
    PROJECT_AUTHORIZATION_URL +
      "?" +
      new URLSearchParams({
        client_id: "sample_app",
        response_type: "code",
        redirect_uri: "https://client.example/callback",
        scope: "milo.projects.read",
        state: "private_state",
        code_challenge: "a".repeat(43),
        code_challenge_method: "S256",
        resource: PROJECT_RESOURCE_URL,
      }),
  );
const limit = "/rest/v1/rpc/bump_rate_limit",
  audit = "/rest/v1/oauth_audit_log";
const sent = () => new Response(null, { status: 201 });
describe("project request controls", () => {
  it("rejects missing network identity, arbitrary counter names, malformed digests and misaligned windows before storage", async () => {
    const { client, control, deps, calls } = fixture(sent);
    for (const key of ["", "  ", " source", "a\nb", "x".repeat(257)])
      expect(projectRequestServices(client, control.signal, key)).toBeNull();
    for (const [bucket, key, time] of [
      ["write", digest, start],
      ["mcp", source, start],
      ["mcp", digest.toUpperCase(), start],
      ["mcp", digest, "invalid"],
      ["mcp", digest, "2026-10-10T12:01:00.000Z"],
      ["token_ip", digest, "2026-10-10T12:05:00.000Z"],
    ])
      await expect(deps.bump(bucket, key, time)).rejects.toThrow("Project limit unavailable");
    control.abort();
    expect(projectRequestServices(client, control.signal, source)).toBeNull();
    await expect(deps.bump("mcp", digest, start)).rejects.toThrow();
    expect(calls).not.toHaveBeenCalled();
  });
  it("keeps all customer-controlled and unknown fields out of audit requests", async () => {
    const { calls, deps } = fixture(sent);
    for (const e of [
      { method: "tools/call", tool: "private_tool", outcome: "denied" },
      { method: "other", tool: "list_projects", outcome: "success" },
      { action: "prepare", result: "confirmed", owner: id },
      { operation: "authorization", outcome: "accepted", params: { state: "private" } },
      { method: "tools/call", tool: "constructor", outcome: "denied" },
      { action: "manage", result: "private" },
    ])
      await expect(deps.audit(e as never)).rejects.toEqual(Error("Project audit unconfirmed"));
    expect(calls).not.toHaveBeenCalled();
  });
  it("requires a confirmed integer without retries or opportunistic cleanup", async () => {
    for (const count of [null, 0, -1, "1", 1.3, 2147483648, {}]) {
      const { deps, calls } = fixture(() => Response.json(count));
      await expect(deps.bump("mcp", digest, start)).rejects.toThrow();
      expect(calls).toHaveBeenCalledTimes(1);
    }
  });
  it("stops a request when its admission counter cannot be confirmed", async () => {
    const { calls, deps } = fixture((path) =>
      path === audit ? sent() : Response.json({ message: "secret" }, { status: 503 }),
    );
    const answer = await projectEndpoint("authorization", auth(), deps);
    expect(answer.status).toBe(503);
    expect(await answer.text()).not.toContain("secret");
    expect(calls.mock.calls.map(([path]) => path)).toEqual([limit, audit]);
    expect(calls.mock.calls[1][1]).toEqual({
      event: "project_oauth",
      detail: { operation: "authorization", outcome: "unavailable" },
    });
  });
  it("meters the trusted source independently of client headers", async () => {
    const { calls, deps } = fixture((path) => (path === audit ? sent() : Response.json(31)));
    const req = auth();
    req.headers.set("x-forwarded-for", "private-client-value");
    const result = await projectEndpoint("authorization", req, deps);
    expect(result.status).toBe(429);
    expect(Number(result.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(calls.mock.calls.map(([p]) => p)).toEqual([limit, audit]);
    expect(calls.mock.calls[0][1].p_key).toBe(
      await rateLimitKey(RATE_BUCKETS.tokenIp, "project:authorization:" + source),
    );
    expect(JSON.stringify(calls.mock.calls)).not.toMatch(/sample_app|private|fixture-source/);
  });
  it("withholds a pending authorization after a lost audit acknowledgement and never issues it twice", async () => {
    const { calls, deps } = fixture((path) =>
      path === limit
        ? Response.json(1)
        : path === audit
          ? Response.json({ message: "private" }, { status: 503 })
          : Response.json(id),
    );
    const res = await projectEndpoint("authorization", auth(), deps);
    expect(res.status).toBe(503);
    expect(await res.text()).not.toMatch(/c99d1649|private/);
    expect(calls.mock.calls.map(([path]) => path)).toEqual([
      limit,
      limit,
      "/rest/v1/rpc/pilot_project_request",
      audit,
    ]);
  });
  it("stops an unauthenticated connector before resolution when the shared source is limited", async () => {
    const { calls, deps } = fixture((path) => (path === limit ? Response.json(31) : sent()));
    const res = await handleProjectRequest(
      new Request(PROJECT_RESOURCE_URL, { method: "POST" }),
      deps,
    );
    expect(res.status).toBe(429);
    expect(calls.mock.calls.map(([path]) => path)).toEqual([limit, audit]);
    expect(calls.mock.calls[0][1]).toMatchObject({ p_bucket: "project_mcp_anon" });
    expect(calls.mock.calls[1][1]).toEqual({
      event: "project_mcp",
      detail: { method: "other", tool: null, outcome: "limited" },
    });
  });
  it("allows an unconfirmed owner event after cancellation but never starts a new counter", async () => {
    const { control, client, calls } = fixture(sent);
    const controls = projectControls(client, control.signal);
    control.abort();
    await expect(controls.bump("mcp", digest, start)).rejects.toThrow();
    await controls.audit({ action: "manage", result: "unconfirmed" });
    expect(calls.mock.calls.map(([path]) => path)).toEqual([audit]);
  });
  it("keeps a failed audit distinct from a confirmed withdrawal, without repeating a committed action", async () => {
    const { calls, deps } = fixture((path) =>
      path === audit ? Response.json({ message: "failed" }, { status: 403 }) : Response.json(true),
    );
    const host = {
      ...deps,
      acceptingNewGrants: false,
      context: { userId: id },
      request: new Request("https://milogrowth.com/review", {
        method: "POST",
        headers: { origin: "https://milogrowth.com" },
      }),
    };
    expect(
      await ownerOperation("manage", { expectedOwnerId: id, action: "revoke", grantId: id }, host),
    ).toBeNull();
    expect(calls.mock.calls.map(([path]) => path)).toEqual([
      "/rest/v1/rpc/pilot_project_revoke",
      audit,
    ]);
    expect(calls.mock.calls[1][1]).toEqual({
      event: "project_owner",
      detail: { action: "manage", result: "confirmed" },
    });
  });
});
