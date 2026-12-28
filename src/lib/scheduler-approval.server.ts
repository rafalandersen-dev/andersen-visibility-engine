import { mutateWorkspace, readWorkspaceRow } from "./workspace.server";
import { stableStringify } from "./workspace-entities";
import { applyAssetPatch, CLEARED_SCHEDULE_FIELDS } from "./publish-outcome";
import { publicationVersion, samePublicationVersion } from "./publication-version";
import { buildActiveInternalPaths } from "./publish-targets";
import { publishBlockers } from "./checklist";
import { normalizeAutoSchedulerConfig } from "./auto-scheduler";
import type { ContentAsset, Project } from "./types";
import { assertLivePublicationAllowed } from "./publication-authority";

// Only an individual UUID from this admission proves which queue row was created.
const bookingId = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Caller supplies its immutable prepared snapshot. Current authority and the
 * exact saved version must still agree before the atomic grant/queue commit. */
export async function armSchedulerPublication(
  userId: string,
  asset: ContentAsset,
  project: Project,
  corpus: ContentAsset[],
  lease: string,
  publishAt: string,
): Promise<string> {
  if (!userId || !project.id || !asset.id || asset.projectId !== project.id)
    throw new Error("scheduler_publication_changed");
  const expected = await publicationVersion(
    asset,
    project,
    buildActiveInternalPaths(
      project,
      corpus.filter((a) => a.projectId === project.id),
    ),
  );
  const row = await readWorkspaceRow(userId);
  const currentProject = (row?.data.projects as Project[] | undefined)?.find(
    (p) => p.id === project.id,
  );
  const content = (row?.data.content as ContentAsset[] | undefined) ?? [];
  const currentAsset = content.find((a) => a.id === asset.id && a.projectId === project.id);
  if (!row || !currentProject || !currentAsset) throw new Error("scheduler_publication_changed");
  const cfg = normalizeAutoSchedulerConfig(currentProject.autoScheduler);
  if (
    !cfg.enabled ||
    cfg.mode !== "auto_publish" ||
    JSON.stringify(cfg) !== JSON.stringify(normalizeAutoSchedulerConfig(project.autoScheduler))
  )
    throw new Error("scheduler_authority_changed");
  const paths = buildActiveInternalPaths(
    currentProject,
    content.filter((a) => a.projectId === project.id),
  );
  if (
    currentAsset.status !== "Approved" ||
    publishBlockers(currentAsset, currentProject, content).length
  )
    throw new Error("scheduler_publication_needs_review");
  assertLivePublicationAllowed(currentAsset, currentProject);
  const version = await publicationVersion(currentAsset, currentProject, paths);
  if (!samePublicationVersion(expected, version)) throw new Error("scheduler_publication_changed");
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const db = supabaseAdmin as unknown as {
    rpc(
      name: string,
      args: Record<string, unknown>,
    ): PromiseLike<{ data: unknown; error: unknown }>;
  };
  const result = await db.rpc("arm_identified_scheduler_publication", {
    p_user: userId,
    p_project: project.id,
    p_asset: asset.id,
    p_expected: row.rev,
    p_hash: version.hash,
    p_publish: publishAt,
    p_token: lease,
  });
  if (result?.error || typeof result?.data !== "string" || !bookingId.test(result.data))
    throw new Error("scheduler_publication_needs_review");
  return result.data.toLowerCase();
}

/** Automatic scheduling only. Preserve an intervening manual booking or
 * cancellation, even at the same instant, on every workspace revision retry. */
export async function writeSchedulerPublicationMirror(
  userId: string,
  projectId: string,
  prepared: ContentAsset,
  publishAt: string,
  queueId: string,
): Promise<void> {
  if (
    !userId ||
    !projectId ||
    !prepared.id ||
    prepared.projectId !== projectId ||
    prepared.status !== "Approved" ||
    Date.parse(prepared.autoSchedulerPlannedAt ?? "") !== Date.parse(publishAt) ||
    typeof queueId !== "string" ||
    !bookingId.test(queueId)
  )
    throw new Error("scheduler_publication_changed");
  const expected = stableStringify(prepared);
  await mutateWorkspace(userId, (data) => {
    const projects = (data.projects as Project[] | undefined) ?? [];
    const assets = ((data.content as ContentAsset[] | undefined) ?? []).filter(
      (a) => a.id === prepared.id,
    );
    if (
      projects.filter((p) => p.id === projectId).length !== 1 ||
      assets.length !== 1 ||
      assets[0].projectId !== projectId ||
      stableStringify(assets[0]) !== expected
    )
      return { data, result: null };
    return {
      data: applyAssetPatch(data, prepared.id, {
        ...CLEARED_SCHEDULE_FIELDS,
        scheduledPublishAt: publishAt,
        scheduledPublishQueueId: queueId,
        scheduledPublishStatus: "pending",
        scheduledPublishError: undefined,
      }),
      result: null,
    };
  });
}
