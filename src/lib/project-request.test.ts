import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MCP_MAX_BATCH, MCP_MAX_BODY_BYTES } from "./mcp-transport.server";
import { PROJECT_RESOURCE_URL } from "./project-resource";
import { MCP_RESOURCE_URL, RATE_BUCKETS, sha256Hex } from "./oauth.server";
import {
  handleProjectRequest,
  PROJECT_ACCESS_PREFIX,
  projectAccessHash,
  type ProjectRequestDeps,
} from "./project-request.server";

const forbidden = vi.hoisted(() =>
  vi.fn(() => {
    throw Error("Unexpected legacy lookup");
  }),
);
vi.mock("./workspace.server", () => ({
  readWorkspaceRow: forbidden,
  mutateWorkspace: forbidden,
}));
vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: { from: forbidden, rpc: forbidden },
}));

const token = PROJECT_ACCESS_PREFIX + "A".repeat(43);
const grant = {
  ownerId: "10000000-0000-4000-8000-000000000001",
  grantId: "10000000-0000-4000-8000-000000000002",
  projectId: "garden",
  clientId: "fixture",
  scope: "milo.projects.read milo.content.read",
};
const project = { id: grant.projectId, name: "Garden" };
const row = {
  id: "post",
  projectId: project.id,
  title: "Reviewed",
  markdown: "Reviewed body",
};
const snapshot = {
  projects: [project],
  content: [],
  services: [],
  audits: [],
  opportunities: [],
  authorityOpportunities: [],
};
const list = { jsonrpc: "2.0", method: "tools/list", id: 1 };
const get = {
  jsonrpc: "2.0",
  method: "tools/call",
  id: 2,
  params: { name: "get_content", arguments: { contentId: "post" } },
};
const initialized = { jsonrpc: "2.0", method: "notifications/initialized" };
const resolve = "SELECT pilot_bound.resolve($1)";
const read = "SELECT pilot_bound.project_read($1,$2,$3,$4,$5,$6,$7)";
const one = vi.fn<ProjectRequestDeps["one"]>();
const audit = vi.fn<ProjectRequestDeps["audit"]>();
const bump = vi.fn<ProjectRequestDeps["bump"]>();
const deps = {
  one,
  bump,
  audit,
  now: () => Date.parse("2026-12-28T12:00:00Z"),
  sourceKey: "trusted-fixture",
};
const request = (
  body: unknown = get,
  auth = "Bearer " + token,
  url = PROJECT_RESOURCE_URL,
  type = "application/json",
  signal?: AbortSignal,
) =>
  new Request(url, {
    method: "POST",
    headers: { authorization: auth, "content-type": type },
    body: typeof body === "string" ? body : JSON.stringify(body),
    signal,
  });
