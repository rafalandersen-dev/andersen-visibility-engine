import type { z } from "zod";
import { beforeChange, currentStudyBaselines, type BaselineSnapshot } from "./study-baselines";
import { currentImprovementBaseline, type StudyEvidence } from "./current-improvement";
import { studyReviews, reviewHeads } from "./study-citation-review";
import { discoveryRounds } from "./discovery-rounds";
import {
  approvalCovers,
  comparablePairs,
  type PanelProtocol,
  type ScopedCapture,
} from "./citation-panel";
import { lockedPanelSchema, type ErasedSlot } from "./citation-protocol";
import { countDistinctSubstantiveChanges, liveVerifiedAt } from "./citation-finding";

import {
  readinessByStudy,
  currentImprovementHeads,
  type CitationImprovementDetail,
} from "./citation-forward";
import {
  citationFindingDetailSchema,
  citationImprovementDetailSchema,
  type CitationFindingSummary,
  type CitationImprovementSummary,
} from "./citation-record";
import { canonicalUuid as canon, PG_UUID_RE } from "./pg-uuid";

export function roundStart(
  planned: string,
  observations: readonly (string | null)[],
  erased: boolean,
): string | null {
  const valid = (time: string | null): time is string =>
    typeof time === "string" && approvalCovers(time, time);
  if (!valid(planned) || !Array.isArray(observations)) return null;
  const known = observations.filter(valid);
  // A gap can hide the actual first attempt. Keep the planned time as a conservative candidate.
  const candidates =
    erased !== false || known.length === 0 || known.length !== observations.length
      ? [planned, ...known]
      : known;
  let earliest = candidates[0];
  for (const time of candidates.slice(1)) {
    const before = approvalCovers(time, earliest);
    const after = approvalCovers(earliest, time);
    if (!before && !after) return null;
    if (before && !after) earliest = time;
  }
  return earliest;
}

type Source = Omit<StudyEvidence, "snapshot"> & {
  panel: PanelProtocol;
  snapshot: (BaselineSnapshot & { erasedSlots: readonly ErasedSlot[] }) | null;
  findings: readonly CitationFindingSummary[];
  findingDetails: ReadonlyMap<string, z.infer<typeof citationFindingDetailSchema>>;
  improvements: readonly CitationImprovementSummary[];
  improvementDetails: ReadonlyMap<string, CitationImprovementDetail>;
};
function index<T extends { id: string }>(records: ReadonlyMap<string, T>) {
  const byId = new Map<string, T>();
  for (const [key, value] of records) {
    const id = canon(key);
    if (!PG_UUID_RE.test(id) || byId.has(id) || canon(value.id) !== id) return null;
    byId.set(id, value);
  }
  return byId;
}

// A live owner attestation can predate the independent inspection. Only credit
// a current inspection that was already recorded when the last round began.
function independentlyInspected(
  d: CitationImprovementDetail,
  owner: string,
  delivered: readonly string[],
  week4: string,
): boolean | null {
  if (
    d.independentStatus !== "independently_inspected" ||
    !d.inspections?.length ||
    !d.assignments?.length ||
    d.dissent?.length !== 0 ||
    !delivered.length
  )
    return false;
  const assignments = new Map<string, string | null>();
  for (const a of d.assignments) {
    if (!a.active || !a.effective || a.revokedAt !== null) continue;
    const user = canon(a.inspectorId);
    if (assignments.has(user)) return false;
    const current = a.currentGrantAt;
    assignments.set(user, current && approvalCovers(a.grantedAt, current) ? current : null);
  }
  const receipts = new Set<string>();
  const reviewers = new Set<string>();
  let confirmed = false;
  let unknown = false;
  for (const receipt of d.inspections) {
    const id = canon(receipt.id);
    if (receipts.has(id)) return false;
    receipts.add(id);
    if (!receipt.isHead) continue;
    const user = canon(receipt.inspectorId);
    if (reviewers.has(user)) return false;
    reviewers.add(user);
    if (!receipt.effective) continue;
    if (receipt.checkResult === "does_not_show") return false;
    const grantedAt = assignments.get(user);
    const observed = receipt.observedAt;
    if (
      receipt.ineffectiveReason === null &&
      receipt.checkResult === "shows_approved_content" &&
      user !== owner &&
      grantedAt !== undefined &&
      observed &&
      approvalCovers(d.record.change.approvedAt, observed) &&
      delivered.every((at) => approvalCovers(at, observed)) &&
      approvalCovers(observed, receipt.createdAt) &&
      beforeChange(receipt.createdAt, week4)
    ) {
      if (grantedAt === null) unknown = true;
      else if (approvalCovers(grantedAt, observed)) confirmed = true;
    }
  }
  return confirmed || (unknown ? null : false);
}

