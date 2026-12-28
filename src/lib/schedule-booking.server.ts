import { serializePublicationWrite } from "./publication-write.server";
import { instantKey } from "./schedule-instant";
import { z } from "zod";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { applyAssetPatch, CLEARED_SCHEDULE_FIELDS } from "./publish-outcome";
import {
  readWorkspaceRow,
  runWorkspaceMutation,
  updateWorkspaceRow,
  type WorkspaceData,
} from "./workspace.server";
import type { ContentAsset, Project } from "./types";
import { commitBooking, usesAtomicBookings } from "./booking-transaction.server";
import { savedAssetKey } from "./schedule-snapshot";

type Scope = { projectId: string; assetId: string };
type Booking = Scope & { publishAt: string; queueId: string };
type Confirmed = Booking & { status: "pending" | "review_required"; expectedRev: number };
const projection = "id,user_id,project_id,asset_id,publish_at,status";
const queueRow = z.object({
  id: z.string().uuid(),
  user_id: z.string().min(1),
  project_id: z.string().min(1),
  asset_id: z.string().min(1),
  publish_at: z.string().datetime({ offset: true }),
  status: z.enum(["pending", "publishing", "review_required", "cancelled"]),
});
const claimRow = queueRow.extend({ claimed_at: z.string().datetime({ offset: true }) });
const changed = (): never => {
  throw new Error("schedule_changed");
};

function scopedAsset(data: WorkspaceData, scope: Scope) {
  const assets = (Array.isArray(data.content) ? (data.content as ContentAsset[]) : []).filter(
    (a) => a?.id === scope.assetId,
  );
  if (assets.length !== 1 || assets[0].projectId !== scope.projectId) return changed();
  return assets[0];
}

// SQL stores microseconds. Date.parse alone would collapse distinct instants.
function sameSlot(a: string, b: string) {
  const key = instantKey(a);
  return key !== null && key === instantKey(b);
}
function inScope(row: z.infer<typeof queueRow>, owner: string, scope: Scope) {
  return (
    row.user_id === owner && row.project_id === scope.projectId && row.asset_id === scope.assetId
  );
}
function mirrorMatches(asset: ContentAsset, booking: Omit<Confirmed, "expectedRev">) {
  return (
    asset.scheduledPublishStatus === booking.status &&
    !!asset.scheduledPublishAt &&
    sameSlot(asset.scheduledPublishAt, booking.publishAt) &&
    (asset.scheduledPublishQueueId === undefined ||
      asset.scheduledPublishQueueId === booking.queueId) &&
    (asset.scheduledPublishedUpdate === undefined ||
      asset.scheduledPublishedUpdate.queueId === booking.queueId)
  );
}
// Only a publishing worker needs the exact claim token. Keep it out of
// cancellation, editor and manual checks.
export async function activeRow(owner: string, scope: Scope, mode?: "claim") {
  const result = await supabaseAdmin
    .from("scheduled_publishes")
    .select(mode === "claim" ? projection + ",claimed_at" : projection)
    .eq("user_id", owner)
    .eq("project_id", scope.projectId)
    .eq("asset_id", scope.assetId)
    .in("status", ["pending", "review_required", "publishing"])
    .limit(2)
    .abortSignal(AbortSignal.timeout(10000))
    .retry(false);
  const parsed = z
    .array(mode === "claim" ? claimRow : queueRow)
    .max(1)
    .safeParse(result.data);
  if (result.error !== null || !parsed.success) return changed();
  const row = parsed.data[0];
  if (row && (!inScope(row, owner, scope) || row.status === "cancelled")) return changed();
  return row;
}

// Older and automatic bookings can lack a queue id on the asset. Resolve the
// current booking before showing the confirmation, then pin it through the cancellation.
export async function inspectCancellation(
  owner: string,
  expected: Omit<Confirmed, "queueId"> & { queueId?: string },
) {
  const row = await readWorkspaceRow(owner);
  if (!row || row.rev !== expected.expectedRev) return changed();
  const asset = scopedAsset(row.data, expected);
  const active = await activeRow(owner, expected);
  if (
    !active ||
    !sameSlot(active.publish_at, expected.publishAt) ||
    (expected.queueId !== undefined && expected.queueId !== active.id)
  )
    return changed();
  if (active.status === "publishing") return { inFlight: true as const };
  const booking = { ...expected, publishAt: active.publish_at, queueId: active.id };
  if (active.status !== expected.status || !mirrorMatches(asset, booking)) return changed();
  return { inFlight: false as const, booking };
}

