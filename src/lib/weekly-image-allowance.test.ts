/** Real quota claim, SQL receipt and server middleware. All identities are synthetic.
 * No provider, hosted project, image store or external fetch is used. */
import { PGlite } from "@electric-sql/pglite";
import { runWithStartContext } from "@tanstack/start-storage-context";
import { readFileSync } from "node:fs";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { generateArticleImageCore, generateArticleImageFn } from "./image-gen.functions";
import { usagePeriod } from "./ai-usage.server";
import { runWeeklyStage } from "./weekly-stage.server";

const h = vi.hoisted(() => ({
  plan: "pro",
  owner: false,
  rpc: vi.fn(),
  claims: vi.fn(),
  network: vi.fn(),
  provider: vi.fn(),
  upload: vi.fn(),
  retain: vi.fn(),
  knowledge: vi.fn(),
}));
// Vitest runs without the Start compiler. Supply the missing extracted fetcher
// while the real server middleware runner executes the validator and handler.
vi.mock("@tanstack/react-start", async () => {
  const start = await import("@tanstack/start-client-core");
  return {
    createServerOnlyFn: <T>(fn: T) => fn,
    createMiddleware: start.createMiddleware,
    createServerFn: (options: { method: "POST" }) => {
      const fn = start.createServerFn(options);
      return {
        middleware: (list: Parameters<typeof fn.middleware>[0]) => {
          const secured = fn.middleware(list);
          return {
            inputValidator: (parse: (value: unknown) => unknown) => {
              const validated = secured.inputValidator(parse);
              return {
                handler: (run: unknown) =>
                  Reflect.apply(validated.handler, validated, [
                    () => {
                      throw Error("No client transport");
                    },
                    run,
                  ]),
              };
            },
          };
        },
      };
    },
  };
});
vi.mock("@tanstack/react-start/server", async () => {
  const { getStartContext } = await import("@tanstack/start-storage-context");
  return { getRequest: () => getStartContext().request };
});
vi.mock("@supabase/supabase-js", () => ({
  createClient: () => ({ auth: { getClaims: h.claims } }),
}));
vi.mock("./ai-provider-expense.server", () => ({ generateBudgetedImage: h.provider }));
vi.mock("./image-storage.functions", () => ({ stageValidatedImageBytes: h.upload }));
vi.mock("./project-knowledge.server", () => ({ loadProjectKnowledgeContext: h.knowledge }));
vi.mock("./generation-result.server", async (original) => ({
  ...(await original<typeof import("./generation-result.server")>()),
  retainImageGeneration: h.retain,
}));
vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: {
    rpc: h.rpc,
    from(table: string) {
      if (table !== "entitlements" && table !== "user_roles") throw Error("Unexpected table");
      return {
        select() {
          return this;
        },
        eq(key: string, id: string) {
          if (key === "user_id" && id !== user) throw Error("Wrong account");
          return this;
        },
        async maybeSingle() {
          return {
            data:
              table === "entitlements"
                ? { plan_id: h.plan, status: "active" }
                : h.owner
                  ? { role: "owner" }
                  : null,
            error: null,
          };
        },
      };
    },
  },
}));

