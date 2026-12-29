import { beforeEach, expect, it, vi } from "vitest";
import { ownerOperations, summarizeBudget, checkoutCoverage } from "./operations-monitor.server";
import { stripeLifecycleConfig } from "./stripe-lifecycle.server";
const mocks = vi.hoisted(() => ({ role: vi.fn(), from: vi.fn() }));
vi.mock("./ai-usage.server", () => ({ resolveOwnerResult: mocks.role }));
vi.mock("@/integrations/supabase/client.server", () => ({ supabaseAdmin: { from: mocks.from } }));
beforeEach(() => {
  vi.clearAllMocks();
});
const budget = {
  cap_microusd: 50000000,
  spent_microusd: 0,
  reserved_microusd: 8100000,
  paused: false,
};
it("separates provider cost from open reservations and warns before exhaustion", () => {
  expect(summarizeBudget(budget)).toMatchObject({
    spent: 0,
    reserved: 8100000,
    remaining: 41900000,
    warning: false,
  });
  expect(summarizeBudget({ ...budget, spent_microusd: 31900000 })?.warning).toBe(true);
  expect(summarizeBudget({ ...budget, spent_microusd: 50000000 })).toMatchObject({
    remaining: 0,
    warning: true,
  });
  expect(summarizeBudget({ ...budget, paused: true })?.warning).toBe(true);
  expect(summarizeBudget({ ...budget, cap_microusd: 51000000 })?.warning).toBe(true);
  expect(summarizeBudget({ ...budget, reserved_microusd: -1 })).toBeNull();
  expect(summarizeBudget(null)).toBeNull();
});
it("denies nonowners and uncertain roles before reading the ledger", async () => {
  for (const r of [{ ok: false }, { ok: true, isOwner: false }]) {
    mocks.role.mockResolvedValue(r);
    expect(await ownerOperations("ordinary")).toBeNull();
  }
  expect(mocks.from).not.toHaveBeenCalled();
});
it("counts only configured monthly mappings and never exposes Stripe identifiers", () => {
  const config = stripeLifecycleConfig({});
  expect(checkoutCoverage(config)).toEqual({ ready: false, mapped: 0, total: 20 });
  const registry = config.registries.live;
  if (!registry.ok) throw Error("invalid fixture");
  config.registries.live = {
    ok: true,
    registry: new Map([
      [
        "record",
        {
          planId: "growth",
          kind: "base",
          currency: "sek",
          priceId: "private",
          productId: "private",
          interval: "month",
          intervalCount: 1,
        },
      ],
    ]),
  };
  expect(checkoutCoverage(config)).toEqual({ ready: false, mapped: 1, total: 20 });
});
it("queries the UTC period and returns only aggregate fields, with unavailable data clearly missing", async () => {
  mocks.role.mockResolvedValue({ ok: true, isOwner: true });
  const db = {
    select: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    maybeSingle: vi.fn().mockResolvedValue({ data: { ...budget, private: "private" } }),
    count: 17,
    error: null as string | null,
  };
  mocks.from.mockReturnValue(db);
  const result = await ownerOperations("owner");
  expect(result).toMatchObject({ unconfirmed: 17, summary: { reserved: 8100000, spent: 0 } });
  expect(JSON.stringify(result)).not.toContain("private");
  expect(db.eq).toHaveBeenCalledWith("scope", "global");
  expect(db.eq).toHaveBeenCalledWith("state", "unknown");
  expect(db.eq).toHaveBeenCalledWith("period", new Date().toISOString().slice(0, 7));
  expect(db.select).toHaveBeenCalledWith("state", { count: "exact", head: true });
  expect(result?.coverage).toBeNull();
  db.error = "offline";
  db.maybeSingle.mockResolvedValue({ error: "offline", data: null });
  expect(await ownerOperations("owner")).toMatchObject({ summary: null, unconfirmed: null });
});

