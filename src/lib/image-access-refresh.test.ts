/** Offline changes of entitlement between admission, monetary reserve and dispatch.
 * Real image core, entitlement, quota and supplier accounting. Only the adapters
 * for server calls, database, project inputs, storage and provider are synthetic.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { generateArticleImageCore } from "./image-gen.functions";
import { NATIVE_IMAGE_RESERVE_MICROUSD } from "./ai-provider-expense.server";

const h = vi.hoisted(() => ({
  user: "00000000-0000-4000-8000-000000000001",
  plan: "pro",
  owner: false,
  unavailable: false,
  used: 120,
  onReserve: vi.fn(),
  read: vi.fn(),
  rpc: vi.fn(),
  knowledge: vi.fn(),
  provider: vi.fn(),
  upload: vi.fn(),
  retain: vi.fn(),
  network: vi.fn(),
}));
vi.mock("@tanstack/react-start", () => ({
  createServerOnlyFn: <T>(fn: T) => fn,
  createServerFn: () => ({
    middleware() {
      return this;
    },
    inputValidator() {
      return this;
    },
    handler() {
      return undefined;
    },
  }),
}));
vi.mock("@/integrations/supabase/auth-middleware", () => ({ requireSupabaseAuth: {} }));
vi.mock("./project-knowledge.server", () => ({ loadProjectKnowledgeContext: h.knowledge }));
vi.mock("./image-storage.functions", () => ({ stageValidatedImageBytes: h.upload }));
vi.mock("./generation-result.server", () => ({
  imageRecoveryTarget: (value: unknown) => value,
  retainImageGeneration: h.retain,
}));
vi.mock("./image-gen.server", async (original) => ({
  ...(await original<typeof import("./image-gen.server")>()),
  generateImageResult: h.provider,
}));
vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: {
    rpc: h.rpc,
    from(table: string) {
      if (!["entitlements", "user_roles"].includes(table)) throw Error("Unexpected read");
      return {
        select() {
          return this;
        },
        eq(column: string, value: string) {
          if (column === "user_id" && value !== h.user) throw Error("Wrong account");
          return this;
        },
        async maybeSingle() {
          h.read(table);
          if (table === "user_roles")
            return { data: h.owner ? { role: "owner" } : null, error: null };
          if (h.unavailable) return { data: null, error: { message: "Synthetic unavailable" } };
          return { data: { plan_id: h.plan, status: "active", provider: "stripe" }, error: null };
        },
      };
    },
  },
}));

const attempt = {
  requestId: "00000000-0000-4000-8000-000000000002",
  jobId: "00000000-0000-4000-8000-000000000003",
};
const generate = (beforeDispatch?: () => Promise<void>, interactive = false) =>
  generateArticleImageCore(
    h.user,
    {
      projectId: "p",
      assetId: "a",
      concept: "Synthetic illustration",
      project: { businessName: "Fixture", businessType: "Studio", toneOfVoice: "clear" },
    },
    interactive ? {} : { enforceLimit: true, attempt, beforeDispatch },
  );
const calls = () => h.rpc.mock.calls.map(([method]) => method);

beforeEach(() => {
  h.plan = "pro";
  h.used = 120;
  h.owner = false;
  h.unavailable = false;
  vi.resetAllMocks();
  vi.stubEnv("AI_METERING_ENFORCED", "false");
  vi.stubEnv("AI_GLOBAL_MONTHLY_CAP_USD", "50");
  vi.stubEnv("OPENAI_API_KEY", "fixture-only");
  vi.stubGlobal("fetch", h.network);
  vi.spyOn(console, "error").mockImplementation(() => {});
  h.knowledge.mockResolvedValue({ context: "" });
  h.provider.mockResolvedValue({ bytes: new Uint8Array([1]) });
  h.upload.mockResolvedValue({ path: "fixture", previewUrl: "fixture" });
  h.rpc.mockImplementation(async (name, args) => {
    const row = (result: unknown) => ({ data: [result], error: null });
    switch (name) {
      case "claim_generation_usage":
        return row({
          allowed: true,
          cap: args.p_cap,
          used: h.used,
          receipt_id: args.p_id,
          claim_status: "reserved",
        });
      case "settle_generation_usage":
        return row({ receipt_id: args.p_id, state: args.p_outcome });
      case "reserve_ai_expense":
        h.onReserve();
        return row({ allowed: true, reason: "reserved", period: "2026-12" });
      case "reconcile_ai_expense":
        return row({ state: "unknown", overrun: false });
      default:
        throw Error("Unexpected RPC");
    }
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  expect(h.network).not.toHaveBeenCalled();
});

function expectReleased(cap = 120) {
  const claim = h.rpc.mock.calls[0][1];
  expect(claim).toMatchObject({ p_user: h.user, p_bucket: "imageGeneration", p_cap: cap });
  expect(h.rpc).toHaveBeenLastCalledWith("settle_generation_usage", {
    p_id: claim.p_id,
    p_user: h.user,
    p_outcome: "released",
  });
  expect(h.provider).not.toHaveBeenCalled();
  expect(h.upload).not.toHaveBeenCalled();
  expect(h.retain).not.toHaveBeenCalled();
}

it.each(["starter", "growth", "freePreview", "unavailable"])(
  "holds %s access discovered during the knowledge read before reserving money",
  async (plan) => {
    h.knowledge.mockImplementationOnce(async () => {
      if (plan === "unavailable") h.unavailable = true;
      else h.plan = plan;
      return { context: "" };
    });
    await expect(generate()).rejects.toMatchObject({
      code: plan === "unavailable" ? "usage_unavailable" : "feature_gate",
    });
    expect(calls()).toEqual(["claim_generation_usage", "settle_generation_usage"]);
    expectReleased();
  },
);

it("does not keep a revoked owner exemption during interactive record-only metering", async () => {
  h.plan = "starter";
  h.owner = true;
  h.knowledge.mockImplementationOnce(async () => {
    h.owner = false;
    return { context: "" };
  });
  await expect(generate(undefined, true)).rejects.toMatchObject({ code: "feature_gate" });
  expect(calls()).toEqual(["claim_generation_usage", "settle_generation_usage"]);
  expectReleased(-1);
});

it("retains an uncertain reserve and returns only the result quota after a late downgrade", async () => {
  h.onReserve.mockImplementationOnce(() => {
    h.plan = "growth";
  });
  const beforeDispatch = vi.fn(async () => {});
  await expect(generate(beforeDispatch)).rejects.toMatchObject({ code: "feature_gate" });
  expect(beforeDispatch).not.toHaveBeenCalled();
  expect(calls()).toEqual([
    "claim_generation_usage",
    "reserve_ai_expense",
    "reconcile_ai_expense",
    "settle_generation_usage",
  ]);
  expect(h.rpc.mock.calls[1][1]).toMatchObject({
    p_user: h.user,
    p_request: attempt.requestId,
    p_job: attempt.jobId,
    p_ceiling: NATIVE_IMAGE_RESERVE_MICROUSD,
  });
  expect(h.rpc.mock.calls[2][1]).toMatchObject({
    p_user: h.user,
    p_request: attempt.requestId,
    p_outcome: "uncertain",
    p_actual: null,
  });
  expectReleased();
});

it.each([
  ["agency", false, 300],
  ["pro", true, 1200],
] as const)(
  "stops the 121st weekly image after losing %s access (owner %s)",
  async (plan, owner, cap) => {
    h.plan = plan;
    h.owner = owner;
    h.used = 121;
    h.knowledge.mockImplementationOnce(async () => {
      h.plan = "pro";
      h.owner = false;
      return { context: "" };
    });
    await expect(generate()).rejects.toMatchObject({ code: "usage_limit" });
    expect(calls()).toEqual(["claim_generation_usage", "settle_generation_usage"]);
    expectReleased(cap);
  },
);

it("keeps interactive metering record-only after an eligible Agency to Pro change", async () => {
  h.plan = "agency";
  h.used = 121;
  h.knowledge.mockImplementationOnce(async () => {
    h.plan = "pro";
    return { context: "" };
  });
  await expect(generate(undefined, true)).resolves.toMatchObject({ path: "fixture" });
  expect(h.rpc.mock.calls[0][1]).toMatchObject({ p_cap: -1 });
  expect(h.provider).toHaveBeenCalledOnce();
  expect(h.retain).toHaveBeenCalledOnce();
});

it("retains the last allowed Pro image once and reconciles the same attempt", async () => {
  const beforeDispatch = vi.fn(async () => {});
  await expect(generate(beforeDispatch)).resolves.toMatchObject({ path: "fixture" });
  expect(beforeDispatch).toHaveBeenCalledOnce();
  // The live weekly window is checked last. No other entitlement lookup may
  // delay sending once the window has been confirmed.
  expect(h.read.mock.invocationCallOrder.at(-1)).toBeLessThan(
    beforeDispatch.mock.invocationCallOrder[0],
  );
  expect(beforeDispatch.mock.invocationCallOrder[0]).toBeLessThan(
    h.provider.mock.invocationCallOrder[0],
  );
  expect(calls()).toEqual(["claim_generation_usage", "reserve_ai_expense", "reconcile_ai_expense"]);
  expect(h.rpc.mock.calls[0][1]).toMatchObject({
    p_user: h.user,
    p_cap: 120,
    p_native_attempt: attempt.requestId,
  });
  expect(h.rpc.mock.calls[1][1]).toMatchObject({
    p_user: h.user,
    p_request: attempt.requestId,
    p_job: attempt.jobId,
    p_ceiling: NATIVE_IMAGE_RESERVE_MICROUSD,
  });
  expect(h.rpc.mock.calls[2][1]).toMatchObject({
    p_user: h.user,
    p_request: attempt.requestId,
    p_outcome: "succeeded",
    p_actual: null,
  });
  expect(h.provider).toHaveBeenCalledOnce();
  expect(h.upload).toHaveBeenCalledOnce();
  expect(h.retain).toHaveBeenCalledOnce();
});
