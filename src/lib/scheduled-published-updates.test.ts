import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ContentAsset } from "./types";

const h = vi.hoisted(() => ({
  store: { rev: 1, data: {} as Record<string, unknown> },
  wp: vi.fn(),
  approved: vi.fn(),
  sources: vi.fn(),
  version: vi.fn(),
  blockers: vi.fn(),
  shopify: vi.fn(),
  draft: vi.fn(),
  liveSend: vi.fn(),
}));
vi.mock("./workspace.server", () => ({
  readWorkspaceRow: async () => ({ rev: h.store.rev, data: structuredClone(h.store.data) }),
  mutateWorkspace: async (
    _user: string,
    mutate: (d: Record<string, unknown>) => { data: Record<string, unknown>; result: unknown },
  ) => {
    const out = mutate(structuredClone(h.store.data));
    h.store.data = out.data;
    h.store.rev += 1;
    return out.result;
  },
}));
// publication-write.server is NOT mocked: the real per-owner serializer runs.
vi.mock("./publish.functions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./publish.functions")>()),
  publishDraftDirect: h.draft,
  publishLiveDirect: h.liveSend,
}));
vi.mock("./wordpress.functions", () => ({ publishWordPressLiveDirect: h.wp }));
vi.mock("./shopify.functions", () => ({ upsertArticle: h.shopify }));
vi.mock("./publish-targets", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./publish-targets")>()),
  buildActiveInternalPaths: () => [],
  isShopify: (p: { connectorType?: string }) => p.connectorType === "shopify",
  isWordPress: (p: { connectorType?: string }) => p.connectorType === "wordpress",
  shopifyArticleArgs: (asset: ContentAsset) => ({ articleGid: asset.shopifyArticleGid }),
  wpPublishArgs: (asset: ContentAsset) => ({ postId: asset.wordpressPostId }),
}));
vi.mock("./checklist", () => ({ publishBlockers: h.blockers }));
vi.mock("./publication-approval.server", () => ({ assertPublicationApproved: h.approved }));
vi.mock("./source-publication.server", () => ({ assertAssetSourcesCurrent: h.sources }));
vi.mock("./publication-version", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./publication-version")>()),
  publicationVersion: h.version,
}));
vi.mock("./publication-evidence.server", () => ({
  withPublicationEvidence: ({ publish }: { publish: () => unknown }) => publish(),
}));
vi.mock("./publish-secret.server", () => ({
  resolveWordPressAppPassword: async () => "secret",
  resolveShopifyAdminToken: async () => "token",
  resolvePublishSecret: async () => "secret",
}));

import { publishAssetServerSide, recordScheduledPublishFailure } from "./publish.server";
import {
  firingUpdateIntent,
  isLivePublished,
  scheduledUpdateIntent,
  scheduledUpdateRefusal,
} from "./scheduled-published-updates";

const owner = "00000000-0000-4000-8000-000000000001";
const QUEUE = "00000000-0000-4000-8000-0000000000aa";
const HASH = "a".repeat(64);
const live: ContentAsset = {
  id: "a",
  projectId: "p",
  title: "Friskvård",
  slug: "friskvard",
  markdown: "Befintlig text",
  status: "Approved",
  livePublishStatus: "published",
  liveUrl: "https://example.se/friskvard",
  publishPlatform: "wordpress",
  publishExternalId: "77",
  wordpressPostId: 77,
  livePublishedAt: "2026-10-01T08:00:00.000Z",
  opportunityId: "o",
  scheduledPublishAt: "2026-11-17T08:00:00.000Z",
  scheduledPublishStatus: "pending",
} as unknown as ContentAsset;
const armed = (asset = live): ContentAsset => ({
  ...asset,
  scheduledPublishedUpdate: scheduledUpdateIntent(asset, QUEUE, HASH),
});
const seed = (asset: ContentAsset, project: Record<string, unknown> = {}) => {
  h.store = {
    rev: 1,
    data: {
      projects: [
        {
          id: "p",
          connectorType: "wordpress",
          publishMode: "manualLive",
          websiteUrl: "https://example.se",
          ...project,
        },
      ],
      content: [asset],
      opportunities: [{ id: "o", status: "published", publishedAt: "2026-10-01T08:00:00.000Z" }],
    },
  };
};
const stored = () => (h.store.data.content as ContentAsset[])[0];
const fire = (queueId: string | undefined = QUEUE) =>
  publishAssetServerSide(owner, "a", { queueId, projectId: "p" });

beforeEach(() => {
  vi.resetAllMocks();
  h.approved.mockResolvedValue(undefined);
  h.sources.mockResolvedValue(undefined);
  h.blockers.mockReturnValue([]);
  h.version.mockResolvedValue({ algorithm: "milo-publication-v1", hash: HASH });
  h.wp.mockResolvedValue({
    success: true,
    liveUrl: "https://example.se/friskvard",
    postId: 77,
    postType: "post",
  });
});

