import { describe, expect, it } from "vitest";
import { lockedPanelDocument } from "./citation-panel-fixture";
import {
  citationReport,
  lockedPanelSchema,
  resolveStoredCaptures,
  type CitationReport,
} from "./citation-protocol";
import {
  discoveryCoverage,
  discoveryCoverageSchema,
  type DiscoverySnapshot,
} from "./discovery-coverage";

const uuid = (n: number) => "abcd0000-0000-4000-8000-" + String(n).padStart(12, "0");
const ownerId = uuid(1);
const panelId = uuid(2);
const pick = { ownerId, panelId, panelVersion: 2 };
const panel = lockedPanelSchema.parse({
  ...lockedPanelDocument({
    userId: ownerId,
    projectId: "example",
    panelId,
    version: 2,
    kind: "discovery",
    client: { name: "Fixture-only Private Client", market: "Test region" },
  }),
  approval: { approvedBy: ownerId, approvedAt: "2026-09-01T10:00:00Z" },
  questions: Array.from({ length: 10 }, (_, i) => ({
    id: "XX-D" + String(i + 1).padStart(2, "0"),
    promptId: uuid(100 + i),
    promptRevision: 1,
    text: "Private question " + (i + 1),
    language: "sv-SE",
  })),
  rounds: 4,
  schedule: {
    timezone: "Europe/Stockholm",
    slots: [1, 2, 3, 4].map((round) => ({
      round,
      intendedAt: "2026-09-" + String(round * 7).padStart(2, "0") + "T07:00:00Z",
    })),
  },
});
const report: CitationReport = {
  panelId,
  panelVersion: 2,
  kind: "discovery",
  planned: 40,
  observed: 5,
  erased: 2,
  recorded: 7,
  erasedExtra: 4,
  liveExtra: 3,
  coverageComplete: true,
  neverObserved: 33,
  excluded: 1,
  brandRuns: [],
  outcomes: { complete: 1, failed: 1, truncated: 1, missed: 1, protocol_deviant: 1 },
};
const snapshot = { panels: [panel], reports: [report], erasureOverflow: 0 };
const project = (over: Partial<DiscoverySnapshot> = {}) =>
  discoveryCoverage({ ...snapshot, ...over }, pick);
const expected = {
  format: "discovery_coverage_counts_v1",
  planned: 40,
  observed: 5,
  erased: 2,
  knownErasedMinimum: 2,
  neverObserved: 33,
  coverageComplete: true,
  excluded: 1,
  additionalLiveAttempts: 3,
  additionalErasedAttempts: 4,
  unassignedLiveAttempts: 0,
  outcomes: report.outcomes,
};

