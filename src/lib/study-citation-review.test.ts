import { describe, expect, it } from "vitest";
import type { z } from "zod";
import type { Finding } from "./citation-finding";
import { lockedPanelDocument } from "./citation-panel-fixture";
import {
  lockedPanelSchema,
  resolveStoredCaptures,
  type ResolvedCapture,
} from "./citation-protocol";
import {
  citationFindingDetailSchema,
  citationFindingSummarySchema,
  type CitationFindingSummary,
  type CitationPanelScope,
} from "./citation-record";
import { reviewedOwnCitation } from "./study-citation-review";

const id = (n: number) => "abcd0000-0000-4000-8000-" + String(n).padStart(12, "0");
const owner = id(1);
const panel = lockedPanelSchema.parse({
  ...lockedPanelDocument({
    userId: owner,
    projectId: "synthetic",
    panelId: id(2),
    version: 2,
    kind: "discovery",
    client: { name: "Synthetic company", market: "SE" },
  }),
  questions: Array.from({ length: 10 }, (_, i) => ({
    id: "XX-D" + String(i + 1).padStart(2, "0"),
    promptId: id(100 + i),
    promptRevision: 1,
    text: "Synthetic question " + (i + 1),
    language: "sv-SE",
  })),
  rounds: 4,
  schedule: {
    timezone: "Europe/Stockholm",
    slots: ["02", "09", "16", "23"].map((day, i) => ({
      round: i + 1,
      intendedAt: "2026-11-" + day + "T08:00:00Z",
    })),
  },
});
const scope: CitationPanelScope = {
  panelId: panel.panelId,
  panelVersion: panel.version,
  client: panel.client,
};
const q = panel.questions[0];
const { extraInstruction, priorMessages, ...session } = panel.session;
const capturedAt = panel.schedule!.slots[0].intendedAt;
const [resolved] = resolveStoredCaptures(
  [
    {
      id: id(3),
      promptId: q.promptId,
      promptRevision: q.promptRevision,
      promptMarket: panel.client.market,
      status: "complete",
      captureContext: {
        panelId: panel.panelId,
        panelVersion: panel.version,
        slot: { questionId: q.id, round: 1 },
        brandRunId: null,
        session: { ...session, temporaryChat: "yes" },
        location: {
          inQuestion: null,
          collectionCountry: null,
          collectionCity: null,
          devicePermission: "unknown",
          vpn: null,
        },
        language: { prompt: q.language, interface: panel.interfaceLanguage, answer: q.language },
        surface: panel.surface,
        time: { intendedSlotAt: capturedAt, capturedAt, delayMinutes: 0 },
        instructions: { questionText: q.text, extraInstruction, priorMessages },
        capture: { screenshotRef: null, missingReason: null },
        deviationNotes: [],
      },
    },
  ],
  [panel],
  [],
);
type Capture = ResolvedCapture & { citationListComplete?: boolean };
const capture: Capture = { ...resolved, citationListComplete: true };
const answer = { kind: "answer" as const, id: capture.answerId };
const instant = "2026-11-02T10:00:00Z";
type Detail = z.infer<typeof citationFindingDetailSchema>;
type Row = { summary: CitationFindingSummary; detail: Detail };

function row(
  n: number,
  patch: Partial<CitationFindingSummary> = {},
  record: Partial<Finding> = {},
): Row {
  const summary = citationFindingSummarySchema.parse({
    ...scope,
    id: id(10 + n),
    findingId: id(20 + n),
    version: 1,
    family: "citation_source",
    decision: "accepted",
    actorId: owner,
    reviewerId: owner,
    supersedesId: null,
    predecessorDeleted: false,
    createdAt: instant,
    sourceAvailable: true,
    accuracyStatus: "none",
    reviewStatus: "owner_only",
    scopeEnforcedAt: instant,
    ...patch,
  });
  const detail = citationFindingDetailSchema.parse({
    ...summary,
    accuracy: [],
    evidenceErased: false,
    recordValid: true,
    record: {
      findingId: summary.findingId,
      family: summary.family,
      decision: summary.decision,
      evidence: [answer],
      entityMatch: "confirmed",
      capture: { answerComplete: true, citationsComplete: true },
      observation: "Synthetic inspection of the saved answer.",
      hypothesis: null,
      competitorCited: null,
      ownCited: true,
      recommendation: null,
      support: [],
      accuracy: [],
      priority: { harm: "low", relevance: "low", fixability: "low" },
      review: { reviewer: owner, reviewedAt: instant },
      secondReview: null,
      linkedTaskId: null,
      ...record,
    },
  });
  return { summary, detail };
}
const index = (rows: Row[]) => new Map(rows.map(({ summary, detail }) => [summary.id, detail]));
const review = (rows: Row[], source = capture) =>
  reviewedOwnCitation(
    source,
    scope,
    rows.map((r) => r.summary),
    index(rows),
  );
