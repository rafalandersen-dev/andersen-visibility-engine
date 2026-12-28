import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ContentAsset, Project } from "./types";
import type { WorkspaceData } from "./workspace.server";
import { scheduledUpdateIntent } from "./scheduled-published-updates";

const h = vi.hoisted(() => ({
  active: vi.fn(),
  row: { rev: 1, data: {} as WorkspaceData },
  beforeWrite: vi.fn(),
  wp: vi.fn(),
  shop: vi.fn(),
  draft: vi.fn(),
  live: vi.fn(),
}));
vi.mock("./schedule-booking.server", () => ({ activeRow: h.active }));
vi.mock("./workspace.server", async (importOriginal) => {
  const { runWorkspaceMutation } = await importOriginal<typeof import("./workspace.server")>();
  return {
    readWorkspaceRow: async () => structuredClone(h.row),
    mutateWorkspace: async (user: string, mutate: Parameters<typeof runWorkspaceMutation>[1]) =>
      runWorkspaceMutation(user, mutate, {
        read: async () => structuredClone(h.row),
        update: async (_owner, data, rev) => {
          await h.beforeWrite();
          if (h.row.rev !== rev) return null;
          h.row = { rev: rev + 1, data };
          return h.row.rev;
        },
      }),
  };
});
vi.mock("./publish.functions", () => ({
  draftPayloadFor: () => ({}),
  publishDraftDirect: h.draft,
  publishLiveDirect: h.live,
}));
vi.mock("./wordpress.functions", () => ({ publishWordPressLiveDirect: h.wp }));
vi.mock("./shopify.functions", () => ({ upsertArticle: h.shop }));
vi.mock("./publish-secret.server", () => ({
  resolveWordPressAppPassword: async () => "",
  resolveShopifyAdminToken: async () => "",
  resolvePublishSecret: async () => "synthetic",
}));
vi.mock("./source-publication.server", () => ({ assertAssetSourcesCurrent: async () => {} }));
vi.mock("./publication-approval.server", () => ({ assertPublicationApproved: async () => {} }));
vi.mock("./publication-version", () => ({
  publicationVersion: async () => ({ hash: "a".repeat(64) }),
  samePublicationVersion: () => true,
}));
vi.mock("./checklist", () => ({ publishBlockers: () => [] }));
vi.mock("./publication-evidence.server", () => ({
  withPublicationEvidence: vi.fn(({ publish }: { publish: () => unknown }) => publish()),
}));
vi.mock("./publish-targets", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./publish-targets")>()),
  wpPublishArgs: (asset: ContentAsset) => ({ postId: asset.wordpressPostId }),
  shopifyArticleArgs: (asset: ContentAsset) => ({ articleGid: asset.shopifyArticleGid }),
}));

import { publishAssetServerSide, recordScheduledPublishFailure } from "./publish.server";

const queueId = "00000000-0000-4000-8000-000000000006";
const publishAt = "2099-12-01T10:00:00Z";
const claimedAt = "2099-12-01T10:00:01.123456Z";
type Delivery = NonNullable<Parameters<typeof publishAssetServerSide>[2]["delivery"]>;
const delivery = (): Delivery => ({});
const project = () => (h.row.data.projects as Project[])[0];
const asset = () => (h.row.data.content as ContentAsset[])[0];
const arm = () => {
  asset().scheduledPublishedUpdate = scheduledUpdateIntent(asset(), queueId, "a".repeat(64));
};
const fire = (attempt = delivery()) =>
  publishAssetServerSide("owner", "a", {
    projectId: "p",
    queueId,
    publishAt,
    claimedAt,
    actor: { actorId: "owner", initiator: "scheduler" },
    delivery: attempt,
  });
const record = (attempt: Delivery, terminal = true) =>
  recordScheduledPublishFailure("owner", "a", "Old error", terminal, false, "p", {
    queueId,
    publishAt,
    delivery: attempt,
  });
