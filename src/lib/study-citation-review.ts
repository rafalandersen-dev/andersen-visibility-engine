import type { Finding } from "./citation-finding";
import type { z } from "zod";
import type { CitationPanelScope, CitationFindingSummary } from "./citation-record";
import { citationFindingDetailSchema } from "./citation-record";
import type { ResolvedCapture } from "./citation-protocol";
import { headRows } from "./citation-authoring";
import { approvalCovers } from "./citation-panel";
import { PG_UUID_RE, canonicalUuid } from "./pg-uuid";

type CitationReview = {
  evidence: readonly { kind: "answer" | "native" | "source"; id: string }[];
  ownCited: boolean | null;
  complete: boolean;
  approved: boolean;
};
type CitationJudgment =
  { state: "reviewed"; ownCitation: boolean } | { state: "missing" | "conflict" | "unavailable" };

const normalized = (id: unknown) =>
  typeof id === "string" && PG_UUID_RE.test(id) ? canonicalUuid(id) : null;

export function answerCitationJudgment(
  answerId: string,
  reviews: readonly CitationReview[],
): CitationJudgment {
  const target = normalized(answerId);
  if (!target || !Array.isArray(reviews)) return { state: "missing" };
  let verdict: boolean | null = null;
  for (const review of reviews) {
    if (
      !review ||
      review.approved !== true ||
      review.complete !== true ||
      typeof review.ownCited !== "boolean" ||
      !Array.isArray(review.evidence) ||
      review.evidence.length !== 1 ||
      review.evidence[0]?.kind !== "answer" ||
      normalized(review.evidence[0].id) !== target
    )
      continue;
    if (verdict !== null && verdict !== review.ownCited) return { state: "conflict" };
    verdict = review.ownCited;
  }
  return verdict === null ? { state: "missing" } : { state: "reviewed", ownCitation: verdict };
}

type Detail = z.infer<typeof citationFindingDetailSchema>;
type StudyCapture = ResolvedCapture & { citationListComplete?: boolean };
const sameScope = (row: CitationFindingSummary, scope: CitationPanelScope) =>
  normalized(row.panelId) === normalized(scope.panelId) &&
  row.panelVersion === scope.panelVersion &&
  row.client.name === scope.client.name &&
  row.client.market === scope.client.market;

function sameSummary(a: CitationFindingSummary, b: Detail) {
  return (
    normalized(a.id) === normalized(b.id) &&
    normalized(a.findingId) === normalized(b.findingId) &&
    a.version === b.version &&
    sameScope(a, b) &&
    a.scopeEnforcedAt === b.scopeEnforcedAt &&
    a.family === b.family &&
    a.decision === b.decision &&
    a.reviewStatus === b.reviewStatus &&
    a.accuracyStatus === b.accuracyStatus &&
    a.sourceAvailable === b.sourceAvailable &&
    a.createdAt === b.createdAt &&
    a.predecessorDeleted === b.predecessorDeleted &&
    normalized(a.supersedesId) === normalized(b.supersedesId) &&
    normalized(a.reviewerId) === normalized(b.reviewerId) &&
    normalized(a.actorId) === normalized(b.actorId)
  );
}

/** Input reads must be complete and restricted to one authenticated project.
 * Select the latest revision across the whole project before scoping the study.
 * A human decision about a set of answers cannot be split among its members. */
export function reviewHeads(
  summaries: readonly CitationFindingSummary[],
  scope: CitationPanelScope,
) {
  const vetoed = new Set(
    summaries
      .filter((row) => row.reviewStatus === "independent_dissent")
      .map((row) => canonicalUuid(row.findingId)),
  );
  return headRows(summaries).filter(
    (row) =>
      !vetoed.has(canonicalUuid(row.findingId)) &&
      sameScope(row, scope) &&
      !!row.scopeEnforcedAt &&
      row.sourceAvailable &&
      row.decision === "accepted" &&
      row.accuracyStatus !== "unresolved" &&
      ["owner_only", "independent_reviewed"].includes(row.reviewStatus),
  );
}

// Parse each currently admissible finding once for the whole report.
export function studyReviews(
  scope: CitationPanelScope,
  summaries: readonly CitationFindingSummary[],
  details: ReadonlyMap<string, Detail>,
): (capture: StudyCapture) => CitationJudgment {
  const unavailable = (): CitationJudgment => ({ state: "unavailable" });
  const seen = new Set<string>(),
    versions = new Set<string>();
  for (const row of summaries) {
    const id = normalized(row.id),
      logical = normalized(row.findingId);
    const key = logical + "@" + row.version;
    if (!id || !logical || seen.has(id) || versions.has(key)) return unavailable;
    seen.add(id);
    versions.add(key);
  }
  const lookup = new Map<string, Detail>();
  for (const [key, d] of details) {
    const id = normalized(key);
    if (!id || lookup.has(id) || normalized(d?.id) !== id) return unavailable;
    lookup.set(id, d);
  }

  const records: Finding[] = [];
  for (const row of reviewHeads(summaries, scope)) {
    const parsed = citationFindingDetailSchema.safeParse(lookup.get(canonicalUuid(row.id)));
    if (!parsed.success || !sameSummary(row, parsed.data)) return unavailable;
    const d = parsed.data;
    if (!d.recordValid || d.evidenceErased) continue;
    const f = d.record;
    if (
      normalized(f.findingId) !== normalized(row.findingId) ||
      f.family !== row.family ||
      f.decision !== row.decision ||
      normalized(f.review.reviewer) !== normalized(row.reviewerId) ||
      normalized(row.actorId) !== normalized(row.reviewerId)
    )
      return unavailable;

    records.push(f);
  }
  return (capture) => {
    if (
      !normalized(scope.panelId) ||
      normalized(capture.panelId) !== normalized(scope.panelId) ||
      capture.panelVersion !== scope.panelVersion ||
      capture.outcome !== "complete" ||
      capture.kind !== "discovery" ||
      capture.panelResolved !== true ||
      capture.contextMalformed !== false ||
      !capture.slot ||
      capture.deviations.length ||
      !capture.captureContext ||
      capture.citationListComplete !== true
    )
      return { state: "missing" };
    const observedAt = capture.captureContext.time.capturedAt;
    const rows: CitationReview[] = records.map((f) => ({
      evidence: f.evidence,
      ownCited: f.ownCited,
      complete: f.capture.answerComplete === true && f.capture.citationsComplete === true,
      approved: f.entityMatch === "confirmed" && approvalCovers(observedAt, f.review.reviewedAt),
    }));
    return answerCitationJudgment(capture.answerId, rows);
  };
}
export function reviewedOwnCitation(
  capture: StudyCapture,
  scope: CitationPanelScope,
  summaries: readonly CitationFindingSummary[],
  details: ReadonlyMap<string, Detail>,
): CitationJudgment {
  return studyReviews(scope, summaries, details)(capture);
}