describe("scheduled update intent", () => {
  it("exists only for an already-live article and binds queue row, version and identity", () => {
    expect(isLivePublished(live)).toBe(true);
    expect(scheduledUpdateIntent({ ...live, livePublishStatus: undefined }, QUEUE, HASH)).toBe(
      undefined,
    );
    expect(armed().scheduledPublishedUpdate).toMatchObject({ queueId: QUEUE, versionHash: HASH });
  });
  it("is only honoured for the firing queue row", () => {
    expect(firingUpdateIntent(armed(), QUEUE)).toBeDefined();
    expect(firingUpdateIntent(armed(), "another-row")).toBeUndefined();
    expect(firingUpdateIntent(armed(), undefined)).toBeUndefined();
    expect(firingUpdateIntent(live, QUEUE)).toBeUndefined();
  });
});

describe("scheduled published update at fire time", () => {
  it("refuses an old queue entry when the approved article now belongs to another project", async () => {
    seed(armed());
    (h.store.data.projects as { id: string }[]).push({ id: "other" });
    await expect(
      publishAssetServerSide(owner, "a", { queueId: QUEUE, projectId: "other" }),
    ).rejects.toMatchObject({ permanent: true, message: expect.stringContaining("project") });
    await expect(
      recordScheduledPublishFailure(owner, "a", "Wrong project", true, false, "other"),
    ).rejects.toMatchObject({ permanent: true });
    expect(h.wp).not.toHaveBeenCalled();
    expect(h.approved).not.toHaveBeenCalled();
    expect(stored()).toEqual(armed());
  });
  it("sends nothing while armed and updates the same existing article only when it fires", async () => {
    seed(armed());
    expect(h.wp).not.toHaveBeenCalled();
    await fire();
    expect(h.wp).toHaveBeenCalledOnce();
    expect(h.wp.mock.calls[0][0]).toMatchObject({ postId: 77 });
    expect(stored()).toMatchObject({
      livePublishStatus: "published",
      wordpressPostId: 77,
      liveUrl: "https://example.se/friskvard",
      scheduledPublishAt: undefined,
      scheduledPublishStatus: undefined,
      scheduledPublishedUpdate: undefined,
    });
    // An update is not a new publication: measurement and first-publish date stay.
    expect(h.store.data.opportunities).toEqual([
      { id: "o", status: "published", publishedAt: "2026-10-01T08:00:00.000Z" },
    ]);
  });

  it("does not send again for a replay of the spent queue row", async () => {
    seed(armed());
    await fire();
    await fire();
    expect(h.wp).toHaveBeenCalledOnce();
  });

  it("leaves a first-publication row for an article published manually before the slot a no-op", async () => {
    seed(live); // no update intent: the row was armed before the manual publish
    const before = structuredClone(h.store);
    await expect(fire()).resolves.toMatchObject({ liveUrl: live.liveUrl });
    expect(h.store).toEqual(before);
    expect(h.wp).not.toHaveBeenCalled();
    expect(h.approved).not.toHaveBeenCalled();
  });

  it("ignores an intent that belongs to a different queue row", async () => {
    seed(armed());
    const before = structuredClone(h.store);
    await fire("00000000-0000-4000-8000-0000000000bb");
    expect(h.store).toEqual(before);
    expect(h.wp).not.toHaveBeenCalled();
  });

  it("does not erase an update incident or promote its opportunity on a stale no-op", async () => {
    seed(armed());
    await recordScheduledPublishFailure(owner, "a", "Unknown result", true, false, "p", booking);
    expect(stored().scheduledUpdateFailure).toEqual(booking);
    const before = structuredClone(h.store);
    await expect(fire()).resolves.toMatchObject({ liveUrl: live.liveUrl });
    expect(h.store).toEqual(before);
    expect(h.wp).not.toHaveBeenCalled();
  });

  it.each([
    "replacement",
    "intent",
    "slot",
    "hold",
    "cancelled",
    "incident",
    "site",
    "object",
    "deleted",
    "duplicate",
  ])("retains a confirmed receipt without overwriting a changed target (%s)", async (change) => {
    const other = "00000000-0000-4000-8000-0000000000bb";
    seed({ ...armed(), scheduledPublishQueueId: QUEUE });
    let afterChange: unknown;
    h.wp.mockImplementationOnce(async () => {
      const article = stored();
      if (change === "replacement") article.scheduledPublishQueueId = other;
      if (change === "intent")
        article.scheduledPublishedUpdate = scheduledUpdateIntent(live, other, HASH);
      if (change === "slot") article.scheduledPublishAt = "2026-11-17T08:00:00.000001Z";
      if (change === "hold") article.scheduledPublishStatus = "review_required";
      if (change === "cancelled" || change === "incident") {
        article.scheduledPublishAt = undefined;
        article.scheduledPublishQueueId = undefined;
        article.scheduledPublishedUpdate = undefined;
        article.scheduledPublishStatus = change === "incident" ? "failed" : undefined;
        if (change === "incident") article.scheduledUpdateFailure = { ...booking, queueId: other };
      }
      if (change === "site")
        (h.store.data.projects as { websiteUrl: string }[])[0].websiteUrl = "https://new.invalid";
      if (change === "object") article.wordpressPostId = 99;
      if (change === "deleted") h.store.data.content = [];
      if (change === "duplicate")
        (h.store.data.content as ContentAsset[]).push({ ...article, projectId: "other" });
      afterChange = structuredClone(h.store.data);
      return { success: true, liveUrl: "https://receipt.invalid/confirmed", postId: 77 };
    });
    await expect(fire()).resolves.toMatchObject({ liveUrl: "https://receipt.invalid/confirmed" });
    expect(h.store.data).toEqual(afterChange);
    expect(h.wp).toHaveBeenCalledOnce();
  });

  it("applies a receipt at an equivalent instant without overwriting unrelated edits", async () => {
    seed(armed());
    h.wp.mockImplementationOnce(async () => {
      stored().scheduledPublishAt = "2026-11-17T09:00:00+01:00";
      stored().editorNotes = "Saved edit";
      return { success: true, liveUrl: "https://receipt.invalid/confirmed", postId: 77 };
    });
    await fire();
    expect(stored()).toMatchObject({
      liveUrl: "https://receipt.invalid/confirmed",
      editorNotes: "Saved edit",
      scheduledPublishStatus: undefined,
      scheduledPublishedUpdate: undefined,
    });
    expect(h.wp).toHaveBeenCalledOnce();
  });

  it.each([
    [
      "withdrawn consent",
      () => seed(armed({ ...live, status: "In Review" })),
      "no longer approved",
    ],
    [
      "edited version",
      () => {
        seed(armed());
        h.version.mockResolvedValue({ algorithm: "milo-publication-v1", hash: "b".repeat(64) });
      },
      "changed after",
    ],
    [
      "moved destination",
      () => seed({ ...armed(), wordpressPostId: 99, publishExternalId: "99" } as ContentAsset),
      "destination changed",
    ],
  ])("refuses permanently on %s without any send", async (_name, setup, message) => {
    setup();
    await expect(fire()).rejects.toMatchObject({
      permanent: true,
      message: expect.stringContaining(message),
    });
    expect(h.wp).not.toHaveBeenCalled();
  });

  it.each(["approval", "version", "destination"])(
    "parks a changed %s without losing the saved update",
    async (change) => {
      seed(armed());
      if (change === "approval")
        h.approved.mockRejectedValueOnce(new Error("publication_approval_required"));
      if (change === "version")
        h.version.mockResolvedValue({ algorithm: "milo-publication-v1", hash: "b".repeat(64) });
      if (change === "destination") stored().wordpressPostId = 99;
      await expect(fire()).rejects.toMatchObject({ permanent: true, publicationHold: true });
      expect(stored().scheduledPublishAt).toBe(live.scheduledPublishAt);
      expect(stored().scheduledPublishedUpdate?.queueId).toBe(QUEUE);
      expect(h.wp).not.toHaveBeenCalled();
    },
  );

  it("refuses when the exact approval or the sources are no longer current", async () => {
    seed(armed());
    h.approved.mockRejectedValueOnce(new Error("publication_approval_required"));
    await expect(fire()).rejects.toThrow("publication_approval_required");
    h.sources.mockRejectedValueOnce(new Error("sources_stale"));
    await expect(fire()).rejects.toThrow("sources_stale");
    expect(h.wp).not.toHaveBeenCalled();
  });

  it.each([
    ["wordpress", { wordpressPostId: undefined }, h.wp],
    ["shopify", { shopifyArticleGid: undefined }, h.shopify],
  ])("refuses a URL-only %s update without any send (no duplicate)", async (c, ids, sender) => {
    seed(armed({ ...live, ...ids } as ContentAsset), { connectorType: c });
    await expect(fire()).rejects.toMatchObject({
      permanent: true,
      message: expect.stringContaining("duplicate"),
    });
    expect(sender).not.toHaveBeenCalled();
  });

  it("updates the same known Shopify article", async () => {
    const gid = "gid://shopify/Article/9";
    const shop = armed({
      ...live,
      publishPlatform: "shopify",
      shopifyArticleGid: gid,
    } as ContentAsset);
    seed(shop, { connectorType: "shopify" });
    h.shopify.mockResolvedValue({ success: true, liveUrl: live.liveUrl, articleGid: gid });
    await fire();
    expect(h.shopify).toHaveBeenCalledOnce();
    expect(h.shopify.mock.calls[0][0]).toMatchObject({ articleGid: gid });
    expect(stored()).toMatchObject({ shopifyArticleGid: gid, scheduledPublishedUpdate: undefined });
  });

  it("refuses a bound update if all live identity fields were lost after arming", async () => {
    seed({
      ...armed(),
      liveUrl: undefined,
      publishExternalId: undefined,
      wordpressPostId: undefined,
    });
    await expect(fire()).rejects.toMatchObject({ permanent: true });
    expect(h.wp).not.toHaveBeenCalled();
  });

  it("does not mistake a failed click timestamp for a live receipt", () => {
    const failed = {
      id: "a",
      projectId: "p",
      livePublishStatus: "failed",
      livePublishedAt: live.livePublishedAt,
    } as ContentAsset;
    expect(scheduledUpdateRefusal(failed, { connectorType: "wordpress" } as never)).toBeNull();
    expect(scheduledUpdateIntent(failed, QUEUE, HASH)).toBeUndefined();
  });

  it("requires a fresh update intent for a previous publication after a failed edit", async () => {
    const old = { ...live, livePublishStatus: "failed" as const };
    seed(old);
    await expect(fire()).rejects.toMatchObject({ permanent: true });
    expect(h.wp).not.toHaveBeenCalled();
    const update = armed(old);
    expect(update.scheduledPublishedUpdate).toBeDefined();
    seed(update);
    await expect(fire()).resolves.toMatchObject({ liveUrl: old.liveUrl });
    expect(h.wp).toHaveBeenCalledOnce();
    expect(h.wp.mock.calls[0][0]).toMatchObject({ postId: 77 });
  });

  it.each(["move", "withdraw", "draftOnly", "body", "endpoint", "grant", "object", "failed-edit"])(
    "stops before the live step after a project or consent change during draft delivery (%s)",
    async (change) => {
      const custom = armed({
        ...live,
        publishPlatform: "custom",
        wordpressPostId: undefined,
        publishExternalId: "ext-1",
        livePublishStatus: change === "failed-edit" ? "failed" : "published",
      } as ContentAsset);
      seed(custom, {
        connectorType: "custom",
        livePublishEndpoint: "https://hook.example/live",
        publishEndpoint: "https://hook.example/draft",
      });
      // Keep the fire-time fixture hash for the update intent. The two
      // snapshots at the draft-to-live boundary use real version derivation.
      const real =
        await vi.importActual<typeof import("./publication-version")>("./publication-version");
      h.draft.mockImplementation(async () => {
        h.version.mockImplementation(real.publicationVersion);
        if (change === "move") {
          (h.store.data.projects as { id: string }[]).push({ id: "other" });
          stored().projectId = "other";
        } else if (change === "withdraw") stored().status = "Rejected";
        else if (change === "draftOnly")
          (h.store.data.projects as { publishMode: string }[])[0].publishMode = "draftOnly";
        else if (change === "body") stored().markdown = "Edited while sending";
        else if (change === "endpoint")
          (h.store.data.projects as { livePublishEndpoint: string }[])[0].livePublishEndpoint =
            "https://hook.example/other";
        else if (change === "object" || change === "failed-edit")
          return { externalId: "different-object", sentAt: "2026-11-17T08:00:00.000Z" };
        else h.approved.mockRejectedValueOnce(new Error("revoked"));
        return { externalId: "ext-1", sentAt: "2026-11-17T08:00:00.000Z" };
      });
      await expect(fire()).rejects.toMatchObject({
        permanent: true,
        message: expect.stringMatching(/inspect the destination.*before resending/i),
      });
      expect(h.draft).toHaveBeenCalledOnce();
      expect(h.liveSend).not.toHaveBeenCalled();
    },
  );

  it("custom endpoint: sends the draft then goes live for the same asset, slug and external id", async () => {
    const custom = armed({
      ...live,
      publishPlatform: "custom",
      wordpressPostId: undefined,
      publishExternalId: "ext-1",
    } as ContentAsset);
    seed(custom, {
      connectorType: "custom",
      livePublishEndpoint: "https://hook.example/live",
      publishEndpoint: "https://hook.example/draft",
    });
    const order: string[] = [];
    h.draft.mockImplementation(async () => {
      order.push("draft");
      return { externalId: "ext-1", sentAt: "2026-11-17T08:00:00.000Z" };
    });
    h.liveSend.mockImplementation(async () => {
      order.push("live");
      return {
        liveUrl: live.liveUrl,
        publishedAt: "2026-11-17T08:00:01.000Z",
        externalId: "ext-1",
      };
    });
    expect(h.draft).not.toHaveBeenCalled(); // nothing is sent while armed
    await fire();
    expect(order).toEqual(["draft", "live"]);
    expect(h.draft.mock.calls[0][0]).toMatchObject({
      assetId: "a",
      slug: "friskvard",
      markdown: expect.stringContaining("Befintlig text"),
    });
    expect(h.liveSend.mock.calls[0][0]).toMatchObject({
      assetId: "a",
      slug: "friskvard",
      externalId: "ext-1",
    });
    await fire(); // replay of the spent row
    expect(h.liveSend).toHaveBeenCalledOnce();
  });

  it("accepts the custom connector's own newly saved draft ID on success", async () => {
    seed(
      armed({
        ...live,
        publishPlatform: "custom",
        wordpressPostId: undefined,
        publishExternalId: undefined,
      } as ContentAsset),
      {
        connectorType: "custom",
        livePublishEndpoint: "https://hook.example/live",
        publishEndpoint: "https://hook.example/draft",
      },
    );
    h.draft.mockResolvedValue({ externalId: "ext-new", sentAt: "2026-11-17T08:00:00Z" });
    h.liveSend.mockResolvedValue({
      liveUrl: live.liveUrl,
      publishedAt: "2026-11-17T08:00:01Z",
      externalId: "ext-new",
    });
    await fire();
    expect(stored()).toMatchObject({
      livePublishedAt: "2026-11-17T08:00:01Z",
      publishExternalId: "ext-new",
      scheduledPublishStatus: undefined,
      scheduledPublishedUpdate: undefined,
    });
    expect(h.draft).toHaveBeenCalledOnce();
    expect(h.liveSend).toHaveBeenCalledOnce();
  });

  // The earlier claim's workspace mutation can run after the owner rebooked
  // or after a concurrent edit forced the mutation to read a newer revision.
  const booking = { queueId: QUEUE, publishAt: "2026-11-17T09:00:00+01:00" };
  it.each([true, false])(
    "preserves a same-time replacement with a different update ID (terminal=%s)",
    async (terminal) => {
      const next = "00000000-0000-4000-8000-0000000000bb";
      seed({ ...live, scheduledPublishedUpdate: scheduledUpdateIntent(live, next, HASH) });
      const before = structuredClone(h.store.data);
      await recordScheduledPublishFailure(owner, "a", "Old request", terminal, true, "p", booking);
      expect(h.store.data).toEqual(before);
    },
  );

  it.each(["2026-11-17T08:30:00Z", "2026-11-18T08:00:00Z", "2026-11-18T08:30:00Z"])(
    "does not erase a first send rescheduled for %s",
    async (at) => {
      seed({
        id: "a",
        projectId: "p",
        scheduledPublishAt: at,
        scheduledPublishStatus: "pending",
      } as ContentAsset);
      const before = structuredClone(h.store.data);
      await recordScheduledPublishFailure(
        owner,
        "a",
        "Stale confirmation",
        true,
        false,
        "p",
        booking,
      );
      expect(h.store.data).toEqual(before);
    },
  );

  it("preserves a later review hold even if its instant and update ID still match", async () => {
    seed({
      ...armed(),
      scheduledPublishStatus: "review_required",
      scheduledPublishError: "publication_approval_required",
    });
    const before = structuredClone(h.store.data);
    await recordScheduledPublishFailure(owner, "a", "Late failure", true, false, "p", booking);
    expect(h.store.data).toEqual(before);
  });

  it("keeps only the exact failed update reference after a worker parks a live article", async () => {
    seed({ ...armed(), scheduledPublishQueueId: QUEUE });
    await recordScheduledPublishFailure(owner, "a", "private refusal", true, false, "p", {
      ...booking,
    });
    expect(stored()).toMatchObject({
      scheduledUpdateFailure: booking,
      livePublishStatus: "published",
      liveUrl: live.liveUrl,
      scheduledPublishStatus: "failed",
    });
    expect(stored().scheduledUpdateFailure).toEqual(booking);
    expect(stored().scheduledPublishedUpdate).toBeUndefined();
    expect(stored().scheduledPublishQueueId).toBeUndefined();
    expect(h.wp).not.toHaveBeenCalled();
  });
  it("retains no incident for a retryable failure, an unbound publication or a success", async () => {
    seed(armed());
    await recordScheduledPublishFailure(owner, "a", "temporary", false, false, "p", booking);
    expect(stored().scheduledUpdateFailure).toBeUndefined();
    seed({ ...live, scheduledPublishQueueId: QUEUE });
    await recordScheduledPublishFailure(owner, "a", "refusal", true, false, "p", booking);
    expect(stored().scheduledUpdateFailure).toBeUndefined();
    seed({ ...armed(), scheduledUpdateFailure: booking });
    await fire();
    expect(stored().scheduledUpdateFailure).toBeUndefined();
  });

  it.each(["armed", "replacement", "held", "failed", "cancelled"] as const)(
    "leaves an existing publication alone on an unidentified interrupted claim (%s)",
    async (state) => {
      const other = "00000000-0000-4000-8000-0000000000bb";
      const original = armed();
      const variants = {
        armed: original,
        replacement: {
          ...original,
          scheduledPublishedUpdate: scheduledUpdateIntent(live, other, HASH),
        },
        held: { ...original, scheduledPublishStatus: "review_required" as const },
        failed: {
          ...live,
          scheduledPublishStatus: "failed" as const,
          scheduledPublishAt: undefined,
          scheduledUpdateFailure: booking,
        },
        cancelled: { ...live, scheduledPublishStatus: undefined, scheduledPublishAt: undefined },
      };
      seed(variants[state]);
      const before = structuredClone(h.store);
      await expect(recordScheduledPublishFailure(owner, "a", "interrupted", true)).rejects.toThrow(
        "scheduled_failure_identity_unconfirmed",
      );
      expect(h.store).toEqual(before);
      expect(h.wp).not.toHaveBeenCalled();
      expect(h.liveSend).not.toHaveBeenCalled();
    },
  );
  it("does not change either project when a damaged snapshot duplicates an article ID", async () => {
    seed(armed());
    const docs = h.store.data.content as ContentAsset[];
    docs.push({ ...armed(), projectId: "another-project" });
    const before = structuredClone(h.store);
    await expect(
      recordScheduledPublishFailure(owner, "a", "stale", true, false, "p", booking),
    ).rejects.toThrow("scheduled_failure_identity_unconfirmed");
    expect(h.store).toEqual(before);
  });
  it.each(["pending", "replaced", "cancelled", "moved", "missing"] as const)(
    "does not write any first-send failure without a booking (%s)",
    async (state) => {
      seed({
        id: "a",
        projectId: "p",
        scheduledPublishAt: booking.publishAt,
        scheduledPublishStatus: "pending",
      } as ContentAsset);
      if (state === "replaced") stored().scheduledPublishAt = "2026-11-18T08:00:00Z";
      if (state === "cancelled") {
        stored().scheduledPublishAt = undefined;
        stored().scheduledPublishStatus = undefined;
      }
      if (state === "moved") {
        (h.store.data.projects as { id: string }[]).push({ id: "other" });
        stored().projectId = "other";
      }
      if (state === "missing") h.store.data.content = [];
      const before = structuredClone(h.store);
      await expect(recordScheduledPublishFailure(owner, "a", "interrupted", true)).rejects.toThrow(
        "scheduled_failure_identity_unconfirmed",
      );
      expect(h.store).toEqual(before);
    },
  );
  it("records a first-send failure for its confirmed booking without an update", async () => {
    seed({
      id: "a",
      projectId: "p",
      scheduledPublishAt: booking.publishAt,
      scheduledPublishStatus: "pending",
    } as ContentAsset);
    await recordScheduledPublishFailure(owner, "a", "interrupted", true, false, "p", booking);
    expect(stored()).toMatchObject({
      scheduledPublishStatus: "failed",
      scheduledPublishError: "interrupted",
    });
    expect(stored().scheduledUpdateFailure).toBeUndefined();
  });
  it("does not bind the failure to an appointment a microsecond away", async () => {
    seed({ ...armed(), scheduledPublishAt: "2026-11-17T08:00:00.000001Z" });
    const before = structuredClone(h.store.data);
    await recordScheduledPublishFailure(owner, "a", "stale", true, false, "p", booking);
    expect(h.store.data).toEqual(before);
  });
  it("clears failed incident references on rebooking and cancellation", async () => {
    const { writeScheduleMirror, clearScheduleMirror } = await import("./publish.server");
    const old = {
      ...live,
      scheduledPublishAt: undefined,
      scheduledPublishStatus: "failed" as const,
      scheduledUpdateFailure: booking,
    };
    const next = "00000000-0000-4000-8000-0000000000bb";
    seed(old);
    await writeScheduleMirror(
      owner,
      "a",
      booking.publishAt,
      scheduledUpdateIntent(live, next, HASH),
    );
    expect(stored().scheduledUpdateFailure).toBeUndefined();
    expect(stored().scheduledPublishedUpdate?.queueId).toBe(next);
    expect(stored().scheduledPublishQueueId).toBe(next);
    await recordScheduledPublishFailure(owner, "a", "late", true, false, "p", booking);
    expect(stored().scheduledPublishStatus).toBe("pending");
    await clearScheduleMirror(owner, "a");
    expect(stored().scheduledPublishQueueId).toBeUndefined();
    expect(stored().scheduledPublishedUpdate).toBeUndefined();
    seed(old);
    await clearScheduleMirror(owner, "a");
    expect(stored().scheduledUpdateFailure).toBeUndefined();
    expect(stored().liveUrl).toBe(live.liveUrl);
  });
  it("still records a source hold for the same booking at an equivalent offset", async () => {
    seed(armed());
    await recordScheduledPublishFailure(owner, "a", "Source unavailable", true, true, "p", booking);
    expect(stored()).toMatchObject({
      scheduledPublishStatus: "failed",
      scheduledPublishError: "Source unavailable",
      sourceHeldPublishAt: live.scheduledPublishAt,
      scheduledPublishedUpdate: undefined,
    });
  });

  it("keeps the intent through a retryable preflight failure, then still updates on retry", async () => {
    const { recordScheduledPublishFailure } = await import("./publish.server");
    seed(armed());
    await recordScheduledPublishFailure(owner, "a", "Image verification unavailable", false);
    expect(stored()).toMatchObject({
      scheduledPublishStatus: "pending",
      scheduledPublishError: "Image verification unavailable",
      scheduledPublishedUpdate: { queueId: QUEUE },
    });
    await fire();
    expect(h.wp).toHaveBeenCalledOnce();
  });

  it("keeps the live page and clears the intent when the update is parked", async () => {
    const { recordScheduledPublishFailure } = await import("./publish.server");
    seed(armed());
    await recordScheduledPublishFailure(owner, "a", "refused", true, false, "p", booking);
    expect(stored()).toMatchObject({
      livePublishStatus: "published",
      liveUrl: live.liveUrl,
      scheduledPublishStatus: "failed",
      scheduledPublishedUpdate: undefined,
    });
  });
});

