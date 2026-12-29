import { describe, expect, it } from "vitest";
import { lockedPanelDocument } from "./citation-panel-fixture";
import {
  citationReport,
  lockedPanelSchema,
  resolveStoredCaptures,
  type StoredCaptureAnswer,
} from "./citation-protocol";
import {
  citationFindingDetailSchema,
  citationFindingSummarySchema,
  citationImprovementDetailSchema,
  citationImprovementSummarySchema,
  type CitationPanelScope,
} from "./citation-record";
import { changeArtifactSchema } from "./citation-change";
import { evidenceRowSchema } from "./publication-evidence";
import { captureContextSchema } from "./citation-panel";
import { roundStart, studyPairs } from "./study-pairs";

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
const at = (round: number) => panel.schedule!.slots[round - 1].intendedAt;
function capture(round: number): StoredCaptureAnswer {
  const capturedAt = at(round);
  return {
    id: id(30 + round),
    promptId: q.promptId,
    promptRevision: q.promptRevision,
    promptMarket: panel.client.market,
    status: "complete",
    captureContext: {
      panelId: panel.panelId,
      panelVersion: panel.version,
      slot: { questionId: q.id, round },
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
  };
}

function finding(round: number, ownCited: boolean) {
  const instant = at(round).replace("T08:", "T10:");
  const summary = citationFindingSummarySchema.parse({
    ...scope,
    id: id(10 + round),
    findingId: id(20 + round),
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
      evidence: [{ kind: "answer", id: capture(round).id }],
      entityMatch: "confirmed",
      capture: { answerComplete: true, citationsComplete: true },
      observation: "Synthetic inspection of the saved answer.",
      hypothesis: null,
      competitorCited: null,
      ownCited,
      recommendation: null,
      support: [],
      accuracy: [],
      priority: { harm: "low", relevance: "low", fixability: "low" },
      review: { reviewer: owner, reviewedAt: instant },
      secondReview: null,
      linkedTaskId: null,
    },
  });
  return { summary, detail };
}

const approvedAt = "2026-11-10T10:00:00Z";
const before = "2026-11-11T09:00:00Z";
const after = "2026-11-11T09:01:00Z";
const digest = "a".repeat(64);
const url = "https://synthetic.example/services";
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
  artifactSha256: "b".repeat(64),
  fields: { name: { after: "Synthetic company" } },
  createdBy: owner,
  createdAt: approvedAt,
  approval: {
    approved: true,
    current: true,
    revision: 1,
    approverKind: "owner",
    approverId: owner,
    approvedAt,
  },
  receipts: [
    {
      id: id(7),
      current: true,
      performedBy: owner,
      performerKind: "owner",
      performedAt: after,
      recordedAt: after,
    },
  ],
});
function improvement(kind: "page" | "listing", verifiedAt: string) {
  const page = kind === "page";
  const pinned = finding(1, false).summary;
  const summary = citationImprovementSummarySchema.parse({
    ...scope,
    id: id(page ? 40 : 41),
    improvementId: id(page ? 50 : 51),
    version: 1,
    actorId: owner,
    predecessorDeleted: false,
    supersedesId: null,
    createdAt: verifiedAt,
    scopeEnforcedAt: verifiedAt,
    verificationStatus: "owner_attested",
    independentStatus: "none",
    verifiedEligible: true,
    verifiedAt,
    evidenceStatus: "baseline_recorded",
  });
  const inspected = { checkResult: "shows_approved_content", observedAt: verifiedAt };
  const detail = citationImprovementDetailSchema.parse({
    ...summary,
    boundFindingRowIds: [pinned.id],
    record: {
      improvementId: summary.improvementId,
      findingIds: [pinned.findingId],
      taskId: page ? "task-1" : "task-2",
      change: {
        description: page ? "Revise service page." : "Correct listing name.",
        approvedVersion: page ? publication.versionHash : artifact.artifactSha256,
        approvedBy: owner,
        approvedAt,
      },
      destination: page
        ? { kind: "public_url", reference: url }
        : { kind: artifact.kind, reference: artifact.reference },
      baselineCaptureIds: [capture(1).id],
      verification: {
        method: "owner_inspection",
        receipt: "synthetic inspection",
        verifiedAt,
        reviewer: owner,
      },
    },
    publicationBinding: page
      ? {
          publicationId: publication.id,
          assetId: publication.assetId,
          versionHash: publication.versionHash,
          ownerInspection: { ...inspected, observedUrl: url },
        }
      : null,
    changeBinding: page
      ? null
      : {
          artifactId: artifact.id,
          artifactSha256: artifact.artifactSha256,
          receiptId: artifact.receipts[0].id,
          kind: artifact.kind,
          reference: artifact.reference,
          artifactDeleted: false,
          receiptCurrent: true,
          ownerInspection: { ...inspected, observedReference: artifact.reference },
        },
  });
  return { summary, detail };
}

