import { beforeEach, describe, expect, it, vi } from "vitest";
const h = vi.hoisted(() => ({
  auth: Symbol("auth"),
  registered: [] as unknown[][],
  listTokens: vi.fn(),
  createToken: vi.fn(),
  revokeToken: vi.fn(),
  isOAuthEnabled: vi.fn(),
  serverImports: 0,
}));
vi.mock("@/integrations/supabase/auth-middleware", () => ({ requireSupabaseAuth: h.auth }));
vi.mock("@tanstack/react-start", () => ({
  createServerFn: () => {
    let parse = (v: unknown) => v;
    const b = {
      middleware: (items: unknown[]) => {
        h.registered.push(items);
        return b;
      },
      inputValidator: (fn: typeof parse) => {
        parse = fn;
        return b;
      },
      handler: (fn: (a: unknown) => unknown) => (a: { data: unknown; context: unknown }) =>
        fn({ ...a, data: parse(a.data) }),
    };
    return b;
  },
}));
vi.mock("./mcp.server", () => ({
  listTokens: h.listTokens,
  createToken: h.createToken,
  revokeToken: h.revokeToken,
  mcpToolNames: () => ["list_projects", "get_project_brief"],
}));
vi.mock("./oauth.server", () => {
  h.serverImports += 1;
  return { isOAuthEnabled: h.isOAuthEnabled };
});
import { getMcpStatusFn, createMcpTokenFn, revokeMcpTokenFn } from "./mcp.functions";
const status = () =>
  (getMcpStatusFn as unknown as (a: unknown) => Promise<Record<string, unknown>>)({
    data: { expectedOwnerId: "a363c765-1692-4e31-b801-2bbe72c82334" },
    context: {
      claims: { sub: "a363c765-1692-4e31-b801-2bbe72c82334" },
      userId: "a363c765-1692-4e31-b801-2bbe72c82334",
    },
  });
beforeEach(() => {
  vi.clearAllMocks();
  h.listTokens.mockResolvedValue([
    { id: "t1", label: "laptop", createdAt: "2026-09-01", lastUsedAt: null },
  ]);
});
describe("getMcpStatusFn OAuth availability (AD)", () => {
  it("keeps the auth middleware and the server-only boundary (oauth.server loaded lazily, not at import)", () => {
    expect(h.registered.some((items) => items.includes(h.auth))).toBe(true);
    // The mocked module factory has not run: importing mcp.functions must not pull oauth.server in.
    expect(h.serverImports).toBe(0);
  });
  it.each([
    [true, true],
    [false, false],
  ])(
    "reports the deployment flag %s as oauthEnabled=%s for the authenticated user",
    async (flag, expected) => {
      h.isOAuthEnabled.mockReturnValue(flag);
      const res = await status();
      expect(res.oauthEnabled).toBe(expected);
      expect(h.listTokens).toHaveBeenCalledExactlyOnceWith("a363c765-1692-4e31-b801-2bbe72c82334");
      expect(h.serverImports).toBeGreaterThan(0);
    },
  );
  it("exposes only the documented fields — no environment values or scope lists", async () => {
    h.isOAuthEnabled.mockReturnValue(false);
    const res = await status();
    expect(Object.keys(res).sort()).toEqual(["endpoint", "oauthEnabled", "tokens", "toolNames"]);
    expect(JSON.stringify(res)).not.toMatch(/MCP_OAUTH_ENABLED|process|env/);
  });
});

const account = "a363c765-1692-4e31-b801-2bbe72c82334";
const other = "b463c765-1692-4e31-b801-2bbe72c82334";
const row = "db57ad8c-bb60-4118-8bac-13b0877da06f";
const context = { userId: account, claims: { sub: account } };
type Invoke = (input: unknown) => Promise<unknown>;
const calls = [
  ["list", getMcpStatusFn as unknown as Invoke],
  ["create", createMcpTokenFn as unknown as Invoke],
  ["revoke", revokeMcpTokenFn as unknown as Invoke],
] as const;

describe.each(calls)("Manual connection %s", (_name, call) => {
  it.each([
    ["no owner", undefined, context],
    ["a switched account", other, context],
    ["empty ID", "", context],
    ["a missing claim", account, { userId: account }],
    ["a mismatched claim", account, { ...context, claims: { sub: other } }],
    ["anonymous login", account, { ...context, claims: { sub: account, is_anonymous: true } }],
  ])("rejects %s before the database", async (_, expectedOwnerId, ctx) => {
    await expect(async () =>
      call({ data: { expectedOwnerId, id: row }, context: ctx }),
    ).rejects.toThrow();
    expect(h.listTokens).not.toHaveBeenCalled();
    expect(h.createToken).not.toHaveBeenCalled();
    expect(h.revokeToken).not.toHaveBeenCalled();
  });
});

it("returns the inserted id alongside the one-time value only to the same owner", async () => {
  h.createToken.mockResolvedValueOnce({ meta: { id: row }, token: "fictional-value" });
  const create = createMcpTokenFn as unknown as Invoke;
  await expect(
    create({ data: { expectedOwnerId: account, label: "  Desktop  " }, context }),
  ).resolves.toStrictEqual({ id: row, token: "fictional-value" });
  expect(h.createToken).toHaveBeenCalledExactlyOnceWith(account, "Desktop");
});
it("never substitutes a request user ID for the owner when revoking", async () => {
  const revoke = revokeMcpTokenFn as unknown as Invoke;
  await expect(
    revoke({ data: { expectedOwnerId: account, id: row, userId: other }, context }),
  ).resolves.toStrictEqual({ success: true });
  expect(h.revokeToken).toHaveBeenCalledExactlyOnceWith(account, row);
});
it("returns no success on failed confirmation", async () => {
  h.revokeToken.mockRejectedValueOnce(Error("mcp_token_revoke_failed"));
  await expect(
    (revokeMcpTokenFn as unknown as Invoke)({
      data: { expectedOwnerId: account, id: row },
      context,
    }),
  ).rejects.toThrow("mcp_token_revoke_failed");
});
