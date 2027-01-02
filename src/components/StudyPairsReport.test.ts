import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { comparisonText } from "@/i18n/study-comparison";
import type { studyPairs } from "@/lib/study-pairs";
import { StudyPairsReport } from "./StudyPairsReport";

type Result = NonNullable<ReturnType<typeof studyPairs>>;
const locales = ["en", "pl", "sv", "da"] as const;
type Language = (typeof locales)[number];
const questions = Array.from({ length: 10 }, (_, i) => "XX-D" + String(i + 1).padStart(2, "0"));
const reasons = [
  "baseline_not_eligible",
  "follow_up_not_eligible",
  "review_missing",
  "review_conflict",
  "baseline_after_change",
  "follow_up_before_both_improvements",
  "baseline_not_before_improvements",
  "review_missing",
  "baseline_not_eligible",
  "follow_up_not_eligible",
];
function example(count: number, accounted: number): Result {
  return {
    accounted,
    eligibleAnswers: count * 2,
    verifiedChanges: 3,
    independentlyVerifiedChanges: 1,
    pairs: questions.slice(0, count).map((questionId, i) => ({
      questionId,
      baseline: i % 2 === 1,
      followUp: i % 3 === 0,
      // Real elapsed times differ even on the same weekly schedule.
      elapsedMs: 21 * 86_400_000 - 61_000 + i * 31_000,
    })),
    missing: questions.slice(count).map((questionId, i) => ({ questionId, reason: reasons[i] })),
  };
}
const render = (result: Result, language: Language = "en") =>
  renderToStaticMarkup(createElement(StudyPairsReport, { result, language }));
const visible = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
function rows(html: string, kind: "pair" | "missing") {
  return Array.from(
    html.matchAll(
      new RegExp(
        `<([a-z0-9]+)\\b[^>]*\\sdata-study-${kind}(?=[\\s=>])[^>]*>[\\s\\S]*?<\\/\\1>`,
        "gi",
      ),
    ),
    (m) => m[0],
  );
}
function assertSlots(html: string, result: Result) {
  const found = rows(html, "pair");
  const missing = rows(html, "missing");
  expect(found).toHaveLength(result.pairs.length);
  expect(missing).toHaveLength(result.missing.length);
  for (const { questionId, elapsedMs } of result.pairs) {
    const row = found.find((item) => visible(item).includes(questionId));
    expect(row).toContain(`data-study-elapsed="${elapsedMs}"`);
  }
  for (const { questionId, reason } of result.missing) {
    const row = missing.find((item) => visible(item).includes(questionId));
    expect(row).toBeDefined();
    const label = visible(row!).replace(questionId, "").trim();
    expect(label).toMatch(/\p{L}{3}/u);
    expect(label).not.toContain(reason);
  }
  expect(visible(html)).not.toMatch(/NaN|undefined|Infinity|\{\w+\}/);
}
describe("owner discovery comparison", () => {
  it.each(locales)(
    "lists ten reasons and no rate when there are no comparable questions in %s",
    (language) => {
      const result = example(0, 21);
      const html = render(result, language);
      assertSlots(html, result);
      expect(html).toContain("data-no-pairs");
      expect(html).toContain("data-partial-study");
      expect(visible(html)).toContain(comparisonText[language].empty);
      expect(html).not.toContain("data-study-elapsed");
      expect(visible(html)).not.toMatch(/%|\b0\s*\/\s*0\b/);
    },
  );
  it.each(locales)(
    "keeps one eligible pair separate from the nine missing questions in %s",
    (language) => {
      const result = example(1, 23);
      const html = render(result, language);
      assertSlots(html, result);
      expect(html).toContain("data-partial-study");
      expect(html).not.toContain("data-no-pairs");
      const copy = comparisonText[language];
      expect(visible(html)).toContain(copy.summary);
      expect(visible(html)).toContain(copy.slots + " 23 / 40");
      expect(visible(html)).toContain(copy.eligible + " 2 / 40");
      expect(visible(html)).toContain(copy.changes + " 3");
      expect(visible(html)).toContain(copy.independent + " 1");
      expect(visible(rows(html, "pair")[0])).toContain(
        [copy.week1, copy.no, copy.week4, copy.yes, copy.elapsed].join(" "),
      );
      expect(visible(rows(html, "pair")[0])).toMatch(/\b20\D+23\D+58\D+59\b/);
      expect(visible(rows(html, "missing")[3])).toContain(copy.conflict);
    },
  );
  it.each(locales)(
    "shows ten pairs with their actual elapsed times for a fully accounted grid in %s",
    (language) => {
      const result = example(10, 40);
      const html = render(result, language);
      assertSlots(html, result);
      expect(html).not.toContain("data-no-pairs");
      expect(html).not.toContain("data-partial-study");
    },
  );
  it.each(locales)("distinguishes unknown assignment dates from zero in %s", (language) => {
    const report = example(1, 23);
    report.independentlyVerifiedChanges = null;
    const html = visible(render(report, language));
    const copy = comparisonText[language];
    expect(html).toContain(copy.independent + " " + copy.unconfirmed);
    expect(html).not.toContain(copy.independent + " 0");
  });

  it("distinguishes having all ten pairs from having records for all forty slots", () => {
    const partial = render(example(10, 20));
    expect(partial).toContain("data-partial-study");
    expect(rows(partial, "pair")).toHaveLength(10);
    const complete = render(example(0, 40));
    expect(complete).not.toContain("data-partial-study");
    expect(complete).toContain("data-no-pairs");
    expect(visible(complete)).toContain(comparisonText.en.eligible + " 0 / 40");
    expect(visible(complete)).not.toContain("%");
  });
  it("localizes the missing reasons in each supported language", () => {
    const labels = locales.map((lang) =>
      rows(render(example(0, 21), lang), "missing").map(visible),
    );
    expect(new Set(labels.map((values) => values.join("|"))).size).toBe(locales.length);
    for (const reasons of labels)
      expect(new Set(reasons.map((label) => label.replace(/XX-D\d+/, ""))).size).toBeGreaterThan(1);
  });
  it("uses a neutral fallback for an unknown reason without exposing its raw contents or inventing a rate", () => {
    const result = example(0, 20);
    result.missing[0].reason = "synthetic_unknown_code";
    const html = render(result);
    expect(visible(rows(html, "missing")[0])).toContain(comparisonText.en.unknown);
    expect(html).not.toContain(result.missing[0].reason);
    expect(visible(html)).not.toMatch(/%|\b0\s*\/\s*0\b/);
  });
});
