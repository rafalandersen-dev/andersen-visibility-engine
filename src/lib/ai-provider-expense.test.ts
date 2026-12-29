import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AI_ENTITLEMENT_LOOKUP_TIMEOUT_MS,
  DEFAULT_GLOBAL_MONTHLY_CAP_MICROUSD,
  NATIVE_IMAGE_RESERVE_MICROUSD,
  NATIVE_TEXT_RESERVE_MICROUSD,
  generateBudgetedImage,
  generateBudgetedText,
  planAccountCapMicrousd,
  generateBudgetedTextResult,
} from "./ai-provider-expense.server";
import { PLAN_IDS, PLAN_LIMITS } from "./billing";
import { OWNER_MULTIPLIER } from "./ai-usage.server";
import { DEFAULT_MODEL_ID } from "./ai-router";
import { AI_TEXT_TIMEOUT_MS } from "./ai-text-bounds.server";
import { withGenerationUsage } from "./generation-usage.server";

const mocks = vi.hoisted(() => ({
  rpc: vi.fn(),
  fetch: vi.fn(),
  entitledPlan: vi.fn(),
  // The server-owned user_roles read behind resolveOwnerResult. Default is a
  // successful "no owner row" (a KNOWN non-owner); tests override per case.
  rolesRead: vi.fn(),
}));
vi.mock("./entitlements.server", () => ({
  resolveEntitledPlan: async () => "pro",
  resolveEntitledPlanResult: mocks.entitledPlan,
}));
vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: {
    rpc: mocks.rpc,
    from: () => {
      const q = {
        select: () => q,
        eq: () => q,
        maybeSingle: () => mocks.rolesRead(),
      };
      return q;
    },
  },
}));
const context = { userId: "00000000-0000-4000-8000-000000000011", operation: "owner_benchmark" };
const reserved = { data: [{ allowed: true, reason: "reserved", period: "2026-09" }], error: null };
const unknown = { data: [{ state: "unknown", overrun: false }], error: null };
const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);

