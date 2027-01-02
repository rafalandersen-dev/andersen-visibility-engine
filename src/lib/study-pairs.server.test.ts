import { beforeEach, describe, expect, it, vi } from "vitest";
import { lockedPanelDocument } from "./citation-panel-fixture";
import { lockedPanelSchema } from "./citation-protocol";
import { readStudyPairs } from "./study-pairs.server";

// The calculation and record schemas have their own integration tests. Only
// exercise which rows are read, under whose authority, and when they are rechecked.
const h = vi.hoisted(() => ({
  coverage: vi.fn(),
  findings: vi.fn(),
  finding: vi.fn(),
  changes: vi.fn(),
  change: vi.fn(),
  inspected: vi.fn(),
  publication: vi.fn(),
  artifacts: vi.fn(),
  compare: vi.fn(),
  write: vi.fn(),
}));
vi.mock("./citation-protocol.server", () => ({ readResolvedCaptures: h.coverage }));
vi.mock("./citation-record.server", () => ({
  readCitationFindings: h.findings,
  getCitationFinding: h.finding,
  readCitationImprovements: h.changes,
  getCitationImprovement: h.change,
  getStudyInspectionDetail: h.inspected,
  saveCitationFinding: h.write,
  saveCitationImprovement: h.write,
  removeCitationFinding: h.write,
  removeCitationImprovement: h.write,
}));
vi.mock("./citation-change.server", () => ({ readChangeArtifacts: h.artifacts }));
vi.mock("./publication-evidence.server", () => ({ readPublicationEvidence: h.publication }));
vi.mock("./study-pairs", () => ({ studyPairs: h.compare }));

