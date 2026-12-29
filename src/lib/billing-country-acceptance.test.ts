import { describe, expect, it } from "vitest";
import { COUNTRY_OPTIONS, deriveBillingMarket, MARKET_CURRENCY } from "./billing";
import {
  billingHandoffPlan,
  billingHandoffReview,
  checkoutCountryStatus,
} from "./onboarding-continuity";
import { resolveServerMarket } from "./stripe-commercial";

const euro = "AT BE BG CY CZ DE EE ES FI FR GR HR HU IE IT LT LU LV MT NL PT RO SI SK".split(" ");
const markets = [
  ...euro.map((code) => [code, "eur"]),
  ["DK", "dkk"],
  ["SE", "sek"],
  ["PL", "pln"],
  ["GB", "gbp"],
];
const review = {
  plan: "starter",
  summary: { planId: "freePreview", access: "free" },
  summaryLoading: false,
  mode: "live",
} as const;

describe("Billing country across signup and checkout", () => {
  it("offers every supported EU country and the UK exactly once, with a separate fallback", () => {
    expect(COUNTRY_OPTIONS.map((x) => x.code).sort()).toEqual(
      [...markets.map(([code]) => code), "OTHER"].sort(),
    );
  });
  it.each(markets)("uses the saved %s country for %s", (code, currency) => {
    const input = { savedCountry: code, formCountry: code };
    expect(COUNTRY_OPTIONS.find((c) => c.code === code)?.name).toBeTruthy();
    expect(checkoutCountryStatus(input)).toBe("ready");
    expect(billingHandoffReview({ ...review, ...input })).toBe("ready");
    expect(MARKET_CURRENCY[deriveBillingMarket(code)].toLowerCase()).toBe(currency);
    expect(
      resolveServerMarket({ billingCountry: code, needsReview: false, lockedCurrency: null }),
    ).toMatchObject({ ok: true, currency });
  });
  it.each(["OTHER", "other", "  ", "SEK", "E1", "P", "U.S."])(
    "holds invalid or unlisted %s just like checkout",
    (code) => {
      const input = { savedCountry: code, formCountry: code };
      expect(billingHandoffReview({ ...review, ...input })).toBe("unlistedCountry");
      expect(checkoutCountryStatus(input)).toBe("unlistedCountry");
      expect(
        resolveServerMarket({ billingCountry: code, needsReview: false, lockedCurrency: null }),
      ).toMatchObject({ ok: false });
    },
  );
  it.each([
    [{ formCountry: "OTHER", savedCountry: "SE" }, "unlistedCountry"],
    [{ formCountry: "LT", savedCountry: "OTHER" }, "unsavedCountry"],
    [{ formCountry: "LT", savedCountry: "LV" }, "unsavedCountry"],
    [{ formCountry: "SE", savedCountry: "SE", saveFailed: true }, "saveFailed"],
    [{ formCountry: "SE", savedCountry: "SE", needsReview: true }, "marketReview"],
    [{ formCountry: "SE", savedCountry: "SE", saving: true }, "loading"],
    [{ formCountry: "SE" }, "needsCountry"],
  ] as const)("holds checkout when the profile is %o", (input, expected) => {
    expect(checkoutCountryStatus(input)).toBe(expected);
    expect(billingHandoffReview({ ...review, ...input })).toBe(expected);
  });
  it.each(["US", "us", " Us "])(
    "holds a new sale for a saved %s without changing existing agreements",
    (code) => {
      const input = { savedCountry: code, formCountry: code };
      expect(checkoutCountryStatus(input)).toBe("marketReview");
      expect(COUNTRY_OPTIONS.some((c) => c.code === "US")).toBe(false);
      for (const mode of ["test", "live"] as const) {
        expect(billingHandoffReview({ ...review, ...input, mode })).toBe("marketReview");
        const summary = {
          planId: "growth",
          access: "paid",
          provider: "stripe",
        } as const;
        expect(billingHandoffReview({ ...review, ...input, mode, summary })).toBe("paidAlready");
        expect(
          billingHandoffReview({
            ...review,
            ...input,
            mode,
            summary,
            plan: "growth",
          }),
        ).toBe("current");
      }
      const saved = { billingCountry: code, needsReview: false };
      expect(resolveServerMarket({ ...saved, lockedCurrency: null })).toEqual({
        ok: false,
        reason: "market_review_required",
      });
      expect(resolveServerMarket({ ...saved, lockedCurrency: "eur" })).toEqual({
        ok: true,
        market: "Other",
        currency: "eur",
      });
      expect(resolveServerMarket({ ...saved, lockedCurrency: "sek" })).toEqual({
        ok: false,
        reason: "currency_switch_held",
      });
      expect(
        resolveServerMarket({
          ...saved,
          lockedCurrency: "eur",
          needsReview: true,
        }),
      ).toEqual({ ok: false, reason: "market_review_required" });
      expect(checkoutCountryStatus({ ...input, formCountry: "DE" })).toBe("unsavedCountry");
    },
  );
  it("keeps other two-letter legacy countries on their existing markets", () => {
    for (const [code, currency] of [
      ["uk", "gbp"],
      ["NO", "eur"],
    ]) {
      expect(checkoutCountryStatus({ formCountry: code, savedCountry: code })).toBe("ready");
      expect(COUNTRY_OPTIONS.some((c) => c.code === code)).toBe(false);
      expect(
        resolveServerMarket({ billingCountry: code, needsReview: false, lockedCurrency: null }),
      ).toMatchObject({ ok: true, currency });
    }
  });
  it.each(["?plan=growth&plan=starter", "?plan=agency&plan=agency", "?plan=growth&%70lan="])(
    "discards ambiguous %s",
    (search) => expect(billingHandoffPlan(search)).toBeUndefined(),
  );
});
