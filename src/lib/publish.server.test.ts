import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ContentAsset, Project } from "./types";
import type { WorkspaceData } from "./workspace.server";
import { scheduledUpdateIntent } from "./scheduled-published-updates";

const h = vi.hoisted(() => ({
  row: { rev: 1, data: {} as WorkspaceData },
  beforeWrite: vi.fn(),
  wp: vi.fn(),
  shop: vi.fn(),
  draft: vi.fn(),
  live: vi.fn(),
}));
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
  withPublicationEvidence: ({ publish }: { publish: () => unknown }) => publish(),
}));
vi.mock("./publish-targets", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./publish-targets")>()),
  wpPublishArgs: (asset: ContentAsset) => ({ postId: asset.wordpressPostId }),
  shopifyArticleArgs: (asset: ContentAsset) => ({ articleGid: asset.shopifyArticleGid }),
}));

import { publishAssetServerSide, recordScheduledPublishFailure } from "./publish.server";

const queueId = "00000000-0000-4000-8000-000000000006";
const publishAt = "2099-12-01T10:00:00Z";
type Delivery = NonNullable<Parameters<typeof publishAssetServerSide>[2]["delivery"]>;
const delivery = (): Delivery => ({});
const project = () => (h.row.data.projects as Project[])[0];
const asset = () => (h.row.data.content as ContentAsset[])[0];
const arm = () => {
  asset().scheduledPublishedUpdate = scheduledUpdateIntent(asset(), queueId, "a".repeat(64));
};
const fire = (attempt = delivery()) =>
  publishAssetServerSide("owner", "a", { projectId: "p", queueId, delivery: attempt });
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

beforeEach(() => {
  vi.resetAllMocks();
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
      if (kind === "legacy") {
        delete asset().scheduledPublishStatus;
        delete asset().scheduledPublishAt;
      }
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
