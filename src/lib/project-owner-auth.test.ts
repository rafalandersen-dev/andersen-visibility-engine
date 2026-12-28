import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { createProjectOwnerMiddleware } from "./project-owner-auth.server";
import { ownerOperation } from "./project-owner.server";

const h = vi.hoisted(() => ({
  request: vi.fn(),
  claims: vi.fn(),
  finish: vi.fn(),
  network: vi.fn(),
}));
vi.mock("@tanstack/react-start/server", () => ({ getRequest: h.request }));
vi.mock("@supabase/supabase-js", () => ({
  createClient: () => ({ auth: { getClaims: h.claims } }),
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
type Context = { userId: string; claims: ReturnType<typeof claims>; projectOwner: Operation };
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
) {
  h.request.mockReturnValue(req);
  const boundary = createProjectOwnerMiddleware(deps) as unknown as Layer;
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
