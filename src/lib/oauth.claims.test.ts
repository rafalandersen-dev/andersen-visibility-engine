import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  classifyConsentRequest,
  consumeAuthorizationCode,
  consumeAuthorizationRequest,
  issueAuthorizationCode,
  MCP_RESOURCE_URL,
  pkceChallengeS256,
  processTokenRequest,
  type TokenDeps,
} from "./oauth.server";

const dbMock = vi.hoisted(() => ({ from: vi.fn() }));
vi.mock("@/integrations/supabase/client.server", () => ({ supabaseAdmin: dbMock }));
const { from } = dbMock;

const now = Date.parse("2026-09-10T09:00:00Z");
const instant = new Date(now).toISOString();
const requestId = "10000000-0000-4000-8000-000000000001";
const client = {
  client_id: "example",
  client_name: "Example",
  disabled_at: null,
  redirect_uris: ["https://example.com/cb"],
  scope: "milo.projects.read offline_access",
};
const pending = {
  client_id: client.client_id,
  redirect_uri: client.redirect_uris[0],
  scope: client.scope,
  resource: MCP_RESOURCE_URL,
  consumed_at: null,
  code_challenge_method: "S256",
  expires_at: new Date(now + 1000).toISOString(),
};

// All competing callers see the same stale pre-read. Only a conditional update can win.
function store(
  outcome: "normal" | "throw" | "error" | "missing" | "many" | "malformed" = "normal",
  expiry = pending.expires_at,
) {
  let claimed = false;
  const chain = {
    update: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    is: vi.fn().mockReturnThis(),
    gt: vi.fn().mockReturnThis(),
    select: vi.fn(async () => {
      if (outcome === "throw") throw Error("database detail");
      const row = { id: requestId };
      if (outcome === "error") return { error: "database detail", data: [row] };
      if (outcome === "missing") return { error: null, data: null };
      if (outcome === "many") return { error: null, data: [row, row] };
      if (outcome === "malformed") return { error: null, data: [{}] };
      if (claimed || expiry <= chain.gt.mock.lastCall?.[1]) return { error: null, data: [] };
      claimed = true;
      return { error: null, data: [row] };
    }),
  };
  from.mockReturnValue(chain);
  return chain;
}

// Both pre-reads must finish before the first write. Serialize the actual UPDATEs
// like the database row lock, leaving both callers to inspect their own result.
function competingClaims(claim: (key: string) => Promise<void>) {
  let release!: () => void;
  let queue = new Promise<void>((ready) => {
    release = ready;
  });
  let calls = 0;
  return (key: string) => {
    if (++calls === 2) release();
    const result = queue.then(() => claim(key));
    queue = result.catch(() => {});
    return result;
  };
}

const approval = () => ({
  loadRequest: async () => ({ ...pending }),
  consumeRequest: consumeAuthorizationRequest,
  insertCode: vi.fn(async () => {}),
  generateCode: vi.fn(() => "sample-code"),
  hash: async () => "sample-hash",
  nowMs: now,
});
const params = {
  grant_type: "authorization_code",
  code: "sample-code",
  client_id: client.client_id,
  redirect_uri: pending.redirect_uri,
  code_verifier: "v".repeat(48),
};
async function exchange(): Promise<TokenDeps> {
  const challenge = await pkceChallengeS256(params.code_verifier);
  return {
    getClient: async () => client,
    getCodeByHash: async () => ({ ...pending, user_id: "owner", code_challenge: challenge }),
    consumeCode: consumeAuthorizationCode,
    insertToken: vi.fn(async () => {}),
    hash: async () => "sample-hash",
    generateToken: vi.fn(() => "sample-access"),
    generateRefreshToken: vi.fn(() => "sample-refresh"),
    generateFamilyId: () => "sample-family",
    getTokenByRefreshHash: async () => null,
    consumeRefreshToken: async () => false,
    revokeFamily: async () => 0,
    nowMs: now,
  };
}