it("reports matches only from a complete month and keeps individual references on the server", async () => {
  mocks.role.mockResolvedValue({ ok: true, isOwner: true });
  const row = {
    state: "unknown",
    outcome: "succeeded",
    provider: "openai",
    model: "gpt-5.6-terra",
    created_at: new Date().toISOString(),
    input_tokens: 82,
    output_tokens: 3,
    provider_request_id: "private_ref",
    reserved_microusd: 500000,
    actual_microusd: null,
  };
  const receipts = { data: [row], count: 1, error: null };
  const unknown = { count: 1, error: null };
  const single = { data: { ...budget, reserved_microusd: 500000 } };
  mocks.from.mockImplementation(() => ({
    select: (cols: string) => {
      if (cols.startsWith("cap_"))
        return { eq: () => ({ eq: () => ({ maybeSingle: () => single }) }) };
      if (cols === "state") return { eq: () => ({ eq: () => unknown }) };
      expect(cols).not.toMatch(/user_id|job_id|prompt/);
      return { eq: () => receipts };
    },
  }));
  const result = await ownerOperations("owner");
  expect(result?.coverage).toMatchObject({ matched: 1, balanced: true, unknown: 1 });
  expect(JSON.stringify(result)).not.toContain("private_ref");
  unknown.count = 2;
  expect((await ownerOperations("owner"))?.coverage).toBeNull();
  unknown.count = 1;
  receipts.count = 2;
  expect((await ownerOperations("owner"))?.coverage).toBeNull();
});

function taskFixture() {
  mocks.role.mockResolvedValue({ ok: true, isOwner: true });
  const row = {
    created_at: new Date().toISOString(),
    provider: "openai",
    model: "gpt-5.6-terra",
    operation: "generateContentCore",
    input_tokens: 15,
    output_tokens: 8,
    provider_request_id: "private_ref",
    state: "unknown",
    outcome: "succeeded",
    reserved_microusd: 500000,
    actual_microusd: null,
  };
  const receipts = {
    count: 6,
    data: [
      row,
      {
        ...row,
        operation: "generateContentAssetFn",
        state: "settled",
        outcome: "failed",
        actual_microusd: 937,
      },
      { ...row, outcome: "uncertain" },
      { ...row, state: "reserved", outcome: null, provider_request_id: null },
      { ...row, operation: "generateArticleImageCore", state: "settled", actual_microusd: 0 },
      { ...row, operation: "private@example.org", outcome: "failed" },
    ],
    error: null as string | null,
  };
  const unknown = { count: 3, error: null as string | null };
  const single = {
    data: { ...budget, spent_microusd: 937, reserved_microusd: 2_000_000 },
    error: null as string | null,
  };
  mocks.from.mockImplementation(() => ({
    select: (cols: string, opts: object) => {
      if (cols.startsWith("cap_"))
        return { eq: () => ({ eq: () => ({ maybeSingle: () => single }) }) };
      if (cols === "state") return { eq: () => ({ eq: () => unknown }) };
      expect(opts).toEqual({ count: "exact" });
      expect(cols.split(",")).toContain("operation");
      expect(cols.split(",")).not.toContain("request_id");
      expect(cols).not.toMatch(/user_id|job_id|prompt|cost_source/);
      return { eq: () => receipts };
    },
  }));
  return { receipts, unknown, single };
}

it("separates recorded outcomes from prices and checks both balances in integer microdollars", async () => {
  taskFixture();
  const result = await ownerOperations("owner");
  expect(mocks.from).toHaveBeenCalledTimes(3);
  expect(result?.tasks).toEqual([
    {
      category: "drafts",
      attempts: 4,
      succeeded: 1,
      failed: 1,
      uncertain: 1,
      pending: 1,
      settled: 1,
      unknown: 2,
      spent: 937,
      reserved: 1_500_000,
    },
    {
      category: "images",
      attempts: 1,
      succeeded: 1,
      failed: 0,
      uncertain: 0,
      pending: 0,
      settled: 1,
      unknown: 0,
      spent: 0,
      reserved: 0,
    },
    {
      category: "other",
      attempts: 1,
      succeeded: 0,
      failed: 1,
      uncertain: 0,
      pending: 0,
      settled: 0,
      unknown: 1,
      spent: null,
      reserved: 500_000,
    },
  ]);
  expect(result?.coverage).toMatchObject({ balanced: true, requests: 6, succeeded: 2, unknown: 3 });
  expect(JSON.stringify(result)).not.toMatch(
    /private|generateContentCore|generateArticleImageCore/,
  );
});

