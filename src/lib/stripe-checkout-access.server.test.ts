import { beforeEach, describe, expect, it, vi } from "vitest";
import { billingHandoffReview } from "./onboarding-continuity";
import { checkStripeCheckoutAccess } from "./stripe-checkout-access.server";
import { readCommercialAccountSummary } from "./stripe-commercial.server";

const mocks = vi.hoisted(() => ({
  from: vi.fn(),
  select: vi.fn(),
  eq: vi.fn(),
  maybeSingle: vi.fn(),
  rpc: vi.fn(),
}));
vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: { from: mocks.from, rpc: mocks.rpc },
}));
const owner = "00000000-0000-4000-8000-000000000001";
const conflict = { ok: false, reason: "checkout_access_conflict" };
const unknown = { ok: false, reason: "checkout_access_unknown" };
const review = {
  plan: "pro",
  summaryLoading: false,
  mode: "live",
  savedCountry: "SE",
  formCountry: "SE",
} as const;
beforeEach(() => {
  vi.resetAllMocks();
  mocks.from.mockReturnValue({ select: mocks.select });
  mocks.select.mockReturnValue({ eq: mocks.eq });
  mocks.eq.mockReturnValue({ maybeSingle: mocks.maybeSingle });
});

describe("existing entitlement protection before live Stripe checkout", () => {
  it("reads just the caller's provider and status, allowing a confirmed missing row", async () => {
    mocks.maybeSingle.mockResolvedValue({ data: null, error: null });
    expect(await checkStripeCheckoutAccess(owner)).toEqual({ ok: true });
    expect(mocks.from).toHaveBeenCalledExactlyOnceWith("entitlements");
    expect(mocks.select).toHaveBeenCalledExactlyOnceWith("provider,status");
    expect(mocks.eq).toHaveBeenCalledExactlyOnceWith("user_id", owner);
    expect(mocks.maybeSingle).toHaveBeenCalledOnce();
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it.each(["", "owner", owner + " "])(
    "does not read without a valid authenticated owner ID %#",
    async (user) => {
      expect(await checkStripeCheckoutAccess(user)).toEqual(unknown);
      expect(mocks.from).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["paddle", "active"],
    ["manual", "active"],
    ["none", "active"],
    ["stripe", "manualBeta"],
    ["stripe", "manualComped"],
    ["manual", "manualBeta"],
    ["manual", "manualComped"],
    ["paddle", "manualComped"],
  ])("holds a protected %s/%s row on both live entry points", async (provider, status) => {
    mocks.maybeSingle.mockResolvedValue({ data: { provider, status }, error: null });
    expect(await checkStripeCheckoutAccess(owner)).toEqual(conflict);
    const summary = { provider, status, access: "free", planId: "growth" } as const;
    expect(billingHandoffReview({ ...review, summary })).toBe("accessConflict");
    expect(billingHandoffReview({ ...review, summary, plan: "growth" })).toBe("accessConflict");
    expect(billingHandoffReview({ ...review, summary, mode: "test" })).toBe("ready");
    expect(billingHandoffReview({ ...review, summary: { ...summary, access: "paid" } })).toBe(
      "paidAlready",
    );
  });

  it.each([
    ["stripe", "active"],
    ["stripe", "pastDue"],
    ["stripe", "checkoutPending"],
    ["stripe", "cancelled"],
    ["manual", "freePreview"],
    ["paddle", "freePreview"],
    ["paddle", "cancelled"],
    ["none", "freePreview"],
  ])("leaves %s/%s to the existing subscription checks", async (provider, status) => {
    mocks.maybeSingle.mockResolvedValue({ data: { provider, status }, error: null });
    expect(await checkStripeCheckoutAccess(owner)).toEqual({ ok: true });
  });

  it.each([
    { data: null, error: { message: "private detail" } },
    { data: { provider: "paddle", status: "freePreview" }, error: { message: "private detail" } },
    { data: null },
    { error: null },
    { data: [], error: null },
    { data: {}, error: null },
    { data: { provider: "new", status: "freePreview" }, error: null },
    { data: { provider: "paddle", status: "unknown" }, error: null },
    { data: { provider: "stripe ", status: "active" }, error: null },
    { data: { provider: "stripe", status: null }, error: null },
  ])(
    "holds malformed or unreadable access without exposing the underlying response %#",
    async (response) => {
      mocks.maybeSingle.mockResolvedValue(response);
      expect(await checkStripeCheckoutAccess(owner)).toEqual(unknown);
    },
  );

  it("does not cache a clear read or expose a later error", async () => {
    mocks.maybeSingle
      .mockResolvedValueOnce({ data: null, error: null })
      .mockRejectedValueOnce(Error("private detail"));
    expect(await checkStripeCheckoutAccess(owner)).toEqual({ ok: true });
    expect(await checkStripeCheckoutAccess(owner)).toEqual(unknown);
  });
});

it("retains raw Paddle identity in a lapsed summary and leaves access to its portal", async () => {
  const row = {
    provider: "paddle",
    status: "active",
    plan_id: "growth",
    current_period_end: "2020-01-01T00:00:00Z",
    cancel_at_period_end: false,
    provider_customer_id: "synthetic-customer",
    provider_subscription_id: "synthetic-subscription",
  };
  mocks.from.mockImplementation((table: string) => ({
    select: () => ({
      eq: () => ({
        limit: async () => ({ data: table === "entitlements" ? [row] : [], error: null }),
      }),
    }),
  }));
  mocks.rpc.mockResolvedValue({ data: [], error: null });
  const result = await readCommercialAccountSummary(owner, { env: {} });
  if (!result.ok) throw Error("missing summary");
  expect(result.summary).toMatchObject({
    provider: "paddle",
    status: "active",
    access: "free",
    planId: "growth",
    actions: { paddlePortal: true },
  });
  expect(billingHandoffReview({ ...review, summary: result.summary })).toBe("accessConflict");
});