function completion(
  usage: unknown = { prompt_tokens: 10, completion_tokens: 5 },
  finishReason: string | null = "stop", // null: the provider sends no finish_reason at all
) {
  return new Response(
    JSON.stringify({
      id: "synthetic-completion",
      object: "chat.completion",
      created: 0,
      model: DEFAULT_MODEL_ID,
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: '{"ok":true}' },
          ...(finishReason === null ? {} : { finish_reason: finishReason }),
        },
      ],
      ...(usage === undefined ? {} : { usage }),
    }),
    { headers: { "content-type": "application/json", "x-request-id": "req_synthetic_text" } },
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("OPENAI_API_KEY", "synthetic-test-key");
  vi.stubGlobal("fetch", mocks.fetch);
  mocks.rpc.mockImplementation(async (name) =>
    name === "reserve_ai_expense" ? reserved : unknown,
  );
  mocks.fetch.mockImplementation(async () => completion());
  mocks.entitledPlan.mockResolvedValue({ ok: true, planId: "pro" });
  mocks.rolesRead.mockResolvedValue({ data: null, error: null });
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("native provider money admission", () => {
  it.each(["generateAuditFn", "generateAuditFn.retry"])(
    "passes %s through the normal bounded reservation and honors a permit refusal",
    async (operation) => {
      mocks.rpc.mockResolvedValue({
        data: [{ allowed: false, reason: "permit_invalid", period: "2026-09" }],
        error: null,
      });
      await expect(
        generateBudgetedText({ ...context, operation }, "Fixture", 7000),
      ).rejects.toMatchObject({ reason: "permit_invalid" });
      expect(mocks.rpc).toHaveBeenCalledExactlyOnceWith(
        "reserve_ai_expense",
        expect.objectContaining({
          p_operation: operation,
          p_user: context.userId,
          p_ceiling: NATIVE_TEXT_RESERVE_MICROUSD,
        }),
      );
      expect(mocks.fetch).not.toHaveBeenCalled();
    },
  );
  it("does not reserve or dispatch when a durable runner is already cancelled", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      generateBudgetedText({ ...context, signal: controller.signal }, "Task", 1000),
    ).rejects.toThrow();
    expect(mocks.rpc).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
  it("rechecks durable authority after reservation and refuses revoked work before provider dispatch", async () => {
    const beforeDispatch = vi.fn(async () => {
      expect(mocks.rpc).toHaveBeenCalledWith("reserve_ai_expense", expect.any(Object));
      expect(mocks.fetch).not.toHaveBeenCalled();
      throw new Error("revoked");
    });
    await expect(
      generateBudgetedText({ ...context, beforeDispatch }, "Task", 1000),
    ).rejects.toThrow("revoked");
    expect(beforeDispatch).toHaveBeenCalledOnce();
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.rpc.mock.calls.map(([name]) => name)).toEqual([
      "reserve_ai_expense",
      "reconcile_ai_expense",
    ]);
    expect(mocks.rpc.mock.calls[1][1]).toMatchObject({ p_actual: null, p_outcome: "uncertain" });
  });
  it("does not dispatch if cancellation arrives while the final authority check is awaiting", async () => {
    const controller = new AbortController();
    await expect(
      generateBudgetedText(
        {
          ...context,
          signal: controller.signal,
          beforeDispatch: async () => {
            controller.abort();
          },
        },
        "Task",
        1000,
      ),
    ).rejects.toThrow();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
  // Image parity with the three text cases above (bounded weekly observation,
  // 2026-10-28): the same trusted cancellation/final-authority contract now
  // applies to the image path, which already forwards the signal to its fetch.
  it("image does not reserve or dispatch when a durable runner is already cancelled", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      generateBudgetedImage({ ...context, signal: controller.signal }, "private image prompt"),
    ).rejects.toThrow();
    expect(mocks.rpc).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
  it("image rechecks durable authority after reservation and refuses revoked work", async () => {
    const beforeDispatch = vi.fn(async () => {
      expect(mocks.rpc).toHaveBeenCalledWith("reserve_ai_expense", expect.any(Object));
      expect(mocks.fetch).not.toHaveBeenCalled();
      throw new Error("revoked");
    });
    await expect(
      generateBudgetedImage({ ...context, beforeDispatch }, "private image prompt"),
    ).rejects.toThrow("revoked");
    expect(beforeDispatch).toHaveBeenCalledOnce();
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.rpc.mock.calls.map(([name]) => name)).toEqual([
      "reserve_ai_expense",
      "reconcile_ai_expense",
    ]);
    expect(mocks.rpc.mock.calls[1][1]).toMatchObject({ p_actual: null, p_outcome: "uncertain" });
  });
  it("image does not dispatch if cancellation arrives while the authority check awaits", async () => {
    const controller = new AbortController();
    await expect(
      generateBudgetedImage(
        {
          ...context,
          signal: controller.signal,
          beforeDispatch: async () => {
            controller.abort();
          },
        },
        "private image prompt",
      ),
    ).rejects.toThrow();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
  it("image forwards a durable runner's cancellation to the real supplier request", async () => {
    // The image adapter passes the combined signal into directProviderFetch, so
    // an abort after dispatch reaches the actual HTTP request.
    const controller = new AbortController();
    // OBSERVE inside the callback, ASSERT outside it. The adapter wraps the
    // supplier call in its own try/catch, so an expect() thrown in here would
    // be swallowed and the case would pass without proving anything.
    let observed: AbortSignal | undefined;
    let abortedAtDispatch: boolean | undefined;
    mocks.fetch.mockImplementation(async (_url: string, init: RequestInit) => {
      observed = init.signal ?? undefined;
      controller.abort();
      abortedAtDispatch = init.signal?.aborted;
      throw new DOMException("aborted", "AbortError");
    });
    await expect(
      generateBudgetedImage({ ...context, signal: controller.signal }, "private image prompt"),
    ).rejects.toThrow();
    expect(mocks.fetch).toHaveBeenCalledOnce();
    expect(observed).toBeInstanceOf(AbortSignal);
    // The runner's own abort propagated into the signal the request carries.
    expect(abortedAtDispatch).toBe(true);
    expect(observed!.aborted).toBe(true);
  });
  it.each(["provider_failure", "invalid_result"])(
    "returning quota after %s retains the provider's unknown expense",
    async (kind) => {
      const rpc = mocks.rpc.getMockImplementation()!;
      mocks.rpc.mockImplementation(async (name, p) => {
        if (name === "claim_generation_usage")
          return {
            data: [
              {
                used: 1,
                cap: p.p_cap,
                allowed: true,
                receipt_id: p.p_id,
                claim_status: "reserved",
              },
            ],
            error: null,
          };
        if (name === "settle_generation_usage")
          return { data: [{ receipt_id: p.p_id, state: p.p_outcome }], error: null };
        return rpc(name, p);
      });
      if (kind === "provider_failure")
        mocks.fetch.mockResolvedValue(new Response("{}", { status: 500 }));
      await expect(
        withGenerationUsage(
          { ...context, bucket: "contentGeneration", operation: "generateContentCore" },
          async (attempt) => {
            await generateBudgetedText(
              { ...context, operation: "generateContentCore", attempt },
              "private source",
              3000,
            );
            throw new Error("invalid result");
          },
        ),
      ).rejects.toThrow();
      const calls = mocks.rpc.mock.calls;
      expect(calls.map((c) => c[0])).toEqual([
        "claim_generation_usage",
        "reserve_ai_expense",
        "reconcile_ai_expense",
        "settle_generation_usage",
      ]);
      expect(calls[1][1].p_request).toBe(calls[0][1].p_native_attempt);
      expect(calls[2][1]).toMatchObject({
        p_actual: null,
        p_outcome: kind === "provider_failure" ? "uncertain" : "succeeded",
      });
      expect(calls[3][1].p_outcome).toBe("released");
      expect(mocks.fetch).toHaveBeenCalledOnce();
    },
  );
  for (const kind of ["text", "image"] as const) {
    const run = () =>
      kind === "text"
        ? generateBudgetedText(context, "private source", 3000)
        : generateBudgetedImage(context, "private image prompt");
    it.each([
      "budget_unconfigured",
      "budget_paused",
      "budget_exhausted",
      "duplicate_request",
      "permit_required",
      "permit_invalid",
    ])(`${kind} does no provider work after %s`, async (reason) => {
      mocks.rpc.mockResolvedValue({
        data: [{ allowed: false, reason, period: "2026-09" }],
        error: null,
      });
      await expect(run()).rejects.toMatchObject({ reason });
      expect(mocks.fetch).not.toHaveBeenCalled();
    });
    it(`${kind} does no provider work after an ambiguous reservation`, async () => {
      mocks.rpc.mockResolvedValue({ data: [], error: null });
      await expect(run()).rejects.toMatchObject({ reason: "reservation_unconfirmed" });
      expect(mocks.fetch).not.toHaveBeenCalled();
    });
    it(`${kind} checks configuration before reserving money`, async () => {
      vi.stubEnv("OPENAI_API_KEY", "");
      await expect(run()).rejects.toThrow("not configured");
      expect(mocks.rpc).not.toHaveBeenCalled();
      expect(mocks.fetch).not.toHaveBeenCalled();
    });
  }

  it("supplies plan-derived account and the USD50 platform cap by default with every reservation", async () => {
    // The owner-approved platform cap is USD50 (50,000,000 microUSD) with no env.
    expect(DEFAULT_GLOBAL_MONTHLY_CAP_MICROUSD).toBe(50_000_000);
    await generateBudgetedText(context, "private source", 3000);
    expect(mocks.rpc.mock.calls[0][1]).toMatchObject({
      p_account_cap: planAccountCapMicrousd("pro"),
      p_global_cap: 50_000_000,
    });
    // The account cap is exactly the plan's own allowances at the fixed reserves,
    // counting every text bucket (incl. AI credits and audits) + image bucket.
    expect(planAccountCapMicrousd("freePreview")).toBe(32_000_000);
    expect(planAccountCapMicrousd("pro")).toBe(2_317_000_000);

    // The env override is preserved (a value distinct from the default proves it).
    vi.stubEnv("AI_GLOBAL_MONTHLY_CAP_USD", "200");
    mocks.rpc.mockClear();
    await generateBudgetedText(context, "private source", 3000);
    expect(mocks.rpc.mock.calls[0][1]).toMatchObject({ p_global_cap: 200_000_000 });

    vi.stubEnv("AI_GLOBAL_MONTHLY_CAP_USD", "lots");
    mocks.rpc.mockClear();
    mocks.fetch.mockClear();
    await expect(generateBudgetedText(context, "private source", 3000)).rejects.toMatchObject({
      reason: "global_cap_invalid",
    });
    expect(mocks.rpc).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("never lowers an account to Free on a transient entitlement lookup failure", async () => {
    // An uncertain plan supplies NO account cap: reserve neither creates nor
    // lowers the account row, so a paid account is never frozen to Free.
    mocks.entitledPlan.mockResolvedValue({ ok: false });
    await generateBudgetedText(context, "private source", 3000);
    expect(mocks.rpc.mock.calls[0][1]).toMatchObject({
      p_account_cap: null,
      p_global_cap: DEFAULT_GLOBAL_MONTHLY_CAP_MICROUSD,
    });
  });

  it("raises the account cap by OWNER_MULTIPLIER for a trusted owner", async () => {
    // A server-owned user_roles row (role=owner) for the authenticated user.
    mocks.rolesRead.mockResolvedValue({ data: { role: "owner" }, error: null });
    await generateBudgetedText(context, "private source", 3000);
    expect(mocks.rpc.mock.calls[0][1]).toMatchObject({
      p_account_cap: planAccountCapMicrousd("pro", true),
      p_global_cap: DEFAULT_GLOBAL_MONTHLY_CAP_MICROUSD,
    });
    // The owner cap is exactly the ordinary cap times the shared multiplier,
    // consistent with capFor's interactive-quota ceiling in ai-usage.server.
    expect(planAccountCapMicrousd("pro", true)).toBe(
      planAccountCapMicrousd("pro") * OWNER_MULTIPLIER,
    );
  });

  it("supplies the ordinary account cap for a known non-owner (no roles row)", async () => {
    // The default seam already returns a successful absent row = KNOWN non-owner.
    await generateBudgetedText(context, "private source", 3000);
    expect(mocks.rpc.mock.calls[0][1]).toMatchObject({
      p_account_cap: planAccountCapMicrousd("pro", false),
    });
    expect(planAccountCapMicrousd("pro", false)).toBe(planAccountCapMicrousd("pro"));
  });

  it("gives an UNKNOWN account cap (null) when the owner role read fails", async () => {
    // A role query error must not silently demote a possible owner to the
    // ordinary ceiling: the cap is unknown (null), even though the plan is known.
    mocks.rolesRead.mockResolvedValue({ data: null, error: { message: "role read boom" } });
    await generateBudgetedText(context, "private source", 3000);
    expect(mocks.rpc.mock.calls[0][1]).toMatchObject({
      p_account_cap: null,
      p_global_cap: DEFAULT_GLOBAL_MONTHLY_CAP_MICROUSD,
    });
  });

  it("cannot be spoofed into an owner cap by caller-supplied context fields", async () => {
    // The public API shape (NativeExpenseContext) carries no owner flag; owner
    // status resolves only from user_roles. Any extra caller-set field is inert.
    mocks.rolesRead.mockResolvedValue({ data: null, error: null });
    await generateBudgetedText(
      { ...context, isOwner: true, isOwnerOverride: true } as typeof context,
      "private source",
      3000,
    );
    expect(mocks.rpc.mock.calls[0][1]).toMatchObject({
      p_account_cap: planAccountCapMicrousd("pro", false),
    });
    expect(mocks.rpc.mock.calls[0][1].p_account_cap).not.toBe(planAccountCapMicrousd("pro", true));
  });

  it("reserves once under the server user and preserves actual raw text counters", async () => {
    expect(await generateBudgetedText(context, "private source", 3000)).toBe('{"ok":true}');
    expect(mocks.rpc.mock.calls[0]).toEqual([
      "reserve_ai_expense",
      expect.objectContaining({
        p_user: context.userId,
        p_operation: "owner_benchmark",
        p_ceiling: 500_000,
        p_provider: "openai",
        p_model: DEFAULT_MODEL_ID,
      }),
    ]);
    expect(mocks.rpc.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.fetch.mock.invocationCallOrder[0],
    );
    expect(mocks.fetch.mock.calls[0][0]).toBe("https://api.openai.com/v1/chat/completions");
    const payload = JSON.parse(mocks.fetch.mock.calls[0][1].body);
    expect(payload).toMatchObject({
      max_completion_tokens: 3000,
      service_tier: "default",
      reasoning_effort: "low",
    });
    expect(payload).not.toHaveProperty("tools");
    expect(mocks.rpc.mock.calls[1]).toEqual([
      "reconcile_ai_expense",
      expect.objectContaining({
        p_request: mocks.rpc.mock.calls[0][1].p_request,
        p_user: context.userId,
        p_actual: null,
        p_outcome: "succeeded",
        p_input_tokens: 10,
        p_output_tokens: 5,
        p_provider_request: "req_synthetic_text",
      }),
    ]);
    expect(JSON.stringify(mocks.rpc.mock.calls)).not.toContain("private source");
    expect(mocks.fetch).toHaveBeenCalledOnce();
  });

  it("uses a trusted preallocated identity and refuses a second invocation after uncertainty", async () => {
    const attempt = {
      requestId: "00000000-0000-4000-8000-000000000021",
      jobId: "00000000-0000-4000-8000-000000000022",
    };
    await generateBudgetedText({ ...context, attempt }, "source", 3000);
    expect(mocks.rpc.mock.calls[0][1]).toMatchObject({
      p_request: attempt.requestId,
      p_job: attempt.jobId,
    });
    mocks.rpc.mockResolvedValueOnce({
      data: [{ allowed: false, reason: "duplicate_request", period: "2026-09" }],
      error: null,
    });
    await expect(
      generateBudgetedText({ ...context, attempt }, "source", 3000),
    ).rejects.toMatchObject({ reason: "duplicate_request" });
    expect(mocks.fetch).toHaveBeenCalledOnce();
  });

  it("does not turn SDK default-zero counters into evidence for an empty usage object", async () => {
    mocks.fetch.mockImplementation(async () => completion({}));
    await generateBudgetedText(context, "source", 3000);
    expect(mocks.rpc.mock.calls[1][1]).toMatchObject({
      p_actual: null,
      p_input_tokens: null,
      p_output_tokens: null,
    });
  });

  it("returns image bytes with the same fixed request settings and retains its reserve", async () => {
    mocks.fetch.mockResolvedValue(
      new Response(
        JSON.stringify({
          data: [{ b64_json: png.toString("base64") }],
          usage: { input_tokens: 20, output_tokens: 1370, private_field: "private supplier text" },
        }),
        { headers: { "content-type": "application/json", "x-request-id": "req_synthetic_image" } },
      ),
    );
    expect(await generateBudgetedImage(context, "private image prompt")).toEqual(
      new Uint8Array(png),
    );
    expect(mocks.rpc.mock.calls[0][1]).toMatchObject({
      p_ceiling: 100_000,
      p_model: "gpt-image-2-2026-04-21",
    });
    expect(mocks.rpc.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.fetch.mock.invocationCallOrder[0],
    );
    expect(JSON.parse(mocks.fetch.mock.calls[0][1].body)).toMatchObject({
      n: 1,
      size: "1536x1024",
      quality: "medium",
    });
    expect(mocks.rpc.mock.calls[1][1]).toMatchObject({
      p_actual: null,
      p_input_tokens: 20,
      p_output_tokens: 1370,
    });
    expect(JSON.stringify(mocks.rpc.mock.calls)).not.toContain("private");
    expect(mocks.fetch).toHaveBeenCalledOnce();
  });

  it("retains the attempt on a supplier failure and never retries", async () => {
    mocks.fetch.mockResolvedValue(new Response("private supplier failure", { status: 500 }));
    await expect(generateBudgetedText(context, "source", 3000)).rejects.toThrow();
    expect(mocks.fetch).toHaveBeenCalledOnce();
    expect(mocks.rpc.mock.calls[1][1]).toMatchObject({ p_actual: null, p_outcome: "uncertain" });
  });

  it("retains the reserve when the real SDK fetch ignores cancellation", async () => {
    vi.useFakeTimers();
    mocks.fetch.mockImplementation(() => new Promise(() => {}));
    const assertion = expect(generateBudgetedText(context, "source", 3000)).rejects.toMatchObject({
      reason: "timeout",
    });
    await vi.advanceTimersByTimeAsync(AI_TEXT_TIMEOUT_MS + 1);
    await assertion;
    expect(mocks.fetch).toHaveBeenCalledOnce();
    expect(mocks.rpc.mock.calls[1][1]).toMatchObject({ p_actual: null, p_outcome: "uncertain" });
  });

  it("keeps useful output after an accounting outage without retrying", async () => {
    mocks.rpc
      .mockResolvedValueOnce(reserved)
      .mockRejectedValueOnce(new Error("private accounting failure"));
    expect(await generateBudgetedText(context, "source", 3000)).toBe('{"ok":true}');
    expect(mocks.fetch).toHaveBeenCalledOnce();
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain("private");
  });

  it("requires a separate price contract for candidate models", async () => {
    await expect(
      generateBudgetedText(context, "source", 3000, "another-model"),
    ).rejects.toMatchObject({ reason: "unpriced_provider" });
    expect(mocks.rpc).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("rejects oversized prompts before reserving money", async () => {
    await expect(generateBudgetedText(context, "x".repeat(65_537), 3000)).rejects.toThrow(
      "too much source",
    );
    await expect(generateBudgetedImage(context, "x".repeat(8193))).rejects.toThrow("too long");
    expect(mocks.rpc).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
});

describe("manual-budget requirement is server-derived", () => {
  // The reserve RPC's p_require_manual_budget is set ONLY from the trusted
  // plan/owner reads in defaultCaps; a caller field can never influence it. The
  // requirement is waived (false) solely for a verified owner or a KNOWN
  // non-free effective plan; every free or uncertain account requires a manual
  // budget (owner decision 2026-09-19).
  async function manualFlag() {
    await generateBudgetedText(context, "private source", 3000);
    return mocks.rpc.mock.calls[0][1].p_require_manual_budget;
  }

  it("waives the requirement for a KNOWN paid plan", async () => {
    mocks.entitledPlan.mockResolvedValue({ ok: true, planId: "pro" });
    expect(await manualFlag()).toBe(false);
  });

  it("waives the requirement for a verified owner even on the free plan", async () => {
    mocks.entitledPlan.mockResolvedValue({ ok: true, planId: "freePreview" });
    mocks.rolesRead.mockResolvedValue({ data: { role: "owner" }, error: null });
    expect(await manualFlag()).toBe(false);
  });

  it("requires a manual budget for a KNOWN free account (and sends no auto cap)", async () => {
    mocks.entitledPlan.mockResolvedValue({ ok: true, planId: "freePreview" });
    mocks.rolesRead.mockResolvedValue({ data: null, error: null });
    await generateBudgetedText(context, "private source", 3000);
    expect(mocks.rpc.mock.calls[0][1]).toMatchObject({
      p_require_manual_budget: true,
      p_account_cap: null,
    });
  });

  it("requires a manual budget when the plan lookup is uncertain", async () => {
    mocks.entitledPlan.mockResolvedValue({ ok: false });
    mocks.rolesRead.mockResolvedValue({ data: null, error: null });
    expect(await manualFlag()).toBe(true);
  });

  it("requires a manual budget when the owner role read fails on a free plan", async () => {
    mocks.entitledPlan.mockResolvedValue({ ok: true, planId: "freePreview" });
    mocks.rolesRead.mockResolvedValue({ data: null, error: { message: "role read boom" } });
    expect(await manualFlag()).toBe(true);
  });

  it("still waives the requirement for a KNOWN paid plan even when the owner role read fails", async () => {
    // A paid plan alone waives the requirement; the account cap is null (owner
    // uncertain), but the classification is independent of it.
    mocks.entitledPlan.mockResolvedValue({ ok: true, planId: "pro" });
    mocks.rolesRead.mockResolvedValue({ data: null, error: { message: "role read boom" } });
    await generateBudgetedText(context, "private source", 3000);
    expect(mocks.rpc.mock.calls[0][1]).toMatchObject({
      p_require_manual_budget: false,
      p_account_cap: null,
      p_global_cap: DEFAULT_GLOBAL_MONTHLY_CAP_MICROUSD,
    });
  });

  it("cannot be forced to waive the requirement by a caller-supplied field", async () => {
    mocks.entitledPlan.mockResolvedValue({ ok: true, planId: "freePreview" });
    mocks.rolesRead.mockResolvedValue({ data: null, error: null });
    await generateBudgetedText(
      { ...context, requiresManualBudget: false, isOwner: true } as typeof context,
      "private source",
      3000,
    );
    expect(mocks.rpc.mock.calls[0][1].p_require_manual_budget).toBe(true);
  });
});

describe("a stalled entitlement lookup cannot hang a native attempt", () => {
  for (const kind of ["text", "image"] as const) {
    const run = () =>
      kind === "text"
        ? generateBudgetedText(context, "private source", 3000)
        : generateBudgetedImage(context, "private image prompt");
    it(`${kind} stops before reserving money or provider work`, async () => {
      vi.useFakeTimers();
      // A Supabase entitlement read that never resolves must not hang the attempt.
      mocks.entitledPlan.mockImplementation(() => new Promise(() => {}));
      const assertion = expect(run()).rejects.toMatchObject({ reason: "entitlement_timeout" });
      await vi.advanceTimersByTimeAsync(AI_ENTITLEMENT_LOOKUP_TIMEOUT_MS + 1);
      await assertion;
      expect(mocks.rpc).not.toHaveBeenCalled();
      expect(mocks.fetch).not.toHaveBeenCalled();
    });
  }

  it("a stalled owner-role read also stops before reserving money or provider work", async () => {
    vi.useFakeTimers();
    // The entitlement resolves fast, but the user_roles read never settles: the
    // two lookups share one deadline, so the attempt still fails closed.
    mocks.entitledPlan.mockResolvedValue({ ok: true, planId: "pro" });
    mocks.rolesRead.mockImplementation(() => new Promise(() => {}));
    const assertion = expect(
      generateBudgetedText(context, "private source", 3000),
    ).rejects.toMatchObject({ reason: "entitlement_timeout" });
    await vi.advanceTimersByTimeAsync(AI_ENTITLEMENT_LOOKUP_TIMEOUT_MS + 1);
    await assertion;
    expect(mocks.rpc).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("rolls back the generation usage claim when the lookup stalls", async () => {
    vi.useFakeTimers();
    const rpc = mocks.rpc.getMockImplementation()!;
    mocks.rpc.mockImplementation(async (name, p) => {
      if (name === "claim_generation_usage")
        return {
          data: [
            { used: 1, cap: p.p_cap, allowed: true, receipt_id: p.p_id, claim_status: "reserved" },
          ],
          error: null,
        };
      if (name === "settle_generation_usage")
        return { data: [{ receipt_id: p.p_id, state: p.p_outcome }], error: null };
      return rpc(name, p);
    });
    mocks.entitledPlan.mockImplementation(() => new Promise(() => {}));
    const assertion = expect(
      withGenerationUsage(
        { ...context, bucket: "contentGeneration", operation: "generateContentCore" },
        async (attempt) =>
          generateBudgetedText(
            { ...context, operation: "generateContentCore", attempt },
            "private source",
            3000,
          ),
      ),
    ).rejects.toMatchObject({ reason: "entitlement_timeout" });
    await vi.advanceTimersByTimeAsync(AI_ENTITLEMENT_LOOKUP_TIMEOUT_MS + 1);
    await assertion;
    // The claim is released and no reservation or provider call ever happened.
    expect(mocks.rpc.mock.calls.map((c) => c[0])).toEqual([
      "claim_generation_usage",
      "settle_generation_usage",
    ]);
    expect(mocks.rpc.mock.calls.at(-1)![1].p_outcome).toBe("released");
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("clears the deadline when the lookup resolves fast, leaving no pending timer", async () => {
    vi.useFakeTimers();
    mocks.entitledPlan.mockResolvedValue({ ok: true, planId: "pro" });
    expect(await generateBudgetedText(context, "private source", 3000)).toBe('{"ok":true}');
    // Every deadline (entitlement, reservation, provider) is cleared on success.
    expect(vi.getTimerCount()).toBe(0);
    expect(mocks.fetch).toHaveBeenCalledOnce();
  });
});

describe("planAccountCapMicrousd — counts every generateBudgetedText bucket", () => {
  // Buckets whose handlers spend a native text reserve. AI credits and audits
  // were previously omitted (PR140 P1), understating every plan's cap.
  const TEXT_BUCKETS = [
    "monthlyContentGenerations",
    "monthlyImproveDrafts",
    "monthlyMiloScores",
    "monthlyAuthorityGenerations",
    "monthlyAiCredits",
    "monthlyAudits",
  ] as const;

  it.each(PLAN_IDS)("equals every text allowance + image allowance for %s", (plan) => {
    const l = PLAN_LIMITS[plan];
    const textUnits = TEXT_BUCKETS.reduce((sum, bucket) => sum + l[bucket], 0);
    const expected =
      textUnits * NATIVE_TEXT_RESERVE_MICROUSD +
      l.monthlyImageGenerations * NATIVE_IMAGE_RESERVE_MICROUSD;
    expect(planAccountCapMicrousd(plan)).toBe(expected);
  });

  it("includes the AI-credits and audits buckets (regression: they were dropped)", () => {
    for (const plan of PLAN_IDS) {
      const l = PLAN_LIMITS[plan];
      // The pre-fix formula omitted AI credits and audits.
      const buggy =
        (l.monthlyContentGenerations +
          l.monthlyImproveDrafts +
          l.monthlyMiloScores +
          l.monthlyAuthorityGenerations) *
          NATIVE_TEXT_RESERVE_MICROUSD +
        l.monthlyImageGenerations * NATIVE_IMAGE_RESERVE_MICROUSD;
      const missingUnits = l.monthlyAiCredits + l.monthlyAudits;
      expect(missingUnits).toBeGreaterThan(0);
      // The real cap must exceed the buggy one by exactly the two buckets' cost.
      expect(planAccountCapMicrousd(plan) - buggy).toBe(
        missingUnits * NATIVE_TEXT_RESERVE_MICROUSD,
      );
    }
  });

  it("is non-decreasing across the plan tiers", () => {
    const caps = PLAN_IDS.map((plan) => planAccountCapMicrousd(plan));
    for (let i = 1; i < caps.length; i++) expect(caps[i]).toBeGreaterThanOrEqual(caps[i - 1]);
  });

  it("applies OWNER_MULTIPLIER purely and defaults to the ordinary cap", () => {
    for (const plan of PLAN_IDS) {
      expect(planAccountCapMicrousd(plan)).toBe(planAccountCapMicrousd(plan, false));
      expect(planAccountCapMicrousd(plan, true)).toBe(
        planAccountCapMicrousd(plan) * OWNER_MULTIPLIER,
      );
    }
  });
});

describe("BL: termination evidence through the real SDK adapter and the budget path", () => {
  it.each([
    ["stop", "stop"],
    ["length", "length"],
    ["content_filter", "content-filter"],
    ["some_future_reason", "other"],
    [null, "other"],
  ])(
    "provider finish_reason %s → unified %s; one attempt, reserve reconciled with the real usage evidence, valid JSON text returned untouched",
    async (raw, unified) => {
      mocks.fetch.mockImplementation(async () =>
        completion({ prompt_tokens: 10, completion_tokens: 5 }, raw as string | null),
      );
      const result = await generateBudgetedTextResult(context, "source", 3000);
      expect(result.text).toBe('{"ok":true}');
      expect(result.finishReason, JSON.stringify(result)).toBe(unified);
      expect(mocks.fetch).toHaveBeenCalledOnce();
      // Reserve then settle with the authentic counters — recorded regardless of how the answer ended.
      expect(mocks.rpc.mock.calls[0][0]).toBe("reserve_ai_expense");
      expect(mocks.rpc.mock.calls[1][0]).toBe("reconcile_ai_expense");
      expect(mocks.rpc.mock.calls[1][1]).toMatchObject({
        p_input_tokens: 10,
        p_output_tokens: 5,
        p_provider_request: "req_synthetic_text",
        p_outcome: "succeeded",
      });
    },
  );
  it("generateBudgetedText keeps its text-only contract for unrelated callers", async () => {
    mocks.fetch.mockImplementation(async () => completion(undefined, "length"));
    expect(await generateBudgetedText(context, "source", 3000)).toBe('{"ok":true}');
  });
});
describe("image permission at the provider boundary", () => {
  it.each(["starter", "growth", "freePreview"])(
    "cannot spend a text or manual budget on %s images",
    async (planId) => {
      mocks.entitledPlan.mockResolvedValue({ ok: true, planId });
      await expect(
        generateBudgetedImage({ ...context, operation: "generateContentCore" }, "synthetic prompt"),
      ).rejects.toMatchObject({ code: "feature_gate" });
      expect(mocks.rpc).not.toHaveBeenCalled();
      expect(mocks.fetch).not.toHaveBeenCalled();
    },
  );
  it.each([{}, [], { role: "editor" }, { role: true }])(
    "never treats malformed role evidence as ownership · %j",
    async (data) => {
      mocks.entitledPlan.mockResolvedValue({ ok: true, planId: "growth" });
      mocks.rolesRead.mockResolvedValue({ data, error: null });
      await expect(generateBudgetedImage(context, "synthetic prompt")).rejects.toMatchObject({
        code: "usage_unavailable",
      });
      expect(mocks.rpc).not.toHaveBeenCalled();
      expect(mocks.fetch).not.toHaveBeenCalled();
    },
  );
  it.each([0, -1, 0.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1])(
    "rejects invalid enforced post-claim count %s",
    async (used) => {
      await expect(generateBudgetedImage(context, "synthetic prompt", used)).rejects.toMatchObject({
        code: "usage_unavailable",
      });
      expect(mocks.rpc).not.toHaveBeenCalled();
      expect(mocks.fetch).not.toHaveBeenCalled();
    },
  );
  it("requires a known raised ceiling for work above the ordinary cap", async () => {
    mocks.rolesRead.mockResolvedValue({ data: null, error: { message: "unavailable" } });
    await expect(generateBudgetedImage(context, "synthetic prompt", 121)).rejects.toMatchObject({
      code: "usage_unavailable",
    });
    expect(mocks.rpc).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
  it("leaves an uncertain monetary hold if the effective auto budget falls while reserving", async () => {
    mocks.entitledPlan
      .mockResolvedValueOnce({ ok: true, planId: "agency" })
      .mockResolvedValue({ ok: true, planId: "pro" });
    const beforeDispatch = vi.fn();
    await expect(
      generateBudgetedImage({ ...context, beforeDispatch }, "synthetic prompt", 1),
    ).rejects.toMatchObject({ code: "usage_unavailable" });
    expect(mocks.rpc.mock.calls.map(([n]) => n)).toEqual([
      "reserve_ai_expense",
      "reconcile_ai_expense",
    ]);
    expect(mocks.rpc.mock.calls[1][1]).toMatchObject({ p_actual: null, p_outcome: "uncertain" });
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(beforeDispatch).not.toHaveBeenCalled();
  });
  it("prevents a late second lookup from starting a supplier after timeout", async () => {
    vi.useFakeTimers();
    let finish!: (value: { ok: true; planId: "pro" }) => void;
    mocks.entitledPlan.mockResolvedValueOnce({ ok: true, planId: "pro" }).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const beforeDispatch = vi.fn();
    const refused = expect(
      generateBudgetedImage({ ...context, beforeDispatch }, "synthetic prompt", 1),
    ).rejects.toMatchObject({ reason: "entitlement_timeout" });
    await vi.advanceTimersByTimeAsync(AI_ENTITLEMENT_LOOKUP_TIMEOUT_MS + 1);
    await refused;
    finish({ ok: true, planId: "pro" });
    await vi.advanceTimersByTimeAsync(5);
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(beforeDispatch).not.toHaveBeenCalled();
    expect(mocks.rpc.mock.calls.map(([n]) => n)).toEqual([
      "reserve_ai_expense",
      "reconcile_ai_expense",
    ]);
    expect(mocks.rpc.mock.calls[1][1]).toMatchObject({ p_actual: null, p_outcome: "uncertain" });
  });
  it("honors cancellation during the first lookup before reserving", async () => {
    const controller = new AbortController();
    mocks.entitledPlan.mockImplementation(async () => {
      controller.abort();
      return { ok: true, planId: "pro" };
    });
    await expect(
      generateBudgetedImage({ ...context, signal: controller.signal }, "synthetic prompt", 1),
    ).rejects.toThrow();
    expect(mocks.rpc).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
});
