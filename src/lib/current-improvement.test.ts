import { describe, expect, it } from "vitest";
import { baselineState, currentImprovementBaseline } from "./current-improvement";
import type { CitationImprovementDetail } from "./citation-forward";
import { citationImprovementDetailSchema } from "./citation-record";
import type { BaselineSnapshot } from "./study-baselines";
import { lockedPanelDocument } from "./citation-panel-fixture";
import type { BrandRun, CaptureContext } from "./citation-panel";
import {
  citationReport,
  lockedPanelSchema,
  resolveStoredCaptures,
  type StoredCaptureAnswer,
} from "./citation-protocol";
import { changeArtifactSchema } from "./citation-change";
import { evidenceRowSchema } from "./publication-evidence";

const id = (n: number) => "abcd0000-0000-4000-8000-" + String(n).padStart(12, "0");
const target = { ownerId: id(1), projectId: "synthetic" };
const approvedAt = "2031-02-01T10:00:00Z";
const capturedAt = "2031-02-07T08:05:00Z";
const simultaneous = "2031-02-07T09:05:00+01:00";
const before = "2031-02-07T08:04:59.999Z";
const after = "2031-02-07T08:05:00.001Z";
const observedAt = "2031-02-08T12:00:00Z";
const digest = "a".repeat(64);
const otherDigest = "b".repeat(64);
const url = "https://synthetic.example/services";

const panel = lockedPanelSchema.parse(
  lockedPanelDocument({
    userId: target.ownerId,
    projectId: target.projectId,
    panelId: id(2),
    version: 2,
    client: { name: "Synthetic company", market: "SE" },
  }),
);
const scope = { panelId: panel.panelId, panelVersion: panel.version, client: panel.client };
const run: BrandRun = {
  id: id(3),
  panelId: panel.panelId,
  panelVersion: panel.version,
  approvedBy: target.ownerId,
  approvedAt,
  observationBudget: 1,
  rounds: 1,
};
const q = panel.questions[0];
const { extraInstruction, priorMessages, ...session } = panel.session;
const captureContext: CaptureContext = {
  panelId: panel.panelId,
  panelVersion: panel.version,
  brandRunId: run.id,
  slot: { questionId: q.id, round: 1 },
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
  time: { intendedSlotAt: "2031-02-07T08:00:00Z", capturedAt, delayMinutes: 5 },
  instructions: { questionText: q.text, extraInstruction, priorMessages },
  capture: { screenshotRef: "synthetic-reference", missingReason: null },
  deviationNotes: [],
};
const answer: StoredCaptureAnswer = {
  id: id(4),
  status: "complete",
  promptId: q.promptId,
  promptRevision: q.promptRevision,
  promptMarket: panel.client.market,
  captureContext,
};
function snapshot(rows = [answer]): BaselineSnapshot {
  const captures = resolveStoredCaptures(rows, [panel], [run]);
  const report = citationReport(
    panel,
    captures,
    {
      slots: [],
      excludedByVersion: {},
      coverageCompleteByVersion: {},
      consumedByRun: {},
      extraAttemptsByVersion: {},
    },
    [run],
  );
  return {
    panels: [panel],
    captures,
    reports: [report],
  };
}
const publication = evidenceRowSchema.parse({
  id: id(5),
  assetId: "asset",
  versionHash: digest,
  title: "Synthetic",
  startedAt: before,
  finishedAt: after,
  outcome: "published",
  outcomeData: {
    liveUrl: url,
    externalId: "ref",
    publishedAt: after,
    verification: "connector_response_only",
  },
  action: { id: "task-1", title: null, businessValue: null, source: null, capturedAt: approvedAt },
  stages: [],
  otherPublicationAttemptsAt: [],
  sourceCount: 0,
  knowledgeCount: 0,
  observations: [],
});
const artifact = changeArtifactSchema.parse({
  id: id(6),
  kind: "listing",
  reference: "Synthetic listing",
  artifactSha256: digest,
  fields: { name: { after: "Synthetic company" } },
  createdBy: target.ownerId,
  createdAt: approvedAt,
  approval: {
    approved: true,
    current: true,
    revision: 1,
    approverKind: "owner",
    approverId: target.ownerId,
    approvedAt,
  },
  receipts: [
    {
      id: id(7),
      current: true,
      performedBy: target.ownerId,
      performerKind: "owner",
      performedAt: after,
      recordedAt: after,
    },
  ],
});
const kinds = ["publication", "listing"] as const;
function detail(kind: (typeof kinds)[number], independent = false): CitationImprovementDetail {
  const publicUrl = kind === "publication";
  const inspection = { checkResult: "shows_approved_content", observedAt };
  return citationImprovementDetailSchema.parse({
    ...scope,
    id: id(8),
    improvementId: id(9),
    version: 1,
    actorId: target.ownerId,
    predecessorDeleted: false,
    supersedesId: null,
    createdAt: observedAt,
    scopeEnforcedAt: observedAt,
    verificationStatus: independent
      ? publicUrl
        ? "connector_receipt"
        : "receipt_recorded"
      : "owner_attested",
    independentStatus: independent ? "independently_inspected" : "none",
    verifiedEligible: true,
    verifiedAt: observedAt,
    evidenceStatus: independent ? "baseline_absent" : "baseline_recorded",
    boundFindingRowIds: [id(10)],
    record: {
      improvementId: id(9),
      findingIds: [id(11)],
      taskId: "task-1",
      change: {
        description: "Synthetic edit",
        approvedVersion: digest,
        approvedBy: target.ownerId,
        approvedAt,
      },
      destination: publicUrl
        ? { kind: "public_url", reference: url }
        : { kind: artifact.kind, reference: artifact.reference },
      baselineCaptureIds: [answer.id],
      verification: independent
        ? null
        : {
            method: "owner_inspection",
            receipt: "synthetic",
            verifiedAt: observedAt,
            reviewer: target.ownerId,
          },
    },
    publicationBinding: publicUrl
      ? {
          publicationId: publication.id,
          versionHash: digest,
          assetId: publication.assetId,
          ownerInspection: independent ? null : { ...inspection, observedUrl: url },
        }
      : null,
    changeBinding: publicUrl
      ? null
      : {
          artifactId: artifact.id,
          artifactSha256: digest,
          receiptId: artifact.receipts[0].id,
          kind: artifact.kind,
          reference: artifact.reference,
          artifactDeleted: false,
          receiptCurrent: true,
          ownerInspection: independent
            ? null
            : { ...inspection, observedReference: artifact.reference },
        },
  });
}

