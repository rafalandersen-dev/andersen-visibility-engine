import { citationAttribution, competitorHosts, sharedCitation } from "./answer-attribution";
import { describe, expect, it } from "vitest";
import { analyzeAnswer, evidenceCohorts, type EvidenceRow } from "./answer-evidence";
import {
  localVisibilityDecisionSchema,
  localVisibilityReport,
  localVisibilityReviewSchema,
  localVisibilityScopeSchema,
  type LocalVisibilityOutcome,
  type LocalVisibilityReview,
  type LocalVisibilityScope,
} from "./local-visibility";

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
function review(r: EvidenceRow, outcome: LocalVisibilityOutcome): LocalVisibilityReview {
  return {
    scope,
    answerId: r.id,
    answerHash: r.hash,
    reviewerId: scope.ownerId,
    reviewedAt: "2026-08-20T12:00:00Z",
    outcome,
    reason: "Owner checked the service, area, identity and recommendation.",
    passage: r.input.rawAnswer || null,
  };
}
const namesake = row(10, "Milo is a garden centre in Bristol, England.", {
  citations: ["https://elsewhere.com/uk"],
});
const generic = row(11, "For general garden advice use a peat-free soil mix.");
const rival = row(12, "In Malmö, try the competitor for new plants.", {
  citations: ["https://competitor.com/plant"],
});
const client = row(13, "In Malmö, try Milo for new plants.", {
  citations: ["https://example.com/plant"],
});
const start = "2026-08-01",
  end = "2026-09-01";
const report = (rows: EvidenceRow[], reviews: LocalVisibilityReview[] = []) =>
  localVisibilityReport({ scope, rows, reviews, start, end });

describe("owner-reviewed local recommendations", () => {
  it("counts the four launch examples by explicit review, preserving the literal observations", () => {
    const rows = [client, generic, namesake, rival];
    const original = structuredClone(rows);
    const reviews = [
      review(namesake, "wrong_business"),
      review(rival, "rival_only"),
      review(client, "recommended"),
      review(generic, "generic"),
    ];
    expect(report(rows)).toMatchObject({ state: "not_measured", eligible: 0, pending: 4 });
    const result = report(rows, reviews);
    expect(result).toMatchObject({
      state: "observed",
      eligible: 2,
      mentions: 1,
      citationSamples: 2,
      ownCitations: 1,
      recommended: 1,
      missed: 1,
      excluded: 2,
      pending: 0,
      sentiment: "insufficient",
    });
    expect(result.items.map((i) => [i.answerId, i.status, i.reason])).toEqual([
      [client.id, "recommended", "recommended"],
      [generic.id, "excluded", "generic"],
      [namesake.id, "excluded", "wrong_business"],
      [rival.id, "missed", "rival_only"],
    ]);
    expect(result.items[0].review).toEqual(reviews[2]);
    expect(rows).toEqual(original);
    expect(rows.every((r) => !r.analysis.verified)).toBe(true);
    expect(evidenceCohorts(rows, start, end)[0]).toMatchObject({
      mentionSamples: 4,
      mentions: 2,
      citationSamples: 4,
      ownCitations: 1,
    });
  });
});

