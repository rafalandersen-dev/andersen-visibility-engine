import {
  splitWorkspaceDoc,
  stableStringify,
  type EntityRow,
  type WorkspaceBundle,
  type WorkspaceDiff,
} from "./workspace-entities";

export class WorkspaceProjectConflictError extends Error {
  constructor() {
    super("This workspace changed in another session. Copy your local edits before refreshing.");
    this.name = "WorkspaceProjectConflictError";
  }
}

export function checkedWorkspaceRevision(value: unknown): number | null {
  return typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value < Number.MAX_SAFE_INTEGER
    ? value
    : null;
}

export function changesProjects(diff: WorkspaceDiff) {
  return (
    diff.upserts.some((r) => r.collection === "projects") ||
    diff.deletes.some((r) => r.collection === "projects")
  );
}

type Key = Pick<EntityRow, "collection" | "entity_id">;
const key = (r: Key) => JSON.stringify([r.collection, r.entity_id]);
const equals = (a: unknown, b: unknown) => stableStringify(a) === stableStringify(b);

function rowsByKey(rows: EntityRow[]) {
  const index = new Map<string, EntityRow>();
  for (const row of rows) {
    if (
      !row ||
      !row.collection ||
      typeof row.collection !== "string" ||
      !row.entity_id ||
      typeof row.entity_id !== "string" ||
      !Number.isSafeInteger(row.ord) ||
      row.ord < 0 ||
      index.has(key(row)) ||
      (row.collection === "projects" && (row.data as { id?: unknown } | null)?.id !== row.entity_id)
    )
      throw new WorkspaceProjectConflictError();
    index.set(key(row), row);
  }
  return index;
}

function sameRow(left: EntityRow | undefined, right: EntityRow | undefined) {
  if (!left || !right) return left === right;
  return left.ord === right.ord && equals(left.data, right.data);
}

// Keep only references to the project rows submitted in an unconfirmed
// conditional write. This evidence lives only in the active store session.
export interface PendingProjectWrite {
  revision: number;
  upserts: EntityRow[];
  deletes: Key[];
}

export function rememberProjectWrite(diff: WorkspaceDiff, revision: number): PendingProjectWrite {
  return {
    revision,
    upserts: diff.upserts.filter((r) => r.collection === "projects"),
    deletes: diff.deletes.filter((r) => r.collection === "projects"),
  };
}

// If the owner reverts an edit to the last acknowledged value, the ordinary
// diff can be empty even though the previous request committed. Do not call
// that saved. A different writer might own a new or deleted row, so do not
// manufacture a delete or insert for those ambiguous operations.
export function includeProjectReverts(
  diff: WorkspaceDiff,
  pending: PendingProjectWrite,
  base: Record<string, unknown>,
) {
  const touched = new Set([...diff.upserts, ...diff.deletes].map(key));
  const rows = rowsByKey(splitWorkspaceDoc({ projects: base.projects }).entities);
  for (const item of [...pending.upserts, ...pending.deletes]) {
    if (touched.has(key(item))) continue;
    const old = rows.get(key(item));
    if (!old || !("data" in item)) throw new WorkspaceProjectConflictError();
    diff.upserts.push(old);
    diff.isEmpty = false;
  }
}

// A pause or other change in this tab during the read supersedes the
// captured save. The subsequent save must use the latest local rows.
export function checkLocalChanges(diff: WorkspaceDiff, since: WorkspaceDiff) {
  const touched = new Set([...diff.upserts, ...diff.deletes].map(key));
  if (
    [...since.upserts, ...since.deletes].some((item) => touched.has(key(item))) ||
    Object.keys(since.meta).some((k) => Object.hasOwn(diff.meta, k))
  )
    throw new WorkspaceProjectConflictError();
}

// The server rejected this batch before applying it, or our project version
// is unknown. Compare in memory only. Never copy any of this read into a save.
// Any resubmission is bound to the revision in this same server snapshot.
export function checkProjectBatch(
  base: Record<string, unknown>,
  diff: WorkspaceDiff,
  bundle: WorkspaceBundle,
  pending?: PendingProjectWrite | null,
) {
  const revision = checkedWorkspaceRevision(bundle?.meta?.rev);
  if (revision === null || !Array.isArray(bundle.entities) || !changesProjects(diff))
    throw new WorkspaceProjectConflictError();
  const previous = splitWorkspaceDoc(base);
  const before = rowsByKey(previous.entities);
  const live = rowsByKey(bundle.entities);
  const upserts = rowsByKey(diff.upserts);
  // A prior, unconfirmed project write can explain exactly the next
  // revision only if every project it wrote is still exactly as submitted.
  // Beyond that, a new pause can look identical to the original baseline.
  if (pending && revision !== pending.revision) {
    if (revision !== pending.revision + 1) throw new WorkspaceProjectConflictError();
    for (const row of pending.upserts) {
      const id = key(row);
      if (!sameRow(live.get(id), row)) throw new WorkspaceProjectConflictError();
      before.set(id, row);
    }
    for (const row of pending.deletes) {
      const id = key(row);
      if (live.has(id)) throw new WorkspaceProjectConflictError();
      before.delete(id);
    }
  }
  const touched = new Set<string>();
  for (const item of [...diff.upserts, ...diff.deletes]) {
    const id = key(item);
    const row = live.get(id);
    if (touched.has(id) || (!sameRow(row, before.get(id)) && !sameRow(row, upserts.get(id))))
      throw new WorkspaceProjectConflictError();
    touched.add(id);
  }
  const compatible = (value: unknown, old: unknown, next: unknown) =>
    equals(value, old) || equals(value, next);
  if (
    Object.hasOwn(diff.meta, "billingProfile") &&
    !compatible(
      bundle.meta.billing_profile ?? null,
      previous.meta.billingProfile ?? null,
      diff.meta.billingProfile ?? null,
    )
  )
    throw new WorkspaceProjectConflictError();
  for (const [name, value] of Object.entries(diff.meta.extras ?? {})) {
    if (!compatible(bundle.meta.extras?.[name] ?? null, previous.meta.extras[name] ?? null, value))
      throw new WorkspaceProjectConflictError();
  }
  // An unseen edit to B must not become the accepted baseline for the next
  // edit to B just because saving A succeeded. Keep the scope untrusted then.
  let complete = true;
  const targetPositions = new Set(
    diff.upserts.filter((r) => r.collection === "projects").map((r) => r.ord),
  );
  for (const id of new Set([...before.keys(), ...live.keys()])) {
    if (touched.has(id)) continue;
    const old = before.get(id),
      now = live.get(id);
    if ((now ?? old)?.collection !== "projects" || sameRow(old, now)) continue;
    if (now && targetPositions.has(now.ord)) throw new WorkspaceProjectConflictError();
    complete = false;
  }
  return { revision, complete };
}
