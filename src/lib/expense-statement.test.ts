import { it, expect } from "vitest";
import { compareStatement } from "./expense-statement.server";

const row = {
  day: "2026-03-01",
  provider: "openai",
  model: "model-a",
  requests: 2,
  matched: 2,
  succeeded: 2,
  tokensComplete: true,
  inputTokens: 234,
  outputTokens: 24,
  reserved: 1000000,
  spent: 0,
};
const coverage = { days: [row], balanced: true, unknown: 2, requests: 2, succeeded: 2, matched: 2 };
const group = { day: row.day, model: row.model, calls: 2, input: 234, output: 24, cents: 3 };
const report = { currency: "USD", asOf: "2026-03-04T12:15Z", calls: 2, cents: 3, groups: [group] };
const now = new Date("2026-03-04T12:30Z");
function check(doc: unknown, ledger = coverage) {
  return compareStatement(JSON.stringify(doc), "2026-03", ledger, now);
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
  expect(compareStatement(undefined, "2026-03", coverage, now)).toBeNull();
  expect(compareStatement("{", "2026-03", coverage, now)).toBeNull();
  expect(compareStatement(JSON.stringify(report), "2026-03", null, now)).toBeNull();
  expect(check(report, { ...coverage, balanced: false })).toBeNull();
  expect(check(report, { ...coverage, days: [{ ...row, matched: 1 }] })).toBeNull();
  expect(check(report, { ...coverage, days: [{ ...row, tokensComplete: false }] })).toBeNull();
  expect(check(report, { ...coverage, days: [row, { ...row, day: "2026-03-02" }] })).toBeNull();
});
it("excludes later activity from the earlier statement", () => {
  const later = { ...coverage, days: [row, { ...row, day: "2026-03-05" }], requests: 4 };
  expect(check(report, later)?.requests).toBe(2);
});
