import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ContentAsset, Opportunity, Project } from "./types";
import type { WorkspaceMutation, WorkspaceData } from "./workspace.server";
import {
  publishAssetServerSide,
  recordScheduledPublishFailure,
  type FailureTarget,
} from "./publish.server";
import { scheduledUpdateIntent } from "./scheduled-published-updates";
import { publicationVersion } from "./publication-version";

// Keep the real publication evidence, assembler, serializer and revision retry.
// Simulate only approvals, storage, transport and SQL calls.
const io = vi.hoisted(() => ({ load: vi.fn(), write: vi.fn(), deliver: vi.fn(), sql: vi.fn() }));
vi.mock("./workspace.server", async (original) => {
  const real = await original<typeof import("./workspace.server")>();
  return {
    ...real,
    readWorkspaceRow: io.load,
    mutateWorkspace: <T>(owner: string, mutate: WorkspaceMutation<T>) =>
      real.runWorkspaceMutation(owner, mutate, { read: io.load, update: io.write }),
  };
});
vi.mock("./wordpress.functions", () => ({ publishWordPressLiveDirect: io.deliver }));
vi.mock("./shopify.functions", () => ({ upsertArticle: vi.fn() }));
vi.mock("./publish.functions", () => ({
  publishDraftDirect: vi.fn(),
  draftPayloadFor: vi.fn(),
  publishLiveDirect: vi.fn(),
}));
vi.mock("./publish-secret.server", () => ({ resolveWordPressAppPassword: async () => "fixture" }));
vi.mock("./publication-approval.server", () => ({
  assertPublicationApproved: async () => undefined,
}));
vi.mock("./source-publication.server", () => ({
  assertAssetSourcesCurrent: async () => undefined,
}));
vi.mock("./checklist", () => ({ publishBlockers: () => [] }));
vi.mock("@/integrations/supabase/client.server", () => ({ supabaseAdmin: { rpc: io.sql } }));

