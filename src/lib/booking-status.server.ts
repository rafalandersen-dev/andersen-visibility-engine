import { z } from "zod";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import {
  bookingStatusInputSchema,
  bookingStatusSchema,
  type BookingStatus,
  type BookingStatusInput,
} from "./booking-status";
import { publicationVersion } from "./publication-version";
import { buildActiveInternalPaths } from "./publish-targets";
import {
  hasPriorPublication,
  scheduledUpdateRefusal,
  updateRefusal,
} from "./scheduled-published-updates";
import { instantKey } from "./schedule-instant";
import { savedAssetKey } from "./schedule-snapshot";
import type { ContentAsset, Project } from "./types";

function unconfirmed(): never {
  throw new Error("booking_unconfirmed");
}

const bundleSchema = z.object({
  meta: z.object({ rev: z.number().int().nonnegative().safe() }),
  entities: z.array(
    z.object({
      collection: z.string(),
      entity_id: z.string(),
      data: z.record(z.unknown()),
    }),
  ),
});

// Read the original entity keys. Workspace assembly drops them and its legacy
// fallback may write a backfill, neither of which is appropriate for a check.
async function snapshot(owner: string, input: BookingStatusInput) {
  const { data, error } = await supabaseAdmin
    .rpc("read_workspace_bundle", { p_user_id: owner })
    .abortSignal(AbortSignal.timeout(10000))
    .retry(false);
  if (error !== null) return unconfirmed();
  const { meta, entities } = bundleSchema.parse(data);
  if (meta.rev !== input.rev) return unconfirmed();
  function one(collection: string, id: string) {
    const rows = entities.filter(
      (e) => e.collection === collection && (e.entity_id === id || e.data.id === id),
    );
    if (rows.length !== 1 || rows[0].entity_id !== id || rows[0].data.id !== id)
      return unconfirmed();
    return rows[0].data;
  }
  const project = one("projects", input.projectId) as unknown as Project;
  const asset = one("content", input.assetId) as unknown as ContentAsset;
  if (asset.projectId !== project.id || (await savedAssetKey(asset)) !== input.savedAssetKey)
    return unconfirmed();
  const content = entities
    .filter((e) => e.collection === "content" && e.data.projectId === project.id)
    .map((e) => e.data as unknown as ContentAsset);
  return { asset, project, content };
}

const activeStatuses = ["pending", "publishing", "review_required"] as const;
const rowsSchema = z
  .array(
    z
      .object({
        id: z.string().uuid(),
        user_id: z.string(),
        project_id: z.string(),
        asset_id: z.string(),
        publish_at: z.string().refine((value) => instantKey(value) !== null),
        status: z.enum([...activeStatuses, "cancelled", "failed", "published"]),
      })
      .strict(),
  )
  .max(2);

// One statement observes both the old UUID and any replacement. A matching
// instant alone can never identify a cancellation or prove who created a row.
async function observe(owner: string, input: BookingStatusInput) {
  const { previous, assetId, projectId } = input;
  const query = supabaseAdmin
    .from("scheduled_publishes")
    .select("id,user_id,project_id,asset_id,publish_at,status", { count: "exact" })
    .eq("user_id", owner)
    .eq("project_id", projectId)
    .eq("asset_id", assetId);
  const filtered = previous
    ? query.or(`status.in.(${activeStatuses.join(",")}),id.eq.${previous.id}`)
    : query.in("status", activeStatuses);
  const { data, error, count } = await filtered
    .limit(2)
    .abortSignal(AbortSignal.timeout(10000))
    .retry(false);
  if (error !== null) return unconfirmed();
  const rows = rowsSchema.parse(data);
  if (count !== rows.length || new Set(rows.map((r) => r.id)).size !== rows.length)
    return unconfirmed();
  let active: BookingStatus["active"] = null;
  let prior: BookingStatus["previous"] = "unknown";
  for (const row of rows) {
    if (row.user_id !== owner || row.project_id !== projectId || row.asset_id !== assetId)
      return unconfirmed();
    if (
      previous &&
      previous.id === row.id &&
      instantKey(previous.publishAt) === instantKey(row.publish_at)
    ) {
      prior = row.status === "cancelled" ? "cancelled" : "other";
    }
    if (row.status === "cancelled" || row.status === "failed" || row.status === "published") {
      if (row.id !== previous?.id) return unconfirmed();
    } else {
      if (active) return unconfirmed();
      active = { id: row.id, publishAt: row.publish_at, status: row.status };
    }
  }
  return { active, previous: prior };
}

async function mirrorStatus(
  { asset, project, content }: Awaited<ReturnType<typeof snapshot>>,
  active: BookingStatus["active"],
): Promise<BookingStatus["mirror"]> {
  const {
    scheduledPublishAt: at,
    scheduledPublishQueueId: id,
    scheduledPublishStatus: status,
    scheduledPublishedUpdate: intent,
  } = asset;
  if (at === undefined && id === undefined && intent === undefined) {
    // A terminal result can keep an error and a source planning date. Neither
    // is an active booking or proof that a specific booking was cancelled.
    if (status === undefined) return active ? "missing" : "empty";
    if (!active && (status === "failed" || status === "published" || status === "cancelled"))
      return "empty";
  }
  if (
    !active ||
    status !== active.status ||
    instantKey(at ?? "") !== instantKey(active.publishAt) ||
    (id !== undefined && id !== active.id)
  )
    return "conflict";

  // Existing live articles require the original, version- and destination-bound
  // intent. Never create an intent from a queue observation or a past receipt.
  if (hasPriorPublication(asset)) {
    if (!intent || intent.queueId !== active.id || scheduledUpdateRefusal(asset, project))
      return "conflict";
    const version = await publicationVersion(
      asset,
      project,
      buildActiveInternalPaths(project, content),
    );
    if (updateRefusal(asset, intent, version.hash)) return "conflict";
  } else if (intent !== undefined) return "conflict";

  return id === undefined && !intent ? "legacy" : "matched";
}

// A point-in-time comparison, not an authorization to cancel, rebook or send.
// The workspace read and queue statement are independent database snapshots.
export async function inspectBookingStatus(
  owner: string,
  input: BookingStatusInput,
): Promise<BookingStatus> {
  try {
    z.string().uuid().parse(owner);
    const checked = bookingStatusInputSchema.parse(input);
    const saved = await snapshot(owner, checked);
    const queue = await observe(owner, checked);
    return bookingStatusSchema.parse({ ...queue, mirror: await mirrorStatus(saved, queue.active) });
  } catch {
    return unconfirmed();
  }
}
