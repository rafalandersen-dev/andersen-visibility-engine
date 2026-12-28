import { commitBooking, usesAtomicBookings } from "./booking-transaction.server";
import { savedAssetKey } from "./schedule-snapshot";
import { readWorkspaceRow } from "./workspace.server";
import { publicationVersion } from "./publication-version";
import { assertPublicationApproved } from "./publication-approval.server";
import { buildActiveInternalPaths } from "./publish-targets";
import { publishBlockers } from "./checklist";
import { scheduledUpdateIntent, scheduledUpdateRefusal } from "./scheduled-published-updates";
import type { ContentAsset, Project } from "./types";
import { assertLivePublicationAllowed } from "./publication-authority";
import { z } from "zod";

import { instantKey } from "./schedule-instant";
const bookingId = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const unconfirmed = () => new Error("schedule_unconfirmed");

/** The authenticated owner's manual scheduling action uses the saved exact
 * approval. Validate before replacing an existing schedule; the SQL transaction
 * then rechecks revision/approval and cancels+inserts atomically. */
export async function scheduleApprovedPublication(
  ownerId: string,
  projectId: string,
  assetId: string,
  publishAt: string,
  expectedRev?: number,
  expectedAsset?: string,
) {
  const expected = instantKey(publishAt);
  if (expected === null) throw new Error("Use a valid publish time with a time zone.");
  const row = await readWorkspaceRow(ownerId);
  if (expectedRev !== undefined && row?.rev !== expectedRev) throw new Error("schedule_changed");
  const content = (row?.data.content as ContentAsset[] | undefined) ?? [];
  const asset = content.find((a) => a.id === assetId && a.projectId === projectId);
  const project = (row?.data.projects as Project[] | undefined)?.find((p) => p.id === projectId);
  if (!row || !asset || !project) throw new Error("Content asset not found in your workspace.");
  if (
    expectedAsset !== undefined &&
    (content.filter((a) => a.id === assetId).length !== 1 ||
      (await savedAssetKey(asset)) !== expectedAsset)
  )
    throw new Error("schedule_changed");
  const paths = buildActiveInternalPaths(
    project,
    content.filter((a) => a.projectId === projectId),
  );
  assertLivePublicationAllowed(asset, project);
  await assertPublicationApproved(ownerId, asset, project, paths);
  if (publishBlockers(asset, project, content).length)
    throw new Error("Resolve the article's publication checks before scheduling it.");
  // A live article is only ever scheduled as an update of its existing CMS object.
  const unresolved = scheduledUpdateRefusal(asset, project);
  if (unresolved) throw new Error(unresolved);
  const version = await publicationVersion(asset, project, paths);
  const atomic = usesAtomicBookings();
  if (
    atomic &&
    (expectedAsset === undefined ||
      expectedRev === undefined ||
      (row.data.projects as Project[]).filter((p) => p.id === projectId).length !== 1)
  )
    throw new Error("schedule_changed");
  if (expectedAsset !== undefined) {
    const { checkPriorBooking } = await import("./schedule-booking.server");
    const prior = await checkPriorBooking(ownerId, asset);
    if (atomic) {
      const confirmed = await commitBooking({
        owner: ownerId,
        project,
        content,
        assetId,
        action: "manual",
        rev: row.rev,
        expectedAsset,
        expectedHash: version.hash,
        prior,
        requested: publishAt,
        lease: null,
      });
      const { user_id: _owner, rev: _rev, ...queued } = confirmed;
      return {
        ...queued,
        mirrored: true as const,
        updateIntent: scheduledUpdateIntent(asset, queued.id, version.hash),
      };
    }
  }
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const db = supabaseAdmin as unknown as {
    rpc(
      name: string,
      args: Record<string, unknown>,
    ): PromiseLike<{ data: unknown; error: unknown }>;
  };
  let result;
  try {
    result = await db.rpc("schedule_approved_publication", {
      p_user: ownerId,
      p_project: projectId,
      p_asset: assetId,
      p_expected: row.rev,
      p_hash: version.hash,
      p_publish: publishAt,
    });
  } catch {
    // The replacement may already have committed. Never submit it twice.
    throw unconfirmed();
  }
  if (result?.error !== null) throw unconfirmed();
  const confirmed = z
    .object({
      id: z.string().regex(bookingId),
      user_id: z.literal(ownerId),
      project_id: z.literal(projectId),
      asset_id: z.literal(assetId),
      publish_at: z.string().refine((value) => instantKey(value) === expected),
      status: z.literal("pending"),
      attempts: z.literal(0),
      created_at: z.string().refine((value) => instantKey(value) !== null),
      claimed_at: z.null().optional(),
      last_error: z.null().optional(),
      published_at: z.null().optional(),
    })
    .safeParse(result.data);
  if (!confirmed.success) throw unconfirmed();
  const { user_id: _owner, claimed_at: _claim, ...queued } = confirmed.data;
  // `asset` is the snapshot the RPC just verified by exact revision and version
  // hash, so an already-live asset here arms an UPDATE bound to this queue row.
  return { ...queued, updateIntent: scheduledUpdateIntent(asset, queued.id, version.hash) };
}
