import { describe, expect, it } from "vitest";
import {
  authoringIdentity,
  authoringReducer,
  authoringErrorKey,
  canContinueOnHead,
  draftFromRecord,
  draftToFinding,
  emptyAccuracy,
  emptySupport,
  headRows,
  headVersionOf,
  initialAuthoringState,
  instantDisplayDiffers,
  instantFromUtcInput,
  instantToUtcInput,
  newFindingDraft,
  retargetSource,
  reviewedBindingCurrent,
  staleSelections,
  type AuthoringState,
} from "./citation-authoring";
import { findingSchema, isCompetitorOnlyCitationGap } from "./citation-finding";

const owner = "00000000-0000-4000-8000-000000000001";
const ANSWER = "10000000-0000-4000-8000-000000000001";
const SOURCE = "80000000-0000-4000-8000-000000000001";
const RECORD = "b1000000-0000-4000-8000-000000000001";
const FACT_ROW = "a1000000-0000-4000-8000-000000000001";
const FACT = "a2000000-0000-4000-8000-000000000001";
const scope = {
  panelId: "40000000-0000-4000-8000-000000000001",
  panelVersion: 2,
  client: { name: "Acme", market: "SE" },
};
const now = "2026-09-26T10:00:00Z";
const capturedAt = "2026-09-10T09:00:00Z";

