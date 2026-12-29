import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readSetupTopicAccessFn, generateOpportunitiesFn } from "./ai.functions";
import { capFor, UsageLimitError, UsageUnavailableError } from "./ai-usage.server";

// Keep the request validator, core discovery logic, entitlement cap and atomic
// claim checks real. Only the session, workspace, RPC and provider are fixtures.
const h = vi.hoisted(() => ({
  knowledge: vi.fn(),
  available: vi.fn(),
  revision: vi.fn(),
  plan: vi.fn(),
  owner: vi.fn(),
  rpc: vi.fn(),
  provider: vi.fn(),
  auth: {},
}));
vi.mock("@/integrations/supabase/auth-middleware", () => ({ requireSupabaseAuth: h.auth }));
vi.mock("@tanstack/react-start", () => ({
  createServerOnlyFn: <T>(fn: T) => fn,
  createServerFn: (options: unknown) => {
    let parse = (value: unknown) => value;
    let middleware: unknown[] = [];
    const builder = {
      middleware: (layers: unknown[]) => {
        middleware = layers;
        return builder;
      },
      inputValidator: (validate: typeof parse) => {
        parse = validate;
        return builder;
      },
      handler:
        (run: (args: unknown) => unknown) =>
        async ({ data, context }: { data: unknown; context: unknown }) => {
          expect(options).toEqual({ method: "POST" });
          expect(middleware).toEqual([h.auth]);
          return run({ data: parse(data), context });
        },
    };
    return builder;
  },
}));
vi.mock("./project-knowledge.server", () => ({ loadProjectKnowledgeContext: h.knowledge }));
vi.mock("./entitlements.server", () => ({ resolveEntitledPlan: h.plan }));
vi.mock("./ai-provider-expense.server", () => ({
  generateBudgetedText: h.provider,
  setupTextAvailable: h.available,
  setupRevisionMatches: h.revision,
}));
vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: {
    rpc: h.rpc,
    from: () => ({
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      maybeSingle: h.owner,
    }),
  },
}));

const owner = "00000000-0000-4000-8000-000000000001";
const other = "00000000-0000-4000-8000-000000000002";
const project = { id: "project", name: "Fixture", primaryLanguage: "English" };
const claims = { sub: owner, is_anonymous: false };
const context = { userId: owner, claims };
const setup = { expectedSetupOwnerId: owner, expectedSetupRevision: 7 };
const cap = capFor("freePreview", "aiCredits");
const discover = (fields: Record<string, unknown>, actor: unknown = context) =>
  (generateOpportunitiesFn as unknown as (args: unknown) => Promise<unknown>)({
    data: { project, ...fields },
    context: actor,
  });