const user = "00000000-0000-4000-8000-000000000001";
const attempt = {
  requestId: "00000000-0000-4000-8000-000000000002",
  jobId: "00000000-0000-4000-8000-000000000003",
};
const data = {
  projectId: "p",
  assetId: "a",
  concept: "Synthetic illustration",
  project: { businessName: "Fixture", businessType: "Studio", toneOfVoice: "clear" },
};
const weekly = () => generateArticleImageCore(user, data, { attempt, enforceLimit: true });
let db: PGlite;
beforeAll(async () => {
  db = new PGlite();
  await db.exec("CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;");
  for (const file of [
    "20260719160000_ai_usage.sql",
    "20260907110000_ai_usage_fail_closed.sql",
    "20260909150000_generation_usage_receipts.sql",
  ])
    await db.exec(readFileSync("supabase/migrations/" + file, "utf8"));
}, 30000);
beforeEach(async () => {
  await db.exec("TRUNCATE public.ai_generation_usage_receipts,public.ai_usage");
  vi.clearAllMocks();
  vi.stubEnv("AI_METERING_ENFORCED", "false");
  vi.stubEnv("SUPABASE_URL", "https://auth.example.invalid");
  vi.stubEnv("SUPABASE_PUBLISHABLE_KEY", "fixture-only");
  vi.stubGlobal("fetch", h.network.mockRejectedValue(Error("No transport")));
  h.plan = "pro";
  h.owner = false;
  h.claims.mockResolvedValue({ data: { claims: { sub: user } }, error: null });
  h.knowledge.mockResolvedValue({ context: "", references: [], sourceDependencies: [] });
  h.provider.mockResolvedValue(new Uint8Array());
  h.upload.mockResolvedValue({ path: "fixture", previewUrl: "fixture" });
  h.rpc.mockImplementation(async (name: string, p: Record<string, unknown>) => {
    if (name !== "claim_generation_usage") throw Error("Unexpected mutation");
    const { rows } = await db.query(
      "SELECT * FROM public.claim_generation_usage($1,$2,$3,$4,$5,$6,$7)",
      [p.p_id, p.p_user, p.p_period, p.p_bucket, p.p_cap, p.p_operation, p.p_native_attempt],
    );
    return { data: rows, error: null };
  });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  expect(h.network).not.toHaveBeenCalled();
});
afterAll(async () => {
  await db?.close();
});
async function seed(n: number) {
  await db.query("SELECT * FROM public.claim_ai_usage($1,$2,'imageGeneration',-1,$3)", [
    user,
    usagePeriod(),
    n,
  ]);
}
async function interactive(token = true) {
  const request = new Request("https://app.example.invalid/generate", {
    method: "POST",
    headers: token ? { Authorization: "Bearer fixture.session.token" } : {},
  });
  // Unsupported client flags must never change the authenticated caller or policy.
  const input = { ...data, userId: attempt.jobId, enforceLimit: false, attempt };
  const response = (await runWithStartContext(
    {
      request,
      startOptions: {},
      contextAfterGlobalMiddlewares: {},
      executedRequestMiddlewares: new Set(),
      handlerType: "serverFn",
      getRouter: () => {
        throw Error("No live router");
      },
    },
    () => generateArticleImageFn.__executeServer({ method: "POST", data: input }),
  )) as { result?: unknown; error?: unknown };
  if (response.error) throw response.error;
  return response.result;
}

