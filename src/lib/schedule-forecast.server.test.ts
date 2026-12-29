import { beforeEach, describe, expect, it, vi } from "vitest";
import { readScheduleForecast } from "./schedule-forecast.server";
import { capFor } from "./ai-usage.server";

const admin = vi.hoisted(() => ({ from: vi.fn(), rpc: vi.fn() }));
vi.mock("@/integrations/supabase/client.server", () => ({ supabaseAdmin: admin }));

const user = "00000000-0000-4000-8000-000000000001";
const other = "00000000-0000-4000-8000-000000000002";
const now = new Date("2026-12-30T12:00:00Z");
const input = {
  expectedUserId: user,
  projectId: "selected",
  weekdays: [2, 4],
  publishTime: "09:00",
  timeZone: "Europe/Stockholm",
};
const project = (id: string, enabled = true) => ({
  entity_id: id,
  id,
  enabled,
  weekdays: enabled ? [1] : null,
  publishTime: enabled ? "09:00" : null,
  timeZone: enabled ? "Europe/Stockholm" : null,
  mode: enabled ? "approve_first" : null,
});
const emptyAsset = {
  projectId: "selected",
  autoScheduledFor: null,
  autoSchedulerPlannedAt: null,
  scheduledPublishAt: null,
};
const slot = (day: string) => `2027-01-${day}T08:00:00Z`;
const read = (value: unknown = input) => readScheduleForecast(user, value, now);
const unavailable = { status: "unavailable" };
const demand = {
  status: "ready",
  plannedPeriod: "2027-01",
  usagePeriod: "2026-12",
  projectMissing: 8,
  totalMissing: 8,
};
const planCap = capFor("pro", "contentGeneration");

type Response = {
  data: unknown;
  count?: number | null;
  error: unknown;
  pending?: Promise<Response>;
};
const rows = (...data: unknown[]): Response => ({ data, count: data.length, error: null });
let sources: Record<string, Response>;
type Read = {
  table: string;
  columns?: string;
  options?: unknown;
  signal?: AbortSignal;
  retry?: boolean;
  projection?: string;
  limit?: number;
  filters: Record<string, unknown>;
};
let reads: Read[];

// No write methods. Select fixtures by collection after the full builder has
// run, so parallel reads cannot get each other's responses by call order.
function query(table: string) {
  const log: Read = { table, filters: {} };
  reads.push(log);
  const chain = {
    select(columns: string, options?: unknown) {
      log.columns = columns;
      log.options = options;
      return chain;
    },
    eq(column: string, value: unknown) {
      log.filters[column] = value;
      return chain;
    },
    in(column: string, values: unknown[]) {
      log.filters[column] = values;
      return chain;
    },
    abortSignal(signal: AbortSignal) {
      log.signal = signal;
      return chain;
    },
    retry(retry: boolean) {
      log.retry = retry;
      return chain;
    },
    or: (filter: string) => {
      log.projection = filter;
      return chain;
    },
    order: () => chain,
    limit(maximum: number) {
      log.limit = maximum;
      return chain;
    },
    then(resolve: (result: Response) => unknown, reject: (error: unknown) => unknown) {
      const key = table === "workspace_entities" ? String(log.filters.collection) : table;
      if (!(key in sources)) throw Error("Unexpected forecast read");
      return Promise.resolve(sources[key].pending ?? sources[key]).then(resolve, reject);
    },
  };
  return chain;
}

beforeEach(() => {
  reads = [];
  sources = {
    projects: rows(project("selected")),
    content: rows(),
    scheduled_publishes: rows(),
    controls: rows(),
    entitlements: rows({
      plan_id: "pro",
      status: "active",
      current_period_end: "2027-02-01T00:00:00Z",
    }),
    ai_usage: rows({ used: planCap - 6 }),
    user_roles: rows(),
  };
  admin.from.mockReset().mockImplementation(query);
  admin.rpc.mockReset().mockImplementation(() => query("controls"));
});

