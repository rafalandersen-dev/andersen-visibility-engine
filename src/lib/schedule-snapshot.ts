import type { ContentAsset, ScheduledPublish } from "./types";
import { instantKey } from "./schedule-instant";
import { stableStringify } from "./workspace-entities";

// A successful unrelated save can advance the client revision without
// hydrating another tab's article. Bind destructive intent to the article too.
export async function savedAssetKey(asset: ContentAsset): Promise<string> {
  const bytes = new TextEncoder().encode(stableStringify(asset));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (n) => n.toString(16).padStart(2, "0")).join("");
}

export function confirmedSlot(
  content: ContentAsset[],
  expected: Pick<ContentAsset, "id" | "projectId">,
  booking: ScheduledPublish | null,
) {
  const matches = content.filter((a) => a.id === expected.id);
  const asset = matches[0];
  if (matches.length !== 1 || asset.projectId !== expected.projectId) return false;
  if (!booking)
    return (
      !asset.scheduledPublishStatus &&
      !asset.scheduledPublishAt &&
      !asset.scheduledPublishedUpdate &&
      !asset.scheduledPublishQueueId
    );
  const key = instantKey(booking.publishAt);
  return (
    booking.projectId === asset.projectId &&
    booking.assetId === asset.id &&
    booking.status === "pending" &&
    asset.scheduledPublishStatus === "pending" &&
    !!booking.id &&
    asset.scheduledPublishQueueId === booking.id &&
    (!asset.scheduledPublishedUpdate || asset.scheduledPublishedUpdate.queueId === booking.id) &&
    key !== null &&
    key === instantKey(asset.scheduledPublishAt ?? "")
  );
}
