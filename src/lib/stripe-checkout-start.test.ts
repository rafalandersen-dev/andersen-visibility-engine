import { beforeEach, describe, expect, it, vi } from "vitest";
import { checkoutReturnMessages, startStripeCheckout } from "./stripe-checkout-start";

const store = new Map<string, string>();
const storage = {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => void store.set(key, value),
  removeItem: (key: string) => void store.delete(key),
};
let ids = 0;
const create = vi.fn();
const start = (planId: "growth" | "pro" = "growth", userId = "u1", currency = "sek") =>
  startStripeCheckout({ userId, planId, currency, storage, newId: () => `id-${++ids}`, create });
const sentIds = () => create.mock.calls.map(([request]) => request.requestId);

beforeEach(() => {
  store.clear();
  ids = 0;
  create.mockReset();
});

describe("starting a Stripe checkout", () => {
  it("returns the Stripe page and resumes the same attempt next time", async () => {
    create.mockResolvedValue({ ok: true, checkoutUrl: "https://checkout.stripe.com/c/1" });
    expect(await start()).toMatchObject({ checkoutUrl: "https://checkout.stripe.com/c/1" });
    await start();
    expect(create).toHaveBeenCalledWith({ requestId: "id-1", planId: "growth", currency: "sek" });
    expect(sentIds()).toEqual(["id-1", "id-1"]);
  });

  it("keeps the attempt when the answer is lost or uncertain", async () => {
    create.mockRejectedValueOnce(new Error("offline"));
    await expect(start()).rejects.toThrow();
    create.mockResolvedValue({ ok: false, reason: "provider_uncertain" });
    expect(await start()).toMatchObject({ reason: "provider_uncertain" });
    await start();
    expect(sentIds()).toEqual(["id-1", "id-1", "id-1"]);
  });

  it.each(["session_expired", "price_unapproved"])(
    "starts a new attempt once the server has ended the old one (%s)",
    async (reason) => {
      create.mockResolvedValue({ ok: false, reason });
      expect(await start()).toMatchObject({ reason });
      await start();
      expect(sentIds()).toEqual(["id-1", "id-2"]);
    },
  );

  it("never shares an attempt between plans, accounts or currencies", async () => {
    create.mockResolvedValue({ ok: false, reason: "provider_uncertain" });
    await start("growth", "u1");
    await start("pro", "u1");
    await start("growth", "u2");
    await start("growth", "u1", "eur");
    expect(new Set(sentIds()).size).toBe(4);
  });
});

describe("choosing another plan while a checkout is open", () => {
  const open = { ok: true, checkoutUrl: "https://checkout.stripe.com/c/1" };

  it("names the earlier attempt so the server can expire it, then forgets it", async () => {
    create.mockResolvedValue(open);
    await start("growth");
    await start("pro");
    expect(create).toHaveBeenLastCalledWith({
      requestId: "id-2",
      planId: "pro",
      currency: "sek",
      replacesRequestId: "id-1",
    });
    // Back to the first plan: a new attempt that replaces the second one.
    await start("growth");
    expect(create).toHaveBeenLastCalledWith({
      requestId: "id-3",
      planId: "growth",
      currency: "sek",
      replacesRequestId: "id-2",
    });
  });

  it("keeps naming the earlier attempt while the server still refuses", async () => {
    create.mockResolvedValueOnce(open);
    await start("growth");
    create.mockResolvedValue({ ok: false, reason: "request_unavailable" });
    await start("pro");
    await start("pro");
    expect(create.mock.calls.slice(1).map(([request]) => request.replacesRequestId)).toEqual([
      "id-1",
      "id-1",
    ]);
  });

  it("names nothing when resuming the same plan or for another account", async () => {
    create.mockResolvedValue(open);
    await start("growth");
    await start("growth");
    await start("pro", "u2");
    for (const [request] of create.mock.calls)
      expect(request).not.toHaveProperty("replacesRequestId");
  });
});

describe("coming back from Stripe", () => {
  it("says nothing on an ordinary visit or after a cancelled checkout", () => {
    expect(checkoutReturnMessages("", false)).toBeNull();
    expect(checkoutReturnMessages("?stripe=cancelled", true)).toBeNull();
  });

  it("reports the payment and warns against paying again until it is verified", () => {
    expect(checkoutReturnMessages("?stripe=returned", false)).toEqual([
      "billingScreen.commercial.operation.applied",
      "billingScreen.commercial.operation.pending",
    ]);
  });

  it("calls the plan verified only when the billing summary does", () => {
    expect(checkoutReturnMessages("?stripe=returned", true)).toEqual([
      "billingScreen.commercial.operation.verifiedApplied",
    ]);
  });
});
