/**
 * Server-side publish orchestration for the scheduled-publish runner.
 *
 * The browser path (`publishContentLive` in mock-ai.ts) reads the client store,
 * branches per connector, and writes the outcome back through the Zustand store
 * + `saveWorkspaceNow()`. The cron runner has neither a store nor a session, so
 * this module does the same job against the database: read the workspace blob,
 * branch on the same shared helpers, call the same connector transport, then
 * write the outcome back through the rev-guarded `mutateWorkspace`.
 *
 * The connector *transport* and the *target* decisions are deliberately shared
 * with the browser path (`publish-targets.ts`, `*Direct` functions) so a
 * scheduled publish and a manual one can never diverge.
 */
import {
  mutateWorkspace as mutateWorkspaceUnserialized,
  type WorkspaceData,
} from "./workspace.server";
import { serializePublicationWrite } from "./publication-write.server";
import { z } from "zod";
import { instantKey, claimAtOrAfterSlot } from "./schedule-instant";
import { hasPriorPublication } from "./scheduled-published-updates";
import { assertLivePublicationAllowed } from "./publication-authority";
import { publicationVersionPayload } from "./publication-version";
const mutateWorkspace: typeof mutateWorkspaceUnserialized = (userId, mutate) =>
  serializePublicationWrite(userId, () => mutateWorkspaceUnserialized(userId, mutate));
import { draftPayloadFor, publishDraftDirect, publishLiveDirect } from "./publish.functions";
import { publishWordPressLiveDirect } from "./wordpress.functions";
import { upsertArticle } from "./shopify.functions";
import {
  buildActiveInternalPaths,
  isShopify,
  isWordPress,
  shopifyArticleArgs,
  shopifyBlogFor,
  wpPostTypeFor,
  wpPublishArgs,
} from "./publish-targets";
import { unresolvedInternalLinks } from "./markdown";
import { publishBlockers } from "./checklist";
import {
  applyAssetPatch,
  matchesScheduledBooking,
  scheduledPublishFailurePatch,
  applyPublishSuccess,
  publicationReceiptLink,
  findAssetAndProject,
  CLEARED_SCHEDULE_FIELDS,
  PublishNotPossibleError,
  PublishRecordingFailedError,
  PublishTransportError,
} from "./publish-outcome";
import {
  firingUpdateIntent,
  isLivePublished,
  liveIdentity,
  scheduledUpdateRefusal,
  updateRefusal,
} from "./scheduled-published-updates";
import type { ContentAsset, Project } from "./types";

export {
  PublishNotPossibleError,
  PublishRecordingFailedError,
  isPermanentPublishError,
  findAssetAndProject,
} from "./publish-outcome";

export interface ServerPublishResult {
  liveUrl: string;
  publishedAt: string;
  platform: "wordpress" | "shopify" | "customEndpoint";
}

// Confined to a single worker call. Never include the predicate or its inputs
// in errors, provider requests, stored records or client responses.
export type FailureTarget = {
  matches?: (asset: ContentAsset, project: Project) => boolean;
};

const claimedQueueId = z.string().uuid();

function uniqueScheduledTarget(data: WorkspaceData, assetId: string, projectId: string) {
  return (
    Array.isArray(data.content) &&
    data.content.filter((item) => item?.id === assetId).length === 1 &&
    Array.isArray(data.projects) &&
    data.projects.filter((item) => item?.id === projectId).length === 1
  );
}

// The automatic queue transaction can commit before a separate editor
// write times out. The database claim remains authoritative for a first
// send only. A planned slot never cancels a conflicting schedule or hold.
function automaticFirstSend(
  asset: ContentAsset,
  project: Project,
  publishAt: string,
  claimedAt?: string,
) {
  if (
    project.autoScheduler?.enabled !== true ||
    project.autoScheduler.mode !== "auto_publish" ||
    asset.status !== "Approved" ||
    asset.scheduledPublishAt !== undefined ||
    asset.scheduledPublishStatus !== undefined ||
    asset.scheduledPublishQueueId !== undefined ||
    asset.scheduledPublishError !== undefined ||
    asset.scheduledPublishedUpdate !== undefined ||
    asset.scheduledUpdateFailure !== undefined ||
    asset.sourceHeldPublishAt !== undefined ||
    asset.livePublishStatus !== undefined ||
    asset.livePublishAttemptedAt ||
    asset.autoPublishAttemptedAt ||
    asset.livePublishedAt ||
    asset.liveUrl ||
    asset.wordpressPostId ||
    asset.shopifyArticleGid ||
    asset.publishExternalId ||
    asset.republishTargetUrl
  )
    return false;
  return (
    claimAtOrAfterSlot(publishAt, claimedAt) &&
    instantKey(asset.autoSchedulerPlannedAt ?? "") === instantKey(publishAt)
  );
}

