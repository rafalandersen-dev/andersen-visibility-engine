import { beforeEach, describe, expect, it, vi } from "vitest";
import { lockedPanelDocument } from "./citation-panel-fixture";
import type { BrandRun, CaptureContext } from "./citation-panel";
import {
  citationReport,
  lockedPanelSchema,
  resolveStoredCaptures,
  type StoredCaptureAnswer,
} from "./citation-protocol";
import { citationImprovementStageInputSchema } from "./citation-record";
import { changeArtifactSchema } from "./citation-change";
import { evidenceRowSchema } from "./publication-evidence";
import { readResolvedCaptures } from "./citation-protocol.server";
import { readPublicationEvidence } from "./publication-evidence.server";
import { readChangeArtifacts } from "./citation-change.server";
import { confirmStudyBaselines } from "./study-baselines.server";

vi.mock("./citation-protocol.server", () => ({ readResolvedCaptures: vi.fn() }));
vi.mock("./publication-evidence.server", () => ({ readPublicationEvidence: vi.fn() }));
vi.mock("./citation-change.server", () => ({ readChangeArtifacts: vi.fn() }));

const id = (n: number) => "abcd0000-0000-4000-8000-" + String(n).padStart(12, "0");
const target = { ownerId: id(1), projectId: "synthetic" };
const rpc = vi.fn(async () => {
  throw Error("Unexpected RPC");
});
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
function snapshot(rows = [answer]) {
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
    brandRuns: [run],
    captures,
    reports: [report],
    erasedSlots: [],
    erasureOverflow: 0,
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
type Result = "shows_approved_content" | "does_not_show" | "inconclusive" | null;
const kinds = ["publication", "listing"] as const;
function request(
  kind: (typeof kinds)[number],
  result: Result = "shows_approved_content",
  ids = [answer.id],
) {
  const inspection = result && { observedAt, checkResult: result };
  const positive = result === "shows_approved_content";
  return citationImprovementStageInputSchema.parse({
    scope,
    expectedVersion: result ? 1 : 0,
    expectedHeadId: result ? id(8) : null,
    expectedFindingRowIds: [id(9)],
    improvement: {
      improvementId: id(10),
      findingIds: [id(11)],
      taskId: "task-1",
      change: {
        description: "Synthetic edit",
        approvedVersion: digest,
        approvedBy: target.ownerId,
        approvedAt,
      },
      destination:
        kind === "publication"
          ? { kind: "public_url", reference: url }
          : { kind: artifact.kind, reference: artifact.reference },
      baselineCaptureIds: ids,
      verification:
        positive && ids.length
          ? {
              method: "owner_inspection",
              receipt: "owner_inspection",
              verifiedAt: observedAt,
              reviewer: target.ownerId,
            }
          : null,
    },
    binding:
      kind === "publication"
        ? {
            publicationId: publication.id,
            versionHash: digest,
            assetId: publication.assetId,
            ownerInspection: inspection && { ...inspection, observedUrl: url },
          }
        : null,
    changeBinding:
      kind === "listing"
        ? {
            artifactId: artifact.id,
            artifactSha256: digest,
            receiptId: artifact.receipts[0].id,
            ownerInspection: inspection && { ...inspection, observedReference: artifact.reference },
          }
        : null,
  });
}
const confirm = (input: ReturnType<typeof request>) => confirmStudyBaselines(target, input, rpc);
const refused = (input: ReturnType<typeof request>) =>
  expect(confirm(input)).rejects.toThrow(/^citation_improvement_baseline_unresolved$/);
const studies = vi.mocked(readResolvedCaptures);
const publications = vi.mocked(readPublicationEvidence);
const changes = vi.mocked(readChangeArtifacts);

beforeEach(() => {
  vi.resetAllMocks();
  studies.mockResolvedValue(snapshot());
  publications.mockResolvedValue({ items: [publication], total: 1 });
  changes.mockResolvedValue({ artifacts: [artifact] });
});

describe("unbound improvement drafts", () => {
  function draft(ids = [answer.id]) {
    const { scope, improvement } = request("publication", null, ids);
    return citationImprovementStageInputSchema.parse({ scope, improvement });
  }

  it("allows an empty draft without fetching evidence or receipts", async () => {
    await expect(confirm(draft([]))).resolves.toBeUndefined();
    for (const read of [studies, publications, changes, rpc]) expect(read).not.toHaveBeenCalled();
  });

  it("allows a current answer before any publication or receipt is bound", async () => {
    const input = draft([answer.id.toUpperCase()]);
    await expect(confirm(input)).resolves.toBeUndefined();
    await expect(
      confirm({ ...input, binding: null, changeBinding: null }),
    ).resolves.toBeUndefined();
    expect(studies).toHaveBeenCalledWith(target, rpc);
    expect(publications).not.toHaveBeenCalled();
    expect(changes).not.toHaveBeenCalled();
  });

  it("refuses a superseded baseline, even alongside its current correction", async () => {
    const corrected = { ...answer, id: id(20), supersedesId: answer.id };
    studies.mockResolvedValue(snapshot([answer, corrected]));
    await refused(draft([answer.id, corrected.id]));
    await expect(confirm(draft([corrected.id]))).resolves.toBeUndefined();
  });

  it("rejects a valid answer from a different study version", async () => {
    const input = draft();
    input.scope.panelVersion += 1;
    await refused(input);
  });

  it("rejects a verification with no binding even when its answer is current", async () => {
    const input = request("publication", "shows_approved_content");
    expect(input.improvement.verification).not.toBeNull();
    await refused({ ...input, binding: null, changeBinding: null });
  });
});

describe.each(kinds)("server checks before a %s improvement", (kind) => {
  it.each([null, "does_not_show", "inconclusive"] as const)(
    "needs no baseline reads for %s without a positive claim",
    async (result) => {
      const input = request(kind, result, result ? [id(99)] : []);
      await expect(confirm(input)).resolves.toBeUndefined();
      for (const read of [studies, publications, changes, rpc]) expect(read).not.toHaveBeenCalled();
    },
  );

  it("rejects a positive inspection without a baseline even if verification is omitted", async () => {
    await refused(request(kind, "shows_approved_content", []));
  });

  it("confirms only the selected binding in the authenticated project without rewriting the request", async () => {
    const input = request(kind);
    const original = structuredClone(input);
    await expect(confirm(input)).resolves.toBeUndefined();
    expect(input).toStrictEqual(original);
    expect(studies).toHaveBeenCalledWith(target, rpc);
    if (kind === "publication") {
      expect(publications).toHaveBeenCalledWith(target, 0, rpc, publication.id);
      expect(changes).not.toHaveBeenCalled();
    } else {
      expect(changes).toHaveBeenCalledWith(target, rpc);
      expect(publications).not.toHaveBeenCalled();
    }
  });

  it("preserves a PostgreSQL receipt one microsecond after the baseline", async () => {
    const oneMicrosecondLater = "2031-02-07T08:05:00.000001Z";
    if (kind === "publication") {
      publications.mockResolvedValue({
        items: [
          {
            ...publication,
            finishedAt: oneMicrosecondLater,
            outcomeData: { ...publication.outcomeData!, publishedAt: oneMicrosecondLater },
          },
        ],
        total: 1,
      });
    } else {
      changes.mockResolvedValue({
        artifacts: [
          {
            ...artifact,
            receipts: [{ ...artifact.receipts[0], performedAt: oneMicrosecondLater }],
          },
        ],
      });
    }
    await expect(confirm(request(kind))).resolves.toBeUndefined();
  });

  it("rechecks a frozen request after a correction and never substitutes the new leaf", async () => {
    const pending = request(kind);
    await expect(confirm(pending)).resolves.toBeUndefined();
    const corrected = { ...answer, id: id(20), supersedesId: answer.id };
    studies.mockResolvedValue(snapshot([answer, corrected]));
    await refused(pending);
    expect(pending.improvement.baselineCaptureIds).toEqual([answer.id]);
    await expect(
      confirm(request(kind, "shows_approved_content", [corrected.id])),
    ).resolves.toBeUndefined();
  });

  it("checks all pinned answers even on an unverified initial save", async () => {
    await refused(request(kind, null, [answer.id, id(99)]));
    await expect(confirm(request(kind, null))).resolves.toBeUndefined();
  });

  it("rejects an incomplete capture or an unconfirmed study history", async () => {
    studies.mockResolvedValueOnce(snapshot([{ ...answer, status: "failed" }]));
    await refused(request(kind));
    const data = snapshot();
    studies.mockResolvedValueOnce({
      ...data,
      reports: [{ ...data.reports[0], coverageComplete: false }],
    });
    await refused(request(kind));
  });

  it("rejects absent, ambiguous and mismatched study scopes", async () => {
    const data = snapshot();
    studies.mockResolvedValueOnce({ ...data, panels: [] });
    await refused(request(kind));
    studies.mockResolvedValueOnce({
      ...data,
      panels: [panel, { ...panel, panelId: panel.panelId.toUpperCase() }],
    });
    await refused(request(kind));
    const input = request(kind);
    input.scope.client.market = "DK";
    await refused(input);
  });

  it("masks failures of either evidence read", async () => {
    studies.mockRejectedValueOnce(Error("private study failure"));
    await refused(request(kind));
    const binding = kind === "publication" ? publications : changes;
    binding.mockRejectedValueOnce(Error("private binding failure"));
    await refused(request(kind));
  });
});

describe("publication identity and chronology", () => {
  it.each([
    { id: id(40) },
    { assetId: "other" },
    { versionHash: otherDigest },
    { finishedAt: simultaneous },
    { finishedAt: before },
    { finishedAt: null, startedAt: simultaneous },
    { finishedAt: null, startedAt: before },
    { outcomeData: { ...publication.outcomeData!, publishedAt: simultaneous } },
    { outcomeData: { ...publication.outcomeData!, publishedAt: before } },
  ])("rejects a mismatched attempt or non-earlier baseline %#", async (patch) => {
    publications.mockResolvedValue({ items: [{ ...publication, ...patch }], total: 1 });
    await refused(request("publication"));
  });

  it("uses the start instant only if there is no finish, and permits absent connector time", async () => {
    publications.mockResolvedValue({
      items: [
        {
          ...publication,
          startedAt: after,
          finishedAt: null,
          outcomeData: { ...publication.outcomeData!, publishedAt: null },
        },
      ],
      total: 1,
    });
    await expect(confirm(request("publication"))).resolves.toBeUndefined();
  });

  it("refuses ambiguous results from the exact publication lookup", async () => {
    publications.mockResolvedValue({ items: [publication, publication], total: 2 });
    await refused(request("publication"));
  });
});

describe("artifact and performance receipt identity", () => {
  const receipt = artifact.receipts[0];
  it.each([
    { id: id(41) },
    { artifactSha256: otherDigest },
    { receipts: [{ ...receipt, id: id(42) }] },
    { receipts: [receipt, receipt] },
    { receipts: [{ ...receipt, current: false }] },
    { receipts: [{ ...receipt, performedAt: simultaneous }] },
    { receipts: [{ ...receipt, performedAt: before }] },
  ])(
    "rejects a mismatched artifact, ambiguous receipt or non-earlier baseline %#",
    async (patch) => {
      changes.mockResolvedValue({ artifacts: [{ ...artifact, ...patch }] });
      await refused(request("listing"));
    },
  );

  it("cannot use a receipt on a different artifact or choose between duplicate artifact identities", async () => {
    changes.mockResolvedValue({
      artifacts: [
        { ...artifact, receipts: [] },
        { ...artifact, id: id(43) },
      ],
    });
    await refused(request("listing"));
    changes.mockResolvedValue({ artifacts: [artifact, artifact] });
    await refused(request("listing"));
  });
});
