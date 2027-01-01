import type { growthWork } from "./growth-work";
import { pipelineStage } from "./pipeline";
import { taskTarget, type TaskWorkspace } from "./task-continuity";
import type { ContentAsset, Project } from "./types";

type Workspace = TaskWorkspace & {
  projects: readonly Pick<Project, "id">[];
  content: readonly ContentAsset[];
};
export type TodayPublication =
  { kind: "editor" | "plan"; id: string; title: string } | { kind: "unavailable"; title: string };

// The editor and Plan accept only an ID in their URL. Never use an ambiguous
// reference, even when the other copy belongs to a different project.
const validId = (id: string) => typeof id === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(id);
function uniqueIds(rows: readonly { id: string }[]) {
  const seen = new Set<string>();
  const unique = new Set<string>();
  for (const { id } of rows) {
    if (!validId(id)) continue;
    if (seen.has(id)) unique.delete(id);
    else unique.add(id);
    seen.add(id);
  }
  return unique;
}

/** Mirror growthWork's published count. An unavailable target stays visible
 * in the count but cannot open a replacement draft. An unverified workspace
 * has no usable count or titles yet. */
export function todayPublications(
  actorId: string | undefined,
  workspace: Workspace,
  projectId: string,
  rows: ReturnType<typeof growthWork>["rows"],
): TodayPublication[] | undefined {
  if (
    !actorId ||
    !workspace.hydrated ||
    workspace.userId !== actorId ||
    !validId(projectId) ||
    workspace.activeProjectId !== projectId ||
    workspace.projects.filter((p) => p.id === projectId).length !== 1
  )
    return undefined;

  const assets = uniqueIds(workspace.content);
  const tasks = uniqueIds(workspace.opportunities);
  const results: TodayPublication[] = [];
  for (const asset of workspace.content) {
    if (asset.projectId !== projectId || pipelineStage({ asset }) !== "live") continue;
    const { id, title } = asset;
    results.push(assets.has(id) ? { kind: "editor", id, title } : { kind: "unavailable", title });
  }
  for (const { item, stage } of rows) {
    if (item.projectId !== projectId || stage !== "live_missing") continue;
    const { id, title } = item;
    const available =
      tasks.has(id) && taskTarget(actorId, workspace, projectId, id).kind === "active";
    results.push(available ? { kind: "plan", id, title } : { kind: "unavailable", title });
  }
  return results;
}
