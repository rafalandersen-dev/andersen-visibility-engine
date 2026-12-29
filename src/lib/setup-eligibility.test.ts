import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AI_ENTITLEMENT_LOOKUP_TIMEOUT_MS,
  NATIVE_TEXT_RESERVE_MICROUSD,
  setupRevisionMatches,
  setupTextAvailable,
} from "./ai-provider-expense.server";

// Keep the real owner classifier, cap resolution and SQL budget preflight.
// The query builders expose only reads. Any RPC or external request fails the test.
const h = vi.hoisted(() => ({
  plan: vi.fn(),
  from: vi.fn(),
  rpc: vi.fn(),
  fetch: vi.fn(),
}));
vi.mock("./entitlements.server", () => ({ resolveEntitledPlanResult: h.plan }));
vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: { from: h.from, rpc: h.rpc },
}));

const user = "00000000-0000-4000-8000-000000000001";
const other = "00000000-0000-4000-8000-000000000002";
const grant = {
  scope: `user:${user}`,
  period: "2031-02",
  provenance: "manual",
  cap_microusd: NATIVE_TEXT_RESERVE_MICROUSD,
  spent_microusd: 0,
  reserved_microusd: 0,
  paused: false,
  requires_permit: false,
};
function reader() {
  return {
    select: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    in: vi.fn(),
    maybeSingle: vi.fn(),
  };
}
const budget = reader();
const roles = reader();
const meta = reader();
const ok = (data: unknown) => ({ data, error: null });

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2031-02-28T23:59:59.000Z"));
  vi.stubGlobal("fetch", h.fetch.mockRejectedValue(new Error("Unexpected request")));
  vi.stubEnv("AI_GLOBAL_MONTHLY_CAP_USD", "");
  h.from.mockImplementation((table) => {
    if (table === "ai_expense_budgets") return budget;
    if (table === "user_roles") return roles;
    if (table === "workspace_meta") return meta;
    throw new Error("Unrelated read");
  });
  h.plan.mockResolvedValue({ ok: true, planId: "freePreview" });
  roles.maybeSingle.mockResolvedValue(ok(null));
  budget.in.mockResolvedValue(ok([]));
  meta.maybeSingle.mockResolvedValue(ok({ rev: 7 }));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  expect(h.rpc).not.toHaveBeenCalled();
  expect(h.fetch).not.toHaveBeenCalled();
});

