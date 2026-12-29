import { describe, expect, it } from "vitest";
import type { SlotOutcome } from "./citation-panel";
import { lockedPanelDocument } from "./citation-panel-fixture";
import {
  citationReport,
  lockedPanelSchema,
  type CitationReport,
  type ErasedSlot,
  type ResolvedCapture,
} from "./citation-protocol";
import { discoveryRounds } from "./discovery-rounds";

const id = (n: number) => "abcd0000-0000-4000-8000-" + String(n).padStart(12, "0");
const document = lockedPanelDocument({
  userId: id(1),
  projectId: "fixture",
  panelId: id(2),
  version: 2,
  client: { name: "Synthetic client", market: "SE" },
});
const weeks = [1, 2, 3, 4];
const panel = lockedPanelSchema.parse({
  ...document,
  kind: "discovery",
  questions: Array.from({ length: 10 }, (_, i) => ({
    id: "XX-D" + String(i + 1).padStart(2, "0"),
    promptId: id(100 + i),
    promptRevision: 1,
    text: "Synthetic private question " + (i + 1),
    language: "sv-SE",
  })),
  rounds: 4,
  schedule: {
    timezone: "Europe/Stockholm",
    slots: weeks.map((round) => ({
      round,
      intendedAt:
        "2026-10-" +
        String(7 * round - 2).padStart(2, "0") +
        (round === 4 ? "T08:00:00Z" : "T07:00:00Z"),
    })),
  },
});
const version = { panelId: panel.panelId, panelVersion: panel.version };
const resolved = { ...version, panelResolved: true, brandRunId: null, brandRunResolved: null };

function live(round: number, question: number, outcome: SlotOutcome = "complete"): ResolvedCapture {
  const item = panel.questions[question - 1];
  const slot = { round, questionId: item.id };
  const intendedAt = panel.schedule!.slots[round - 1].intendedAt;
  const { extraInstruction, priorMessages, ...session } = panel.session;
  const malformed = outcome === "protocol_deviant";
  return {
    ...resolved,
    answerId: id(200 + round * 10 + question),
    kind: "discovery",
    outcome,
    deviations: malformed ? ["malformed_context"] : [],
    contextMalformed: malformed,
    slot,
    captureContext: malformed
      ? null
      : {
          ...version,
          slot,
          brandRunId: null,
          session: { ...session, temporaryChat: "yes" },
          location: {
            inQuestion: null,
            collectionCountry: null,
            collectionCity: null,
            devicePermission: "unknown",
            vpn: null,
          },
          language: { prompt: "sv-SE", interface: "sv-SE", answer: null },
          surface: panel.surface,
          time: { intendedSlotAt: intendedAt, capturedAt: intendedAt, delayMinutes: 0 },
          instructions: { questionText: item.text, extraInstruction, priorMessages },
          capture: { screenshotRef: "synthetic-private-reference", missingReason: null },
          deviationNotes: [],
        },
  };
}

function erased(round: number, question: number): ErasedSlot {
  return {
    ...resolved,
    answerId: id(300 + round * 10 + question),
    round,
    questionId: panel.questions[question - 1].id,
  };
}

function report(captures: ResolvedCapture[], slots: ErasedSlot[]) {
  return citationReport(panel, captures, {
    slots,
    excludedByVersion: {},
    coverageCompleteByVersion: {},
    consumedByRun: {},
    extraAttemptsByVersion: {},
  });
}

const zero = { complete: 0, failed: 0, truncated: 0, missed: 0, protocol_deviant: 0 };
const blank = (round: number) => ({
  round,
  observed: 0,
  erased: 0,
  neverObserved: 10,
  outcomes: { ...zero },
});
const captures = [
  live(4, 1, "missed"),
  live(1, 1),
  live(4, 3, "protocol_deviant"),
  live(1, 2, "failed"),
  live(1, 10, "truncated"),
];
const slots = [erased(2, 1), erased(4, 2)];
const totals = report(captures, slots);