it.each([
  ["pro", false, 120],
  ["agency", false, 300],
  ["pro", true, 1200],
] as const)(
  "stops weekly %s images at the server cap (owner %s) in record-only mode",
  async (plan, owner, limit) => {
    h.plan = plan;
    h.owner = owner;
    await seed(limit);
    await expect(weekly()).rejects.toMatchObject({
      code: "usage_limit",
      bucket: "imageGeneration",
      used: limit,
    });
    expect(h.rpc).toHaveBeenCalledExactlyOnceWith(
      "claim_generation_usage",
      expect.objectContaining({
        p_user: user,
        p_cap: limit,
        p_native_attempt: attempt.requestId,
        p_bucket: "imageGeneration",
      }),
    );
    expect(
      (await db.query("SELECT state,claim_cap FROM public.ai_generation_usage_receipts")).rows,
    ).toEqual([{ state: "denied", claim_cap: limit }]);
    expect((await db.query("SELECT used FROM public.ai_usage")).rows).toEqual([{ used: limit }]);
    expect(h.knowledge).not.toHaveBeenCalled();
    expect(h.provider).not.toHaveBeenCalled();
    expect(h.upload).not.toHaveBeenCalled();
    expect(h.retain).not.toHaveBeenCalled();
  },
);
it("admits exactly one of two weekly attempts for the final image", async () => {
  await seed(119);
  const second = { ...attempt, requestId: "00000000-0000-4000-8000-000000000004" };
  await expect(weekly()).resolves.toMatchObject({ path: "fixture" });
  await expect(
    generateArticleImageCore(user, data, { attempt: second, enforceLimit: true }),
  ).rejects.toMatchObject({ code: "usage_limit" });
  expect((await db.query("SELECT used FROM public.ai_usage")).rows).toEqual([{ used: 120 }]);
  expect(h.provider).toHaveBeenCalledOnce();
  expect(h.retain).toHaveBeenCalledOnce();
});
it("keeps ineligible weekly plans out before any usage claim", async () => {
  h.plan = "starter";
  await expect(weekly()).rejects.toMatchObject({ code: "feature_gate" });
  expect(h.rpc).not.toHaveBeenCalled();
  expect(h.provider).not.toHaveBeenCalled();
});
it("never treats an ambiguous claim as permission to spend", async () => {
  h.rpc.mockResolvedValueOnce({ data: [], error: null });
  await expect(weekly()).rejects.toMatchObject({ code: "usage_unavailable" });
  expect(h.rpc).toHaveBeenCalledOnce();
  expect(h.provider).not.toHaveBeenCalled();
});
it("preserves the server's record-only policy for an authenticated interactive image", async () => {
  await seed(120);
  await expect(interactive()).resolves.toMatchObject({ path: "fixture" });
  expect(h.rpc.mock.calls[0][1]).toMatchObject({ p_user: user, p_cap: -1 });
  expect(h.rpc.mock.calls[0][1].p_native_attempt).not.toBe(attempt.requestId);
  expect(h.provider).toHaveBeenCalledOnce();
});
it("does not accept an interactive override when server metering is on", async () => {
  vi.stubEnv("AI_METERING_ENFORCED", "true");
  await seed(120);
  await expect(interactive()).rejects.toMatchObject({ code: "usage_limit" });
  expect(h.provider).not.toHaveBeenCalled();
});
it("rejects an unauthenticated interactive request without a claim", async () => {
  await expect(interactive(false)).rejects.toThrow("Unauthorized");
  expect(h.claims).not.toHaveBeenCalled();
  expect(h.rpc).not.toHaveBeenCalled();
  expect(h.provider).not.toHaveBeenCalled();
});

it("keeps an attempted slot on hold after denial even when a later tick reads it", async () => {
  await seed(120);
  const stage = {
    requestId: attempt.requestId,
    outputId: attempt.jobId,
    inputHash: "c".repeat(64),
    result: null,
  };
  const rpc = vi
    .fn()
    .mockResolvedValueOnce({ data: { ...stage, acquired: true, state: "running" } })
    .mockResolvedValueOnce({ data: true })
    .mockResolvedValueOnce({ data: { ...stage, acquired: false, state: "unknown" } })
    .mockResolvedValueOnce({ data: null });
  const execute = () =>
    runWeeklyStage(
      {
        scope: { ownerId: user, projectId: "p" },
        lease: attempt.jobId,
        revision: 1,
        publishAt: "2027-01-01T09:00:00Z",
        stage: "image",
        inputHash: stage.inputHash,
        work: async () => ({ receiptId: (await weekly()).generationReceiptId }),
        parseResult: () => {
          throw Error("Cannot accept a result for this denial");
        },
      },
      rpc,
    );
  await expect(execute()).rejects.toMatchObject({ code: "usage_limit" });
  expect(rpc).toHaveBeenNthCalledWith(
    2,
    "finish_weekly_preparation_stage",
    expect.objectContaining({ p_result: null, p_request: attempt.requestId }),
  );
  await expect(execute()).rejects.toThrow("weekly_stage_recovery_required");
  expect(rpc).toHaveBeenLastCalledWith(
    "recover_weekly_preparation_stage",
    expect.objectContaining({ p_request: attempt.requestId }),
  );
  expect(h.rpc).toHaveBeenCalledOnce();
  expect(h.provider).not.toHaveBeenCalled();
});
