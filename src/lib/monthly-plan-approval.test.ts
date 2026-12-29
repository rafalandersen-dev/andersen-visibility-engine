import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runMonthlyAutoScheduler } from "./auto-scheduler.server";
import { newOpportunityRecord } from "./opportunities";
import { draftContentLanguage } from "./content-languages";
import type { ContentAsset, Opportunity } from "./types";

const h = vi.hoisted(() => ({
  read: vi.fn(),
  mutate: vi.fn(),
  generate: vi.fn(),
  discover: vi.fn(),
  dispatched: vi.fn(),
  remaining: vi.fn(),
  arm: vi.fn(),
}));

vi.mock("./weekly-preparation.server", () => ({
  readSchedulerControl: async () => ({ engine: "monthly", revision: 1 }),
}));
vi.mock("./auto-scheduler-lease.server", () => ({
  acquireSchedulerLease: async () => "00000000-0000-4000-8000-000000000010",
  assertSchedulerLease: async () => {},
  releaseSchedulerLease: async () => {},
}));
vi.mock("./checklist", () => ({ publishBlockers: () => [] }));
vi.mock("./ai-usage.server", async (original) => ({
  ...(await original<typeof import("./ai-usage.server")>()),
  remainingAiUsage: h.remaining,
}));
vi.mock("./sitemap.functions", () => ({ fetchSitemapInventoryCore: async () => null }));
vi.mock("./ai.functions", () => ({
  generateContentCore: h.generate,
  generateOpportunitiesCore: h.discover,
}));
vi.mock("./workspace.server", () => ({
  listWorkspaceUserIds: async () => ["owner"],
  readWorkspaceRow: h.read,
  mutateWorkspace: h.mutate,
}));
// Keep the real scheduler approval and publication version checks. Only the
// storage boundary for queue approval is simulated, including revision checks.
vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: {
    rpc: async (name: string, args: Record<string, unknown>) => {
      if (name === "arm_scheduler_publication") return h.arm(args);
      if (name === "record_cron_heartbeat") return { data: null, error: null };
      throw new Error("Unexpected RPC");
    },
    from(table: string) {
      if (table !== "scheduled_publishes") throw new Error("Unexpected table");
      return {
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        in: vi.fn().mockReturnThis(),
        limit: vi.fn().mockReturnThis(),
        abortSignal: vi.fn().mockReturnThis(),
        retry: vi.fn().mockReturnThis(),
        then(resolve: (value: unknown) => unknown) {
          return Promise.resolve({ data: [], error: null, count: 0 }).then(resolve);
        },
      };
    },
  },
}));

const now = new Date("2026-09-25T06:00:00Z");
const generatedAt = "2026-09-20T06:00:00Z";
const brief = {
  projectId: "p1",
  contentType: "Blog Article",
  searchIntent: "Informational",
  priority: "Medium",
  targetAudience: "First-time visitors",
  businessValue: "Explain the service",
  recommendedCta: "See available times",
} as const;
const topic = newOpportunityRecord(
  { ...brief, id: "plan", title: "Choosing a studio", source: "manual", language: "English" },
  generatedAt,
);