describe("weekly discovery counts", () => {
  it("returns only counts, in weekly order, preserving all outcomes, erasure and real gaps", () => {
    expect(discoveryRounds(panel, totals, captures, slots)).toStrictEqual([
      {
        round: 1,
        observed: 3,
        erased: 0,
        neverObserved: 7,
        outcomes: { ...zero, complete: 1, failed: 1, truncated: 1 },
      },
      { round: 2, observed: 0, erased: 1, neverObserved: 9, outcomes: zero },
      blank(3),
      {
        round: 4,
        observed: 2,
        erased: 1,
        neverObserved: 7,
        outcomes: { ...zero, missed: 1, protocol_deviant: 1 },
      },
    ]);
  });

  it("reports all forty untouched slots without inventing a missed attempt", () => {
    expect(discoveryRounds(panel, report([], []), [], [])).toStrictEqual(weeks.map(blank));
  });

  it("counts the same ten questions independently in each round", () => {
    const all = weeks.flatMap((week) => panel.questions.map((_, i) => live(week, i + 1)));
    expect(discoveryRounds(panel, report(all, []), all, [])).toStrictEqual(
      weeks.map((round) => ({
        round,
        observed: 10,
        erased: 0,
        neverObserved: 0,
        outcomes: { ...zero, complete: 10 },
      })),
    );
  });

  it("compares panel UUIDs semantically and skips other versions and panels before checking collisions", () => {
    const upper = panel.panelId.toUpperCase();
    const c = { ...live(1, 1), panelId: upper };
    const e = { ...erased(1, 2), panelId: upper };
    expect(
      discoveryRounds(
        panel,
        { ...report([c], [e]), panelId: upper },
        [{ ...c, panelVersion: 1 }, c, { ...c, panelId: id(3) }],
        [{ ...e, panelId: id(3) }, e, { ...e, panelVersion: 3 }],
      ),
    ).toStrictEqual([
      { round: 1, observed: 1, erased: 1, neverObserved: 8, outcomes: { ...zero, complete: 1 } },
      blank(2),
      blank(3),
      blank(4),
    ]);
  });

  it("requires a locked, approved discovery grid and its exact report", () => {
    const brand = lockedPanelSchema.parse(document);
    const empty = report([], []);
    expect(
      discoveryRounds(brand, { ...empty, kind: "brand", planned: 0, neverObserved: 0 }, [], []),
    ).toBeNull();
    for (const patch of [
      { status: "draft" as const },
      { approval: null },
      { schedule: null },
      { rounds: 3 },
      { questions: panel.questions.slice(1) },
      { questions: [panel.questions[1], ...panel.questions.slice(1)] },
    ])
      expect(
        discoveryRounds({ ...panel, ...patch }, empty, [], []),
        Object.keys(patch).join(),
      ).toBeNull();
    for (const patch of [
      { panelId: id(8) },
      { panelVersion: 1 },
      { kind: "brand" as const },
      { brandRuns: [{ runId: id(4), approvedBudget: 5, consumed: 0, observed: 0, erased: 0 }] },
    ])
      expect(
        discoveryRounds(panel, { ...empty, ...patch }, [], []),
        Object.keys(patch).join(),
      ).toBeNull();
  });

  it("rejects a prompt revision reused with different UUID casing, grid ID and question text", () => {
    const [first, second, ...rest] = panel.questions;
    const alias = {
      ...second,
      promptId: first.promptId.toUpperCase(),
      promptRevision: first.promptRevision,
    };
    const repeated = { ...panel, questions: [first, alias, ...rest] };
    expect.soft(lockedPanelSchema.safeParse(repeated).success).toBe(false);
    expect(discoveryRounds(repeated, report([], []), [], [])).toBeNull();
  });

  it("refuses partial snapshots even when the remaining rows are valid", () => {
    expect(discoveryRounds(panel, totals, captures.slice(1), slots)).toBeNull();
    expect(discoveryRounds(panel, totals, captures, slots.slice(1))).toBeNull();
    expect(
      discoveryRounds(
        panel,
        { ...totals, coverageComplete: false, neverObserved: null },
        captures,
        slots,
      ),
    ).toBeNull();
    expect(
      discoveryRounds(panel, { ...report([], []), coverageComplete: false }, [], []),
    ).toBeNull();
  });

  it("checks each outcome, erasure and missing tally rather than just the grand total", () => {
    const patches: Partial<CitationReport>[] = [
      { planned: 39 },
      { recorded: 6 },
      { neverObserved: 32 },
      { neverObserved: null },
      { erased: 1, recorded: 6, neverObserved: 34 },
      { observed: 4, recorded: 6, neverObserved: 34 },
      { outcomes: { ...totals.outcomes, failed: 0, truncated: 2 } },
      { outcomes: { ...totals.outcomes, complete: 2 } },
    ];
    for (const patch of patches)
      expect(
        discoveryRounds(panel, { ...totals, ...patch }, captures, slots),
        JSON.stringify(patch),
      ).toBeNull();
  });

  it("rejects missing or unexpected outcome buckets instead of inventing or copying them", () => {
    const empty = report([], []);
    const partial = { complete: 0, failed: 0, truncated: 0, missed: 0 };
    const extra = { ...zero, answerId: id(9) };
    for (const outcomes of [partial, extra]) {
      expect(discoveryRounds(panel, { ...empty, outcomes } as CitationReport, [], [])).toBeNull();
    }
    const invalid = { ...live(1, 1), outcome: "unknown" as SlotOutcome };
    expect(discoveryRounds(panel, report([live(1, 1)], []), [invalid], [])).toBeNull();
  });

  it("rejects unknown case-sensitive questions and non-grid rounds on either side", () => {
    for (const slot of [
      { round: 1, questionId: "xx-d01" },
      { round: 1, questionId: "XX-D11" },
      ...[0, 1.5, 5].map((round) => ({ round, questionId: "XX-D01" })),
    ]) {
      const bad = { ...live(1, 1), slot };
      const lost = { ...erased(1, 1), ...slot };
      expect(discoveryRounds(panel, report([bad], []), [bad], [])).toBeNull();
      expect(discoveryRounds(panel, report([], [lost]), [], [lost])).toBeNull();
    }
  });

  it("rejects unresolved, unassigned or brand rows on the selected version", () => {
    const c = live(1, 1);
    const e = erased(1, 2);
    for (const patch of [
      { panelResolved: false },
      { brandRunId: id(5) },
      { answerId: "invalid" },
    ]) {
      expect(discoveryRounds(panel, report([c], []), [{ ...c, ...patch }], [])).toBeNull();
      expect(discoveryRounds(panel, report([], [e]), [], [{ ...e, ...patch }])).toBeNull();
    }
    expect(discoveryRounds(panel, report([], []), [{ ...c, slot: null }], [])).toBeNull();
    expect(discoveryRounds(panel, report([c], []), [{ ...c, kind: "brand" }], [])).toBeNull();
  });

  it("rejects duplicate live, erased or shared slots even if canonical totals already collapsed them", () => {
    const c = live(1, 1);
    const e = erased(1, 1);
    const alias = { panelId: panel.panelId.toUpperCase(), answerId: id(9) };
    const twice = [c, { ...c, ...alias }];
    const lost = [e, { ...e, ...alias }];
    expect(discoveryRounds(panel, report(twice, []), twice, [])).toBeNull();
    expect(discoveryRounds(panel, report([], lost), [], lost)).toBeNull();
    expect(discoveryRounds(panel, report([c], [e]), [c], [e])).toBeNull();
  });

  it("cannot assign a single answer UUID to two distinct slots across live and erased records", () => {
    const c = live(1, 1);
    const e = erased(1, 1);
    const pair = [c, { ...live(2, 2), answerId: c.answerId.toUpperCase() }];
    const lost = [e, { ...erased(2, 2), answerId: e.answerId.toUpperCase() }];
    const overlap = { ...erased(2, 2), answerId: c.answerId.toUpperCase() };
    expect(discoveryRounds(panel, report(pair, []), pair, [])).toBeNull();
    expect(discoveryRounds(panel, report([], lost), [], lost)).toBeNull();
    expect(discoveryRounds(panel, report([c], [overlap]), [c], [overlap])).toBeNull();
  });
});
