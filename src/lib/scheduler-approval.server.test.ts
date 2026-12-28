import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ContentAsset, Project } from "./types";
const h = vi.hoisted(() => ({ read: vi.fn(), rpc: vi.fn(), blockers: vi.fn(), mutate: vi.fn() }));
vi.mock("./workspace.server", () => ({ readWorkspaceRow: h.read, mutateWorkspace: h.mutate }));
vi.mock("./checklist", () => ({ publishBlockers: h.blockers }));
vi.mock("@/integrations/supabase/client.server", () => ({ supabaseAdmin: { rpc: h.rpc } }));
import {
  armSchedulerPublication,
  writeSchedulerPublicationMirror,
} from "./scheduler-approval.server";
const owner = "00000000-0000-4000-8000-000000000001";
const queueId = "00000000-0000-4000-8000-00000000002a";
const asset = {
  id: "a",
  projectId: "p",
  title: "Title",
  markdown: "Reviewed article",
  status: "Approved",
  autoSchedulerPlannedAt: "2099-09-15T07:00:00Z",
} as ContentAsset;
const project = {
  id: "p",
  websiteUrl: "https://example.com",
  autoScheduler: { enabled: true, mode: "auto_publish" },
  connectorType: "wordpress",
  publishMode: "manualLive",
} as Project;
const arm = () =>
  armSchedulerPublication(
    owner,
    asset,
    project,
    [asset],
    "00000000-0000-4000-8000-000000000010",
    asset.autoSchedulerPlannedAt!,
  );
beforeEach(() => {
  vi.resetAllMocks();
  h.read.mockResolvedValue({
    rev: 4,
    data: { projects: [structuredClone(project)], content: [structuredClone(asset)] },
  });
  h.blockers.mockReturnValue([]);
  h.rpc.mockResolvedValue({ data: queueId, error: null });
});
describe("scheduler exact approval and atomic queue boundary", () => {
  it("passes current revision and rederived version to one atomic RPC", async () => {
    await expect(arm()).resolves.toBe(queueId);
    expect(h.rpc).toHaveBeenCalledTimes(1);
    expect(h.rpc).toHaveBeenCalledWith("arm_identified_scheduler_publication", {
      p_user: owner,
      p_project: "p",
      p_asset: "a",
      p_expected: 4,
      p_hash: expect.stringMatching(/^[a-f0-9]{64}$/),
      p_token: "00000000-0000-4000-8000-000000000010",
      p_publish: asset.autoSchedulerPlannedAt,
    });
  });
  it.each([
    true,
    false,
    null,
    undefined,
    "",
    42,
    "not-a-uuid",
    "00000000-0000-0000-0000-000000000000",
    { id: queueId },
    [queueId],
  ])("never falls back or retries an unconfirmed admission %j", async (data) => {
    h.rpc.mockResolvedValue({ data, error: null });
    await expect(arm()).rejects.toThrow("scheduler_publication_needs_review");
    expect(h.rpc).toHaveBeenCalledTimes(1);
    expect(h.rpc.mock.calls[0][0]).toBe("arm_identified_scheduler_publication");
  });
  it("does not accept an ID returned alongside an error", async () => {
    h.rpc.mockResolvedValue({ data: queueId, error: { message: "uncertain" } });
    await expect(arm()).rejects.toThrow("scheduler_publication_needs_review");
    expect(h.rpc).toHaveBeenCalledTimes(1);
  });
  it.each([
    { enabled: false, mode: "auto_publish" },
    { enabled: true, mode: "approve_first" },
  ])("refuses changed explicit authority: %s", async (autoScheduler) => {
    h.read.mockResolvedValue({
      rev: 5,
      data: { projects: [{ ...project, autoScheduler }], content: [asset] },
    });
    await expect(arm()).rejects.toThrow("scheduler_authority_changed");
    expect(h.rpc).not.toHaveBeenCalled();
  });
  it("never converts a draft-only project into a live queue entry in automatic mode", async () => {
    const saved = { ...project, publishMode: "draftOnly" as const };
    h.read.mockResolvedValue({ rev: 5, data: { projects: [saved], content: [asset] } });
    await expect(
      armSchedulerPublication(owner, asset, saved, [asset], "lease", asset.autoSchedulerPlannedAt!),
    ).rejects.toThrow("live publishing");
    expect(h.rpc).not.toHaveBeenCalled();
  });
  it("refuses owner edits before automatic approval", async () => {
    h.read.mockResolvedValue({
      rev: 5,
      data: { projects: [project], content: [{ ...asset, markdown: "Owner correction" }] },
    });
    await expect(arm()).rejects.toThrow("scheduler_publication_changed");
    expect(h.rpc).not.toHaveBeenCalled();
  });
  it("does not approve content with a required visual or other blocker", async () => {
    h.blockers.mockReturnValue([{ id: "featured", label: "Featured image needs review" }]);
    await expect(arm()).rejects.toThrow("scheduler_publication_needs_review");
    expect(h.rpc).not.toHaveBeenCalled();
  });
  it("never retries an uncertain atomic commit", async () => {
    h.rpc.mockResolvedValue({ data: null, error: "uncertain" });
    await expect(arm()).rejects.toThrow("scheduler_publication_needs_review");
    expect(h.rpc).toHaveBeenCalledTimes(1);
  });
});

describe("automatic queue identity mirror", () => {
  const at = asset.autoSchedulerPlannedAt!;
  const mirror = () => writeSchedulerPublicationMirror(owner, project.id, asset, at, queueId);
  it("guards owner, project, planned time and queue identity before mutation", async () => {
    for (const [user, projectId, time, id] of [
      ["", project.id, at, queueId],
      [owner, "other", at, queueId],
      [owner, project.id, "2099-09-15T07:01:00Z", queueId],
      [owner, project.id, at, "unconfirmed"],
    ])
      await expect(
        writeSchedulerPublicationMirror(user, projectId, asset, time, id),
      ).rejects.toThrow("scheduler_publication_changed");
    expect(h.mutate).not.toHaveBeenCalled();
  });
  it.each([
    [
      "same-instant manual replacement",
      {
        scheduledPublishQueueId: "00000000-0000-4000-8000-000000000099",
        scheduledPublishAt: at,
        scheduledPublishStatus: "pending",
      },
    ],
    ["legacy manual booking", { scheduledPublishAt: at, scheduledPublishStatus: "pending" }],
    ["owner cancellation", { updatedAt: "2099-09-11T00:00:00Z" }],
    ["project reassignment", { projectId: "other" }],
    ["review hold", { scheduledPublishStatus: "review_required" }],
  ] as const)("rechecks the snapshot on a revision retry after %s", async (_label, patch) => {
    const changed = { projects: [project], content: [{ ...asset, ...patch }] };
    h.mutate.mockImplementation(async (_owner, change) => {
      const { data } = change({ projects: [project], content: [structuredClone(asset)] });
      expect(data.content[0]).toMatchObject({
        scheduledPublishAt: at,
        scheduledPublishQueueId: queueId,
        scheduledPublishStatus: "pending",
      });
      expect(change(changed).data).toBe(changed);
    });
    await mirror();
    expect(h.mutate).toHaveBeenCalledExactlyOnceWith(owner, expect.any(Function));
  });
  it("leaves a missing project or deleted asset alone", async () => {
    h.mutate.mockImplementation(async (_owner, change) => {
      for (const data of [
        { projects: [], content: [asset] },
        { projects: [project], content: [] },
      ]) {
        expect(change(data).data).toBe(data);
      }
    });
    await mirror();
    expect(h.mutate).toHaveBeenCalledTimes(1);
  });
});