const id = (n: number) => "abcd0000-0000-4000-8000-" + String(n).padStart(12, "0");
const target = { ownerId: id(1), projectId: "synthetic" };
const input = { ...target, panelId: id(2), panelVersion: 2 };
const panel = lockedPanelSchema.parse({
  ...lockedPanelDocument({
    userId: target.ownerId,
    projectId: target.projectId,
    panelId: input.panelId,
    version: input.panelVersion,
    kind: "discovery",
    client: { name: "Synthetic company", market: "SE" },
  }),
  questions: Array.from({ length: 10 }, (_, i) => ({
    id: "XX-D" + String(i + 1).padStart(2, "0"),
    promptId: id(100 + i),
    promptRevision: 1,
    language: "sv-SE",
    text: "Synthetic question " + (i + 1),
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
const snapshot = {
  panels: [panel],
  reports: [{ panelId: panel.panelId, panelVersion: panel.version, observed: 2 }],
  captures: [
    { answerId: id(3), citationListComplete: true },
    { answerId: id(4), citationListComplete: true },
  ],
  erasedSlots: [],
};
const common = {
  panelId: input.panelId,
  panelVersion: input.panelVersion,
  client: panel.client,
  actorId: target.ownerId,
  scopeEnforcedAt: "2026-11-02T10:00:00Z",
  version: 2,
};
const first = {
  ...common,
  id: id(5),
  findingId: id(6),
  reviewerId: target.ownerId,
  decision: "accepted",
  reviewStatus: "owner_only",
  sourceAvailable: true,
  accuracyStatus: "none",
};
const findings = [
  first,
  { ...first, id: id(7), version: 1 },
  { ...first, id: id(8), findingId: id(9), panelVersion: 1 },
  { ...first, id: id(10), findingId: id(11), client: { ...first.client, market: "DK" } },
];
const page = {
  ...common,
  id: id(12),
  improvementId: id(13),
  verifiedEligible: true,
  independentStatus: "none",
};
const listing = { ...page, id: id(14), improvementId: id(15) };
const improvements = [
  page,
  listing,
  { ...page, id: id(16), version: 1 },
  { ...page, id: id(17), improvementId: id(18), panelId: id(19) },
];
const attempt = { id: id(20) };
const artifact = { id: id(21) };
const finding = { ...first, record: { observation: "private synthetic observation" } };
const publicChange = { ...page, publicationBinding: { publicationId: attempt.id.toUpperCase() } };
const listingChange = { ...listing, changeBinding: { artifactId: artifact.id } };
const historic = { ...improvements[2], verifiedEligible: false };
const report = {
  pairs: [
    {
      questionId: panel.questions[0].id,
      baseline: false,
      followUp: true,
      elapsedMs: 21 * 86_400_000,
    },
  ],
  missing: panel.questions
    .slice(1)
    .map((q) => ({ questionId: q.id, reason: "baseline_not_eligible" })),
  accounted: 2,
  eligibleAnswers: 2,
  verifiedChanges: 2,
  independentlyVerifiedChanges: 0,
};
const refused = (request = input) =>
  expect(readStudyPairs(request)).rejects.toThrow(/^study_comparison_unavailable$/);

beforeEach(() => {
  vi.resetAllMocks();
  h.coverage.mockImplementation(async () => structuredClone(snapshot));
  h.findings.mockImplementation(async () => structuredClone({ findings }));
  h.changes.mockImplementation(async () => structuredClone({ improvements }));
  h.finding.mockResolvedValue(finding);
  h.change.mockImplementation(async (_scope, key) =>
    key === page.id ? publicChange : key === listing.id ? listingChange : historic,
  );
  // total counts all attempts in the project even on an exact-ID read.
  h.publication.mockResolvedValue({ items: [attempt], total: 42 });
  h.artifacts.mockResolvedValue({ artifacts: [artifact] });
  h.compare.mockReturnValue(report);
});

describe("private study comparison read", () => {
  it("resolves current reviews and the study’s delivery history, checks the same project again, and returns only the report", async () => {
    await expect(readStudyPairs(input)).resolves.toStrictEqual({
      panelId: input.panelId,
      panelVersion: input.panelVersion,
      report,
    });
    for (const read of [
      h.coverage,
      h.findings,
      h.changes,
      h.finding,
      h.change,
      h.publication,
      h.artifacts,
    ]) {
      expect(read).toHaveBeenCalled();
      for (const [scope] of read.mock.calls) expect(scope).toStrictEqual(target);
    }
    for (const read of [h.coverage, h.findings, h.changes]) {
      expect(read.mock.invocationCallOrder.at(-1)).toBeGreaterThan(
        h.change.mock.invocationCallOrder.at(-1)!,
      );
    }
    expect(h.finding.mock.calls.map(([, key]) => key)).toEqual([first.id]);
    expect(h.change.mock.calls.map(([, key]) => key).sort()).toEqual(
      [page.id, listing.id, historic.id].sort(),
    );
    expect(h.publication).toHaveBeenCalledExactlyOnceWith(target, 0, undefined, attempt.id);
    expect(h.compare).toHaveBeenCalledWith(
      expect.objectContaining({
        panel,
        snapshot,
        attempts: [attempt],
        artifacts: [artifact],
        findingDetails: new Map([[first.id, finding]]),
        improvementDetails: new Map<string, unknown>([
          [page.id, publicChange],
          [listing.id, listingChange],
          [historic.id, historic],
        ]),
      }),
    );
    expect(h.write).not.toHaveBeenCalled();
  });

  it.each([{ panelVersion: 1 }, { ownerId: id(90) }, { panelId: id(91) }])(
    "rejects a wrong selection before reading details %#",
    async (patch) => {
      await refused({ ...input, ...patch });
      expect(h.finding).not.toHaveBeenCalled();
      expect(h.change).not.toHaveBeenCalled();
    },
  );

  it("refuses a different reviewer in the selected study before loading private detail", async () => {
    h.findings.mockResolvedValue({ findings: [{ ...first, reviewerId: id(92) }] });
    await refused();
    expect(h.finding).not.toHaveBeenCalled();
  });

  it("checks late citation-list completeness even if the panel and observed count are unchanged", async () => {
    const changed = structuredClone(snapshot);
    changed.captures[1].citationListComplete = false;
    h.coverage.mockResolvedValueOnce(snapshot).mockResolvedValue(changed);
    await refused();
  });

  it("rejects a late review withdrawal without an ID or version change", async () => {
    const latest = structuredClone(findings);
    latest[0].sourceAvailable = false;
    h.findings.mockResolvedValueOnce({ findings }).mockResolvedValue({ findings: latest });
    await refused();
  });

  it.each(["receipt", "assignment", "unchanged"])(
    "rechecks the %s when a second positive keeps the summary stable",
    async (change) => {
      const independentStatus = "independently_inspected";
      const rows = structuredClone(improvements);
      rows[0].independentStatus = independentStatus;
      h.changes.mockResolvedValue({ improvements: rows });
      const detail = {
        ...publicChange,
        independentStatus,
        assignments: [{ active: true }, { active: true }],
        inspections: [
          { isHead: true, createdAt: "2026-11-14T09:00:00Z" },
          { isHead: true, createdAt: "2026-12-03T09:00:00Z" },
        ],
      };
      let reads = 0;
      h.inspected.mockImplementation(async (_scope, key) => {
        if (key !== page.id) throw Error();
        if (++reads === 1) return structuredClone(detail);
        const updated = structuredClone(detail);
        if (change === "receipt") updated.inspections[0].isHead = false;
        if (change === "assignment") updated.assignments[0].active = false;
        return updated;
      });
      if (change === "unchanged") {
        await expect(readStudyPairs(input)).resolves.toMatchObject({ report });
      } else await refused();
      expect(reads).toBe(2);
      expect(h.inspected.mock.calls).toEqual([
        [target, page.id],
        [target, page.id],
      ]);
      expect(h.change).not.toHaveBeenCalledWith(target, page.id);
      expect(h.write).not.toHaveBeenCalled();
    },
  );

  it("rejects an improvement losing eligibility on the final read", async () => {
    const latest = structuredClone(improvements);
    latest[1].verifiedEligible = false;
    h.changes.mockResolvedValueOnce({ improvements }).mockResolvedValue({ improvements: latest });
    await refused();
  });

  it.each(["finding", "change", "artifacts", "publication"] as const)(
    "masks a lost %s read and its private error",
    async (key) => {
      h[key].mockRejectedValueOnce(Error(first.id + " " + finding.record.observation));
      await refused();
      expect(h.write).not.toHaveBeenCalled();
    },
  );

  it.each([[], [{ id: id(93) }], [attempt, attempt]])(
    "refuses an unavailable or ambiguous publication %#",
    async (...items) => {
      h.publication.mockResolvedValue({ items, total: 42 });
      await refused();
    },
  );

  it("stops issuing requests when an earlier batch exceeds its time allowance", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      h.finding.mockImplementationOnce(async () => {
        vi.setSystemTime(Date.now() + 25000);
        return finding;
      });
      await refused();
      expect(h.change).not.toHaveBeenCalled();
      expect(h.publication).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
  it("returns no partial report when the calculation cannot reconcile the evidence", async () => {
    h.compare.mockReturnValue(null);
    await refused();
  });
});
