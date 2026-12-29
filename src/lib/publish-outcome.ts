import { publicationActionId } from "./publication-action";
export { publicationActionId } from "./publication-action";
/**
 * Pure workspace-blob transforms used by the scheduled-publish runner.
 *
 * Deliberately free of server imports (no createServerFn, no supabaseAdmin) so
 * the decision logic — which asset, which project, what the blob looks like
 * afterwards — is unit-testable without a database or a request context.
 */
import { hasPriorPublication } from "./scheduled-published-updates";
import { z } from "zod";
import { instantKey } from "./schedule-instant";
import type {
  ContentAsset,
  Opportunity,
  Project,
  WordPressPublishResult,
  ShopifyPublishResult,
} from "./types";
import type { WorkspaceData } from "./workspace.server";

/** Thrown when the asset/project cannot support a publish at all (never retried). */
export class PublishNotPossibleError extends Error {
  readonly permanent = true;
  constructor(message: string) {
    super(message);
    this.name = "PublishNotPossibleError";
  }
}

/** Only emitted by approval preflight, before any publication connector dispatch. */
export class PublishPreflightCapacityError extends Error {
  readonly preflightCapacity = true;
  constructor() {
    super(
      "Image verification is temporarily unavailable; publication has not started. Try again shortly.",
    );
    this.name = "PublishPreflightCapacityError";
  }
}

export function isPublishPreflightCapacityError(error: unknown): boolean {
  return Boolean(
    error &&
    typeof error === "object" &&
    (error as { preflightCapacity?: unknown }).preflightCapacity === true,
  );
}

/**
 * Thrown when the connector call SUCCEEDED — the post is live — but recording
 * that outcome in the workspace failed (rev conflict exhausted, DB error).
 *
 * Must never be retried. A retry re-runs the connector call, and because the
 * returned post id was never persisted, WordPress and Shopify take their CREATE
 * branch and put a SECOND copy of the article on the customer's site. Parking
 * the row and telling the user what happened is the only safe outcome.
 */
export class PublishRecordingFailedError extends Error {
  readonly permanent = true;
  constructor(
    message: string,
    readonly liveUrl?: string,
  ) {
    super(message);
    this.name = "PublishRecordingFailedError";
  }
}

/** A second storage failure must not replace a permanent connector warning. */
export async function persistManualPublicationFailure(
  result: { recordingFailed?: boolean; liveUrl?: string },
  message: string,
  persist: () => Promise<unknown>,
): Promise<never> {
  try {
    await persist();
  } catch (error) {
    if (!result.recordingFailed) throw error;
    throw new PublishRecordingFailedError(
      `${message} The returned destination details could not be saved. Do not publish again; inspect the destination and publication history.`,
      result.liveUrl,
    );
  }
  if (result.recordingFailed) throw new PublishRecordingFailedError(message, result.liveUrl);
  throw new Error(message);
}

/** True for any error the runner must not retry, across module boundaries. */
export function isPermanentPublishError(e: unknown): boolean {
  return Boolean(e && typeof e === "object" && (e as { permanent?: unknown }).permanent === true);
}

/**
 * A connector call that failed in a way we can classify.
 *
 * `retryable` means we can PROVE nothing was created on the customer's site —
 * only then is another attempt safe, because WordPress and Shopify create a new
 * post whenever no external id is supplied. Anything ambiguous (a timeout, a
 * 5xx, an unparseable body) may have been processed by the far end, so it is
 * permanent by construction: parking the row and telling the user beats risking
 * a second live copy.
 */
export class PublishTransportError extends Error {
  readonly permanent: boolean;
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly status?: number,
  ) {
    super(message);
    this.name = "PublishTransportError";
    this.permanent = !retryable;
  }
}

/**
 * Classify an HTTP response from a publishing connector.
 *
 * 401/403 — credentials are wrong or were rotated. Permanent: retrying twice
 *   more cannot fix it and only delays telling the user, so it fails on the
 *   first attempt instead of burning the whole budget.
 * 404 — wrong URL / REST API disabled. Permanent, same reasoning.
 * 408/499 — the request timed out or the connection closed. Hold for review.
 * other 4xx — the far end rejected the request before acting on it, so nothing
 *   was created. Safe to retry.
 * 5xx — the request may have been applied before the error. Ambiguous, park.
 */
