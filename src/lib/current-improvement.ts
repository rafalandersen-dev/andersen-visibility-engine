import { canonicalUuid, PG_UUID_RE } from "./pg-uuid";
import { beforeChange, currentStudyBaselines, type BaselineSnapshot } from "./study-baselines";
import type { ChangeArtifact, CitationImprovementDetail, EvidenceRow } from "./citation-forward";
import { liveVerifiedAt } from "./citation-finding";
import { approvalCovers } from "./citation-panel";

export type BaselineState = "none" | "unavailable" | "stale" | "current";

function idSet(ids: readonly unknown[]): Set<string> | null {
  const set = new Set<string>();
  for (const id of ids) {
    if (typeof id !== "string" || !PG_UUID_RE.test(id)) return null;
    const key = canonicalUuid(id);
    if (set.has(key)) return null;
    set.add(key);
  }
  return set;
}

export function baselineState(
  pinned: readonly string[],
  eligible: readonly { id: string }[] | null,
): BaselineState {
  if (!Array.isArray(pinned)) return "unavailable";
  if (pinned.length === 0) return "none";
  const targets = idSet(pinned);
  if (!targets || !Array.isArray(eligible)) return "unavailable";
  const present = idSet(eligible.map((row) => row?.id));
  if (!present) return "unavailable";
  // A corrected record never silently takes the place of a pinned answer.
  for (const id of targets) if (!present.has(id)) return "stale";
  return "current";
}

export interface StudyEvidence {
  snapshot: BaselineSnapshot | null;
  attempts: readonly EvidenceRow[] | null;
  artifacts: readonly ChangeArtifact[] | null;
}

const equalId = (a: string, b: string) =>
  typeof a === "string" && PG_UUID_RE.test(a) && canonicalUuid(a) === canonicalUuid(b);

/** A negative result can only remove an existing claim. Authority and dispute
 * checks still apply separately. No edits to the immutable observation. */
export function currentImprovementBaseline(
  detail: CitationImprovementDetail,
  { snapshot, attempts, artifacts }: StudyEvidence,
): BaselineState {
  const { record, publicationBinding: pub, changeBinding: change } = detail;
  const ids = record.baselineCaptureIds;
  if (!Array.isArray(ids)) return "unavailable";
  if (!ids.length) return "none";
  if (!snapshot || !!pub === !!change) return "unavailable";
  const instant = liveVerifiedAt(detail);
  if (!instant) return "unavailable";
  const rows = currentStudyBaselines(detail, snapshot);
  if (!rows) return "unavailable";
  let when: string;
  let publishedAt: string | null | undefined;
  if (pub) {
    const matches = attempts?.filter((a) => equalId(a.id, pub.publicationId));
    if (matches?.length !== 1) return "unavailable";
    const a = matches[0];
    if (
      a.assetId !== pub.assetId ||
      a.versionHash !== pub.versionHash ||
      a.outcome !== "published" ||
      !a.outcomeData?.liveUrl ||
      a.action?.id !== record.taskId ||
      record.change.approvedVersion !== pub.versionHash ||
      record.destination.kind !== "public_url" ||
      record.destination.reference !== a.outcomeData.liveUrl
    )
      return "stale";
    when = a.finishedAt ?? a.startedAt;
    publishedAt = a.outcomeData.publishedAt;
  } else if (change) {
    const matches = artifacts?.filter((a) => equalId(a.id, change.artifactId));
    if (matches?.length !== 1) return "unavailable";
    const artifact = matches[0];
    const receipts = artifact.receipts.filter((r) => equalId(r.id, change.receiptId));
    if (receipts.length !== 1) return "unavailable";
    const receipt = receipts[0];
    if (
      change.artifactDeleted ||
      change.receiptCurrent === false ||
      artifact.artifactSha256 !== change.artifactSha256 ||
      record.change.approvedVersion !== change.artifactSha256 ||
      record.destination.kind !== artifact.kind ||
      record.destination.reference !== artifact.reference ||
      change.kind !== artifact.kind ||
      change.reference !== artifact.reference ||
      artifact.approval?.approved !== true ||
      artifact.approval.current !== true ||
      receipt.current !== true
    )
      return "stale";
    when = receipt.performedAt;
  } else return "unavailable";
  if (
    !approvalCovers(when, instant) ||
    (publishedAt != null && !approvalCovers(publishedAt, instant))
  )
    return "stale";
  return baselineState(
    ids,
    rows.filter((r) => beforeChange(r.capturedAt, when, publishedAt)),
  );
}
