import { describe, expect, it } from "vitest";
import { lockedPanelDocument } from "./citation-panel-fixture";
import type { BrandRun, CaptureContext, PanelProtocol } from "./citation-panel";
import {
  citationReport,
  lockedPanelSchema,
  resolveStoredCaptures,
  type ResolvedCapture,
  type StoredCaptureAnswer,
} from "./citation-protocol";
import type { CitationPanelScope } from "./citation-record";
import { beforeChange, currentStudyBaselines, selectStudyBaselines } from "./study-baselines";

const id = (n: number) => "abcd0000-0000-4000-8000-" + String(n).padStart(12, "0");
const fixture = {
  userId: id(1),
  projectId: "fixture",
  panelId: id(2),
  version: 2,
  client: { name: "Synthetic company", market: "SE" },
};
const brand = lockedPanelSchema.parse(lockedPanelDocument({ ...fixture, panelId: id(3) }));
const study = lockedPanelSchema.parse({
  ...lockedPanelDocument({ ...fixture, kind: "discovery" }),
  questions: Array.from({ length: 10 }, (_, i) => ({
    id: "XX-D" + String(i + 1).padStart(2, "0"),
    promptId: id(i + 100),
    promptRevision: 1,
    language: "sv-SE",
    text: "Synthetic prompt " + (i + 1),
  })),
  rounds: 4,
  schedule: {
    timezone: "Europe/Stockholm",
    slots: [1, 2, 3, 4].map((round) => ({
      round,
      intendedAt: "2031-02-" + String(round * 7).padStart(2, "0") + "T08:00:00Z",
    })),
  },
});
const scopeOf = (panel: PanelProtocol): CitationPanelScope => ({
  panelId: panel.panelId,
  panelVersion: panel.version,
  client: panel.client,
});
const scope = scopeOf(study);
const run: BrandRun = {
  id: id(10),
  panelId: brand.panelId,
  panelVersion: brand.version,
  approvedBy: fixture.userId,
  approvedAt: "2031-01-02T08:00:00Z",
  observationBudget: 1,
  rounds: 1,
};
const at = "2031-02-07T08:05:00Z";
function stored(panel: PanelProtocol, n: number): StoredCaptureAnswer {
  const q = panel.questions[0];
  const { extraInstruction, priorMessages, ...session } = panel.session;
  const captureContext: CaptureContext = {
    panelId: panel.panelId,
    panelVersion: panel.version,
    slot: { questionId: q.id, round: 1 },
    brandRunId: panel.kind === "brand" ? run.id : null,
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
    time: { intendedSlotAt: "2031-02-07T08:00:00Z", capturedAt: at, delayMinutes: 5 },
    instructions: { questionText: q.text, extraInstruction, priorMessages },
    capture: { screenshotRef: "synthetic-private-reference", missingReason: null },
    deviationNotes: [],
  };
  return {
    id: id(n),
    promptId: q.promptId,
    promptRevision: q.promptRevision,
    promptMarket: panel.client.market,
    status: "complete",
    captureContext,
  };
}
const original = stored(study, 11);
const brandAnswer = stored(brand, 12);
const [clean] = resolveStoredCaptures([original], [study], []);
const [diagnostic] = resolveStoredCaptures([brandAnswer], [brand], [run]);
const pick = (rows: ResolvedCapture[]) => selectStudyBaselines(scope, [study], rows);

