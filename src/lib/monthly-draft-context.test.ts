import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runMonthlyAutoScheduler } from "./auto-scheduler.server";
import { newOpportunityRecord, opportunityDeduplicationKey } from "./opportunities";
import type { ContentAsset, DiscoverySuggestion } from "./types";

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
    opportunities: [{ ...topic }],
    discoverySuggestions: [{ ...suggestion }],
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
  h.remaining.mockResolvedValue(2);
  h.discover.mockResolvedValue({ opportunities: [] });
  h.generate.mockImplementation(async (_owner, { opportunity }, { beforeDispatch }) => {
    await beforeDispatch();
    h.dispatched(opportunity.id);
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

describe("monthly draft ownership across asynchronous steps", () => {
  it("books an unchanged Plan topic and a Discover refill exactly once through the final approval read", async () => {
    const { projects } = await runMonthlyAutoScheduler(now);
    expect(projects[0]).toMatchObject({ generated: 2, armed: 2, held: 0 });
    expect(h.dispatched.mock.calls).toEqual([["plan"], ["discover"]]);
    expect(h.arm.mock.calls.map(([args]) => args.p_asset)).toEqual([
      "draft-plan",
      "draft-discover",
    ]);
    expect(workspace.content).toMatchObject([
      { id: "draft-plan", language: "English", scheduledPublishStatus: "pending" },
      { id: "draft-discover", language: "Polish", scheduledPublishStatus: "pending" },
    ]);
    expect(workspace.discoverySuggestions).toMatchObject([
      { status: "accepted", acceptedOpportunityId: "discover" },
    ]);
    expect(h.discover).not.toHaveBeenCalled();
  });

  it("refuses a Discover refill whose ID already belongs to an opportunity in another project", async () => {
    const other = { ...topic, id: suggestion.id, projectId: "p2" };
    workspace.opportunities = [other];
    h.remaining.mockResolvedValue(1);
    await runMonthlyAutoScheduler(now);
    expect(h.dispatched).not.toHaveBeenCalled();
    expect(h.discover).not.toHaveBeenCalled();
    expect(h.arm).not.toHaveBeenCalled();
    expect(workspace.opportunities).toEqual([other]);
    expect(workspace.discoverySuggestions).toEqual([suggestion]);
    expect(workspace.content).toEqual([]);
  });

  it.each(["dismissed", "retitled"])(
    "does not revive a %s suggestion when the original write loses a revision race",
    async (change) => {
      workspace.opportunities = [];
      h.remaining.mockResolvedValue(1);
      const edited: DiscoverySuggestion =
        change === "dismissed"
          ? { ...suggestion, status: "dismissed" }
          : { ...suggestion, title: "A new owner topic" };
      h.mutate.mockImplementationOnce(async (_owner, apply: Apply) => {
        apply(structuredClone(workspace)); // this attempt loses the revision check
        workspace.discoverySuggestions = [edited];
        rev++;
        return commit(apply);
      });
      const { projects } = await runMonthlyAutoScheduler(now);
      expect(h.dispatched.mock.calls).toEqual([["discover"]]);
      expect(workspace.discoverySuggestions).toEqual([edited]);
      expect(workspace.opportunities).toEqual([]);
      expect(workspace.content).toEqual([]);
      expect(h.arm).not.toHaveBeenCalled();
      expect(projects[0]).toMatchObject({ armed: 0, generated: 0 });
    },
  );

  it("preserves a booked first draft and stops before dispatching a newly dismissed second topic", async () => {
    h.arm.mockImplementationOnce(async () => {
      workspace.discoverySuggestions[0].status = "dismissed";
      rev++;
      return { data: true, error: null };
    });
    const { projects } = await runMonthlyAutoScheduler(now);
    expect(h.dispatched.mock.calls).toEqual([["plan"]]);
    expect(h.arm).toHaveBeenCalledOnce();
    expect(projects[0]).toMatchObject({ generated: 1, armed: 1, held: 0, flaggedEmpty: 1 });
    expect(workspace.content).toMatchObject([
      { id: "draft-plan", scheduledPublishStatus: "pending" },
    ]);
    expect(workspace.discoverySuggestions).toEqual([{ ...suggestion, status: "dismissed" }]);
    expect(workspace.opportunities).toMatchObject([
      { id: "plan", currentContentAssetId: "draft-plan" },
    ]);
  });

  it.each(["suggestion", "asset link"])(
    "leaves a saved Discover draft unqueued when its %s changes before approval",
    async (edit) => {
      workspace.opportunities = [];
      h.remaining.mockResolvedValue(1);
      h.mutate.mockImplementationOnce(async (_owner, apply: Apply) => {
        const ack = commit(apply);
        if (edit === "suggestion")
          workspace.discoverySuggestions[0].acceptedOpportunityId = "other";
        else workspace.content[0].sourceOpportunityId = "other";
        rev++;
        return ack;
      });
      const { projects } = await runMonthlyAutoScheduler(now);
      expect(h.dispatched.mock.calls).toEqual([["discover"]]);
      expect(h.arm).not.toHaveBeenCalled();
      expect(projects[0]).toMatchObject({
        error: "scheduler_context_changed",
        generated: 1,
        armed: 0,
        held: 1,
      });
      expect(workspace.content).toMatchObject([{ id: "draft-discover" }]);
      expect(workspace.content[0].scheduledPublishStatus).toBeUndefined();
      expect(
        edit === "suggestion"
          ? workspace.discoverySuggestions[0].acceptedOpportunityId
          : workspace.content[0].sourceOpportunityId,
      ).toBe("other");
    },
  );

  it("checks the source again if only the topic changed after saving the draft but before queue approval", async () => {
    h.remaining.mockResolvedValue(1);
    h.mutate.mockImplementationOnce(async (_owner, apply: Apply) => {
      const ack = commit(apply);
      workspace.opportunities[0].title = "Owner replacement";
      rev++;
      return ack;
    });
    const { projects } = await runMonthlyAutoScheduler(now);
    expect(h.dispatched.mock.calls).toEqual([["plan"]]);
    expect(h.arm).not.toHaveBeenCalled();
    expect(projects[0]).toMatchObject({ generated: 1, armed: 0, held: 1 });
    expect(workspace.opportunities[0].title).toBe("Owner replacement");
    expect(workspace.content).toMatchObject([{ id: "draft-plan" }]);
    expect(workspace.content[0].scheduledPublishStatus).toBeUndefined();
  });
});

describe("automatic Plan refills", () => {
  const active = {
    ...refill,
    id: "busy",
    title: " PREPARING   for a FIRST visit  ",
    status: "in_review" as const,
  };
  const fresh = { title: refill.title, language: refill.language };

  it("does not pay for a replacement search or draft when the only suggestion duplicates existing work", async () => {
    workspace.opportunities = [active];
    h.remaining.mockResolvedValue(1);
    const { projects } = await runMonthlyAutoScheduler(now);
    expect(projects[0]).toMatchObject({ generated: 0, armed: 0, flaggedEmpty: 1 });
    expect(h.discover).not.toHaveBeenCalled();
    expect(h.generate).not.toHaveBeenCalled();
    expect(h.mutate).not.toHaveBeenCalled();
    expect(workspace.discoverySuggestions).toEqual([suggestion]);
    expect(workspace.opportunities).toEqual([active]);
  });

  it("fills with the next stored suggestion in order even if the first one conflicts", async () => {
    workspace.opportunities = [active];
    const other = { ...suggestion, id: "different-source", primarySource: "site_audit" as const };
    workspace.discoverySuggestions.push(other);
    h.remaining.mockResolvedValue(1);
    const { projects } = await runMonthlyAutoScheduler(now);
    expect(projects[0]).toMatchObject({ generated: 1, armed: 1, flaggedEmpty: 0 });
    expect(h.dispatched.mock.calls).toEqual([["different-source"]]);
    expect(h.discover).not.toHaveBeenCalled();
    expect(workspace.discoverySuggestions[0]).toEqual(suggestion);
    expect(workspace.discoverySuggestions[1].status).toBe("accepted");
  });

  it("deduplicates fresh results against Plan, pending suggestions and each other before applying the limit", async () => {
    workspace.opportunities = [{ ...active, title: "Studio hours" }];
    h.remaining.mockResolvedValue(3);
    h.discover.mockResolvedValueOnce({
      opportunities: [
        { title: " studio   HOURS " },
        { title: "  " },
        fresh,
        { title: "Before the visit" },
        { title: " before  THE visit   " },
        { title: "Studio hours", primarySource: "site_audit" },
        { title: "Outside the quota" },
      ],
    });
    const { projects } = await runMonthlyAutoScheduler(now);
    expect(h.discover).toHaveBeenCalledOnce();
    expect(h.generate.mock.calls.map(([, { opportunity }]) => opportunity.title)).toEqual([
      refill.title,
      "Before the visit",
      "Studio hours",
    ]);
    expect(projects[0]).toMatchObject({ generated: 3, armed: 3, flaggedEmpty: 0 });
    expect(workspace.opportunities.slice(2)).toMatchObject([
      {
        title: "Before the visit",
        primarySource: "services_products",
        creationMode: "milo_discovery",
      },
      { title: "Studio hours", primarySource: "site_audit" },
    ]);
  });

  it("excludes deleted Plan rows and sends each selected board row only once to discovery", async () => {
    workspace.discoverySuggestions = [];
    workspace.opportunities = [topic, { ...active, deletedAt: generatedAt }];
    h.discover.mockResolvedValueOnce({ opportunities: [fresh] });
    const { projects } = await runMonthlyAutoScheduler(now);
    expect(h.discover).toHaveBeenCalledOnce();
    expect(h.discover.mock.calls[0][1].existingTitles).toEqual([topic.title]);
    expect(h.generate.mock.calls.map(([, { opportunity }]) => opportunity.title)).toEqual([
      topic.title,
      refill.title,
    ]);
    expect(projects[0]).toMatchObject({ generated: 2, armed: 2, flaggedEmpty: 0 });
  });

  it("leaves a duplicate-only live response empty without a second search or reviving a dismissed topic", async () => {
    workspace.opportunities = [active];
    workspace.discoverySuggestions = [
      { ...suggestion, id: "dismissed", title: "Avoid this", status: "dismissed" },
    ];
    h.discover.mockResolvedValueOnce({ opportunities: [fresh, fresh, { title: " avoid THIS " }] });
    const before = structuredClone(workspace);
    const { projects } = await runMonthlyAutoScheduler(now);
    expect(h.discover).toHaveBeenCalledOnce();
    expect(h.generate).not.toHaveBeenCalled();
    expect(h.mutate).toHaveBeenCalledTimes(1);
    const write = h.mutate.mock.calls[0][1];
    const input = structuredClone(before);
    const applied = write(input);
    expect(input).toEqual(before); // callback is pure, safe to re-run under CAS
    expect(applied.result).toBe(true);
    expect(applied.data).toEqual({
      ...before,
      projects: [
        { ...before.projects[0], monthlyDiscoveryExhaustedFor: "2026-10" },
        ...before.projects.slice(1),
      ],
    });
    expect(applied.data.projects[1]).toEqual(before.projects[1]);
    expect(write(structuredClone(applied.data)).data).toEqual(applied.data); // re-run adds nothing
    expect(projects[0]).toMatchObject({ generated: 0, armed: 0, flaggedEmpty: 2 });
  });

  it("keeps the original discovery alias occupied on a later run after both suggestions were renamed", async () => {
    workspace.opportunities = [];
    workspace.discoverySuggestions = [
      { ...suggestion, title: "First version" },
      { ...suggestion, id: "another", title: "Second version" },
    ];
    h.remaining.mockResolvedValue(1);
    const first = await runMonthlyAutoScheduler(now);
    expect(first.projects[0]).toMatchObject({ generated: 1, armed: 1 });
    const later = await runMonthlyAutoScheduler(new Date("2026-10-25T06:00:00Z"));
    expect(later.projects[0]).toMatchObject({ generated: 0, armed: 0, flaggedEmpty: 1 });
    expect(h.generate).toHaveBeenCalledOnce();
    expect(h.discover).not.toHaveBeenCalled();
    expect(workspace.discoverySuggestions).toMatchObject([
      { status: "accepted" },
      { status: "suggested" },
    ]);
  });

  it("does not revive a dismissed twin stored after the pending suggestion", async () => {
    workspace.opportunities = [];
    workspace.discoverySuggestions.push({
      ...suggestion,
      id: "dismissed",
      title: "Renamed",
      status: "dismissed",
    });
    h.remaining.mockResolvedValue(1);
    await runMonthlyAutoScheduler(now);
    expect(h.discover).not.toHaveBeenCalled();
    expect(h.generate).not.toHaveBeenCalled();
    expect(h.mutate).not.toHaveBeenCalled();
  });

  it("skips the real AI normalizer's placeholder in stored and fresh results before drafting", async () => {
    workspace.opportunities = [];
    workspace.discoverySuggestions = [
      { ...suggestion, title: "SEO opportunity 1", deduplicationKey: "" },
    ];
    h.discover.mockResolvedValueOnce({
      opportunities: [
        { title: "SEO opportunity 2" },
        { title: " SEO OPPORTUNITY  12 " },
        { title: "SEO opportunity 3 for salons" },
      ],
    });
    const { projects } = await runMonthlyAutoScheduler(now);
    expect(projects[0]).toMatchObject({ generated: 1, armed: 1, flaggedEmpty: 1 });
    expect(h.discover).toHaveBeenCalledOnce();
    expect(h.generate).toHaveBeenCalledOnce();
    expect(h.generate.mock.calls[0][1].opportunity.title).toBe("SEO opportunity 3 for salons");
    expect(workspace.discoverySuggestions[0].status).toBe("suggested");
  });

  const races = ["dispatch", "write", "approval"].flatMap((stage) =>
    ["plan", "dismissed", "accepted"].map((kind) => ({ stage, kind })),
  );
  for (const source of ["stored", "fresh"]) {
    it.each(races)(
      "blocks a concurrent $kind duplicate of a " + source + " refill at $stage",
      async ({ stage, kind }) => {
        workspace.opportunities = [];
        h.remaining.mockResolvedValue(1);
        if (source === "fresh") {
          workspace.discoverySuggestions = [];
          h.discover.mockResolvedValueOnce({ opportunities: [fresh] });
        }
        const addDuplicate = () => {
          if (kind === "plan") workspace.opportunities.push(active);
          else if (kind === "dismissed")
            workspace.discoverySuggestions.push({
              ...suggestion,
              title: "Dismissed version",
              status: "dismissed",
              id: "twin",
            });
          else {
            workspace.opportunities.push({ ...active, title: "Accepted owner edit" });
            workspace.discoverySuggestions.push({
              ...suggestion,
              title: "Accepted version",
              status: "accepted",
              id: "twin",
              acceptedOpportunityId: active.id,
            });
          }
          rev++;
        };
        if (stage === "dispatch") {
          h.generate.mockImplementationOnce(async (_owner, { opportunity }, { beforeDispatch }) => {
            addDuplicate();
            await beforeDispatch();
            h.dispatched(opportunity.id);
          });
        } else {
          h.mutate.mockImplementationOnce(async (_owner, apply: Apply) => {
            if (stage === "write") {
              apply(structuredClone(workspace));
              addDuplicate();
              return commit(apply);
            }
            const result = commit(apply);
            addDuplicate();
            return result;
          });
        }
        const { projects } = await runMonthlyAutoScheduler(now);
        expect(h.discover).toHaveBeenCalledTimes(source === "fresh" ? 1 : 0);
        expect(h.generate).toHaveBeenCalledOnce();
        expect(h.dispatched).toHaveBeenCalledTimes(stage === "dispatch" ? 0 : 1);
        expect(h.arm).not.toHaveBeenCalled();
        expect(projects[0]).toMatchObject({
          generated: stage === "approval" ? 1 : 0,
          armed: 0,
          error: "scheduler_context_changed",
        });
        if (kind === "plan") expect(workspace.opportunities).toContainEqual(active);
        else
          expect(workspace.discoverySuggestions).toContainEqual(
            expect.objectContaining({ id: "twin", status: kind }),
          );
        expect(workspace.content).toHaveLength(stage === "approval" ? 1 : 0);
        expect(workspace.content[0]?.scheduledPublishStatus).toBeUndefined();
      },
    );
  }
});
