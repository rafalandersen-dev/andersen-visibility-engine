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
let lease: string | null;
const owner = "00000000-0000-4000-8000-000000000001";
vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: {
    async rpc(name: string, args: Record<string, unknown>) {
      if (name === "read_workspace_bundle" || name === "apply_workspace_entity_batch") {
        if (args.p_user_id !== owner) throw new Error("Unexpected user");
        if (name === "apply_workspace_entity_batch" && args.p_expected_rev !== backend.state.rev)
          return { data: null, error: { code: "40001", message: "workspace_conflict" } };
        return structuredClone(await backend.rpc(name, args));
      }
      if (name === "claim_auto_scheduler_lease") {
        if (lease) return { data: null, error: null };
        lease = crypto.randomUUID();
        return { data: lease, error: null };
      }
      if (name === "check_auto_scheduler_lease")
        return { data: lease !== null && args.p_token === lease, error: null };
      if (name === "release_auto_scheduler_lease" && args.p_token === lease) {
        lease = null;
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
  autoScheduler: { enabled: true, mode: "auto_publish" },
};
const dates = [
  "2026-11-25T06:00:00Z",
  "2026-11-25T06:05:00Z",
  "2026-11-25T06:10:00Z",
  "2026-12-25T06:00:00Z",
];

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
  lease = null;
  h.remaining.mockResolvedValue(1);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function successfulDiscovery(titles: string[]) {
  h.discover.mockImplementation(async (_owner, _inputs, { beforeDispatch }) => {
    await beforeDispatch();
    h.request();
    return { opportunities: titles.map((title) => ({ title, language: "English" })) };
  });
}

async function invoke(at: string) {
  vi.resetModules();
  const { runMonthlyAutoScheduler } = await import("./auto-scheduler.server");
  const { projects } = await runMonthlyAutoScheduler(new Date(at));
  expect(lease).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
  expect(h.draft).not.toHaveBeenCalled();
  expect(h.arm).not.toHaveBeenCalled();
  expect(backend.state.doc).toMatchObject({
    opportunities: [busy],
    content: [],
    discoverySuggestions: [],
  });
  return projects;
}

async function measure(at: string) {
  const before = [h.discover.mock.calls.length, h.request.mock.calls.length];
  const reports = await invoke(at);
  expect(reports).toMatchObject([{ projectId: "p1", generated: 0, armed: 0, flaggedEmpty: 1 }]);
  expect(reports[0].error).toBeUndefined();
  return {
    admissions: h.discover.mock.calls.length - before[0],
    requests: h.request.mock.calls.length - before[1],
  };
}

describe("monthly automatic discovery after a successful search with no new topic", () => {
  const paid = { admissions: 1, requests: 1 };
  const skipped = { admissions: 0, requests: 0 };
  it.each([
    { result: "duplicates", titles: ["  CHOOSING   a studio ", "Choosing a studio"] },
    { result: "unusable titles", titles: ["SEO opportunity 1", "  "] },
  ])("spends once for the same planning period after $result", async ({ titles }) => {
    successfulDiscovery(titles);
    const visits = [];
    for (const date of dates.slice(0, 3)) visits.push(await measure(date));
    expect(visits).toEqual([paid, skipped, skipped]);
  });
  it("allows another search for the next planning period across the year boundary", async () => {
    successfulDiscovery([busy.title]);
    expect(await measure(dates[0])).toEqual(paid);
    expect(await measure(dates[3])).toEqual(paid);
  });
  it.each(["disables", "removes"])(
    "stops when the owner %s scheduling, even in a new planning period",
    async (action) => {
      successfulDiscovery([busy.title]);
      expect(await measure(dates[0])).toEqual(paid);
      const { mutateWorkspace } = await import("./workspace.server");
      await mutateWorkspace(owner, (data) => ({
        data: {
          ...data,
          projects: (data.projects as (typeof project)[]).map(({ autoScheduler, ...p }) =>
            action === "removes"
              ? p
              : { ...p, autoScheduler: { ...autoScheduler, enabled: false } },
          ),
        },
        result: null,
      }));
      expect(await invoke(dates[1])).toEqual([]);
      expect(await invoke(dates[3])).toEqual([]);
      expect(h.remaining).toHaveBeenCalledOnce();
      expect(h.discover).toHaveBeenCalledOnce();
      expect(h.request).toHaveBeenCalledOnce();
    },
  );
});