export function classifyHttpFailure(status: number, message: string): PublishTransportError {
  if (status === 401 || status === 403) return new PublishTransportError(message, false, status);
  if (status === 404 || status === 408 || status === 499)
    return new PublishTransportError(message, false, status);
  if (status >= 400 && status < 500) return new PublishTransportError(message, true, status);
  return new PublishTransportError(message, false, status);
}

export const PUBLICATION_UNCONFIRMED =
  "Milo could not confirm the website response. Inspect the destination and publication history before sending again.";

/** A network error, abort or unparseable body — outcome unknown, never retried. */
export function ambiguousTransportFailure(message: string): PublishTransportError {
  return new PublishTransportError(message, false);
}

function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

/** Locate an asset and its project inside the raw workspace blob. */
export function findAssetAndProject(
  data: WorkspaceData,
  assetId: string,
): { asset: ContentAsset; project: Project } {
  const asset = asArray<ContentAsset>(data.content).find((c) => c?.id === assetId);
  if (!asset) throw new PublishNotPossibleError("The content asset no longer exists.");
  const project = asArray<Project>(data.projects).find((p) => p?.id === asset.projectId);
  if (!project) throw new PublishNotPossibleError("The project for this content no longer exists.");
  return { asset, project };
}

/**
 * Fields the scheduling queue mirrors onto the asset. Cleared together whenever
 * a schedule stops being live (cancelled, published, or failed) — a stale
 * `scheduledPublishAt` would keep deriving the item to "Scheduled" and keep
 * promising a go-live that will never happen.
 */
export const CLEARED_SCHEDULE_FIELDS: Partial<ContentAsset> = {
  sourceHeldPublishAt: undefined,
  scheduledPublishAt: undefined,
  scheduledPublishQueueId: undefined,
  scheduledPublishStatus: undefined,
  scheduledUpdateFailure: undefined,
  scheduledPublishedUpdate: undefined,
};

/** Legacy and automatic mirrors can have only the time. Each recorded ID
 * must independently match, even when a replacement reused the instant. */
export function matchesScheduledBooking(
  asset: ContentAsset,
  booking: { queueId: string; publishAt: string },
): boolean {
  return (
    asset.scheduledPublishStatus === "pending" &&
    instantKey(booking.publishAt) !== null &&
    instantKey(asset.scheduledPublishAt ?? "") === instantKey(booking.publishAt) &&
    (asset.scheduledPublishQueueId === undefined ||
      asset.scheduledPublishQueueId === booking.queueId) &&
    (!asset.scheduledPublishedUpdate || asset.scheduledPublishedUpdate.queueId === booking.queueId)
  );
}

const incidentId = z.string().uuid();

/** Correlate an alert with the saved article. The caller must independently
 * confirm its owner, project, asset and the actual failed row. This check
 * neither proves delivery nor grants permission to send an update. */
export function matchesFailedUpdate(
  asset: ContentAsset,
  queueId: string,
  publishAt: string,
): boolean {
  if (!hasPriorPublication(asset) || !incidentId.safeParse(queueId).success) return false;
  const slot = instantKey(publishAt);
  if (!slot) return false;
  if (asset.scheduledPublishStatus === "failed") {
    const ref = asset.scheduledUpdateFailure;
    return (
      !!ref &&
      ref.queueId === queueId &&
      instantKey(ref.publishAt) === slot &&
      asset.scheduledPublishQueueId === undefined &&
      asset.scheduledPublishAt === undefined &&
      asset.scheduledPublishedUpdate === undefined
    );
  }
  // The queue can already be parked even if the workspace write was interrupted.
  return (
    asset.scheduledUpdateFailure === undefined &&
    asset.scheduledPublishedUpdate?.queueId === queueId &&
    matchesScheduledBooking(asset, { queueId, publishAt })
  );
}