describe("baseline choices for one exact study", () => {
  it("uses semantic UUIDs and returns only the saved answer identity and actual capture instant", () => {
    expect(clean.outcome).toBe("complete");
    const chosen = selectStudyBaselines(
      { ...scope, panelId: study.panelId.toUpperCase() },
      [brand, study],
      [diagnostic, clean],
    );
    expect(chosen).toStrictEqual([{ id: original.id, capturedAt: at }]);
  });

  it("distinguishes a confirmed empty study from an absent or ambiguous panel", () => {
    expect(pick([])).toEqual([]);
    expect(pick([diagnostic])).toEqual([]);
    expect(selectStudyBaselines(scope, [], [])).toBeNull();
    expect(
      selectStudyBaselines(
        scope,
        [study, { ...study, panelId: study.panelId.toUpperCase() }],
        [clean],
      ),
    ).toBeNull();
  });

  it.each([
    { client: { ...scope.client, name: "SYNTHETIC COMPANY" } },
    { client: { ...scope.client, market: "Sweden" } },
    { panelVersion: 1 },
    { panelId: id(90) },
  ])("rejects a mismatched finding scope %#", (other) => {
    expect(selectStudyBaselines({ ...scope, ...other }, [study], [clean])).toBeNull();
  });

  it("requires a locked and approved version", () => {
    expect(
      selectStudyBaselines(scope, [{ ...study, status: "draft", approval: null }], [clean]),
    ).toBeNull();
    expect(selectStudyBaselines(scope, [{ ...study, approval: null }], [clean])).toBeNull();
  });

  it("refuses duplicate answer IDs across UUID spellings", () => {
    expect(pick([clean, { ...clean, answerId: clean.answerId.toUpperCase() }])).toBeNull();
  });

  it("retains a valid later discovery round without confusing it with the first", () => {
    const context = clean.captureContext!;
    const later = "2031-02-14T08:05:00Z";
    const second = {
      ...original,
      id: id(15),
      captureContext: {
        ...context,
        slot: { ...context.slot, round: 2 },
        time: {
          intendedSlotAt: study.schedule!.slots[1].intendedAt,
          capturedAt: later,
          delayMinutes: 5,
        },
      },
    };
    const rows = resolveStoredCaptures([original, second], [study], []);
    const chosen = pick(rows);
    expect(chosen).toHaveLength(2);
    expect(chosen).toContainEqual({ id: second.id, capturedAt: later });
  });

  it("never substitutes a legacy unbound answer for an approved observation", () => {
    const rows = resolveStoredCaptures([{ ...original, captureContext: undefined }], [study], []);
    expect(pick(rows)).toEqual([]);
  });

  it("omits a blank historical completion, leaving a different valid answer available", () => {
    const q = study.questions[1];
    const context = clean.captureContext!;
    const invisible = {
      ...original,
      id: id(16),
      answerInvisible: true,
      promptId: q.promptId,
      captureContext: {
        ...context,
        slot: { round: 1, questionId: q.id },
        instructions: { ...context.instructions, questionText: q.text },
      },
    };
    const rows = resolveStoredCaptures([invisible, original], [study], []);
    expect(pick(rows)).toStrictEqual([{ id: original.id, capturedAt: at }]);
  });

  it("keeps a correction leaf, never its superseded original", () => {
    const corrected = { ...original, id: id(13), supersedesId: original.id.toUpperCase() };
    const rows = resolveStoredCaptures([original, corrected], [study], []);
    expect(pick(rows)).toStrictEqual([{ id: corrected.id, capturedAt: at }]);
  });

  it("does not revive a live row sharing its slot with an erased observation", () => {
    const erased = JSON.stringify([study.panelId, study.version, null, study.questions[0].id, 1]);
    const rows = resolveStoredCaptures([original], [study], [], new Set([erased]));
    expect(rows[0].deviations).toContain("erased_duplicate_slot");
    expect(pick(rows)).toEqual([]);
  });

  it.each(["failed", "truncated", "missed", "protocol_deviant"] as const)(
    "excludes %s observations",
    (outcome) => {
      expect(pick([{ ...clean, outcome }])).toEqual([]);
    },
  );

  it.each([
    { panelResolved: false },
    { panelVersion: 1 },
    { kind: "brand" as const },
    { contextMalformed: true },
    { deviations: ["prompt_market_unverified"] },
    { brandRunId: run.id },
    { slot: null },
    { captureContext: null },
  ])("filters out an unresolved or invalid record %#", (patch) => {
    expect(pick([{ ...clean, ...patch }])).toEqual([]);
  });

  const context = clean.captureContext!;
  it.each([
    { panelId: brand.panelId },
    { panelVersion: 1 },
    { brandRunId: run.id },
    { slot: { ...context.slot, round: 2 } },
    { slot: { ...context.slot, questionId: study.questions[1].id } },
    { time: { ...context.time, capturedAt: "invalid" } },
  ])("denies mismatched embedded capture context %#", (patch) => {
    expect(pick([{ ...clean, captureContext: { ...context, ...patch } }])).toEqual([]);
  });

  it("accepts only a brand capture individually resolved against its approved run", () => {
    expect(diagnostic.outcome).toBe("complete");
    const selectBrand = (row: ResolvedCapture) =>
      selectStudyBaselines(scopeOf(brand), [study, brand], [clean, row]);
    expect(selectBrand(diagnostic)).toStrictEqual([{ id: brandAnswer.id, capturedAt: at }]);
    expect(selectBrand({ ...diagnostic, brandRunResolved: false })).toEqual([]);
    expect(selectBrand({ ...diagnostic, brandRunId: id(14) })).toEqual([]);
    expect(selectBrand(resolveStoredCaptures([brandAnswer], [brand], [])[0])).toEqual([]);
  });
});

