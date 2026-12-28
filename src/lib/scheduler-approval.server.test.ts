import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ContentAsset, Project } from "./types";
import { publicationVersion } from "./publication-version";
import { buildActiveInternalPaths } from "./publish-targets";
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
  vi.stubEnv("MILO_BOOKING_MODE", undefined);
  h.read.mockResolvedValue({
    rev: 4,
    data: { projects: [structuredClone(project)], content: [structuredClone(asset)] },
  });
  h.blockers.mockReturnValue([]);
  h.rpc.mockResolvedValue({ data: true, error: null, status: 200 });
});
afterEach(() => vi.unstubAllEnvs());
describe("scheduler exact approval and atomic queue boundary", () => {
  it.each([undefined, "legacy"])(
    "passes current revision and rederived version to one boolean RPC with mode %s",
    async (mode) => {
      vi.stubEnv("MILO_BOOKING_MODE", mode);
      await expect(arm()).resolves.toBe("legacy");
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
    },
  );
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
  it.each([202, 206, undefined])(
    "never treats a legacy boolean as confirmed with HTTP status %s",
    async (status) => {
      for (const data of [true, false]) {
        h.rpc.mockResolvedValueOnce({
          data,
          error: null,
          ...(status === undefined ? {} : { status }),
        });
        await expect(arm()).rejects.toThrow("schedule_unconfirmed");
      }
      expect(h.rpc).toHaveBeenCalledTimes(2);
    },
  );
  it("preserves a confirmed legacy publication hold separately from ambiguous delivery", async () => {
    const body = { data: null, error: { code: "40001", message: "publication_in_flight" } };
    h.rpc
      .mockResolvedValueOnce({ ...body, status: 400 })
      .mockResolvedValueOnce({ ...body, status: 503 });
    await expect(arm()).rejects.toThrow("publication_in_flight");
    await expect(arm()).rejects.toThrow("schedule_unconfirmed");
    expect(h.rpc).toHaveBeenCalledTimes(2);
  });
  it("never retries an uncertain legacy commit", async () => {
    h.rpc.mockResolvedValue({ data: null, error: "uncertain" });
    await expect(arm()).rejects.toThrow("schedule_unconfirmed");
    expect(h.rpc).toHaveBeenCalledTimes(1);
  });
  it("distinguishes a refused legacy arm from a lost reply", async () => {
    h.rpc
      .mockResolvedValueOnce({ data: false, error: null, status: 200 })
      .mockRejectedValueOnce(new Error("lost"));
    await expect(arm()).rejects.toThrow("schedule_changed");
    await expect(arm()).rejects.toThrow("schedule_unconfirmed");
    expect(h.rpc).toHaveBeenCalledTimes(2);
  });
  it("only treats an explicit legacy SQL refusal as a known outcome", async () => {
    const body = { data: null, error: { code: "P0001", message: "scheduler_authority_changed" } };
    h.rpc
      .mockResolvedValueOnce({ ...body, status: 400 })
      .mockResolvedValueOnce({ ...body, status: 503 });
    await expect(arm()).rejects.toThrow("schedule_changed");
    await expect(arm()).rejects.toThrow("schedule_unconfirmed");
    expect(h.rpc).toHaveBeenCalledTimes(2);
  });
  it("does not fall back on an invalid mode", async () => {
    vi.stubEnv("MILO_BOOKING_MODE", "future");
    await expect(arm()).rejects.toThrow("booking_mode_invalid");
    expect(h.rpc).not.toHaveBeenCalled();
  });
  describe("atomic-v1", () => {
    const receipt = {
      id: "10000000-0000-4000-8000-000000000022",
      user_id: owner,
      project_id: "p",
      asset_id: "a",
      rev: 5,
      status: "pending",
      publish_at: asset.autoSchedulerPlannedAt,
      created_at: "2026-09-11T00:00:00Z",
      attempts: 0,
    };
    const reply = vi.fn();
    beforeEach(() => {
      vi.stubEnv("MILO_BOOKING_MODE", "atomic-v1");
      reply.mockResolvedValue({ status: 200, data: receipt, error: null });
      h.rpc.mockImplementation(() => ({ abortSignal: () => ({ retry: reply }) }));
    });
    it("uses the current saved article, project, revision, corpus and original lease for a single transaction", async () => {
      const prepared = { ...asset, markdown: "See [this example](/visible)." };
      const current = { ...prepared, editorNotes: "Saved note" };
      const sibling = { ...asset, id: "b", liveUrl: "https://example.com/visible" };
      const rows = [current, sibling];
      h.read.mockResolvedValue({ rev: 12, data: { projects: [project], content: rows } });
      reply.mockResolvedValue({ status: 200, data: { ...receipt, rev: 13 }, error: null });
      const withCorpus = () =>
        armSchedulerPublication(
          owner,
          prepared,
          project,
          [prepared, sibling],
          "00000000-0000-4000-8000-000000000010",
          asset.autoSchedulerPlannedAt!,
        );
      h.read.mockResolvedValueOnce({ rev: 11, data: { projects: [project], content: [current] } });
      await expect(withCorpus()).rejects.toThrow("scheduler_publication_changed");
      expect(h.rpc).not.toHaveBeenCalled();
      await expect(withCorpus()).resolves.toBe("atomic");
      expect(h.rpc).toHaveBeenCalledExactlyOnceWith("commit_publication_booking_v1", {
        action: "automatic",
        owner_id: owner,
        project: "p",
        article: "a",
        expected: 12,
        saved: current,
        prior_id: null,
        prior_at: null,
        prior_state: null,
        requested: asset.autoSchedulerPlannedAt,
        version_hash: (
          await publicationVersion(current, project, buildActiveInternalPaths(project, rows))
        ).hash,
        destination: null,
        lease: "00000000-0000-4000-8000-000000000010",
      });
      expect(reply).toHaveBeenCalledExactlyOnceWith(false);
    });
    it("returns an explicit manual publication hold for review without falling back", async () => {
      reply.mockResolvedValueOnce({
        status: 400,
        data: null,
        error: { code: "40001", message: "publication_in_flight" },
      });
      await expect(arm()).rejects.toThrow("publication_in_flight");
      expect(h.rpc).toHaveBeenCalledTimes(1);
      expect(h.rpc.mock.calls[0][0]).toBe("commit_publication_booking_v1");
    });
    it("never calls legacy after an unconfirmed reply or recognized rejection", async () => {
      reply.mockRejectedValueOnce(new Error("lost")).mockResolvedValueOnce({
        status: 400,
        data: null,
        error: { code: "P0001", message: "lease_not_active" },
      });
      await expect(arm()).rejects.toThrow("schedule_unconfirmed");
      await expect(arm()).rejects.toThrow("schedule_changed");
      expect(h.rpc.mock.calls.map(([name]) => name)).toEqual([
        "commit_publication_booking_v1",
        "commit_publication_booking_v1",
      ]);
    });
    it("does not arm a changed saved slot, duplicate ID, changed configuration or changed publication", async () => {
      const changed = {
        ...project,
        autoScheduler: { ...project.autoScheduler, mode: "approve_first" },
      };
      for (const row of [
        {
          projects: [project],
          content: [{ ...asset, autoSchedulerPlannedAt: "2099-09-15T07:00:00.000001Z" }],
        },
        { projects: [project], content: [asset, { ...asset, projectId: "other" }] },
        { projects: [changed], content: [asset] },
        { projects: [project], content: [{ ...asset, markdown: "changed" }] },
      ]) {
        h.read.mockResolvedValueOnce({ rev: 4, data: row });
        await expect(arm()).rejects.toThrow();
      }
      expect(h.rpc).not.toHaveBeenCalled();
    });
  });
});
