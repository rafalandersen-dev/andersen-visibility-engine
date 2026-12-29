import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { analyzeAnswer, evidenceCohorts, type EvidenceRow } from "@/lib/answer-evidence";
import {
  LOCAL_VISIBILITY_OUTCOMES,
  localVisibilityReport,
  type LocalVisibilityScope,
} from "@/lib/local-visibility";
import { LocalVisibilityReview } from "./LocalVisibilityReview";
import { LocalVisibilitySetup } from "./LocalVisibilitySetup";
import {
  localVisibilityEnglish as t,
  localVisibilityLabels,
  localSetupLabels,
} from "@/i18n/local-visibility";
import { checkedLocalReview, readLocalScope } from "@/lib/local-visibility-input";
const id = (n: number) => "aaaa0000-0000-4000-8000-" + n.toString().padStart(12, "0");
const scope: LocalVisibilityScope = {
  ownerId: id(1),
  projectId: "garden",
  business: "Milo",
  aliases: ["Milo Garden", "MG"],
  market: "Sweden",
  language: "English",
  location: "Malmö",
  service: "Garden centre",
  promptId: id(2),
  promptRevision: 1,
  kind: "discovery",
};
const prompt: EvidenceRow["prompt"] = {
  id: scope.promptId,
  revision: 1,
  createdAt: "2026-08-01T10:00:00Z",
  data: {
    prompt: "Where should I buy new plants in Malmö?",
    intent: "discovery",
    source: "manual",
    market: scope.market,
    language: scope.language,
    brand: scope.business,
    websiteUrl: "https://example.com",
    competitorUrls: ["https://competitor.com"],
    active: true,
  },
};

function row(
  n: number,
  rawAnswer: string,
  changes: Partial<EvidenceRow["input"]> = {},
): EvidenceRow {
  const input: EvidenceRow["input"] = {
    promptId: prompt.id,
    promptRevision: prompt.revision,
    surface: "Fictional surface",
    mode: "consumer-web",
    method: "manual copy",
    modelVersion: "synthetic-v1",
    capturedAt: "2026-08-10T12:00:00Z",
    status: "complete",
    rawAnswer,
    citations: [],
    citationsComplete: true,
    failure: null,
    reportedCostUsd: null,
    sourceUrl: null,
    supersedesId: null,
    ...changes,
  };
  return {
    id: id(n),
    hash: n.toString(16).padStart(64, "0"),
    createdAt: "2026-08-10T12:10:00Z",
    input,
    prompt,
    analysis: analyzeAnswer(input, prompt),
  };
}
const start = "2026-08-01";
const end = "2026-09-01";
const text = "For new plants in Malmö, try Milo Garden.";
const first = row(10, text);
const props = { scope, rows: [first], start, end };
const render = (
  rows: EvidenceRow[],
  overrides: Partial<Parameters<typeof LocalVisibilityReview>[0]> = {},
) => renderToStaticMarkup(createElement(LocalVisibilityReview, { ...props, rows, ...overrides }));