describe("current baseline choices require a matching complete coverage report", () => {
  const erasure = {
    slots: [],
    excludedByVersion: {},
    coverageCompleteByVersion: {},
    consumedByRun: {},
    extraAttemptsByVersion: {},
  };
  const report = citationReport(study, [clean], erasure);
  const empty = citationReport(study, [], erasure);
  const brandReport = citationReport(brand, [diagnostic], erasure, [run]);
  const data = {
    panels: [brand, study],
    captures: [clean, diagnostic],
    reports: [brandReport, report],
  };

  it("uses only the exact report including semantic UUID case, version, and study kind", () => {
    const reports = [
      { ...report, panelVersion: 1, coverageComplete: false, neverObserved: null },
      { ...report, panelId: report.panelId.toUpperCase() },
      brandReport,
    ];
    expect(currentStudyBaselines(scope, { ...data, reports })).toStrictEqual([
      { id: original.id, capturedAt: at },
    ]);
    expect(currentStudyBaselines(scopeOf(brand), data)).toStrictEqual([
      { id: brandAnswer.id, capturedAt: at },
    ]);
  });

  it("returns an empty list only when the matching report confirms an empty study", () => {
    const snapshot = { ...data, captures: [diagnostic] };
    expect(currentStudyBaselines(scope, { ...snapshot, reports: [empty, brandReport] })).toEqual(
      [],
    );
    expect(currentStudyBaselines(scope, { ...snapshot, reports: [] })).toBeNull();
    expect(currentStudyBaselines(scope, { ...snapshot, reports: [brandReport] })).toBeNull();
  });

  it("withholds even an apparently valid answer when the selected study history is incomplete", () => {
    const reports = [{ ...report, coverageComplete: false, neverObserved: null }, brandReport];
    expect(currentStudyBaselines(scope, { ...data, reports })).toBeNull();
    expect(currentStudyBaselines(scopeOf(brand), { ...data, reports })).toHaveLength(1);
  });

  it("never substitutes another report when the exact version or kind is missing", () => {
    for (const candidate of [
      { ...report, panelVersion: 1 },
      { ...report, panelId: id(50) },
      { ...report, kind: "brand" as const },
    ]) {
      expect(currentStudyBaselines(scope, { ...data, reports: [candidate] })).toBeNull();
    }
  });

  it("treats duplicate report identities as ambiguous even across UUID spelling", () => {
    const reports = [report, { ...report, panelId: report.panelId.toUpperCase() }];
    expect(currentStudyBaselines(scope, { ...data, reports })).toBeNull();
  });

  it("does not bypass answer or panel ambiguity after validating the report", () => {
    expect(currentStudyBaselines(scope, { ...data, captures: [clean, clean] })).toBeNull();
    expect(currentStudyBaselines(scope, { ...data, panels: [study, study] })).toBeNull();
  });
});

describe("baseline time limits", () => {
  const prior = "2031-02-07T08:00:00.123000000Z";
  const after = "2031-02-07T09:00:00.123001000+01:00";
  it("accepts padding without losing the last microsecond", () => {
    expect(beforeChange(prior, after)).toBe(true);
    expect(beforeChange(prior, after, after)).toBe(true);
  });
  it("rejects a tie or reversed published time even when receipt arrives later", () => {
    expect(beforeChange(prior, after, "2031-02-07T09:00:00.123+01:00")).toBe(false);
    expect(beforeChange(prior, after, "2031-02-07T08:00:00.122999Z")).toBe(false);
  });
  it("rejects sub-microsecond precision or a missing date", () => {
    expect(beforeChange(prior, "2031-02-07T08:00:00.1230001Z")).toBe(false);
    expect(beforeChange(prior, after, "")).toBe(false);
    expect(beforeChange(prior, null, after)).toBe(false);
  });
});