// Legacy Plan entries may omit the language and inherit the project default.
type PlanItem = Omit<Opportunity, "language"> & { language?: Opportunity["language"] };
function seed() {
  return {
    projects: [
      {
        id: "p1",
        name: "Studio",
        websiteUrl: "",
        primaryContentLanguage: "Swedish",
        publishMode: "manualLive",
        connectorType: "wordpress",
        autoScheduler: { enabled: true, mode: "auto_publish" },
      },
    ],
    opportunities: [{ ...topic }] as PlanItem[],
    discoverySuggestions: [],
    content: [] as ContentAsset[],
  };
}
type State = ReturnType<typeof seed>;
type Apply = (data: State) => { data: State; result: unknown };
let workspace: State;
let rev: number;
function commit(apply: Apply) {
  const next = apply(structuredClone(workspace));
  workspace = next.data;
  return { result: next.result, rev: ++rev };
}
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("RESEND_API_KEY", "");
  vi.stubGlobal(
    "fetch",
    vi.fn(() => {
      throw new Error("Unexpected network request");
    }),
  );
  workspace = seed();
  rev = 1;
  h.read.mockImplementation(async () => ({ data: structuredClone(workspace), rev }));
  h.mutate.mockImplementation(async (_owner, apply: Apply) => commit(apply));
  h.arm.mockImplementation(async (args) => ({ data: args.p_expected === rev, error: null }));
  h.remaining.mockResolvedValue(1);
  h.discover.mockResolvedValue({ opportunities: [] });
  h.generate.mockImplementation(async (_owner, { opportunity, project }, { beforeDispatch }) => {
    await beforeDispatch?.();
    h.dispatched(opportunity.id, draftContentLanguage(opportunity.language, project));
    return {
      resultId: "draft-" + opportunity.id,
      markdown: "A relaxing article body about sessions in our studio.",
      hookProposals: [{ text: "Need a calmer studio session?", type: "question" }],
    };
  });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function runOnce(language: string) {
  const { projects } = await runMonthlyAutoScheduler(now);
  expect(h.dispatched.mock.calls).toEqual([["plan", language]]);
  expect(h.discover).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
  return projects[0];
}

describe("monthly Plan approval follows the current topic", () => {
  for (const inherited of [false, true]) {
    const source = inherited ? "project default" : "Plan language";
    const original = inherited ? "Swedish" : "English";
    it("queues one draft when the " + source + " stays unchanged", async () => {
      if (inherited) delete workspace.opportunities[0].language;
      const report = await runOnce(original);
      expect(report).toMatchObject({ generated: 1, armed: 1 });
      expect(h.arm.mock.calls.map(([args]) => args.p_asset)).toEqual(["draft-plan"]);
      expect(workspace.content).toMatchObject([
        { id: "draft-plan", language: original, scheduledPublishStatus: "pending" },
      ]);
    });

    it(
      "leaves the Plan item untouched if the " + source + " changes during generation",
      async () => {
        if (inherited) delete workspace.opportunities[0].language;
        h.dispatched.mockImplementationOnce(() => {
          if (inherited) workspace.projects[0].primaryContentLanguage = "Polish";
          else workspace.opportunities[0].language = "Polish";
          rev++;
        });
        const report = await runOnce(original);
        expect(workspace.projects[0].primaryContentLanguage).toBe(inherited ? "Polish" : "Swedish");
        expect(workspace.opportunities[0].language).toBe(inherited ? undefined : "Polish");
        expect(report).toMatchObject({ generated: 0, armed: 0 });
        expect(workspace.content).toEqual([]);
        expect(workspace.opportunities[0].currentContentAssetId).toBeUndefined();
        expect(h.arm).not.toHaveBeenCalled();
      },
    );
  }

  it.each([{ language: "Polish" as const }, { title: "A revised studio guide" }])(
    "keeps the saved draft off the queue after the owner edits %o",
    async (edit) => {
      h.mutate.mockImplementationOnce(async (_owner, apply: Apply) => {
        const saved = commit(apply);
        workspace.opportunities[0] = { ...workspace.opportunities[0], ...edit };
        rev++;
        return saved;
      });
      const report = await runOnce("English");
      expect(workspace.opportunities[0]).toMatchObject({
        ...edit,
        currentContentAssetId: "draft-plan",
      });
      expect(workspace.content).toMatchObject([
        { id: "draft-plan", language: "English", title: topic.title },
      ]);
      expect(report).toMatchObject({ generated: 1, armed: 0 });
      expect(h.arm).not.toHaveBeenCalled();
      expect(workspace.content[0].scheduledPublishStatus).toBeUndefined();
      expect(workspace.content[0].scheduledPublishAt).toBeUndefined();
    },
  );
});
