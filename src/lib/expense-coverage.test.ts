import { expect, it } from "vitest";
import { summarizeExpenseCoverage as summarize, type ExpenseCoverageRow } from "./expense-coverage";

const period = "2026-12";
const budget = { reserved: 500_000, spent: 0 };
const row: ExpenseCoverageRow = {
  state: "unknown",
  outcome: "succeeded",
  provider: "openai",
  model: "gpt-5.6-terra",
  created_at: "2026-12-01T04:05:06.123456+00:00",
  provider_request_id: "private_receipt",
  input_tokens: 1,
  output_tokens: 2,
  reserved_microusd: 500_000,
  actual_microusd: null,
};

it("reconciles usage by UTC day and model without assigning any invoice cost", () => {
  // Synthetic receipts span two UTC days and two model families.
  const rows = [
    {
      ...row,
      model: "gpt-image-2-2026-04-21",
      created_at: "2026-12-26T00:30:00+01:00",
      input_tokens: 45,
      output_tokens: 220,
      reserved_microusd: 100_000,
    },
    ...Array.from({ length: 16 }, (_, i) => ({
      ...row,
      provider_request_id: "private_" + i,
      created_at: i < 4 ? row.created_at : "2026-12-25T01:02:03Z",
      input_tokens: i === 0 ? 100 : i === 4 ? 200 : 1,
      output_tokens: i === 0 ? 50 : i === 4 ? 60 : 1,
    })),
  ];
  const result = summarize(rows, 17, period, { spent: 0, reserved: 8_100_000 });
  expect(result).toEqual({
    balanced: true,
    requests: 17,
    succeeded: 17,
    matched: 17,
    unknown: 17,
    days: [
      {
        day: "2026-12-01",
        provider: row.provider,
        model: row.model,
        requests: 4,
        succeeded: 4,
        matched: 4,
        inputTokens: 103,
        tokensComplete: true,
        outputTokens: 53,
        reserved: 2_000_000,
        spent: 0,
      },
      {
        day: "2026-12-25",
        provider: row.provider,
        model: row.model,
        requests: 12,
        succeeded: 12,
        matched: 12,
        inputTokens: 211,
        tokensComplete: true,
        outputTokens: 71,
        reserved: 6_000_000,
        spent: 0,
      },
      {
        day: "2026-12-25",
        provider: row.provider,
        model: rows[0].model,
        requests: 1,
        succeeded: 1,
        matched: 1,
        inputTokens: 45,
        tokensComplete: true,
        outputTokens: 220,
        reserved: 100_000,
        spent: 0,
      },
    ],
  });
});

it("excludes both duplicates, failures and incomplete receipts from matched usage", () => {
  const rows = [
    row,
    { ...row, created_at: "2026-12-23T12:00:00Z" },
    { ...row, provider_request_id: "partial", input_tokens: null },
    { ...row, provider_request_id: null },
    { ...row, provider_request_id: "failure", outcome: "failed" },
    { ...row, provider_request_id: "timeout", outcome: "uncertain" },
    { ...row, provider_request_id: "unique", input_tokens: 0, output_tokens: 0 },
  ];
  expect(summarize(rows, 7, period, { spent: 0, reserved: 3_500_000 })).toMatchObject({
    requests: 7,
    succeeded: 5,
    matched: 1,
    days: [{ tokensComplete: false }, { tokensComplete: true }],
    balanced: true,
    unknown: 7,
  });
});

it("distinguishes explicit zero usage from missing usage", () => {
  const zero = { ...row, input_tokens: 0, output_tokens: 0 };
  expect(summarize([zero], 1, period, budget)?.days[0]).toMatchObject({
    tokensComplete: true,
    inputTokens: 0,
    outputTokens: 0,
    matched: 1,
  });
  const missing = { ...zero, output_tokens: null };
  expect(summarize([missing], 1, period, budget)?.days[0]).toMatchObject({
    tokensComplete: false,
    matched: 0,
  });
});

it("counts only actual charges for settled rows and verifies each balance independently", () => {
  const rows = [
    { ...row, state: "settled", actual_microusd: 27 },
    {
      ...row,
      state: "reserved",
      outcome: null,
      provider_request_id: null,
      input_tokens: null,
      output_tokens: null,
    },
  ];
  expect(summarize(rows, 2, period, { ...budget, spent: 27 })).toMatchObject({
    unknown: 0,
    matched: 1,
    balanced: true,
    days: [{ reserved: 500_000, spent: 27 }],
  });
  expect(summarize(rows, 2, period, { reserved: 500_027, spent: 0 })?.balanced).toBe(false);
  expect(summarize(rows, 2, period, budget)?.balanced).toBe(false);
  expect(
    summarize([{ ...row, state: "settled", actual_microusd: 0 }], 1, period, {
      spent: 0,
      reserved: 0,
    })?.balanced,
  ).toBe(true);
});

it("never includes arbitrary labels, reference IDs or unexpected fields", () => {
  const untrusted = {
    ...row,
    provider: "private",
    model: "private@example.org",
    prompt: "private",
  };
  const result = summarize([untrusted], 1, period, budget);
  expect(result?.days[0]).toMatchObject({ provider: "other", model: "other" });
  expect(JSON.stringify(result)).not.toContain("private");
});

it("distinguishes a complete empty period from incomplete or missing data", () => {
  expect(summarize([], 0, period, { spent: 0, reserved: 0 })).toMatchObject({
    balanced: true,
    days: [],
    requests: 0,
    unknown: 0,
  });
  expect(summarize(null, 0, period, budget)).toBeNull();
  expect(summarize([row], 2, period, budget)).toBeNull();
  expect(summarize([row], null, period, budget)).toBeNull();
  expect(summarize([], 0, "2026-13", budget)).toBeNull();
  expect(summarize([row], 1, period, null)).toBeNull();
  expect(summarize([row], 1, period, { ...budget, spent: NaN })).toBeNull();
  expect(
    summarize([{ ...row, input_tokens: Number.MAX_SAFE_INTEGER }, row], 2, period, budget),
  ).toBeNull();
});

it.each([
  { created_at: "2026-12-01T00:05:00+01:00" },
  { created_at: "2026-12-01T00:00:00" },
  { created_at: "2026-11-31T02:00:00Z" },
  { state: "pending" },
  { outcome: null },
  { reserved_microusd: -1 },
  { input_tokens: 1.5 },
  { output_tokens: Infinity },
  { state: "settled" },
  { actual_microusd: 0 },
  { provider: "" },
])("rejects malformed or out-of-period rows %j", (change) => {
  expect(summarize([{ ...row, ...change }], 1, period, budget)).toBeNull();
});
