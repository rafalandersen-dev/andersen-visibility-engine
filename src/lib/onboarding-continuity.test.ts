import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { continuityCopy, continuityText } from "@/i18n/onboarding-continuity";
import { UI_LANGUAGE_CODES } from "@/i18n/ui-languages";
import {
  billingHandoffPlan,
  billingHandoffReview,
  checkoutMode,
  firstUsefulStep,
  onboardingWebsiteHost,
  paidPlanInterest,
} from "./onboarding-continuity";

const route = (name: string) =>
  readFileSync(new URL(`../routes/_authenticated/${name}`, import.meta.url), "utf8");

describe("plan interest handoff", () => {
  it("accepts only a known paid plan", () => {
    expect(paidPlanInterest("growth")).toBe("growth");
    expect(paidPlanInterest("freePreview")).toBeUndefined();
    for (const bad of ["enterprise", "", null, undefined, 3, { plan: "growth" }])
      expect(paidPlanInterest(bad)).toBeUndefined();
  });
  it("reads the plan from the address and ignores everything else in it", () => {
    expect(billingHandoffPlan("?plan=agency&market=se")).toBe("agency");
    expect(billingHandoffPlan("?plan=growth%27--&checkout=success")).toBeUndefined();
    expect(billingHandoffPlan("")).toBeUndefined();
  });
});

describe("checkout mode comes from the verified status only", () => {
  it("separates loading, unavailable, held, test and live", () => {
    expect(checkoutMode(undefined)).toBe("loading");
    expect(checkoutMode(null)).toBe("unavailable");
    const status = (mode: "test" | "live" | null) => ({
      liveCheckoutHeld: mode !== "live",
      sandboxAvailable: mode === "test",
      checkoutAvailable: mode !== null,
    });
    expect(checkoutMode(status(null))).toBe("held");
    expect(checkoutMode(status("test"))).toBe("test");
    expect(checkoutMode(status("live"))).toBe("live");
  });
  it("holds on an incomplete or contradictory answer", () => {
    expect(checkoutMode({})).toBe("held");
    expect(checkoutMode({ checkoutAvailable: "true", sandboxAvailable: true })).toBe("held");
    expect(checkoutMode({ checkoutAvailable: true, sandboxAvailable: false })).toBe("held");
    expect(
      checkoutMode({ checkoutAvailable: true, sandboxAvailable: false, liveCheckoutHeld: true }),
    ).toBe("held");
  });
});

describe("billing review of the plan picked before setup", () => {
  const free = { planId: "freePreview" as const, access: "free" as const };
  const base = {
    plan: "growth" as const,
    summary: free,
    summaryLoading: false,
    mode: "live" as const,
    savedCountry: "PL",
    formCountry: "PL",
  };
  it("is ready only with a verified free account, open checkout and the saved country", () => {
    expect(billingHandoffReview(base)).toBe("ready");
    expect(billingHandoffReview({ ...base, mode: "test" })).toBe("ready");
  });
  it.each([
    [{ summary: null, summaryLoading: true }, "loading"],
    [{ summary: null }, "unavailable"],
    [{ summary: { planId: null, access: "unknown" as const } }, "unavailable"],
    [{ summary: { planId: "growth" as const, access: "paid" as const } }, "current"],
    [{ summary: { planId: "starter" as const, access: "paid" as const } }, "paidAlready"],
    [{ mode: "loading" as const }, "loading"],
    [{ mode: "unavailable" as const }, "unavailable"],
    [{ mode: "held" as const }, "held"],
    [{ savedCountry: undefined }, "needsCountry"],
    [{ savedCountry: "" }, "needsCountry"],
    [{ formCountry: "SE" }, "unsavedCountry"],
  ])("never offers checkout for %o", (change, expected) => {
    expect(billingHandoffReview({ ...base, ...change })).toBe(expected);
  });
});