describe("setupTextAvailable before a new topic request", () => {
  it("denies a free non-owner without a manual grant, including a stale auto budget", async () => {
    expect(await setupTextAvailable(user)).toBe(false);
    budget.in.mockResolvedValue(ok([{ ...grant, provenance: "auto" }]));
    expect(await setupTextAvailable(user)).toBe(false);
  });

  it("confirms a free grant with just enough room using only this user and the UTC month", async () => {
    budget.in.mockResolvedValue(ok([grant]));
    expect(await setupTextAvailable(user)).toBe(true);
    expect(h.plan).toHaveBeenCalledExactlyOnceWith(user);
    expect(h.from.mock.calls.map(([table]) => table).sort()).toEqual([
      "ai_expense_budgets",
      "user_roles",
    ]);
    expect(roles.eq.mock.calls).toEqual([
      ["user_id", user],
      ["role", "owner"],
    ]);
    expect(budget.eq).toHaveBeenCalledExactlyOnceWith("period", grant.period);
    expect(budget.in).toHaveBeenCalledExactlyOnceWith("scope", ["global", grant.scope]);
    expect(budget.select.mock.calls[0][0].split(",").sort()).toEqual(Object.keys(grant).sort());
    budget.in.mockResolvedValue(ok([{ ...grant, reserved_microusd: 1 }]));
    expect(await setupTextAvailable(user)).toBe(false);
  });

  it("admits a verified owner without a manual grant", async () => {
    roles.maybeSingle.mockResolvedValue(ok({ role: "owner" }));
    expect(await setupTextAvailable(user)).toBe(true);
  });

  it("admits a confirmed paid plan and still respects both spending controls", async () => {
    h.plan.mockResolvedValue({ ok: true, planId: "pro" });
    expect(await setupTextAvailable(user)).toBe(true);
    budget.in.mockResolvedValue(ok([{ ...grant, paused: true }]));
    expect(await setupTextAvailable(user)).toBe(false);
    budget.in.mockResolvedValue(ok([{ ...grant, scope: "global", requires_permit: true }]));
    expect(await setupTextAvailable(user)).toBe(false);
  });

  it("does not grant automatic spending on unknown entitlement or role", async () => {
    h.plan.mockResolvedValueOnce({ ok: false });
    expect(await setupTextAvailable(user)).toBe(false);
    roles.maybeSingle.mockResolvedValueOnce({
      data: { role: "owner" },
      error: { message: "offline" },
    });
    expect(await setupTextAvailable(user)).toBe(false);
    roles.maybeSingle.mockResolvedValueOnce(ok({ role: "member" }));
    expect(await setupTextAvailable(user)).toBe(false);
  });

  it.each([
    { data: [grant] },
    { data: [grant], error: { message: "offline" } },
    ok(null),
    ok([grant, grant]),
    ok([{ ...grant, scope: `user:${other}` }]),
    ok([{ ...grant, period: "2031-01" }]),
  ])("rejects malformed, failed or mismatched grant data %#", async (response) => {
    budget.in.mockResolvedValue(response);
    expect(await setupTextAvailable(user)).toBe(false);
  });

  it("fails closed on thrown entitlement and budget reads", async () => {
    budget.in.mockResolvedValue(ok([grant]));
    h.plan.mockRejectedValueOnce(new Error("offline"));
    expect(await setupTextAvailable(user)).toBe(false);
    budget.in.mockRejectedValueOnce(new Error("offline"));
    expect(await setupTextAvailable(user)).toBe(false);
  });

  it("drops a grant read across UTC month rollover and queries the new month next", async () => {
    budget.in.mockImplementationOnce(async () => {
      vi.setSystemTime(new Date("2031-03-01T00:00:00.000Z"));
      return ok([grant]);
    });
    expect(await setupTextAvailable(user)).toBe(false);
    budget.in.mockResolvedValue(ok([{ ...grant, period: "2031-03" }]));
    expect(await setupTextAvailable(user)).toBe(true);
    expect(budget.eq.mock.calls).toEqual([
      ["period", "2031-02"],
      ["period", "2031-03"],
    ]);
  });
});

describe("setupRevisionMatches", () => {
  it("reads only the revision for the requested workspace and compares exactly", async () => {
    expect(await setupRevisionMatches(user, 7)).toBe(true);
    expect(h.from).toHaveBeenCalledExactlyOnceWith("workspace_meta");
    expect(meta.select).toHaveBeenCalledExactlyOnceWith("rev");
    expect(meta.eq).toHaveBeenCalledExactlyOnceWith("user_id", user);
    expect(await setupRevisionMatches(user, 6)).toBe(false);
    expect(await setupRevisionMatches(user, 8)).toBe(false);
    meta.maybeSingle.mockResolvedValue(ok({ rev: 0 }));
    expect(await setupRevisionMatches(other, 0)).toBe(true);
    expect(meta.eq).toHaveBeenLastCalledWith("user_id", other);
  });

  it.each([-1, 0.1, Number.MAX_SAFE_INTEGER + 1, Number.NaN])(
    "rejects invalid revision %s before reading",
    async (rev) => {
      expect(await setupRevisionMatches(user, rev)).toBe(false);
      expect(h.from).not.toHaveBeenCalled();
    },
  );

  it.each([
    ok(null),
    ok({ rev: "7" }),
    { data: { rev: 7 } },
    { data: { rev: 7 }, error: { message: "offline" } },
  ])("rejects ambiguous revision data %#", async (response) => {
    meta.maybeSingle.mockResolvedValue(response);
    expect(await setupRevisionMatches(user, 7)).toBe(false);
  });

  it("fails closed on a thrown read", async () => {
    meta.maybeSingle.mockRejectedValue(new Error("offline"));
    expect(await setupRevisionMatches(user, 7)).toBe(false);
  });
});

it.each(["budget", "revision"])(
  "bounds an unresponsive %s lookup",
  async (kind) => {
    const never = new Promise<never>(() => {});
    budget.in.mockReturnValue(never);
    meta.maybeSingle.mockReturnValue(never);
    const check = kind === "budget" ? setupTextAvailable(user) : setupRevisionMatches(user, 7);
    await vi.advanceTimersByTimeAsync(AI_ENTITLEMENT_LOOKUP_TIMEOUT_MS + 1);
    expect(await check).toBe(false);
  },
  2000,
);