const published = {
  success: true,
  postId: 77,
  postType: "post",
  liveUrl: "https://first.example/test",
};
const movedSite = () => {
  project().wordpress!.siteUrl = "https://second.example";
};
const secondSite = () => {
  movedSite();
  Object.assign(asset(), { wordpressPostId: 88, liveUrl: "https://second.example/post" });
};
const beforeRetry = (edit: () => void) =>
  h.beforeWrite.mockImplementationOnce(() => {
    edit();
    h.row.rev++;
  });

const claim = {
  id: queueId,
  user_id: "owner",
  project_id: "p",
  asset_id: "a",
  status: "publishing",
  publish_at: publishAt,
  claimed_at: claimedAt,
};
beforeEach(() => {
  vi.resetAllMocks();
  h.active.mockResolvedValue(claim);
  h.row = {
    rev: 1,
    data: {
      projects: [
        {
          id: "p",
          connectorType: "wordpress",
          publishMode: "manualLive",
          websiteUrl: "https://first.example",
          wordpress: { siteUrl: "https://first.example", defaultPostType: "post" },
          shopify: { shopDomain: "first.example", defaultBlogId: "gid://shopify/Blog/1" },
          publishEndpoint: "https://first.example/draft",
          livePublishEndpoint: "https://first.example/live",
        },
      ],
      content: [
        {
          id: "a",
          projectId: "p",
          status: "Approved",
          title: "Original",
          markdown: "Text",
          slug: "test",
          opportunityId: "o",
          scheduledPublishAt: publishAt,
          scheduledPublishStatus: "pending",
        },
      ],
      opportunities: [{ id: "o", status: "approved" }],
    },
  };
  h.wp.mockResolvedValue(published);
  h.shop.mockResolvedValue({
    success: true,
    articleGid: "gid://shopify/Article/2",
    liveUrl: published.liveUrl,
  });
  h.draft.mockResolvedValue({
    sentAt: publishAt,
    externalId: "draft-1",
    draftUrl: "https://first.example/draft-1",
  });
  h.live.mockResolvedValue({
    publishedAt: publishAt,
    liveUrl: published.liveUrl,
    externalId: "draft-1",
  });
});
describe("scheduled delivery stays with the original CMS destination", () => {
  const replacementId = "00000000-0000-4000-8000-000000000007";
  it.each([false, true])(
    "refuses a replaced booking before calling the connector (live=%s)",
    async (live) => {
      if (live) {
        Object.assign(asset(), {
          wordpressPostId: 77,
          livePublishStatus: "published",
          liveUrl: published.liveUrl,
        });
        arm();
      }
      asset().scheduledPublishQueueId = replacementId;
      const before = structuredClone(h.row.data);
      const attempt = delivery();
      await expect(fire(attempt)).rejects.toMatchObject({ permanent: true });
      await record(attempt);
      expect(h.wp).not.toHaveBeenCalled();
      expect(h.row.data).toEqual(before);
    },
  );
  it.each(["removed", "replaced", "cancelled"] as const)(
    "preserves a %s booking when a receipt lands during revision retry",
    async (change) => {
      asset().scheduledPublishQueueId = queueId;
      let before: WorkspaceData | undefined;
      beforeRetry(() => {
        if (change === "removed") delete asset().scheduledPublishQueueId;
        if (change === "replaced") asset().scheduledPublishQueueId = replacementId;
        if (change === "cancelled") {
          delete asset().scheduledPublishStatus;
          delete asset().scheduledPublishAt;
          delete asset().scheduledPublishQueueId;
        }
        before = structuredClone(h.row.data);
      });
      await fire();
      expect(h.wp).toHaveBeenCalledOnce();
      expect(h.row.data).toEqual(before);
    },
  );
  it.each(["removed", "replaced"] as const)(
    "keeps a %s ID intact on a late failure",
    async (change) => {
      asset().scheduledPublishQueueId = queueId;
      const attempt = delivery();
      h.wp.mockResolvedValueOnce({ success: false, error: "Rejected" });
      await expect(fire(attempt)).rejects.toThrow("Rejected");
      beforeRetry(() => {
        if (change === "removed") delete asset().scheduledPublishQueueId;
        else asset().scheduledPublishQueueId = replacementId;
      });
      await record(attempt);
      expect(asset().scheduledPublishError).toBeUndefined();
      expect(asset().scheduledPublishStatus).toBe("pending");
      expect(asset().scheduledPublishQueueId).toBe(
        change === "removed" ? undefined : replacementId,
      );
    },
  );
  it("accepts an equivalent offset and clears a matching queued ID", async () => {
    asset().scheduledPublishQueueId = queueId;
    beforeRetry(() => {
      asset().scheduledPublishAt = "2099-12-01T11:00:00+01:00";
    });
    await fire();
    expect(asset()).toMatchObject({ wordpressPostId: 77, livePublishStatus: "published" });
    expect(asset().scheduledPublishQueueId).toBeUndefined();
  });
  it.each([
    "site",
    "post type",
    "object",
    "connector",
    "slug",
    "live URL",
    "schedule",
    "on revision retry",
  ])("leaves a changed WordPress %s untouched after a success", async (change) => {
    let expected: WorkspaceData | undefined;
    const edit = () => {
      if (change === "site") movedSite();
      if (change === "post type") project().wordpress!.defaultPostType = "page";
      if (change === "object") asset().wordpressPostId = 88;
      if (change === "connector") project().connectorType = "shopify";
      if (change === "slug") asset().publishSlug = "other";
      if (change === "live URL") asset().liveUrl = "https://second.example/new";
      if (change === "schedule") asset().scheduledPublishAt = "2099-12-03T08:00:00Z";
      if (change === "on revision retry") secondSite();
      expected = structuredClone(h.row.data);
    };
    h.wp.mockImplementationOnce(async () => {
      if (change === "on revision retry") beforeRetry(edit);
      else edit();
      return published;
    });
    await expect(fire()).resolves.toMatchObject({ platform: "wordpress" });
    expect(h.wp).toHaveBeenCalledOnce();
    expect(h.row.data).toEqual(expected);
  });
  it.each(["shop", "blog", "article"])(
    "keeps a changed Shopify %s on a revision retry",
    async (change) => {
      project().connectorType = "shopify";
      beforeRetry(() => {
        if (change === "shop") project().shopify!.shopDomain = "second.example";
        if (change === "blog") project().shopify!.defaultBlogId = "gid://shopify/Blog/3";
        if (change === "article") asset().shopifyArticleGid = "gid://shopify/Article/3";
      });
      await fire();
      expect(h.shop).toHaveBeenCalledOnce();
      expect(asset().liveUrl).toBeUndefined();
      expect(asset().shopifyArticleGid).toBe(
        change === "article" ? "gid://shopify/Article/3" : undefined,
      );
      expect(asset().scheduledPublishAt).toBe(publishAt);
    },
  );
  it.each([true, false])(
    "does not put the old error on a changed destination (terminal=%s)",
    async (terminal) => {
      const attempt = delivery();
      h.wp.mockResolvedValueOnce({ success: false, error: "Rejected", retryable: !terminal });
      await expect(fire(attempt)).rejects.toThrow("Rejected");
      beforeRetry(movedSite);
      const original = structuredClone(asset());
      await record(attempt, terminal);
      expect(asset()).toEqual(original);
      expect(h.wp).toHaveBeenCalledOnce();
    },
  );
  it("writes a current failure even after an unrelated revision", async () => {
    const attempt = delivery();
    h.wp.mockResolvedValueOnce({ success: false, error: "Rejected" });
    await expect(fire(attempt)).rejects.toThrow();
    beforeRetry(() => {
      asset().editorNotes = "Unrelated";
    });
    await record(attempt);
    expect(asset()).toMatchObject({
      scheduledPublishError: "Old error",
      scheduledPublishStatus: "failed",
      editorNotes: "Unrelated",
    });
  });
  it.each(["automatic", "legacy", "update"])(
    "records an unaffected %s success across a workspace conflict",
    async (kind) => {
      if (kind === "automatic") asset().autoSchedulerPlannedAt = publishAt;
      if (kind === "legacy") asset().scheduledPublishAt = "2099-12-01T11:00:00+01:00";
      if (kind === "update") {
        Object.assign(asset(), {
          wordpressPostId: 77,
          livePublishStatus: "published",
          liveUrl: published.liveUrl,
        });
        arm();
      }
      beforeRetry(() => {
        asset().editorNotes = "Unrelated";
      });
      await fire();
      expect(asset()).toMatchObject({
        wordpressPostId: 77,
        liveUrl: published.liveUrl,
        livePublishStatus: "published",
        editorNotes: "Unrelated",
      });
      expect(asset().scheduledPublishAt).toBeUndefined();
      expect(h.wp).toHaveBeenCalledOnce();
    },
  );
  it.each(["same", "changed endpoint", "changed draft", "failure", "moved failure"])(
    "respects the confirmed custom draft during live delivery (%s)",
    async (kind) => {
      project().connectorType = "custom";
      const attempt = delivery();
      h.live.mockImplementationOnce(async () => {
        expect(asset().publishExternalId).toBe("draft-1");
        if (kind === "changed endpoint" || kind === "moved failure")
          project().livePublishEndpoint = "https://second.example/live";
        if (kind === "changed draft") asset().publishExternalId = "draft-2";
        if (kind === "failure" || kind === "moved failure") throw Error("late rejection");
        return { publishedAt: publishAt, externalId: "draft-1", liveUrl: published.liveUrl };
      });
      if (kind === "failure" || kind === "moved failure") {
        await expect(fire(attempt)).rejects.toThrow("late rejection");
        await record(attempt);
      } else await fire(attempt);
      expect(h.draft).toHaveBeenCalledOnce();
      expect(h.live).toHaveBeenCalledOnce();
      expect(asset().publishExternalId).toBe(kind === "changed draft" ? "draft-2" : "draft-1");
      expect(asset().scheduledPublishError).toBe(kind === "failure" ? "Old error" : undefined);
      expect(asset().livePublishStatus).toBe(kind === "same" ? "published" : undefined);
      expect(asset().scheduledPublishAt).toBe(
        kind === "same" || kind === "failure" ? undefined : publishAt,
      );
    },
  );
});