describe("first useful step uses only what the customer entered", () => {
  const service = (name: string, priority = "Medium") => ({ name, priority });
  it("asks for a service before anything else", () => {
    expect(firstUsefulStep({ websiteUrl: "example.com" }, [service("  ")])).toEqual({
      kind: "addService",
    });
  });
  it("asks for a website when none or an unusable one was entered", () => {
    expect(firstUsefulStep({}, [service("Massage")])).toEqual({ kind: "addWebsite" });
    expect(firstUsefulStep({ websiteUrl: "http://" }, [service("Massage")])).toEqual({
      kind: "addWebsite",
    });
  });
  it("names the highest priority service when the audience is missing", () => {
    expect(
      firstUsefulStep({ websiteUrl: "https://www.example.com/x", targetAudience: " " }, [
        service("Sauna"),
        service(" Massage ", "High"),
      ]),
    ).toEqual({ kind: "describeAudience", subject: "Massage" });
  });
  it("names the real host once the profile is filled in", () => {
    expect(
      firstUsefulStep({ websiteUrl: "www.example.com", targetAudience: "Runners" }, [
        service("Massage"),
      ]),
    ).toEqual({ kind: "connectSite", subject: "example.com" });
  });
  it.each([
    [" HTTPS://WWW.Example.COM:443/path?source=private#item ", "example.com"],
    ["hTtP://www.Shop.Example.se:80/about", "shop.example.se"],
    ["httpstudio.se", "httpstudio.se"],
    ["https-help.example.org/contact", "https-help.example.org"],
    ["www.bücher.de/angebote", "xn--bcher-kva.de"],
    ["studio.example.com/about/@team", "studio.example.com"],
  ])("uses only the supplied website hostname for %s", (websiteUrl, subject) => {
    expect(onboardingWebsiteHost(websiteUrl)).toBe(subject);
    expect(
      firstUsefulStep({ websiteUrl, targetAudience: "Runners" }, [service("Massage")]),
    ).toEqual({ kind: "connectSite", subject });
  });
  it.each([
    "http",
    "https://",
    "https:example.com",
    "https:///example.com",
    "https://https://example.com",
    "//example.com",
    "ftp://example.com",
    "mailto:studio@example.com",
    "https:\\\\example.com",
    "example.com\\@other.example",
    "https://@example.com",
    "https://person:pass@example.com",
    "person@example.com",
    "https://%65xample.com",
    "https://example.com:8080",
    "https://example.com:",
    "https://127.0.0.1",
    "http://[::1]",
    "\thttps://example.com",
    "https://exa\nmple.com",
    "example.com\r",
    "ex\u0000ample.com",
    "exam\u007fple.com",
    "exa\u200bmple.com",
    "example.com/a b",
    "localhost",
    "intranet",
    "site.local",
    "site.internal",
    "www.se",
    "www.",
    "studio..se",
    "-studio.se",
    "studio-.se",
    "my_studio.se",
    "studio.s",
    "studio.123",
    "a".repeat(64) + ".se",
    ("a".repeat(63) + ".").repeat(4) + "se",
    "example.com/" + "x".repeat(2048),
  ])("returns to website setup for unusable input %#", (websiteUrl) => {
    expect(onboardingWebsiteHost(websiteUrl)).toBe("");
    expect(
      firstUsefulStep({ websiteUrl, targetAudience: "Runners" }, [service("Massage")]),
    ).toEqual({ kind: "addWebsite" });
  });
  it("keeps service and website gaps ahead of audience suggestions", () => {
    expect(onboardingWebsiteHost(null)).toBe("");
    expect(onboardingWebsiteHost(42)).toBe("");
    expect(firstUsefulStep({ websiteUrl: "https:///example.com" }, [])).toEqual({
      kind: "addService",
    });
    expect(firstUsefulStep({ websiteUrl: "https:///example.com" }, [service("Massage")])).toEqual({
      kind: "addWebsite",
    });
  });
});