/**
 * Patch one asset inside the blob, immutably. Touches nothing else.
 *
 * Use this for every write that is NOT a confirmed successful publish —
 * failures, cancellations, status mirroring. It deliberately cannot promote an
 * opportunity: see applyPublishSuccess for why that separation matters.
 */
export function applyAssetPatch(
  data: WorkspaceData,
  assetId: string,
  assetPatch: Partial<ContentAsset>,
): WorkspaceData {
  // Stamp updatedAt (review MEDIUM-2, entity migration): the per-entity
  // newer-wins trigger arbitrates by this field — without the bump, a tab
  // whose copy predates this cron write could silently overwrite the publish
  // outcome on its next save (erasing liveUrl/publishStatus → double publish).
  const stampedPatch = { updatedAt: new Date().toISOString(), ...assetPatch };
  const content = asArray<ContentAsset>(data.content).map((c) =>
    c?.id === assetId ? { ...c, ...stampedPatch } : c,
  );
  return { ...data, content };
}

export type PublicationReceiptLink = Readonly<{
  projectId: string;
  assetId: string;
  actionId: string;
  currentContentAssetId?: string;
  status: Opportunity["status"];
  createdAt?: string;
  version?: number;
  approvedContentVersionId?: string;
}>;

// The workspace is untyped at runtime. Recognize active lifecycle values
// (including pre-migration names) explicitly so an unknown state stays put.
const unpublished = new Set<Opportunity["status"]>([
  "captured",
  "prioritized",
  "scheduled",
  "drafting",
  "in_review",
  "approved",
  "New",
  "In Brief",
  "Drafting",
  "Linked",
]);

/** Capture the original first-send link before dispatch. A receipt belongs
 * to the article even when the plan has no unambiguous item to advance. */
export function publicationReceiptLink(
  asset: ContentAsset,
  opportunities: unknown,
): PublicationReceiptLink | null {
  const actionId = publicationActionId(asset);
  if (
    !actionId ||
    typeof asset.id !== "string" ||
    !asset.id.trim() ||
    typeof asset.projectId !== "string" ||
    !asset.projectId.trim()
  )
    return null;
  const rows = asArray<Opportunity>(opportunities).filter((o) => o?.id === actionId);
  if (rows.length !== 1) return null;
  const o = rows[0];
  if (
    o.projectId !== asset.projectId ||
    (o.currentContentAssetId !== undefined && o.currentContentAssetId !== asset.id) ||
    o.archivedAt ||
    o.deletedAt ||
    !unpublished.has(o.status) ||
    o.publishedAt ||
    o.canonicalUrl ||
    o.resultSnapshotId ||
    (o.measurementStatus !== undefined && o.measurementStatus !== "not_started")
  )
    return null;
  return {
    projectId: asset.projectId,
    assetId: asset.id,
    actionId,
    currentContentAssetId: o.currentContentAssetId,
    status: o.status,
    createdAt: o.createdAt,
    version: o.version,
    approvedContentVersionId: o.approvedContentVersionId,
  };
}

/** Re-evaluate against the newest workspace on every revision retry. An
 * absent link at dispatch must not be acquired from a newly created row. */
export function matchingPublicationActionId(
  link: PublicationReceiptLink | null,
  asset: ContentAsset,
  opportunities: unknown,
): string | null {
  if (!link) return null;
  const current = publicationReceiptLink(asset, opportunities);
  return current &&
    current.projectId === link.projectId &&
    current.assetId === link.assetId &&
    current.actionId === link.actionId &&
    current.currentContentAssetId === link.currentContentAssetId &&
    current.status === link.status &&
    current.createdAt === link.createdAt &&
    current.version === link.version &&
    current.approvedContentVersionId === link.approvedContentVersionId
    ? link.actionId
    : null;
}