/** Never let an old queue entry follow an asset into a different project. */
function scheduledTarget(data: WorkspaceData, assetId: string, projectId: string) {
  const target = findAssetAndProject(data, assetId);
  if (!projectId || target.project.id !== projectId)
    throw new PublishNotPossibleError("This article no longer belongs to the scheduled project.");
  return target;
}

// Local comparison only. A delayed receipt belongs to its original booking,
// live object and site. A later edit to unrelated fields is harmless.
function receiptTarget(asset: ContentAsset, project: Project) {
  const intent = asset.scheduledPublishedUpdate;
  const destination = isWordPress(project)
    ? [project.wordpress?.siteUrl, wpPostTypeFor(asset, project)]
    : isShopify(project)
      ? [project.shopify?.shopDomain, shopifyBlogFor(asset, project)]
      : [project.publishEndpoint, project.livePublishEndpoint];
  return JSON.stringify([
    asset.projectId,
    asset.createdAt,
    asset.status,
    asset.opportunityId,
    asset.sourceOpportunityId,
    project.connectorType,
    project.websiteUrl,
    destination,
    asset.publishDestinationType ?? project.defaultDestinationType,
    asset.republishTargetUrl,
    liveIdentity(asset),
    asset.livePublishedAt,
    asset.livePublishStatus,
    asset.livePublishAttemptedAt,
    asset.autoPublishAttemptedAt,
    asset.sourceHeldPublishAt,
    asset.scheduledPublishStatus,
    instantKey(asset.scheduledPublishAt ?? "") ?? asset.scheduledPublishAt,
    asset.scheduledPublishQueueId,
    asset.autoSchedulerPlannedAt,
    intent?.queueId,
    intent?.identity,
    intent?.versionHash,
    asset.scheduledUpdateFailure?.queueId,
    asset.scheduledUpdateFailure?.publishAt,
  ]);
}

/**
 * Run the connector call for one asset. Pure I/O against the external site —
 * no workspace writes, so the caller decides how to record the outcome.
 */