const live = { snapshot: snapshot(), attempts: [publication], artifacts: [artifact] };
const check = currentImprovementBaseline;
describe.each(kinds)("baseline for a %s in the current study", (kind) => {
  it("recognizes the exact owner and independent records without mixing proof sources", () => {
    expect(check(detail(kind), live)).toBe("current");
    const independent = detail(kind, true);
    independent.record.baselineCaptureIds = [answer.id.toUpperCase()];
    expect(check(independent, live)).toBe("current");
  });

  it("only needs the relevant receipt source and treats its absence as unavailable", () => {
    const row = detail(kind);
    const publicOnly = { ...live, artifacts: null };
    const listingOnly = { ...live, attempts: null };
    expect(check(row, publicOnly)).toBe(kind === "publication" ? "current" : "unavailable");
    expect(check(row, listingOnly)).toBe(kind === "listing" ? "current" : "unavailable");
  });

  it("rejects ambiguous pins even when the answer ID is spelled in two cases", () => {
    const row = detail(kind);
    row.record.baselineCaptureIds.push(answer.id.toUpperCase());
    expect(check(row, live)).toBe("unavailable");
  });

  it("cannot use a different approved version or destination from the same record", () => {
    const row = detail(kind);
    row.record.change.approvedVersion = otherDigest;
    expect(check(row, live)).toBe("stale");
    const moved = detail(kind);
    moved.record.destination.reference += "/other";
    expect(check(moved, live)).toBe("stale");
  });

  it("rejects inspection a microsecond before delivery but allows one at delivery", () => {
    const row = detail(kind, true);
    expect(check({ ...row, verifiedAt: "2031-02-07T08:05:00.000999Z" }, live)).toBe("stale");
    expect(check({ ...row, verifiedAt: after }, live)).toBe("current");
  });

  it("distinguishes no baseline from an unavailable study and a missing answer", () => {
    const row = detail(kind);
    expect(check(row, { ...live, snapshot: null })).toBe("unavailable");
    expect(check(row, { ...live, snapshot: snapshot([]) })).toBe("stale");
    row.record.baselineCaptureIds = [];
    row.record.verification = null;
    row.evidenceStatus = "baseline_absent";
    row.verifiedEligible = false;
    row.verifiedAt = null;
    expect(check(row, live)).toBe("none");
  });

  it("never swaps in a correction, even when the previous answer remains in history", () => {
    const row = detail(kind);
    const corrected = { ...answer, id: id(20), supersedesId: answer.id };
    const latest = { ...live, snapshot: snapshot([answer, corrected]) };
    expect(check(row, latest)).toBe("stale");
    expect(row.record.baselineCaptureIds).toEqual([answer.id]);
    row.record.baselineCaptureIds = [corrected.id];
    expect(check(row, latest)).toBe("current");
    row.record.baselineCaptureIds.push(answer.id);
    expect(check(row, latest)).toBe("stale");
  });

  it("does not accept an answer from a different version of the same panel", () => {
    const version = panel.version + 1;
    const later = { ...panel, version };
    const empty = { ...snapshot([]).reports[0], panelVersion: version };
    const both = {
      ...live.snapshot,
      panels: [panel, later],
      reports: [...live.snapshot.reports, empty],
    };
    expect(check({ ...detail(kind), panelVersion: version }, { ...live, snapshot: both })).toBe(
      "stale",
    );
  });

  it("withholds the result for incomplete or ambiguous history", () => {
    const row = detail(kind);
    const report = live.snapshot.reports[0];
    for (const reports of [[{ ...report, coverageComplete: false }], [report, report]]) {
      expect(check(row, { ...live, snapshot: { ...live.snapshot, reports } })).toBe("unavailable");
    }
  });

  it("requires the answer to precede the live verification instant even for independent proof", () => {
    for (const verifiedAt of [simultaneous, before]) {
      const row = { ...detail(kind, true), verifiedAt };
      expect(check(row, live)).toBe("stale");
    }
  });

  it("does not infer a delivery from an unbound record", () => {
    const row = { ...detail(kind), publicationBinding: null, changeBinding: null };
    expect(check(row, live)).toBe("unavailable");
  });
});

