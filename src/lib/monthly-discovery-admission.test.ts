import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runMonthlyAutoScheduler } from "./auto-scheduler.server";
import { newOpportunityRecord, opportunityDeduplicationKey } from "./opportunities";
import type { ContentAsset, DiscoverySuggestion, Opportunity } from "./types";

const h = vi.hoisted(() => ({
  read: vi.fn(),
  mutate: vi.fn(),
  generate: vi.fn(),
  discover: vi.fn(),
  discoveryRequest: vi.fn(),
  draftRequest: vi.fn(),
  duringQuota: vi.fn(),
  duringAdmission: vi.fn(),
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
const refill = newOpportunityRecord(
  {
    ...brief,
    id: "discover",
    title: "Preparing for a first visit",
    primarySource: "services_products",
    language: "Polish",
  },
  generatedAt,
);
const suggestion: DiscoverySuggestion = {
  ...refill,
  status: "suggested",
  deduplicationKey: opportunityDeduplicationKey(refill),
  generatedAt,
};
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
      { id: "p2", name: "Another project", autoScheduler: { enabled: false } },
    ],
    opportunities: [] as Opportunity[],
    discoverySuggestions: [] as DiscoverySuggestion[],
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
  h.remaining.mockImplementation(async () => {
    h.duringQuota();
    return 1;
  });
  // Entering the metered adapter is distinct from reaching the provider.
  h.discover.mockImplementation(async (_owner, _data, { beforeDispatch }) => {
    h.duringAdmission();
    await beforeDispatch();
    h.discoveryRequest();
    return { opportunities: [{ title: freshTitle, language: "English" }] };
  });
  h.generate.mockImplementation(async (_owner, { opportunity }, { beforeDispatch }) => {
    await beforeDispatch();
    h.draftRequest(opportunity.title);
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

const freshTitle = "Choosing a session time";

function addSavedTopic(kind: "Plan" | "suggestion", projectId: string) {
  if (kind === "Plan") {
    workspace.opportunities.push({
      ...topic,
      projectId,
      id: "new-plan",
      title: "Studio opening hours",
    });
  } else {
    const row = { ...refill, projectId, id: "new-suggestion" };
    workspace.discoverySuggestions.push({
      ...suggestion,
      ...row,
      status: "suggested",
      deduplicationKey: opportunityDeduplicationKey(row),
    });
  }
  rev++;
}

async function expectSuccessfulRefill(titles: string[]) {
  const { projects } = await runMonthlyAutoScheduler(now);
  expect(fetch).not.toHaveBeenCalled();
  expect(h.discover).toHaveBeenCalledOnce();
  expect(h.discoveryRequest).toHaveBeenCalledOnce();
  expect(h.generate).toHaveBeenCalledTimes(titles.length);
  expect(h.draftRequest.mock.calls.map(([title]) => title)).toEqual(titles);
  expect(h.arm).toHaveBeenCalledTimes(titles.length);
  expect(projects).toMatchObject([
    { projectId: "p1", target: titles.length, generated: titles.length, armed: titles.length },
  ]);
  expect(projects[0].error).toBeUndefined();
  expect(workspace.content).toMatchObject(
    titles.map((title) => ({ projectId: "p1", title, scheduledPublishStatus: "pending" })),
  );
}

describe("monthly paid discovery admission", () => {
  for (const stage of ["during quota lookup", "before dispatch"] as const) {
    for (const kind of ["Plan", "suggestion"] as const) {
      it.each([0, 1])(
        "stops when a new " + kind + " fills the gap " + stage + " with %i items already selected",
        async (selected) => {
          if (selected) workspace.opportunities.push({ ...topic });
          const target = selected + 1;
          h.remaining.mockImplementationOnce(async () => {
            h.duringQuota();
            return target;
          });
          const boundary = stage === "during quota lookup" ? h.duringQuota : h.duringAdmission;
          let edited: State | undefined;
          boundary.mockImplementationOnce(() => {
            addSavedTopic(kind, "p1");
            edited = structuredClone(workspace);
          });
          const { projects } = await runMonthlyAutoScheduler(now);
          expect(edited).toBeDefined();
          expect(fetch).not.toHaveBeenCalled();
          expect({
            adapterEntries: h.discover.mock.calls.length,
            discoveryRequests: h.discoveryRequest.mock.calls.length,
            draftEntries: h.generate.mock.calls.length,
            draftRequests: h.draftRequest.mock.calls.length,
            writes: h.mutate.mock.calls.length,
            queueCalls: h.arm.mock.calls.length,
            error: projects[0].error,
            generated: projects[0].generated,
            armed: projects[0].armed,
            empty: projects[0].flaggedEmpty,
          }).toEqual({
            adapterEntries: stage === "during quota lookup" ? 0 : 1,
            discoveryRequests: 0,
            draftEntries: 0,
            draftRequests: 0,
            writes: 0,
            queueCalls: 0,
            error: "scheduler_context_changed",
            generated: 0,
            armed: 0,
            empty: target,
          });
          expect(workspace).toEqual(edited);
        },
      );

      it("allows a " + kind + " edit in another project " + stage, async () => {
        const boundary = stage === "during quota lookup" ? h.duringQuota : h.duringAdmission;
        boundary.mockImplementationOnce(() => addSavedTopic(kind, "p2"));
        await expectSuccessfulRefill([freshTitle]);
        const rows = kind === "Plan" ? workspace.opportunities : workspace.discoverySuggestions;
        expect(rows.filter((row) => row.projectId === "p2")).toHaveLength(1);
      });
    }
  }

  it("uses one discovery request to fill an unchanged empty Plan", async () => {
    await expectSuccessfulRefill([freshTitle]);
  });

  it("allows the scheduler's own writes when drafting Plan, saved and live topics in order", async () => {
    workspace.opportunities.push({ ...topic });
    workspace.discoverySuggestions.push({ ...suggestion });
    h.remaining.mockResolvedValueOnce(3);
    await expectSuccessfulRefill([topic.title, suggestion.title, freshTitle]);
    expect(workspace.discoverySuggestions[0]).toMatchObject({
      status: "accepted",
      acceptedOpportunityId: suggestion.id,
    });
  });
});
