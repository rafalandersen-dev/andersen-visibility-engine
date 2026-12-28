import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import {
  createProjectOwnerMiddleware,
  createPrivateOwnerMiddleware,
} from "./project-owner-auth.server";
import { ownerOperation } from "./project-owner.server";

const h = vi.hoisted(() => ({
  request: vi.fn(),
  claims: vi.fn(),
  getUser: vi.fn(),
  finish: vi.fn(),
  network: vi.fn(),
}));
vi.mock("@tanstack/react-start/server", () => ({ getRequest: h.request }));
vi.mock("@supabase/supabase-js", () => ({
  createClient: () => ({ auth: { getClaims: h.claims, getUser: h.getUser } }),
}));
vi.mock("./project-authorization.server", () => ({ finishProjectRequest: h.finish }));
vi.mock("./project-owner.server", async (original) => {
  const source = await original<typeof import("./project-owner.server")>();
  return { ...source, ownerOperation: vi.fn(source.ownerOperation) };
});

const origin = "https://milogrowth.com";
const uid = (n: number) => "aaaa0000-0000-4000-8000-" + String(n).padStart(12, "0");
const owner = uid(1);
const grantId = uid(2);
const revoke = { expectedOwnerId: owner, grantId, action: "revoke" };
const decision = {
  expectedOwnerId: owner,
  req: uid(3),
  handle: uid(4),
  decision: "allow",
  reviewVersion: "c".repeat(64),
};
const destination = "https://client.example/callback?code=synthetic&state=private";
const claims = () => ({
  sub: owner,
  role: "authenticated",
  aud: "authenticated",
  is_anonymous: false,
  session_id: uid(5),
  exp: Math.floor(Date.now() / 1000) + 60,
});
const host = {
  one: vi.fn(),
  audit: vi.fn(),
  acceptingNewGrants: false,
  complete: vi.fn(),
};
function request(path = origin + "/review", method = "POST", signal?: AbortSignal) {
  return new Request(path, {
    method,
    signal,
    headers: {
      Authorization: "Bearer synthetic.owner.token",
      origin,
      "sec-fetch-site": "same-origin",
    },
  });
}

type Operation = (name: unknown, input: unknown) => Promise<unknown>;
type Context = {
  userId: string;
  claims: ReturnType<typeof claims> & { email?: string };
  projectOwner: Operation;
};
type Layer = {
  options: {
    middleware?: Layer[];
    server: (call: {
      context: Partial<Context>;
      next: (added: { context: Partial<Context> }) => Promise<unknown>;
    }) => Promise<unknown>;
  };
};

// Execute both real middleware callbacks. Request, claims lookup, storage,
// audit and the final handoff use synthetic dependencies.
async function enter(
  req: Request = request(),
  handler: (ctx: Context) => Promise<unknown> = (ctx) => ctx.projectOwner("manage", revoke),
  deps: Parameters<typeof createProjectOwnerMiddleware>[0] = host,
  beforeOwner?: (ctx: Partial<Context>) => void,
  makeBoundary = createProjectOwnerMiddleware,
) {
  h.request.mockReturnValue(req);
  const boundary = makeBoundary(deps) as unknown as Layer;
  expect(boundary.options.middleware).toEqual([requireSupabaseAuth]);
  const chain = [...boundary.options.middleware!, boundary];
  async function run(i: number, context: Partial<Context>): Promise<unknown> {
    if (i === 1) beforeOwner?.(context);
    if (i === chain.length) return handler(context as Context);
    return chain[i].options.server({
      context,
      next: (extra) => run(i + 1, { ...context, ...extra.context }),
    });
  }
  return run(0, {});
}
beforeEach(() => {
  vi.clearAllMocks();
  h.getUser.mockReset();
  vi.stubEnv("SUPABASE_URL", "https://auth.example.invalid");
  vi.stubEnv("SUPABASE_PUBLISHABLE_KEY", "synthetic");
  vi.stubGlobal("fetch", h.network.mockRejectedValue(new Error("network disabled")));
  h.claims.mockResolvedValue({ data: { claims: claims() }, error: null });
  host.one.mockResolvedValue(true);
  host.audit.mockResolvedValue(undefined);
  host.complete.mockResolvedValue(undefined);
  h.finish.mockResolvedValue({ receipt: decision, returnTo: destination, grantId });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  expect(h.network).not.toHaveBeenCalled();
});