const owner = "00000000-0000-4000-8000-000000000001";
const queue = "00000000-0000-4000-8000-000000000002";
const slot = "2026-11-17T08:00:00.000Z";
const confirmation = {
  success: true,
  postId: 77,
  postType: "post",
  liveUrl: "https://site.invalid/page",
};
function workspace() {
  return {
    projects: [
      {
        id: "studio",
        name: "Studio",
        connectorType: "wordpress",
        publishMode: "manualLive",
        websiteUrl: "https://site.invalid",
        wordpress: {
          siteUrl: "https://site.invalid",
          username: "member",
          applicationPasswordSet: true,
        },
      } as Project,
    ],
    content: [
      {
        id: "article",
        projectId: "studio",
        title: "Original title",
        markdown: "Reviewed article text",
        slug: "page",
        status: "Approved",
        createdAt: "2026-11-01T10:00:00Z",
        scheduledPublishAt: slot,
        scheduledPublishStatus: "pending",
        scheduledPublishQueueId: queue,
        opportunityId: "topic",
        sourceOpportunityId: "topic",
      } as ContentAsset,
    ],
    opportunities: [
      {
        id: "topic",
        projectId: "studio",
        status: "approved",
        currentContentAssetId: "article",
        version: 2,
      } as Opportunity,
      { id: "next", projectId: "studio", status: "captured" } as Opportunity,
    ],
  };
}
let ws = workspace();
let rev = 1;
function dispatch() {
  return publishAssetServerSide(owner, "article", {
    projectId: "studio",
    actor: { actorId: owner, initiator: "scheduler" },
    queueId: queue,
    publishAt: slot,
    claimedAt: "2026-11-17T08:01:00Z",
  });
}
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(Error("Network forbidden")));
  ws = workspace();
  rev = 1;
  io.load.mockImplementation(async () => ({ data: structuredClone(ws), rev }));
  io.write.mockImplementation(async (account: string, next: WorkspaceData, expected: number) => {
    expect(account).toBe(owner);
    expect(expected).toBe(rev);
    ws = next as typeof ws;
    return ++rev;
  });
  io.sql.mockResolvedValue({ data: true, error: null });
  io.deliver.mockResolvedValue(confirmation);
});
afterEach(() => {
  try {
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});
async function update() {
  const asset = ws.content[0];
  Object.assign(asset, {
    livePublishStatus: "published",
    liveUrl: confirmation.liveUrl,
    livePublishedAt: "2026-10-28T10:00:00Z",
    publishPlatform: "wordpress",
    wordpressPostId: 77,
    publishExternalId: "77",
  });
  asset.scheduledPublishedUpdate = scheduledUpdateIntent(
    asset,
    queue,
    (await publicationVersion(asset, ws.projects[0])).hash,
  );
}
async function confirmReceipt() {
  const response = await dispatch();
  expect(response).toMatchObject({ liveUrl: confirmation.liveUrl, platform: "wordpress" });
  expect(io.deliver).toHaveBeenCalledOnce();
  expect(io.sql.mock.calls.map(([method]) => method)).toEqual([
    "begin_publication_evidence",
    "record_publication_actor",
    "finish_publication_evidence",
  ]);
  expect(io.sql.mock.calls[0][1].p_snapshot.markdown).toContain("Reviewed article text");
  expect(io.sql.mock.calls[2][1]).toMatchObject({
    p_outcome: "published",
    p_data: { liveUrl: confirmation.liveUrl, externalId: "77" },
  });
}
it.each([
  "title",
  "body",
  "review",
  "article replaced",
  "source hold",
  "different link",
  "new time",
  "microsecond",
  "new queue ID",
  "update body",
  "update intent",
] as const)(
  "a confirmed receipt does not update a changed workspace target (%s)",
  async (change) => {
    if (change.startsWith("update")) await update();
    let changed: typeof ws | undefined;
    io.deliver.mockImplementationOnce(async () => {
      const article = ws.content[0];
      if (change === "title") article.title = "Later title";
      if (change === "body" || change === "update body") article.markdown = "Revised article text";
      if (change === "review") article.status = "In Review";
      if (change === "article replaced") article.createdAt = "2026-11-17T08:02:00Z";
      if (change === "source hold") article.sourceHeldPublishAt = slot;
      if (change === "different link") article.opportunityId = article.sourceOpportunityId = "next";
      if (change === "new time") article.scheduledPublishAt = "2026-11-18T08:00:00Z";
      if (change === "microsecond") article.scheduledPublishAt = "2026-11-17T08:00:00.000001Z";
      if (change === "new queue ID")
        article.scheduledPublishQueueId = "00000000-0000-4000-8000-000000000003";
      if (change === "update intent")
        article.scheduledPublishedUpdate!.versionHash = "b".repeat(64);
      rev++;
      changed = structuredClone(ws);
      return confirmation;
    });
    await confirmReceipt();
    expect(ws).toEqual(changed);
  },
);
it.each([
  "new body",
  "same ID new time",
  "notes only",
  "sibling topic",
  "new topic revision",
] as const)("rechecks receipt ownership on a revision retry (%s)", async (change) => {
  let changed: typeof ws | undefined;
  io.write.mockImplementationOnce(async () => {
    if (change === "new body") ws.content[0].markdown = "Updated concurrently";
    if (change === "same ID new time") ws.content[0].scheduledPublishAt = "2026-11-18T08:00:00Z";
    if (change === "notes only") ws.content[0].editorNotes = "Do not erase these notes";
    if (change === "sibling topic") ws.opportunities[1].status = "in_review";
    if (change === "new topic revision") ws.opportunities[0].version = 3;
    changed = structuredClone(ws);
    rev++;
    return null;
  });
  await confirmReceipt();
  expect(io.write).toHaveBeenCalledTimes(2);
  if (change === "new body" || change === "same ID new time") {
    expect(ws).toEqual(changed);
    return;
  }
  expect(ws.content[0]).toMatchObject({
    livePublishStatus: "published",
    wordpressPostId: 77,
    liveUrl: confirmation.liveUrl,
  });
  expect(ws.content[0].scheduledPublishAt).toBeUndefined();
  expect(ws.content[0].editorNotes).toBe(changed!.content[0].editorNotes);
  expect(ws.opportunities[1]).toEqual(changed!.opportunities[1]);
  if (change === "new topic revision") expect(ws.opportunities).toEqual(changed!.opportunities);
  else expect(ws.opportunities[0].status).toBe("published");
});
it.each([true, false])(
  "same instant in another offset keeps the receipt (update %s)",
  async (isUpdate) => {
    if (isUpdate) await update();
    io.deliver.mockImplementationOnce(async () => {
      ws.content[0].scheduledPublishAt = "2026-11-17T09:00:00+01:00";
      ws.content[0].editorNotes = "Latest private notes";
      rev++;
      return confirmation;
    });
    await confirmReceipt();
    expect(ws.content[0]).toMatchObject({
      livePublishStatus: "published",
      wordpressPostId: 77,
      liveUrl: confirmation.liveUrl,
      editorNotes: "Latest private notes",
    });
    expect(ws.content[0].scheduledPublishAt).toBeUndefined();
    expect(ws.opportunities[0].status).toBe(isUpdate ? "approved" : "published");
  },
);

it("retains a valid article receipt but attributes no opportunity when the link IDs disagree", async () => {
  ws.content[0].sourceOpportunityId = "next";
  const before = structuredClone(ws.opportunities);
  await confirmReceipt();
  expect(ws.content[0]).toMatchObject({ livePublishStatus: "published", wordpressPostId: 77 });
  expect(ws.opportunities).toEqual(before);
  expect(io.sql.mock.calls[0][1].p_snapshot.actionId).toBeNull();
});
it.each(["foreign", "missing scope", "archived", "new current article", "source ID only"] as const)(
  "checks the opportunity scope separately from a matching article receipt (%s)",
  async (change) => {
    const target = ws.opportunities[0];
    if (change === "foreign") target.projectId = "other";
    if (change === "missing scope") Reflect.deleteProperty(target, "projectId");
    if (change === "archived") target.status = "archived";
    if (change === "new current article") target.currentContentAssetId = "new";
    if (change === "source ID only") delete ws.content[0].opportunityId;
    const before = structuredClone(ws.opportunities);
    await confirmReceipt();
    expect(ws.content[0]).toMatchObject({ livePublishStatus: "published", wordpressPostId: 77 });
    if (change === "source ID only") expect(ws.opportunities[0].status).toBe("published");
    else expect(ws.opportunities).toEqual(before);
  },
);

it.each([
  "matching",
  "new version",
  "new error",
  "newer time",
  "withdrawn",
  "same id rebound",
  "project changed",
] as const)(
  "applies a confirmed failure only to the same revision of the article (%s)",
  async (scenario) => {
    const failureTarget: FailureTarget = {};
    const recordedAt = "2026-11-17T08:03:00.000Z";
    io.deliver.mockResolvedValueOnce({ success: false, error: "Rejected", retryable: false });
    await expect(
      publishAssetServerSide(owner, "article", {
        projectId: "studio",
        actor: { actorId: owner, initiator: "scheduler" },
        queueId: queue,
        publishAt: slot,
        claimedAt: "2026-11-17T08:01:00Z",
        failureTarget,
      }),
    ).rejects.toThrow();
    expect(io.deliver).toHaveBeenCalledOnce();
    expect(failureTarget.matches).toBeTypeOf("function");
    let previous: typeof ws | undefined;
    io.write.mockImplementationOnce(async () => {
      if (scenario === "new version") ws.content[0].markdown = "New owner copy";
      if (scenario === "new error") ws.content[0].scheduledPublishError = "Later claim failed";
      if (scenario === "newer time") ws.content[0].updatedAt = "2026-11-17T08:05:00.000Z";
      if (scenario === "withdrawn") ws.content[0].status = "Draft";
      if (scenario === "same id rebound")
        ws.content[0].scheduledPublishAt = "2026-11-17T08:00:00.000001Z";
      if (scenario === "project changed") ws.projects[0].websiteUrl = "https://other.invalid";
      previous = structuredClone(ws);
      rev++;
      return null;
    });
    await recordScheduledPublishFailure(
      owner,
      "article",
      "Rejected",
      true,
      false,
      "studio",
      { queueId: queue, publishAt: slot },
      { recordedAt, matches: failureTarget.matches },
    );
    expect(io.write).toHaveBeenCalledTimes(2);
    if (scenario === "matching") {
      expect(ws.content[0]).toMatchObject({
        scheduledPublishError: "Rejected",
        scheduledPublishStatus: "failed",
        updatedAt: recordedAt,
      });
    } else expect(ws).toEqual(previous);
    expect(io.deliver).toHaveBeenCalledOnce();
  },
);
