import { isPublicationHold } from "./booking-transaction.server";
import { z } from "zod";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { serializePublicationWrite } from "./publication-write.server";
import { activeRow } from "./schedule-booking.server";
import { savedAssetKey } from "./schedule-snapshot";
import type { ContentAsset } from "./types";

type DeleteInput = {
  assetId: string;
  projectId: string;
  expectedRev: number;
  expectedAsset: string;
};

const workspace = z.object({
  meta: z.object({ rev: z.number().int().safe().nonnegative() }),
  entities: z.array(
    z.object({
      collection: z.string(),
      entity_id: z.string(),
      data: z.record(z.unknown()),
    }),
  ),
});

function unconfirmed(): never {
  throw new Error("delete_unconfirmed");
}

// Keep the storage key that assembly drops. A mismatched data.id must never
// select a different row for deletion. This read also avoids legacy backfills.
async function snapshot(owner: string) {
  try {
    const { data, error } = await supabaseAdmin
      .rpc("read_workspace_bundle", { p_user_id: owner })
      .abortSignal(AbortSignal.timeout(10000))
      .retry(false);
    if (error !== null) return unconfirmed();
    const { meta, entities } = workspace.parse(data);
    return {
      rev: meta.rev,
      size: entities.length,
      matching: (collection: string, id: string) =>
        entities.filter(
          (row) => row.collection === collection && (row.entity_id === id || row.data.id === id),
        ),
    };
  } catch {
    return unconfirmed();
  }
}

function armed(asset: ContentAsset) {
  // A past failed run can leave a sourceHeldPublishAt planning date.
  return (
    asset.scheduledPublishStatus === "pending" ||
    asset.scheduledPublishStatus === "review_required" ||
    asset.scheduledPublishStatus === "publishing" ||
    asset.scheduledPublishAt != null ||
    asset.scheduledPublishQueueId != null ||
    asset.scheduledPublishedUpdate != null
  );
}

// The authenticated handler supplies owner. Only a single matching content
// entity may be removed, even if unrelated workspace data is stale.
export function deleteSavedArticle(owner: string, input: DeleteInput) {
  return serializePublicationWrite(owner, async () => {
    const { assetId, projectId, expectedRev, expectedAsset } = input;
    if (
      !owner ||
      !assetId.trim() ||
      !projectId.trim() ||
      !Number.isSafeInteger(expectedRev + 1) ||
      expectedRev < 0
    )
      throw new Error("schedule_changed");
    const before = await snapshot(owner);
    const articles = before.matching("content", assetId);
    const projects = before.matching("projects", projectId);
    if (
      before.rev !== expectedRev ||
      projects.length !== 1 ||
      projects[0].entity_id !== projectId ||
      projects[0].data.id !== projectId ||
      articles.length !== 1 ||
      articles[0].entity_id !== assetId ||
      articles[0].data.id !== assetId ||
      articles[0].data.projectId !== projectId
    )
      throw new Error("schedule_changed");
    const asset = articles[0].data as unknown as ContentAsset;
    if ((await savedAssetKey(asset).catch(unconfirmed)) !== expectedAsset)
      throw new Error("schedule_changed");
    // A queue-only write on another server need not advance the workspace
    // revision. Keep this check last, but it is separate from the SQL delete.
    if (armed(asset) || (await activeRow(owner, { projectId, assetId }).catch(unconfirmed)))
      throw new Error("schedule_active");

    let result;
    try {
      result = await supabaseAdmin
        .rpc("apply_workspace_entity_batch", {
          p_user_id: owner,
          p_expected_rev: expectedRev,
          p_deletes: [{ collection: "content", entity_id: assetId }],
          p_upserts: [],
          p_meta: {},
        })
        .abortSignal(AbortSignal.timeout(10000))
        .retry(false);
    } catch {
      return unconfirmed();
    }
    if (isPublicationHold(result)) throw new Error("publication_in_flight");
    if (result?.error?.code === "40001") {
      if (result.error.message === "publication_in_flight") return unconfirmed();
      throw new Error("schedule_changed");
    }
    if (result?.error !== null || result.data !== expectedRev + 1) return unconfirmed();

    const after = await snapshot(owner);
    if (
      after.rev !== result.data ||
      after.size !== before.size - 1 ||
      after.matching("content", assetId).length
    )
      return unconfirmed();
    return { deleted: true as const, rev: result.data };
  });
}