describe("scheduler claim and saved version before a connector starts", () => {
  const claim = (publishAt: string | undefined, queueId = QUEUE) =>
    publishAssetServerSide(owner, "a", {
      actor: { actorId: owner, initiator: "scheduler" },
      projectId: "p",
      queueId,
      publishAt,
    });
  it.each([
    "duplicate project",
    "duplicate article",
    "held",
    "other row",
    "missing time",
    "moved time",
    "conflicting ID",
    "missing destination",
    "lost intent",
    "spent",
    "invalid ID",
  ] as const)("does not call a connector or report a new publication for %s", async (state) => {
    seed(armed());
    if (state === "duplicate project") (h.store.data.projects as object[]).push({ id: "p" });
    if (state === "duplicate article")
      (h.store.data.content as ContentAsset[]).push({ ...armed(), projectId: "another" });
    if (state === "held") stored().scheduledPublishStatus = "review_required";
    if (state === "conflicting ID")
      stored().scheduledPublishQueueId = "00000000-0000-4000-8000-0000000000bc";
    if (state === "missing destination") {
      stored().liveUrl = undefined;
      stored().publishExternalId = undefined;
      stored().wordpressPostId = undefined;
      stored().scheduledPublishedUpdate = undefined;
    }
    if (state === "lost intent") stored().scheduledPublishedUpdate = undefined;
    if (state === "spent") {
      stored().scheduledPublishedUpdate = undefined;
      stored().scheduledPublishAt = undefined;
      stored().scheduledPublishStatus = undefined;
    }
    if (state === "invalid ID")
      stored().scheduledPublishedUpdate = { ...stored().scheduledPublishedUpdate!, queueId: "bad" };
    const before = structuredClone(h.store);
    const id =
      state === "other row"
        ? "00000000-0000-4000-8000-0000000000bb"
        : state === "invalid ID"
          ? "bad"
          : QUEUE;
    await expect(
      claim(
        state === "missing time"
          ? undefined
          : state === "moved time"
            ? "2026-11-17T08:00:00.000001Z"
            : live.scheduledPublishAt,
        id,
      ),
    ).rejects.toMatchObject({ permanent: true, bookingUnconfirmed: true });
    expect(h.wp).not.toHaveBeenCalled();
    expect(h.approved).not.toHaveBeenCalled();
    expect(h.store).toEqual(before);
  });
  it.each([true, false])(
    "allows a current first send (saved queue ID %s) and blocks replay",
    async (bound) => {
      seed({
        ...live,
        livePublishStatus: undefined,
        livePublishedAt: undefined,
        liveUrl: undefined,
        wordpressPostId: undefined,
        publishPlatform: undefined,
        publishExternalId: undefined,
        scheduledPublishQueueId: bound ? QUEUE : undefined,
      });
      await expect(claim(live.scheduledPublishAt)).resolves.toMatchObject({
        liveUrl: live.liveUrl,
      });
      expect(stored()).toMatchObject({ livePublishStatus: "published", wordpressPostId: 77 });
      expect(stored().scheduledPublishAt).toBeUndefined();
      await expect(claim(live.scheduledPublishAt)).rejects.toMatchObject({
        permanent: true,
        bookingUnconfirmed: true,
      });
      expect(h.wp).toHaveBeenCalledOnce();
      expect(h.approved).toHaveBeenCalledOnce();
    },
  );
  it("rejects mismatched actors before checking approval", async () => {
    seed(armed());
    await expect(
      publishAssetServerSide(owner, "a", {
        projectId: "p",
        actor: { actorId: "other", initiator: "scheduler" },
        queueId: QUEUE,
        publishAt: live.scheduledPublishAt,
      }),
    ).rejects.toMatchObject({ permanent: true, bookingUnconfirmed: true });
    expect(h.wp).not.toHaveBeenCalled();
    expect(h.approved).not.toHaveBeenCalled();
  });
  it("uses the exact saved update even with a different UTC offset", async () => {
    seed(armed());
    await expect(claim("2026-11-17T09:00:00+01:00")).resolves.toMatchObject({
      liveUrl: live.liveUrl,
    });
    expect(h.wp).toHaveBeenCalledOnce();
    expect(h.wp.mock.calls[0][0]).toMatchObject({ postId: 77 });
    expect(stored().scheduledPublishAt).toBeUndefined();
  });
});