describe("draftToFinding — exact findingSchema records for both families", () => {
  it("family A: observation + support claim with an exact selected-record pin, no default approval", () => {
    const d = newFindingDraft("60000000-0000-4000-8000-000000000001", "citation_source");
    d.scope = scope;
    d.answerId = ANSWER;
    d.sourceId = SOURCE;
    d.observation = "The answer cites a competitor for opening hours.";
    d.competitorCited = "yes";
    d.ownCited = "no";
    d.support = [
      {
        ...emptySupport(),
        claimSpan: "open every Saturday until 18:00",
        citedUrl: "https://competitor.example/hours",
        status: "partly_supports",
        sourcePassage: "Saturday 10–18",
        sourceCapturedAt: "2026-09-10T09:30",
        selectedRecord: {
          sourceId: SOURCE,
          recordId: RECORD,
          sourceRevision: 3,
          recordRevision: 1,
        },
      },
    ];
    const out = draftToFinding(d, owner, now, capturedAt);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(findingSchema.safeParse(out.finding).success).toBe(true);
    expect(out.finding.evidence).toEqual([
      { kind: "answer", id: ANSWER },
      { kind: "source", id: SOURCE },
    ]);
    expect(out.finding.review).toEqual({ reviewer: owner, reviewedAt: now });
    expect(out.finding.decision).toBe("needs_second_review");
    expect(out.finding.entityMatch).toBe("ambiguous");
    expect(isCompetitorOnlyCitationGap(out.finding)).toBe(false);
    expect(out.finding.support[0]).toMatchObject({
      answerCapturedAt: capturedAt,
      sourceCapturedAt: "2026-09-10T09:30:00Z",
      selectedRecord: { sourceId: SOURCE, recordId: RECORD, sourceRevision: 3, recordRevision: 1 },
      review: { reviewer: owner },
    });
    expect(out.finding.recommendation).toBeNull();
    expect(out.scope).toBe(scope);
  });
  it("family B: recommendation + accuracy claim pinned to the exact fact row, anchored to the answer", () => {
    const d = newFindingDraft("60000000-0000-4000-8000-000000000002", "recommendation_accuracy");
    d.scope = scope;
    d.answerId = ANSWER;
    d.observation = "The answer recommends us with an outdated price.";
    d.recommendation = {
      enabled: true,
      status: "recommended",
      passage: "Acme is a good option.",
      target: "Acme",
      suitability: "fits",
    };
    d.accuracy = [
      {
        ...emptyAccuracy(),
        claimSpan: "60 minutes costs 500 SEK",
        status: "outdated_now",
        fact: { factRowId: FACT_ROW, factId: FACT, factVersion: 2, factKind: "price" },
      },
    ];
    const out = draftToFinding(d, owner, now, capturedAt);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.finding.entityMatch).toBe("ambiguous");
    expect(out.finding.accuracy[0]).toMatchObject({
      factKind: "price",
      status: "outdated_now",
      factId: FACT,
      factRowId: FACT_ROW,
      factVersion: 2,
      captureEvidenceId: ANSWER,
      review: { reviewer: owner },
    });
    expect(out.finding.recommendation).toMatchObject({
      status: "recommended",
      suitability: "fits",
    });
  });
  it("reports issues by path instead of inventing values (missing scope/answer, assessed support without passage, B without content)", () => {
    const d = newFindingDraft("60000000-0000-4000-8000-000000000003", "recommendation_accuracy");
    d.observation = "x";
    const out = draftToFinding(d, owner, now, null);
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.issues.some((i) => i.startsWith("scope"))).toBe(true);
    expect(out.issues.some((i) => i.startsWith("evidence"))).toBe(true);
    d.scope = scope;
    d.answerId = ANSWER;
    d.support = [
      { ...emptySupport(), claimSpan: "c", citedUrl: "https://x.example", status: "supports" },
    ];
    const out2 = draftToFinding(d, owner, now, capturedAt);
    expect(out2.ok).toBe(false);
    if (out2.ok) return;
    expect(out2.issues.some((i) => i.includes("support.0"))).toBe(true);
    expect(
      out2.issues.some(
        (i) => i.toLowerCase().includes("recommendation") || i.toLowerCase().includes("accuracy"),
      ),
    ).toBe(true);
  });
  it("stored source instants round-trip the UTC control: exact string kept unless edited (Codex B1)", () => {
    // A Z instant shows as UTC wall-clock; the same wall-clock back means "unchanged" → exact original.
    expect(instantToUtcInput("2026-09-10T09:30:00Z")).toBe("2026-09-10T09:30:00");
    expect(instantFromUtcInput("2026-09-10T09:30:00", "2026-09-10T09:30:00Z")).toBe(
      "2026-09-10T09:30:00Z",
    );
    expect(instantDisplayDiffers("2026-09-10T09:30:00Z")).toBe(false);
    // A nonzero offset with microseconds: displayed as its UTC instant, the stored form flagged, and kept verbatim
    // when the owner does not edit — the instant is never reinterpreted or truncated.
    const offset = "2026-09-10T11:30:00.123456+02:00";
    expect(instantToUtcInput(offset)).toBe("2026-09-10T09:30:00");
    expect(instantDisplayDiffers(offset)).toBe(true);
    expect(instantFromUtcInput("2026-09-10T09:30:00", offset)).toBe(offset);
    // An explicit edit produces a Z instant (seconds optional in the control).
    expect(instantFromUtcInput("2026-09-11T08:00", offset)).toBe("2026-09-11T08:00:00Z");
    expect(instantFromUtcInput("2026-09-11T08:00:05", offset)).toBe("2026-09-11T08:00:05Z");
    // Empty / unparsable stays honest (empty control, value passed through for validation).
    expect(instantToUtcInput("")).toBe("");
    expect(instantToUtcInput("not a date")).toBe("");
    expect(instantFromUtcInput("", "")).toBe("");
    // Through the reducer: reopen, review WITHOUT editing, resave → the record carries the exact stored string.
    const d = newFindingDraft("60000000-0000-4000-8000-000000000011", "citation_source");
    d.scope = scope;
    d.answerId = ANSWER;
    d.observation = "obs";
    d.support = [
      {
        ...emptySupport(),
        claimSpan: "c",
        citedUrl: "https://x.example",
        status: "supports",
        sourcePassage: "p",
        sourceCapturedAt: offset,
      },
    ];
    const built = draftToFinding(d, owner, now, capturedAt);
    if (!built.ok) throw new Error(built.issues.join());
    expect(built.finding.support[0].sourceCapturedAt).toBe(offset);
    const reopened = draftFromRecord(built.finding, scope, {
      id: "60000000-0000-4000-8000-0000000000e1",
      version: 1,
    });
    expect(reopened.support[0].sourceCapturedAt).toBe(offset);
    // The control's change handler with the unchanged wall-clock keeps the exact string...
    reopened.support[0].sourceCapturedAt = instantFromUtcInput(
      instantToUtcInput(reopened.support[0].sourceCapturedAt),
      reopened.support[0].sourceCapturedAt,
    );
    const resaved = draftToFinding(reopened, owner, now, capturedAt);
    expect(resaved.ok && resaved.finding.support[0].sourceCapturedAt).toBe(offset);
    // ...and an explicit edit changes it to the edited Z instant.
    reopened.support[0].sourceCapturedAt = instantFromUtcInput(
      "2026-09-12T07:15",
      reopened.support[0].sourceCapturedAt,
    );
    const edited = draftToFinding(reopened, owner, now, capturedAt);
    expect(edited.ok && edited.finding.support[0].sourceCapturedAt).toBe("2026-09-12T07:15:00Z");
  });
  it("an accepted decision needs a confirmed entity (schema rule surfaced, not bypassed)", () => {
    const d = newFindingDraft("60000000-0000-4000-8000-000000000004", "citation_source");
    d.scope = scope;
    d.answerId = ANSWER;
    d.observation = "A namesake appears in a different city.";
    d.decision = "accepted";
    const out = draftToFinding(d, owner, now, capturedAt);
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.issues.some((i) => i.startsWith("entityMatch"))).toBe(true);
  });
});