it.each([
  ["scanWebsiteCore", "website"],
  ["generateAuditFn", "website"],
  ["generateAiVisibilityFn", "visibility"],
  ["generateCalendarFn", "planning"],
  ["improveContentDraftFn", "editing"],
  ["generateBacklinksFn", "research"],
  ["backlink_monitoring", "research"],
  ["backlink_details", "research"],
  ["backlink_monitoring.retry", "other"],
  ["backlink_details_extra", "other"],
  ["miloConversationRoute", "assistant"],
  ["__proto__", "other"],
  ["toString", "other"],
])("only returns the public category for %s", async (operation, category) => {
  const { receipts } = taskFixture();
  receipts.data.at(-1)!.operation = operation;
  const tasks = (await ownerOperations("owner"))?.tasks;
  expect(tasks).toContainEqual(
    expect.objectContaining({ category, failed: 1, spent: null, reserved: 500_000 }),
  );
  expect(JSON.stringify(tasks)).not.toContain(operation);
});

it("keeps settled backlink charges and open reservations separate within research", async () => {
  const { receipts } = taskFixture();
  Object.assign(receipts.data[1]!, {
    provider: "dataforseo",
    operation: "backlink_details",
    model: "backlinks-live",
    outcome: "succeeded",
    input_tokens: null,
    output_tokens: null,
  });
  Object.assign(receipts.data.at(-1)!, {
    provider: "dataforseo",
    operation: "backlink_monitoring",
    model: "backlinks-timeseries-new-lost-summary",
    input_tokens: null,
    output_tokens: null,
  });
  const result = await ownerOperations("owner");
  expect(result?.tasks).toContainEqual(
    expect.objectContaining({
      category: "research",
      attempts: 2,
      settled: 1,
      unknown: 1,
      spent: 937,
      reserved: 500000,
    }),
  );
  expect(JSON.stringify(result)).not.toMatch(/backlink_|backlinks-|private_ref/);
});

it("uses server timestamps for the cutoff without exposing them or changing the totals", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(new Date("2026-03-04T18:00Z"));
    const { receipts, single, unknown } = taskFixture();
    const row = receipts.data[0]!;
    receipts.data = [row];
    receipts.count = unknown.count = 1;
    single.data.spent_microusd = 0;
    single.data.reserved_microusd = row.reserved_microusd;
    row.created_at = "2026-03-04T12:14:58.123456Z";
    vi.stubEnv(
      "MILO_OPENAI_COST_REVIEW",
      JSON.stringify({
        currency: "USD",
        asOf: "2026-03-04T12:15Z",
        calls: 1,
        cents: 3,
        groups: [{ day: "2026-03-04", model: row.model, calls: 1, input: 15, output: 8, cents: 3 }],
      }),
    );
    const before = await ownerOperations("owner");
    expect(before?.statement).toMatchObject({ cents: 3, requests: 1, reserved: 500000 });
    expect(JSON.stringify(before)).not.toMatch(/private_ref|12:14:58|created_at/);
    row.created_at = "2026-03-04T12:16:00Z";
    expect(await ownerOperations("owner")).toEqual({ ...before, statement: null });
  } finally {
    vi.unstubAllEnvs();
    vi.useRealTimers();
  }
});