async function runConnectorPublishTransport(
  asset: ContentAsset,
  project: Project,
  userId: string,
  knownInternalPaths: string[] = [],
): Promise<{
  result: ServerPublishResult;
  assetPatch: Partial<ContentAsset>;
  savedDraftId?: string;
}> {
  const publishedAt = new Date().toISOString();

  // Link-safety gate for EVERY connector, including the custom endpoint (which
  // sends raw markdown downstream and so never passes through markdownToHtml).
  // An unresolved internal link is a permanent condition until the author fixes
  // it in the editor — retrying on a timer would never resolve it — so this is a
  // PublishNotPossibleError, which the runner parks rather than requeues.
  const unresolved = unresolvedInternalLinks(asset.markdown ?? "", new Set(knownInternalPaths));
  if (unresolved.length) {
    throw new PublishNotPossibleError(
      `This article has ${unresolved.length} unverified internal link${
        unresolved.length === 1 ? "" : "s"
      } (${unresolved.join(", ")}). Resolve them in the editor before publishing.`,
    );
  }

  if (isWordPress(project)) {
    const args = wpPublishArgs(asset, project, knownInternalPaths);
    // Service-role store first, legacy workspace field as fallback (P0-3):
    // migrated projects carry only the applicationPasswordSet marker in the
    // workspace blob, so the transport credential comes from the resolver.
    const { resolveWordPressAppPassword } = await import("./publish-secret.server");
    args.applicationPassword = await resolveWordPressAppPassword(userId, project);
    const res = await publishWordPressLiveDirect(args);
    if (!res.success) {
      // Retry only when the connector proved nothing was created.
      throw new PublishTransportError(
        res.error || "WordPress could not publish the article.",
        res.retryable === true,
      );
    }
    // A missing liveUrl is NOT a failure: the post exists (we have its id), the
    // API just did not echo a permalink. Throwing here would requeue the row and
    // publish a second copy on the next tick.
    return {
      result: { liveUrl: res.liveUrl ?? "", publishedAt, platform: "wordpress" },
      // Conditional spreads, NOT explicit undefined. applyAssetPatch merges with a
      // raw spread, so `wordpressPostId: undefined` OVERWRITES a known id — and a
      // 2xx whose body fails to parse yields exactly that (wpRequest sets
      // parsed=undefined, so asNumber(r.id) is undefined). Erasing the post id is
      // the precondition for the CREATE branch on the next publish, i.e. a
      // duplicate post on the customer's live site. The client store already
      // guards this with `?? c.wordpressPostId`; the server must too.
      assetPatch: {
        ...(res.liveUrl ? { liveUrl: res.liveUrl } : {}),
        livePublishedAt: publishedAt,
        ...(res.postId
          ? { publishExternalId: String(res.postId), wordpressPostId: res.postId }
          : {}),
        ...(res.postType ? { wordpressPostType: res.postType } : {}),
        publishPlatform: "wordpress",
      },
    };
  }

  if (isShopify(project)) {
    const args = shopifyArticleArgs(asset, project, knownInternalPaths);
    // Same store-first resolution as WordPress above.
    const { resolveShopifyAdminToken } = await import("./publish-secret.server");
    args.adminAccessToken = await resolveShopifyAdminToken(userId, project);
    const res = await upsertArticle(args, true);
    if (!res.success) {
      throw new PublishTransportError(
        res.error || "Shopify could not publish the article.",
        res.retryable === true,
      );
    }
    return {
      result: { liveUrl: res.liveUrl ?? "", publishedAt, platform: "shopify" },
      // Same reasoning as WordPress: articleGid is what keeps upsertArticle from
      // creating a second article, so it must never be cleared by a success.
      assetPatch: {
        ...(res.liveUrl ? { liveUrl: res.liveUrl } : {}),
        livePublishedAt: publishedAt,
        ...(res.articleId
          ? { publishExternalId: res.articleId, shopifyArticleId: res.articleId }
          : {}),
        ...(res.articleGid ? { shopifyArticleGid: res.articleGid } : {}),
        ...(res.blogId ? { shopifyBlogId: res.blogId } : {}),
        ...(res.blogGid ? { shopifyBlogGid: res.blogGid } : {}),
        ...(res.handle ? { shopifyHandle: res.handle } : {}),
        publishPlatform: "shopify",
        shopifyStatus: "published",
      },
    };
  }

  // Custom endpoint. Mirrors the browser path's precondition: the draft has to
  // exist on the site before it can be flipped live.
  const liveEndpoint = (project.livePublishEndpoint ?? "").trim();
  const { resolvePublishSecret } = await import("./publish-secret.server");
  // Service-role store first, legacy workspace field as fallback (P0-3).
  const secret = await resolvePublishSecret(userId, project);
  if (!liveEndpoint) {
    throw new PublishNotPossibleError("No live-publish endpoint is configured for this project.");
  }
  if (!secret) {
    throw new PublishNotPossibleError("No publish secret is configured for this project.");
  }
  // ALWAYS send-then-publish (shared payload with the manual publishLiveFn).
  // The live instruction carries NO content — only the draft send transmits the
  // body, and the receiver upserts idempotently by assetId. This used to be
  // gated on `publishStatus !== "sent"`, which silently skipped the content
  // send for any asset that had EVER been sent: a scheduled re-publish became a
  // no-op (the endpoint answers `alreadyPublished: ok`), and an asset edited
  // after an old send would have published the STALE draft from that send.
  let externalId = asset.publishExternalId ?? "";
  {
    const draft = await publishDraftDirect({
      ...draftPayloadFor(asset, project, knownInternalPaths),
      endpoint: (project.publishEndpoint ?? "").trim(),
      secret,
    });
    externalId = draft.externalId || externalId;
    const { customDraftHeld, recheckCustomDraft } = await import("./custom-draft-recheck.server");
    const checked = await recheckCustomDraft(
      userId,
      asset,
      project,
      knownInternalPaths,
      draft.externalId,
    );

    // Persist the draft the moment it exists, BEFORE the live call. These are two
    // separate side effects on the customer's site; if the live step then fails,
    // without this the asset still reads "never sent" while a real draft sits
    // there — and the manual recovery path refuses to act on exactly that state.
    await mutateWorkspace(userId, (data) => {
      const current = scheduledTarget(data, asset.id, project.id);
      // Do not attach this draft ID to an article or project edited between
      // the recheck and a revision-guarded write (including a CAS retry).
      if (JSON.stringify(current) !== JSON.stringify(checked)) throw customDraftHeld();
      return {
        data: applyAssetPatch(data, asset.id, {
          publishStatus: "sent",
          ...(draft.externalId ? { publishExternalId: draft.externalId } : {}),
          ...(draft.draftUrl ? { publishedDraftUrl: draft.draftUrl } : {}),
          lastPublishedAt: draft.sentAt,
        }),
        result: null,
      };
    }).catch(() => {
      throw customDraftHeld();
    });
  }

  const res = await publishLiveDirect({
    endpoint: liveEndpoint,
    secret,
    projectId: project.id,
    assetId: asset.id,
    externalId,
    slug: asset.publishSlug || asset.slug || "",
    destinationType: asset.publishDestinationType ?? project.defaultDestinationType ?? "blogPost",
  });

  return {
    savedDraftId: externalId,
    result: { liveUrl: res.liveUrl, publishedAt: res.publishedAt, platform: "customEndpoint" },
    assetPatch: {
      ...(res.liveUrl ? { liveUrl: res.liveUrl } : {}),
      livePublishedAt: res.publishedAt,
      ...(res.externalId || externalId || asset.publishExternalId
        ? { publishExternalId: res.externalId || externalId || asset.publishExternalId }
        : {}),
      // If we sent the draft on this run, record that too — otherwise the asset
      // would still read "not sent" beside a live URL.
      publishStatus: "sent",
    },
  };
}

