import type { ContentAsset } from "./types";
import type { OperationalNotificationRow } from "./operational-notifications.server";
import { matchesFailedUpdate } from "./publish-outcome";
import { hasPriorPublication } from "./scheduled-published-updates";

type Notice = Pick<
  OperationalNotificationRow,
  "kind" | "target_id" | "project_id" | "due_at" | "detail" | "active"
>;

// A link selects only an article and a panel. It cannot carry a booking,
// change the active project or assert that an old failure is still current.
export function notificationEditorSearch(item: Pick<Notice, "kind" | "target_id">) {
  if (item.kind === "publication_failed") return { id: item.target_id, panel: "publish" as const };
  if (item.kind === "approval_due") return { id: item.target_id };
}

export function isUpdateNotice(item: Notice, content: readonly ContentAsset[]) {
  if (!item.active || item.kind !== "publication_failed" || !item.detail.queueId || !item.due_at)
    return false;
  const matches = content.filter((asset) => asset.id === item.target_id);
  return (
    matches.length === 1 &&
    matches[0].projectId === item.project_id &&
    matchesFailedUpdate(matches[0], item.detail.queueId, item.due_at)
  );
}

// The workspace can still show the saved time after a queue failure. Give
// neutral advice for a bound update even then, without declaring it failed.
export function needsUpdateReminder(asset: ContentAsset) {
  if (!hasPriorPublication(asset)) return false;
  const status = asset.scheduledPublishStatus;
  return (
    status === "failed" ||
    status === "review_required" ||
    ((status === "pending" || status === "publishing") && !!asset.scheduledPublishedUpdate?.queueId)
  );
}
