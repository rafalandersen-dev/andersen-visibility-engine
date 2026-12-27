import { beforeEach, expect, it, vi } from "vitest";
import { ownerOperations, summarizeBudget, checkoutCoverage } from "./operations-monitor.server";
import { stripeLifecycleConfig } from "./stripe-lifecycle.server";
const mocks = vi.hoisted(() => ({ role: vi.fn(), from: vi.fn() }));
vi.mock("./ai-usage.server", () => ({ resolveOwnerResult: mocks.role }));
vi.mock("@/integrations/supabase/client.server", () => ({ supabaseAdmin: { from: mocks.from } }));
beforeEach(() => {
  vi.clearAllMocks();
});
const budget = {
  cap_microusd: 50000000,
  spent_microusd: 0,
  reserved_microusd: 8100000,
  paused: false,
};
it("separates provider cost from open reservations and warns before exhaustion", () => {
  expect(summarizeBudget(budget)).toMatchObject({
    spent: 0,
    reserved: 8100000,
    remaining: 41900000,
    warning: false,
  });
  expect(summarizeBudget({ ...budget, spent_microusd: 31900000 })?.warning).toBe(true);
  expect(summarizeBudget({ ...budget, spent_microusd: 50000000 })).toMatchObject({
    remaining: 0,
    warning: true,
  });
  expect(summarizeBudget({ ...budget, paused: true })?.warning).toBe(true);
  expect(summarizeBudget({ ...budget, cap_microusd: 51000000 })?.warning).toBe(true);
  expect(summarizeBudget({ ...budget, reserved_microusd: -1 })).toBeNull();
  expect(summarizeBudget(null)).toBeNull();
});
it("denies nonowners and uncertain roles before reading the ledger", async () => {
  for (const r of [{ ok: false }, { ok: true, isOwner: false }]) {
    mocks.role.mockResolvedValue(r);
    expect(await ownerOperations("ordinary")).toBeNull();
  }
  expect(mocks.from).not.toHaveBeenCalled();
});
it("counts only configured monthly mappings and never exposes Stripe identifiers", () => {
  const config = stripeLifecycleConfig({});
  expect(checkoutCoverage(config)).toEqual({ ready: false, mapped: 0, total: 20 });
  const registry = config.registries.live;
  if (!registry.ok) throw Error("invalid fixture");
  config.registries.live = {
    ok: true,
    registry: new Map([
      [
        "record",
        {
          planId: "growth",
          kind: "base",
          currency: "sek",
          priceId: "private",
          productId: "private",
          interval: "month",
          intervalCount: 1,
        },
      ],
    ]),
  };
  expect(checkoutCoverage(config)).toEqual({ ready: false, mapped: 1, total: 20 });
});
it("queries the UTC period and returns only aggregate fields, with unavailable data clearly missing", async () => {
  mocks.role.mockResolvedValue({ ok: true, isOwner: true });
  const db = {
    select: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    maybeSingle: vi.fn().mockResolvedValue({ data: { ...budget, private: "private" } }),
    count: 17,
    error: null as string | null,
  };
  mocks.from.mockReturnValue(db);
  const result = await ownerOperations("owner");
  expect(result).toMatchObject({ unconfirmed: 17, summary: { reserved: 8100000, spent: 0 } });
  expect(JSON.stringify(result)).not.toContain("private");
  expect(db.eq).toHaveBeenCalledWith("scope", "global");
  expect(db.eq).toHaveBeenCalledWith("state", "unknown");
  expect(db.eq).toHaveBeenCalledWith("period", new Date().toISOString().slice(0, 7));
  expect(db.select).toHaveBeenCalledWith("state", { count: "exact", head: true });
  db.error = "offline";
  db.maybeSingle.mockResolvedValue({ error: "offline", data: null });
  expect(await ownerOperations("owner")).toMatchObject({ summary: null, unconfirmed: null });
});
