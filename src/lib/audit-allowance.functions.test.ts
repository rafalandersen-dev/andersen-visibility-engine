import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AI_USAGE_LOOKUP_TIMEOUT_MS, capFor } from "./ai-usage.server";
import { auditAllowanceReceipt } from "./audit-allowance.contract";
import { getAuditAllowanceFn } from "./audit-allowance.functions";
import { readAuditAllowance } from "./audit-allowance.server";

const mocks = vi.hoisted(() => ({
  from: vi.fn(),
  header: vi.fn(),
  middleware: vi.fn(),
  auth: vi.fn(),
}));
vi.mock("@/integrations/supabase/client.server", () => ({ supabaseAdmin: { from: mocks.from } }));
vi.mock("@/integrations/supabase/auth-middleware", () => ({ requireSupabaseAuth: mocks.auth }));
vi.mock("@tanstack/react-start/server", () => ({ setResponseHeader: mocks.header }));
vi.mock("@tanstack/react-start", () => ({
  createServerFn: (opts: unknown) => ({
    middleware: (layers: unknown[]) => {
      mocks.middleware(opts, layers);
      return {
        validator: (parse: (i: unknown) => unknown) => ({
          handler:
            (run: (args: unknown) => unknown) =>
            async ({ data, context }: { data: unknown; context: unknown }) =>
              run({ data: parse(data), context }),
        }),
      };
    },
  }),
}));

