import { describe, expect, it } from "vitest";
import { setupBudgetReady } from "./setup-budget";

const userId = "00000000-0000-4000-8000-000000000001";
const account = `user:${userId}`;
const period = "2031-02";
const reserve = 500_000;
const budget = (scope: string, provenance = "manual") => ({
  scope,
  period,
  provenance,
  cap_microusd: 800_000,
  spent_microusd: 200_000,
  reserved_microusd: 100_000,
  requires_permit: false,
  paused: false,
});
const paid = {
  userId,
  period,
  globalCapMicrousd: 1_000_000,
  accountCapMicrousd: 1_000_000,
  requiresManualBudget: false,
  reserve,
};
const free = { ...paid, requiresManualBudget: true, accountCapMicrousd: null };

describe("setup topic budget before an interactive credit claim", () => {
  it("requires a manual account grant even when there is global headroom", () => {
    expect(setupBudgetReady({ ...free, rows: [] })).toBe(false);
    expect(setupBudgetReady({ ...free, rows: [budget("global")] })).toBe(false);
    expect(setupBudgetReady({ ...free, rows: [budget(account, "auto")] })).toBe(false);
    expect(setupBudgetReady({ ...free, rows: [budget(account)] })).toBe(true);
    expect(setupBudgetReady({ ...paid, requiresManualBudget: true, rows: [] })).toBe(false);
  });

  it("allows SQL to seed missing auto budgets only when the default caps suffice", () => {
    expect(setupBudgetReady({ ...paid, rows: [] })).toBe(true);
    expect(setupBudgetReady({ ...paid, accountCapMicrousd: null, rows: [] })).toBe(false);
    expect(setupBudgetReady({ ...paid, globalCapMicrousd: reserve - 1, rows: [] })).toBe(false);
    expect(setupBudgetReady({ ...paid, accountCapMicrousd: reserve - 1, rows: [] })).toBe(false);
  });

  it("never substitutes another user or a previous month for a grant", () => {
    const other = budget("user:00000000-0000-4000-8000-000000000002");
    expect(setupBudgetReady({ ...free, rows: [other] })).toBe(false);
    expect(setupBudgetReady({ ...free, rows: [{ ...budget(account), period: "2031-01" }] })).toBe(
      false,
    );
  });

  it.each(
    [null, {}, "[]", [null], [false], [{}], [budget(account), budget(account)]].map((rows) => ({
      rows,
    })),
  )("fails closed on malformed or duplicate results %# even with paid defaults", ({ rows }) => {
    expect(setupBudgetReady({ ...paid, rows })).toBe(false);
  });

  it.each([0, -1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, 1_000_000_000_001])(
    "rejects a reserve outside the SQL range of positive integer units (%s)",
    (amount) => {
      expect(
        setupBudgetReady({
          ...paid,
          reserve: amount,
          globalCapMicrousd: Number.MAX_SAFE_INTEGER,
          accountCapMicrousd: Number.MAX_SAFE_INTEGER,
          rows: [],
        }),
      ).toBe(false);
    },
  );

  it("accepts the exact upper SQL reserve boundary", () => {
    const limit = 1_000_000_000_000;
    expect(
      setupBudgetReady({
        ...paid,
        reserve: limit,
        globalCapMicrousd: limit,
        accountCapMicrousd: limit,
        rows: [],
      }),
    ).toBe(true);
  });

  it.each([
    { globalCapMicrousd: 0 },
    { accountCapMicrousd: 0 },
    { globalCapMicrousd: Number.MAX_SAFE_INTEGER + 1 },
    { accountCapMicrousd: -1 },
  ])("rejects invalid supplied defaults even when both manual budgets exist %#", (caps) => {
    expect(setupBudgetReady({ ...paid, ...caps, rows: [budget("global"), budget(account)] })).toBe(
      false,
    );
  });

  it("uses the stored auto cap if no account default was supplied", () => {
    const input = { ...paid, accountCapMicrousd: null };
    const row = budget(account, "auto");
    expect(setupBudgetReady({ ...input, rows: [row] })).toBe(true);
    expect(setupBudgetReady({ ...input, rows: [{ ...row, cap_microusd: 799_999 }] })).toBe(false);
  });

  it.each([{ period: "2031-13" }, { period: "" }, { userId: " " }])(
    "rejects malformed monthly scope %# before defaulting",
    (patch) => {
      expect(setupBudgetReady({ ...paid, ...patch, rows: [] })).toBe(false);
    },
  );

  describe.each(["global", account])("scope %s", (scope) => {
    const sibling = budget(scope === "global" ? account : "global");
    const ready = (patch: Record<string, unknown>, cap = paid.globalCapMicrousd) =>
      setupBudgetReady({
        ...paid,
        globalCapMicrousd: cap,
        accountCapMicrousd: cap,
        rows: [sibling, { ...budget(scope), ...patch }],
      });

    it("counts both spent and reserved units and allows equality under a manual cap", () => {
      expect(ready({})).toBe(true);
      expect(ready({ spent_microusd: 200_001 })).toBe(false);
      expect(ready({ reserved_microusd: 100_001 })).toBe(false);
      expect(ready({}, reserve - 1)).toBe(true);
    });

    it("recalculates an automatic cap in either direction without resetting usage", () => {
      expect(ready({ provenance: "auto", cap_microusd: 400_000 }, 800_000)).toBe(true);
      expect(ready({ provenance: "auto" }, 799_999)).toBe(false);
    });

    it.each(["manual", "auto"])(
      "never bypasses a pause or required permit on %s rows",
      (provenance) => {
        expect(ready({ provenance, paused: true })).toBe(false);
        expect(ready({ provenance, requires_permit: true })).toBe(false);
      },
    );

    it.each([
      { period: "2031-01" },
      { provenance: "unknown" },
      { cap_microusd: "800000" },
      { spent_microusd: -1 },
      { reserved_microusd: 0.5 },
      { spent_microusd: Number.NaN },
      { reserved_microusd: undefined },
      { paused: null },
      { requires_permit: "false" },
    ])("refuses ambiguous budget data %#", (patch) => {
      expect(ready(patch)).toBe(false);
    });
  });
});
