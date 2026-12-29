import { expect, it } from "vitest";
import { authModeSearch, postSignupPath, parseSignupInterest } from "./auth-redirect";
import { PLAN_IDS } from "./billing";
import { DISPLAY_REGIONS } from "./markets";

for (const [form, mode] of [
  ["signin", "login"],
  ["signup", "register"],
  ["reset", "reset"],
] as const) {
  it.each(DISPLAY_REGIONS.flatMap((market) => PLAN_IDS.map((plan) => ({ market, plan }))))(
    "keeps " + mode + " after refresh for $market / $plan",
    ({ market, plan }) => {
      const state = {
        plan,
        market,
        displayName: "Example",
        password: "omitted",
        email: "qa@example.invalid",
        message: "sent",
        source: "pricing",
        website: "old.invalid",
      };
      const next = authModeSearch(form, state);
      const refreshed = Object.fromEntries(new URLSearchParams(next).entries());
      expect(refreshed).toEqual({ plan, market, mode });
      expect(postSignupPath(undefined, parseSignupInterest(refreshed))).toBe(
        "/app?plan=" + plan + "&market=" + market,
      );
    },
  );
  it("keeps the single opaque audit for " + mode, () => {
    const redirect = "/app/onboarding?audit=" + "a".repeat(32);
    const result = authModeSearch(form, { redirect, source: "free-audit" });
    expect(result).toEqual({ mode, redirect, source: "free-audit" });
    expect(postSignupPath(result.redirect, null)).toBe(redirect);
  });
  it("keeps project review links ahead of pricing for " + mode, () => {
    const redirect = "/app/citation-review?project=one&finding=two";
    const result = authModeSearch(form, { redirect, plan: "growth", market: "dk" });
    expect(postSignupPath(result.redirect, parseSignupInterest(result))).toBe(redirect);
  });
  it("drops unrecognized input for " + mode, () => {
    expect(
      authModeSearch(form, {
        redirect: "https://elsewhere.invalid/",
        plan: "later",
        market: "us",
        source: "old",
      }),
    ).toEqual({ mode });
  });
}
