import { beforeEach, describe, expect, it, vi } from "vitest";
import { startStripeCheckout } from "./stripe-checkout-start";

const store = new Map<string, string>();
const storage = {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => void store.set(key, value),
  removeItem: (key: string) => void store.delete(key),
};
let ids = 0;
const create = vi.fn();
const start = (planId: "growth" | "pro" = "growth", userId = "u1") =>
  startStripeCheckout({ userId, planId, storage, newId: () => `id-${++ids}`, create });
const sentIds = () => create.mock.calls.map(([request]) => request.requestId);

beforeEach(() => {
  store.clear();
  ids = 0;
  create.mockReset();
});

describe("starting a Stripe checkout", () => {
  it("returns the Stripe page and resumes the same attempt next time", async () => {
    create.mockResolvedValue({ ok: true, checkoutUrl: "https://checkout.stripe.com/c/1" });
    expect(await start()).toBe("https://checkout.stripe.com/c/1");
    await start();
    expect(create).toHaveBeenCalledWith({ requestId: "id-1", planId: "growth" });
    expect(sentIds()).toEqual(["id-1", "id-1"]);
  });

  it("keeps the attempt when the answer is lost or uncertain", async () => {
    create.mockRejectedValueOnce(new Error("offline"));
    await expect(start()).rejects.toThrow();
    create.mockResolvedValue({ ok: false, reason: "provider_uncertain" });
    expect(await start()).toBeNull();
    await start();
    expect(sentIds()).toEqual(["id-1", "id-1", "id-1"]);
  });

  it("starts a new attempt once the server has ended the old one", async () => {
    create.mockResolvedValue({ ok: false, reason: "session_expired" });
    expect(await start()).toBeNull();
    await start();
    expect(sentIds()).toEqual(["id-1", "id-2"]);
  });

  it("never shares an attempt between plans or accounts", async () => {
    create.mockResolvedValue({ ok: false, reason: "provider_uncertain" });
    await start("growth", "u1");
    await start("pro", "u1");
    await start("growth", "u2");
    expect(new Set(sentIds()).size).toBe(3);
  });
});