describe("eligibility and unknowns", () => {
  it("distinguishes no eligible observations from one actual missed recommendation", () => {
    const excluded = [review(namesake, "wrong_location"), review(generic, "generic")];
    expect(report([namesake, generic], excluded)).toMatchObject({
      state: "not_measured",
      eligible: 0,
      recommended: 0,
      excluded: 2,
      pending: 0,
    });
    expect(report([rival], [review(rival, "rival_only")])).toMatchObject({
      state: "not_observed",
      eligible: 1,
      recommended: 0,
      missed: 1,
    });
    expect(report([client], [review(client, "unclear")])).toMatchObject({
      state: "not_measured",
      pending: 1,
      items: [{ reason: "unclear", review: { outcome: "unclear" } }],
    });
  });
  it.each(["mentioned_only", "explicitly_not_recommended", "not_present"] as const)(
    "records a reviewed %s as a missed recommendation and infers no sentiment",
    (outcome) => {
      expect(report([client], [review(client, outcome)])).toMatchObject({
        state: "not_observed",
        eligible: 1,
        missed: 1,
        sentiment: "insufficient",
        mentions: outcome === "not_present" ? 0 : 1,
        items: [{ reason: outcome }],
      });
    },
  );
  it("never derives business identity or a recommendation from an alias, wording or URL", () => {
    const alias = row(14, "In Malmö, try MG for new plants.", { citationsComplete: false });
    expect(alias.analysis.mention).toBe(false);
    expect(report([alias])).toMatchObject({ pending: 1, eligible: 0 });
    // A complete, reviewed answer may establish a recommendation despite partial citation metadata.
    expect(report([alias], [review(alias, "recommended")])).toMatchObject({
      eligible: 1,
      recommended: 1,
      mentions: 1,
      ownCitations: 0,
      citationSamples: 0,
    });
    expect(alias.analysis.ownCitation).toBeNull();
    expect(report([client], [review(client, "wrong_service")])).toMatchObject({
      eligible: 0,
      excluded: 1,
    });
  });
  it("counts each business only once across aliases and domain variants, and ignores stale flags", () => {
    const full = row(14, "MG or Milo Garden in Malmö", {
      citations: ["https://example.com/a", "https://www.example.com/b", "https://example.com/a"],
    });
    const partial = row(15, "MG", {
      citations: ["https://example.com/a"],
      citationsComplete: false,
    });
    full.analysis.ownCitation = false;
    partial.analysis.ownCitation = true;
    const result = report(
      [full, partial],
      [review(full, "mentioned_only"), review(partial, "recommended")],
    );
    expect(result).toMatchObject({
      eligible: 2,
      mentions: 2,
      recommended: 1,
      ownCitations: 1,
      citationSamples: 1,
    });
  });
  it("excludes failures, truncated and panel captures even with a positive annotation", () => {
    const rows = [
      row(15, "Milo", { status: "failed", failure: "unavailable" }),
      row(16, "Milo", { status: "truncated", failure: "cut off" }),
      row(17, "Milo", { captureContext: { panelId: id(100) } }),
    ];
    expect(
      report(
        rows,
        rows.map((r) => review(r, "recommended")),
      ),
    ).toMatchObject({
      state: "not_measured",
      excluded: 3,
      eligible: 0,
      items: [
        { reason: "failed", review: null },
        { reason: "truncated", review: null },
        { reason: "protocol", review: null },
      ],
    });
  });
  it("keeps panel answers excluded without suppressing a comparable ordinary report", () => {
    const panel = row(101, "Milo", { captureContext: { location: { collectionCity: "Miami" } } });
    const another = row(102, "Milo", { captureContext: { session: { signedIn: "signed_out" } } });
    const rows = [panel, client, another, rival];
    const reviews = rows.map((r) => review(r, r === rival ? "rival_only" : "recommended"));
    expect(report(rows, reviews)).toMatchObject({
      state: "observed",
      eligible: 2,
      recommended: 1,
      missed: 1,
      pending: 0,
      excluded: 2,
      mentions: 1,
      ownCitations: 1,
      citationSamples: 2,
      items: [
        { reason: "protocol", review: null },
        { reason: "recommended" },
        { reason: "protocol", review: null },
        { reason: "rival_only" },
      ],
    });
    const groups = evidenceCohorts(rows, start, end);
    const selected = (cohortKey: string) =>
      localVisibilityReport({ scope, rows, reviews, start, end, cohortKey });
    expect(selected(groups[0].key)).toMatchObject({
      state: "not_measured",
      excluded: 1,
      eligible: 0,
      pending: 0,
    });
    expect(selected(groups[1].key)).toMatchObject({
      state: "observed",
      excluded: 0,
      eligible: 2,
      pending: 0,
    });
  });
  it("keeps a panel exclusion independent when ordinary model placeholders cannot be pooled", () => {
    const rows = [
      row(103, "Milo", { modelVersion: "Okänt" }),
      row(104, "Milo", { captureContext: {} }),
      row(105, "Milo", { modelVersion: "Okänt" }),
    ];
    expect(
      report(
        rows,
        rows.map((r) => review(r, "recommended")),
      ),
    ).toMatchObject({
      state: "not_measured",
      pending: 2,
      eligible: 0,
      excluded: 1,
      items: [{ reason: "inconsistent" }, { reason: "protocol" }, { reason: "inconsistent" }],
    });
  });
  it("requires a bounded explanation, a reviewed outcome, and a passage for eligible reviews", () => {
    const d = {
      outcome: "recommended",
      reason: "Local service and business confirmed",
      passage: null,
    };
    expect(localVisibilityDecisionSchema.safeParse(d).success).toBe(false);
    expect(
      localVisibilityDecisionSchema.safeParse({ ...d, outcome: "wrong_location" }).success,
    ).toBe(true);
    for (const bad of [
      { reason: " " },
      { reason: "x".repeat(501) },
      { passage: "y".repeat(4001) },
      { outcome: "positive" },
      { sentiment: "good" },
    ])
      expect(
        localVisibilityDecisionSchema.safeParse({ ...d, passage: "Try Milo", ...bad }).success,
      ).toBe(false);
    expect(localVisibilityScopeSchema.safeParse({ ...scope, location: " " }).success).toBe(false);
    expect(
      localVisibilityReviewSchema.safeParse({
        ...review(client, "recommended"),
        reviewerId: id(44),
      }).success,
    ).toBe(false);
  });
});

