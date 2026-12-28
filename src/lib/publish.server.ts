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
import { hasPriorPublication } from "./scheduled-published-updates";
import { assertLivePublicationAllowed } from "./publication-authority";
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
  wpPublishArgs,
} from "./publish-targets";
import { unresolvedInternalLinks } from "./markdown";
import { publishBlockers } from "./checklist";
import {
  applyAssetPatch,
  matchesScheduledBooking,
  scheduledPublishFailurePatch,
  applyPublishSuccess,
  findAssetAndProject,
  CLEARED_SCHEDULE_FIELDS,
  PublishNotPossibleError,
  PublishRecordingFailedError,
  PublishTransportError,
} from "./publish-outcome";
import {
  firingUpdateIntent,
  isLivePublished,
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

/** Never let an old queue entry follow an asset into a different project. */
function scheduledTarget(data: WorkspaceData, assetId: string, projectId: string) {
  const target = findAssetAndProject(data, assetId);
  if (!projectId || target.project.id !== projectId)
    throw new PublishNotPossibleError("This article no longer belongs to the scheduled project.");
  return target;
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
): Promise<{ result: ServerPublishResult; assetPatch: Partial<ContentAsset> }> {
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
  scheduledClaim: { queueId: string; workspaceRevision: number; claimedAt?: string | null },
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
    scheduledClaim,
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
    /** Both fields come from the same atomic claim. A workspace mirror cannot supply them. */
    queueId: string;
    /** Original scheduler booking, never an identity inferred from a later workspace read. */
    scheduledBooking?: { queueId: string; publishAt: string };
    claimedAt?: string | null;
    approvedVersionHash: string | null;
    approvedUpdate: boolean | null;
  },
): Promise<ServerPublishResult | { alreadyLive: true; liveUrl: string }> {
  const hold = (message: string) =>
    Object.assign(new PublishNotPossibleError(message), { publicationHold: true });
  let isUpdate = false;
  let hadQueueId = false;
  // 1. Read-only pass to decide what to do (no write yet — the connector call
  //    is the slow part and we do not want to hold a rev across it).
  const { result, assetPatch } = await (async () => {
    const { readWorkspaceRow } = await import("./workspace.server");
    const row = await readWorkspaceRow(userId);
    if (!row) throw new PublishNotPossibleError("The workspace no longer exists.");
    const { asset, project } = scheduledTarget(row.data, assetId, options.projectId);
    hadQueueId = asset.scheduledPublishQueueId !== undefined;

    // The owner can change the project's live mode or withdraw editorial
    // consent after arming and before the queue fires.
    try {
      assertLivePublicationAllowed(asset, project);
    } catch (error) {
      if (error instanceof PublishNotPossibleError) throw hold(error.message);
      throw error;
    }

    // Only the DB's booking-time operation can distinguish a lost update mirror
    // from an article published manually before a first-publication slot.
    const updateIntent = firingUpdateIntent(asset, options.queueId);
    if (
      !options.queueId ||
      typeof options.approvedUpdate !== "boolean" ||
      options.approvedUpdate !== Boolean(updateIntent) ||
      (asset.scheduledPublishedUpdate && !updateIntent)
    )
      throw hold("The scheduled destination could not be confirmed. Review and schedule it again.");
    if (!updateIntent && asset.livePublishStatus === "failed" && hasPriorPublication(asset))
      throw hold(
        "An earlier edit failed. Review the existing page and schedule an update before publishing.",
      );
    if (isLivePublished(asset) && !updateIntent) {
      return {
        result: { alreadyLive: true as const, liveUrl: asset.liveUrl ?? "" },
        assetPatch: {},
      };
    }
    // Deterministic safety gate — the SAME publishing checklist the editor uses,
    // so a scheduled publish is refused for exactly what would block a manual one
    // (unresolved links, invalid cited source, missing image alt / required image,
    // an unapproved v3 hook). Permanent — the runner parks the row. (YMYL claim
    // support and author E-E-A-T are advisory warnings, not blockers.)
    const blockers = publishBlockers(asset, project, row.data.content as ContentAsset[]);
    if (blockers.length) {
      throw hold(
        `This draft is not publishable yet: ${blockers.map((b) => b.detail || b.label).join(" ")}`,
      );
    }
    const activeInternalPaths = buildActiveInternalPaths(
      project,
      (row.data.content as ContentAsset[]).filter((c) => c.projectId === project.id),
    );
    // A replacement approval authorizes the new body, never its predecessor's slot.
    // Unbound claims also need explicit rescheduling. Keep the date for review.
    const { publicationVersion } = await import("./publication-version");
    const currentHash = (await publicationVersion(asset, project, activeInternalPaths)).hash;
    if (currentHash !== options.approvedVersionHash)
      throw hold(
        "The scheduled version changed after approval or could not be confirmed. Review and schedule it again.",
      );
    if (updateIntent) {
      // An update must target the existing connector object. Without its id,
      // WordPress/Shopify would CREATE a duplicate, so refuse before any send.
      const unresolved = scheduledUpdateRefusal(asset, project);
      if (unresolved) throw hold(unresolved);
      // The queue row was armed against one exact approved version of one live
      // destination. Refuse (permanently) if either moved since.
      const refusal = updateRefusal(asset, updateIntent, currentHash);
      // Changes to the approved version or destination need a new review.
      // Keep the original date and update intent available to the owner.
      if (refusal) throw hold(refusal);
      isUpdate = true;
    }
    return runConnectorPublish(
      asset,
      project,
      userId,
      activeInternalPaths,
      { queueId: options.queueId, workspaceRevision: row.rev, claimedAt: options.claimedAt },
      options.actor,
    );
  })();

  if ("alreadyLive" in result) return result;

  // 2. Record the outcome under the rev guard (retries on a lost race).
  //
  //    The post is ALREADY LIVE at this point. If recording it fails we must not
  //    let the caller treat that as a failed publish: the runner would send the
  //    row back to 'pending', the next tick would re-run the connector, and
  //    because the returned post id was never persisted, WordPress and Shopify
  //    would CREATE a second copy on the customer's site. Rethrow as permanent.
  try {
    await mutateWorkspace(userId, (data) => {
      const { asset } = scheduledTarget(data, assetId, options.projectId);
      // The connector success is already recorded on the original evidence.
      // Recheck on every revision retry. A withdrawn or replaced booking may
      // not be cleared or promoted by this completion, even at the same time.
      const booking = options.scheduledBooking;
      if (
        booking &&
        (booking.queueId !== options.queueId ||
          !matchesScheduledBooking(asset, booking) ||
          (hadQueueId && asset.scheduledPublishQueueId === undefined) ||
          isUpdate !== Boolean(asset.scheduledPublishedUpdate))
      )
        return { data, result: null };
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
          : applyPublishSuccess(data, assetId, patch),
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
  projectId?: string,
  booking?: { queueId: string; publishAt: string },
): Promise<void> {
  await mutateWorkspace(userId, (data) => {
    const { asset } =
      projectId === undefined
        ? findAssetAndProject(data, assetId)
        : scheduledTarget(data, assetId, projectId);
    // The owner may have moved the slot after a stale worker was reaped.
    // Recheck the mirror on every revision retry before writing this failure.
    if (booking && !matchesScheduledBooking(asset, booking)) return { data, result: null };
    return {
      data: applyAssetPatch(
        data,
        assetId,
        scheduledPublishFailurePatch(asset, message, terminal, preserveSourceSchedule),
      ),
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
  queueId = updateIntent?.queueId,
): Promise<void> {
  await mutateWorkspace(userId, (data) => ({
    data: applyAssetPatch(data, assetId, {
      scheduledPublishAt: publishAt,
      // Keep the acknowledgement for this booking. Never inherit a prior ID.
      scheduledPublishQueueId: queueId,
      // Explicit undefined: a first-publication row must not inherit an old intent.
      scheduledPublishedUpdate: updateIntent,
      sourceHeldPublishAt: undefined,
      scheduledPublishStatus: "pending",
      scheduledPublishError: undefined,
    }),
    result: null,
  }));
}
