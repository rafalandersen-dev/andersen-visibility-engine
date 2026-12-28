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

  it.each(["session_expired", "request_failed"])(
    "starts a new attempt once the server has ended the old one (%s)",
    async (reason) => {
      create.mockResolvedValue({ ok: false, reason });
      expect(await start()).toMatchObject({ reason });
      await start();
      expect(sentIds()).toEqual(["id-1", "id-2"]);
    },
  );

  it.each(["price_unapproved", "subscription_exists"])(
    "retains the request when %s cannot settle an earlier dispatch",
    async (reason) => {
      create
        .mockResolvedValueOnce({ ok: false, reason: "provider_uncertain" })
        .mockResolvedValueOnce({ ok: false, reason })
        .mockResolvedValue({ ok: true, checkoutUrl: "https://checkout.stripe.com/c/1" });
      await start();
      await start();
      await start();
      expect(sentIds()).toEqual(["id-1", "id-1", "id-1"]);
    },
  );

  it("names the first session after a lost response and a different plan", async () => {
    create
      .mockRejectedValueOnce(new Error("lost"))
      .mockResolvedValue({ ok: false, reason: "request_unavailable" });
    await expect(start()).rejects.toThrow("lost");
    await start("pro");
    expect(create).toHaveBeenLastCalledWith(
      expect.objectContaining({ requestId: "id-2", replacesRequestId: "id-1" }),
    );
    await start("growth");
    expect(sentIds()).toEqual(["id-1", "id-2", "id-1"]);
  });

  it("keeps a newer attempt when a slower terminal reply arrives", async () => {
    let finish!: (value: { ok: false; reason: string }) => void;
    create
      .mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        }),
      )
      .mockResolvedValueOnce({ ok: false, reason: "session_expired" })
      .mockResolvedValue({ ok: true, checkoutUrl: "https://checkout.stripe.com/c/2" });
    const slow = start();
    await start();
    await start();
    finish({ ok: false, reason: "session_expired" });
    await slow;
    await start();
    expect(sentIds()).toEqual(["id-1", "id-1", "id-2", "id-2"]);
  });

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

  it("resumes stored mixed-case ids and identifies older attempts by the same UUID", async () => {
    const first = "00000000-0000-4000-8000-00000000CAFE";
    const second = "00000000-0000-4000-8000-00000000bEEF";
    storage.setItem("milo-stripe-checkout:u1:last", "milo-stripe-checkout:u1:pro:sek");
    storage.setItem("milo-stripe-checkout:u1:pro:sek", first);
    storage.setItem("milo-stripe-checkout:u1:growth:sek", second);
    create.mockResolvedValue(open);
    await start();
    expect(create).toHaveBeenLastCalledWith({
      requestId: second.toLowerCase(),
      planId: "growth",
      currency: "sek",
      replacesRequestId: first.toLowerCase(),
    });
    expect(storage.getItem("milo-stripe-checkout:u1:pro:sek")).toBeNull();
    expect(storage.getItem("milo-stripe-checkout:u1:growth:sek")).toBe(second.toLowerCase());
  });
  it("ignores an earlier pointer outside the signed-in customer", async () => {
    storage.setItem("milo-stripe-checkout:u1:last", "milo-stripe-checkout:u2:pro:sek");
    storage.setItem("milo-stripe-checkout:u2:pro:sek", "other");
    create.mockResolvedValue(open);
    await start();
    expect(create).toHaveBeenCalledWith({ requestId: "id-1", planId: "growth", currency: "sek" });
    expect(storage.getItem("milo-stripe-checkout:u2:pro:sek")).toBe("other");
  });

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
