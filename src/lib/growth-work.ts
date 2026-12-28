import type { ContentAsset, Opportunity } from "./types";
import { isOnCalendar } from "./workspace-schedule";
import { isDropped, linkedAssetFor, pipelineStage } from "./pipeline";

/** Same execution truth as Plan. Legacy "approved" is never a publication. */
export function growthWork(opportunities: Opportunity[], content: ContentAsset[]) {
  const active = opportunities.filter((item) => !isDropped(item) && item.status !== "archived");
  const byOpportunity = new Map(active.map((item) => [item.id, linkedAssetFor(item, content)]));
  const rows = active.map((item) => ({
    item,
    asset: byOpportunity.get(item.id),
    stage: pipelineStage({ opportunity: item, asset: byOpportunity.get(item.id) }),
  }));
  // Match Plan's calendar independently of the opportunity's visibility. A live
  // article can have a pending update without becoming a first publication again.
  const scheduled = content
    .filter(isOnCalendar)
    .filter((asset) => Number.isFinite(Date.parse(asset.scheduledPublishAt!)))
    .sort((a, b) => Date.parse(a.scheduledPublishAt!) - Date.parse(b.scheduledPublishAt!));
  const published =
    content.filter((asset) => pipelineStage({ asset }) === "live").length +
    rows.filter((row) => row.stage === "live_missing").length;
  return { rows, byOpportunity, scheduled, published };
}

export function contentCover(asset: ContentAsset): string | undefined {
  return asset.featuredImage?.url ?? asset.images?.find((image) => image.url)?.url;
}