describe("temporary local review", () => {
  it("shows a clear scope and no recommendation from a literal match", () => {
    expect(first.analysis.mention).toBe(true);
    const html = render([first]);
    for (const text of [
      t.session,
      t.context,
      t.not_measured,
      t.discovery,
      scope.business,
      scope.aliases!.join(", "),
      scope.location,
      scope.service,
      prompt.data.prompt,
    ])
      expect(html).toContain(text);
    expect(html.match(/type="checkbox"/g)).toHaveLength(3);
    expect(html).not.toContain('checked=""');
    expect(html).toMatch(/<option value="" selected="">/);
    for (const key of LOCAL_VISIBILITY_OUTCOMES) expect(html).toContain(t[key]);
    expect(html).not.toContain(t.applied);
    expect(html).toContain('type="button"');
    expect(html).not.toContain("<form");
  });
  it("keeps excluded answers inspectable and unreachable for review", () => {
    const failed = row(11, "", { status: "failed", failure: "No response" });
    const cut = row(12, "Partial answer", { status: "truncated", failure: "Cut short" });
    const panel = row(13, "Separate panel capture", { captureContext: { synthetic: true } });
    const html = render([failed, cut, panel]);
    for (const text of [
      t.excluded,
      t.failed,
      t.truncated,
      t.protocol,
      t.not_measured,
      "No response",
      "Partial answer",
    ])
      expect(html).toContain(text);
    expect(html).not.toContain("<select");
    expect(html).not.toContain(t.apply);
  });
  it("restricts the selected cohort, including out-of-window corrections", () => {
    const second = row(11, "Another model", { modelVersion: "v2" });
    const cohortKey = evidenceCohorts([first, second], start, end)[0].key;
    const html = render([first, second], { cohortKey });
    expect(html).toContain(text);
    expect(html).not.toContain("Another model");
    const replacement = row(12, "Later correction", {
      capturedAt: end + "T10:00:00Z",
      supersedesId: first.id.toUpperCase(),
    });
    const empty = render([first, replacement]);
    expect(empty).toContain(t.empty);
    expect(empty).not.toContain(text);
    expect(empty).not.toContain("Later correction");
    const duplicate = render([
      first,
      { ...first, id: first.id.toUpperCase(), hash: "b".repeat(64) },
    ]);
    expect(duplicate).toContain(t.inconsistent);
    expect(duplicate).not.toContain(t.apply);
  });
  it.each(["en", "pl", "sv", "da"])(
    "marks a shared citation in %s without assigning it to the business",
    (locale) => {
      const labels = localVisibilityLabels(locale);
      const link = "https://shop.example.com/another";
      const r = row(43, text, { citations: [link, "https://example.com/work"] });
      r.prompt = {
        ...prompt,
        data: { ...prompt.data, competitorUrls: ["https://shop.example.com"] },
      };
      r.analysis = analyzeAnswer(r.input, r.prompt);
      const view = render([r], { labels });
      expect(view.split(labels.sharedSource)).toHaveLength(2);
      expect(view).toContain(link);
      expect(view).not.toContain("data-shared-answers");
      expect(view).not.toContain("href=");
      expect(labels.sharedExplanation.length).toBeGreaterThan(50);
      if (locale !== "en") {
        expect(labels.sharedExplanation).not.toBe(t.sharedExplanation);
        expect(labels.ambiguousCitations).not.toBe(t.ambiguousCitations);
      }
    },
  );
  it("escapes answer text, renders inert URLs and accepts supplied copy", () => {
    const html = render(
      [
        row(10, "<script>fake()</script>", {
          citations: ["https://example.com/a"],
          citationsComplete: false,
        }),
      ],
      { labels: { ...t, title: "Private review" } },
    );
    expect(html).toContain("Private review");
    expect(html).toContain(t.partial);
    expect(html).toContain("&lt;script&gt;");
    expect(html).not.toContain("<script>");
    expect(html).toContain("https://example.com/a");
    expect(html).not.toContain("href=");
  });
  it("discards local state as soon as the owner, project, business, prompt or window changes", () => {
    const key = LocalVisibilityReview(props).key;
    expect(key).not.toBeNull();
    expect(LocalVisibilityReview({ ...props, scope: { ...scope } }).key).toBe(key);
    for (const patch of [
      { ownerId: id(61) },
      { projectId: "second" },
      { aliases: ["MG"] },
      { location: "Lund" },
      { service: "Plants" },
      { promptId: id(62) },
      { promptRevision: 2 },
      { kind: "brand" as const },
    ]) {
      expect(LocalVisibilityReview({ ...props, scope: { ...scope, ...patch } }).key).not.toBe(key);
    }
    expect(LocalVisibilityReview({ ...props, end: "2026-10-01" }).key).not.toBe(key);
    expect(LocalVisibilityReview({ ...props, cohortKey: "other" }).key).not.toBe(key);
    expect(render([first], { start: end })).toContain(t.unavailable);
    expect(render([first], { scope: { ...scope, service: "" } })).not.toContain(text);
  });
});