describe("owner discovery counts", () => {
  it("exports only the allowlisted counts of a single version, with no cross-version or orphan additions", () => {
    const selected = discoveryCoverage(
      {
        panels: [{ ...panel, version: 1 }, panel, { ...panel, panelId: uuid(9) }],
        reports: [
          { ...report, panelVersion: 1, observed: 40 },
          report,
          { ...report, panelId: uuid(9), observed: 30 },
        ],
        erasureOverflow: 19,
      },
      { ...pick, panelId: panelId.toUpperCase(), ownerId: ownerId.toUpperCase() },
    );
    expect(selected).toStrictEqual(expected);
    expect(JSON.stringify(selected)).not.toMatch(
      /abcd|Private|question|client|score|mention|citation|https|2026-/i,
    );
  });
  it("treats a truncated deletion history as a lower bound, never an exact absence", () => {
    expect(
      project({ reports: [{ ...report, coverageComplete: false, neverObserved: null }] }),
    ).toStrictEqual({ ...expected, coverageComplete: false, erased: null, neverObserved: null });
  });
  it("counts unassignable attempts separately, without adding slots or turning unknown history into zero", () => {
    const rows = Array.from({ length: 43 }, (_, i) => ({
      id: uuid(200 + i),
      status: "complete" as const,
      promptId: uuid(100),
      promptRevision: 1,
      captureContext: {
        panelId,
        panelVersion: 2,
        slot: { questionId: i ? "unknown" : panel.questions[0].id, round: 1 },
      },
    }));
    const captures = resolveStoredCaptures(rows, [panel], []);
    const resolved = citationReport(panel, captures, {
      slots: [],
      excludedByVersion: {},
      coverageCompleteByVersion: {},
      consumedByRun: {},
      extraAttemptsByVersion: {},
    });
    expect(resolved.outcomes.protocol_deviant).toBe(43);
    expect(project({ reports: [resolved] })).toStrictEqual({
      ...expected,
      observed: 1,
      erased: null,
      knownErasedMinimum: 0,
      neverObserved: null,
      coverageComplete: false,
      excluded: 42,
      additionalLiveAttempts: 0,
      additionalErasedAttempts: 0,
      unassignedLiveAttempts: 42,
      outcomes: { complete: 0, failed: 0, truncated: 0, missed: 0, protocol_deviant: 1 },
    });
  });
  it("rejects another approver or missing, mismatched and duplicate panel/report identities", () => {
    for (const selection of [
      { ownerId: uuid(4) },
      { panelId: uuid(8) },
      { panelVersion: 1 },
      { panelVersion: 2.1 },
      { panelId: "bad" },
      { extra: "metadata" },
    ])
      expect(discoveryCoverage(snapshot, { ...pick, ...selection })).toBeNull();
    for (const over of [
      { panels: [] },
      { reports: [] },
      { panels: [panel, { ...panel, panelId: panelId.toUpperCase() }] },
      { reports: [report, { ...report, panelId: panelId.toUpperCase() }] },
    ])
      expect(project(over)).toBeNull();
  });
  it("requires consumer discovery, a complete grid and a prior owner approval", () => {
    for (const patch of [
      { status: "draft" },
      { approval: null },
      { approval: { approvedBy: uuid(10), approvedAt: "2026-09-01T00:00:00Z" } },
      { approval: { approvedBy: ownerId, approvedAt: "2026-09-08T00:00:00Z" } },
      { schedule: null },
      { rounds: 3 },
      { questions: panel.questions.slice(1) },
      { surface: { ...panel.surface, mode: "api" } },
      { kind: "brand" },
    ])
      expect(project({ panels: [{ ...panel, ...patch } as typeof panel] })).toBeNull();
  });
  it("rejects contradictory attempts, outcome leaks, brand data and false precision", () => {
    for (const patch of [
      { kind: "brand" },
      { brandRuns: [{}] },
      { recorded: 6 },
      { planned: 39 },
      { neverObserved: 34 },
      { coverageComplete: false },
      { observed: 40, recorded: 42 },
      { erased: -1, recorded: 4 },
      { excluded: -1 },
      { liveExtra: 0.5 },
      { erasedExtra: Infinity },
      { outcomes: { ...report.outcomes, complete: 0 } },
      { outcomes: { ...report.outcomes, rawAnswer: "fixture" } },
      { outcomes: { ...report.outcomes, protocol_deviant: 2 } },
      {
        coverageComplete: false,
        neverObserved: null,
        outcomes: { ...report.outcomes, protocol_deviant: 3 },
      },
    ])
      expect(project({ reports: [{ ...report, ...patch } as CitationReport] })).toBeNull();
    expect(project({ erasureOverflow: -1 })).toBeNull();
  });
  it("rejects extra metadata, unsafe counts and inexact totals on a client re-read", () => {
    for (const patch of [
      { url: "https://example.invalid" },
      { outcomes: { ...report.outcomes, answer: "fixture" } },
      { excluded: Number.MAX_SAFE_INTEGER + 1 },
      { neverObserved: null },
      { unassignedLiveAttempts: 1 },
      { erased: null, coverageComplete: false, neverObserved: 33 },
      { knownErasedMinimum: 3 },
      { outcomes: { ...report.outcomes, missed: 0 } },
    ])
      expect(discoveryCoverageSchema.safeParse({ ...expected, ...patch }).success).toBe(false);
  });
});