describe("the exact public delivery", () => {
  const row = detail("publication");
  it("refuses a missing or ambiguous attempt even if another attempt has the same URL", () => {
    for (const attempts of [[], [{ ...publication, id: id(21) }], [publication, publication]]) {
      expect(check(row, { ...live, attempts })).toBe("unavailable");
    }
  });

  it.each([
    { versionHash: otherDigest },
    { assetId: "unrelated" },
    { action: { ...publication.action!, id: "another-task" } },
    { finishedAt: simultaneous },
    { finishedAt: null, startedAt: before },
    { outcomeData: { ...publication.outcomeData!, publishedAt: before } },
    { outcomeData: { ...publication.outcomeData!, publishedAt: simultaneous } },
  ])("excludes changed versions, tasks and late answers %#", (patch) => {
    expect(check(row, { ...live, attempts: [{ ...publication, ...patch }] })).toBe("stale");
  });
});

describe("the exact performed change", () => {
  const row = detail("listing");
  const receipt = artifact.receipts[0];
  it("requires a unique artifact and a unique receipt within it", () => {
    const other = { ...artifact, id: id(22) };
    for (const artifacts of [
      [],
      [other],
      [artifact, artifact],
      [{ ...artifact, receipts: [] }, other],
      [{ ...artifact, receipts: [receipt, receipt] }],
    ]) {
      expect(check(row, { ...live, artifacts })).toBe("unavailable");
    }
  });

  it.each([
    { artifactSha256: otherDigest },
    { approval: null },
    { approval: { ...artifact.approval!, current: false } },
    { approval: { ...artifact.approval!, approved: false } },
    { receipts: [{ ...receipt, current: false }] },
    { receipts: [{ ...receipt, performedAt: simultaneous }] },
    { receipts: [{ ...receipt, performedAt: before }] },
  ])("excludes changed artifacts, stale approvals or receipts and late answers %#", (patch) => {
    expect(check(row, { ...live, artifacts: [{ ...artifact, ...patch }] })).toBe("stale");
  });
});

describe("membership of the pinned answers", () => {
  const a = id(910);
  const b = id(911);
  it("does not substitute the next revision of an answer", () => {
    expect(baselineState([a, b], [{ id: a }, { id: id(912) }])).toBe("stale");
  });
  it("rejects normalized duplicate or malformed identifiers on either side", () => {
    expect(baselineState([a, b], [{ id: a }, { id: a.toUpperCase() }])).toBe("unavailable");
    expect(baselineState([a, a.toUpperCase()], [{ id: a }])).toBe("unavailable");
    expect(baselineState([a], [{ id: "not-a-uuid" }])).toBe("unavailable");
    expect(baselineState([""], [])).toBe("unavailable");
  });
  it("withholds the result while the study cannot be checked", () => {
    expect(baselineState([a], null)).toBe("unavailable");
  });
  it("preserves the absence of an observation", () => {
    expect(baselineState([], null)).toBe("none");
    expect(baselineState([], [{ id: a }])).toBe("none");
  });
  it("recognizes UUID spelling only, without modifying the inputs", () => {
    const pinned = Object.freeze([b.toUpperCase(), a]);
    expect(baselineState(pinned, [{ id: a.toUpperCase() }, { id: b }])).toBe("current");
    expect(pinned).toEqual([b.toUpperCase(), a]);
  });
});
