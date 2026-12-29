import { z } from "zod";
import { readWorkspaceRow } from "./workspace.server";
import { readPublicationApproval } from "./publication-approval.server";
import { readSchedulerControl, readWeeklyPreparation } from "./weekly-preparation.server";
import { normalizeAutoSchedulerConfig } from "./auto-scheduler";
import { instantKey } from "./schedule-instant";
import { hasPriorPublication, isLivePublished, liveIdentity } from "./scheduled-published-updates";
import { localWeekStart } from "./weekly-preparation";
import type { ContentAsset, Project } from "./types";

export const awarenessInput = z
  .object({
    projectId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
    page: z.number().int().min(0).max(19).default(0),
  })
  .strict();
const queueSchema = z
  .array(
    z.object({
      id: z.string().uuid(),
      user_id: z.string().uuid(),
      project_id: z.string(),
      asset_id: z.string(),
      publish_at: z.string().datetime({ offset: true }),
      status: z.enum([
        "pending",
        "publishing",
        "published",
        "failed",
        "cancelled",
        "review_required",
      ]),
    }),
  )
  .max(1000);

// A live page can have an update on hold. Never infer that update from the
// page alone, a first publication, or an interrupted send in the failed queue.
function heldUpdate(asset: ContentAsset, q: z.infer<typeof queueSchema>[number]) {
  const intent = asset.scheduledPublishedUpdate;
  const slot = instantKey(q.publish_at);
  return (
    q.status === "review_required" &&
    asset.scheduledPublishStatus === q.status &&
    slot !== null &&
    instantKey(asset.scheduledPublishAt ?? "") === slot &&
    (asset.scheduledPublishQueueId === undefined || asset.scheduledPublishQueueId === q.id) &&
    asset.scheduledUpdateFailure === undefined &&
    intent?.queueId === q.id &&
    typeof intent.versionHash === "string" &&
    /^[a-f0-9]{64}$/.test(intent.versionHash) &&
    isLivePublished(asset) &&
    intent.identity === liveIdentity(asset)
  );
}

/** Read-only, request-scoped feed. Never persists operational notifications and
 * therefore cannot enter either digest queueing or delivery selection. */
export async function readWorkAwareness(
  ownerId: string,
  raw: z.infer<typeof awarenessInput>,
  now = new Date(),
) {
  z.string().uuid().parse(ownerId);
  const input = awarenessInput.parse(raw);
  const row = await readWorkspaceRow(ownerId);
  const projects = (row?.data.projects as Project[] | undefined)?.filter(
    (p) => p.id === input.projectId,
  );
  const project = projects?.[0];
  if (!row || !project) throw new Error("awareness_unavailable");
  const assets = ((row.data.content ?? []) as ContentAsset[]).filter(
    (a) => a.projectId === project.id,
  );
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const result = await supabaseAdmin
    .from("scheduled_publishes")
    .select("id,user_id,project_id,asset_id,publish_at,status", { count: "exact" })
    .eq("user_id", ownerId)
    .eq("project_id", project.id)
    .in("status", ["pending", "review_required"])
    .order("id")
    .limit(1001);
  if (
    result.error ||
    !Number.isInteger(result.count) ||
    (result.count ?? -1) < 0 ||
    (result.count ?? 1001) > 1000 ||
    !Array.isArray(result.data) ||
    result.data.length !== result.count
  )
    throw new Error("awareness_unavailable");
  const queue = queueSchema
    .parse(result.data)
    .filter((q) => q.user_id === ownerId && q.project_id === project.id);
  const candidates = queue.filter((q) => {
    const matches = assets.filter((a) => a.id === q.asset_id);
    if (matches.length !== 1) return false;
    const asset = matches[0];
    if (hasPriorPublication(asset)) {
      return (
        projects?.length === 1 &&
        heldUpdate(asset, q) &&
        !queue.some((other) => other !== q && (other.asset_id === q.asset_id || other.id === q.id))
      );
    }
    return (
      q.status === "review_required" ||
      (q.status === "pending" && Date.parse(q.publish_at) <= now.getTime() + 86400000)
    );
  });
  const scope = { ownerId, projectId: project.id };
  const control = await readSchedulerControl(scope);
  const schedule = normalizeAutoSchedulerConfig(project.autoScheduler);
  // Paused/monthly projects do not enter the weekly planner, so validate their
  // saved zone here too before returning a successful report.
  new Intl.DateTimeFormat("en", { timeZone: schedule.timeZone }).format(now);
  const pages = Math.max(1, Math.ceil(candidates.length / 50));
  const page = Math.min(input.page, pages - 1);
  const selected = candidates.slice(page * 50, (page + 1) * 50);
  const approvals: Array<{
    id: string;
    assetId: string;
    title: string;
    publishAt: string;
    state: "approval" | "resume";
    late: boolean;
  }> = [];
  // Bound parallel read work; re-use the exact saved snapshot used for the list.
  for (let index = 0; index < selected.length; index += 10) {
    const group = await Promise.all(
      selected.slice(index, index + 10).map(async (q) => {
        const asset = assets.find((a) => a.id === q.asset_id)!;
        const approval = await readPublicationApproval(
          { ...scope, assetId: asset.id },
          { read: async () => row },
        );
        if (q.status === "pending" && approval.approved) return null;
        // The UI's "resume" label only says the approved version is still
        // held. Never attribute a newer approval to the originally booked edit.
        if (
          hasPriorPublication(asset) &&
          approval.approved &&
          approval.version?.hash !== asset.scheduledPublishedUpdate?.versionHash
        )
          return null;
        return {
          id: q.id,
          assetId: asset.id,
          title: asset.title,
          publishAt: q.publish_at,
          state: approval.approved ? ("resume" as const) : ("approval" as const),
          late: Date.parse(q.publish_at) < now.getTime(),
        };
      }),
    );
    approvals.push(...group.filter((x): x is NonNullable<typeof x> => x !== null));
  }
  const weeks: Array<Awaited<ReturnType<typeof readWeeklyPreparation>>> = [];
  if (control.engine === "weekly" && schedule.enabled) {
    const current = localWeekStart(now, schedule.timeZone);
    for (const start of [
      current,
      new Date(Date.parse(current + "T00:00:00Z") + 7 * 86400000).toISOString().slice(0, 10),
    ]) {
      weeks.push(await readWeeklyPreparation(scope, start, now));
    }
  }
  // A concurrent workspace edit must not be presented as fresh scoped evidence.
  const latest = await readWorkspaceRow(ownerId);
  if (!latest || latest.rev !== row.rev) throw new Error("awareness_changed");
  return {
    projectId: project.id,
    checkedAt: now.toISOString(),
    timeZone: schedule.timeZone,
    engine: control.engine,
    enabled: schedule.enabled,
    approvals,
    page,
    pages,
    weeks: weeks.map((w) => ({
      period: w.period,
      summary: w.summary,
      readiness: w.readiness,
      stages: w.stages.map((s) => ({
        requestId: s.requestId,
        state: s.state,
        publishAt: s.publishAt,
      })),
    })),
  };
}