const send = (req: Request) => handleProjectRequest(req, deps);
const reads = () => one.mock.calls.filter(([sql]) => sql === read);
beforeEach(() => {
  vi.stubGlobal("fetch", forbidden);
  forbidden.mockClear();
  audit.mockReset().mockResolvedValue(undefined);
  bump.mockReset().mockResolvedValue(1);
  one.mockReset().mockImplementation(async (sql, args) => {
    if (sql === resolve) return grant;
    if (sql === read) return args[5] === "get_content" ? { ...snapshot, content: [row] } : snapshot;
    return forbidden();
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  expect(forbidden).not.toHaveBeenCalled();
});
describe("isolated project HTTP boundary", () => {
  it("uses a separate access digest and checks the same binding before and after the body", async () => {
    const hash = await projectAccessHash(token);
    expect(hash).toMatch(/^[a-f0-9]{64}$/);
    expect(hash).not.toBe(await sha256Hex(token));
    const res = await send(
      request(get, "bearer " + token, PROJECT_RESOURCE_URL, "application/json; charset=utf-8"),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const result = await res.json();
    expect(JSON.parse(result.result.content[0].text)).toEqual(row);
    expect(one.mock.calls).toEqual([
      [resolve, [hash]],
      [resolve, [hash]],
      [
        read,
        [grant.ownerId, project.id, grant.clientId, grant.grantId, hash, "get_content", row.id],
      ],
    ]);
    expect(bump.mock.calls.map(([bucket]) => bucket)).toEqual([
      RATE_BUCKETS.mcpAnon.bucket,
      RATE_BUCKETS.mcpToken.bucket,
    ]);
    expect(audit.mock.calls).toEqual([
      [{ method: "tools/call", tool: "get_content", outcome: "success" }],
    ]);
    const observables = JSON.stringify([audit.mock.calls, bump.mock.calls, result]);
    for (const text of [token, hash!, grant.ownerId, grant.grantId, deps.sourceKey])
      expect(observables).not.toContain(text);
    expect(JSON.stringify(one.mock.calls)).not.toContain(token);
  });
  it("denies missing, legacy, refresh, malformed and ambiguous bearers without consuming the body", async () => {
    for (const auth of [
      "",
      "Basic " + token,
      "Bearer " + token + ", Bearer " + token,
      "Bearer " + token.slice(0, -1),
      "Bearer " + token + "x",
      "Bearer " + token.toUpperCase(),
      ...["milo_at_", "milo_mcp_", "milo_rt_", "milo_project_rt_", "milo_project_code_"].map(
        (prefix) => "Bearer " + prefix + "A".repeat(43),
      ),
    ]) {
      const req = request("not json", auth);
      const response = await send(req);
      expect(response.status).toBe(401);
      expect(req.bodyUsed).toBe(false);
      expect(response.headers.get("www-authenticate")).toBe(
        'Bearer resource_metadata="https://milogrowth.com/.well-known/oauth-protected-resource/api/mcp/project", scope="milo.projects.read"',
      );
    }
    expect(one).not.toHaveBeenCalled();
  });
  it("requires the exact resource, method and JSON media type", async () => {
    for (const url of [
      MCP_RESOURCE_URL,
      PROJECT_RESOURCE_URL + "?projectId=garden",
      PROJECT_RESOURCE_URL + "/",
      "https://example.test/api/mcp",
    ]) {
      expect((await send(request(get, "Bearer " + token, url))).status).toBe(404);
    }
    expect((await send(new Request(PROJECT_RESOURCE_URL))).status).toBe(405);
    expect(one).not.toHaveBeenCalled();
    const req = request(get, "Bearer " + token, PROJECT_RESOURCE_URL, "text/plain");
    expect((await send(req)).status).toBe(415);
    expect(req.bodyUsed).toBe(false);
  });
  it("fails closed before reading the body for unavailable or malformed grants and counters", async () => {
    for (const value of [
      null,
      {},
      { ...grant, scope: "milo.projects.read milo.content.write" },
      { ...grant, projectId: null },
      { ...grant, ownerId: "other" },
    ]) {
      one.mockResolvedValueOnce(value);
      const req = request();
      expect((await send(req)).status).toBe(401);
      expect(req.bodyUsed).toBe(false);
    }
    one.mockRejectedValueOnce(Error("private database detail"));
    expect((await send(request())).status).toBe(503);
    one.mockClear();
    bump.mockResolvedValueOnce(0).mockResolvedValueOnce(RATE_BUCKETS.mcpAnon.limit + 1);
    expect((await send(request())).status).toBe(503);
    const limited = await send(request());
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(audit).toHaveBeenLastCalledWith({
      method: "other",
      tool: null,
      outcome: "limited",
    });
    expect(one).not.toHaveBeenCalled();
    expect(JSON.stringify(audit.mock.calls)).not.toContain("private");
  });
  it("keeps the ordinary body cap for images and rejects malformed envelopes before any projection", async () => {
    const large = {
      ...get,
      params: {
        name: "add_content_image",
        arguments: { dataBase64: "A".repeat(MCP_MAX_BODY_BYTES) },
      },
    };
    expect((await send(request(large))).status).toBe(413);
    for (const body of [
      "{",
      null,
      [],
      Array(MCP_MAX_BATCH + 1).fill(get),
      [list, {}],
      { ...get, id: { private: true } },
      { ...get, jsonrpc: "1.0" },
      { ...get, id: undefined },
      { ...list, params: [] },
    ]) {
      expect((await send(request(body))).status).toBe(400);
    }
    expect(reads()).toHaveLength(0);
  });
  it("advertises only the allowed reads, denies writes and checks the project and content selectors", async () => {
    const payload = [
      list,
      {
        ...get,
        params: {
          name: "create_content_draft",
          arguments: { title: "PRIVATE" },
        },
      },
      {
        ...get,
        id: 3,
        params: {
          ...get.params,
          arguments: { contentId: "post", projectId: "another" },
        },
      },
      {
        ...get,
        id: 4,
        params: { ...get.params, arguments: { contentId: "other" } },
      },
    ];
    const res = await send(request(payload));
    const [tools, ...denied] = await res.json();
    expect(tools.result.tools.map((entry: { name: string }) => entry.name)).toEqual([
      "list_projects",
      "list_opportunities",
      "list_content",
      "get_content",
    ]);
    for (const reply of denied) expect(reply.error.code).toBe(-32002);
    expect(reads()).toHaveLength(2);
    expect(JSON.stringify(audit.mock.calls)).not.toContain("PRIVATE");
  });
  it("handles initialization, notification-only and mixed batches without duplicate audit entries", async () => {
    expect((await send(request(initialized))).status).toBe(202);
    const response = await send(
      request([
        { ...list, method: "initialize" },
        initialized,
        { ...get, method: "ping", params: {} },
      ]),
    );
    const replies = await response.json();
    expect(replies).toHaveLength(2);
    expect(replies[0].result.capabilities).toEqual({ tools: {} });
    expect(replies[1]).toMatchObject({ id: 2, result: {} });
    expect(audit).toHaveBeenCalledTimes(4);
    expect(reads()).toHaveLength(0);
  });
  it.each([
    null,
    { ...grant, projectId: "other" },
    { ...grant, ownerId: grant.grantId },
    { ...grant, clientId: "other" },
    { ...grant, grantId: grant.ownerId },
    { ...grant, scope: grant.scope + " milo.authority.read" },
  ])("denies a revoked or substituted binding between batch items %j", async (replacement) => {
    one
      .mockResolvedValueOnce(grant)
      .mockResolvedValueOnce(grant)
      .mockResolvedValueOnce({ ...snapshot, content: [row] })
      .mockResolvedValueOnce(replacement);
    const result = await send(request([get, { ...get, id: 3 }]));
    const [first, second] = await result.json();
    expect(first.result.content[0].text).toContain(row.title);
    expect(second).toMatchObject({ id: 3, error: { code: -32002 } });
    expect(reads()).toHaveLength(1);
    expect(bump).toHaveBeenCalledTimes(3);
    expect(audit.mock.calls.map(([event]) => event.outcome)).toEqual(["success", "denied"]);
  });
  it("rechecks the per-token budget on each item and suppresses unsafe output on audit failure", async () => {
    bump
      .mockResolvedValueOnce(1)
      .mockResolvedValueOnce(1)
      .mockResolvedValueOnce(RATE_BUCKETS.mcpToken.limit + 1);
    const batch = [get, { ...get, id: 3 }];
    const replies = await (await send(request(batch))).json();
    expect(replies[1].error.code).toBe(-32003);
    expect(reads()).toHaveLength(1);
    one.mockClear();
    audit.mockRejectedValueOnce(Error("private audit failure"));
    const failed = await send(request(batch));
    expect(failed.status).toBe(503);
    expect(await failed.text()).toBe("");
    expect(reads()).toHaveLength(1);
  });
  it("stops a cancelled batch without returning earlier data", async () => {
    const controller = new AbortController();
    audit.mockImplementationOnce(async () => controller.abort());
    const res = await send(
      request(
        [get, { ...get, id: 3 }],
        "Bearer " + token,
        PROJECT_RESOURCE_URL,
        "application/json",
        controller.signal,
      ),
    );
    expect(res.status).toBe(408);
    expect(await res.text()).toBe("");
    expect(reads()).toHaveLength(1);
  });
});
