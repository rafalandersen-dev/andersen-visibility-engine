import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeEntityBackend } from "./workspace-entities.testkit";

const h = vi.hoisted(() => ({
  discover: vi.fn(),
  request: vi.fn(),
  draft: vi.fn(),
  arm: vi.fn(),
  remaining: vi.fn(),
}));

vi.mock("./weekly-preparation.server", () => ({
  readSchedulerControl: async () => ({ engine: "monthly", revision: 1 }),
}));
vi.mock("./ai-usage.server", async (original) => ({
  ...(await original<typeof import("./ai-usage.server")>()),
  remainingAiUsage: h.remaining,
}));
vi.mock("./ai.functions", () => ({
  generateOpportunitiesCore: h.discover,
  generateContentCore: h.draft,
}));
vi.mock("./sitemap.functions", () => ({ fetchSitemapInventoryCore: async () => null }));

// A fresh runner gets only the prior workspace document and lease state.
// The real workspace read, diff and save code can persist new metadata here.
let backend: ReturnType<typeof makeEntityBackend>;
let leases: Map<string, string>;
type Fault = "conflict" | "before commit" | "after commit" | "lease lost" | "persistent";
let fault: Fault | undefined;
let events: string[];

function isDecemberMarker(args: Record<string, unknown>) {
  const writes = args.p_upserts as {
    collection: string;
    entity_id: string;
    data?: { monthlyDiscoveryExhaustedFor?: string };
  }[];
  return writes.some(
    (row) =>
      row.collection === "projects" &&
      row.entity_id === "p1" &&
      row.data?.monthlyDiscoveryExhaustedFor === "2026-12",
  );
}

