import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ContentAsset, Project } from "./types";
const h = vi.hoisted(() => ({ read: vi.fn(), rpc: vi.fn(), blockers: vi.fn() }));
vi.mock("./workspace.server", () => ({ readWorkspaceRow: h.read }));
vi.mock("./checklist", () => ({ publishBlockers: h.blockers }));
vi.mock("@/integrations/supabase/client.server", () => ({ supabaseAdmin: { rpc: h.rpc } }));
import { armSchedulerPublication } from "./scheduler-approval.server";
const owner = "00000000-0000-4000-8000-000000000001";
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
const arm = (topicGuard?: Parameters<typeof armSchedulerPublication>[6]) =>
  armSchedulerPublication(
    owner,
    asset,
    project,
    [asset],
    "00000000-0000-4000-8000-000000000010",
    asset.autoSchedulerPlannedAt!,
    topicGuard,
  );
beforeEach(() => {
  vi.resetAllMocks();
  h.read.mockResolvedValue({
    rev: 4,
    data: { projects: [structuredClone(project)], content: [structuredClone(asset)] },
  });
  h.blockers.mockReturnValue([]);
  h.rpc.mockResolvedValue({ data: true, error: null });
});
describe("scheduler exact approval and atomic queue boundary", () => {
  it("passes current revision and rederived version to one atomic RPC", async () => {
    await arm();
    expect(h.rpc).toHaveBeenCalledTimes(1);
    expect(h.rpc).toHaveBeenCalledWith(
      "arm_scheduler_publication",
      expect.objectContaining({
        p_user: owner,
        p_project: "p",
        p_asset: "a",
        p_expected: 4,
        p_hash: expect.stringMatching(/^[a-f0-9]{64}$/),
      }),
    );
  });
  it("binds the topic check and publication grant to the very same workspace revision", async () => {
    const data = { projects: [project], content: [asset], opportunities: [{ id: "topic" }] };
    h.read.mockResolvedValueOnce({ rev: 11, data });
    const check = vi.fn(() => true);
    await arm(check);
    expect(h.read).toHaveBeenCalledOnce();
    expect(check).toHaveBeenCalledExactlyOnceWith(data);
    expect(h.rpc).toHaveBeenCalledExactlyOnceWith(
      "arm_scheduler_publication",
      expect.objectContaining({ p_expected: 11 }),
    );
  });
  it("blocks an unchanged approved asset if its topic changed", async () => {
    const check = vi.fn(() => false);
    await expect(arm(check)).rejects.toThrow("scheduler_context_changed");
    expect(check).toHaveBeenCalledOnce();
    expect(h.rpc).not.toHaveBeenCalled();
  });
  it("requires a workspace before checking a monthly source", async () => {
    h.read.mockResolvedValueOnce(null);
    const check = vi.fn(() => true);
    await expect(arm(check)).rejects.toThrow("scheduler_context_changed");
    expect(check).not.toHaveBeenCalled();
    expect(h.rpc).not.toHaveBeenCalled();
  });
  it("never treats a pending check as permission to queue", async () => {
    const check = vi.fn().mockResolvedValue(false);
    await expect(arm(check)).rejects.toThrow("scheduler_context_changed");
    expect(h.rpc).not.toHaveBeenCalled();
  });
  it("does not rearm on a new revision after a guarded commit loses a race", async () => {
    h.rpc.mockResolvedValueOnce({ data: false, error: null });
    const check = vi.fn(() => true);
    await expect(arm(check)).rejects.toThrow("scheduler_publication_needs_review");
    expect(h.read).toHaveBeenCalledOnce();
    expect(check).toHaveBeenCalledOnce();
    expect(h.rpc).toHaveBeenCalledOnce();
  });
  it.each([
    { enabled: false, mode: "auto_publish" },
    { enabled: true, mode: "approve_first" },
    { enabled: true, mode: "auto_publish", weekdays: [] },
    { enabled: true, mode: "auto_publish", weekdays: [2, 2, 4] },
    { enabled: true, mode: "auto_publish", publishTime: "invalid" },
    { enabled: true, mode: "auto_publish", timeZone: "" },
    { enabled: true, mode: "auto_publish", publishTime: "11:00" },
  ])("refuses changed explicit authority: %s", async (autoScheduler) => {
    h.read.mockResolvedValue({
      rev: 5,
      data: { projects: [{ ...project, autoScheduler }], content: [asset] },
    });
    await expect(arm()).rejects.toThrow("scheduler_authority_changed");
    expect(h.rpc).not.toHaveBeenCalled();
  });
  it("does not arm a malformed prepared schedule against valid saved defaults", async () => {
    const prepared = {
      ...project,
      autoScheduler: { ...project.autoScheduler!, weekdays: [] },
    };
    await expect(
      armSchedulerPublication(
        owner,
        asset,
        prepared,
        [asset],
        "lease",
        asset.autoSchedulerPlannedAt!,
      ),
    ).rejects.toThrow("scheduler_authority_changed");
    expect(h.read).not.toHaveBeenCalled();
    expect(h.rpc).not.toHaveBeenCalled();
  });
  it("allows an explicitly saved cadence matching a legacy partial schedule", async () => {
    const saved = {
      ...project,
      autoScheduler: {
        ...project.autoScheduler!,
        weekdays: [4, 2],
        publishTime: "09:00",
        timeZone: "Europe/Stockholm",
      },
    };
    h.read.mockResolvedValue({ rev: 5, data: { projects: [saved], content: [asset] } });
    await arm();
    expect(h.rpc).toHaveBeenCalledOnce();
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