describe("unmounted project owner authentication", () => {
  it("uses the generated Supabase verifier before dispatching an owner-scoped operation", async () => {
    expect(await enter()).toEqual(revoke);
    expect(h.claims).toHaveBeenCalledWith("synthetic.owner.token");
    expect(h.getUser).not.toHaveBeenCalled();
    expect(host.one).toHaveBeenCalledWith("SELECT pilot_bound.revoke($1,$2)", [owner, grantId]);
    expect(host.audit).toHaveBeenCalledWith({ action: "manage", result: "confirmed" });
    expect(h.claims.mock.invocationCallOrder[0]).toBeLessThan(host.one.mock.invocationCallOrder[0]);
    expect(host.complete).not.toHaveBeenCalled();
  });
  it("allows the exact audience array and absent optional fetch metadata", async () => {
    h.claims.mockResolvedValue({ data: { claims: { ...claims(), aud: ["authenticated"] } } });
    const req = request();
    req.headers.delete("sec-fetch-site");
    expect(await enter(req)).toEqual(revoke);
  });
  it("rejects missing bearer, failed verification and a substituted middleware subject", async () => {
    const missing = request();
    missing.headers.delete("authorization");
    await expect(enter(missing)).rejects.toThrow("Unauthorized");
    const connector = request();
    connector.headers.set("authorization", "Bearer milo_project_at_example");
    await expect(enter(connector)).rejects.toThrow("Unauthorized");
    expect(h.claims).not.toHaveBeenCalled();
    h.claims.mockResolvedValueOnce({ data: { claims: claims() }, error: new Error("invalid") });
    await expect(enter()).rejects.toThrow("Unauthorized");
    await expect(
      enter(request(), undefined, host, (ctx) => {
        ctx.userId = uid(9);
      }),
    ).rejects.toThrow("Unauthorized");
    expect(ownerOperation).not.toHaveBeenCalled();
    expect(host.one).not.toHaveBeenCalled();
  });
  it.each([
    { sub: "bad" },
    { sub: undefined },
    { role: "anon" },
    { role: "service_role" },
    { role: undefined },
    { is_anonymous: true },
    { is_anonymous: undefined },
    { is_anonymous: "false" },
    { aud: "other" },
    { aud: ["authenticated", "other"] },
    { exp: 1 },
    { exp: undefined },
    { session_id: "bad" },
  ])("rejects invalid verified claims %#", async (change) => {
    h.claims.mockResolvedValue({ data: { claims: { ...claims(), ...change } } });
    await expect(enter()).rejects.toThrow("Unauthorized");
    expect(ownerOperation).not.toHaveBeenCalled();
    expect(host.one).not.toHaveBeenCalled();
  });
  it("checks the actual request URL, site, method and cancellation before owner operations", async () => {
    const aborted = new AbortController();
    aborted.abort();
    const wrongOrigin = request(),
      missingOrigin = request(),
      crossSite = request(),
      malformed = request();
    wrongOrigin.headers.set("origin", "https://other.example");
    missingOrigin.headers.delete("origin");
    crossSite.headers.set("sec-fetch-site", "same-site");
    Object.defineProperty(malformed, "url", { value: "bad URL" });
    for (const req of [
      wrongOrigin,
      missingOrigin,
      crossSite,
      malformed,
      request("https://milogrowth.com.example/review"),
      request("http://milogrowth.com/review"),
      request(origin + ":445/review"),
      request(origin + "/review#fragment"),
      request(origin + "/review?ownerId=" + owner),
      request(origin + "/review?returnTo=" + encodeURIComponent(destination)),
      request(undefined, "GET"),
      request(undefined, "POST", aborted.signal),
    ])
      await expect(enter(req)).rejects.toThrow("Unauthorized");
    expect(ownerOperation).not.toHaveBeenCalled();
    expect(host.one).not.toHaveBeenCalled();
  });
  it("never takes identity or callback addresses from the submitted input", async () => {
    for (const input of [
      null,
      [],
      {},
      { ...revoke, expectedOwnerId: uid(9) },
      { ...revoke, owner },
      { ...revoke, ownerId: owner },
      { ...revoke, userId: owner },
      { ...decision, returnTo: destination },
    ]) {
      expect(
        await enter(request(), (ctx) => ctx.projectOwner("finish", input), {
          ...host,
          acceptingNewGrants: true,
        }),
      ).toBeNull();
    }
    expect(ownerOperation).not.toHaveBeenCalled();
    expect(h.finish).not.toHaveBeenCalled();
  });
  it("refuses a stale, cancelled or escaped request-bound callback", async () => {
    let late!: Operation;
    const c = new AbortController();
    await enter(request(undefined, "POST", c.signal), async (ctx) => {
      late = ctx.projectOwner;
      c.abort();
      expect(await late("manage", revoke)).toBeNull();
    });
    await enter(request(), async (ctx) => {
      late = ctx.projectOwner;
    });
    expect(await late("manage", revoke)).toBeNull();
    await enter(request(), async (ctx) => {
      ctx.claims.session_id = uid(9);
      expect(await ctx.projectOwner("manage", revoke)).toBeNull();
    });
    expect(ownerOperation).not.toHaveBeenCalled();
    expect(host.one).not.toHaveBeenCalled();
  });
  it("withholds a late database result without retrying", async () => {
    const c = new AbortController();
    host.one.mockImplementationOnce(async () => {
      c.abort();
      return true;
    });
    expect(await enter(request(undefined, "POST", c.signal))).toBeNull();
    expect(host.one).toHaveBeenCalledTimes(1);
    expect(host.complete).not.toHaveBeenCalled();
  });
  it("requires a trusted completion sink and honors disabled grants", async () => {
    const finish = (ctx: Context) => ctx.projectOwner("finish", decision);
    expect(
      await enter(request(), finish, { ...host, acceptingNewGrants: true, complete: undefined }),
    ).toBeNull();
    expect(await enter(request(), finish, host)).toBeNull();
    expect(h.finish).not.toHaveBeenCalled();
    expect(host.complete).not.toHaveBeenCalled();
  });
  it("sends a one-use destination only to the server sink and returns only the decision receipt", async () => {
    const req = request();
    const result = await enter(req, (ctx) => ctx.projectOwner("finish", decision), {
      ...host,
      acceptingNewGrants: true,
    });
    expect(result).toEqual(decision);
    expect(host.complete).toHaveBeenCalledWith(destination, req.signal);
    expect(host.complete).toHaveBeenCalledTimes(1);
    expect(JSON.stringify([result, host.audit.mock.calls])).not.toContain("private");
    expect(JSON.stringify(result)).not.toContain(grantId);
  });
  it("does not deliver after a cancelled decision or retry an uncertain handoff", async () => {
    const finish = (ctx: Context) => ctx.projectOwner("finish", decision);
    const enabled = { ...host, acceptingNewGrants: true };
    const c = new AbortController();
    host.audit.mockImplementationOnce(async () => {
      c.abort();
    });
    expect(await enter(request(undefined, "POST", c.signal), finish, enabled)).toBeNull();
    expect(host.complete).not.toHaveBeenCalled();
    host.complete.mockRejectedValueOnce(new Error(destination));
    expect(await enter(request(), finish, enabled)).toBeNull();
    expect(host.complete).toHaveBeenCalledTimes(1);
    expect(h.finish).toHaveBeenCalledTimes(2);
  });
});