vi.mock("./checklist", () => ({ publishBlockers: () => [] }));
const owner = "00000000-0000-4000-8000-000000000001";
vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: {
    async rpc(name: string, args: Record<string, unknown>) {
      if (name === "read_workspace_bundle" || name === "apply_workspace_entity_batch") {
        if (args.p_user_id !== owner) throw new Error("Unexpected user");
        if (name === "apply_workspace_entity_batch" && args.p_expected_rev !== backend.state.rev)
          return { data: null, error: { code: "40001", message: "workspace_conflict" } };
        if (name === "read_workspace_bundle") events.push("read");
        if (name === "apply_workspace_entity_batch" && isDecemberMarker(args)) {
          events.push("write");
          const mode = fault;
          if (mode !== "persistent") fault = undefined;
          if (mode === "conflict") {
            backend.state.rev++;
            return { data: null, error: { code: "40001", message: "workspace_conflict" } };
          }
          if (mode === "lease lost") leases.set("p1", crypto.randomUUID());
          if (mode === "after commit") await backend.rpc(name, args);
          if (mode) throw new Error("transport_failure");
        }
        return structuredClone(await backend.rpc(name, args));
      }
      const id = String(args.p_project);
      const lease = leases.get(id);
      if (name === "claim_auto_scheduler_lease") {
        if (lease) return { data: null, error: null };
        const freshLease = crypto.randomUUID();
        leases.set(id, freshLease);
        return { data: freshLease, error: null };
      }
      if (id === "p1" && name === "check_auto_scheduler_lease") events.push("check");
      if (id === "p1" && name === "release_auto_scheduler_lease") events.push("release");
      if (name === "check_auto_scheduler_lease")
        return { data: !!lease && args.p_token === lease, error: null };
      if (name === "release_auto_scheduler_lease" && args.p_token === lease) {
        leases.delete(id);
        return { data: true, error: null };
      }
      if (name === "record_cron_heartbeat") return { data: null, error: null };
      if (name === "arm_scheduler_publication") return h.arm(args);
      throw new Error("Unexpected RPC: " + name);
    },
    from(table: string) {
      if (table === "workspace_meta" || table === "workspaces") {
        return {
          select: async () => ({
            data: table === "workspace_meta" ? [{ user_id: owner }] : [],
            error: null,
          }),
        };
      }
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

const busy = {
  id: "busy",
  projectId: "p1",
  title: "Choosing a studio",
  language: "English",
  primarySource: "services_products",
  status: "in_review",
};
const project = {
  id: "p1",
  name: "Studio",
  websiteUrl: "",
  primaryContentLanguage: "en",
  publishMode: "manualLive",
  connectorType: "wordpress",
  autoScheduler: { enabled: true, mode: "auto_publish" },
};
const dates = ["2026-11-25T06:00:00Z", "2026-11-25T06:05:00Z", "2026-12-25T06:00:00Z"];

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("RESEND_API_KEY", "");
  vi.stubGlobal(
    "fetch",
    vi.fn(() => {
      throw new Error("Unexpected network request");
    }),
  );
  backend = makeEntityBackend();
  backend.state.rev = 1;
  backend.state.doc = structuredClone({
    projects: [project],
    opportunities: [busy],
    content: [],
    discoverySuggestions: [],
  });
  leases = new Map();
  fault = undefined;
  events = [];
  h.remaining.mockResolvedValue(1);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function successfulDiscovery(titles: string[]) {
  h.discover.mockImplementation(async (_owner, _inputs, { beforeDispatch }) => {
    await beforeDispatch();
    h.request(_inputs.project.id);
    return { opportunities: titles.map((title) => ({ title, language: "English" })) };
  });
}

async function tick(at: string) {
  vi.resetModules();
  const { runMonthlyAutoScheduler } = await import("./auto-scheduler.server");
  const { projects } = await runMonthlyAutoScheduler(new Date(at));
  expect(fetch).not.toHaveBeenCalled();
  return projects;
}
const p2 = { ...project, id: "p2", name: "Other" };
const manual = {
  ...busy,
  status: "captured",
  id: "manual",
  primarySource: "manual",
  title: "A chosen topic",
};
const suggestion = {
  ...busy,
  status: "suggested",
  id: "saved",
  title: "A saved suggestion",
  generatedAt: "2026-11-25T06:00:00Z",
  deduplicationKey: "p1:services_products:a saved suggestion",
};
function enableDrafts() {
  h.remaining.mockResolvedValue(3);
  h.draft.mockImplementation(async (_owner, { opportunity }, { beforeDispatch }) => {
    await beforeDispatch();
    events.push("draft");
    return {
      resultId: "draft-" + opportunity.id,
      markdown: "An article about the studio.",
      hookProposals: [{ text: "Need a calmer studio session?", type: "question" }],
    };
  });
  h.arm.mockImplementation(async (args) => ({
    data: args.p_expected === backend.state.rev,
    error: null,
  }));
}
describe("monthly discovery marker recovery", () => {
  it("retries a revision conflict without another search", async () => {
    fault = "conflict";
    successfulDiscovery([busy.title]);
    expect((await tick(dates[0]))[0].error).toBeUndefined();
    expect((await tick(dates[1]))[0].error).toBeUndefined();
    expect(h.request.mock.calls).toEqual([["p1"]]);
    expect(backend.state.doc).toMatchObject({
      projects: [{ monthlyDiscoveryExhaustedFor: "2026-12" }],
    });
    expect(leases.size).toBe(0);
  });
  it("keeps the marker scoped to its project", async () => {
    successfulDiscovery(["SEO opportunity 1"]);
    await tick(dates[0]);
    const { mutateWorkspace } = await import("./workspace.server");
    await mutateWorkspace(owner, (data) => ({
      data: { ...data, projects: [...(data.projects as unknown[]), p2] },
      result: null,
    }));
    const reports = await tick(dates[1]);
    expect(reports.map((p) => p.error)).toEqual([undefined, undefined]);
    expect(h.request.mock.calls).toEqual([["p1"], ["p2"]]);
    expect(leases.size).toBe(0);
  });
  for (const phase of ["before", "after"])
    it("allows manual Plan and saved topics added " + phase + " the empty response", async () => {
      enableDrafts();
      successfulDiscovery([busy.title]);
      if (phase === "after") await tick(dates[0]);
      const { mutateWorkspace } = await import("./workspace.server");
      await mutateWorkspace(owner, (data) => ({
        data: { ...data, opportunities: [busy, manual], discoverySuggestions: [suggestion] },
        result: null,
      }));
      const result = await tick(dates[1]);
      expect(result).toMatchObject([{ generated: 2, armed: 2, flaggedEmpty: 1 }]);
      expect(h.request.mock.calls).toEqual([["p1"]]);
      expect(h.arm).toHaveBeenCalledTimes(2);
      expect(backend.state.doc).toMatchObject({
        projects: [{ monthlyDiscoveryExhaustedFor: "2026-12" }],
        content: [{ title: manual.title }, { title: suggestion.title }],
        discoverySuggestions: [{ status: "accepted" }],
      });
      expect(leases.size).toBe(0);
    });
  it.each(["before commit", "after commit"] as const)(
    "recovers a lost reply %s without repeating Discover",
    async (mode) => {
      fault = mode;
      enableDrafts();
      successfulDiscovery(["SEO opportunity 1"]);
      backend.state.doc = {
        ...backend.state.doc,
        opportunities: [busy, manual],
        discoverySuggestions: [suggestion],
      };

      const [first] = await tick(dates[0]);
      expect(first.error).toBeUndefined();
      expect(first).toMatchObject({ generated: 2, armed: 2, flaggedEmpty: 1 });
      expect(leases.size).toBe(0);
      expect(h.request.mock.calls).toEqual([["p1"]]);
      expect(h.discover).toHaveBeenCalledOnce();
      expect(h.draft).toHaveBeenCalledTimes(2);
      expect(h.arm).toHaveBeenCalledTimes(2);
      expect(backend.state.doc).toMatchObject({
        projects: [{ monthlyDiscoveryExhaustedFor: "2026-12" }],
        content: [{ title: manual.title }, { title: suggestion.title }],
        discoverySuggestions: [{ status: "accepted" }],
      });
      // Only a failed write may send another marker batch. A lost
      // acknowledgment must recover from the now-durable marker.
      const writes = events.filter((event) => event === "write");
      expect(writes).toHaveLength(mode === "before commit" ? 2 : 1);
      const firstWrite = events.indexOf("write");
      const nextWriteOrDraft = events.findIndex(
        (event, index) => index > firstWrite && (event === "write" || event === "draft"),
      );
      const recovery = events.slice(firstWrite + 1, nextWriteOrDraft);
      expect(recovery).toContain("check");
      expect(recovery).toContain("read");

      expect((await tick(dates[1]))[0].error).toBeUndefined();
      expect(h.discover).toHaveBeenCalledOnce();
      expect((await tick(dates[2]))[0].error).toBeUndefined();
      expect(h.request.mock.calls).toEqual([["p1"], ["p1"]]);
      expect(h.draft).toHaveBeenCalledTimes(2);
      expect(backend.state.doc).toMatchObject({
        projects: [{ monthlyDiscoveryExhaustedFor: "2027-01" }],
      });
      expect(leases.size).toBe(0);
    },
  );

  it.each(["persistent", "lease lost"] as const)(
    "keeps the affected project on hold after %s failure",
    async (mode) => {
      fault = mode;
      enableDrafts();
      successfulDiscovery(["SEO opportunity 1"]);
      backend.state.doc = {
        ...backend.state.doc,
        projects: [project, p2],
        opportunities: [busy, manual],
        discoverySuggestions: [suggestion],
      };

      const [first, other] = await tick(dates[0]);
      expect(first.error).toBeTruthy();
      expect(first).toMatchObject({ generated: 0, armed: 0, flaggedEmpty: 3 });
      expect(other.error).toBeUndefined();
      expect(leases.has("p1")).toBe(true);
      expect(leases.has("p2")).toBe(false);
      expect(events).not.toContain("release");
      const writes = events.filter((event) => event === "write").length;
      expect(writes).toBeGreaterThan(0);
      expect(writes).toBeLessThanOrEqual(mode === "lease lost" ? 1 : 2);
      expect(events.slice(events.indexOf("write") + 1)).toContain("check");
      const [again, unaffected] = await tick(dates[1]);
      expect(again.error).toBeTruthy();
      expect(unaffected.error).toBeUndefined();
      expect(h.request.mock.calls).toEqual([["p1"], ["p2"]]);
      expect(h.discover).toHaveBeenCalledTimes(2);
      expect(h.draft).not.toHaveBeenCalled();
      expect(h.arm).not.toHaveBeenCalled();
      expect(backend.state.doc).toMatchObject({
        projects: [project, { ...p2, monthlyDiscoveryExhaustedFor: "2026-12" }],
        opportunities: [busy, manual],
        discoverySuggestions: [suggestion],
        content: [],
      });
    },
  );

  it.each(["2027-01", "corrupt"])(
    "does not overwrite a later or malformed marker %s",
    async (marker) => {
      enableDrafts();
      successfulDiscovery([busy.title]);
      backend.state.doc = {
        ...backend.state.doc,
        projects: [{ ...project, monthlyDiscoveryExhaustedFor: marker }],
        opportunities: [busy, manual],
        discoverySuggestions: [suggestion],
      };
      const [report] = await tick(dates[0]);
      expect(report).toMatchObject({ generated: 2, armed: 2, flaggedEmpty: 1 });
      expect(h.discover).not.toHaveBeenCalled();
      expect(backend.state.doc).toMatchObject({
        projects: [{ monthlyDiscoveryExhaustedFor: marker }],
      });
      expect(leases.size).toBe(0);
    },
  );
});
