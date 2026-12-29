import { it, expect } from "vitest";
import { compareStatement } from "./expense-statement.server";

const row = {
  day: "2026-03-01",
  provider: "openai",
  model: "model-a",
  settled: 0,
  requests: 2,
  matched: 2,
  succeeded: 2,
  tokensComplete: true,
  inputTokens: 234,
  outputTokens: 24,
  reserved: 1000000,
  spent: 0,
};
const coverage = {
  settled: 0,
  days: [row],
  balanced: true,
  unknown: 2,
  requests: 2,
  succeeded: 2,
  matched: 2,
};
const group = { day: row.day, model: row.model, calls: 2, input: 234, output: 24, cents: 3 };
const report = { currency: "USD", asOf: "2026-03-04T12:15Z", calls: 2, cents: 3, groups: [group] };
const now = new Date("2026-03-04T12:30Z");
const receipt = { provider: row.provider, model: row.model, created_at: "2026-03-01T06:35:12Z" };
const rows = [receipt, { ...receipt, created_at: "2026-03-01T07:00:00Z" }];
function check(doc: unknown, ledger = coverage, timings: typeof rows | null = rows) {
  return compareStatement(JSON.stringify(doc), "2026-03", ledger, timings, now);
}
it("reports an aggregate once without changing reserves or leaking extra fields", () => {
  const before = JSON.stringify(coverage);
  const r = check({ ...report, private: "hide", groups: [{ ...group, private: "hide" }] });
  expect(r).toEqual({
    asOf: "2026-03-04T12:15",
    requests: 2,
    cents: 3,
    reserved: 1000000,
    groups: [{ day: row.day, model: row.model, cents: 3 }],
  });
  expect(JSON.stringify(coverage)).toBe(before);
});
it.each([
  { currency: "EUR" },
  { calls: 3 },
  { cents: 4 },
  { asOf: "2026-02-28T12:15Z" },
  { asOf: "2026-03-04T12:31Z" },
  { groups: [] },
  { groups: [group, group], calls: 4, cents: 6 },
  { groups: [{ ...group, cents: -1 }], cents: -1 },
  { groups: [{ ...group, input: 235 }] },
  { groups: [{ ...group, output: 25 }] },
  { groups: [{ ...group, model: "other" }] },
  { groups: [{ ...group, day: "2026-03-02" }] },
  { groups: [{ ...group, calls: 3 }] },
])("hides inconsistent or stale provider data %#", (patch) => {
  expect(check({ ...report, ...patch })).toBeNull();
});
it("rejects malformed, missing, duplicate or unbalanced evidence", () => {
  expect(compareStatement(undefined, "2026-03", coverage, rows, now)).toBeNull();
  expect(compareStatement("{", "2026-03", coverage, rows, now)).toBeNull();
  expect(compareStatement(JSON.stringify(report), "2026-03", null, rows, now)).toBeNull();
  expect(check(report, { ...coverage, balanced: false })).toBeNull();
  expect(check(report, { ...coverage, days: [{ ...row, matched: 1 }] })).toBeNull();
  expect(check(report, { ...coverage, days: [{ ...row, tokensComplete: false }] })).toBeNull();
  expect(check(report, { ...coverage, days: [row, { ...row, day: "2026-03-02" }] })).toBeNull();
});
it("excludes later activity from the earlier statement", () => {
  const later = { ...coverage, days: [row, { ...row, day: "2026-03-05" }], requests: 4 };
  const nextDay = rows.map((r) => ({ ...r, created_at: "2026-03-04T23:30:00-01:00" }));
  expect(check(report, later, [...rows, ...nextDay])?.requests).toBe(2);
});
const intraday = { ...report, asOf: "2026-03-01T12:15Z" };
it.each([
  "2026-03-01T12:14:59.999999Z",
  "2026-03-01T13:15:00.000000+01:00",
  "2026-03-02T00:15:00+12:00",
])("accepts proven timestamps up to and including the UTC cutoff %s", (created_at) => {
  expect(check(intraday, coverage, [receipt, { ...receipt, created_at }])?.requests).toBe(2);
});
it.each([
  "2026-03-01T12:15:00.000001Z",
  "2026-03-01T12:15:01Z",
  "2026-03-01T11:16:00-01:00",
  "2026-03-02T00:00:00+01:00",
  "2026-03-01T10:30:00",
  "2026-02-29T03:00:00Z",
  "",
])("withholds an otherwise matching statement for late or invalid timing %s", (created_at) => {
  expect(check(intraday, coverage, [receipt, { ...receipt, created_at }])).toBeNull();
});
it("requires complete timing proof for each reviewed day and model", () => {
  expect(check(report, coverage, null)).toBeNull();
  expect(check(report, coverage, [receipt])).toBeNull();
  expect(check(report, coverage, [receipt, { ...receipt, model: "model-b" }])).toBeNull();
  expect(check(report, coverage, [receipt, { ...receipt, provider: "dataforseo" }])).toBeNull();
});
it("keeps later activity from other providers outside OpenAI comparisons", () => {
  const other = { ...row, provider: "dataforseo", model: "other" };
  const mixed = { ...coverage, days: [row, other], requests: 4 };
  const unrelated = rows.map(() => ({
    provider: other.provider,
    model: other.model,
    created_at: "2026-03-01T16:00:00Z",
  }));
  expect(check(intraday, mixed, [...rows, ...unrelated])?.requests).toBe(2);
});
