import { PublishNotPossibleError } from "./publish-outcome";
import { effectivePublishMode } from "./publish-targets";
import type { ContentAsset, Project } from "./types";

/** Check the saved live-publishing settings in addition to the version grant.
 * Draft deliveries remain available. A status change can withdraw consent
 * without changing the reviewed body or its version. */
export function assertLivePublicationAllowed(asset: ContentAsset, project: Project) {
  if (effectivePublishMode(project) !== "manualLive")
    throw new PublishNotPossibleError(
      "Enable live publishing in Project Setup before sending or scheduling this article.",
    );
  if (asset.status !== "Approved" && asset.status !== "Exported")
    throw new PublishNotPossibleError(
      asset.status === "Rejected"
        ? "You rejected this draft, so it was not published."
        : "This draft is no longer approved. Approve it again before publishing.",
    );
}
