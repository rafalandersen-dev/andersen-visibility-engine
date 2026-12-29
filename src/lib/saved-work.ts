import { hasPriorPublication } from "./scheduled-published-updates";
import type { ContentAsset, Project } from "./types";
type Workspace = {
  userId: string | null;
  hydrated: boolean;
  hydrationFailed: boolean;
  projects: Pick<Project, "id">[];
  content: ContentAsset[];
};
type QueueRow = { id: string; asset_id: string; status: string; publish_at: string };
const present = (id: unknown): id is string => typeof id === "string" && id.trim() !== "";

/** Read-only navigation. Inspecting an earlier article without a queue is valid.
 * Inspecting a scheduled update needs the exact saved queue reference. */
export function canOpenSavedWork(
  state: Workspace,
  ownerId: string,
  projectId: string,
  assetId?: string,
  queueId?: string,
): boolean {
  if (!state || !state.hydrated || state.hydrationFailed) return false;
  if (!present(ownerId) || !present(projectId) || state.userId !== ownerId) return false;
  if (assetId !== undefined && !present(assetId)) return false;
  if (queueId !== undefined && !present(queueId)) return false;
  if (!Array.isArray(state.projects) || !Array.isArray(state.content)) return false;
  if (state.projects.filter((p) => p.id === projectId).length !== 1) return false;
  if (assetId === undefined) return queueId === undefined;
  const assets = state.content.filter((c) => c.id === assetId);
  if (assets.length !== 1 || assets[0].projectId !== projectId) return false;
  return (
    queueId === undefined ||
    !hasPriorPublication(assets[0]) ||
    assets[0].scheduledPublishedUpdate?.queueId === queueId
  );
}

export function relevantSchedule(asset: ContentAsset, row: QueueRow, throughMs: number) {
  if (!asset || !row || !present(asset.id) || !present(row.id) || row.asset_id !== asset.id)
    return false;
  if (hasPriorPublication(asset) && asset.scheduledPublishedUpdate?.queueId !== row.id)
    return false;
  if (row.status === "review_required") return true;
  if (row.status !== "pending") return false;
  const dueMs = typeof row.publish_at === "string" ? Date.parse(row.publish_at) : Number.NaN;
  return Number.isFinite(dueMs) && Number.isFinite(throughMs) && dueMs <= throughMs;
}