const user = "00000000-0000-4000-8000-000000000001";
const other = "00000000-0000-4000-8000-000000000002";
const data = { expectedUserId: user };
const claims = { sub: user, is_anonymous: false };
const context = { userId: user, claims };
const call = getAuditAllowanceFn as unknown as (args: unknown) => Promise<unknown>;
const unavailable = { status: "unavailable" };
const verified = {
  status: "verified",
  usagePeriod: "2026-12",
  cap: capFor("growth", "audit"),
  used: 3,
  remaining: capFor("growth", "audit") - 3,
  enforced: true,
};
const paid = { plan_id: "growth", status: "active", current_period_end: "2027-01-15T12:00:00Z" };
const rows = (...data: unknown[]) => ({ data, error: null });
let sources: Record<string, unknown>;
let requests: {
  table: string;
  columns?: string;
  filters: Record<string, unknown>;
  limit?: number;
}[];
let signals: AbortSignal[];

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2027-01-01T00:30:00+01:00"));
  vi.stubEnv("AI_METERING_ENFORCED", "true");
  mocks.header.mockClear();
  sources = { entitlements: rows(paid), ai_usage: rows({ used: 3 }), user_roles: rows() };
  requests = [];
  signals = [];
  // Implement only the read methods, so any attempted write fails the test.
  mocks.from.mockReset().mockImplementation((table: string) => {
    const req: (typeof requests)[number] = { table, filters: {} };
    requests.push(req);
    const q = {
      select(columns: string) {
        req.columns = columns;
        return q;
      },
      eq(column: string, value: unknown) {
        req.filters[column] = value;
        return q;
      },
      limit(n: number) {
        req.limit = n;
        return q;
      },
      abortSignal(signal: AbortSignal) {
        signals.push(signal);
        return q;
      },
      retry(on: boolean) {
        if (on !== false) throw new Error("unexpected retry");
        return Promise.resolve(sources[table]);
      },
    };
    return q;
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

it("binds the audit counter to the authenticated account and UTC month on each read", async () => {
  expect(mocks.middleware).toHaveBeenCalledWith({ method: "POST" }, [mocks.auth]);
  expect(await call({ data, context })).toEqual(verified);
  expect(mocks.header).toHaveBeenCalledWith("Cache-Control", "private, no-store");
  expect(requests).toEqual([
    {
      table: "entitlements",
      columns: "plan_id,status,current_period_end",
      filters: { user_id: user },
      limit: 2,
    },
    { table: "user_roles", columns: "role", filters: { user_id: user, role: "owner" }, limit: 2 },
    {
      table: "ai_usage",
      columns: "used",
      filters: { user_id: user, period: "2026-12", bucket: "audit" },
      limit: 2,
    },
  ]);
  sources.ai_usage = rows({ used: 4 });
  expect(await call({ data, context })).toEqual({
    ...verified,
    used: 4,
    remaining: verified.cap - 4,
  });
  expect(requests).toHaveLength(6);
});

it.each([
  { context, data: { expectedUserId: other } },
  { context: { ...context, claims: { ...claims, sub: other } }, data },
  { context: { ...context, claims: { ...claims, is_anonymous: true } }, data },
])("rejects a changed or anonymous session before reading any table %#", async (args) => {
  expect(await call(args)).toEqual(unavailable);
  expect(mocks.from).not.toHaveBeenCalled();
  expect(mocks.header).toHaveBeenCalledWith("Cache-Control", "private, no-store");
});

it.each(["period", "plan", "userId", "bucket", "enforced", "isOwner", "cap"])(
  "rejects caller-provided %s",
  async (key) => {
    await expect(call({ data: { ...data, [key]: "forged" }, context })).rejects.toThrow();
    expect(mocks.from).not.toHaveBeenCalled();
  },
);

it("applies a verified owner ceiling and distinguishes record-only usage beyond it", async () => {
  const cap = capFor("growth", "audit", true);
  vi.stubEnv("AI_METERING_ENFORCED", "false");
  sources.user_roles = rows({ role: "owner" });
  sources.ai_usage = rows({ used: cap + 1 });
  expect(await readAuditAllowance(user)).toEqual({
    ...verified,
    enforced: false,
    cap,
    used: cap + 1,
    remaining: 0,
  });
});

it("distinguishes no rows from lookup failure and refreshes across expiry and UTC renewal", async () => {
  const cap = capFor("freePreview", "audit");
  sources.entitlements = rows();
  sources.ai_usage = rows();
  expect(await readAuditAllowance(user)).toEqual({ ...verified, cap, used: 0, remaining: cap });
  sources.entitlements = rows({ ...paid, current_period_end: "2027-01-01T00:00:00Z" });
  sources.ai_usage = rows({ used: verified.cap });
  expect(await readAuditAllowance(user)).toEqual({ ...verified, used: verified.cap, remaining: 0 });
  vi.setSystemTime(new Date("2027-01-01T00:00:00Z"));
  sources.ai_usage = rows();
  expect(await readAuditAllowance(user)).toEqual({
    ...verified,
    usagePeriod: "2027-01",
    cap,
    used: 0,
    remaining: cap,
  });
  expect(requests.at(-1)?.filters.period).toBe("2027-01");
});

it.each(["entitlements", "user_roles", "ai_usage"])(
  "withholds an uncertain %s snapshot",
  async (table) => {
    sources[table] = { data: [], error: { message: "private" } };
    expect(await readAuditAllowance(user)).toEqual(unavailable);
    sources[table] = { data: [] };
    expect(await readAuditAllowance(user)).toEqual(unavailable);
  },
);

it("rejects malformed counts, duplicate roles, unknown plans and transport failures", async () => {
  sources.ai_usage = rows({ used: "0" });
  expect(await readAuditAllowance(user)).toEqual(unavailable);
  sources.ai_usage = rows();
  sources.user_roles = rows({ role: "owner" }, { role: "owner" });
  expect(await readAuditAllowance(user)).toEqual(unavailable);
  sources.user_roles = rows();
  sources.entitlements = rows({ ...paid, plan_id: "invented" });
  expect(await readAuditAllowance(user)).toEqual(unavailable);
  mocks.from.mockImplementationOnce(() => {
    throw new Error("private");
  });
  expect(await readAuditAllowance(user)).toEqual(unavailable);
});

it("bounds a stalled lookup, aborts all queries and never retries", async () => {
  sources.ai_usage = new Promise(() => {});
  const result = readAuditAllowance(user);
  await vi.advanceTimersByTimeAsync(AI_USAGE_LOOKUP_TIMEOUT_MS);
  expect(await result).toEqual(unavailable);
  expect(signals).toHaveLength(3);
  expect(signals.every((s) => s.aborted)).toBe(true);
  expect(mocks.from).toHaveBeenCalledTimes(3);
  expect(vi.getTimerCount()).toBe(0);
});

it("withholds a snapshot crossing into a new UTC month", async () => {
  const result = readAuditAllowance(user);
  vi.setSystemTime(new Date("2027-01-01T00:00:00Z"));
  expect(await result).toEqual(unavailable);
});

it("accepts only internally consistent allowance receipts with public fields", () => {
  expect(auditAllowanceReceipt.safeParse({ ...verified, cap: -1, remaining: -1 }).success).toBe(
    true,
  );
  for (const patch of [
    { remaining: -1 },
    { cap: -1 },
    { used: 1.5 },
    { remaining: 0 },
    { used: -1 },
    { usagePeriod: "2026-13" },
    { enforced: "true" },
    { cost: 1 },
    { userId: user },
  ])
    expect(auditAllowanceReceipt.safeParse({ ...verified, ...patch }).success).toBe(false);
});
