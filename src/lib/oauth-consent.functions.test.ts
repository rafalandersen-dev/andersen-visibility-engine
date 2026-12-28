import { beforeEach, describe, expect, it, vi } from "vitest";
const h = vi.hoisted(() => ({
  read: vi.fn(),
  client: vi.fn(),
  consume: vi.fn(),
  code: vi.fn(),
  consent: vi.fn(),
  audit: vi.fn(),
  list: vi.fn(),
  revoke: vi.fn(),
  enabled: vi.fn(),
  writes: vi.fn(),
}));
vi.mock("@/integrations/supabase/auth-middleware", () => ({ requireSupabaseAuth: "signed-in" }));
vi.mock("@tanstack/react-start", () => ({
  createServerFn: () => {
    let parse = (v: unknown) => v;
    const b = {
      middleware: (items: string[]) => {
        expect(items).toEqual(["signed-in"]);
        return b;
      },
      inputValidator: (fn: typeof parse) => {
        parse = fn;
        return b;
      },
      handler: (fn: (args: unknown) => unknown) => (data: unknown, userId: string) =>
        fn({ data: parse(data), context: { userId } }),
    };
    return b;
  },
}));
vi.mock("./oauth.server", async (actual) => {
  const service = await actual<typeof import("./oauth.server")>();
  return {
    ...service,
    getAuthorizationRequest: h.read,
    getOAuthClient: h.client,
    consumeAuthorizationRequest: h.consume,
    insertAuthorizationCode: h.code,
    insertConsent: h.consent,
    logOAuthEvent: h.audit,
    listGrantsForUser: h.list,
    revokeGrantsForUserClient: h.revoke,
    isOAuthEnabled: h.enabled,
    isWriteToolsEnabled: h.writes,
  };
});
import { MCP_RESOURCE_URL, OAuthClaimError } from "./oauth.server";
import * as api from "./oauth.functions";
const owner = "10000000-0000-4000-8000-000000000001";
const other = "10000000-0000-4000-8000-000000000002";
const req = "20000000-0000-4000-8000-000000000001";
const input = { req, expectedOwnerId: owner };
const pending = {
  id: req,
  client_id: "sample-client",
  redirect_uri: "https://client.example/return",
  scope: "milo.projects.read",
  code_challenge: "synthetic-challenge",
  code_challenge_method: "S256",
  state: "return-marker",
  resource: MCP_RESOURCE_URL,
  expires_at: "2099-01-01T00:00:00Z",
  consumed_at: null,
};
const app = {
  client_id: pending.client_id,
  client_name: "Example",
  redirect_uris: [pending.redirect_uri],
  disabled_at: null,
  scope: pending.scope,
};
type Result = { ok: boolean; reviewVersion?: string; redirectUrl?: string; reason?: string };
async function run(fn: unknown, data: unknown = input, actor = owner) {
  return (fn as (d: unknown, a: string) => Promise<Result>)(data, actor);
}
const show = async () => ({
  ...input,
  reviewVersion: (await run(api.getConsentRequestFn)).reviewVersion,
});
beforeEach(() => {
  vi.resetAllMocks();
  h.read.mockResolvedValue(pending);
  h.client.mockResolvedValue(app);
  h.enabled.mockReturnValue(true);
  h.writes.mockReturnValue(false);
});
describe("consent is bound to the displayed request and account", () => {
  it("returns display fields and a version without transient redirect data", async () => {
    const v = await run(api.getConsentRequestFn);
    expect(v).toMatchObject({
      ok: true,
      clientName: "Example",
      reviewVersion: expect.stringMatching(/^[0-9a-f]{64}$/),
      scopes: [{ scope: pending.scope }],
    });
    for (const value of [pending.state, pending.code_challenge, pending.redirect_uri, owner])
      expect(JSON.stringify(v)).not.toContain(value);
  });
  it("refuses a stale account before any client read or change", async () => {
    const decision = { ...input, reviewVersion: "0".repeat(64) };
    for (const fn of [api.getConsentRequestFn, api.approveOAuthConsentFn, api.denyOAuthConsentFn]) {
      expect((await run(fn, fn === api.getConsentRequestFn ? input : decision, other)).ok).toBe(
        false,
      );
    }
    await expect(run(api.getConnectedAppsFn, { expectedOwnerId: owner }, other)).rejects.toThrow();
    await expect(
      run(api.revokeConnectedAppFn, { clientId: app.client_id, expectedOwnerId: owner }, other),
    ).rejects.toThrow();
    for (const f of [h.read, h.consume, h.code, h.consent, h.revoke, h.list, h.audit])
      expect(f).not.toHaveBeenCalled();
  });
  it("does not apply an old decision after a new client, permission, request or destination appears", async () => {
    const chosen = await show();
    for (const patch of [
      { scope: "milo.content.read" },
      { state: "other" },
      { code_challenge: "different" },
      { resource: "https://different.example" },
      { code_challenge_method: "plain" },
      { client_id: "other" },
      { id: other },
      { redirect_uri: "https://different.example" },
    ]) {
      h.read.mockResolvedValue({ ...pending, ...patch });
      for (const fn of [api.approveOAuthConsentFn, api.denyOAuthConsentFn])
        expect((await run(fn, chosen)).ok).toBe(false);
    }
    h.read.mockResolvedValue(pending);
    for (const patch of [
      { client_name: "Different" },
      { disabled_at: "2026-01-01" },
      { redirect_uris: [] },
    ]) {
      h.client.mockResolvedValue({ ...app, ...patch });
      expect((await run(api.approveOAuthConsentFn, chosen)).ok).toBe(false);
    }
    for (const f of [h.consume, h.code, h.consent, h.audit]) expect(f).not.toHaveBeenCalled();
  });
  it("requires a fresh review when the write flag changes", async () => {
    h.writes.mockReturnValue(true);
    h.read.mockResolvedValue({ ...pending, scope: "milo.content.write" });
    const chosen = await show();
    expect(chosen.reviewVersion).toBeTruthy();
    h.writes.mockReturnValue(false);
    expect((await run(api.approveOAuthConsentFn, chosen)).ok).toBe(false);
    expect(h.consume).not.toHaveBeenCalled();
  });
  it("issues from the same rechecked request and never logs the code", async () => {
    const chosen = await show();
    const res = await run(api.approveOAuthConsentFn, chosen);
    expect(res.ok).toBe(true);
    const url = new URL(res.redirectUrl!);
    expect(url.searchParams.get("state")).toBe(pending.state);
    const code = url.searchParams.get("code")!;
    expect(code).toBeTruthy();
    expect(h.read).toHaveBeenCalledTimes(2);
    expect(h.code).toHaveBeenCalledTimes(1);
    expect(h.consent).toHaveBeenCalledWith(owner, app.client_id, pending.scope);
    expect(JSON.stringify([h.audit.mock.calls, h.code.mock.calls])).not.toContain(code);
  });
  it("never redirects or logs a decision after losing the claim", async () => {
    const chosen = await show();
    for (const reason of ["already_used", "unavailable"] as const) {
      for (const fn of [api.approveOAuthConsentFn, api.denyOAuthConsentFn]) {
        h.consume.mockRejectedValueOnce(new OAuthClaimError(reason));
        expect(await run(fn, chosen)).toEqual({ ok: false, reason });
      }
    }
    for (const f of [h.code, h.consent, h.audit]) expect(f).not.toHaveBeenCalled();
  });
  it("cancels the displayed request and issues no code", async () => {
    const res = await run(api.denyOAuthConsentFn, await show());
    expect(res.redirectUrl).toContain("access_denied");
    expect(h.consume).toHaveBeenCalledWith(req);
    expect(h.code).not.toHaveBeenCalled();
  });
  it("never revokes another client's permissions, even when OAuth is disabled", async () => {
    h.enabled.mockReturnValue(false);
    h.list.mockResolvedValue([]);
    await run(api.getConnectedAppsFn, { expectedOwnerId: owner });
    await run(api.revokeConnectedAppFn, { expectedOwnerId: owner, clientId: app.client_id });
    expect(h.list).toHaveBeenCalledWith(owner);
    expect(h.revoke).toHaveBeenCalledWith(owner, app.client_id, expect.any(String));
  });
});
