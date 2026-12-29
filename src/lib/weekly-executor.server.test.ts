import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { weeklyReadiness } from "./weekly-readiness";
import { localWeekStart } from "./weekly-preparation";
import { normalizeAutoSchedulerConfig } from "./auto-scheduler";
import type { ContentAsset, Opportunity, Project } from "./types";
import type { GenerationResult } from "./generation-result";
const h = vi.hoisted(() => ({
  read: vi.fn(),
  update: vi.fn(),
  stages: vi.fn(),
  runStage: vi.fn(),
  readiness: vi.fn(),
  control: vi.fn(),
  rpc: vi.fn(),
  generate: vi.fn(),
  image: vi.fn(),
  imageAllowed: vi.fn(),
  discover: vi.fn(),
  archive: vi.fn(),
  active: vi.fn(),
  acquire: vi.fn(),
  release: vi.fn(),
  refresh: vi.fn(),
  knowledge: vi.fn(),
  arm: vi.fn(),
  mirror: vi.fn(),
  approved: vi.fn(),
  testWindow: vi.fn(),
  from: vi.fn(),
}));
// The bounded-observation policy is OPTIONAL. Every existing case below keeps
// `null` (project not registered) so ordinary behaviour is unchanged; the
// dedicated cases at the end supply a window and use the REAL guard.
vi.mock("./weekly-test-window.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./weekly-test-window.server")>()),
  readWeeklyTestWindow: h.testWindow,
}));
vi.mock("./ai-usage.server", () => ({ assertImageGenerationAllowed: h.imageAllowed }));
vi.mock("./publish.server", () => ({ writeScheduleMirror: h.mirror }));
vi.mock("./workspace.server", () => ({ readWorkspaceRow: h.read, updateWorkspaceRow: h.update }));
vi.mock("./weekly-preparation.server", () => ({
  readWeeklyPreparation: h.readiness,
  readSchedulerControl: h.control,
}));
vi.mock("./weekly-stage.server", () => ({
  readWeeklyStages: h.stages,
  runWeeklyStage: h.runStage,
}));
vi.mock("./weekly-sources.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./weekly-sources.server")>()),
  refreshWeeklySources: h.refresh,
}));
vi.mock("./project-knowledge.server", () => ({ loadProjectKnowledgeContext: h.knowledge }));
vi.mock("./ai.functions", () => ({
  generateContentCore: h.generate,
  generateOpportunitiesCore: h.discover,
  projectBrief: (p: Project) => p.description || "business",
}));
vi.mock("./image-gen.functions", () => ({ generateArticleImageCore: h.image }));
vi.mock("./generation-result.server", () => ({ readGenerationResult: h.archive }));
vi.mock("./auto-scheduler.server", () => ({ attachBestHook: (a: ContentAsset) => a }));
vi.mock("./auto-scheduler-lease.server", () => ({
  acquireSchedulerLease: h.acquire,
  assertSchedulerLease: h.active,
  releaseSchedulerLease: h.release,
}));
vi.mock("./image-preview.server", () => ({
  readArticleImagePreview: async () => "private-preview",
}));
vi.mock("./scheduler-approval.server", () => ({ armSchedulerPublication: h.arm }));
vi.mock("./publication-approval.server", () => ({ assertPublicationApproved: h.approved }));
vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: { rpc: h.rpc, from: h.from },
}));
import { runWeeklyProject } from "./weekly-executor.server";
const scope = { ownerId: "00000000-0000-4000-8000-000000000001", projectId: "p" };
const now = new Date("2026-09-11T16:00:00Z");
const prep = { preparationWeekday: 5, preparationTime: "16:00", reviewLeadHours: 48 };
const control = { revision: 1, engine: "weekly", preparation: prep };
let workspace: {
  projects: Project[];
  content: ContentAsset[];
  opportunities: Opportunity[];
  services: [];
};
type Stage = {
  publishAt: string;
  stage: string;
  state: string;
  requestId: string;
  outputId: string;
  result: Record<string, unknown> | null;
  inputHash: string;
  deliveredAt: string | null;
  outputChanged: boolean;
  period: string;
};
let stages: Stage[];
let archives: Map<string, GenerationResult>;
let rev: number;
let queue: Parameters<typeof weeklyReadiness>[0]["queue"];
afterEach(() => vi.useRealTimers());
beforeEach(() => {
  vi.resetAllMocks();
  stages = [];
  queue = [];
  archives = new Map();
  rev = 0;
  workspace = {
    projects: [
      {
        id: "p",
        name: "Shop",
        businessName: "Shop",
        primaryLanguage: "English",
        autoScheduler: {
          enabled: true,
          weekdays: [2, 4],
          publishTime: "09:00",
          timeZone: "Europe/Stockholm",
          mode: "approve_first",
        },
      } as Project,
    ],
    content: [],
    services: [],
    opportunities: [1, 2].map(
      (i) =>
        ({
          id: `o${i}`,
          projectId: "p",
          title: `Practical guide ${i}`,
          language: "English",
          contentType: "Blog Article",
          searchIntent: "Informational",
          targetAudience: "Customers",
          businessValue: "Education",
          recommendedCta: "Learn more",
          priority: "High",
          status: "captured",
        }) as Opportunity,
    ),
  };
  h.read.mockImplementation(async () => ({ data: structuredClone(workspace), rev }));
  h.update.mockImplementation(async (_user, next, expected) => {
    if (expected !== rev) return null;
    workspace = structuredClone(next);
    rev++;
    for (const stage of stages) {
      if (stage.stage === "content" && workspace.content.some((a) => a.id === stage.outputId))
        stage.deliveredAt ??= now.toISOString();
      if (
        stage.stage === "image" &&
        workspace.content.some((a) => a.images?.some((i) => i.id === stage.outputId))
      )
        stage.deliveredAt ??= now.toISOString();
      if (
        stage.stage === "research" &&
        workspace.opportunities.some((o) => o.id === (stage.result?.opportunity as Opportunity)?.id)
      )
        stage.deliveredAt ??= now.toISOString();
    }
    return rev;
  });
  h.stages.mockImplementation(async (_scope, period) =>
    structuredClone(stages.filter((s) => s.period === period)),
  );
  h.control.mockResolvedValue(control);
  h.knowledge.mockResolvedValue({
    context: "accepted context",
    references: [],
    sourceDependencies: [],
  });
  h.refresh.mockResolvedValue([]);
  h.active.mockResolvedValue(undefined);
  h.acquire.mockResolvedValue("00000000-0000-4000-8000-000000000010");
  h.release.mockResolvedValue(undefined);
  h.rpc.mockResolvedValue({ data: true, error: null });
  h.testWindow.mockResolvedValue(null);
  h.readiness.mockImplementation(async (_scope, weekStart, date) => ({
    ...weeklyReadiness({
      projectId: "p",
      weekStart,
      now: date,
      schedule: normalizeAutoSchedulerConfig(workspace.projects[0].autoScheduler),
      preparation: prep,
      assets: workspace.content,
      booked: [],
      queue,
    }),
    enabled: workspace.projects[0].autoScheduler?.enabled,
    control,
    timeZone: "Europe/Stockholm",
  }));
  h.runStage.mockImplementation(async (args) => {
    const stage: Stage = {
      publishAt: args.publishAt,
      stage: args.stage,
      state: "running",
      requestId: crypto.randomUUID(),
      outputId: crypto.randomUUID(),
      result: null,
      inputHash: args.inputHash,
      deliveredAt: null,
      outputChanged: false,
      period: "week:2026-09-14",
    };
    stages.push(stage);
    try {
      stage.result = await args.work(stage);
      stage.state = "retained";
      return stage.result;
    } catch (error) {
      stage.state = "unknown";
      throw error;
    }
  });
  h.generate.mockImplementation(async (_user, args, execution) => {
    const receipt = crypto.randomUUID();
    archives.set(receipt, {
      version: 1,
      kind: "content",
      projectId: "p",
      opportunityId: args.opportunity.id,
      assetId: execution.assetId,
      title: args.opportunity.title,
      language: "English",
      assetType: "article",
      output: {
        metaTitle: "Guide",
        metaDescription: "Description",
        h1: "Guide",
        markdown: "Useful article content.",
        outline: [],
        faq: [],
        cta: "Learn more",
        internalLinks: [],
        schemaSuggestions: [],
        editorNotes: "",
      },
    });
    return { generationReceiptId: receipt, resultId: execution.assetId };
  });
  h.image.mockImplementation(async (_user, args, execution) => {
    const receipt = crypto.randomUUID();
    archives.set(receipt, {
      version: 1,
      kind: "image",
      projectId: "p",
      assetId: args.assetId,
      imageId: execution.imageId,
      title: args.articleTitle,
      concept: args.concept,
      output: {
        path: `${scope.ownerId}/p/${args.assetId}/image.png`,
        alt: "An illustrative image",
      },
    });
    return { generationReceiptId: receipt, resultId: execution.imageId };
  });
  h.archive.mockImplementation(async (_user, receipt) =>
    archives.has(receipt)
      ? { id: receipt, createdAt: now.toISOString(), result: archives.get(receipt) }
      : null,
  );
});
describe("weekly executor integrated orchestration without live providers", () => {
  it("prepares two distinct slots once across bounded visits and retains required proposed visuals", async () => {
    for (let i = 0; i < 6; i++) await runWeeklyProject(scope, now);
    expect(h.generate).toHaveBeenCalledTimes(2);
    expect(h.image).toHaveBeenCalledTimes(2);
    for (const call of h.image.mock.calls) expect(call[2]?.enforceLimit).toBe(true);
    expect(h.discover).not.toHaveBeenCalled();
    expect(workspace.content).toHaveLength(2);
    expect(new Set(workspace.content.map((a) => a.autoSchedulerPlannedAt)).size).toBe(2);
    expect(
      workspace.content.every((a) => a.images?.[0].required && a.images[0].status === "proposed"),
    ).toBe(true);
    await runWeeklyProject(scope, now);
    expect(h.generate).toHaveBeenCalledTimes(2);
    expect(h.image).toHaveBeenCalledTimes(2);
    expect(h.arm).not.toHaveBeenCalled();
  });
  it.each([false, true])(
    "mirrors admitted weekly schedules and retains queue success if the mirror fails: %s",
    async (mirrorFails) => {
      for (let i = 0; i < 3; i++) await runWeeklyProject(scope, now);
      workspace.projects[0].autoScheduler!.mode = "auto_publish";
      const asset = workspace.content[0];
      asset.status = "Approved";
      h.arm.mockImplementation(async () => {
        queue.push({
          assetId: asset.id,
          publishAt: asset.autoSchedulerPlannedAt!,
          status: "pending",
        });
      });
      if (mirrorFails) h.mirror.mockRejectedValueOnce(new Error("workspace_unavailable"));
      expect(await runWeeklyProject(scope, now)).toMatchObject({ action: "queued" });
      expect(h.mirror).toHaveBeenCalledWith(scope.ownerId, asset.id, asset.autoSchedulerPlannedAt);
      expect(h.arm.mock.invocationCallOrder[0]).toBeLessThan(h.mirror.mock.invocationCallOrder[0]);
      expect(queue).toHaveLength(1);
      expect(h.generate).toHaveBeenCalledTimes(1);
    },
  );
  it.each(["approved", "arm"] as const)(
    "bounds a pending %s operation and stops the visit without further work",
    async (operation) => {
      for (let i = 0; i < 3; i++) await runWeeklyProject(scope, now);
      workspace.projects[0].autoScheduler!.mode = "auto_publish";
      workspace.content[0].status = "Approved";
      const stageCalls = h.runStage.mock.calls.length;
      let complete!: () => void;
      h[operation].mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            complete = resolve;
          }),
      );
      vi.useFakeTimers();
      let settled = false;
      const pending = runWeeklyProject(scope, now).then((result) => {
        settled = true;
        return result;
      });
      await vi.advanceTimersByTimeAsync(10001);
      expect(settled).toBe(true);
      expect(await pending).toMatchObject({ action: "recovery-required" });
      expect(h.runStage).toHaveBeenCalledTimes(stageCalls);
      expect(h.mirror).not.toHaveBeenCalled();
      expect(h.release).toHaveBeenCalled();
      expect(h.arm).toHaveBeenCalledTimes(operation === "arm" ? 1 : 0);
      if (operation === "arm") {
        const asset = workspace.content[0];
        queue.push({
          assetId: asset.id,
          publishAt: asset.autoSchedulerPlannedAt!,
          status: "pending",
        });
      }
      complete();
      await vi.advanceTimersByTimeAsync(0);
      expect(h.mirror).not.toHaveBeenCalled();
      expect(h.arm).toHaveBeenCalledTimes(operation === "arm" ? 1 : 0);
      if (operation === "arm") {
        vi.useRealTimers();
        await runWeeklyProject(scope, now);
        expect(h.arm).toHaveBeenCalledTimes(1);
        expect(queue).toHaveLength(1);
      }
    },
  );
  it("uses real queued current-week rows to move to next week even without display mirrors", async () => {
    for (let i = 0; i < 6; i++) await runWeeklyProject(scope, now);
    workspace.projects[0].autoScheduler!.mode = "auto_publish";
    for (const asset of workspace.content) {
      asset.status = "Approved";
      queue.push({
        assetId: asset.id,
        publishAt: asset.autoSchedulerPlannedAt!,
        status: "pending",
      });
    }
    expect(await runWeeklyProject(scope, new Date("2026-09-16T08:00:00Z"))).toMatchObject({
      period: "week:2026-09-21",
      action: "waiting",
    });
    expect(h.generate).toHaveBeenCalledTimes(2);
  });
  it.each(["pending", "review_required", "later-stage"] as const)(
    "never dispatches existing early work over a later %s reservation",
    async (reservation) => {
      Object.assign(workspace.projects[0].autoScheduler!, {
        weekdays: [7],
        publishTime: "02:30",
        mode: "auto_publish",
      });
      const publishAt = "2026-10-25T00:30:00.000Z";
      const later = "2026-10-25T01:30:31.000Z";
      workspace.content = [
        {
          id: "a",
          projectId: "p",
          title: "Approved",
          status: "Approved",
          autoSchedulerPlannedAt: publishAt,
        } as ContentAsset,
      ];
      const saved = {
        publishAt,
        stage: "content",
        state: "retained",
        requestId: crypto.randomUUID(),
        outputId: "a",
        result: null,
        inputHash: "a".repeat(64),
        outputChanged: false,
        deliveredAt: "2026-10-16T14:00:00Z",
        period: "week:2026-10-19",
      };
      stages.push(saved);
      if (reservation === "later-stage") {
        stages.push({
          ...saved,
          stage: "research",
          publishAt: later,
          state: "unknown",
          deliveredAt: null,
        });
      } else {
        queue.push({ assetId: "b", publishAt: later, status: reservation });
      }
      const result = await runWeeklyProject(scope, new Date("2026-10-16T16:00:00Z"));
      expect(result.period).toBe(saved.period);
      expect(result.action).toBe(reservation === "pending" ? "queued" : "review-required");
      expect(h.runStage).not.toHaveBeenCalled();
      expect(h.approved).not.toHaveBeenCalled();
      expect(h.arm).not.toHaveBeenCalled();
    },
  );
  it("treats cancelled history plus a current pending row as queued and never re-arms or regenerates", async () => {
    for (let i = 0; i < 6; i++) await runWeeklyProject(scope, now);
    workspace.projects[0].autoScheduler!.mode = "auto_publish";
    const [first, second] = workspace.content;
    for (const asset of workspace.content) asset.status = "Approved";
    // Slot 1: archived original cancelled, a different replacement pending.
    workspace.content.push({
      ...first,
      id: "replacement",
      title: "Replacement",
      scheduledPublishAt: first.autoSchedulerPlannedAt,
    });
    queue.push(
      { assetId: first.id, publishAt: first.autoSchedulerPlannedAt!, status: "cancelled" },
      { assetId: "replacement", publishAt: first.autoSchedulerPlannedAt!, status: "pending" },
      // Slot 2: native Cancel then Resume of the same article.
      { assetId: second.id, publishAt: second.autoSchedulerPlannedAt!, status: "cancelled" },
      { assetId: second.id, publishAt: second.autoSchedulerPlannedAt!, status: "pending" },
    );
    const stageCalls = h.runStage.mock.calls.length;
    expect(await runWeeklyProject(scope, now)).toMatchObject({
      period: "week:2026-09-14",
      queued: 2,
      uncovered: 0,
    });
    expect(h.arm).not.toHaveBeenCalled();
    expect(h.approved).not.toHaveBeenCalled();
    expect(h.runStage).toHaveBeenCalledTimes(stageCalls);
    expect(h.generate).toHaveBeenCalledTimes(2);
    expect(queue).toHaveLength(4);
  });
  describe("fully queued week", () => {
    // A manually queued week: no weekly stages exist, only upcoming Tuesday and
    // Thursday queue rows matching the fixture schedule.
    const queueManualWeek = () => {
      const slots = ["2026-09-15T07:00:00.000Z", "2026-09-17T07:00:00.000Z"];
      workspace.content = slots.map(
        (publishAt, i) =>
          ({
            id: `manual${i}`,
            projectId: "p",
            title: `Manual ${i}`,
            status: "Approved",
            autoSchedulerPlannedAt: publishAt,
            scheduledPublishAt: publishAt,
          }) as ContentAsset,
      );
      queue = slots.map((publishAt, i) => ({
        assetId: `manual${i}`,
        publishAt,
        status: "pending" as const,
      }));
    };
    const calls = (name: string) => h.rpc.mock.calls.filter(([n]) => n === name);
    const expectNoWork = () => {
      expect(h.acquire).not.toHaveBeenCalled();
      expect(h.release).not.toHaveBeenCalled();
      expect(h.runStage).not.toHaveBeenCalled();
      expect(h.arm).not.toHaveBeenCalled();
      expect(h.generate).not.toHaveBeenCalled();
    };
    it("reports queued without a lease, stage or arming on every consecutive tick", async () => {
      queueManualWeek();
      for (let i = 0; i < 3; i++)
        expect(await runWeeklyProject(scope, now)).toMatchObject({
          period: "week:2026-09-14",
          slots: 2,
          drafted: 2,
          queued: 2,
          uncovered: 0,
          action: "queued",
        });
      expect(calls("reconcile_weekly_preparation")).toHaveLength(3);
      expect(calls("save_weekly_preparation_summary")).toHaveLength(3);
      expect(calls("save_weekly_preparation_summary")[0][1]).toMatchObject({
        p_summary: { slots: 2, drafted: 2, queued: 2, uncovered: 0, action: "queued" },
      });
      expectNoWork();
    });
    it("does not claim success or a lease when reconciliation returns false", async () => {
      queueManualWeek();
      h.rpc.mockImplementation(async (name: string) => ({
        data: name !== "reconcile_weekly_preparation",
        error: null,
      }));
      expect(await runWeeklyProject(scope, now)).toMatchObject({
        period: "week:2026-09-14",
        queued: 2,
        uncovered: 0,
        action: "recovery-required",
      });
      expectNoWork();
    });
    it("propagates an unavailable reconciliation without a lease", async () => {
      queueManualWeek();
      h.rpc.mockImplementation(async (name: string) =>
        name === "reconcile_weekly_preparation"
          ? { data: null, error: new Error("unavailable") }
          : { data: true, error: null },
      );
      await expect(runWeeklyProject(scope, now)).rejects.toThrow("weekly_storage_unavailable");
      expectNoWork();
    });
  });
  it("never regenerates or arms cancelled-only slots that carry stale mirrors", async () => {
    workspace.projects[0].autoScheduler!.mode = "auto_publish";
    const slots = ["2026-09-15T07:00:00.000Z", "2026-09-17T07:00:00.000Z"];
    workspace.content = slots.flatMap((publishAt, i) =>
      ["old", "older"].map(
        (kind) =>
          ({
            id: `${kind}${i}`,
            projectId: "p",
            title: `${kind} ${i}`,
            status: "Approved",
            autoSchedulerPlannedAt: publishAt,
            scheduledPublishAt: publishAt,
          }) as ContentAsset,
      ),
    );
    queue = slots.flatMap((publishAt, i) => [
      { assetId: `old${i}`, publishAt, status: "cancelled" as const },
      { assetId: `older${i}`, publishAt, status: "cancelled" as const },
    ]);
    for (let i = 0; i < 3; i++)
      expect(await runWeeklyProject(scope, now)).toMatchObject({
        period: "week:2026-09-14",
        queued: 0,
        uncovered: 2,
      });
    expect(h.runStage).not.toHaveBeenCalled();
    expect(h.discover).not.toHaveBeenCalled();
    expect(h.generate).not.toHaveBeenCalled();
    expect(h.arm).not.toHaveBeenCalled();
  });
  it("leaves image work unclaimed on entitlement refusal and resumes after eligibility changes", async () => {
    await runWeeklyProject(scope, now);
    await runWeeklyProject(scope, now);
    h.imageAllowed.mockRejectedValueOnce(new Error("Pro or Agency required"));
    expect(await runWeeklyProject(scope, now)).toMatchObject({
      action: "capacity-required",
      drafted: 1,
    });
    expect(stages.some((s) => s.stage === "image")).toBe(false);
    expect(h.image).not.toHaveBeenCalled();
    expect(await runWeeklyProject(scope, now)).toMatchObject({ action: "review-required" });
    expect(h.image).toHaveBeenCalledTimes(1);
    expect(h.generate).toHaveBeenCalledTimes(1);
  });
  it.each([
    ["exhausted plan", "capacity-required"],
    ["alternate wording", "capacity-required"],
    ["unverified usage", "recovery-required"],
    ["provider timeout", "recovery-required"],
  ] as const)("reports a weekly content stop for %s without replay", async (reason, action) => {
    const { UsageLimitError, UsageUnavailableError } =
      await vi.importActual<typeof import("./ai-usage.server")>("./ai-usage.server");
    const { AiExpenseUnavailableError } = await import("./ai-expense.server");
    const failure = {
      "exhausted plan": new UsageLimitError(
        "contentGeneration",
        3,
        3,
        "You have used all 3 content generations on your plan this month. They reset on the 1st — or upgrade for more.",
      ),
      "alternate wording": Object.assign(new Error("No drafts left."), { code: "usage_limit" }),
      "unverified usage": new UsageUnavailableError("contentGeneration"),
      "provider timeout": new AiExpenseUnavailableError("provider_timeout"),
    }[reason];
    await runWeeklyProject(scope, now);
    h.generate.mockRejectedValueOnce(failure);
    expect(await runWeeklyProject(scope, now)).toMatchObject({ action, drafted: 0, queued: 0 });
    expect(h.rpc).toHaveBeenCalledWith(
      "save_weekly_preparation_summary",
      expect.objectContaining({ p_summary: expect.objectContaining({ action }) }),
    );
    expect(stages.find((stage) => stage.stage === "content")).toMatchObject({
      state: "unknown",
      result: null,
    });
    await runWeeklyProject(scope, now);
    expect(h.generate).toHaveBeenCalledTimes(1);
    expect(h.image).not.toHaveBeenCalled();
    expect(h.arm).not.toHaveBeenCalled();
    expect(workspace.content).toHaveLength(0);
  });
  it.each([
    ["feature_gate", "capacity-required"],
    ["usage_limit", "capacity-required"],
    ["usage_unavailable", "recovery-required"],
  ] as const)("retains article and holds the attempted image after %s", async (code, action) => {
    await runWeeklyProject(scope, now);
    await runWeeklyProject(scope, now);
    h.image.mockRejectedValueOnce(Object.assign(new Error("Image paused."), { code }));
    expect(await runWeeklyProject(scope, now)).toMatchObject({ action, drafted: 1, queued: 0 });
    expect(h.rpc).toHaveBeenCalledWith(
      "save_weekly_preparation_summary",
      expect.objectContaining({ p_summary: expect.objectContaining({ action }) }),
    );
    expect(stages.find((s) => s.stage === "image")).toMatchObject({
      state: "unknown",
      result: null,
    });
    await runWeeklyProject(scope, now);
    expect(h.generate).toHaveBeenCalledTimes(1);
    expect(h.image).toHaveBeenCalledTimes(1);
    expect(h.arm).not.toHaveBeenCalled();
    expect(workspace.content).toHaveLength(1);
  });
  it("retains article when visual budget fails and never replays the uncertain visual", async () => {
    await runWeeklyProject(scope, now);
    await runWeeklyProject(scope, now);
    h.image.mockRejectedValueOnce(new Error("expense_budget_unavailable"));
    expect(await runWeeklyProject(scope, now)).toMatchObject({
      action: "capacity-required",
      drafted: 1,
    });
    await runWeeklyProject(scope, now);
    expect(h.generate).toHaveBeenCalledTimes(1);
    expect(h.image).toHaveBeenCalledTimes(1);
    expect(workspace.content).toHaveLength(1);
  });
  it("yields after a slow recovered source and resumes on the next visit without paid replay", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const actual =
      await vi.importActual<typeof import("./weekly-sources.server")>("./weekly-sources.server");
    let saved = false;
    h.refresh.mockImplementationOnce((target, assertActive) =>
      actual.refreshWeeklySources(target, assertActive, {
        sources: async () => [{ id: "source", revision: 1, kind: "website", status: "active" }],
        refresh: async () => {
          vi.setSystemTime(Date.now() + 70_000);
          saved = true;
          return { status: "ok" };
        },
        observations: async () => [
          { sourceId: "source", sourceRevision: 1, status: "ok", lastAttempt: now.toISOString() },
        ],
      }),
    );
    expect(await runWeeklyProject(scope, now)).toMatchObject({ action: "recovery-required" });
    expect(saved).toBe(true);
    expect(h.runStage).not.toHaveBeenCalled();
    expect(h.generate).not.toHaveBeenCalled();
    expect(h.discover).not.toHaveBeenCalled();
    expect(h.release).toHaveBeenCalledTimes(1);
    // Normal following visit sees the persisted successful source during cooldown.
    h.refresh.mockImplementationOnce((target, assertActive) =>
      actual.refreshWeeklySources(target, assertActive, {
        sources: async () => [{ id: "source", revision: 1, kind: "website", status: "active" }],
        refresh: async () => ({ status: "cooldown" }),
        observations: async () => [
          { sourceId: "source", sourceRevision: 1, status: "ok", lastAttempt: now.toISOString() },
        ],
      }),
    );
    await runWeeklyProject(scope, now);
    expect(stages.filter((s) => s.stage === "research")).toHaveLength(1);
    expect(h.generate).not.toHaveBeenCalled();
    expect(h.image).not.toHaveBeenCalled();
  });
  it.each(["unavailable", "replaced", "uncertain"])(
    "reports source review before generation when refresh evidence is %s",
    async (condition) => {
      const actual =
        await vi.importActual<typeof import("./weekly-sources.server")>("./weekly-sources.server");
      const sourceId = "00000000-0000-4000-8000-000000000099";
      const refresh = vi.fn(async () => {
        if (condition === "uncertain") throw new Error("refresh_unconfirmed");
        return { status: "ok" };
      });
      h.refresh.mockImplementationOnce((target, assertActive) =>
        actual.refreshWeeklySources(target, assertActive, {
          sources: async () => [{ id: sourceId, revision: 1, kind: "website", status: "active" }],
          refresh,
          observations: async () => [
            {
              sourceId,
              sourceRevision: condition === "replaced" ? 2 : 1,
              status: condition === "unavailable" ? "unknown" : "ok",
              lastAttempt: now.toISOString(),
            },
          ],
        }),
      );
      expect(await runWeeklyProject(scope, now)).toMatchObject({ action: "review-required" });
      expect(refresh).toHaveBeenCalledTimes(1);
      expect(h.runStage).not.toHaveBeenCalled();
      expect(h.generate).not.toHaveBeenCalled();
      expect(h.discover).not.toHaveBeenCalled();
      expect(h.image).not.toHaveBeenCalled();
      expect(h.arm).not.toHaveBeenCalled();
    },
  );
  it("holds changed owner brief before any content call", async () => {
    await runWeeklyProject(scope, now);
    workspace.opportunities[0].title = "Owner changed topic";
    expect(await runWeeklyProject(scope, now)).toMatchObject({ action: "context-changed" });
    expect(h.generate).not.toHaveBeenCalled();
  });
  it.each([
    { status: "Discarded" },
    { dueAt: "2026-09-18T09:00:00Z" },
    { currentContentAssetId: "owner-draft" },
  ])("holds an owner lifecycle change before generation: %s", async (change) => {
    await runWeeklyProject(scope, now);
    Object.assign(workspace.opportunities[0], change);
    expect(await runWeeklyProject(scope, now)).toMatchObject({ action: "context-changed" });
    expect(h.generate).not.toHaveBeenCalled();
  });
  it("holds changed context and does not silently redo research", async () => {
    await runWeeklyProject(scope, now);
    workspace.projects[0].description = "New business context";
    expect(await runWeeklyProject(scope, now)).toMatchObject({ action: "context-changed" });
    expect(h.runStage).toHaveBeenCalledTimes(1);
    expect(h.generate).not.toHaveBeenCalled();
  });
  it("does not restore an owner-deleted delivered article", async () => {
    await runWeeklyProject(scope, now);
    await runWeeklyProject(scope, now);
    workspace.content = [];
    expect(await runWeeklyProject(scope, now)).toMatchObject({ action: "context-changed" });
    expect(workspace.content).toEqual([]);
    expect(h.generate).toHaveBeenCalledTimes(1);
    expect(h.image).not.toHaveBeenCalled();
  });
  it("does not generate a visual after an owner edits delivered content", async () => {
    await runWeeklyProject(scope, now);
    await runWeeklyProject(scope, now);
    stages.find((s) => s.stage === "content")!.outputChanged = true;
    expect(await runWeeklyProject(scope, now)).toMatchObject({ action: "context-changed" });
    expect(h.image).not.toHaveBeenCalled();
  });
  it("recovers after an archive read timeout without late delivery or paid replay", async () => {
    await runWeeklyProject(scope, now);
    const actual = await vi.importActual<typeof import("./generation-result.server")>(
      "./generation-result.server",
    );
    let complete!: (value: { data: unknown; error: null }) => void;
    let receiptId = "";
    const archiveRpc = vi.fn(
      () =>
        new Promise<{ data: unknown; error: null }>((resolve) => {
          complete = resolve;
        }),
    );
    h.archive.mockImplementationOnce((userId, receipt) => {
      receiptId = receipt;
      return actual.readGenerationResult(userId, receipt, archiveRpc);
    });
    vi.useFakeTimers();
    const visit = runWeeklyProject(scope, now);
    await vi.waitFor(() => expect(archiveRpc).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(actual.GENERATION_RESULT_TIMEOUT_MS + 1);
    expect(await visit).toMatchObject({ action: "recovery-required" });
    expect(h.generate).toHaveBeenCalledTimes(1);
    expect(workspace.content).toHaveLength(0);
    expect(h.image).not.toHaveBeenCalled();
    expect(archiveRpc).toHaveBeenCalledTimes(1);
    complete({
      data: [
        { receipt_id: receiptId, created_at: now.toISOString(), payload: archives.get(receiptId) },
      ],
      error: null,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(workspace.content).toHaveLength(0);
    expect(h.image).not.toHaveBeenCalled();
    vi.useRealTimers();
    await runWeeklyProject(scope, now);
    expect(workspace.content).toHaveLength(1);
    expect(h.generate).toHaveBeenCalledTimes(1);
    expect(stages.filter((stage) => stage.stage === "content")).toHaveLength(1);
  });
  it("retains archived output on a workspace race and resumes without paid replay", async () => {
    await runWeeklyProject(scope, now);
    h.update.mockResolvedValueOnce(null);
    expect(await runWeeklyProject(scope, now)).toMatchObject({ action: "recovery-required" });
    expect(workspace.content).toHaveLength(0);
    await runWeeklyProject(scope, now);
    expect(h.generate).toHaveBeenCalledTimes(1);
    expect(workspace.content).toHaveLength(1);
  });
  it("does not claim or spend before configured preparation time or while disabled", async () => {
    await runWeeklyProject(scope, new Date("2026-09-10T08:00:00Z"));
    workspace.projects[0].autoScheduler!.enabled = false;
    await runWeeklyProject(scope, now);
    expect(h.acquire).not.toHaveBeenCalled();
    expect(h.runStage).not.toHaveBeenCalled();
  });
  it("never replays research after uncertain acknowledgement", async () => {
    await runWeeklyProject(scope, now);
    stages[0].state = "unknown";
    stages[0].result = null;
    expect(await runWeeklyProject(scope, now)).toMatchObject({ action: "recovery-required" });
    expect(h.runStage).toHaveBeenCalledTimes(1);
    expect(h.generate).not.toHaveBeenCalled();
  });
});

describe("optional bounded observation policy", () => {
  // The REAL guard runs here (only the policy READ is a seam), so the guard's
  // fresh database check and its forwarding into the three cores are exercised.
  const windowId = "00000000-0000-4000-8000-0000000000aa";
  const currentWeek = localWeekStart(now, "Europe/Stockholm");
  const nextWeek = new Date(Date.parse(currentWeek + "T00:00:00Z") + 7 * 86400000)
    .toISOString()
    .slice(0, 10);
  let plannedSlots: string[];
  const makeWindow = (slots: string[], overrides: Record<string, unknown> = {}) => ({
    windowId,
    ownerId: scope.ownerId,
    projectId: "p",
    startsAt: new Date(now.getTime() - 3600_000).toISOString(),
    endsAt: new Date(now.getTime() + 160 * 3600_000).toISOString(),
    expectedRevision: control.revision,
    expectedConfiguration: { ...workspace.projects[0].autoScheduler },
    lifetimeCeilingMicrousd: 2_200_000,
    revoked: false,
    revokedAt: null,
    state: "active",
    fresh: true,
    serverNow: now.toISOString(),
    remainingMs: 160 * 3600_000,
    slots,
    contracts: {
      research: {
        provider: "openai",
        model: "gpt-5.6-terra",
        operation: "generateOpportunitiesCore",
        ceilingMicrousd: 500_000,
      },
      content: {
        provider: "openai",
        model: "gpt-5.6-terra",
        operation: "generateContentCore",
        ceilingMicrousd: 500_000,
      },
      image: {
        provider: "openai",
        model: "gpt-image-2-2026-04-21",
        operation: "generateArticleImageCore",
        ceilingMicrousd: 100_000,
      },
    },
    authorizedMicrousd: 0,
    allowances: [],
  });
  const guardReply = (window: ReturnType<typeof makeWindow>) => ({
    data: {
      ok: true,
      windowId,
      serverNow: now.toISOString(),
      endsAt: window.endsAt,
      remainingMs: 160 * 3600_000,
    },
    error: null,
  });
  beforeEach(() => {
    vi.setSystemTime(now);
    plannedSlots = weeklyReadiness({
      projectId: "p",
      weekStart: nextWeek,
      now,
      schedule: normalizeAutoSchedulerConfig(workspace.projects[0].autoScheduler),
      preparation: prep,
      assets: [],
      booked: [],
      queue: [],
    }).slots.map((s) => s.publishAt);
    expect(plannedSlots.length).toBeGreaterThan(0);
    // No owner-planned opportunity, so research must reach the provider core.
    workspace.opportunities = [];
    h.discover.mockImplementation(async (_user, _args, execution) => {
      await execution.beforeDispatch?.();
      return {
        opportunities: [
          {
            id: "generated",
            projectId: "p",
            title: "Generated hypothesis",
            language: "English",
            contentType: "Blog Article",
            searchIntent: "Informational",
            targetAudience: "Customers",
            businessValue: "Education",
            recommendedCta: "Learn more",
            priority: "High",
          },
        ],
      };
    });
    const generate = h.generate.getMockImplementation()!;
    h.generate.mockImplementation(async (user, args, execution) => {
      await execution.beforeDispatch?.();
      return generate(user, args, execution);
    });
    const image = h.image.getMockImplementation()!;
    h.image.mockImplementation(async (user, args, execution) => {
      await execution.beforeDispatch?.();
      return image(user, args, execution);
    });
  });

  it("forwards the guard and its cancellation signal into all three provider cores", async () => {
    const window = makeWindow(plannedSlots.slice(0, 2));
    h.testWindow.mockResolvedValue(window);
    h.rpc.mockImplementation(async (name: string) =>
      name === "assert_weekly_test_window_dispatch"
        ? guardReply(window)
        : { data: true, error: null },
    );
    for (let i = 0; i < 3; i++) await runWeeklyProject(scope, now);
    for (const core of [h.discover, h.generate, h.image]) {
      expect(core).toHaveBeenCalledOnce();
      const execution = core.mock.calls[0][2];
      expect(typeof execution.beforeDispatch).toBe("function");
      expect(execution.signal).toBeInstanceOf(AbortSignal);
      expect(execution.signal.aborted).toBe(false);
    }
    // Each stage revalidated the bound window against a fresh server clock.
    expect(
      h.rpc.mock.calls.filter(([name]) => name === "assert_weekly_test_window_dispatch"),
    ).toHaveLength(3);
    expect(
      h.rpc.mock.calls.find(([name]) => name === "assert_weekly_test_window_dispatch")![1],
    ).toMatchObject({ p_user: scope.ownerId, p_project: "p", p_stage: "research" });
  });

  it("keeps the two authorized instants authoritative and prepares nothing else", async () => {
    // Ordinary planning offers this week's slots; the policy allows neither.
    h.testWindow.mockResolvedValue(
      makeWindow([
        new Date(now.getTime() + 120 * 3600_000).toISOString(),
        new Date(now.getTime() + 140 * 3600_000).toISOString(),
      ]),
    );
    expect(await runWeeklyProject(scope, now)).toMatchObject({ action: "review-required" });
    expect(h.runStage).not.toHaveBeenCalled();
    expect(h.discover).not.toHaveBeenCalled();
    expect(h.generate).not.toHaveBeenCalled();
    expect(h.image).not.toHaveBeenCalled();
  });

  it.each(["pending", "expired", "revoked"] as const)(
    "starts no work and claims no lease while the policy is %s",
    async (state) => {
      h.testWindow.mockResolvedValue({
        ...makeWindow(plannedSlots.slice(0, 2)),
        state,
        revoked: state === "revoked",
      });
      expect(await runWeeklyProject(scope, now)).toMatchObject({ action: "recovery-required" });
      expect(h.acquire).not.toHaveBeenCalled();
      expect(h.runStage).not.toHaveBeenCalled();
      // Assertions outside the runner's own catch: no core was ever invoked.
      expect(h.discover).not.toHaveBeenCalled();
      expect(h.generate).not.toHaveBeenCalled();
      expect(h.image).not.toHaveBeenCalled();
    },
  );

  it("stops mid-visit when the policy is revoked between the repeated checks", async () => {
    const window = makeWindow(plannedSlots.slice(0, 2));
    h.testWindow
      .mockResolvedValueOnce(window)
      .mockResolvedValue({ ...window, state: "revoked", revoked: true });
    expect(await runWeeklyProject(scope, now)).toMatchObject({ action: "recovery-required" });
    expect(h.discover).not.toHaveBeenCalled();
    expect(h.generate).not.toHaveBeenCalled();
    expect(h.image).not.toHaveBeenCalled();
  });

  it("stops when the registered scheduler revision no longer matches", async () => {
    h.testWindow.mockResolvedValue({
      ...makeWindow(plannedSlots.slice(0, 2)),
      expectedRevision: control.revision + 1,
    });
    expect(await runWeeklyProject(scope, now)).toMatchObject({ action: "context-changed" });
    expect(h.acquire).not.toHaveBeenCalled();
    expect(h.runStage).not.toHaveBeenCalled();
  });

  it("leaves no publication queue entry, approval or mail for the controlled fixture", async () => {
    const window = makeWindow(plannedSlots.slice(0, 2));
    h.testWindow.mockResolvedValue(window);
    h.rpc.mockImplementation(async (name: string) =>
      name === "assert_weekly_test_window_dispatch"
        ? guardReply(window)
        : { data: true, error: null },
    );
    for (let i = 0; i < 6; i++) await runWeeklyProject(scope, now);
    expect(workspace.content.every((a) => a.status === "Draft")).toBe(true);
    expect(queue).toHaveLength(0);
    expect(h.arm).not.toHaveBeenCalled();
    expect(h.approved).not.toHaveBeenCalled();
    expect(h.mirror).not.toHaveBeenCalled();
    // Exactly the two authorized instants, three stages each, and no more.
    const identities = stages.map((s) => `${s.publishAt}|${s.stage}|${s.requestId}|${s.outputId}`);
    expect(stages).toHaveLength(6);
    expect(new Set(stages.map((s) => s.publishAt))).toEqual(new Set(plannedSlots.slice(0, 2)));
    // Repeated natural visits retain the same stage/output identities and never
    // advance to a third date.
    for (let i = 0; i < 3; i++) await runWeeklyProject(scope, now);
    expect(stages.map((s) => `${s.publishAt}|${s.stage}|${s.requestId}|${s.outputId}`)).toEqual(
      identities,
    );
    expect(h.discover).toHaveBeenCalledTimes(2);
    expect(h.generate).toHaveBeenCalledTimes(2);
    expect(h.image).toHaveBeenCalledTimes(2);
  });
});

describe("compact idle/queued planning read", () => {
  // Existing cases exercise the full fallback. Check the optimized query here.
  const compactBuilder = (
    rows: Record<string, unknown>[] | null,
    count: number | null = rows?.length ?? null,
    error: unknown = null,
  ) => ({
    select: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    or: vi.fn().mockReturnThis(),
    order: vi.fn().mockReturnThis(),
    limit: vi.fn().mockReturnThis(),
    abortSignal: vi.fn().mockResolvedValue({ data: rows, count, error }),
  });
  const projectRow = () => ({
    collection: "projects",
    entity_id: "p",
    autoScheduler: workspace.projects[0].autoScheduler,
    projectId: null,
    title: null,
    status: null,
    autoScheduledFor: null,
    autoSchedulerPlannedAt: null,
    scheduledPublishAt: null,
  });
  const contentRow = (a: ContentAsset, projectId: string = a.projectId) => ({
    collection: "content",
    entity_id: a.id,
    autoScheduler: null,
    projectId,
    title: a.title,
    status: a.status ?? null,
    autoScheduledFor: a.autoScheduledFor ?? null,
    autoSchedulerPlannedAt: a.autoSchedulerPlannedAt ?? null,
    scheduledPublishAt: a.scheduledPublishAt ?? null,
  });
  const compactRows = (projectId?: string) => [
    projectRow(),
    ...workspace.content.map((a) => contentRow(a, projectId)),
  ];

  it("plans an idle tick without fetching the full workspace bundle", async () => {
    const query = compactBuilder([projectRow()]);
    h.from.mockReturnValue(query);
    expect(await runWeeklyProject(scope, new Date("2026-09-10T08:00:00Z"))).toMatchObject({
      action: "waiting",
    });
    expect(h.from).toHaveBeenCalledWith("workspace_entities");
    expect(query.eq).toHaveBeenCalledWith("user_id", scope.ownerId);
    expect(query.or).toHaveBeenCalledWith(
      "and(collection.eq.projects,entity_id.eq.p),and(collection.eq.content,data->>projectId.eq.p)",
    );
    expect(query.select.mock.calls[0][0]).not.toMatch(/body|markdown|(^|,)data(,|$)/);
    expect(h.read).not.toHaveBeenCalled();
    expect(h.acquire).not.toHaveBeenCalled();
  });

  it("reports a fully queued week off the compact read with no bundle, lease or stage", async () => {
    const slots = ["2026-09-15T07:00:00.000Z", "2026-09-17T07:00:00.000Z"];
    workspace.content = slots.map(
      (publishAt, i) =>
        ({
          id: `manual${i}`,
          projectId: "p",
          title: `Manual ${i}`,
          status: "Approved",
          autoSchedulerPlannedAt: publishAt,
          scheduledPublishAt: publishAt,
        }) as ContentAsset,
    );
    queue = slots.map((publishAt, i) => ({
      assetId: `manual${i}`,
      publishAt,
      status: "pending" as const,
    }));
    h.from.mockImplementation(() => compactBuilder(compactRows()));
    expect(await runWeeklyProject(scope, now)).toMatchObject({
      period: "week:2026-09-14",
      action: "queued",
      queued: 2,
      uncovered: 0,
    });
    expect(h.read).not.toHaveBeenCalled();
    expect(h.acquire).not.toHaveBeenCalled();
    expect(h.runStage).not.toHaveBeenCalled();
  });

  it.each(["compact", "fallback"])(
    "skips provider work when the owner books the last open slot during lease acquisition (%s)",
    async (path) => {
      h.from.mockReturnValue(compactBuilder([projectRow()], path === "compact" ? 1 : 2));
      // Leave Tuesday as the only possible research request. No display mirror
      // or changed workspace revision can reveal the new booking to the runner.
      workspace.opportunities = [];
      queue.push({ assetId: "thursday", publishAt: "2026-09-17T07:00:00Z", status: "pending" });
      h.acquire.mockImplementationOnce(async () => {
        queue.push({ assetId: "tuesday", publishAt: "2026-09-15T07:00:00Z", status: "pending" });
        return "00000000-0000-4000-8000-000000000010";
      });

      const result = await runWeeklyProject(scope, now);
      expect(h.acquire).toHaveBeenCalledOnce();
      expect(h.release).toHaveBeenCalledOnce();
      expect(h.discover).not.toHaveBeenCalled();
      expect(h.generate).not.toHaveBeenCalled();
      expect(h.image).not.toHaveBeenCalled();
      expect(h.refresh).not.toHaveBeenCalled();
      expect(h.runStage).not.toHaveBeenCalled();
      expect(h.arm).not.toHaveBeenCalled();
      expect(result).toMatchObject({ queued: 2, uncovered: 0 });
    },
  );

  it("pauses fallback work when the queue cannot be verified under lease", async () => {
    h.from.mockReturnValue(compactBuilder([projectRow()], null));
    h.acquire.mockImplementationOnce(async () => {
      h.readiness.mockRejectedValueOnce(new Error("scheduler_control_unavailable"));
      return "00000000-0000-4000-8000-000000000010";
    });
    expect(await runWeeklyProject(scope, now)).toMatchObject({ action: "recovery-required" });
    expect(h.release).toHaveBeenCalledOnce();
    expect(h.refresh).not.toHaveBeenCalled();
    expect(h.runStage).not.toHaveBeenCalled();
  });

  it("stops if scheduling control changes between planning and final readiness", async () => {
    h.from.mockReturnValue(compactBuilder([projectRow()]));
    const original = h.readiness.getMockImplementation()!;
    h.readiness.mockImplementation(async (...args) => {
      const current = await original(...args);
      return args[3]
        ? current
        : { ...current, control: { ...control, revision: control.revision + 1 } };
    });
    expect(await runWeeklyProject(scope, now)).toMatchObject({ action: "context-changed" });
    expect(h.release).toHaveBeenCalledOnce();
    expect(h.approved).not.toHaveBeenCalled();
    expect(h.arm).not.toHaveBeenCalled();
    expect(h.runStage).not.toHaveBeenCalled();
    expect(h.refresh).not.toHaveBeenCalled();
  });

  it("refreshes the full bundle and runs the protected approval when a due slot does work", async () => {
    for (let i = 0; i < 3; i++) await runWeeklyProject(scope, now);
    workspace.projects[0].autoScheduler!.mode = "auto_publish";
    const asset = workspace.content[0];
    asset.status = "Approved";
    h.arm.mockImplementation(async () => {
      queue.push({
        assetId: asset.id,
        publishAt: asset.autoSchedulerPlannedAt!,
        status: "pending",
      });
    });
    h.read.mockClear();
    h.from.mockImplementation(() => compactBuilder(compactRows()));
    expect(await runWeeklyProject(scope, now)).toMatchObject({ action: "queued" });
    expect(h.from).toHaveBeenCalled();
    expect(h.read).toHaveBeenCalled();
    expect(h.approved).toHaveBeenCalled();
    expect(h.arm).toHaveBeenCalled();
  });

  it.each([
    ["errors", () => compactBuilder(null, null, new Error("weekly_storage_unavailable"))],
    ["is truncated or count-inconsistent", () => compactBuilder([projectRow()], 7)],
  ])("falls back to the full snapshot path when the compact read %s", async (_label, build) => {
    h.from.mockImplementation(build);
    await runWeeklyProject(scope, now);
    expect(h.from).toHaveBeenCalled();
    expect(h.read).toHaveBeenCalled();
  });

  it.each([
    ["only its own approved asset keeps the current week", "p", "week:2026-09-14"],
    ["a foreign-project asset never advances the current week", "other", "week:2026-09-21"],
  ])("isolates planning so %s", async (_label, projectId, period) => {
    for (let i = 0; i < 6; i++) await runWeeklyProject(scope, now);
    workspace.projects[0].autoScheduler!.mode = "auto_publish";
    for (const a of workspace.content) a.status = "Approved";
    h.from.mockImplementation(() => compactBuilder(compactRows(projectId)));
    expect(await runWeeklyProject(scope, new Date("2026-09-16T08:00:00Z"))).toMatchObject({
      period,
    });
  });
});