describe("continuity copy", () => {
  const keys = Object.keys(continuityCopy.en).sort();
  const placeholders = (text: string) => (text.match(/\{[^{}]+\}/g) ?? []).sort();
  it.each(UI_LANGUAGE_CODES)("%s is complete and keeps placeholders", (locale) => {
    const copy = continuityCopy[locale] as Record<string, string>;
    expect(Object.keys(copy).sort()).toEqual(keys);
    for (const key of keys) {
      expect(key.startsWith("continuity."), key).toBe(true);
      expect(copy[key].trim(), `${locale}:${key}`).not.toBe("");
      expect(copy[key], `${locale}:${key}`).not.toMatch(/[\u2013\u2014]/);
      expect(placeholders(copy[key]), `${locale}:${key}`).toEqual(
        placeholders((continuityCopy.en as Record<string, string>)[key]),
      );
    }
  });
  it.each(["pl", "sv", "da"] as const)("%s is authored, not copied English", (locale) => {
    const copy = continuityCopy[locale] as Record<string, string>;
    const copied = keys.filter(
      (key) => copy[key] === (continuityCopy.en as Record<string, string>)[key],
    );
    expect(copied).toEqual([]);
  });
  it("fills variables and falls back to English", () => {
    expect(continuityText("xx", "continuity.billing.title", { plan: "Growth" })).toBe(
      "You looked at the Growth plan",
    );
    expect(continuityText("pl", "continuity.review.cta", { plan: "Agency" })).toContain("Agency");
  });
  it("promises no results and names no price or cap", () => {
    for (const locale of UI_LANGUAGE_CODES)
      for (const text of Object.values(continuityCopy[locale]))
        expect(text).not.toMatch(/guarantee|ranking|\$\s?\d|\b50\b/i);
  });
});

describe("the routes wire the decisions the way they are tested", () => {
  const onboarding = route("app.onboarding.tsx");
  it("uses the same host for the default project name and the suggested first step", () => {
    expect(onboarding).toContain("onboardingWebsiteHost(w.websiteUrl)");
    expect(onboarding).not.toContain("hostFromUrl");
    expect(onboarding).toContain("firstUsefulStep(completedProject, savedSetup.services)");
  });
  const billing = route("app.billing.tsx");
  it("onboarding starts the website scan only from its own control", () => {
    expect(onboarding.match(/runScan\(\)/g)).toHaveLength(2); // the definition and one button
    expect(onboarding).toContain("onClick={() => void runScan()}");
    const next = onboarding.slice(onboarding.indexOf("function handleContinue"));
    expect(next.slice(0, next.indexOf("\n  }"))).not.toContain("runScan");
  });
  it("onboarding reaches generation only with consent given on the completion screen", () => {
    expect(onboarding.match(/handleGenerate\(true, true\)/g)).toHaveLength(1);
    expect(onboarding).toContain("if (aiConsent) void handleGenerate(true, true);");
    expect(onboarding).toContain("disabled={!aiConsent || generating}");
    // Consent is per attempt: it is neither prefilled nor restored from the draft.
    expect(onboarding).toContain("const [aiConsent, setAiConsent] = useState(false);");
    expect(onboarding.match(/setAiConsent\(/g)).toHaveLength(2);
    expect(onboarding).toContain("if (useAi) setAiConsent(false);");
    expect(onboarding).toContain("setAiConsent(e.target.checked)");
    expect(onboarding).not.toContain("saved.aiConsent");
  });
  it("onboarding only links to billing and never touches checkout or entitlements", () => {
    expect(onboarding).toContain('to: "/app/billing", search: { plan: paidPlan }');
    expect(onboarding).not.toMatch(/stripe|checkout|setManualEntitlement|setBillingProfile/i);
    expect(onboarding).not.toContain("localStorage");
  });
  it("billing drops the stale notice and opens checkout only from a guarded click", () => {
    expect(billing).not.toContain("beta.limit.paddle");
    expect(billing).not.toContain("launch.item.paddlePending");
    expect(billing).toContain(
      'if (handoffState === "ready") void choosePlan(handoffPlan, event.currentTarget);',
    );
    expect(billing).toContain('disabled={handoffState !== "ready" || checkoutBusy}');
    // The handoff is read, bound to the signed-in account, and nothing else happens in effects.
    expect(billing).toContain("setHandoff(plan ? { userId, plan } : null);");
    expect(billing).toContain("handoff.userId === userId");
    expect(billing.match(/choosePlan\(/g)).toHaveLength(3); // definition, plan cards, handoff
    expect(billing).not.toMatch(/setBillingCountry\([^c]/); // only the customer's own edit
  });
});