describe("scope, correction and integrity", () => {
  const valid = review(client, "recommended");
  it("does not reuse a review across a different owner, business, locality, service or question", () => {
    const otherScopes: Partial<LocalVisibilityScope>[] = [
      { ownerId: id(77) },
      { projectId: "other" },
      { business: "Other" },
      { market: "Denmark" },
      { language: "Danish" },
      { service: "Restaurant" },
      { location: "Bristol" },
      { aliases: ["Other alias"] },
      { kind: "brand" },
      { promptId: id(66) },
      { promptRevision: 2 },
    ];
    for (const change of otherScopes) {
      const other = { ...scope, ...change };
      const review = { ...valid, scope: other, reviewerId: other.ownerId };
      expect(report([client], [review])).toMatchObject({
        pending: 1,
        eligible: 0,
        items: [{ reason: "unreviewed", review: null }],
      });
    }
  });
  it("only UUID spelling and alias order are normalized for comparison", () => {
    const other = {
      ...scope,
      ownerId: scope.ownerId.toUpperCase(),
      promptId: scope.promptId.toUpperCase(),
      aliases: scope.aliases?.slice().reverse(),
    };
    const same = { ...valid, answerId: client.id.toUpperCase(), scope: other };
    expect(report([client], [same])).toMatchObject({ eligible: 1, recommended: 1 });
    const empty = { ...scope, aliases: [] };
    expect(
      localVisibilityReport({
        scope: { ...scope, aliases: undefined },
        rows: [client],
        reviews: [{ ...valid, scope: empty }],
        start,
        end,
      }),
    ).toMatchObject({ eligible: 1 });
    expect(
      report([client], [{ ...valid, scope: { ...scope, projectId: "GARDEN" } }]),
    ).toMatchObject({ eligible: 0 });
  });
  it("refuses stale, unbound, unauthored or fabricated evidence", () => {
    for (const change of [
      { answerHash: "b".repeat(64) },
      { passage: "unquoted" },
      { reviewerId: id(7) },
      { reviewedAt: "2026-08-10T12:15:00+02:00" },
      { reviewedAt: "invalid" },
      { passage: null },
    ])
      expect(report([client], [{ ...valid, ...change }])).toMatchObject({
        eligible: 0,
        items: [{ reason: "invalid_review", review: null }],
      });
    expect(report([client], [valid, { ...valid, outcome: "wrong_location" }])).toMatchObject({
      eligible: 0,
      items: [{ reason: "conflict", review: null }],
    });
    expect(report([client, { ...client, id: client.id.toUpperCase() }], [valid])).toMatchObject({
      eligible: 0,
      pending: 1,
      items: [{ reason: "inconsistent", review: null }],
    });
  });
  it("retires corrected answers before applying the half-open date window and never transfers reviews", () => {
    const next = row(20, "In Malmö, try another business.", {
      supersedesId: client.id.toUpperCase(),
    });
    expect(report([client, next], [valid])).toMatchObject({
      eligible: 0,
      pending: 1,
      items: [{ answerId: next.id }],
    });
    const later = row(21, "In Malmö, try another business.", {
      supersedesId: next.id,
      capturedAt: "2026-09-01T00:00:00Z",
    });
    expect(report([client, next, later], [valid, review(next, "rival_only")]).items).toEqual([]);
  });
  it("does not pool unrelated prompts, different surfaces or unknown models", () => {
    const other = {
      ...generic,
      prompt: { ...prompt, id: id(50) },
      input: { ...generic.input, promptId: id(50) },
    };
    expect(report([client, other], [valid]).items.map((i) => i.answerId)).toEqual([client.id]);
    const second = row(22, "In Malmö, try a rival.", { surface: "Another surface" });
    const mixed = [client, second];
    expect(report(mixed, [valid])).toMatchObject({ eligible: 0, pending: 2 });
    const cohortKey = evidenceCohorts(mixed, start, end)[0].key;
    expect(
      localVisibilityReport({ scope, rows: mixed, reviews: [valid], start, end, cohortKey }),
    ).toMatchObject({
      eligible: 1,
      recommended: 1,
      pending: 0,
    });
    const unknown = [
      row(23, "Milo", { modelVersion: null }),
      row(24, "Milo", { modelVersion: null }),
    ];
    expect(
      report(
        unknown,
        unknown.map((r) => review(r, "recommended")),
      ),
    ).toMatchObject({ eligible: 0, pending: 2 });
  });
  it("blocks inconsistent immutable question or answer metadata", () => {
    const changed = {
      ...rival,
      prompt: { ...prompt, data: { ...prompt.data, prompt: "Unrelated question?" } },
    };
    for (const rows of [
      [changed, client],
      [client, changed],
    ])
      expect(report(rows, [valid, review(changed, "rival_only")])).toMatchObject({
        eligible: 0,
        pending: 2,
      });
    for (const change of [
      { promptRevision: 2 },
      { promptId: id(42) },
      { failure: "provider failed" },
    ])
      expect(report([{ ...client, input: { ...client.input, ...change } }], [valid])).toMatchObject(
        { eligible: 0 },
      );
  });
});

