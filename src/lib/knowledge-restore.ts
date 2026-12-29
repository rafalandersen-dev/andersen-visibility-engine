import { z } from "zod";
import { brandRecordPatch, mappedBrandField } from "./knowledge-brand";
import { validCoverageRecord } from "./location-coverage";
import {
  knowledgeRecordSchema,
  knowledgeSourceSchema,
  selectProjectKnowledge,
  type KnowledgeRecord,
  type KnowledgeScope,
  type KnowledgeSource,
} from "./project-knowledge";

export interface KnowledgeRestore {
  current: KnowledgeRecord;
  target: KnowledgeRecord;
  source: KnowledgeSource;
}

// The browser sends only a binding to the exact inspected rows. The server
// independently derives the owner, reads those rows and decides eligibility.
export async function knowledgeRestoreHash({ current, target, source }: KnowledgeRestore) {
  const canonical = JSON.stringify([
    "project-knowledge-restore-v1",
    knowledgeRecordSchema.parse(current),
    knowledgeRecordSchema.parse(target),
    knowledgeSourceSchema.parse(source),
  ]);
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

const snapshot = z
  .object({
    sources: z.array(knowledgeSourceSchema).max(100),
    records: z.array(knowledgeRecordSchema).max(300),
  })
  .strict();
const history = z.array(knowledgeRecordSchema).max(20);

// Match the existing server operation. It appends a revision and renews the
// review time only for an accepted record. Never synthesize a saved receipt.
function projectedRecord(review: KnowledgeRestore, updatedAt: string) {
  return knowledgeRecordSchema.parse({
    ...review.target,
    revision: review.current.revision + 1,
    updatedAt,
    ...(review.target.status === "accepted" ? { reviewedAt: updatedAt } : {}),
  });
}

function refuse(): never {
  throw Error("knowledge_restore_unavailable");
}

/** Repeat on opening and immediately before submitting. A historical row may
 * be on an older page. Check its exact contents, not just its revision number. */
export function checkKnowledgeRestore(
  scope: KnowledgeScope,
  inspected: KnowledgeRestore,
  freshState: unknown,
  freshHistory: unknown,
  now: string,
): KnowledgeRestore {
  const state = snapshot.parse(freshState);
  const versions = history.parse(freshHistory);
  const current = state.records.find((row) => row.id === inspected.current.id);
  const target = versions.find((row) => row.revision === inspected.target.revision);
  const source = state.sources.find((row) => row.id === inspected.source.id);
  if (
    !current ||
    !target ||
    !source ||
    [...state.records, ...state.sources, ...versions].some(
      (row) => row.ownerId !== scope.ownerId || row.projectId !== scope.projectId,
    ) ||
    versions.some((row) => row.id !== current.id) ||
    new Set(versions.map((row) => row.revision)).size !== versions.length ||
    current.revision > 9999 ||
    target.revision >= current.revision ||
    JSON.stringify(knowledgeRecordSchema.parse(inspected.current)) !== JSON.stringify(current) ||
    JSON.stringify(knowledgeRecordSchema.parse(inspected.target)) !== JSON.stringify(target) ||
    JSON.stringify(knowledgeSourceSchema.parse(inspected.source)) !== JSON.stringify(source) ||
    source.status !== "active" ||
    [current, target].some(
      (record) => record.sourceId !== source.id || record.sourceRevision !== source.revision,
    ) ||
    Date.parse(source.observedAt) > Date.parse(now) ||
    !validCoverageRecord(target) ||
    (mappedBrandField(target.key) && !brandRecordPatch(target))
  )
    refuse();
  const review = { current, target, source };
  const projected = projectedRecord(review, now);
  const after = state.records.map((row) => (row.id === current.id ? projected : row));
  for (const output of ["text", "visual"] as const) {
    const before = selectProjectKnowledge(state.sources, state.records, scope, output, now);
    const result = selectProjectKnowledge(state.sources, after, scope, output, now);
    if (
      before.conflicts.includes(current.key) ||
      result.conflicts.includes(target.key) ||
      (target.status === "accepted" &&
        (target.appliesTo === "both" || target.appliesTo === output) &&
        !result.records.some((row) => row.id === current.id))
    )
      refuse();
  }
  return review;
}

export function confirmedKnowledgeRestore(review: KnowledgeRestore, receipt: unknown) {
  const saved = knowledgeRecordSchema.safeParse(receipt);
  return (
    saved.success &&
    JSON.stringify(saved.data) === JSON.stringify(projectedRecord(review, saved.data.updatedAt))
  );
}

// The same approved value may have several independent sources. Require the
// exact saved revision in each intended channel, without confusing a second
// agreeing source with the row just written. Nonaccepted history stays unused.
function eligibleOnReadback(
  review: KnowledgeRestore,
  saved: KnowledgeRecord,
  fresh: { records: KnowledgeRecord[]; sources: KnowledgeSource[] },
  now: string,
): boolean {
  try {
    const scope = { ownerId: saved.ownerId, projectId: saved.projectId };
    if (
      review.source.status !== "active" ||
      Date.parse(review.source.observedAt) > Date.parse(now) ||
      Date.parse(saved.updatedAt) > Date.parse(now)
    )
      return false;
    for (const output of ["text", "visual"] as const) {
      const result = selectProjectKnowledge(fresh.sources, fresh.records, scope, output, now);
      if (result.conflicts.includes(saved.key) || result.conflicts.includes(review.current.key))
        return false;
      const visible = result.records.some(
        (r) => r.id === saved.id && r.revision === saved.revision,
      );
      const intended =
        saved.status === "accepted" && (saved.appliesTo === "both" || saved.appliesTo === output);
      if (visible !== intended) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** A valid echo identifies a successful append. It does not establish that
 * the appended row is still current or that its source is still active. */
export function matchesKnowledgeRestoreReadback(
  review: KnowledgeRestore,
  receipt: unknown,
  freshState: unknown,
  now = new Date().toISOString(),
) {
  const saved = knowledgeRecordSchema.safeParse(receipt);
  const latest = snapshot.safeParse(freshState);
  if (!saved.success || !latest.success || !confirmedKnowledgeRestore(review, saved.data))
    return false;
  const { records, sources } = latest.data;
  if (
    [...records, ...sources].some(
      (row) => row.ownerId !== review.current.ownerId || row.projectId !== review.current.projectId,
    ) ||
    new Set(records.map((row) => row.id)).size !== records.length ||
    new Set(sources.map((row) => row.id)).size !== sources.length
  )
    return false;
  const current = records.find((row) => row.id === saved.data.id);
  const source = sources.find((row) => row.id === review.source.id);
  return (
    JSON.stringify(current) === JSON.stringify(saved.data) &&
    JSON.stringify(source) === JSON.stringify(knowledgeSourceSchema.parse(review.source)) &&
    eligibleOnReadback(review, saved.data, latest.data, now)
  );
}
