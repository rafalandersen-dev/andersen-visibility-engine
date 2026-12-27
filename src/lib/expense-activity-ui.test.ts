import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { ExpenseActivity } from "../components/OwnerOperations";

vi.mock("@/lib/operations-monitor.functions", () => ({ getOwnerOperationsFn: vi.fn() }));
vi.mock("@/i18n", () => ({ useAppLanguage: () => "en" }));

const day = {
  day: "2026-12-01",
  provider: "openai",
  model: "gpt-5.6-terra",
  requests: 4,
  succeeded: 4,
  matched: 4,
  inputTokens: 12345,
  outputTokens: 42,
  tokensComplete: true,
  spent: 0,
  reserved: 2000000,
};
const coverage = {
  days: [day],
  requests: 4,
  matched: 4,
  succeeded: 4,
  balanced: true,
  unknown: 4,
};
const data = {
  statement: null,
  period: "2026-12",
  coverage,
  summary: null,
  unconfirmed: 4,
  checkout: { ready: true, mapped: 20, total: 20 },
};

it.each(["en", "pl", "sv", "da"] as const)(
  "shows dated usage and receipt coverage in %s",
  (lang) => {
    const html = renderToStaticMarkup(createElement(ExpenseActivity, { data, lang }));
    expect(html).toContain("2026-12-01");
    expect(html).toContain("4 / 4");
    expect(html).toContain("gpt-5.6-terra");
    expect(html).toContain(new Intl.NumberFormat(lang).format(12345));
    expect(html).not.toContain('role="alert"');
  },
);

it("flags a mismatch and hides incomplete token totals", () => {
  const html = renderToStaticMarkup(
    createElement(ExpenseActivity, {
      data: {
        ...data,
        coverage: { ...coverage, balanced: false, days: [{ ...day, tokensComplete: false }] },
      },
      lang: "en",
    }),
  );
  expect(html).toContain('role="alert"');
  expect(html).toContain("Data unavailable");
  expect(html).not.toContain("12,345");
});

it("never labels an unavailable query as balanced", () => {
  const html = renderToStaticMarkup(
    createElement(ExpenseActivity, {
      data: { ...data, coverage: null },
      lang: "en",
    }),
  );
  expect(html).toContain("unavailable");
  expect(html).not.toContain("agree");
});

it("distinguishes provider amounts from the current reservation", () => {
  const statement = {
    asOf: "2026-12-03T11:00",
    requests: 4,
    cents: 7,
    reserved: 2000000,
    groups: [{ day: day.day, model: day.model, cents: 7 }],
  };
  const html = renderToStaticMarkup(
    createElement(ExpenseActivity, {
      data: { ...data, statement },
      lang: "en",
    }),
  );
  expect(html).toContain("OpenAI reported spend");
  expect(html).toContain("$0.07");
  expect(html).toContain("$2.00");
  expect(html).toContain("rounded to cents");
});
