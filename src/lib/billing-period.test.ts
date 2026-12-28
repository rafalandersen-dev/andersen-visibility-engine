import { describe, expect, it } from "vitest";
import { isActivePaid, projectLimitFor, type SubscriptionPlan } from "./billing";
import { effectivePlanId, entitlementFromRow, type Entitlement } from "./entitlements";

const boundary = "2030-07-01T00:00:00Z";
const now = new Date(boundary);
const subscription: SubscriptionPlan = {
  planId: "agency",
  billingMarket: "Other",
  currency: "EUR",
  priceMonthly: 0,
  status: "active",
};
const access: Entitlement = {
  planId: "agency",
  provider: "manual",
  cancelAtPeriodEnd: false,
  status: "active",
};

describe("project allowances at period end", () => {
  it.each(["active", "manualBeta", "manualComped"] as const)(
    "rechecks the same %s mirror at expiry without changing its saved status",
    (status) => {
      const current = Object.freeze({ ...subscription, status, currentPeriodEnd: boundary });
      const entitlement = Object.freeze({ ...access, status, currentPeriodEnd: boundary });
      for (const delta of [-1, 0, 1]) {
        const instant = new Date(now.getTime() + delta);
        expect(projectLimitFor(current, instant)).toBe(delta < 0 ? 15 : 1);
        expect(isActivePaid(current, instant)).toBe(delta < 0);
        expect(effectivePlanId(entitlement, instant)).toBe(delta < 0 ? "agency" : "freePreview");
      }
    },
  );

  it.each(["active", "manualBeta", "manualComped"] as const)(
    "preserves a %s grant without an end date",
    (status) => {
      const current = entitlementFromRow({ plan_id: "agency", status, current_period_end: null });
      expect(effectivePlanId(current, now)).toBe("agency");
      expect(projectLimitFor({ ...subscription, status }, now)).toBe(15);
    },
  );

  it.each(["", "bad", "2030-09-31T12:00:00Z", "2031-02-01T10:00:00"])(
    "does not grant access from an unreadable period %j",
    (currentPeriodEnd) => {
      expect(projectLimitFor({ ...subscription, currentPeriodEnd }, now)).toBe(1);
      expect(effectivePlanId({ ...access, currentPeriodEnd }, now)).toBe("freePreview");
    },
  );

  it("uses the supplied offset and does not withdraw paid access ahead of cancellation", () => {
    const currentPeriodEnd = "2030-07-01T02:00:00.001000+02:00";
    const current = { ...subscription, currentPeriodEnd, cancelAtPeriodEnd: true };
    expect(projectLimitFor(current, now)).toBe(15);
    expect(projectLimitFor(current, new Date(now.getTime() + 1))).toBe(1);
  });

  it("applies the Free limit to an unrecognized mirror", () => {
    expect(projectLimitFor({ ...subscription, planId: "invented" as never }, now)).toBe(1);
  });
});