describe("private owner authentication", () => {
  const email = "operator@business.example";
  const other = "different@personal.example";
  const policy = { ownerId: owner, email };
  const verified = {
    user_id: owner,
    provider: "email",
    identity_data: { email, email_verified: true },
  };
  const account = {
    id: owner,
    email,
    email_confirmed_at: "2020-01-01T00:00:00Z",
    identities: [verified],
  };
  const make = (deps: typeof host | Parameters<typeof createProjectOwnerMiddleware>[0]) =>
    createPrivateOwnerMiddleware(deps, policy);
  const review = (ctx: Context) => ctx.projectOwner("finish", decision);
  const finish = (req = request()) =>
    enter(req, review, { ...host, acceptingNewGrants: true }, undefined, make);
  const manage = () => enter(request(), undefined, host, undefined, make);

  beforeEach(() => {
    h.claims.mockResolvedValue({ data: { claims: { ...claims(), email } }, error: null });
    h.getUser.mockResolvedValue({ data: { user: account }, error: null });
  });
  it("uses the exact configured owner, signed email and a matching current verified identity", async () => {
    expect(await manage()).toEqual(revoke);
    expect(h.getUser).toHaveBeenCalledTimes(1);
    expect(h.getUser).toHaveBeenCalledWith();
    expect(h.claims.mock.invocationCallOrder[0]).toBeLessThan(
      h.getUser.mock.invocationCallOrder[0],
    );
    expect(h.getUser.mock.invocationCallOrder[0]).toBeLessThan(
      host.one.mock.invocationCallOrder[0],
    );
    expect(JSON.stringify([host.one.mock.calls, host.audit.mock.calls])).not.toContain(email);
  });
  it("refuses an absent, malformed or overbroad policy without ordinary-mode fallback", () => {
    for (const invalid of [
      undefined,
      null,
      "general",
      {},
      { ownerId: owner },
      { email },
      { ...policy, ownerId: "bad" },
      { ...policy, email: "invalid" },
      { ...policy, email: " " + email },
      { ...policy, email: email + " " },
      { ...policy, email: [email, other] },
      { ...policy, allowAll: true },
    ])
      expect(() => createPrivateOwnerMiddleware(host, invalid as typeof policy)).toThrow(
        "Invalid private owner configuration",
      );
    expect(ownerOperation).not.toHaveBeenCalled();
  });
  it("pins a copy of the server identity when constructing the middleware", async () => {
    const mutable = { ...policy };
    const boundary = createPrivateOwnerMiddleware(host, mutable);
    mutable.email = other;
    h.claims.mockResolvedValueOnce({
      data: { claims: { ...claims(), email: other } },
      error: null,
    });
    await expect(enter(request(), undefined, host, undefined, () => boundary)).rejects.toThrow(
      "Unauthorized",
    );
    expect(h.getUser).not.toHaveBeenCalled();
    expect(ownerOperation).not.toHaveBeenCalled();
  });
  it.each([
    { sub: uid(7) },
    { email: other },
    { email: email.toUpperCase() },
    { email: email + " " },
    { email: "operator+tag@business.example" },
    { email: undefined, user_metadata: { email, email_verified: true } },
    { email: null, app_metadata: { email } },
    { email_verified: false },
    { email_verified: "true" },
    { role: "service_role" },
    { is_anonymous: true },
    { session_id: "bad" },
  ])("rejects a foreign or untrusted signed identity before acting %#", async (change) => {
    h.claims.mockResolvedValue({
      data: { claims: { ...claims(), email, ...change } },
      error: null,
    });
    await expect(manage()).rejects.toThrow("Unauthorized");
    expect(h.getUser).not.toHaveBeenCalled();
    expect(ownerOperation).not.toHaveBeenCalled();
  });
  it("rejects personal credentials even if the request supplies a business identity", async () => {
    h.claims.mockResolvedValue({ data: { claims: { ...claims(), email: other } }, error: null });
    const req = request(origin + "/review?email=" + email);
    req.headers.set("x-owner-email", email);
    await expect(
      enter(
        req,
        (ctx) => ctx.projectOwner("manage", { ...revoke, ...policy }),
        host,
        undefined,
        make,
      ),
    ).rejects.toThrow("Unauthorized");
    expect(ownerOperation).not.toHaveBeenCalled();
  });
  it("never delegates form-provided identity overrides", async () => {
    for (const extra of [
      { email },
      { identity: policy },
      { claims: { email, sub: owner } },
      { ownerId: owner },
      { expectedOwnerId: uid(9) },
    ]) {
      expect(
        await enter(
          request(),
          (ctx) => ctx.projectOwner("manage", { ...revoke, ...extra }),
          host,
          undefined,
          make,
        ),
      ).toBeNull();
    }
    expect(ownerOperation).not.toHaveBeenCalled();
  });
  it.each([
    { id: uid(7) },
    { email: other },
    { email: email.toUpperCase() },
    { is_anonymous: true },
    { email_confirmed_at: null },
    { email_confirmed_at: "2099-12-01T00:00:00Z" },
    { email_confirmed_at: "yes" },
    { deleted_at: "2020-01-01T00:00:00Z" },
    { banned_until: "2099-12-01T00:00:00Z" },
    { identities: undefined },
    { identities: [], user_metadata: { email, email_verified: true } },
    { identities: [{ ...verified, user_id: uid(9) }] },
    { identities: [{ ...verified, identity_data: { email: other, email_verified: true } }] },
    { identities: [{ ...verified, identity_data: { email, email_verified: false } }] },
    { identities: [{ ...verified, identity_data: { email, email_verified: "true" } }] },
  ])("requires current confirmation and the exact server-owned identity %#", async (change) => {
    h.getUser.mockResolvedValue({ data: { user: { ...account, ...change } }, error: null });
    await expect(manage()).rejects.toThrow("Unauthorized");
    expect(ownerOperation).not.toHaveBeenCalled();
    expect(host.one).not.toHaveBeenCalled();
  });
  it("keeps unavailable or cancelled account verification closed", async () => {
    h.getUser.mockRejectedValueOnce(new Error("synthetic private detail"));
    await expect(manage()).rejects.toThrow("Unauthorized");
    h.getUser.mockResolvedValueOnce({
      data: { user: account },
      error: new Error("synthetic private detail"),
    });
    await expect(manage()).rejects.toThrow("Unauthorized");
    const c = new AbortController();
    h.getUser.mockImplementationOnce(async () => {
      c.abort();
      return { data: { user: account }, error: null };
    });
    await expect(finish(request(undefined, "POST", c.signal))).rejects.toThrow("Unauthorized");
    expect(ownerOperation).not.toHaveBeenCalled();
    expect(host.complete).not.toHaveBeenCalled();
  });
  it("rechecks the same verified account before server-only completion", async () => {
    expect(await finish()).toEqual(decision);
    expect(h.getUser).toHaveBeenCalledTimes(2);
    expect(h.finish.mock.invocationCallOrder[0]).toBeLessThan(
      h.getUser.mock.invocationCallOrder[1],
    );
    expect(h.getUser.mock.invocationCallOrder[1]).toBeLessThan(
      host.complete.mock.invocationCallOrder[0],
    );
    expect(host.complete).toHaveBeenCalledTimes(1);
  });
  it("withholds the handoff if verification is lost after the decision", async () => {
    h.getUser
      .mockResolvedValueOnce({ data: { user: account }, error: null })
      .mockResolvedValueOnce({ data: { user: { ...account, identities: [] } }, error: null });
    expect(await finish()).toBeNull();
    expect(h.finish).toHaveBeenCalledTimes(1);
    expect(host.complete).not.toHaveBeenCalled();
  });
  it("withholds the handoff for a changed email during the second account check", async () => {
    const session = { ...claims(), email };
    h.claims.mockResolvedValue({ data: { claims: session }, error: null });
    h.getUser
      .mockResolvedValueOnce({ data: { user: account }, error: null })
      .mockImplementationOnce(async () => {
        session.email = other;
        return { data: { user: account }, error: null };
      });
    expect(await finish()).toBeNull();
    expect(host.complete).not.toHaveBeenCalled();
  });
  it("suppresses a late receipt if the session changed during handoff", async () => {
    const session = { ...claims(), email };
    h.claims.mockResolvedValue({ data: { claims: session }, error: null });
    host.complete.mockImplementationOnce(async () => {
      session.session_id = uid(6);
    });
    expect(await finish()).toBeNull();
    expect(host.complete).toHaveBeenCalledTimes(1);
    expect(h.finish).toHaveBeenCalledTimes(1);
  });
});