describe("reopen / edit / stale references", () => {
  it("draftFromRecord round-trips a stored record and pins the inspected version for the next save", () => {
    const d = newFindingDraft("60000000-0000-4000-8000-000000000005", "citation_source");
    d.scope = scope;
    d.answerId = ANSWER;
    d.observation = "obs";
    d.hypothesis = "hyp";
    d.support = [
      { ...emptySupport(), claimSpan: "c", citedUrl: "https://x.example", status: "not_checked" },
    ];
    const built = draftToFinding(d, owner, now, capturedAt);
    if (!built.ok) throw new Error(built.issues.join());
    const again = draftFromRecord(built.finding, scope, {
      id: "60000000-0000-4000-8000-0000000000e3",
      version: 3,
    });
    expect(again.expectedVersion).toBe(3);
    expect(again.expectedHeadId).toBe("60000000-0000-4000-8000-0000000000e3");
    expect(again.observation).toBe("obs");
    expect(again.hypothesis).toBe("hyp");
    expect(again.answerId).toBe(ANSWER);
    expect(again.support[0].status).toBe("not_checked");
    const rebuilt = draftToFinding(again, owner, now, capturedAt);
    expect(rebuilt.ok && rebuilt.finding.observation).toBe("obs");
  });
  it("flags answer/source/record/fact/scope references that no longer resolve in fresh reads", () => {
    const d = newFindingDraft("60000000-0000-4000-8000-000000000006", "citation_source");
    d.scope = scope;
    d.answerId = ANSWER;
    d.sourceId = SOURCE;
    d.support = [
      {
        ...emptySupport(),
        selectedRecord: {
          sourceId: SOURCE,
          recordId: RECORD,
          sourceRevision: 3,
          recordRevision: 1,
        },
      },
    ];
    d.accuracy = [
      {
        ...emptyAccuracy(),
        fact: { factRowId: FACT_ROW, factId: FACT, factVersion: 2, factKind: "price" },
      },
    ];
    const fresh = {
      answers: [{ id: ANSWER }],
      sources: [{ id: SOURCE, revision: 3, status: "active" }],
      records: [{ id: RECORD, revision: 1, sourceId: SOURCE, sourceRevision: 3 }],
      facts: [{ id: FACT_ROW, version: 2 } as never],
      lockedScopes: [{ panelId: scope.panelId, panelVersion: 2 }],
    };
    expect(staleSelections(d, fresh)).toEqual([]);
    expect(staleSelections(d, { ...fresh, answers: [] })).toEqual(["answer"]);
    expect(
      staleSelections(d, { ...fresh, sources: [{ id: SOURCE, revision: 3, status: "revoked" }] }),
    ).toEqual(["source"]);
    expect(
      staleSelections(d, { ...fresh, records: [{ ...fresh.records[0], revision: 2 }] }),
    ).toEqual(["support.0"]);
    expect(
      staleSelections(d, { ...fresh, facts: [{ id: FACT_ROW, version: 3 } as never] }),
    ).toEqual(["accuracy.0"]);
    expect(
      staleSelections(d, { ...fresh, lockedScopes: [{ panelId: scope.panelId, panelVersion: 1 }] }),
    ).toEqual(["scope"]);
  });
  it("native-only: citation_source finding with the bound native and NO invented answer facts", () => {
    const NATIVE = "c0000000-0000-4000-8000-000000000001";
    const binding = {
      rawSha256: "a".repeat(64),
      source: "bing_ai_performance" as const,
      parserVersion: "native-bing-ai-csv-v1" as const,
      parsedSha256: "b".repeat(64),
    };
    const d = newFindingDraft("60000000-0000-4000-8000-00000000000a", "citation_source");
    d.scope = scope;
    d.natives = [{ id: NATIVE, binding }];
    d.observation = "Our page appears in the Bing AI citations export.";
    // The owner cannot smuggle answer-at-capture facts — all FORCED off for a native-only finding.
    d.answerComplete = true;
    d.citationsComplete = true;
    d.competitorCited = "yes";
    d.ownCited = "no";
    d.recommendation = {
      enabled: true,
      status: "recommended",
      passage: "x",
      target: "y",
      suitability: "fits",
    };
    const out = draftToFinding(d, owner, now, null);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(findingSchema.safeParse(out.finding).success).toBe(true);
    expect(out.finding.evidence).toEqual([{ kind: "native", id: NATIVE, nativeBinding: binding }]);
    expect(out.finding.capture).toEqual({ answerComplete: false, citationsComplete: false });
    expect(out.finding.competitorCited).toBeNull();
    expect(out.finding.ownCited).toBeNull();
    expect(out.finding.recommendation).toBeNull();
    expect(out.finding.support).toEqual([]);
    expect(out.finding.accuracy).toEqual([]);
  });
  it("refuses a draft with neither an answer nor a native report", () => {
    const d = newFindingDraft("60000000-0000-4000-8000-00000000000b", "citation_source");
    d.scope = scope;
    expect(draftToFinding(d, owner, now, null).ok).toBe(false);
  });
  it("mixed answer+native keeps answer semantics and preserves the native binding", () => {
    const NATIVE = "c0000000-0000-4000-8000-000000000002";
    const binding = {
      rawSha256: "a".repeat(64),
      source: "gsc_generative_ai_search" as const,
      parserVersion: "native-google-ai-csv-v1" as const,
      parsedSha256: "b".repeat(64),
    };
    const d = newFindingDraft("60000000-0000-4000-8000-00000000000c", "citation_source");
    d.scope = scope;
    d.answerId = ANSWER;
    d.natives = [{ id: NATIVE, binding }];
    d.observation = "Answer omits us; the native export shows low citations.";
    d.competitorCited = "yes";
    d.ownCited = "no";
    const out = draftToFinding(d, owner, now, capturedAt);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.finding.evidence).toEqual([
      { kind: "answer", id: ANSWER },
      { kind: "native", id: NATIVE, nativeBinding: binding },
    ]);
    expect(out.finding.capture.answerComplete).toBe(true);
  });
  it("draftFromRecord preserves every native reference (bound AND bare) on edit", () => {
    const BOUND = "c0000000-0000-4000-8000-000000000003";
    const BARE = "c0000000-0000-4000-8000-000000000004";
    const binding = {
      rawSha256: "a".repeat(64),
      source: "bing_ai_performance" as const,
      parserVersion: "native-bing-ai-csv-v1" as const,
      parsedSha256: "b".repeat(64),
    };
    const d = newFindingDraft("60000000-0000-4000-8000-00000000000d", "citation_source");
    d.scope = scope;
    d.answerId = ANSWER;
    d.natives = [
      { id: BOUND, binding },
      { id: BARE, binding: null },
    ];
    d.observation = "mixed with a bound and a bare native reference";
    d.competitorCited = "yes";
    d.ownCited = "no";
    const out = draftToFinding(d, owner, now, capturedAt);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    const back = draftFromRecord(out.finding, scope, { id: "r", version: 1 });
    expect(back.natives).toEqual([
      { id: BOUND, binding },
      { id: BARE, binding: null },
    ]);
  });
  it("flags a cited native whose artifact has vanished (presence only)", () => {
    const NATIVE = "c0000000-0000-4000-8000-000000000005";
    const d = newFindingDraft("60000000-0000-4000-8000-00000000000e", "citation_source");
    d.scope = scope;
    d.natives = [{ id: NATIVE, binding: null }];
    const base = {
      answers: [],
      sources: [],
      records: [],
      facts: [],
      lockedScopes: [{ panelId: scope.panelId, panelVersion: 2 }],
    };
    expect(staleSelections(d, { ...base, natives: [{ id: NATIVE }] })).toEqual([]);
    expect(staleSelections(d, { ...base, natives: [] })).toEqual(["native.0"]);
  });
  it("maps server outcomes to meaningful copy keys and reads the head version from the list", () => {
    expect(authoringErrorKey("citation_finding_version_conflict")).toBe("versionConflict");
    expect(authoringErrorKey("citation_panel_scope_unauthenticated")).toBe("scopeUnauthenticated");
    expect(authoringErrorKey("citation_finding_scope_drift")).toBe("scopeDrift");
    expect(authoringErrorKey("citation_finding_capacity")).toBe("capacity");
    expect(authoringErrorKey("anything_else")).toBe("unavailable");
    const list = [
      { findingId: "60000000-0000-4000-8000-000000000007", version: 1 },
      { findingId: "60000000-0000-4000-8000-000000000007", version: 2 },
    ];
    expect(headVersionOf(list, "60000000-0000-4000-8000-000000000007".toUpperCase())).toBe(2);
    expect(headVersionOf(list, "60000000-0000-4000-8000-000000000008")).toBe(0);
  });
  it("the edit picker offers ONE row per logical finding — its head — never a historical version", () => {
    const f = "60000000-0000-4000-8000-000000000009";
    const rows = [
      { id: "r1", findingId: f, version: 1 },
      { id: "r2", findingId: f.toUpperCase(), version: 2 },
      { id: "r3", findingId: "60000000-0000-4000-8000-00000000000a", version: 1 },
    ];
    expect(
      headRows(rows)
        .map((r) => r.id)
        .sort(),
    ).toEqual(["r2", "r3"]);
  });
});