const first = row(1);
const positive = { state: "reviewed", ownCitation: true };
const negative = { state: "reviewed", ownCitation: false };

describe("human review of a discovery answer", () => {
  it("uses an explicit decision, including absence, and compares UUIDs by value", () => {
    expect(capture.outcome).toBe("complete");
    expect(review([first])).toStrictEqual(positive);
    const mixed = row(
      2,
      {
        panelId: scope.panelId.toUpperCase(),
        reviewerId: owner.toUpperCase(),
        reviewStatus: "independent_reviewed",
      },
      {
        findingId: id(22).toUpperCase(),
        evidence: [{ ...answer, id: answer.id.toUpperCase() }],
        ownCited: false,
      },
    );
    expect(review([mixed])).toStrictEqual(negative);
  });

  it("keeps an unreviewed capture unknown even when a literal classifier or copied text suggests presence", () => {
    const literal = { ...capture, analysis: { ownCitation: true } };
    expect(review([], literal)).toStrictEqual({ state: "missing" });
    const unknown = row(1, {}, { ownCited: null, observation: "The business was cited." });
    expect(review([unknown])).not.toHaveProperty("ownCitation");
    expect(review([row(1, {}, { ownCited: false })], literal)).toStrictEqual(negative);
  });

  it("accepts independent agreement but reports a conflict in either order", () => {
    expect(review([first, row(2)])).toStrictEqual(positive);
    const opposite = row(2, {}, { ownCited: false });
    for (const rows of [
      [first, opposite],
      [opposite, first],
    ])
      expect(review(rows)).toStrictEqual({ state: "conflict" });
  });

  it("requires a complete source list and complete reviewed answer and citation flags", () => {
    for (const source of [resolved, { ...capture, citationListComplete: false }])
      expect(review([first], source)).not.toHaveProperty("ownCitation");
    for (const flags of [
      { answerComplete: false, citationsComplete: true },
      { answerComplete: true, citationsComplete: false },
    ])
      expect(review([row(1, {}, { capture: flags })])).not.toHaveProperty("ownCitation");
  });

  it("does not promote a different study, historical scope, missing source or disputed decision", () => {
    const patches: Partial<CitationFindingSummary>[] = [
      { panelId: id(99) },
      { panelVersion: 1 },
      { client: { ...scope.client, name: scope.client.name.toLowerCase() } },
      { client: { ...scope.client, market: "se" } },
      { scopeEnforcedAt: null },
      { sourceAvailable: false },
      { reviewStatus: "independent_dissent" },
      { reviewStatus: "independent_opinion" },
      { reviewStatus: "second_review_pending" },
      { accuracyStatus: "unresolved" },
      { decision: "dismissed" },
      { decision: "needs_second_review" },
      { actorId: id(99) },
      { reviewerId: id(99) },
    ];
    for (const patch of patches)
      expect(review([row(1, patch)]), JSON.stringify(patch)).not.toHaveProperty("ownCitation");
    const ambiguous = row(1, { decision: "needs_second_review" }, { entityMatch: "ambiguous" });
    const wrongReviewer = row(1, {}, { review: { reviewer: id(99), reviewedAt: instant } });
    expect(review([ambiguous])).not.toHaveProperty("ownCitation");
    expect(review([wrongReviewer])).not.toHaveProperty("ownCitation");
  });

  it("retires an old review before filtering on decision or study", () => {
    const next = {
      findingId: first.summary.findingId.toUpperCase(),
      version: 2,
      supersedesId: first.summary.id,
    };
    for (const head of [
      row(2, { ...next, decision: "dismissed" }),
      row(2, { ...next, panelVersion: 3 }),
    ])
      expect(review([first, head])).not.toHaveProperty("ownCitation");
    const corrected = row(2, next, { ownCited: false });
    expect(review([corrected, first])).toStrictEqual(negative);
  });

  it("does not restore an older finding when its revision predates the observation", () => {
    const revision = (reviewedAt: string) =>
      row(
        2,
        { findingId: first.summary.findingId, version: 2, supersedesId: first.summary.id },
        { ownCited: false, review: { reviewer: owner, reviewedAt } },
      );
    // The observation was at 08:00 UTC. The review uses Stockholm's local offset.
    expect(review([first, revision("2026-11-02T08:59:59.999999+01:00")])).toStrictEqual({
      state: "missing",
    });
    expect(review([first, revision("2026-11-02T09:00:00+01:00")])).toStrictEqual(negative);
    expect(review([first, revision("2026-11-02T09:00:00.000001+01:00")])).toStrictEqual(negative);
  });

  it("rejects ambiguous row and version UUIDs but accepts a differently cased detail key", () => {
    const key = first.summary.id.toUpperCase();
    const details = new Map([[key, first.detail]]);
    expect(reviewedOwnCitation(capture, scope, [first.summary], details)).toStrictEqual(positive);
    details.set(first.summary.id, first.detail);
    expect(reviewedOwnCitation(capture, scope, [first.summary], details)).toStrictEqual({
      state: "unavailable",
    });
    for (const duplicate of [
      row(2, { id: key }),
      row(2, { findingId: first.summary.findingId.toUpperCase() }),
    ])
      expect(review([first, duplicate])).toStrictEqual({ state: "unavailable" });
  });

  it("does not distribute a finding across answers, other evidence or a stale answer ID", () => {
    const stale = { ...answer, id: id(44) };
    for (const evidence of [
      [stale],
      [answer, stale],
      [answer, answer],
      [answer, { kind: "source" as const, id: id(45) }],
      [{ kind: "native" as const, id: answer.id }],
      [{ kind: "source" as const, id: answer.id }],
    ])
      expect(review([row(1, {}, { evidence })])).not.toHaveProperty("ownCitation");
  });

  it("withholds a positive when an eligible detail is missing or keyed by logical ID", () => {
    const second = row(2);
    const summaries = [first.summary, second.summary];
    const onlyOne = index([first]);
    expect(reviewedOwnCitation(capture, scope, summaries, onlyOne)).toStrictEqual({
      state: "unavailable",
    });
    onlyOne.set(second.summary.findingId, second.detail);
    expect(reviewedOwnCitation(capture, scope, summaries, onlyOne)).toStrictEqual({
      state: "unavailable",
    });
  });

  it("fails closed if a detail no longer matches the eligible row or its live review", () => {
    for (const patch of [
      { id: id(77) },
      { findingId: id(78) },
      { version: 2 },
      { panelId: id(80) },
      { panelVersion: 3 },
      { client: { ...scope.client, market: "NO" } },
      { sourceAvailable: false },
      { reviewStatus: "independent_dissent" },
      { scopeEnforcedAt: null },
      { reviewerId: id(99) },
      { actorId: id(99) },
    ]) {
      const detail = citationFindingDetailSchema.parse({ ...first.detail, ...patch });
      expect(review([{ ...first, detail }]), JSON.stringify(patch)).toStrictEqual({
        state: "unavailable",
      });
    }
  });

  it("never uses erased passages, invalid historical records or another logical finding's nested record", () => {
    for (const patch of [
      { evidenceErased: true },
      { recordValid: false, record: { unreadable: true } },
    ]) {
      const detail = citationFindingDetailSchema.parse({ ...first.detail, ...patch });
      expect(review([{ ...first, detail }])).not.toHaveProperty("ownCitation");
    }
    expect(review([row(1, {}, { findingId: id(98) })])).not.toHaveProperty("ownCitation");
  });
});