/** A sparse four-week grid. Two distinct destinations improve the same reviewed finding. */
export function pairedStudyFixture({
  followUpRound = 4,
  listingVerifiedAt = "2026-11-13T10:00:00Z",
  followUpStatus = "complete",
}: {
  followUpRound?: 2 | 3 | 4;
  listingVerifiedAt?: string;
  followUpStatus?: StoredCaptureAnswer["status"];
} = {}) {
  const captures = resolveStoredCaptures(
    [capture(1), { ...capture(followUpRound), status: followUpStatus }],
    [panel],
    [],
  ).map((row) => ({ ...row, citationListComplete: row.outcome === "complete" }));
  const report = citationReport(panel, captures, {
    slots: [],
    excludedByVersion: {},
    coverageCompleteByVersion: {},
    consumedByRun: {},
    extraAttemptsByVersion: {},
  });
  const findings = [finding(1, false), finding(followUpRound, true)];
  const changes = [
    improvement("page", "2026-11-12T10:00:00Z"),
    improvement("listing", listingVerifiedAt),
  ];
  return structuredClone({
    panel,
    snapshot: { panels: [panel], captures, erasedSlots: [], reports: [report] },
    attempts: [publication],
    artifacts: [artifact],
    findings: findings.map((r) => r.summary),
    findingDetails: new Map(findings.map((r) => [r.summary.id, r.detail])),
    improvements: changes.map((r) => r.summary),
    improvementDetails: new Map(changes.map((r) => [r.summary.id, r.detail])),
  });
}