describe("automatic first send after the queue committed but the editor write was lost", () => {
  const automatic = (patch: Partial<ContentAsset> = {}) => {
    seed(
      {
        ...live,
        livePublishStatus: undefined,
        livePublishedAt: undefined,
        liveUrl: undefined,
        wordpressPostId: undefined,
        publishPlatform: undefined,
        publishExternalId: undefined,
        scheduledPublishAt: undefined,
        scheduledPublishStatus: undefined,
        autoSchedulerPlannedAt: live.scheduledPublishAt,
        ...patch,
      },
      { autoScheduler: { enabled: true, mode: "auto_publish" } },
    );
  };
  const claim = (claimedAt: string | undefined) =>
    publishAssetServerSide(owner, "a", {
      projectId: "p",
      queueId: QUEUE,
      publishAt: "2026-11-17T09:00:00+01:00",
      claimedAt,
      actor: { actorId: owner, initiator: "scheduler" },
    });
  it.each(["weekly", "monthly"])(
    "accepts an approved %s slot exactly once with a matching current claim",
    async (cadence) => {
      automatic(cadence === "monthly" ? { autoScheduledFor: "2026-11" } : {});
      await expect(claim("2026-11-17T08:00:00.000001Z")).resolves.toMatchObject({
        liveUrl: live.liveUrl,
      });
      expect(h.approved).toHaveBeenCalledOnce();
      expect(h.sources).toHaveBeenCalledOnce();
      await expect(claim("2026-11-17T08:00:00.000001Z")).rejects.toMatchObject({ permanent: true });
      expect(h.wp).toHaveBeenCalledOnce();
    },
  );
  it.each([
    "missing claim",
    "early claim",
    "wrong time",
    "no plan",
    "mirror conflict",
    "partial mirror",
    "old failure",
    "partial update",
    "prior destination",
    "earlier attempt",
    "source hold",
    "approval hold",
    "disabled",
    "review mode",
  ] as const)("refuses %s without using the planned time as permission", async (state) => {
    automatic();
    if (state === "wrong time") stored().autoSchedulerPlannedAt = "2026-11-17T08:00:00.000001Z";
    if (state === "no plan") stored().autoSchedulerPlannedAt = undefined;
    if (state === "mirror conflict") stored().scheduledPublishAt = "2026-11-18T08:00:00Z";
    if (state === "partial mirror") stored().scheduledPublishStatus = "pending";
    if (state === "old failure") stored().scheduledPublishError = "unconfirmed";
    if (state === "partial update")
      stored().scheduledPublishedUpdate = armed().scheduledPublishedUpdate;
    if (state === "prior destination") stored().wordpressPostId = 77;
    if (state === "earlier attempt") stored().livePublishAttemptedAt = "2026-11-10T08:00:00Z";
    if (state === "source hold") stored().sourceHeldPublishAt = live.scheduledPublishAt;
    if (state === "approval hold") stored().scheduledPublishStatus = "review_required";
    if (state === "disabled" || state === "review mode")
      (h.store.data.projects as { autoScheduler: object }[])[0].autoScheduler = {
        enabled: state !== "disabled",
        mode: state === "review mode" ? "review" : "auto_publish",
      };
    const before = structuredClone(h.store);
    await expect(
      claim(
        state === "missing claim"
          ? undefined
          : state === "early claim"
            ? "2026-11-17T07:59:59.999999Z"
            : "2026-11-17T08:00:00Z",
      ),
    ).rejects.toMatchObject({ permanent: true, bookingUnconfirmed: true });
    expect(h.wp).not.toHaveBeenCalled();
    expect(h.store).toEqual(before);
  });
  it("still checks the current approval before contacting a connector", async () => {
    automatic();
    h.approved.mockRejectedValueOnce(new Error("publication_approval_required"));
    await expect(claim(live.scheduledPublishAt)).rejects.toMatchObject({
      permanent: true,
      publicationHold: true,
    });
    expect(h.wp).not.toHaveBeenCalled();
  });
});