const granted = (limit: number) => ({
  data: [{ used: 1, cap: limit, allowed: true }],
  error: null,
});

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("AI_METERING_ENFORCED", "false");
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Unexpected transport")));
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  h.available.mockResolvedValue(true);
  h.revision.mockResolvedValue(true);
  h.knowledge.mockResolvedValue({ context: "Fixture facts" });
  h.plan.mockResolvedValue("freePreview");
  h.owner.mockResolvedValue({ data: null, error: null });
  h.rpc.mockImplementation(async (_name, { p_cap }) => granted(p_cap));
  h.provider.mockResolvedValue(JSON.stringify({ opportunities: [{ title: "Fixture topic" }] }));
});
afterEach(() => {
  expect(fetch).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("optional setup topic discovery", () => {
  it("enforces one confirmed AI credit before the provider even when interactive limits are advisory", async () => {
    const result = await discover({
      ...setup,
      userId: other,
      enforceLimit: false,
      units: 25,
      planOverride: "agency",
      isOwnerOverride: true,
      attempt: { requestId: other },
      operation: "forged",
    });
    expect(result).toMatchObject({ opportunities: [{ title: "Fixture topic" }] });
    expect(h.knowledge).toHaveBeenCalledExactlyOnceWith(
      { ownerId: owner, projectId: project.id },
      "text",
    );
    expect(h.plan).toHaveBeenCalledExactlyOnceWith(owner);
    expect(cap).toBeGreaterThan(0);
    expect(h.rpc).toHaveBeenCalledExactlyOnceWith("claim_ai_usage", {
      p_user: owner,
      p_bucket: "aiCredits",
      p_units: 1,
      p_cap: cap,
      p_period: expect.stringMatching(/^\d{4}-\d{2}$/),
    });
    expect(h.available).toHaveBeenCalledExactlyOnceWith(owner);
    expect(h.revision).toHaveBeenCalledExactlyOnceWith(owner, 7);
    expect(h.knowledge).toHaveBeenCalledBefore(h.available);
    expect(h.available).toHaveBeenCalledBefore(h.revision);
    expect(h.revision).toHaveBeenCalledBefore(h.rpc);
    expect(h.rpc).toHaveBeenCalledBefore(h.provider);
    expect(h.provider).toHaveBeenCalledExactlyOnceWith(
      { userId: owner, operation: "generateOpportunitiesCore", attempt: undefined },
      expect.stringContaining("Fixture facts"),
      3000,
      undefined,
    );
  });

  it.each([
    ["changed account", { ...setup, expectedSetupOwnerId: other }, context],
    ["missing revision", { expectedSetupOwnerId: owner }, context],
    ["invalid revision", { ...setup, expectedSetupRevision: -1 }, context],
    ["missing owner", { expectedSetupRevision: 7 }, context],
    ["retired token", setup, { userId: owner, claims: { ...claims, sub: other } }],
    ["anonymous session", setup, { userId: owner, claims: { ...claims, is_anonymous: true } }],
    ["missing claims", setup, { userId: owner }],
    ["invalid ID", { expectedSetupOwnerId: " " }, context],
    ["null ID", { expectedSetupOwnerId: null }, context],
  ] as const)("stops before reads and usage for %s", async (_label, data, actor) => {
    await expect(discover(data, actor)).rejects.toThrow();
    for (const fn of [h.knowledge, h.plan, h.owner, h.rpc, h.provider])
      expect(fn).not.toHaveBeenCalled();
  });

  it.each(["budget", "stale revision", "unavailable"])(
    "claims nothing if blocked by %s",
    async (reason) => {
      if (reason === "budget") h.available.mockResolvedValue(false);
      if (reason === "stale revision") h.revision.mockResolvedValue(false);
      if (reason === "unavailable") h.available.mockRejectedValue(new Error("offline"));
      await expect(discover(setup)).rejects.toThrow();
      expect(h.rpc).not.toHaveBeenCalled();
      expect(h.provider).not.toHaveBeenCalled();
    },
  );
  it("returns only eligibility for the verified session without a usage claim", async () => {
    const check = readSetupTopicAccessFn as unknown as (args: unknown) => Promise<unknown>;
    for (const id of [other, owner]) {
      await expect(check({ context, data: { ownerId: id, plan: "agency" } })).resolves.toEqual({
        available: id === owner,
      });
    }
    expect(h.available).toHaveBeenCalledExactlyOnceWith(owner);
    for (const fn of [h.knowledge, h.revision, h.rpc, h.provider])
      expect(fn).not.toHaveBeenCalled();
  });
  it("stops at the current monthly cap without issuing a provider request", async () => {
    h.rpc.mockResolvedValueOnce({ data: [{ used: cap, cap, allowed: false }], error: null });
    await expect(discover(setup)).rejects.toBeInstanceOf(UsageLimitError);
    expect(h.rpc).toHaveBeenCalledTimes(1);
    expect(h.provider).not.toHaveBeenCalled();
  });

  it("does not dispatch while a claim is unresolved or when it cannot be confirmed", async () => {
    let resolve!: (value: unknown) => void;
    let entered!: () => void;
    const claimed = new Promise<void>((notify) => {
      entered = notify;
    });
    h.rpc.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
          entered();
        }),
    );
    const pending = discover(setup);
    await claimed;
    expect(h.provider).not.toHaveBeenCalled();
    resolve(granted(-1));
    await expect(pending).rejects.toBeInstanceOf(UsageUnavailableError);
    expect(h.rpc).toHaveBeenCalledTimes(1);
    expect(h.provider).not.toHaveBeenCalled();
  });

  it("never claims a unit when the project knowledge read fails", async () => {
    h.knowledge.mockRejectedValueOnce(new Error("project unavailable"));
    await expect(discover(setup)).rejects.toThrow("project unavailable");
    expect(h.rpc).not.toHaveBeenCalled();
    expect(h.provider).not.toHaveBeenCalled();
  });

  it.each([
    ["false", -1],
    ["true", cap],
  ] as const)("preserves existing caller enforcement mode %s", async (mode, limit) => {
    vi.stubEnv("AI_METERING_ENFORCED", mode);
    await discover({});
    expect(h.rpc).toHaveBeenCalledExactlyOnceWith(
      "claim_ai_usage",
      expect.objectContaining({
        p_user: owner,
        p_cap: limit,
        p_bucket: "aiCredits",
        p_units: 1,
      }),
    );
    expect(h.provider).toHaveBeenCalledTimes(1);
  });
});
