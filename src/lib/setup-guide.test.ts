import { expect, it } from "vitest";
import { UI_LANGUAGE_CODES } from "@/i18n/catalogs";
import { setupGuideCopy } from "@/i18n/setup-guide";
import { continuityText } from "@/i18n/onboarding-continuity";
import { translate } from "@/i18n/translate";
import {
  guideFragment,
  guideHref,
  guideSteps,
  readGuideStep,
  publicGuideLink,
} from "./setup-guide";

it("round trips the seven public positions without a workspace, query or viewer identifier", () => {
  expect(new Set(guideSteps).size).toBe(7);
  guideSteps.forEach((name, i) => {
    const hash = "#setup-" + name;
    expect(guideFragment(i + 1)).toBe(hash);
    expect(guideHref(i + 1)).toBe("/demo-script" + hash);
    expect(publicGuideLink(i + 1)).toBe("https://milogrowth.com/demo-script" + hash);
    expect(readGuideStep(hash)).toBe(i + 1);
  });
});

it("does not interpret anything except an exact guide marker", () => {
  for (const malformed of [
    "",
    "#",
    "#setup-review\n",
    "#setup-Review",
    "#setup-missing",
    "#setup-%67oal",
    "#setup-review?x",
    "#setup-goal#review",
    "#setup-profile/",
    "#setup-offer&key=1",
    "#access_token=example",
    "#setup-__proto__",
  ]) {
    expect(readGuideStep(malformed)).toBe(1);
    expect(publicGuideLink(readGuideStep(malformed))).toBe(
      "https://milogrowth.com/demo-script#setup-market",
    );
    expect(guideHref(readGuideStep(malformed))).toBe("/demo-script#setup-market");
  }
});

it.each(UI_LANGUAGE_CODES)(
  "has full guide copy and uses the real setup controls in %s",
  (language) => {
    const copy = setupGuideCopy[language];
    expect(copy.fromAudit.match(/\{action\}/g)).toHaveLength(1);
    expect(copy.fixedSite.trim()).not.toBe("");
    expect(Object.keys(copy.steps)).toEqual([...guideSteps]);
    expect(new Set(guideSteps.map((k) => copy.steps[k].label)).size).toBe(guideSteps.length);
    for (const step of Object.values(copy.steps)) {
      for (const value of Object.values(step)) {
        expect(value.trim()).not.toBe("");
        expect(value).not.toMatch(/[{}]|https?:|@|<|>/);
      }
      expect(step.example).toContain("Hjul 17");
    }
    expect(copy.steps.profile.tip).toContain(continuityText(language, "continuity.fast.cta"));
    expect(copy.steps.review.body).toContain(continuityText(language, "continuity.save.cta"));
    expect(copy.steps.review.tip).toContain(
      continuityText(language, "continuity.step.connectSite.cta"),
    );
    for (const action of ["setupReview", "continue", "skip"]) {
      expect(copy.steps.review.body).toContain(translate(language, "knowledge.ui." + action));
    }
    expect(copy.steps.goal.example).toContain(translate(language, "goal.bookings"));
    expect(copy.steps.review.example).toContain(translate(language, "goal.bookings"));
  },
);