describe("reviewed first and fourth weekly observations", () => {
  it("cannot use an internally consistent review from a different owner", () => {
    const input = pairedStudyFixture();
    const row = input.findings[1];
    const d = input.findingDetails.get(row.id)!;
    if (!d.recordValid) throw Error();
    row.actorId = row.reviewerId = d.actorId = d.reviewerId = d.record.review.reviewer = id(912);
    expect(studyPairs(input)).toBeNull();
  });
  it("does not accept an unrelated copy of the panel definition", () => {
    const input = pairedStudyFixture();
    const changed = structuredClone(input.panel);
    changed.questions[0].text = "Another question";
    expect(studyPairs({ ...input, panel: changed })).toBeNull();
  });
  it("never counts a revoked or challenged change", () => {
    const input = pairedStudyFixture();
    input.improvements[1].independentStatus = "disputed";
    expect(studyPairs(input)?.pairs).toEqual([]);
  });
  it("keeps reports free of contributor identifiers, source text and raw URLs", () => {
    const input = pairedStudyFixture();
    const report = JSON.stringify(studyPairs(input));
    expect(report).toContain("XX-D01");
    for (const text of [owner, url, "Synthetic inspection", panel.client.name, "abcd0000"])
      expect(report).not.toContain(text);
  });
  it("reports the one comparable question and all nine missing pairs without filling the other slots", () => {
    const report = studyPairs(pairedStudyFixture());
    expect(report?.pairs).toStrictEqual([
      {
        questionId: q.id,
        baseline: false,
        followUp: true,
        elapsedMs: 21 * 86400000,
      },
    ]);
    expect(report?.missing.map((r) => r.questionId).sort()).toEqual(
      panel.questions
        .slice(1)
        .map((row) => row.id)
        .sort(),
    );
    expect(report?.accounted).toBe(2);
    expect(report?.verifiedChanges).toBe(2);
  });

  it.each([2, 3] as const)(
    "never substitutes a complete reviewed week %i for week four",
    (followUpRound) => {
      const report = studyPairs(pairedStudyFixture({ followUpRound }));
      expect(report?.pairs).toEqual([]);
      expect(report?.missing).toHaveLength(10);
      expect(report?.accounted).toBe(2);
    },
  );

  it.each(["truncated", "failed"] as const)(
    "accounts for a %s answer without counting a pair",
    (followUpStatus) => {
      const report = studyPairs(pairedStudyFixture({ followUpStatus }));
      expect(report?.pairs).toEqual([]);
      expect(report?.accounted).toBe(2);
    },
  );

  it.each([1, 4])("does not accept an incomplete original citation list from week %i", (round) => {
    const input = pairedStudyFixture();
    input.snapshot.captures.find((row) => row.slot?.round === round)!.citationListComplete = false;
    expect(studyPairs(input)?.pairs).toEqual([]);
  });

  it("does not infer a verdict from one finding covering several answers", () => {
    const input = pairedStudyFixture();
    const followUp = input.findingDetails.get(input.findings[1].id)!;
    if (!followUp.recordValid) throw Error("Invalid synthetic review");
    followUp.record.evidence.push({ kind: "answer", id: capture(1).id });
    expect(studyPairs(input)?.pairs).toEqual([]);
  });

  it("does not silently rebind a pinned finding when a newer revision has the same verdict", () => {
    const input = pairedStudyFixture();
    const prior = input.findings[0];
    const newer = {
      ...prior,
      id: id(60),
      version: 2,
      supersedesId: prior.id,
      createdAt: "2026-11-18T10:00:00Z",
    };
    input.findings.push(newer);
    input.findingDetails.set(
      newer.id,
      citationFindingDetailSchema.parse({ ...input.findingDetails.get(prior.id), ...newer }),
    );
    expect(studyPairs(input)?.pairs).toEqual([]);
  });

  it("rejects a stale baseline pin even when the answer now has a valid replacement", () => {
    const input = pairedStudyFixture();
    const original = { ...capture(1), id: id(80) };
    const corrected = { ...capture(1), supersedesId: original.id };
    input.snapshot.captures = resolveStoredCaptures(
      [original, corrected, capture(4)],
      [panel],
      [],
    ).map((row) => ({ ...row, citationListComplete: row.outcome === "complete" }));
    expect(studyPairs(input)?.pairs).toHaveLength(1);
    input.improvementDetails.get(input.improvements[1].id)!.record.baselineCaptureIds = [
      original.id,
    ];
    const report = studyPairs(input);
    expect(report?.pairs).toEqual([]);
    expect(report?.verifiedChanges).toBe(1);
  });

  it("does not count the same task twice", () => {
    const input = pairedStudyFixture();
    input.improvementDetails.get(input.improvements[1].id)!.record.taskId = "task-1";
    const report = studyPairs(input);
    expect(report?.pairs).toEqual([]);
    expect(report?.verifiedChanges).toBe(1);
  });

  it("excludes a withdrawn listing approval despite the original positive inspection", () => {
    const input = pairedStudyFixture();
    input.artifacts[0].approval!.current = false;
    const report = studyPairs(input);
    expect(report?.pairs).toEqual([]);
    expect(report?.verifiedChanges).toBe(1);
  });

  it.each([at(4), "2026-11-23T08:00:00.000001Z"])(
    "requires the second verification strictly before the answer, excluding %s",
    (listingVerifiedAt) => {
      expect(studyPairs(pairedStudyFixture({ listingVerifiedAt }))?.pairs).toEqual([]);
    },
  );

  it("accepts a second verification one microsecond before the follow-up", () => {
    const report = studyPairs(
      pairedStudyFixture({ listingVerifiedAt: "2026-11-23T07:59:59.999999Z" }),
    );
    expect(report?.pairs).toHaveLength(1);
  });

  function delayedWeekFour(earlier?: StoredCaptureAnswer["status"]) {
    const input = pairedStudyFixture({ listingVerifiedAt: "2026-11-23T08:05:00Z" });
    const observation = (index: number, minutes: number, status: StoredCaptureAnswer["status"]) => {
      const row = capture(4);
      const context = captureContextSchema.parse(row.captureContext);
      const question = panel.questions[index];
      context.slot.questionId = question.id;
      context.instructions.questionText = question.text;
      context.time.capturedAt = new Date(Date.parse(at(4)) + minutes * 60000).toISOString();
      context.time.delayMinutes = minutes;
      return {
        ...row,
        id: index === 0 ? row.id : id(90),
        promptId: question.promptId,
        promptRevision: question.promptRevision,
        status,
        captureContext: context,
      };
    };
    // Place the earlier observation last to prevent array order deciding the start.
    const rows = [capture(1), observation(0, 10, "complete")];
    if (earlier) rows.push(observation(1, 2, earlier));
    const captures = resolveStoredCaptures(rows, [panel], []).map((row) => ({
      ...row,
      citationListComplete: row.outcome === "complete",
    }));
    const totals = citationReport(panel, captures, {
      slots: [],
      excludedByVersion: {},
      coverageCompleteByVersion: {},
      consumedByRun: {},
      extraAttemptsByVersion: {},
    });
    input.snapshot.captures = captures;
    input.snapshot.reports = [totals];
    return studyPairs(input);
  }

  it("accepts proof after the planned start but strictly before actual week four collection", () => {
    const report = delayedWeekFour();
    expect(report?.pairs).toStrictEqual([
      {
        questionId: q.id,
        baseline: false,
        followUp: true,
        elapsedMs: 21 * 86400000 + 10 * 60000,
      },
    ]);
    expect(report?.verifiedChanges).toBe(2);
  });

  it.each(["complete", "truncated"] as const)(
    "a prior %s attempt on another question already started the delayed fourth week",
    (status) => {
      const report = delayedWeekFour(status);
      expect(report?.accounted).toBe(3);
      expect(report?.pairs).toEqual([]);
      expect(report?.verifiedChanges).toBe(1);
    },
  );

  it("a withdrawn approval removes a verification but cannot undo the actual publication date", () => {
    const input = pairedStudyFixture();
    const old = improvement("page", "2026-11-09T10:00:00Z");
    const approval = "2026-11-01T10:00:00Z";
    const delivered = "2026-11-02T07:59:00Z";
    const earlier = evidenceRowSchema.parse({
      ...publication,
      id: id(82),
      assetId: "earlier-page",
      versionHash: "c".repeat(64),
      action: { ...publication.action, id: "task-3", capturedAt: approval },
      startedAt: "2026-11-02T07:58:00Z",
      finishedAt: delivered,
      outcomeData: {
        ...publication.outcomeData,
        liveUrl: "https://synthetic.example/earlier",
        publishedAt: delivered,
      },
    });
    const summary = citationImprovementSummarySchema.parse({
      ...old.summary,
      id: id(83),
      improvementId: id(84),
      verificationStatus: "unverified",
      verifiedEligible: false,
      verifiedAt: null,
      evidenceStatus: "baseline_absent",
    });
    const detail = citationImprovementDetailSchema.parse({
      ...old.detail,
      ...summary,
      record: {
        ...old.detail.record,
        improvementId: summary.improvementId,
        taskId: earlier.action!.id,
        change: {
          ...old.detail.record.change,
          approvedVersion: earlier.versionHash,
          approvedAt: approval,
        },
        destination: { kind: "public_url", reference: earlier.outcomeData!.liveUrl },
        verification: null,
        baselineCaptureIds: [],
      },
      publicationBinding: {
        publicationId: earlier.id,
        assetId: earlier.assetId,
        versionHash: earlier.versionHash,
        ownerInspection: null,
      },
    });
    input.improvements.push(summary);
    input.improvementDetails.set(summary.id, detail);
    input.attempts.push(earlier);
    const report = studyPairs(input);
    expect(report?.verifiedChanges).toBe(2);
    expect(report?.pairs).toEqual([]);
    expect(report?.missing).toContainEqual({ questionId: q.id, reason: "baseline_after_change" });
    // An equally unverified but later delivery cannot invalidate the pre-change baseline.
    earlier.startedAt = "2026-11-02T08:01:00Z";
    earlier.finishedAt = earlier.outcomeData!.publishedAt = "2026-11-02T08:02:00Z";
    expect(studyPairs(input)?.pairs).toHaveLength(1);
  });

  it("does not bypass standing dissent by revising an unpinned follow-up review", () => {
    const input = pairedStudyFixture();
    const prior = input.findings[1];
    const old = input.findingDetails.get(prior.id)!;
    if (!old.recordValid) throw Error("Invalid synthetic review");
    const revisedAt = "2026-11-23T11:00:00Z";
    const current = citationFindingSummarySchema.parse({
      ...prior,
      version: 2,
      id: id(85),
      supersedesId: prior.id,
      createdAt: revisedAt,
      scopeEnforcedAt: revisedAt,
    });
    const detail = citationFindingDetailSchema.parse({
      ...old,
      ...current,
      record: { ...old.record, review: { reviewer: owner, reviewedAt: revisedAt } },
    });
    input.findings.push(current);
    // The owner list retains previous reviews. Only eligible heads have loaded details.
    input.findingDetails.delete(prior.id);
    input.findingDetails.set(current.id, detail);
    prior.reviewStatus = "independent_dissent";
    expect(studyPairs(input)?.pairs).toEqual([]);
    prior.reviewStatus = "owner_only";
    expect(studyPairs(input)?.pairs).toHaveLength(1);
  });

  it("withholds the report for ambiguous or incomplete grid history", () => {
    const ambiguous = pairedStudyFixture();
    ambiguous.snapshot.reports.push(ambiguous.snapshot.reports[0]);
    expect(studyPairs(ambiguous)).toBeNull();
    const incomplete = pairedStudyFixture();
    incomplete.snapshot.reports[0].coverageComplete = false;
    expect(studyPairs(incomplete)).toBeNull();
  });

  it("withholds the report if an eligible human review cannot be read", () => {
    const input = pairedStudyFixture();
    input.findingDetails.delete(input.findings[1].id);
    expect(studyPairs(input)).toBeNull();
  });
});

describe("when the follow-up round started", () => {
  const planned = "2026-11-23T08:00:00Z";
  const early = "2026-11-23T07:59:59.999999Z";
  const late = "2026-11-23T09:00:00.000001+01:00";
  it("uses the first actual attempt despite different offsets and sub-millisecond timing", () => {
    expect(roundStart(planned, [late, early], false)).toBe(early);
    expect(roundStart(planned, [late], false)).toBe(late);
  });
  it("keeps the planned time as a conservative candidate when the history has gaps", () => {
    expect(roundStart(planned, [], false)).toBe(planned);
    expect(roundStart(planned, [late], true)).toBe(planned);
    expect(roundStart(planned, [late, null], false)).toBe(planned);
    expect(roundStart(planned, ["unknown", early], false)).toBe(early);
    expect(roundStart(planned, [early], true)).toBe(early);
  });
  it("refuses an invalid schedule even if all observations look usable", () => {
    expect(roundStart("not a timestamp", [late], false)).toBeNull();
  });
});