describe("explicit session decisions", () => {
  const checks = { checkBusiness: true, checkLocation: true, checkService: true };
  const draft = {
    checks,
    outcome: "recommended",
    reason: "The answer recommends this local shop.",
    passage: "try Milo Garden.",
  };
  const at = "2026-08-12T10:00:00Z";
  it("requires the checks, explicit outcome, reason and a verbatim excerpt", () => {
    for (const key of Object.keys(checks)) {
      expect(
        checkedLocalReview(scope, first, { ...draft, checks: { ...checks, [key]: false } }, at),
      ).toBeNull();
    }
    for (const patch of [
      { outcome: "" },
      { reason: "  " },
      { passage: "" },
      { passage: "Invented text." },
      { outcome: "unknown" },
      { reason: "X".repeat(501) },
    ]) {
      expect(checkedLocalReview(scope, first, { ...draft, ...patch }, at)).toBeNull();
    }
    expect(checkedLocalReview(scope, first, draft, "2026-07-12T10:00:00Z")).toBeNull();
  });
  it("rejects an invisible excerpt even when the original contains it", () => {
    const invisible = "\u200b\u200d";
    for (const raw of [invisible, text + invisible]) {
      const r = row(26, raw);
      expect(checkedLocalReview(scope, r, { ...draft, passage: invisible }, at)).toBeNull();
    }
  });
  it("prevents a draft from attaching to an ineligible or mismatched answer", () => {
    for (const patch of [
      { business: "Another name" },
      { market: "Elsewhere" },
      { language: "Other" },
      { promptId: id(75) },
      { promptRevision: 6 },
    ]) {
      expect(checkedLocalReview({ ...scope, ...patch }, first, draft, at)).toBeNull();
    }
    for (const change of [
      { status: "truncated" as const, failure: "Cut short" },
      { captureContext: { synthetic: true } },
      { promptRevision: 2 },
    ]) {
      expect(checkedLocalReview(scope, row(22, text, change), draft, at)).toBeNull();
    }
  });
  it("binds the outcome to the reviewed answer and keeps namesakes and generic answers outside the denominator", () => {
    const rows = [
      first,
      row(11, "This is Milo in Bristol."),
      row(12, "Choose a local shop."),
      row(13, "Another shop is best."),
    ];
    const reviews = ["recommended", "wrong_location", "generic", "rival_only"].map((outcome, i) => {
      const review = checkedLocalReview(
        scope,
        rows[i],
        {
          ...draft,
          outcome,
          passage: rows[i].input.rawAnswer,
          reason: "Owner checked the evidence.",
        },
        at,
      );
      if (!review) throw Error("Expected an explicit session review");
      expect(review).toMatchObject({
        scope,
        answerHash: rows[i].hash,
        reviewerId: scope.ownerId,
        answerId: rows[i].id,
      });
      return review;
    });
    expect(localVisibilityReport({ scope, rows, start, end, reviews })).toMatchObject({
      eligible: 2,
      recommended: 1,
      missed: 1,
      excluded: 2,
      pending: 0,
    });
    expect(localVisibilityReport({ scope, rows, start, end, reviews: [] })).toMatchObject({
      state: "not_measured",
      pending: 4,
    });
  });
});

describe("review setup in the evidence panel", () => {
  const context = { ownerId: scope.ownerId, projectId: scope.projectId, prompt };
  function form() {
    const data = new FormData();
    data.set("location", " Malmö ");
    data.set("service", scope.service);
    data.set("aliases", "Milo Garden\r\n\n MG ");
    data.set("kind", "discovery");
    return data;
  }
  it("takes the business and revision from authenticated project evidence even with conflicting form entries", () => {
    const data = form();
    for (const k of [
      "ownerId",
      "projectId",
      "business",
      "language",
      "promptId",
      "market",
      "promptRevision",
    ])
      data.set(k, "untrusted");
    expect(readLocalScope(context, data)).toEqual({ success: true, data: scope });
  });
  it("requires a deliberate question type, nonempty service and service area, and bounded aliases", () => {
    for (const [field, bad] of [
      ["kind", ""],
      ["kind", "other"],
      ["location", " "],
      ["service", "  "],
      ["aliases", "x\n".repeat(11)],
      ["aliases", "x".repeat(121)],
    ]) {
      const data = form();
      data.set(field, bad);
      expect(readLocalScope(context, data).success).toBe(false);
    }
  });
  it("drops setup state for a different owner, project, group or measurement window", () => {
    const cohort = evidenceCohorts([first], start, end)[0];
    const setup = { ...context, cohort, start, end, rows: [first], locale: "en" };
    const key = LocalVisibilitySetup(setup).key;
    for (const update of [
      { ownerId: id(3) },
      { projectId: "another" },
      { start: "2026-07-01" },
      { end: "2026-09-11" },
      { cohort: { ...cohort, key: "another" } },
    ])
      expect(LocalVisibilitySetup({ ...setup, ...update }).key).not.toBe(key);
    for (const locale of ["en", "pl-PL", "sv_SE", "da-DK"]) {
      const html = renderToStaticMarkup(createElement(LocalVisibilitySetup, { ...setup, locale }));
      expect(html).toContain(localSetupLabels(locale).begin);
      expect(html).not.toContain(first.input.rawAnswer);
      expect(render([first], { labels: localVisibilityLabels(locale) })).toContain(
        localVisibilityLabels(locale).session,
      );
    }
  });
  it("preserves the original saved line endings for an exact pasted excerpt", () => {
    const quote = "Milo Garden\r\nin Malmö";
    expect(
      checkedLocalReview(
        scope,
        row(21, quote),
        {
          checks: { checkBusiness: true, checkLocation: true, checkService: true },
          reason: "Same garden centre",
          outcome: "recommended",
          passage: quote.replace("\r", ""),
        },
        "2026-08-11T00:00:00Z",
      )?.passage,
    ).toBe(quote);
  });
});