async function runConnectorPublish(
  asset: ContentAsset,
  project: Project,
  userId: string,
  knownInternalPaths: string[],
  actor?: { actorId: string; initiator: "interactive" | "scheduler" },
) {
  const { assertAssetSourcesCurrent } = await import("./source-publication.server");
  const { assertPublicationApproved } = await import("./publication-approval.server");
  try {
    await assertPublicationApproved(userId, asset, project, knownInternalPaths);
  } catch (error) {
    if (error instanceof Error && error.message === "publication_approval_required")
      throw Object.assign(new PublishNotPossibleError(error.message), { publicationHold: true });
    throw error;
  }
  await assertAssetSourcesCurrent(userId, asset);
  const { withPublicationEvidence } = await import("./publication-evidence.server");
  return withPublicationEvidence({
    ownerId: userId,
    asset,
    project,
    paths: knownInternalPaths,
    actor,
    publish: () => runConnectorPublishTransport(asset, project, userId, knownInternalPaths),
    outcome: (r) => ({
      success: true,
      liveUrl: r.result.liveUrl,
      publishedAt: r.result.publishedAt,
      externalId: r.assetPatch.publishExternalId,
    }),
  });
}

/**
 * Publish one asset on behalf of `userId`, recording the outcome in the
 * workspace blob. Throws on failure; `PublishNotPossibleError` marks a
 * permanent failure the runner must not retry.
 */