describe("single-use OAuth requests and authorization codes", () => {
  beforeEach(async () => {
    // Resolve the mock before exercising concurrent lazy imports.
    expect((await import("@/integrations/supabase/client.server")).supabaseAdmin).toBe(dbMock);
    from.mockReset();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("only one simultaneous approval can mint a code", async () => {
    const db = store();
    const deps = approval();
    deps.consumeRequest = competingClaims(consumeAuthorizationRequest);
    const approve = () => issueAuthorizationCode(requestId, "owner", deps);
    const results = await Promise.all([approve(), approve()]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results).toContainEqual({ ok: false, reason: "already_used" });
    expect(deps.generateCode).toHaveBeenCalledTimes(1);
    expect(deps.insertCode).toHaveBeenCalledTimes(1);
    expect(from).toHaveBeenCalledWith("oauth_authorization_requests");
    expect(db.eq).toHaveBeenCalledWith("id", requestId);
    expect(db.update).toHaveBeenCalledWith({ consumed_at: instant });
    expect(db.is).toHaveBeenCalledWith("consumed_at", null);
    expect(db.gt).toHaveBeenCalledWith("expires_at", instant);
    expect(db.select).toHaveBeenCalledWith("id");
  });

  it("loses an approval that read before a denial, and rejects a repeated denial", async () => {
    store();
    const deps = approval();
    deps.loadRequest = async () => {
      const stale = { ...pending };
      await consumeAuthorizationRequest(requestId);
      return stale;
    };
    expect(await issueAuthorizationCode(requestId, "owner", deps)).toEqual({
      ok: false,
      reason: "already_used",
    });
    expect(deps.generateCode).not.toHaveBeenCalled();
    await expect(consumeAuthorizationRequest(requestId)).rejects.toMatchObject({
      reason: "already_used",
    });
  });

  it("only one code exchange can issue an access and refresh pair", async () => {
    const db = store();
    const deps = await exchange();
    deps.consumeCode = competingClaims(consumeAuthorizationCode);
    const send = () => processTokenRequest(true, params, deps);
    const results = await Promise.all([send(), send()]);
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(results.find((r) => r.status === 400)).toMatchObject({
      body: { error: "invalid_grant" },
    });
    expect(results.filter((r) => r.audit)).toHaveLength(1);
    expect(deps.generateToken).toHaveBeenCalledTimes(1);
    expect(deps.generateRefreshToken).toHaveBeenCalledTimes(1);
    expect(deps.insertToken).toHaveBeenCalledTimes(1);
    expect(from).toHaveBeenCalledWith("oauth_authorization_codes");
    expect(db.eq).toHaveBeenCalledWith("code_hash", "sample-hash");
    expect(db.update).toHaveBeenCalledWith({ consumed_at: instant });
    expect(db.is).toHaveBeenCalledWith("consumed_at", null);
    expect(db.gt).toHaveBeenCalledWith("expires_at", instant);
    expect(db.select).toHaveBeenCalledWith("id");
  });

  it.each(["throw", "error", "missing", "many", "malformed"] as const)(
    "fails closed on %s without exposing details",
    async (output) => {
      store(output);
      const deps = approval();
      await expect(consumeAuthorizationRequest(requestId)).rejects.toMatchObject({
        reason: "unavailable",
      });
      expect(await issueAuthorizationCode(requestId, "owner", deps)).toEqual({
        ok: false,
        reason: "unavailable",
      });
      expect(deps.generateCode).not.toHaveBeenCalled();
      const tokens = await exchange();
      const response = await processTokenRequest(true, params, tokens);
      expect(response).toMatchObject({ status: 500, body: { error: "server_error" } });
      expect(JSON.stringify(response)).not.toContain("database detail");
      expect(response.audit).toBeUndefined();
      expect(tokens.generateToken).not.toHaveBeenCalled();
      expect(tokens.insertToken).not.toHaveBeenCalled();
    },
  );

  it("rejects the exact expiration instant at consent and both pre-reads", async () => {
    const expiry = now + 1000;
    store();
    expect(classifyConsentRequest(pending, client, expiry)).toEqual({
      ok: false,
      reason: "expired",
    });
    expect(
      await issueAuthorizationCode(requestId, "owner", { ...approval(), nowMs: expiry }),
    ).toEqual({ ok: false, reason: "expired" });
    const result = await processTokenRequest(true, params, {
      ...(await exchange()),
      nowMs: expiry,
    });
    expect(result.body).toMatchObject({ error: "invalid_grant" });
    expect(from).not.toHaveBeenCalled();
  });

  it("refuses a stale pre-read when expiry is reached at the update", async () => {
    store();
    const deps = approval();
    const tokens = await exchange();
    vi.setSystemTime(now + 1000);
    expect(await issueAuthorizationCode(requestId, "owner", deps)).toEqual({
      ok: false,
      reason: "already_used",
    });
    expect((await processTokenRequest(true, params, tokens)).body).toMatchObject({
      error: "invalid_grant",
    });
    expect(deps.insertCode).not.toHaveBeenCalled();
    expect(tokens.insertToken).not.toHaveBeenCalled();
  });
});
