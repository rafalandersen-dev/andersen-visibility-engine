import { createClient } from "@supabase/supabase-js";
import { GenerationResultUnavailableError } from "./generation-result.server";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { runMonthlyAutoScheduler } from "./auto-scheduler.server";
import { UsageLimitError, UsageUnavailableError } from "./ai-usage.server";
import { AiExpenseUnavailableError } from "./ai-expense.server";
import type { WorkspaceData } from "./workspace.server";
import type { ContentAsset, Opportunity } from "./types";

const mocks = vi.hoisted(() => ({
  control: vi.fn(),
  users: vi.fn(),
  remaining: vi.fn(),
  generate: vi.fn(),
  discover: vi.fn(),
  sitemap: vi.fn(),
  read: vi.fn(),
  mutate: vi.fn(),
  heartbeat: vi.fn(),
  acquire: vi.fn(),
  assertLease: vi.fn(),
  releaseLease: vi.fn(),
  insert: vi.fn(),
  queue: vi.fn(),
  request: vi.fn<typeof fetch>(),
  http: false,
}));
vi.mock("./weekly-preparation.server", () => ({ readSchedulerControl: mocks.control }));
vi.mock("./scheduler-approval.server", () => ({
  armSchedulerPublication: async (
    _user: string,
    _asset: ContentAsset,
    _project: unknown,
    _corpus: unknown,
    _lease: string,
    _publishAt: string,
    topicGuard?: (data: WorkspaceData) => boolean,
  ) => {
    if (topicGuard && !topicGuard(workspace)) throw new Error("scheduler_context_changed");
    const result = await mocks.insert();
    if (result.error) throw new Error("queue_failed");
  },
}));
vi.mock("./auto-scheduler-lease.server", () => ({
  acquireSchedulerLease: mocks.acquire,
  assertSchedulerLease: mocks.assertLease,
  releaseSchedulerLease: mocks.releaseLease,
}));
vi.mock("./checklist", () => ({ publishBlockers: () => [] }));
vi.mock("./ai-usage.server", async (original) => ({
  ...(await original<typeof import("./ai-usage.server")>()),
  remainingAiUsage: mocks.remaining,
}));
vi.mock("./sitemap.functions", () => ({ fetchSitemapInventoryCore: mocks.sitemap }));
vi.mock("./ai.functions", () => ({
  generateContentCore: mocks.generate,
  generateOpportunitiesCore: mocks.discover,
}));
vi.mock("./workspace.server", () => ({
  listWorkspaceUserIds: mocks.users,
  readWorkspaceRow: mocks.read,
  mutateWorkspace: mocks.mutate,
}));
vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: {
    rpc: mocks.heartbeat,
    from(table: string) {
      // Only test the installed client against a local simulated transport.
      if (mocks.http)
        return createClient("https://isolated.example.invalid", "local-fixture", {
          auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
          global: { fetch: mocks.request },
        }).from(table);
      return {
        insert: mocks.insert,
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        in: vi.fn().mockReturnThis(),
        limit: vi.fn().mockReturnThis(),
        abortSignal: vi.fn().mockReturnThis(),
        retry: vi.fn().mockReturnThis(),
        then(resolve: (v: unknown) => unknown) {
          return Promise.resolve(mocks.queue()).then(resolve);
        },
      };
    },
  },
}));