// Re-read the authoritative queue on *every* workspace revision retry. A later
// booking may have committed even if its own editor write is still in flight.
async function updateMirror(
  owner: string,
  booking: Booking,
  clear: Confirmed | null,
  intent?: ContentAsset["scheduledPublishedUpdate"],
  automatic = false,
) {
  async function verify() {
    const current = await activeRow(owner, booking);
    if (
      clear
        ? !!current
        : !current ||
          current.status !== "pending" ||
          current.id !== booking.queueId ||
          !sameSlot(current.publish_at, booking.publishAt)
    )
      return changed();
  }
  await serializePublicationWrite(owner, () =>
    runWorkspaceMutation(
      owner,
      (data) => {
        const asset = scopedAsset(data, booking);
        // The current automatic RPC returns a boolean. Its follow-up read can
        // only describe the active pending row, never replace an owner's schedule.
        if (
          automatic &&
          (asset.scheduledPublishStatus ||
            asset.scheduledPublishQueueId ||
            asset.scheduledPublishedUpdate ||
            asset.scheduledPublishAt ||
            asset.sourceHeldPublishAt ||
            (asset.livePublishStatus && asset.livePublishStatus !== "notPublished") ||
            asset.liveUrl ||
            asset.autoSchedulerPlannedAt === undefined ||
            !sameSlot(asset.autoSchedulerPlannedAt, booking.publishAt))
        )
          return changed();
        if (clear && !mirrorMatches(asset, clear)) return changed();
        const patch: Partial<ContentAsset> = clear
          ? { ...CLEARED_SCHEDULE_FIELDS, scheduledPublishError: undefined }
          : {
              scheduledPublishAt: booking.publishAt,
              scheduledPublishQueueId: booking.queueId,
              scheduledUpdateFailure: undefined,
              scheduledPublishedUpdate: intent,
              sourceHeldPublishAt: undefined,
              scheduledPublishStatus: "pending",
              scheduledPublishError: undefined,
            };
        return { data: applyAssetPatch(data, booking.assetId, patch), result: null };
      },
      {
        read: readWorkspaceRow,
        update: async (...args) => {
          await verify();
          return updateWorkspaceRow(...args);
        },
      },
    ),
  );
  // A superseded response is never confirmation of the original request.
  await verify();
}
export async function mirrorConfirmedBooking(
  owner: string,
  booking: Booking,
  intent?: ContentAsset["scheduledPublishedUpdate"],
) {
  if (intent && intent.queueId !== booking.queueId) return changed();
  await updateMirror(owner, booking, null, intent);
}

export async function cancelConfirmedBooking(owner: string, booking: Confirmed) {
  const workspace = await readWorkspaceRow(owner);
  if (
    !workspace ||
    workspace.rev !== booking.expectedRev ||
    !mirrorMatches(scopedAsset(workspace.data, booking), booking)
  )
    return changed();
  if (usesAtomicBookings()) {
    const asset = scopedAsset(workspace.data, booking);
    const projects = ((workspace.data.projects as Project[] | undefined) ?? []).filter(
      (p) => p.id === booking.projectId,
    );
    if (projects.length !== 1) return changed();
    const inspected = await activeRow(owner, booking);
    if (
      !inspected ||
      inspected.id !== booking.queueId ||
      !sameSlot(inspected.publish_at, booking.publishAt)
    )
      return changed();
    if (inspected.status === "publishing")
      return { cancelled: false as const, reason: "in_flight" as const };
    if (inspected.status !== booking.status) return changed();
    try {
      await commitBooking({
        owner,
        project: projects[0],
        content: workspace.data.content as ContentAsset[],
        assetId: booking.assetId,
        action: "cancel",
        rev: workspace.rev,
        expectedAsset: await savedAssetKey(asset),
        expectedHash: null,
        prior: { id: inspected.id, publishAt: inspected.publish_at, status: booking.status },
        requested: null,
        lease: null,
      });
    } catch (error) {
      // Only a definitive refusal can be explained by a worker that won
      // the claim in between. An unknown outcome must stay unconfirmed.
      if (!(error instanceof Error) || error.message !== "schedule_changed") throw error;
      const latest = await activeRow(owner, booking);
      if (
        latest?.status === "publishing" &&
        latest.id === booking.queueId &&
        sameSlot(latest.publish_at, booking.publishAt)
      )
        return { cancelled: false as const, reason: "in_flight" as const };
      return changed();
    }
    return { cancelled: true as const };
  }
  const result = await supabaseAdmin
    .from("scheduled_publishes")
    .update({ status: "cancelled", updated_at: new Date().toISOString() })
    .eq("user_id", owner)
    .eq("project_id", booking.projectId)
    .eq("asset_id", booking.assetId)
    .eq("id", booking.queueId)
    .eq("publish_at", booking.publishAt)
    .eq("status", booking.status)
    .select(projection)
    .abortSignal(AbortSignal.timeout(10000))
    .retry(false);
  const parsed = z.array(queueRow).max(1).safeParse(result.data);
  if (result.error !== null || !parsed.success) return changed();
  const row = parsed.data[0];
  if (!row) {
    const current = await activeRow(owner, booking);
    if (
      current?.status === "publishing" &&
      current.id === booking.queueId &&
      sameSlot(current.publish_at, booking.publishAt)
    )
      return { cancelled: false as const, reason: "in_flight" as const };
    return changed();
  }
  if (
    !inScope(row, owner, booking) ||
    row.id !== booking.queueId ||
    row.status !== "cancelled" ||
    !sameSlot(row.publish_at, booking.publishAt)
  )
    return changed();
  await updateMirror(owner, booking, booking);
  return { cancelled: true as const };
}

// This is display state only. The queue stays authoritative for firing.
// Once the boolean RPC is replaced, pass its original booking ID directly.
export async function mirrorAutomaticBooking(owner: string, scope: Scope, publishAt: string) {
  const row = await activeRow(owner, scope);
  if (!row || row.status !== "pending" || !sameSlot(row.publish_at, publishAt)) return changed();
  await updateMirror(
    owner,
    { ...scope, publishAt: row.publish_at, queueId: row.id },
    null,
    undefined,
    true,
  );
}

// A freshly saved target date does not prove that the loaded booking is current.
export async function checkPriorBooking(owner: string, asset: ContentAsset) {
  const scope = { assetId: asset.id, projectId: asset.projectId };
  const row = await activeRow(owner, scope);
  const status = asset.scheduledPublishStatus;
  if (status === "publishing") return changed();
  if (status !== "pending" && status !== "review_required") {
    if (
      row ||
      asset.scheduledPublishAt ||
      asset.scheduledPublishQueueId ||
      asset.scheduledPublishedUpdate
    )
      return changed();
    return null;
  }
  if (
    !row ||
    row.status !== status ||
    !mirrorMatches(asset, { ...scope, status, publishAt: row.publish_at, queueId: row.id })
  )
    return changed();
  return { id: row.id, publishAt: row.publish_at, status };
}
