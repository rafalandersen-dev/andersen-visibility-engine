import { hasPriorPublication } from "./scheduled-published-updates";
import { publishBlockers } from "./checklist";
import { assertPublicationApproved } from "./publication-approval.server";
import { assertLivePublicationAllowed } from "./publication-authority";
import { publicationVersion, samePublicationVersion } from "./publication-version";
import { findAssetAndProject, PublishNotPossibleError } from "./publish-outcome";
import { buildActiveInternalPaths } from "./publish-targets";
import type { ContentAsset, Project } from "./types";
import { readWorkspaceRow } from "./workspace.server";

export function customDraftHeld() {
  return new PublishNotPossibleError(
    "The site accepted the draft. Milo could not confirm the same approved version and destination, so it stopped before going live. Inspect the destination and publication history before resending.",
  );
}

/** A custom connector acknowledges a draft separately from the live operation.
 * Recheck the grant and the actual deliverable before giving that second order.
 * Even a transient read failure here must never replay the accepted draft. */
export async function recheckCustomDraft(
  ownerId: string,
  asset: ContentAsset,
  project: Project,
  paths: string[],
  receivedId: string,
) {
  try {
    if (
      hasPriorPublication(asset) &&
      asset.publishExternalId &&
      receivedId &&
      receivedId !== asset.publishExternalId
    )
      throw customDraftHeld();
    const row = await readWorkspaceRow(ownerId);
    if (!row) throw customDraftHeld();
    const saved = findAssetAndProject(row.data, asset.id);
    if (saved.project.id !== project.id) throw customDraftHeld();
    assertLivePublicationAllowed(saved.asset, saved.project);
    const content = row.data.content as ContentAsset[];
    if (publishBlockers(saved.asset, saved.project, content).length) throw customDraftHeld();
    const currentPaths = buildActiveInternalPaths(
      saved.project,
      content.filter((item) => item.projectId === project.id),
    );
    const [sent, current] = await Promise.all([
      publicationVersion(asset, project, paths),
      publicationVersion(saved.asset, saved.project, currentPaths),
    ]);
    if (!samePublicationVersion(sent, current)) throw customDraftHeld();
    await assertPublicationApproved(ownerId, saved.asset, saved.project, currentPaths);
    return saved;
  } catch {
    throw customDraftHeld();
  }
}