describe("authoring state machine (component interaction contract, no DOM)", () => {
  const identity = authoringIdentity(owner, "p");
  const HEAD_V1 = "60000000-0000-4000-8000-0000000000b1";
  const HEAD_V2 = "60000000-0000-4000-8000-0000000000b2";
  const ready = () => {
    const d = newFindingDraft("60000000-0000-4000-8000-000000000010", "citation_source");
    d.scope = scope;
    d.answerId = ANSWER;
    d.observation = "Observed once.";
    return d;
  };
  const answer = { capturedAt, status: "complete", citationsComplete: true } as const;
  const reviewAt = (s: AuthoringState, nowIso: string) =>
    authoringReducer(s, { type: "review", ownerId: owner, nowIso, answer });
  const start = (draft = ready()) =>
    authoringReducer(initialAuthoringState(identity), { type: "startNew", draft });

  it.each([
    ["failed", true, false],
    ["truncated", true, false],
    ["complete", false, true],
  ] as const)(
    "limits a %s capture without changing the prior record",
    (status, citationsComplete, complete) => {
      const draft = ready();
      draft.entityMatch = "confirmed";
      draft.ownCited = "yes";
      const original = reviewAt(start(draft), now);
      const partial = { capturedAt, status, citationsComplete };
      expect(reviewedBindingCurrent(original, partial)).toBe(false);
      const review = { type: "review", ownerId: owner, nowIso: now, answer: partial } as const;
      const updated = authoringReducer(authoringReducer(original, { type: "back" }), review);
      expect(updated.reviewed?.finding.capture).toEqual({
        answerComplete: complete,
        citationsComplete: false,
      });
      expect(updated.reviewed?.finding.ownCited).toBe(true);
      expect(original.reviewed?.finding.capture).toEqual({
        answerComplete: true,
        citationsComplete: true,
      });
      expect(reviewedBindingCurrent(updated, partial)).toBe(true);
      const gap = authoringReducer(
        start({ ...draft, competitorCited: "yes", ownCited: "no" }),
        review,
      );
      expect(gap.stage).toBe("edit");
      expect(gap.issues.some((issue) => issue.startsWith("ownCited:"))).toBe(true);
      const absence = authoringReducer(
        start({ ...draft, competitorCited: "no", ownCited: "unknown", decision: "accepted" }),
        review,
      );
      expect(absence.stage).toBe("edit");
      expect(absence.issues.some((issue) => issue.startsWith("competitorCited:"))).toBe(true);
    },
  );
  it("keeps a reviewer's conservative settings on complete evidence", () => {
    const draft = { ...ready(), answerComplete: false, citationsComplete: false };
    expect(reviewAt(start(draft), now).reviewed?.finding.capture).toEqual({
      answerComplete: false,
      citationsComplete: false,
    });
  });
  it("keeps a saved confirmation and dated fact on edits, but requires fresh confirmation for new evidence", () => {
    const d = ready();
    d.entityMatch = "confirmed";
    d.decision = "accepted";
    d.accuracy = [
      {
        ...emptyAccuracy(),
        claimSpan: "price",
        fact: { factRowId: FACT_ROW, factId: FACT, factVersion: 2, factKind: "price" },
      },
    ];
    const built = draftToFinding(d, owner, now, capturedAt);
    if (!built.ok) throw new Error(built.issues.join());
    const draft = draftFromRecord(built.finding, scope, { id: HEAD_V1, version: 1 });
    const state = authoringReducer(initialAuthoringState(identity), { type: "startEdit", draft });
    const edited = authoringReducer(state, { type: "edit", patch: { observation: "Updated." } });
    expect(edited.draft).toMatchObject({
      entityMatch: "confirmed",
      decision: "accepted",
      accuracy: d.accuracy,
    });
    for (const patch of [
      { answerId: null },
      { sourceId: SOURCE },
      { scope: { ...scope, panelVersion: 3 } },
      { natives: [{ id: RECORD, binding: null }] },
    ]) {
      const changed = authoringReducer(edited, { type: "edit", patch });
      expect(changed.draft).toMatchObject({
        entityMatch: "ambiguous",
        decision: "needs_second_review",
        accuracy: d.accuracy,
        expectedHeadId: HEAD_V1,
      });
    }
    const mismatch = authoringReducer(edited, {
      type: "edit",
      patch: { entityMatch: "not_this_business" },
    });
    expect(mismatch.draft).toMatchObject({
      entityMatch: "not_this_business",
      decision: "needs_second_review",
    });
    expect(built.finding.entityMatch).toBe("confirmed");
  });
  it("freezes the reviewed payload: lost response + retry, busy/error re-renders and back/review resend the byte-identical record", () => {
    let s = reviewAt(start(), "2026-09-26T10:00:00.000Z");
    expect(s.stage).toBe("review");
    const first = JSON.stringify(s.reviewed!.finding);
    expect(s.reviewed!.finding.review.reviewedAt).toBe("2026-09-26T10:00:00.000Z");
    // The save's response is lost (transport): the component reports a generic failure and keeps the draft.
    s = authoringReducer(s, { type: "saveStarted" });
    s = authoringReducer(s, { type: "saveFailed", code: "citation_record_unavailable" });
    expect(s.errorKey).toBe("unavailable");
    expect(s.draft).not.toBeNull();
    // Re-rendering later (a later "now") must NOT rebuild the record: same bytes on retry → server idempotency.
    s = reviewAt(s, "2026-09-26T10:05:00.000Z");
    expect(JSON.stringify(s.reviewed!.finding)).toBe(first);
    // Back to editing without touching a field, then review again: still the same instant and bytes.
    s = authoringReducer(s, { type: "back" });
    expect(s.stage).toBe("edit");
    s = reviewAt(s, "2026-09-26T10:06:00.000Z");
    expect(JSON.stringify(s.reviewed!.finding)).toBe(first);
    // A genuine field edit invalidates the frozen payload; the next review mints a new instant.
    s = authoringReducer(s, { type: "edit", patch: { observation: "Observed twice." } });
    expect(s.reviewed).toBeNull();
    s = reviewAt(s, "2026-09-26T10:07:00.000Z");
    expect(s.reviewed!.finding.observation).toBe("Observed twice.");
    expect(s.reviewed!.finding.review.reviewedAt).toBe("2026-09-26T10:07:00.000Z");
    expect(JSON.stringify(s.reviewed!.finding)).not.toBe(first);
  });
  it("anchors an edit to the INSPECTED row and never adopts an unseen head token from the list", () => {
    const d = ready();
    const built = draftToFinding(d, owner, now, capturedAt);
    if (!built.ok) throw new Error(built.issues.join());
    // The owner opened row v1 while the list (possibly refetched in the background) already knows v2.
    const edit = draftFromRecord(built.finding, scope, { id: HEAD_V1, version: 1 });
    let s = authoringReducer(initialAuthoringState(identity), { type: "startEdit", draft: edit });
    expect(s.draft).toMatchObject({ expectedVersion: 1, expectedHeadId: HEAD_V1 });
    s = authoringReducer(s, { type: "edit", patch: { observation: "changed from v1" } });
    s = reviewAt(s, now);
    // Nothing in the state machine reads the list: the token still names the inspected row (the server will
    // conflict against the real head v2 instead of silently minting v3 on top of an unseen version).
    expect(s.draft).toMatchObject({ expectedVersion: 1, expectedHeadId: HEAD_V1 });
  });
  it("conflict continuation needs a shown, valid current head; an invalid head keeps the draft and explains", () => {
    let s = reviewAt(start(), now);
    const payload = JSON.stringify(s.reviewed!.finding);
    s = authoringReducer(s, { type: "saveStarted" });
    s = authoringReducer(s, { type: "saveFailed", code: "citation_finding_version_conflict" });
    expect(s.errorKey).toBe("versionConflict");
    // The current head's record could not be validated (recordValid=false → record null).
    s = authoringReducer(s, {
      type: "conflictLoaded",
      head: { id: HEAD_V2, version: 2, record: null },
    });
    expect(canContinueOnHead(s)).toBe(false);
    const before = s;
    s = authoringReducer(s, { type: "continueOnHead" });
    expect(s).toBe(before); // no-op: the owner cannot acknowledge what could not be shown
    expect(s.draft).toMatchObject({ expectedVersion: 0, expectedHeadId: null });
    expect(s.reviewed && JSON.stringify(s.reviewed.finding)).toBe(payload);
    // A valid head: continuation moves ONLY the token; the reviewed payload stays byte-identical for the retry.
    const d = ready();
    const built = draftToFinding(d, owner, now, capturedAt);
    if (!built.ok) throw new Error(built.issues.join());
    s = authoringReducer(s, {
      type: "conflictLoaded",
      head: { id: HEAD_V2, version: 2, record: built.finding },
    });
    expect(canContinueOnHead(s)).toBe(true);
    s = authoringReducer(s, { type: "continueOnHead" });
    expect(s.conflict).toBeNull();
    expect(s.errorKey).toBeNull();
    expect(s.draft).toMatchObject({ expectedVersion: 2, expectedHeadId: HEAD_V2 });
    expect(JSON.stringify(s.reviewed!.finding)).toBe(payload);
    // A conflict detail arriving when there is no conflict error (e.g. stale async result) is ignored.
    const settled = authoringReducer(initialAuthoringState(identity), {
      type: "conflictLoaded",
      head: { id: HEAD_V2, version: 2, record: built.finding },
    });
    expect(settled.conflict).toBeNull();
  });
  it("never invents the answer capture time: pending/failed evidence refuses review; the exact instant is frozen once it arrives (Codex C1)", () => {
    // The evidence read is still pending (null) when the owner reviews: refused with an evidence issue, no payload.
    let s = start();
    s = authoringReducer(s, {
      type: "review",
      ownerId: owner,
      nowIso: now,
      answer: null,
    });
    expect(s.stage).toBe("edit");
    expect(s.reviewed).toBeNull();
    expect(s.issues.some((i) => i.startsWith("evidence:") && i.includes("capture time"))).toBe(
      true,
    );
    // A failed read (still null) later: still refused; a malformed instant is refused too.
    s = authoringReducer(s, {
      type: "review",
      ownerId: owner,
      nowIso: now,
      answer: null,
    });
    expect(s.reviewed).toBeNull();
    s = authoringReducer(s, {
      type: "review",
      ownerId: owner,
      nowIso: now,
      answer: { ...answer, capturedAt: "not-a-date" },
    });
    expect(s.reviewed).toBeNull();
    // The evidence arrives: an EXPLICIT review freezes the answer's own capturedAt, never `now`.
    s = reviewAt(s, now);
    expect(s.stage).toBe("review");
    expect(s.reviewed!.finding.support).toEqual([]); // no support entries in this draft…
    const withSupport = ready();
    withSupport.support = [
      { ...emptySupport(), claimSpan: "c", citedUrl: "https://x.example", status: "not_checked" },
    ];
    let w = authoringReducer(initialAuthoringState(identity), {
      type: "startNew",
      draft: withSupport,
    });
    w = reviewAt(w, now);
    expect(w.reviewed!.finding.support[0].answerCapturedAt).toBe(capturedAt); // …and here it is the real one
    expect(w.reviewed!.finding.support[0].answerCapturedAt).not.toBe(now);
    // Binding revalidation before save: an unrelated refetch returning the same instant keeps the frozen record
    // current (a retry sends the same bytes); a vanished/changed instant makes it stale — never rebuilt silently.
    expect(reviewedBindingCurrent(w, answer)).toBe(true);
    const frozen = JSON.stringify(w.reviewed!.finding);
    w = authoringReducer(w, { type: "saveFailed", code: "citation_record_unavailable" });
    expect(reviewedBindingCurrent(w, answer)).toBe(true);
    expect(JSON.stringify(w.reviewed!.finding)).toBe(frozen);
    expect(reviewedBindingCurrent(w, null)).toBe(false);
    expect(reviewedBindingCurrent(w, { ...answer, capturedAt: "2026-09-11T09:00:00Z" })).toBe(
      false,
    );
    // The frozen payload is untouched by the stale binding; only an explicit new review would rebuild it.
    expect(JSON.stringify(w.reviewed!.finding)).toBe(frozen);
  });
  it("a selected-record pin can only belong to the cited source: changing/clearing the source clears foreign pins, a stored mismatch is refused (Codex C2)", () => {
    const SOURCE_B = "80000000-0000-4000-8000-000000000002";
    const RECORD_B = "b1000000-0000-4000-8000-000000000002";
    const d = ready();
    d.sourceId = SOURCE;
    d.support = [
      {
        ...emptySupport(),
        claimSpan: "keep me",
        citedUrl: "https://x.example",
        status: "supports",
        sourcePassage: "p",
        sourceCapturedAt: "2026-09-10T09:30:00Z",
        reason: "why",
        selectedRecord: {
          sourceId: SOURCE,
          recordId: RECORD,
          sourceRevision: 3,
          recordRevision: 1,
        },
      },
      {
        ...emptySupport(),
        claimSpan: "unpinned",
        citedUrl: "https://y.example",
        status: "not_checked",
      },
    ];
    // Same-source pin: valid.
    expect(draftToFinding(d, owner, now, capturedAt).ok).toBe(true);
    // Switch to source B: the foreign pin is cleared explicitly, the claim text/status/passage/reason stay.
    const toB = retargetSource(d, SOURCE_B);
    expect(toB.sourceId).toBe(SOURCE_B);
    expect(toB.support[0]).toMatchObject({
      claimSpan: "keep me",
      status: "supports",
      sourcePassage: "p",
      reason: "why",
      selectedRecord: null,
    });
    expect(toB.support[1].selectedRecord).toBeNull();
    // Clear the source: the pin is cleared too (no pin without a cited source).
    expect(retargetSource(d, null).support[0].selectedRecord).toBeNull();
    // Re-pinning under B with B's record is valid; a pin from A under B is a stored mismatch → refused on review.
    const pinnedB = { ...d, ...toB };
    pinnedB.support[0].selectedRecord = {
      sourceId: SOURCE_B,
      recordId: RECORD_B,
      sourceRevision: 1,
      recordRevision: 1,
    };
    expect(draftToFinding(pinnedB, owner, now, capturedAt).ok).toBe(true);
    const mismatch = { ...d, sourceId: SOURCE_B };
    const out = draftToFinding(mismatch, owner, now, capturedAt);
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.issues).toEqual([expect.stringContaining("support.0.selectedRecord")]);
    const noSource = { ...d, sourceId: null };
    expect(draftToFinding(noSource, owner, now, capturedAt).ok).toBe(false);
    // Reopening a stored record whose pin points at another source than its evidence yields the same refusal.
    const built = draftToFinding(d, owner, now, capturedAt);
    if (!built.ok) throw new Error(built.issues.join());
    const storedMismatch = {
      ...built.finding,
      evidence: [
        { kind: "answer" as const, id: ANSWER },
        { kind: "source" as const, id: SOURCE_B },
      ],
    };
    const reopened = draftFromRecord(storedMismatch, scope, {
      id: "60000000-0000-4000-8000-0000000000e2",
      version: 1,
    });
    expect(reopened.sourceId).toBe(SOURCE_B);
    expect(draftToFinding(reopened, owner, now, capturedAt).ok).toBe(false);
    // Exact revision validation stays in the fresh-read check: a source-revision drift is stale.
    const fresh = {
      answers: [{ id: ANSWER }],
      sources: [{ id: SOURCE, revision: 4, status: "active" }],
      records: [{ id: RECORD, revision: 1, sourceId: SOURCE, sourceRevision: 4 }],
      facts: [],
      lockedScopes: [{ panelId: scope.panelId, panelVersion: 2 }],
    };
    expect(staleSelections(d, fresh)).toEqual(["support.0"]); // pinned at sourceRevision 3, live is 4
  });
  it("binds state to the owner+project identity: a project switch drops the draft, the same identity keeps it", () => {
    let s = reviewAt(start(), now);
    expect(authoringReducer(s, { type: "scopeChanged", identity })).toBe(s);
    const other = authoringIdentity(owner, "q");
    s = authoringReducer(s, { type: "scopeChanged", identity: other });
    expect(s).toEqual(initialAuthoringState(other));
    expect(authoringIdentity(owner.toUpperCase(), "p")).toBe(identity);
  });
  it("a successful save clears the draft and reports the version; cancel discards everything", () => {
    let s = reviewAt(start(), now);
    s = authoringReducer(s, { type: "saved", version: 1 });
    expect(s.draft).toBeNull();
    expect(s.reviewed).toBeNull();
    expect(s.saved).toEqual({ version: 1 });
    s = reviewAt(start(), now);
    expect(authoringReducer(s, { type: "cancel" })).toEqual(initialAuthoringState(identity));
  });
});