it("keeps a fully checked empty month distinct from a missing month", async () => {
  const { receipts, unknown, single } = taskFixture();
  receipts.data = [];
  receipts.count = unknown.count = 0;
  single.data.spent_microusd = single.data.reserved_microusd = 0;
  expect((await ownerOperations("owner"))?.tasks).toEqual([]);
  single.error = "offline";
  expect((await ownerOperations("owner"))?.tasks).toBeNull();
});

it.each([
  ["truncated", ({ receipts }) => receipts.count++],
  ["unknown count drift", ({ unknown }) => unknown.count++],
  ["failed count", ({ unknown }) => (unknown.error = "offline")],
  ["failed receipts", ({ receipts }) => (receipts.error = "offline")],
  ["missing budget", ({ single }) => (single.error = "offline")],
  [
    "cent-equivalent but unequal balances",
    ({ single }) => {
      single.data.spent_microusd--;
      single.data.reserved_microusd++;
    },
  ],
  ["missing operation", ({ receipts }) => (receipts.data[0].operation = "  ")],
  ["invalid operation", ({ receipts }) => (receipts.data[0].operation = "a".repeat(81))],
  ["unknown outcome", ({ receipts }) => (receipts.data[0].outcome = "paused")],
  ["missing amount on settled row", ({ receipts }) => (receipts.data[0].state = "settled")],
  [
    "unsafe number",
    ({ receipts }) => (receipts.data[0].reserved_microusd = Number.MAX_SAFE_INTEGER),
  ],
] satisfies [string, (fixture: ReturnType<typeof taskFixture>) => unknown][])(
  "hides the breakdown with %s",
  async (_, tamper) => {
    tamper(taskFixture());
    expect((await ownerOperations("owner"))?.tasks).toBeNull();
  },
);

it("counts a retry marker once in website checks and exposes only its exact subset", async () => {
  const { receipts } = taskFixture();
  receipts.data.forEach((row, i) => {
    row.operation =
      i === 0 ? "generateAuditFn" : i === 4 ? "scanWebsiteCore" : "generateAuditFn.retry";
  });
  const out = await ownerOperations("owner");
  expect(out?.tasks).toHaveLength(1);
  expect(out?.tasks?.[0]).toMatchObject({
    category: "website",
    attempts: 6,
    failed: 2,
    settled: 2,
    reserved: 2_000_000,
    spent: 937,
    auditRetries: { attempts: 4, settled: 1, spent: 937, reserved: 1_500_000 },
  });
  expect(out?.coverage).toMatchObject({ balanced: true, requests: 6 });
  expect(JSON.stringify(out)).not.toMatch(/generateAuditFn|private_ref/);
});
it("keeps a marked retry with no verified amount apart from one with confirmed zero", async () => {
  const { receipts } = taskFixture();
  receipts.data[0].operation = "generateAuditFn.retry";
  const task = async () =>
    (await ownerOperations("owner"))?.tasks?.find((t) => t.category === "website");
  expect((await task())?.auditRetries).toEqual({
    attempts: 1,
    settled: 0,
    spent: null,
    reserved: 500000,
  });
  receipts.data[4].operation = "generateAuditFn.retry";
  expect((await task())?.auditRetries).toEqual({
    attempts: 2,
    settled: 1,
    spent: 0,
    reserved: 500000,
  });
  receipts.count++;
  expect((await ownerOperations("owner"))?.tasks).toBeNull();
});
it("never guesses retries from ordinary checks, similar labels or repeated references", async () => {
  const { receipts } = taskFixture();
  receipts.data.forEach((row, i) => {
    row.operation = i === 0 ? "generateAuditFn.retry-extra" : "generateAuditFn";
  });
  const tasks = (await ownerOperations("owner"))?.tasks;
  expect(tasks?.map((t) => [t.category, t.attempts])).toEqual([
    ["website", 5],
    ["other", 1],
  ]);
  expect(tasks?.some((t) => t.auditRetries)).toBe(false);
});