describe("read-only monthly schedule forecast", () => {
  it.each([
    { ...input, expectedUserId: other },
    { ...input, expectedUserId: undefined },
    { ...input, projectId: undefined },
    { ...input, projectId: " " },
    { ...input, projectId: "a,b" },
    { ...input, timeZone: "Unknown/Invalid" },
    { ...input, ownerId: other },
    { ...input, remaining: 100 },
    { ...input, weekdays: [2, 2] },
    { ...input, weekdays: [] },
    { ...input, publishTime: "30:10" },
  ])("rejects invalid identity or unexpected input before any read %#", async (bad) => {
    expect(await read(bad)).toEqual(unavailable);
    expect(admin.from).not.toHaveBeenCalled();
    expect(admin.rpc).not.toHaveBeenCalled();
  });

  it("uses only the authenticated account, narrow planning fields and current content quota", async () => {
    expect(await read()).toEqual({
      ...demand,
      balance: { status: "verified", remaining: 6, after: 0, shortfall: 2 },
    });
    expect(admin.rpc).toHaveBeenCalledExactlyOnceWith("read_workspace_scheduler_controls", {
      p_user: user,
    });
    const direct = reads.filter((r) => r.table !== "controls");
    for (const r of direct) expect(r.filters.user_id).toBe(user);
    for (const name of ["projects", "content", "scheduled_publishes"]) {
      const source = direct.find((r) => (r.filters.collection ?? r.table) === name);
      expect(source?.options).toMatchObject({ count: "exact" });
      expect(source?.columns).toBeTruthy();
      expect(source?.limit).toBeLessThanOrEqual(name === "projects" ? 101 : 1001);
      expect(source?.retry).toBe(false);
      expect(source?.columns).not.toMatch(
        /\*|(?:^|,)\s*data\s*(?:,|$)|->autoScheduler(?:,|$)|summaryEmail|markdown|title|businessName|credential|prompt/i,
      );
    }
    const queue = direct.find((r) => r.table === "scheduled_publishes");
    expect(queue?.filters.status).toEqual(
      expect.arrayContaining(["pending", "publishing", "review_required"]),
    );
    expect(queue?.filters.status).toHaveLength(3);
    expect(direct.find((r) => r.table === "ai_usage")?.filters).toMatchObject({
      period: "2026-12",
      bucket: "contentGeneration",
    });
  });

  it("replaces only the selected cadence and excludes weekly, paused and disabled siblings", async () => {
    sources.projects = rows(
      project("selected"),
      project("sibling"),
      project("weekly"),
      project("paused"),
      project("disabled", false),
    );
    sources.controls = rows(
      { projectId: "weekly", engine: "weekly" },
      { projectId: "paused", engine: "paused" },
    );
    sources.scheduled_publishes = rows(
      { project_id: "selected", status: "pending", publish_at: slot("05") },
      { project_id: "selected", status: "publishing", publish_at: slot("07") },
      { project_id: "selected", status: "review_required", publish_at: slot("12") },
      { project_id: "sibling", status: "pending", publish_at: slot("04") },
    );
    sources.content = rows(
      { ...emptyAsset, scheduledPublishAt: slot("05") },
      { ...emptyAsset, autoScheduledFor: "2027-01", autoSchedulerPlannedAt: slot("14") },
      { ...emptyAsset, autoScheduledFor: "2027-01" },
      { ...emptyAsset, autoScheduledFor: "2026-12" },
    );
    // 8 proposed slots less 3 bookings, one held draft and one month-only draft.
    // The sibling has 4 Mondays and one booking. The mirrored booking counts once.
    expect(await read()).toEqual({
      ...demand,
      projectMissing: 3,
      totalMissing: 6,
      balance: { status: "verified", remaining: 6, after: 0, shortfall: 0 },
    });
  });

  it.each([
    {
      week: "2026-12-28",
      planned: "2026-12-31T22:00:00-10:00",
      weekday: 5,
      timeZone: "Europe/Stockholm",
      publishTime: "09:00",
    },
    {
      week: "2027-01-25",
      planned: "2027-02-01T21:00:00+14:00",
      weekday: 7,
      timeZone: "America/Los_Angeles",
      publishTime: "23:00",
    },
  ])(
    "counts an unqueued weekly draft saved outside January as a January slot in $timeZone",
    async ({ week, planned, weekday, timeZone, publishTime }) => {
      sources.content = rows({
        ...emptyAsset,
        autoScheduledFor: "week:" + week,
        autoSchedulerPlannedAt: planned,
      });
      expect(await read({ ...input, weekdays: [weekday], timeZone, publishTime })).toEqual({
        ...demand,
        projectMissing: 4,
        totalMissing: 4,
        balance: { status: "verified", remaining: 6, after: 2, shortfall: 0 },
      });
      const content = reads.find((r) => r.filters.collection === "content");
      expect(content?.projection).toContain(
        "and(data->>autoSchedulerPlannedAt.gte.2026-12-29,data->>autoSchedulerPlannedAt.lt.2027-02-04)",
      );
    },
  );

  it("previews creation alongside saved projects and measures only the remaining balance", async () => {
    sources.ai_usage = rows({ used: planCap - 20 });
    expect(await read({ ...input, projectId: null })).toEqual({
      ...demand,
      totalMissing: 12,
      balance: { status: "verified", remaining: 20, after: 8, shortfall: 0 },
    });
  });

  it.each(["weekly", "paused"])("respects the selected %s engine", async (engine) => {
    sources.controls = rows({ projectId: "selected", engine });
    expect(await read()).toEqual({ status: engine });
    expect(admin.from.mock.calls).toEqual([["workspace_entities"]]);
  });

  it.each([
    { weekdays: [] },
    { weekdays: [1, 1] },
    { weekdays: [1, 8] },
    { weekdays: "bad" },
    { publishTime: "25:00" },
    { publishTime: "bad" },
    { timeZone: "" },
    { timeZone: "+02:00" },
    { mode: "automatic" },
  ])("refuses a monthly account projection based on malformed defaults %j", async (invalid) => {
    sources.projects = rows(project("selected"), { ...project("sibling"), ...invalid });
    expect(await read()).toEqual(unavailable);
    expect(admin.from.mock.calls).toEqual([["workspace_entities"]]);
  });

  it("previews a valid repair while ignoring invalid disabled and nonmonthly schedules", async () => {
    const bad = { weekdays: [], publishTime: "invalid", timeZone: "not/a-zone" };
    sources.projects = rows(
      { ...project("selected"), ...bad },
      { ...project("paused"), ...bad },
      { ...project("weekly"), ...bad },
      { ...project("off", false), ...bad },
      project("sibling"),
    );
    sources.controls = rows(
      { projectId: "paused", engine: "paused" },
      { projectId: "weekly", engine: "weekly" },
    );
    expect(await read()).toMatchObject({ ...demand, totalMissing: 12 });
  });

  it("distinguishes a missing projection column from a legacy null", async () => {
    const { weekdays: _missing, ...partial } = project("sibling");
    sources.projects = rows(project("selected"), partial);
    expect(await read()).toEqual(unavailable);
    expect(admin.from.mock.calls).toEqual([["workspace_entities"]]);
  });

  it.each(["projects", "content", "scheduled_publishes"])(
    "rejects missing or truncated %s counts",
    async (table) => {
      const count = sources[table].count!;
      sources[table].count = count + 1;
      expect(await read()).toEqual(unavailable);
      sources[table].count = null;
      expect(await read()).toEqual(unavailable);
    },
  );

  it.each(["projects", "content", "scheduled_publishes", "controls"])(
    "does not reuse a prior forecast after %s fails",
    async (table) => {
      expect(await read()).toMatchObject(demand);
      sources[table].error = { message: "private detail" };
      expect(await read()).toEqual(unavailable);
    },
  );

  it.each([
    ["projects", rows(project("different"))],
    ["projects", rows({ ...project("selected"), summaryEmail: "unexpected" })],
    ["content", rows({ ...emptyAsset, markdown: "unexpected" })],
    ["projects", rows({ ...project("selected"), entity_id: "different" })],
    ["projects", rows(project("selected"), project("selected"))],
    ["projects", rows(project("selected"), { ...project("sibling"), timeZone: "Unknown/Invalid" })],
    [
      "controls",
      rows(
        { projectId: "selected", engine: "monthly" },
        { projectId: "selected", engine: "paused" },
      ),
    ],
    [
      "content",
      rows({
        ...emptyAsset,
        autoScheduledFor: "2027-01",
        autoSchedulerPlannedAt: "not-an-instant",
      }),
    ],
    [
      "scheduled_publishes",
      rows({ project_id: "selected", status: "pending", publish_at: "invalid" }),
    ],
  ] as const)("fails closed on ambiguous or malformed %s rows %#", async (key, response) => {
    sources[key] = response;
    expect(await read()).toEqual(unavailable);
  });

  it("rejects a complete but oversized project or scheduling source", async () => {
    sources.projects = rows(
      project("selected"),
      ...Array.from({ length: 100 }, (_, i) => project("off" + i, false)),
    );
    expect(await read()).toEqual(unavailable);
    sources.projects = rows(project("selected"));
    sources.content = rows(...Array(1001).fill({ ...emptyAsset, autoScheduledFor: "2026-12" }));
    expect(await read()).toEqual(unavailable);
    sources.content = rows();
    sources.scheduled_publishes = rows(
      ...Array(1001).fill({ project_id: "selected", status: "pending", publish_at: slot("05") }),
    );
    expect(await read()).toEqual(unavailable);
  });

  it("aborts stalled controls and starts no further reads on a late reply", async () => {
    vi.useFakeTimers();
    try {
      let release!: (response: Response) => void;
      sources.controls.pending = new Promise((resolve) => {
        release = resolve;
      });
      const attempt = read();
      await vi.advanceTimersByTimeAsync(9000);
      expect(await attempt).toEqual(unavailable);
      expect(reads.find((r) => r.table === "controls")?.signal?.aborted).toBe(true);
      release(rows());
      await vi.advanceTimersByTimeAsync(0);
      expect(admin.from.mock.calls).toEqual([["workspace_entities"]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses the owner multiplier only from the verified role lookup", async () => {
    sources.user_roles = rows({ role: "owner" });
    sources.ai_usage = rows({ used: capFor("pro", "contentGeneration", true) - 9 });
    expect(await read()).toEqual({
      ...demand,
      balance: { status: "verified", remaining: 9, after: 1, shortfall: 0 },
    });
  });

  it.each(["entitlements", "user_roles", "ai_usage"])(
    "keeps demand but marks quota unknown on a failed %s read",
    async (key) => {
      sources[key].error = { message: "private detail" };
      expect(await read()).toEqual({ ...demand, balance: { status: "unknown" } });
    },
  );
});

it("scopes projected data to the planned month with offset padding and aborts all reads", async () => {
  expect(await read()).toMatchObject(demand);
  expect(reads.find((r) => r.filters.collection === "content")?.projection).toBe(
    "data->>autoScheduledFor.eq.2027-01,and(data->>autoSchedulerPlannedAt.gte.2026-12-29,data->>autoSchedulerPlannedAt.lt.2027-02-04),and(data->>scheduledPublishAt.gte.2026-12-29,data->>scheduledPublishAt.lt.2027-02-04)",
  );
  expect(reads.find((r) => r.table === "scheduled_publishes")?.projection).toBe(
    "and(publish_at.gte.2026-12-29,publish_at.lt.2027-02-04)",
  );
  expect(reads).toHaveLength(7);
  for (const entry of reads) {
    expect(entry.signal?.aborted).toBe(true);
    expect(entry.retry).toBe(false);
  }
});
it("applies the scheduler's defaults to a saved legacy cadence without a publication time", async () => {
  sources.projects = rows(project("selected"), {
    ...project("sibling"),
    weekdays: null,
    publishTime: null,
    timeZone: null,
    mode: null,
  });
  expect(await read()).toMatchObject({ ...demand, totalMissing: 16 });
});