describe("website attribution in local reviews", () => {
  const directory = "https://directory.example";
  const business = directory + "/garden-one";
  const rivalPage = directory + "/garden-two";
  const nested = "https://shop.directory.example";
  const independent = "https://news.directory.example/article";
  const outside = "https://unrelated.example/directory.example";

  function capture(
    n: number,
    websiteUrl: string,
    competitorUrls: string[],
    citations: string[],
    changes: Partial<EvidenceRow["input"]> = {},
  ): EvidenceRow {
    const answer = row(n, "Try Garden Two for plants in Malmö.", { citations, ...changes });
    const snapshot = { ...prompt, data: { ...prompt.data, websiteUrl, competitorUrls } };
    return { ...answer, prompt: snapshot, analysis: analyzeAnswer(answer.input, snapshot) };
  }

  it.each([
    [business, rivalPage, rivalPage],
    [business, "https://www.directory.example/other", rivalPage],
    [business, nested, nested + "/listing"],
    [nested, business, nested + "/listing"],
    [business, nested, "https://locations.shop.directory.example/11"],
  ])("withholds the shared citation %s, %s, %s while retaining the review", (site, rival, link) => {
    const r = capture(140, site, [rival], [link, link, outside]);
    const original = structuredClone(r);
    expect(sharedCitation(link, r.prompt)).toBe(true);
    expect(citationAttribution(r.input, r.prompt)).toBeNull();
    expect(report([r], [review(r, "rival_only")])).toMatchObject({
      eligible: 1,
      missed: 1,
      mentions: 0,
      recommended: 0,
      citationSamples: 0,
      ambiguousCitations: 1,
      ownCitations: 0,
    });
    const [group] = evidenceCohorts([r], start, end);
    expect(group.domains[0].presentAnswerIds).toEqual([r.id]);
    expect(r).toEqual(original);
  });

  it.each([
    [nested, independent, nested],
    [independent, nested, independent],
    [business, independent, outside],
  ])("accepts an unambiguous owner citation in any position", (...links) => {
    const r = capture(141, business, [nested], links);
    expect(sharedCitation(independent, r.prompt)).toBe(false);
    expect(citationAttribution(r.input, r.prompt)).toBe(true);
    expect(report([r], [review(r, "not_present")])).toMatchObject({
      citationSamples: 1,
      ambiguousCitations: 0,
      ownCitations: 1,
      mentions: 0,
    });
  });

  it.each([
    { links: [] },
    { links: [outside] },
    { links: ["https://notdirectory.example"] },
    { links: ["https://directory.example.another.example"] },
  ])("counts a complete list with no owner domain as a measured zero", ({ links }) => {
    const r = capture(142, business, [rivalPage], links);
    expect(citationAttribution(r.input, r.prompt)).toBe(false);
    expect(report([r], [review(r, "rival_only")])).toMatchObject({
      citationSamples: 1,
      ambiguousCitations: 0,
      ownCitations: 0,
    });
  });

  it.each<Partial<EvidenceRow["input"]>>([
    { citationsComplete: false },
    { status: "failed", failure: "lost" },
    { status: "truncated", failure: "cut short" },
    { failure: "inconsistent" },
    { rawAnswer: "\u200b\u200d" },
    { citations: ["not a URL"] },
  ])("refuses attribution when evidence is incomplete or invalid", (change) => {
    const r = capture(143, business, [nested], [independent]);
    expect(citationAttribution({ ...r.input, ...change }, r.prompt)).toBeNull();
  });

  it("separates shared-only matches from missing, incomplete and excluded reviews", () => {
    const rows = [
      capture(150, business, [nested], [nested]),
      capture(151, business, [nested], [nested], { citationsComplete: false }),
      capture(152, business, [nested], [nested]),
      capture(153, business, [nested], [nested]),
      capture(154, business, [nested], [independent]),
      capture(155, business, [nested], []),
    ];
    const result = report(rows, [
      review(rows[0], "rival_only"),
      review(rows[1], "rival_only"),
      review(rows[2], "wrong_business"),
      review(rows[4], "not_present"),
      review(rows[5], "not_present"),
    ]);
    expect(result).toMatchObject({
      eligible: 4,
      pending: 1,
      excluded: 1,
      missed: 4,
      mentions: 0,
      recommended: 0,
      citationSamples: 2,
      ambiguousCitations: 1,
      ownCitations: 1,
    });
  });

  it("compares distinct normalized competitor hosts regardless of URL spelling or order", () => {
    const a = capture(160, business, [outside, nested], [nested]);
    const b = capture(
      161,
      business,
      [nested + "/plants", nested, "https://www.unrelated.example"],
      [nested],
    );
    expect(competitorHosts(a.prompt)).toEqual(competitorHosts(b.prompt));
    expect(report([a, b], [review(a, "rival_only"), review(b, "rival_only")])).toMatchObject({
      eligible: 2,
      ambiguousCitations: 2,
      citationSamples: 0,
    });
    const c = capture(162, business, [outside], [nested]);
    for (const rows of [
      [a, c],
      [c, a],
    ]) {
      expect(report(rows, [review(a, "rival_only"), review(c, "rival_only")])).toMatchObject({
        eligible: 0,
        pending: 2,
        citationSamples: 0,
        ambiguousCitations: 0,
      });
    }
  });

  it("requires visible text in a local decision and a quoted excerpt", () => {
    const decision = review(client, "recommended");
    for (const field of ["reason", "passage"]) {
      expect(
        localVisibilityReviewSchema.safeParse({ ...decision, [field]: "\u200b\u200d" }).success,
      ).toBe(false);
    }
  });
});