export async function publishAssetServerSide(
  userId: string,
  assetId: string,
  options: {
    projectId: string;
    actor?: { actorId: string; initiator: "interactive" | "scheduler" };
    /** The firing queue row; the only thing that can authorise a live UPDATE. */
    queueId?: string;
    /** Exact saved instant returned by the queue claim. */
    publishAt?: string;
    /** Only set from a currently publishing row. */
    claimedAt?: string;
    failureTarget?: FailureTarget;
  },
): Promise<ServerPublishResult> {
  let isUpdate = false;
  // 1. Read-only pass to decide what to do (no write yet — the connector call
  //    is the slow part and we do not want to hold a rev across it).
  const delivery = await (async () => {
    const { readWorkspaceRow } = await import("./workspace.server");
    const row = await readWorkspaceRow(userId);
    if (!row) throw new PublishNotPossibleError("The workspace no longer exists.");
    const { asset, project } = scheduledTarget(row.data, assetId, options.projectId);

    const updateIntent = firingUpdateIntent(asset, options.queueId);
    // A real worker must establish that its booking is still current. An
    // old page by itself is no proof that this job published the new version.
    // On ambiguity park just the claimed row. A review transition could copy
    // its old time over the owner's newer booking through a database trigger.
    if (
      !uniqueScheduledTarget(row.data, assetId, options.projectId) ||
      (options.actor?.initiator === "scheduler" &&
        (options.actor.actorId !== userId ||
          !options.queueId ||
          !claimedQueueId.safeParse(options.queueId).success ||
          !options.publishAt ||
          (!matchesScheduledBooking(asset, {
            queueId: options.queueId,
            publishAt: options.publishAt,
          }) &&
            !automaticFirstSend(asset, project, options.publishAt, options.claimedAt)) ||
          asset.scheduledUpdateFailure !== undefined ||
          (hasPriorPublication(asset) && !updateIntent)))
    )
      throw Object.assign(
        new PublishNotPossibleError(
          "The saved article and scheduled booking could not be matched. Check the destination and schedule before any further send.",
        ),
        { bookingUnconfirmed: true },
      );

    if (options.failureTarget) {
      // Recheck the exact original article and destination on every revision retry.
      // Even if a booking survives, a revised article or a newer note must survive too.
      const original = JSON.stringify(asset);
      const target = receiptTarget(asset, project);
      options.failureTarget.matches = (current, site) =>
        original === JSON.stringify(current) && target === receiptTarget(current, site);
    }

    // The owner can change the project's live mode or withdraw editorial
    // consent after arming and before the queue fires.
    assertLivePublicationAllowed(asset, project);

    // Recognise "already live" even when we never learned the URL: a publish can
    // legitimately succeed with an unknown permalink, and requiring liveUrl here
    // would send such an asset back through the connector and duplicate it.
    if (!updateIntent && asset.livePublishStatus === "failed" && hasPriorPublication(asset))
      throw new PublishNotPossibleError(
        "An earlier edit failed. Review the existing page and schedule an update before publishing.",
      );
    if (isLivePublished(asset) && !updateIntent) {
      // Already live (e.g. the user published manually before the slot came up).
      // Treat as success rather than publishing a second time. Only a queue row
      // armed as an update of this live article (see scheduled-published-updates)
      // may continue; first-publication, replayed and legacy rows stop here.
      return {
        result: {
          liveUrl: asset.liveUrl ?? "",
          publishedAt: asset.livePublishedAt ?? new Date().toISOString(),
          platform: (asset.publishPlatform === "wordpress"
            ? "wordpress"
            : asset.publishPlatform === "shopify"
              ? "shopify"
              : "customEndpoint") as ServerPublishResult["platform"],
        },
        assetPatch: null,
      };
    }
    // Deterministic safety gate — the SAME publishing checklist the editor uses,
    // so a scheduled publish is refused for exactly what would block a manual one
    // (unresolved links, invalid cited source, missing image alt / required image,
    // an unapproved v3 hook). Permanent — the runner parks the row. (YMYL claim
    // support and author E-E-A-T are advisory warnings, not blockers.)
    const blockers = publishBlockers(asset, project, row.data.content as ContentAsset[]);
    if (blockers.length) {
      throw new PublishNotPossibleError(
        `This draft is not publishable yet: ${blockers.map((b) => b.detail || b.label).join(" ")}`,
      );
    }
    const activeInternalPaths = buildActiveInternalPaths(
      project,
      (row.data.content as ContentAsset[]).filter((c) => c.projectId === project.id),
    );
    if (updateIntent) {
      // An update must target the existing connector object. Without its id,
      // WordPress/Shopify would CREATE a duplicate, so refuse before any send.
      const unresolved = scheduledUpdateRefusal(asset, project);
      if (unresolved)
        throw Object.assign(new PublishNotPossibleError(unresolved), { publicationHold: true });
      // The queue row was armed against one exact approved version of one live
      // destination. Refuse (permanently) if either moved since.
      const { publicationVersion } = await import("./publication-version");
      const refusal = updateRefusal(
        asset,
        updateIntent,
        (await publicationVersion(asset, project, activeInternalPaths)).hash,
      );
      // Changes to the approved version or destination need a new review.
      // Keep the original date and update intent available to the owner.
      if (refusal)
        throw Object.assign(new PublishNotPossibleError(refusal), { publicationHold: true });
      isUpdate = true;
    }
    // Pin the assembled document, editorial decision and linked work before
    // the external call. Ownership of this receipt must survive revision retries.
    const version = publicationVersionPayload(asset, project, activeInternalPaths);
    const link = isUpdate ? null : publicationReceiptLink(asset, row.data.opportunities);
    const sent = await runConnectorPublish(
      asset,
      project,
      userId,
      activeInternalPaths,
      options.actor,
    );
    return { ...sent, asset, project, version, link };
  })();

  // An already-live no-op must not clear a replacement booking or promote
  // its linked opportunity as if a new publication had happened.
  if (delivery.assetPatch === null) return delivery.result;
  const { result, assetPatch, asset, project, savedDraftId, version, link } = delivery;

  // 2. Record the outcome under the rev guard (retries on a lost race).
  //
  //    The post is ALREADY LIVE at this point. If recording it fails we must not
  //    let the caller treat that as a failed publish: the runner would send the
  //    row back to 'pending', the next tick would re-run the connector, and
  //    because the returned post id was never persisted, WordPress and Shopify
  //    would CREATE a second copy on the customer's site. Rethrow as permanent.
  try {
    // A custom connector may have just saved its draft ID before going live.
    const expected = receiptTarget(
      savedDraftId ? { ...asset, publishExternalId: savedDraftId } : asset,
      project,
    );
    await mutateWorkspace(userId, (data) => {
      // The connector receipt already stands. Recheck on every revision retry
      // and leave a replacement, hold, or missing/ambiguous target untouched.
      if (!Array.isArray(data.content) || !Array.isArray(data.projects))
        return { data, result: null };
      const articles = data.content.filter((a) => a?.id === assetId);
      const projects = data.projects.filter((p) => p?.id === project.id);
      if (
        articles.length !== 1 ||
        projects.length !== 1 ||
        articles[0].scheduledPublishStatus === "review_required" ||
        receiptTarget(articles[0], projects[0]) !== expected
      )
        return { data, result: null };
      // The booking may be unchanged while its approved body or linked
      // evidence changed. The identity check above already proved that the
      // only ID we may normalize is the draft ID saved by this very request.
      try {
        const currentPaths = buildActiveInternalPaths(
          projects[0],
          data.content.filter((item) => item?.projectId === project.id),
        );
        const current = savedDraftId
          ? { ...articles[0], publishExternalId: asset.publishExternalId }
          : articles[0];
        if (publicationVersionPayload(current, projects[0], currentPaths) !== version)
          return { data, result: null };
      } catch {
        // An unreadable replacement cannot take ownership of this receipt.
        return { data, result: null };
      }
      const patch = {
        ...assetPatch,
        livePublishStatus: "published" as const,
        livePublishError: undefined,
        scheduledPublishError: undefined,
        // The schedule is spent: clear the mirror so the item stops deriving to
        // "Scheduled" and stops advertising a go-live date that already happened.
        ...CLEARED_SCHEDULE_FIELDS,
      };
      // An update must not re-stamp the opportunity as freshly published.
      return {
        data: isUpdate
          ? applyAssetPatch(data, assetId, patch)
          : applyPublishSuccess(data, assetId, patch, link),
        result: null,
      };
    });
  } catch (e) {
    console.error("[publish.server] published but could not record", {
      assetId,
      message: e instanceof Error ? e.message : "error",
    });
    throw new PublishRecordingFailedError(
      `The article was published to your site${result.liveUrl ? ` (${result.liveUrl})` : ""}, but Milo could not record it. It is live — do not publish it again; open it and confirm the details.`,
      result.liveUrl,
    );
  }

  return result;
}