/** A descriptive report, never a statement that a pilot is complete. A null
 * result means the evidence could not be reconciled. The caller must supply
 * one owner's current project reads, including every relevant finding. */
export function studyPairs(source: Source) {
  try {
    return compare(source);
  } catch {
    // Refuse inconsistent references. No error containing a private ID should
    // be interpolated into the view.
    return null;
  }
}
function compare(source: Source) {
  const {
    panel,
    snapshot,
    attempts,
    artifacts,
    findings,
    findingDetails,
    improvements,
    improvementDetails,
  } = source;
  if (!snapshot || !panel.schedule || panel.kind !== "discovery" || !panel.approval) return null;
  const scope = { panelId: panel.panelId, panelVersion: panel.version, client: panel.client };
  const here = (r: { panelId: string; panelVersion: number }) =>
    canon(r.panelId) === canon(panel.panelId) && r.panelVersion === panel.version;
  const same = (r: typeof scope) =>
    here(r) && r.client.name === panel.client.name && r.client.market === panel.client.market;
  const stored = snapshot.panels.filter(
    (p) => canon(p.panelId) === canon(panel.panelId) && p.version === panel.version,
  );
  if (
    stored.length !== 1 ||
    JSON.stringify(lockedPanelSchema.parse(stored[0])) !==
      JSON.stringify(lockedPanelSchema.parse(panel))
  )
    return null;
  const reports = snapshot.reports.filter(here);
  if (reports.length !== 1) return null;
  const rounds = discoveryRounds(panel, reports[0], snapshot.captures, snapshot.erasedSlots);
  const complete = currentStudyBaselines(scope, snapshot);
  if (!rounds || !complete) return null;
  const inputs = index(findingDetails),
    changes = index(improvementDetails);
  if (!inputs || !changes) return null;
  const owner = canon(panel.approval.approvedBy);
  // Check scope before projecting any per-answer judgment. Otherwise
  // a review by another owner could affect unpinned follow-up questions.
  if (
    findings.some(
      (row) => same(row) && (canon(row.actorId) !== owner || canon(row.reviewerId) !== owner),
    ) ||
    improvements.some((row) => same(row) && canon(row.actorId) !== owner)
  )
    return null;
  const planned = panel.schedule.slots.find((s) => s.round === 4)?.intendedAt;
  const day4 =
    planned &&
    roundStart(
      planned,
      snapshot.captures
        .filter((c) => here(c) && c.slot?.round === 4)
        .map((c) => c.captureContext?.time.capturedAt ?? null),
      rounds.some((r) => r.round === 4 && r.erased > 0),
    );
  const review = studyReviews(scope, findings, inputs);
  if (!day4) return null;

  const observations: ScopedCapture[] = [];
  const excluded = new Map<string, string>();
  for (const c of snapshot.captures) {
    if (!here(c) || !c.slot || c.outcome !== "complete") continue;
    const time = c.captureContext?.time.capturedAt;
    if (!time || !complete.some((r) => canon(r.id) === canon(c.answerId))) return null;
    const reviewed = review(c);
    if (reviewed.state === "unavailable") return null;
    const eligible = reviewed.state === "reviewed";
    if (!eligible) excluded.set(c.slot.round + "." + c.slot.questionId, reviewed.state);
    observations.push({
      ...scope,
      captureId: c.answerId,
      capturedAt: time,
      questionId: c.slot.questionId,
      round: c.slot.round,
      outcome: "complete",
      citationsComplete: eligible,
      ownCitation: eligible ? reviewed.ownCitation : null,
      mention: null,
      recommended: null,
    });
  }
  const eligibleFindings = reviewHeads(findings, scope);
  const headIds = new Map<string, CitationFindingSummary>();
  for (const r of eligibleFindings) {
    const d = inputs.get(canon(r.id));
    if (!d || !d.recordValid || d.evidenceErased) continue;
    if (
      d.record.evidence.some(
        (e) => e.kind === "answer" && !complete.some((c) => canon(c.id) === canon(e.id)),
      )
    )
      continue;
    headIds.set(canon(r.id), r);
  }
  const changesToCompare: CitationImprovementDetail[] = [];
  const deliveryTimes: string[] = [];
  const deliveriesById = new Map<string, string[]>();
  let missingWindow = false;
  const inspected = new Set<CitationImprovementDetail["record"]>();
  const ids = new Set<string>(),
    versions = new Set<string>();
  for (const s of improvements) {
    const id = canon(s.id),
      v = canon(s.improvementId) + "@" + s.version;
    if (ids.has(id) || versions.has(v)) return null;
    ids.add(id);
    versions.add(v);
    if (!same(s) || !s.scopeEnforcedAt) continue;
    // Losing an approval, replacing an improvement or withdrawing a review
    // cannot move the first actual delivery to a later date.
    const d = changes.get(id);
    if (
      !d ||
      !same(d) ||
      canon(d.actorId) !== owner ||
      canon(d.improvementId) !== canon(s.improvementId) ||
      d.version !== s.version
    )
      return null;
    const start = deliveryTimes.length;
    const pub = d.publicationBinding,
      change = d.changeBinding;
    if (pub && change) return null;
    if (pub) {
      const deliveries = attempts?.filter((a) => canon(a.id) === canon(pub.publicationId));
      if (deliveries?.length !== 1) return null;
      const match = deliveries[0];
      if (match.outcome === "published") {
        deliveryTimes.push(match.finishedAt ?? match.startedAt);
        if (match.outcomeData?.publishedAt) deliveryTimes.push(match.outcomeData.publishedAt);
      }
    } else if (change) {
      const receipts = artifacts
        ?.filter((a) => canon(a.id) === canon(change.artifactId))
        .flatMap((a) => a.receipts.filter((r) => canon(r.id) === canon(change.receiptId)));
      if (receipts?.length !== 1) return null;
      deliveryTimes.push(receipts[0].performedAt);
    }
    deliveriesById.set(id, deliveryTimes.slice(start));
  }
  for (const s of currentImprovementHeads(improvements)) {
    if (
      !same(s) ||
      !s.scopeEnforcedAt ||
      canon(s.actorId) !== owner ||
      s.verifiedEligible !== true ||
      s.independentStatus === "disputed"
    )
      continue;
    const parsed = citationImprovementDetailSchema.safeParse(changes.get(canon(s.id)));
    if (!parsed.success) return null;
    const d = parsed.data;
    const study = readinessByStudy([s], new Map([[s.id, d]]), () =>
      currentImprovementBaseline(d, { attempts, artifacts, snapshot }),
    )?.[0];
    if (!study || study.counts.incomplete) return null;
    if (study.counts.distinctVerified !== 1) continue;
    if (
      d.verifiedAt !== s.verifiedAt ||
      d.actorId !== s.actorId ||
      d.independentStatus !== s.independentStatus
    )
      return null;
    const pinned = d.boundFindingRowIds.map((id) => headIds.get(canon(id)));
    const refs = new Set(d.record.findingIds.map(canon));
    if (
      !refs.size ||
      pinned.length !== refs.size ||
      pinned.some((row) => !row || !refs.has(canon(row.findingId))) ||
      new Set(pinned.map((r) => canon(r!.findingId))).size !== refs.size
    )
      continue;
    const at = liveVerifiedAt(d);
    if (!at || !beforeChange(at, day4)) continue;
    changesToCompare.push(d);
    const proof = independentlyInspected(d, owner, deliveriesById.get(canon(d.id)) ?? [], day4);
    if (proof === null) missingWindow = true;
    if (proof) inspected.add(d.record);
  }
  const result = comparablePairs(
    panel,
    {
      captures: observations,
      findings: [...headIds.values()].map((r) => ({ ...scope, findingId: r.findingId })),
      improvements: changesToCompare,
    },
    { baseline: 1, followUp: 4 },
  );
  const missing = result.missing.map(({ questionId, reason }) => {
    const verdict =
      reason === "baseline_not_eligible"
        ? excluded.get("1." + questionId)
        : reason === "follow_up_not_eligible"
          ? excluded.get("4." + questionId)
          : undefined;
    return { questionId, reason: verdict ? "review_" + verdict : reason };
  });
  const pairs = result.pairs.flatMap(({ questionId, baseline, followUp }) => {
    const start = (baseline as ScopedCapture).capturedAt,
      end = (followUp as ScopedCapture).capturedAt;
    if (deliveryTimes.some((t) => !beforeChange(start, t))) {
      missing.push({ questionId, reason: "baseline_after_change" });
      return [];
    }
    return [
      {
        questionId,
        baseline: baseline.ownCitation!,
        followUp: followUp.ownCitation!,
        elapsedMs: Date.parse(end) - Date.parse(start),
      },
    ];
  });
  if (pairs.length + missing.length !== 10) return null;
  const records = changesToCompare.map((d) => d.record);
  return {
    pairs,
    missing,
    accounted: rounds.reduce((sum, r) => sum + r.observed + r.erased, 0),
    eligibleAnswers: observations.filter((c) => c.citationsComplete === true).length,
    verifiedChanges: countDistinctSubstantiveChanges(records),
    independentlyVerifiedChanges: missingWindow
      ? null
      : countDistinctSubstantiveChanges(records, (r) => inspected.has(r)),
  };
}
