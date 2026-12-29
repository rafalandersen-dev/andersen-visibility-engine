import type { ContentAsset } from "./types";
/** Older articles may have only one of the two link fields. Never choose
 * between conflicting links, even if only one opportunity still exists. */
export function publicationActionId(
  asset: Pick<ContentAsset, "opportunityId" | "sourceOpportunityId">,
): string | null {
  const { opportunityId: linked, sourceOpportunityId: source } = asset;
  if (linked !== undefined && source !== undefined && linked !== source) return null;
  const id = linked ?? source;
  return typeof id === "string" && id.length > 0 && id === id.trim() ? id : null;
}