/**
 * Record a failed scheduled publish on the asset so the editor can show it.
 *
 * Uses applyAssetPatch, never applyPublishSuccess: an asset that went live in an
 * earlier run still carries a liveUrl, and promoting its opportunity here would
 * report a failure as a fresh publication.
 *
 * `terminal` distinguishes the two cases the runner has to represent honestly:
 *  - terminal  — the row is parked. Status goes to failed and the armed date is
 *                cleared, because nothing will fire.
 *  - retryable — the row went back to pending. The error is surfaced so the user
 *                is not kept in the dark, but the status and the go-live date
 *                stay put, because the publish is still going to be attempted.
 */
export async function recordScheduledPublishFailure(
  userId: string,
  assetId: string,
  message: string,
  terminal = true,
  preserveSourceSchedule = false,
  // The legacy stale-claim reaper returns only owner and asset identifiers.
  projectId?: string,
  booking?: { queueId: string; publishAt: string },
  guard?: FailureTarget & { recordedAt: string },
): Promise<void> {
  // The legacy reaper returns no project, queue ID or time. Its result
  // cannot distinguish even a first send from a replacement or cancellation.
  if (terminal && !booking)
    throw new PublishNotPossibleError("scheduled_failure_identity_unconfirmed");
  await mutateWorkspace(userId, (data) => {
    const { asset, project } =
      projectId === undefined
        ? findAssetAndProject(data, assetId)
        : scheduledTarget(data, assetId, projectId);
    // applyAssetPatch matches by article ID. Never stamp two copies in a
    // damaged workspace, including a copy in an unrelated project.
    if (!uniqueScheduledTarget(data, assetId, asset.projectId))
      throw new Error("scheduled_failure_identity_unconfirmed");
    // The owner may have moved the slot after a stale worker was reaped.
    // Recheck the mirror on every revision retry before writing this failure.
    // First sends have a time only. Updates also carry a specific queue ID.
    if (booking && !matchesScheduledBooking(asset, booking)) return { data, result: null };
    if (guard) {
      if (!guard.matches) throw new Error("scheduled_failure_target_unconfirmed");
      if (
        !guard.matches(asset, project) ||
        Date.parse(asset.updatedAt) > Date.parse(guard.recordedAt)
      )
        return { data, result: null };
    }
    return {
      data: applyAssetPatch(data, assetId, {
        ...scheduledPublishFailurePatch(asset, message, terminal, preserveSourceSchedule, booking),
        // A system note is part of the queue outcome, not a later editorial change.
        ...(guard ? { updatedAt: guard.recordedAt } : {}),
      }),
      result: null,
    };
  });
}

/** Clear the schedule mirror when a queued publish is cancelled by the user. */
export async function clearScheduleMirror(userId: string, assetId: string): Promise<void> {
  await mutateWorkspace(userId, (data) => ({
    data: applyAssetPatch(data, assetId, {
      ...CLEARED_SCHEDULE_FIELDS,
      scheduledPublishError: undefined,
    }),
    result: null,
  }));
}

/** Mirror a newly armed schedule onto the asset so the UI can render it. */
export async function writeScheduleMirror(
  userId: string,
  assetId: string,
  publishAt: string,
  updateIntent?: ContentAsset["scheduledPublishedUpdate"],
): Promise<void> {
  await mutateWorkspace(userId, (data) => ({
    data: applyAssetPatch(data, assetId, {
      scheduledPublishAt: publishAt,
      // Explicit undefined: a first-publication row must not inherit an old intent.
      scheduledPublishedUpdate: updateIntent,
      scheduledUpdateFailure: undefined,
      scheduledPublishQueueId: updateIntent?.queueId,
      sourceHeldPublishAt: undefined,
      scheduledPublishStatus: "pending",
      scheduledPublishError: undefined,
    }),
    result: null,
  }));
}