const now = new Date("2026-09-25T06:00:00Z");
let workspace: WorkspaceData;
beforeEach(() => {
  vi.clearAllMocks();
  mocks.users.mockResolvedValue(["user"]);
  mocks.control.mockResolvedValue({ engine: "monthly", revision: 1 });
  vi.stubEnv("RESEND_API_KEY", "");
  mocks.remaining.mockResolvedValue(3);
  mocks.http = false;
  mocks.request.mockReset();
  mocks.queue.mockReturnValue({ data: [], error: null, count: 0 });
  mocks.acquire.mockResolvedValue("00000000-0000-4000-8000-000000000010");
  mocks.assertLease.mockResolvedValue(undefined);
  mocks.releaseLease.mockResolvedValue(undefined);
  mocks.insert.mockResolvedValue({ data: null, error: null });
  mocks.heartbeat.mockResolvedValue({ data: null, error: null });
  mocks.discover.mockResolvedValue({ opportunities: [] });
  mocks.sitemap.mockResolvedValue(null);
  workspace = {
    // An intentionally forged blob is irrelevant to the server quota read.
    subscription: { planId: "agency", status: "active" },
    projects: [
      {
        id: "p1",
        name: "Sample",
        businessName: "Sample",
        websiteUrl: "",
        autoScheduler: { enabled: true, mode: "approve_first" },
      },
    ],
    opportunities: [1, 2, 3].map((id) => ({
      id: `o${id}`,
      projectId: "p1",
      title: `Topic ${id}`,
      status: "captured",
      language: "English",
    })),
    content: [],
  };
  mocks.read.mockImplementation(async () => ({ data: workspace }));
  mocks.mutate.mockImplementation(async (_user, change) => {
    const next = change(workspace);
    workspace = next.data;
    return { result: next.result, rev: 1 };
  });
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("autopilot budget failures", () => {
  it.each(["weekly", "paused"])(
    "skips %s projects without generation or summary email",
    async (engine) => {
      mocks.control.mockResolvedValue({ engine });
      const summary = await runMonthlyAutoScheduler(now);
      expect(summary.projects).toEqual([]);
      expect(mocks.acquire).not.toHaveBeenCalled();
      expect(mocks.discover).not.toHaveBeenCalled();
      expect(mocks.generate).not.toHaveBeenCalled();
    },
  );
  it("contains an unavailable control to its project and sends no unverified monthly email", async () => {
    const first = (workspace.projects as Array<Record<string, unknown>>)[0];
    workspace.projects = [first, { ...first, id: "p2" }];
    first.autoScheduler = { enabled: true, summaryEmail: "owner@example.com" };
    mocks.control
      .mockRejectedValueOnce(new Error("scheduler_control_unavailable"))
      .mockResolvedValue({ engine: "monthly" });
    mocks.remaining.mockResolvedValue(0);
    const summary = await runMonthlyAutoScheduler(now);
    expect(summary.projects).toHaveLength(2);
    expect(summary.projects[0]).toMatchObject({
      projectId: "p1",
      error: "scheduler_control_unavailable",
    });
    expect(summary.projects[0].summaryEmailTo).toBeUndefined();
    expect(mocks.acquire).toHaveBeenCalledTimes(1);
    expect(mocks.acquire).toHaveBeenCalledWith("user", "p2", expect.any(String));
  });
  it.each([
    { data: null, error: { message: "unavailable" } },
    { data: null, error: null },
    { data: [{ publish_at: "invalid" }], error: null, count: 1 },
    { data: [], error: null },
    { data: [], error: null, count: null },
    { data: [], error: null, count: 1 },
    { data: [], error: null, count: -1 },
    { data: [], error: null, count: "0" },
    { data: [{ publish_at: "2026-10-01T09:00:00" }], error: null, count: 1 },
    { data: [{ publish_at: "2026-02-30T06:00:00+00:00" }], error: null, count: 1 },
    { data: [{ publish_at: "2026-10-01T09:00:00+02:00" }], error: null, count: 0 },
  ])("does not spend when existing bookings cannot be verified", async (result) => {
    mocks.queue.mockReturnValue(result);
    const summary = await runMonthlyAutoScheduler(now);
    expect(summary.projects[0].error).toContain("queue unavailable");
    expect(mocks.releaseLease).toHaveBeenCalledExactlyOnceWith(
      "user",
      "p1",
      "00000000-0000-4000-8000-000000000010",
    );
    expect(mocks.remaining).not.toHaveBeenCalled();
    expect(mocks.mutate).not.toHaveBeenCalled();
    expect(mocks.insert).not.toHaveBeenCalled();
    expect(mocks.generate).not.toHaveBeenCalled();
    expect(mocks.discover).not.toHaveBeenCalled();
  });
  it.each([-2, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
    "rejects an invalid remaining allowance %s before work",
    async (amount) => {
      mocks.remaining.mockResolvedValue(amount);
      const result = await runMonthlyAutoScheduler(now);
      expect(result.projects[0].error).toContain("AI work is paused");
      expect(mocks.releaseLease).toHaveBeenCalledOnce();
      expect(mocks.discover).not.toHaveBeenCalled();
      expect(mocks.generate).not.toHaveBeenCalled();
      expect(mocks.insert).not.toHaveBeenCalled();
      expect(mocks.mutate).not.toHaveBeenCalled();
    },
  );
  it("preserves the unlimited allowance for the verified owner", async () => {
    mocks.remaining.mockResolvedValue(-1);
    mocks.generate.mockResolvedValue({ markdown: "Saved", hookProposals: [] });
    const result = await runMonthlyAutoScheduler(now);
    expect(result.projects[0]).toMatchObject({
      remainingQuota: -1,
      slots: 9,
      target: 9,
      quotaSkipped: 0,
    });
    expect(mocks.releaseLease).toHaveBeenCalledOnce();
  });
  it("keeps an uncertain lease release visible after a failed booking read", async () => {
    mocks.queue.mockReturnValue({ data: [], count: 1, error: null });
    mocks.releaseLease.mockRejectedValueOnce(Error("Scheduler completion needs recovery review."));
    const result = await runMonthlyAutoScheduler(now);
    expect(result.projects[0].error).toContain("recovery review");
    expect(mocks.releaseLease).toHaveBeenCalledOnce();
    expect(mocks.remaining).not.toHaveBeenCalled();
    expect(mocks.generate).not.toHaveBeenCalled();
  });
  it("does not prepare January 1 twice after a switch from weekly to monthly", async () => {
    workspace.projects = [
      {
        id: "p1",
        name: "Sample",
        websiteUrl: "https://synthetic.example.invalid/",
        autoScheduler: {
          enabled: true,
          mode: "approve_first",
          weekdays: [5],
          timeZone: "Europe/Stockholm",
          publishTime: "09:00",
        },
      },
    ];
    workspace.content = [
      {
        id: "weekly",
        projectId: "p1",
        status: "Draft",
        autoScheduledFor: "week:2026-12-28",
        autoSchedulerPlannedAt: "2027-01-01T08:00:00Z",
      },
    ];
    const booked = ["08", "15", "22", "29"].map((day) => ({
      publish_at: "2027-01-" + day + "T08:00:00Z",
    }));
    mocks.queue.mockReturnValue({ data: booked, count: booked.length, error: null });
    const result = await runMonthlyAutoScheduler(new Date("2026-12-28T06:00:00Z"));
    expect(result.projects[0]).toMatchObject({ slots: 0, target: 0, generated: 0, armed: 0 });
    expect(mocks.sitemap).not.toHaveBeenCalled();
    expect(mocks.discover).not.toHaveBeenCalled();
    expect(mocks.generate).not.toHaveBeenCalled();
    expect(mocks.mutate).not.toHaveBeenCalled();
    expect(mocks.insert).not.toHaveBeenCalled();
  });
  it("resumes with the remaining quota without subtracting prior usage again", async () => {
    workspace.content = [{ id: "old", projectId: "p1", autoScheduledFor: "2026-10" }];
    mocks.remaining.mockResolvedValue(2);
    mocks.generate.mockResolvedValue({ markdown: "Saved", hookProposals: [] });
    const summary = await runMonthlyAutoScheduler(now);
    expect(summary.projects[0]).toMatchObject({ target: 2, generated: 2 });
    expect(mocks.generate).toHaveBeenCalledTimes(2);
    const saved = (workspace.content as ContentAsset[]).filter((a) => a.id !== "old");
    expect(saved.every((a) => !!a.autoSchedulerPlannedAt && !a.scheduledPublishAt)).toBe(true);
    expect(new Set(saved.map((a) => a.autoSchedulerPlannedAt)).size).toBe(2);
  });
  it("does not generate when another scheduler owns the project", async () => {
    mocks.acquire.mockRejectedValueOnce(new Error("Scheduler already active"));
    const result = await runMonthlyAutoScheduler(now);
    expect(result.projects[0].error).toBe("Scheduler already active");
    expect(mocks.generate).not.toHaveBeenCalled();
    expect(mocks.discover).not.toHaveBeenCalled();
    expect(mocks.releaseLease).not.toHaveBeenCalled();
  });
  it("retains the first saved draft when ownership is lost before the next generation", async () => {
    mocks.generate.mockResolvedValue({
      metaTitle: "First",
      metaDescription: "D",
      h1: "First",
      markdown: "Saved draft",
      hookProposals: [],
    });
    mocks.assertLease
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("Ownership unknown"));
    const result = await runMonthlyAutoScheduler(now);
    expect(mocks.generate).toHaveBeenCalledTimes(1);
    expect(workspace.content).toHaveLength(1);
    expect(result.projects[0]).toMatchObject({
      error: "Ownership unknown",
      generated: 1,
      held: 1,
      slots: 9,
      target: 3,
      quotaSkipped: 6,
      flaggedEmpty: 2,
    });
    expect(mocks.releaseLease).not.toHaveBeenCalled();
  });
  it("stops before discovery or generation if the quota cannot be read", async () => {
    mocks.remaining.mockRejectedValue(new UsageUnavailableError("contentGeneration"));
    const summary = await runMonthlyAutoScheduler(now);
    expect(summary.projects[0].error).toContain("AI work is paused");
    expect(mocks.generate).not.toHaveBeenCalled();
    expect(mocks.discover).not.toHaveBeenCalled();
    expect(mocks.mutate).not.toHaveBeenCalled();
    expect(mocks.heartbeat).toHaveBeenCalled();
  });

  it("uses the authoritative quota reader, regardless of the workspace subscription", async () => {
    mocks.remaining.mockResolvedValue(0);
    const summary = await runMonthlyAutoScheduler(now);
    expect(summary.projects[0].target).toBe(0);
    expect(mocks.remaining).toHaveBeenCalledWith({
      userId: "user",
      bucket: "contentGeneration",
      now,
    });
    expect(mocks.generate).not.toHaveBeenCalled();
  });

  it.each([
    new GenerationResultUnavailableError(),
    new UsageUnavailableError("contentGeneration"),
    new UsageLimitError("contentGeneration", 3, 3, "Monthly content limit reached."),
    new AiExpenseUnavailableError("budget_exhausted"),
  ])("retains completed drafts and stops all remaining attempts after %s", async (failure) => {
    mocks.generate
      .mockResolvedValueOnce({
        metaTitle: "Draft",
        metaDescription: "Description",
        h1: "Draft",
        markdown: "A useful prepared article.",
        hookProposals: [],
      })
      .mockRejectedValue(failure);
    const summary = await runMonthlyAutoScheduler(now);
    expect(mocks.generate).toHaveBeenCalledTimes(2);
    expect(mocks.generate.mock.calls.every((call) => call[2]?.enforceLimit === true)).toBe(true);
    expect(summary.projects[0]).toMatchObject({
      generated: 1,
      held: 1,
      armed: 0,
      flaggedEmpty: 2,
      error: failure.message,
    });
    expect(workspace.content).toHaveLength(1);
    expect((workspace.content as ContentAsset[])[0].markdown).toBe("A useful prepared article.");
    expect((workspace.opportunities as Opportunity[])[1].status).toBe("captured");
  });

  it("persists a completed draft before waiting for the next provider call", async () => {
    let release: (value: unknown) => void = () => undefined;
    let started: () => void = () => undefined;
    const secondStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const second = new Promise((resolve) => {
      release = resolve;
    });
    mocks.generate
      .mockResolvedValueOnce({
        metaTitle: "First",
        metaDescription: "D",
        h1: "First",
        markdown: "Already delivered draft",
        hookProposals: [],
      })
      .mockImplementationOnce(() => {
        started();
        return second;
      })
      .mockResolvedValue(null);
    const running = runMonthlyAutoScheduler(now);
    await secondStarted;
    const savedWhileSecondPending = (workspace.content as ContentAsset[]).map((a) => a.markdown);
    release(null);
    await running;
    expect(savedWhileSecondPending).toEqual(["Already delivered draft"]);
  });

  it("does not spend on another generation after a workspace save fails", async () => {
    mocks.generate.mockResolvedValue({
      metaTitle: "First",
      metaDescription: "D",
      h1: "First",
      markdown: "Delivered draft",
      hookProposals: [],
    });
    mocks.mutate.mockRejectedValueOnce(new Error("workspace_write_failed"));
    const result = await runMonthlyAutoScheduler(now);
    expect(mocks.generate).toHaveBeenCalledTimes(1);
    expect(result.projects[0].error).toBe("workspace_write_failed");
  });

  it("persists an automatic draft before its queue row and adds the mirror only afterwards", async () => {
    const project = (workspace.projects as Array<Record<string, unknown>>)[0];
    project.autoScheduler = { enabled: true, mode: "auto_publish" };
    project.publishMode = "autoPublishApproved";
    mocks.remaining.mockResolvedValue(1);
    mocks.generate.mockResolvedValue({
      metaTitle: "Calm sessions",
      metaDescription: "D",
      h1: "Calm sessions",
      markdown: "A relaxing article body about sessions in our studio.",
      hookProposals: [{ text: "Need a calmer studio session?", type: "question" }],
    });
    let storedBeforeQueue: ContentAsset[] = [];
    mocks.insert.mockImplementationOnce(async () => {
      storedBeforeQueue = structuredClone(workspace.content as ContentAsset[]);
      return { data: null, error: null };
    });
    const result = await runMonthlyAutoScheduler(now);
    expect(result.projects[0]).toMatchObject({ generated: 1, armed: 1, held: 0 });
    expect(storedBeforeQueue).toHaveLength(1);
    expect(storedBeforeQueue[0].scheduledPublishAt).toBeUndefined();
    expect((workspace.content as ContentAsset[])[0].scheduledPublishStatus).toBe("pending");
    expect(mocks.mutate.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.insert.mock.invocationCallOrder[0],
    );
    expect(mocks.insert.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.mutate.mock.invocationCallOrder[1],
    );
  });

  it("never queues or overwrites a draft already restored and edited while generation returned", async () => {
    const project = (workspace.projects as Array<Record<string, unknown>>)[0];
    project.autoScheduler = { enabled: true, mode: "auto_publish" };
    project.publishMode = "autoPublishApproved";
    mocks.remaining.mockResolvedValue(1);
    const recovered = {
      id: "recovered",
      projectId: "p1",
      opportunityId: "o1",
      markdown: "Owner correction",
      status: "Draft",
    };
    mocks.generate.mockImplementationOnce(async () => {
      workspace.content = [recovered];
      (workspace.opportunities as Array<Record<string, unknown>>)[0].currentContentAssetId =
        "owner-choice";
      return {
        resultId: "recovered",
        metaTitle: "Calm sessions",
        metaDescription: "D",
        h1: "Calm sessions",
        markdown: "A relaxing article body about sessions in our studio.",
        hookProposals: [{ text: "Need a calmer studio session?", type: "question" }],
      };
    });
    const result = await runMonthlyAutoScheduler(now);
    expect(result.projects[0]).toMatchObject({ generated: 1, armed: 0, held: 1 });
    expect(workspace.content).toEqual([recovered]);
    expect(
      (workspace.opportunities as Array<Record<string, unknown>>)[0].currentContentAssetId,
    ).toBe("owner-choice");
    expect(mocks.insert).not.toHaveBeenCalled();
  });

  it("keeps a saved automatic draft unarmed when queue insertion fails", async () => {
    const project = (workspace.projects as Array<Record<string, unknown>>)[0];
    project.autoScheduler = { enabled: true, mode: "auto_publish" };
    project.publishMode = "autoPublishApproved";
    mocks.remaining.mockResolvedValue(1);
    mocks.generate.mockResolvedValue({
      metaTitle: "Calm sessions",
      metaDescription: "D",
      h1: "Calm sessions",
      markdown: "A relaxing article body about sessions in our studio.",
      hookProposals: [{ text: "Need a calmer studio session?", type: "question" }],
    });
    mocks.insert.mockResolvedValueOnce({ data: null, error: { message: "unavailable" } });
    const result = await runMonthlyAutoScheduler(now);
    expect(result.projects[0]).toMatchObject({ generated: 1, armed: 0, held: 1 });
    expect(workspace.content).toHaveLength(1);
    expect((workspace.content as ContentAsset[])[0].scheduledPublishAt).toBeUndefined();
  });

  it.each([
    new UsageUnavailableError("aiCredits"),
    new AiExpenseUnavailableError("budget_unconfigured"),
  ])(
    "reports an unavailable discovery budget instead of hiding it as no ideas: %s",
    async (failure) => {
      workspace.opportunities = [];
      mocks.discover.mockRejectedValue(failure);
      const summary = await runMonthlyAutoScheduler(now);
      expect(mocks.discover.mock.calls[0][2]).toEqual({
        enforceLimit: true,
        beforeDispatch: expect.any(Function),
      });
      expect(summary.projects[0]).toMatchObject({
        slots: 9,
        remainingQuota: 3,
        target: 3,
        generated: 0,
        quotaSkipped: 6,
        flaggedEmpty: 3,
      });
      expect(summary.projects[0].error).toContain("AI work is paused");
      expect(mocks.generate).not.toHaveBeenCalled();
    },
  );
});

describe("monthly topic ownership", () => {
  const project = () => (workspace.projects as Array<Record<string, unknown>>)[0];
  const topic = () => (workspace.opportunities as Array<Record<string, unknown>>)[0];
  const draft = {
    resultId: "receipt-id",
    markdown: "A relaxing article body about sessions in our studio.",
    hookProposals: [{ text: "Need a calmer studio session?", type: "question" }],
  };
  beforeEach(() => {
    project().primaryContentLanguage = "sv";
    project().autoScheduler = { enabled: true, mode: "auto_publish" };
    project().publishMode = "manualLive";
    topic().language = "pl";
    mocks.remaining.mockResolvedValue(1);
    mocks.generate.mockResolvedValue(draft);
  });

  it.each(["explicit", "inherited", "unsupported", "other project"])(
    "refuses %s topic changes at the expense dispatch boundary",
    async (edit) => {
      if (edit === "inherited") topic().language = "";
      const provider = vi.fn();
      mocks.generate.mockImplementationOnce(async (_owner, _input, options) => {
        if (edit === "inherited") project().primaryContentLanguage = "da";
        else if (edit === "other project") topic().projectId = "p2";
        else topic().language = edit === "unsupported" ? "unknown" : "da";
        await options.beforeDispatch();
        provider();
        return draft;
      });
      const result = await runMonthlyAutoScheduler(now);
      expect(provider).not.toHaveBeenCalled();
      expect(result.projects[0]).toMatchObject({
        error: "scheduler_context_changed",
        generated: 0,
        armed: 0,
        flaggedEmpty: 1,
      });
      expect(mocks.mutate).not.toHaveBeenCalled();
      expect(mocks.insert).not.toHaveBeenCalled();
    },
  );

  it.each(["explicit", "inherited"])("permits equivalent %s language aliases", async (mode) => {
    if (mode === "inherited") topic().language = " ";
    mocks.generate.mockImplementationOnce(async (_owner, _input, options) => {
      topic().language = mode === "inherited" ? "" : "Polski";
      project().primaryContentLanguage = "sv-SE";
      await options.beforeDispatch();
      return draft;
    });
    const result = await runMonthlyAutoScheduler(now);
    expect(result.projects[0]).toMatchObject({ generated: 1, armed: 1 });
    expect(workspace.content).toMatchObject([
      { id: "receipt-id", language: mode === "inherited" ? "Swedish" : "Polish" },
    ]);
    expect(mocks.insert).toHaveBeenCalledOnce();
  });

  it.each(["removed", "replaced", "language", "other project", "new draft"])(
    "does not bind the retained result to a %s topic on a workspace retry",
    async (edit) => {
      mocks.remaining.mockResolvedValue(3);
      mocks.mutate.mockImplementationOnce(async (_owner, apply) => {
        apply(workspace); // Another revision wins. Only the retried mutation can persist.
        if (edit === "removed") workspace.opportunities = [];
        else if (edit === "replaced") topic().title = "Different owner topic";
        else if (edit === "language") topic().language = "da";
        else if (edit === "other project") topic().projectId = "p2";
        else topic().currentContentAssetId = "owner-draft";
        const next = apply(workspace);
        workspace = next.data;
        return { result: next.result, rev: 4 };
      });
      const result = await runMonthlyAutoScheduler(now);
      expect(workspace.content).toEqual([]);
      if (edit === "removed") expect(workspace.opportunities).toEqual([]);
      else {
        expect(topic().status).toBe("captured");
        expect(topic().currentContentAssetId).toBe(
          edit === "new draft" ? "owner-draft" : undefined,
        );
      }
      expect(mocks.generate).toHaveBeenCalledOnce();
      expect(mocks.insert).not.toHaveBeenCalled();
      expect(result.projects[0]).toMatchObject({ error: "scheduler_context_changed", armed: 0 });
    },
  );

  it("checks the saved topic again after attachment and before arming", async () => {
    mocks.mutate.mockImplementationOnce(async (_owner, apply) => {
      const next = apply(workspace);
      workspace = next.data;
      topic().language = "da";
      return { result: next.result, rev: 2 };
    });
    const result = await runMonthlyAutoScheduler(now);
    expect(mocks.insert).not.toHaveBeenCalled();
    expect(result.projects[0]).toMatchObject({
      error: "scheduler_context_changed",
      generated: 1,
      held: 1,
      armed: 0,
    });
    expect(workspace.content).toMatchObject([{ language: "Polish" }]);
    expect((workspace.content as ContentAsset[])[0].scheduledPublishAt).toBeUndefined();
  });

  it.each(["unchanged", "inherited change"])(
    "checks generated topics with no prior board row (%s)",
    async (edit) => {
      workspace.opportunities = [];
      mocks.discover.mockResolvedValueOnce({
        opportunities: [{ title: "Fresh idea", language: "" }],
      });
      mocks.generate.mockImplementationOnce(async (_owner, _input, options) => {
        await options.beforeDispatch();
        if (edit === "inherited change") project().primaryContentLanguage = "da";
        return draft;
      });
      const result = await runMonthlyAutoScheduler(now);
      expect(mocks.generate).toHaveBeenCalledOnce();
      if (edit === "unchanged") {
        expect(result.projects[0]).toMatchObject({ generated: 1, armed: 1 });
        expect(topic()).toMatchObject({ title: "Fresh idea", currentContentAssetId: "receipt-id" });
        expect(workspace.content).toMatchObject([
          { language: "Swedish", opportunityId: topic().id },
        ]);
      } else {
        expect(workspace.opportunities).toEqual([]);
        expect(workspace.content).toEqual([]);
        expect(mocks.insert).not.toHaveBeenCalled();
        expect(result.projects[0]).toMatchObject({ error: "scheduler_context_changed", armed: 0 });
      }
    },
  );
});

describe("monthly automation authorization and summaries", () => {
  const recipient = "fixture@example.test";
  const send = vi.fn();
  const project = () => (workspace.projects as Array<Record<string, unknown>>)[0];
  const config = { enabled: true, mode: "approve_first", summaryEmail: recipient };
  const draft = { markdown: "Prepared", hookProposals: [] };
  beforeEach(() => {
    vi.stubGlobal("fetch", send);
    vi.stubEnv("RESEND_API_KEY", "synthetic");
    send.mockReset().mockResolvedValue(new Response(null, { status: 200 }));
    project().autoScheduler = { ...config };
    mocks.generate.mockResolvedValue(draft);
  });
  afterEach(() => vi.unstubAllGlobals());

  it.each(["approve_first", "auto_publish"])(
    "reports a partial queue without spending in %s",
    async (mode) => {
      project().autoScheduler = { ...config, mode };
      mocks.queue.mockReturnValue({ data: [], count: 1, error: null });
      const summary = await runMonthlyAutoScheduler(now);
      expect(summary.projects[0]).toMatchObject({
        armed: 0,
        generated: 0,
        summaryEmailStatus: "accepted",
      });
      expect(send).toHaveBeenCalledTimes(1);
      const email = JSON.parse(send.mock.calls[0][1].body);
      expect(email.to).toEqual([recipient]);
      expect(email.html).toContain("queue unavailable");
      expect(email.html).not.toContain("Quota at start");
      expect(mocks.heartbeat.mock.calls[0][1].summary.projects[0]).toMatchObject({
        generated: 0,
        armed: 0,
        summaryEmailStatus: "accepted",
        error: expect.stringContaining("queue unavailable"),
      });
      expect(mocks.remaining).not.toHaveBeenCalled();
      expect(mocks.generate).not.toHaveBeenCalled();
      expect(mocks.insert).not.toHaveBeenCalled();
    },
  );
  it("keeps an invalid weekly schedule out of the monthly report", async () => {
    project().autoScheduler = { ...config, weekdays: "3" };
    mocks.control.mockResolvedValue({ engine: "weekly", revision: 2 });
    const result = await runMonthlyAutoScheduler(now);
    expect(result.projects).toEqual([]);
    expect(mocks.acquire).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it.each(["workspace", "control"])(
    "releases the acquired token if the pre-work %s read fails",
    async (source) => {
      if (source === "workspace")
        mocks.read
          .mockResolvedValueOnce({ data: workspace })
          .mockRejectedValueOnce(new Error("unavailable"));
      else
        mocks.control
          .mockResolvedValueOnce({ engine: "monthly", revision: 1 })
          .mockRejectedValueOnce(new Error("unavailable"));
      mocks.acquire.mockResolvedValueOnce("no-work-token");
      const result = await runMonthlyAutoScheduler(now);
      expect(result.projects[0].error).toBe("unavailable");
      expect(mocks.releaseLease).toHaveBeenCalledExactlyOnceWith("user", "p1", "no-work-token");
      expect(mocks.remaining).not.toHaveBeenCalled();
      expect(mocks.generate).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    },
  );

  it("isolates malformed schedules from valid projects and later workspaces before any claim", async () => {
    mocks.users.mockResolvedValue(["user", "second"]);
    const good = { id: "good", name: "Valid", autoScheduler: { enabled: true } };
    const invalid = [
      { weekdays: "2" },
      { timeZone: 1 },
      { timeZone: "bad zone" },
      { summaryEmail: 42 },
      { publishTime: "25:61" },
    ].map((fields, i) => ({
      id: "bad" + i,
      name: "Invalid",
      autoScheduler: { enabled: true, ...fields },
    }));
    mocks.read.mockImplementation(async (ownerId) => ({
      data: {
        ...workspace,
        projects: ownerId === "user" ? [null, ...invalid, good] : [{ ...good, id: "later" }],
      },
    }));
    mocks.remaining.mockResolvedValue(0);
    const result = await runMonthlyAutoScheduler(now);
    expect(mocks.acquire.mock.calls.map(([user, id]) => [user, id])).toEqual([
      ["user", "good"],
      ["second", "later"],
    ]);
    expect(result.projects.filter((p) => p.error === "invalid_scheduler_config")).toHaveLength(
      invalid.length,
    );
    expect(result.projects.filter((p) => !p.error).map((p) => p.projectId)).toEqual([
      "good",
      "later",
    ]);
    expect(send).not.toHaveBeenCalled();
  });

  it("suppresses overlapping identical summaries and uses a stable, opaque provider key for replays", async () => {
    mocks.remaining.mockResolvedValue(0);
    let finish!: (response: Response) => void;
    send.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          finish = resolve;
        }),
    );
    const first = runMonthlyAutoScheduler(now);
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    try {
      const second = await runMonthlyAutoScheduler(now);
      expect(second.projects[0].summaryEmailStatus).toBe("skipped");
      expect(send).toHaveBeenCalledOnce();
    } finally {
      finish(new Response(null, { status: 200 }));
      await first;
    }
    await runMonthlyAutoScheduler(now);
    await runMonthlyAutoScheduler(new Date("2026-10-25T06:00:00Z"));
    const keys = send.mock.calls.map(([, init]) => init.headers["Idempotency-Key"]);
    expect(keys).toHaveLength(3);
    expect(keys[0]).toMatch(/^monthly-summary-[a-f0-9]{64}$/);
    expect(keys[0]).toEqual(keys[1]);
    expect(keys[0]).not.toEqual(keys[2]);
  });

  it("uses a separate provider key for equal reports from different projects", async () => {
    workspace.projects = [project(), { ...project(), id: "p2" }];
    mocks.remaining.mockResolvedValue(0);
    await runMonthlyAutoScheduler(now);
    expect(send).toHaveBeenCalledTimes(2);
    const [a, b] = send.mock.calls.map(([, init]) => init);
    expect(a.body).toBe(b.body);
    expect(a.headers["Idempotency-Key"]).not.toEqual(b.headers["Idempotency-Key"]);
  });

  it.each(["approve_first", "auto_publish"])(
    "stops %s when already disabled on the reread under lease",
    async (mode) => {
      project().autoScheduler = { ...config, mode };
      mocks.read.mockResolvedValueOnce({ data: structuredClone(workspace) });
      project().autoScheduler = { ...config, mode, enabled: false };
      await runMonthlyAutoScheduler(now);
      expect(mocks.releaseLease).toHaveBeenCalledOnce();
      expect(mocks.remaining).not.toHaveBeenCalled();
      expect(mocks.generate).not.toHaveBeenCalled();
      expect(mocks.insert).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    },
  );

  it("does not start a sitemap refresh when the owner disabled preparation during the quota read", async () => {
    project().websiteUrl = "https://synthetic.example.invalid/";
    mocks.remaining.mockImplementationOnce(async () => {
      workspace.projects = [{ ...project(), autoScheduler: { ...config, enabled: false } }];
      return 1;
    });
    const result = await runMonthlyAutoScheduler(now);
    expect(mocks.sitemap).not.toHaveBeenCalled();
    expect(mocks.generate).not.toHaveBeenCalled();
    expect(mocks.discover).not.toHaveBeenCalled();
    expect(result.projects[0]).toMatchObject({ error: "scheduler_context_changed", generated: 0 });
    expect(mocks.releaseLease).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
  });

  it("allows both admitted model operations under unchanged authority", async () => {
    workspace.opportunities = [];
    const dispatched: string[] = [];
    mocks.remaining.mockResolvedValue(1);
    mocks.discover.mockImplementationOnce(async (_user, _request, options) => {
      await options.beforeDispatch();
      dispatched.push("discovery");
      return { opportunities: [{ title: "Local sessions", language: "English" }] };
    });
    mocks.generate.mockImplementationOnce(async (_user, _request, options) => {
      await options.beforeDispatch();
      dispatched.push("generation");
      return draft;
    });
    const result = await runMonthlyAutoScheduler(now);
    expect(dispatched).toEqual(["discovery", "generation"]);
    expect(result.projects[0]).toMatchObject({ generated: 1, held: 1, armed: 0 });
    expect(mocks.insert).not.toHaveBeenCalled();
  });

  it.each(["discovery", "generation"])(
    "rechecks permission at dispatch after %s expense admission",
    async (stage) => {
      if (stage === "discovery") workspace.opportunities = [];
      const invoke = stage === "discovery" ? mocks.discover : mocks.generate;
      const provider = vi.fn();
      invoke.mockImplementationOnce(async (_user, _request, options) => {
        // The real gateway can change the error type after the expense reservation.
        expect(options.enforceLimit).toBe(true);
        mocks.control.mockResolvedValue({ engine: "paused", revision: 2 });
        try {
          await options.beforeDispatch?.();
        } catch {
          throw new Error("gateway_error");
        }
        provider();
      });
      const result = await runMonthlyAutoScheduler(now);
      expect(invoke).toHaveBeenCalledTimes(1);
      expect(provider).not.toHaveBeenCalled();
      expect(mocks.mutate).not.toHaveBeenCalled();
      expect(mocks.insert).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
      expect(result.projects[0]).toMatchObject({
        error: "scheduler_context_changed",
        generated: 0,
        armed: 0,
        flaggedEmpty: 3,
      });
    },
  );

  it.each([
    "disabled",
    "review",
    "paused",
    "new time",
    "invalid time",
    "live withdrawn",
    "changed destination",
    "retry",
  ] as const)(
    "retains a completed automatic article as a draft on %s, without approval, booking or further work",
    async (change) => {
      const initial = { ...config, mode: "auto_publish" };
      project().autoScheduler = initial;
      project().publishMode = "manualLive";
      const alter = () => {
        if (change === "paused") mocks.control.mockResolvedValue({ engine: "paused", revision: 2 });
        else if (change === "live withdrawn")
          workspace.projects = [{ ...project(), publishMode: "draftOnly" }];
        else if (change === "changed destination")
          workspace.projects = [
            { ...project(), livePublishEndpoint: "https://changed.example.invalid/" },
          ];
        else {
          const patch =
            change === "review"
              ? { mode: "approve_first" }
              : change === "new time"
                ? { publishTime: "15:42" }
                : change === "invalid time"
                  ? { publishTime: "25:12" }
                  : { enabled: false };
          workspace.projects = [{ ...project(), autoScheduler: { ...initial, ...patch } }];
        }
      };
      if (change === "retry") {
        mocks.mutate.mockImplementationOnce(async (_owner, apply) => {
          apply(workspace); // the first revision lost a race, so only the rerun persists
          alter();
          const result = apply(workspace);
          workspace = result.data;
          return { result: result.result, rev: 3 };
        });
      }
      mocks.generate.mockImplementationOnce(async () => {
        if (change !== "retry") alter();
        return {
          markdown: "A relaxing article body about sessions in our studio.",
          hookProposals: [{ text: "Need a calmer studio session?", type: "question" }],
        };
      });
      const result = await runMonthlyAutoScheduler(now);
      expect(workspace.content).toMatchObject([
        { status: "Draft", markdown: "A relaxing article body about sessions in our studio." },
      ]);
      const article = (workspace.content as ContentAsset[])[0];
      expect(article.hook).toBeUndefined();
      expect(article.hookProposals).toHaveLength(1);
      expect(article.scheduledPublishAt).toBeUndefined();
      expect(article.scheduledPublishStatus).toBeUndefined();
      expect(result.projects[0]).toMatchObject({
        generated: 1,
        armed: 0,
        held: 1,
        flaggedEmpty: 2,
        error: "scheduler_context_changed",
      });
      expect(mocks.generate).toHaveBeenCalledOnce();
      expect(mocks.insert).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    },
  );

  it("checks again before paid discovery after the quota read", async () => {
    workspace.opportunities = [];
    mocks.remaining.mockImplementationOnce(async () => {
      project().autoScheduler = { ...config, enabled: false };
      return 1;
    });
    await runMonthlyAutoScheduler(now);
    expect(mocks.discover).not.toHaveBeenCalled();
    expect(mocks.generate).not.toHaveBeenCalled();
    expect(mocks.releaseLease).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
  });

  it("retains the in-flight draft but stops the remaining work when disabled", async () => {
    mocks.generate.mockImplementationOnce(async () => {
      project().autoScheduler = { ...config, enabled: false };
      return draft;
    });
    const result = await runMonthlyAutoScheduler(now);
    expect(mocks.generate).toHaveBeenCalledTimes(1);
    expect(workspace.content).toHaveLength(1);
    expect(result.projects[0]).toMatchObject({
      generated: 1,
      held: 1,
      armed: 0,
      flaggedEmpty: 2,
      error: "scheduler_context_changed",
    });
    expect(mocks.releaseLease).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    { engine: "weekly", revision: 2 },
    { engine: "paused", revision: 2 },
    { engine: "monthly", revision: 2 },
  ])("rejects a control change before generation %o", async (control) => {
    mocks.remaining.mockImplementationOnce(async () => {
      mocks.control.mockResolvedValue(control);
      return 1;
    });
    await runMonthlyAutoScheduler(now);
    expect(mocks.generate).not.toHaveBeenCalled();
    expect(mocks.releaseLease).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
  });

  it.each([undefined, "replacement@example.test"])(
    "does not send an error report after a recipient change to %s",
    async (summaryEmail) => {
      mocks.remaining.mockImplementationOnce(async () => {
        project().autoScheduler = { ...config, summaryEmail };
        throw new UsageUnavailableError("contentGeneration");
      });
      const result = await runMonthlyAutoScheduler(now);
      expect(result.projects[0].error).toContain("AI work is paused");
      expect(result.projects[0].summaryEmailTo).toBeUndefined();
      expect(result.projects[0].summaryEmailStatus).toBe("skipped");
      expect(send).not.toHaveBeenCalled();
    },
  );

  it.each(["engine", "unavailable", "duplicate"])(
    "checks authority again immediately before sending: %s",
    async (change) => {
      mocks.remaining.mockResolvedValue(0);
      mocks.releaseLease.mockImplementationOnce(async () => {
        if (change === "engine") mocks.control.mockResolvedValue({ engine: "weekly", revision: 2 });
        if (change === "unavailable") mocks.read.mockRejectedValueOnce(new Error("unavailable"));
        if (change === "duplicate") workspace.projects = [project(), project()];
      });
      await runMonthlyAutoScheduler(now);
      expect(send).not.toHaveBeenCalled();
    },
  );

  it("reports all quota-skipped slots and records a rejected summary without retry", async () => {
    send.mockResolvedValueOnce(new Response(null, { status: 403 }));
    mocks.remaining.mockResolvedValue(0);
    const report = (await runMonthlyAutoScheduler(now)).projects[0];
    expect(report).toMatchObject({
      slots: 9,
      quotaSkipped: 9,
      generated: 0,
      summaryEmailStatus: "unconfirmed",
    });
    expect(mocks.generate).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledOnce();
    const request = send.mock.calls[0][1];
    expect(request.signal).toBeInstanceOf(AbortSignal);
    expect(JSON.parse(request.body).html).toContain("Empty: 9");
    expect(mocks.heartbeat.mock.calls[0][1].summary.projects[0]).toMatchObject({
      quotaSkipped: 9,
      summaryEmailStatus: "unconfirmed",
    });
    expect(JSON.stringify(mocks.heartbeat.mock.calls)).not.toContain(recipient);
  });

  it("distinguishes quota at start from available slots and only uses the unchanged recipient", async () => {
    mocks.remaining.mockResolvedValue(2);
    const report = (await runMonthlyAutoScheduler(now)).projects[0];
    expect(report).toMatchObject({
      slots: 9,
      quotaSkipped: 7,
      generated: 2,
      flaggedEmpty: 0,
      summaryEmailStatus: "accepted",
    });
    expect(send).toHaveBeenCalledOnce();
    const body = JSON.parse(send.mock.calls[0][1].body);
    expect(body.to).toEqual([recipient]);
    expect(body.html).toContain("Quota at start: 2");
    expect(body.html).toContain("Empty: 7");
  });
});

describe("monthly booking evidence before generation", () => {
  const due = { publish_at: "2026-10-01T07:00:00.123456+00:00" };
  const response = (rows: unknown[], range?: string) =>
    Response.json(rows, { headers: range ? { "content-range": range } : {} });
  beforeEach(() => {
    mocks.http = true;
    mocks.remaining.mockResolvedValue(0);
  });
  it("requests only active project instants with an exact count and reserves an offset-equivalent minute", async () => {
    mocks.request.mockResolvedValueOnce(response([due], "0-0/1"));
    const summary = await runMonthlyAutoScheduler(now);
    expect(summary.projects[0]).toMatchObject({ slots: 8, target: 0, quotaSkipped: 8 });
    expect(mocks.request).toHaveBeenCalledTimes(1);
    const [url, opts] = mocks.request.mock.calls[0];
    const request = new URL(String(url));
    expect(request.pathname).toBe("/rest/v1/scheduled_publishes");
    expect(opts?.method).toBe("GET");
    expect(new Headers(opts?.headers).get("prefer")).toBe("count=exact");
    expect(opts?.signal).toBeTruthy();
    expect(Object.fromEntries(request.searchParams)).toEqual({
      select: "publish_at",
      user_id: "eq.user",
      project_id: "eq.p1",
      status: "in.(pending,publishing,review_required)",
      limit: "1001",
    });
    expect(mocks.releaseLease).toHaveBeenCalledOnce();
  });
  it.each([
    ["empty", 0, 9],
    ["at the limit", 1000, 8],
  ] as const)("accepts a complete response %s", async (_, size, slots) => {
    mocks.request.mockResolvedValueOnce(
      response(Array(size).fill(due), size ? "0-999/1000" : "*/0"),
    );
    expect((await runMonthlyAutoScheduler(now)).projects[0]).toMatchObject({
      slots,
      quotaSkipped: slots,
    });
    expect(mocks.remaining).toHaveBeenCalledOnce();
  });
  it.each([
    ["no total", () => response([due])],
    ["short page", () => response([due], "0-0/2")],
    ["unknown count", () => response([due], "0-0/*")],
    ["too many active bookings", () => response(Array(1001).fill(due), "0-1000/1001")],
    [
      "failed transport",
      () => {
        throw Error("private provider details");
      },
    ],
  ] as const)("stops only the affected project before paid work on %s", async (_, first) => {
    workspace.projects = [
      ...(workspace.projects as object[]),
      { id: "p2", name: "Second", autoScheduler: { enabled: true } },
    ];
    mocks.request
      .mockImplementationOnce(async () => first())
      .mockResolvedValueOnce(response([], "*/0"));
    const result = await runMonthlyAutoScheduler(now);
    expect(result.projects).toHaveLength(2);
    expect(result.projects[0]).toMatchObject({
      error: expect.stringContaining("queue unavailable"),
      armed: 0,
      generated: 0,
    });
    expect(result.projects[1]).toMatchObject({ projectId: "p2", slots: 9, quotaSkipped: 9 });
    expect(mocks.remaining).toHaveBeenCalledOnce();
    expect(mocks.request).toHaveBeenCalledTimes(2);
    expect(mocks.releaseLease).toHaveBeenCalledTimes(2);
    expect(mocks.generate).not.toHaveBeenCalled();
    expect(mocks.discover).not.toHaveBeenCalled();
    expect(mocks.insert).not.toHaveBeenCalled();
    expect(JSON.stringify(mocks.heartbeat.mock.calls)).not.toContain("private provider details");
  });
});