describe("a claimed booking needs the saved schedule and an active queue row", () => {
  it("passes the exact server claim to evidence admission independently of the article", async () => {
    const { withPublicationEvidence } = await import("./publication-evidence.server");
    await fire();
    expect(withPublicationEvidence).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        ownerId: "owner",
        actor: { actorId: "owner", initiator: "scheduler" },
      }),
      { queueId, publishAt, claimedAt },
    );
    expect(h.wp).toHaveBeenCalledOnce();
  });

  it.each([
    "absent",
    "date only",
    "status only",
    "held",
    "one microsecond later",
    "intent for another row",
  ])("stops before dispatch and preserves conflicting schedule fields (%s)", async (change) => {
    if (change === "absent" || change === "date only") delete asset().scheduledPublishStatus;
    if (change === "absent" || change === "status only") delete asset().scheduledPublishAt;
    if (change === "held") asset().scheduledPublishStatus = "review_required";
    if (change === "one microsecond later")
      asset().scheduledPublishAt = "2099-12-01T10:00:00.000001Z";
    if (change === "intent for another row")
      asset().scheduledPublishedUpdate = {
        queueId: "00000000-0000-4000-8000-000000000099",
        versionHash: "a".repeat(64),
        identity: "test",
      };
    const before = structuredClone(h.row.data);
    const attempt = delivery();
    await expect(fire(attempt)).rejects.toMatchObject({
      permanent: true,
      ...(change === "absent" ? { publicationHold: true } : {}),
    });
    if (change !== "absent") await record(attempt);
    expect(h.row.data).toEqual(before);
    expect(h.wp).not.toHaveBeenCalled();
    expect(h.active).not.toHaveBeenCalled();
  });

  it.each(["unavailable", "reaped", "pending", "replacement", "later time", "review_required"])(
    "revalidates the authoritative booking before a scheduled write (%s)",
    async (change) => {
      if (change === "unavailable") h.active.mockRejectedValueOnce(Error("private diagnostics"));
      else if (change === "reaped") h.active.mockResolvedValueOnce(undefined);
      else if (change === "replacement")
        h.active.mockResolvedValueOnce({ ...claim, id: "00000000-0000-4000-8000-000000000099" });
      else if (change === "later time")
        h.active.mockResolvedValueOnce({ ...claim, publish_at: "2099-12-01T10:00:00.000001Z" });
      else h.active.mockResolvedValueOnce({ ...claim, status: change });
      project().connectorType = "shopify";
      const before = structuredClone(h.row);
      await expect(fire()).rejects.toMatchObject({ permanent: true, publicationHold: true });
      expect(h.active).toHaveBeenCalledExactlyOnceWith(
        "owner",
        { projectId: "p", assetId: "a" },
        "claim",
      );
      expect(h.shop).not.toHaveBeenCalled();
      expect(h.row).toEqual(before);
    },
  );

  const newClaim = { ...claim, claimed_at: "2099-12-01T10:00:01.123457Z" };
  it.each(["wordpress", "shopify", "custom"] as const)(
    "rechecks the same queue row for a replacement claim immediately before %s dispatch",
    async (connector) => {
      project().connectorType = connector;
      h.active.mockResolvedValueOnce(claim).mockResolvedValueOnce(newClaim);
      const before = structuredClone(h.row);
      await expect(fire()).rejects.toMatchObject({ permanent: true, publicationHold: true });
      expect(h.active).toHaveBeenCalledTimes(2);
      expect(h.wp).not.toHaveBeenCalled();
      expect(h.shop).not.toHaveBeenCalled();
      expect(h.draft).not.toHaveBeenCalled();
      expect(h.live).not.toHaveBeenCalled();
      expect(h.row).toEqual(before);
    },
  );

  it.each([
    undefined,
    null,
    "",
    "invalid",
    "2099-12-01T10:00:01.1234560Z",
    "2099-12-01T10:00:01.123Z",
  ])("blocks missing, malformed, or truncated claim proof (%s)", async (value) => {
    h.active.mockResolvedValueOnce({ ...claim, claimed_at: value });
    await expect(fire()).rejects.toMatchObject({ permanent: true, publicationHold: true });
    expect(h.wp).not.toHaveBeenCalled();
  });

  it("requires the original claim token even with a matching row and publish time", async () => {
    await expect(
      publishAssetServerSide("owner", "a", {
        projectId: "p",
        queueId,
        publishAt,
        actor: { actorId: "owner", initiator: "scheduler" },
      }),
    ).rejects.toMatchObject({ permanent: true, publicationHold: true });
    expect(h.wp).not.toHaveBeenCalled();
    expect(h.active).not.toHaveBeenCalled();
  });

  it("accepts an equivalent claim expressed at a non-hour offset", async () => {
    h.active.mockResolvedValue({ ...claim, claimed_at: "2099-12-01T15:45:01.123456+05:45" });
    await expect(fire()).resolves.toMatchObject({ platform: "wordpress" });
    expect(h.wp).toHaveBeenCalledOnce();
  });

  it.each(["reaped", "replaced", "unavailable"])(
    "stops a %s custom booking after the acknowledged draft and before the live request",
    async (change) => {
      project().connectorType = "custom";
      h.active.mockResolvedValueOnce(claim).mockResolvedValueOnce(claim);
      if (change === "unavailable") h.active.mockRejectedValueOnce(Error("private diagnostics"));
      else h.active.mockResolvedValueOnce(change === "reaped" ? undefined : newClaim);
      await expect(fire()).rejects.toMatchObject({ permanent: true, publicationHold: true });
      expect(h.draft).toHaveBeenCalledOnce();
      expect(h.live).not.toHaveBeenCalled();
      expect(asset()).toMatchObject({ publishStatus: "sent", publishExternalId: "draft-1" });
    },
  );

  it("does not attribute a fresh publication to an unclaimed call", async () => {
    await expect(
      publishAssetServerSide("owner", "a", { projectId: "p", queueId }),
    ).rejects.toMatchObject({ permanent: true });
    expect(h.wp).not.toHaveBeenCalled();
    expect(h.row.rev).toBe(1);
  });
});