/**
 * Patch the asset AND promote its linked opportunity to published — the same
 * bookkeeping the editor does after a manual publish. Without it the Plan board
 * would leave a shipped item sitting in "Approved".
 *
 * Split from applyAssetPatch deliberately. The previous combined version keyed
 * the opportunity promotion off `asset.liveUrl` being truthy, which meant that
 * recording a FAILED publish on an asset that had been live since an earlier
 * run silently re-stamped the opportunity as freshly published — resetting
 * measurementStatus and overwriting publishedAt with a stale timestamp. The
 * promotion is now driven by the caller knowing it succeeded, never inferred.
 */
export function applyPublishSuccess(
  data: WorkspaceData,
  assetId: string,
  assetPatch: Partial<ContentAsset>,
  originalLink?: PublicationReceiptLink | null,
): WorkspaceData {
  const matches = asArray<ContentAsset>(data.content).filter((c) => c?.id === assetId);
  if (matches.length !== 1) return data;
  const before = matches[0];
  const next = applyAssetPatch(data, assetId, assetPatch);
  // A previously saved URL is not evidence for a new first publication.
  if (!assetPatch.liveUrl || !assetPatch.livePublishedAt) return next;
  const asset = { ...before, ...assetPatch };
  const link =
    originalLink === undefined ? publicationReceiptLink(before, data.opportunities) : originalLink;
  const oppId = matchingPublicationActionId(link, asset, data.opportunities);
  if (!oppId) return next;

  return {
    ...next,
    opportunities: asArray<Record<string, unknown>>(data.opportunities).map((o) =>
      o?.id === oppId && o.projectId === asset.projectId
        ? {
            ...o,
            status: "published",
            currentContentAssetId: asset.id,
            canonicalUrl: asset.liveUrl,
            publishedAt: asset.livePublishedAt,
            measurementStatus: "collecting",
          }
        : o,
    ),
  };
}

/** A parked source hold retains intent without pretending a failed queue will fire. */
export function scheduledPublishFailurePatch(
  asset: ContentAsset,
  message: string,
  terminal: boolean,
  preserveSourceSchedule: boolean,
  booking?: { queueId: string; publishAt: string },
): Partial<ContentAsset> {
  if (!terminal) return { scheduledPublishError: message };
  return {
    scheduledPublishStatus: "failed",
    // The failed update can still be inspected after the armed fields are cleared.
    // Copy only the exact row reference, never a delivery object or a retry instruction.
    scheduledUpdateFailure:
      booking &&
      asset.scheduledPublishedUpdate?.queueId === booking.queueId &&
      matchesScheduledBooking(asset, booking)
        ? { queueId: booking.queueId, publishAt: booking.publishAt }
        : undefined,
    scheduledPublishError: message,
    scheduledPublishAt: undefined,
    scheduledPublishQueueId: undefined,
    scheduledPublishedUpdate: undefined,
    ...(preserveSourceSchedule
      ? { sourceHeldPublishAt: asset.scheduledPublishAt ?? asset.sourceHeldPublishAt }
      : {}),
  };
}

/** Preserve identities from a returned live publication without claiming recording succeeded. */
export function retainedManualPublicationPatch(
  result: WordPressPublishResult | ShopifyPublishResult,
  platform: "wordpress" | "shopify",
): Partial<ContentAsset> {
  if (!result.recordingFailed) return {};
  const common: Partial<ContentAsset> = {
    publishPlatform: platform,
    ...(result.liveUrl ? { liveUrl: result.liveUrl } : {}),
  };
  if (platform === "wordpress") {
    const r = result as WordPressPublishResult;
    return {
      ...common,
      ...(r.postId ? { wordpressPostId: r.postId, publishExternalId: String(r.postId) } : {}),
      ...(r.postType ? { wordpressPostType: r.postType } : {}),
    };
  }
  const r = result as ShopifyPublishResult;
  return {
    ...common,
    ...(r.articleId ? { shopifyArticleId: r.articleId, publishExternalId: r.articleId } : {}),
    ...(r.articleGid ? { shopifyArticleGid: r.articleGid } : {}),
    ...(r.blogId ? { shopifyBlogId: r.blogId } : {}),
    ...(r.blogGid ? { shopifyBlogGid: r.blogGid } : {}),
    ...(r.handle ? { shopifyHandle: r.handle } : {}),
  };
}
