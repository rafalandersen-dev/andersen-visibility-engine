import { taskLabels } from "@/i18n/operations-monitor";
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
  settled: 0,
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
  settled: 0,
  matched: 4,
  succeeded: 4,
  balanced: true,
  unknown: 4,
};
const data = {
  statement: null,
  tasks: null,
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

const statement = {
  asOf: "2026-12-03T11:00",
  requests: 4,
  cents: 7,
  reserved: 2000000,
  groups: [{ day: day.day, model: day.model, cents: 7 }],
};

it("distinguishes provider amounts from the current reservation", () => {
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

const noPrice = {
  category: "drafts" as const,
  attempts: 4,
  succeeded: 4,
  failed: 0,
  uncertain: 0,
  pending: 0,
  settled: 0,
  unknown: 4,
  spent: null,
  reserved: 2000000,
};
it.each([
  ["en", "AI usage by task", "Drafts", "None settled"],
  ["pl", "Użycie AI według zadań", "Wersje robocze", "Brak rozliczeń"],
  ["sv", "AI-användning per uppgift", "Utkast", "Inget avräknat"],
  ["da", "AI-forbrug pr. opgave", "Kladder", "Intet afregnet"],
] as const)(
  "renders a localized task disclosure with unsettled amounts in %s",
  (lang, title, group, unknown) => {
    const html = renderToStaticMarkup(
      createElement(ExpenseActivity, { data: { ...data, tasks: [noPrice] }, lang }),
    );
    const tasks = html.split("</details>")[0];
    expect(tasks).toContain("<summary");
    expect(tasks).toContain(title);
    expect(tasks).toContain(group);
    expect(tasks).toContain(unknown);
    expect(tasks).toContain(
      new Intl.NumberFormat(lang, { style: "currency", currency: "USD" }).format(2),
    );
    expect(tasks).not.toContain(
      new Intl.NumberFormat(lang, { style: "currency", currency: "USD" }).format(0),
    );
  },
);

it.each([0, 1, 1234567])(
  "formats a confirmed cost of %i microdollars including explicit zero",
  (spent) => {
    const task = { ...noPrice, settled: 4, spent, unknown: 0, reserved: 0 };
    const html = renderToStaticMarkup(
      createElement(ExpenseActivity, { data: { ...data, tasks: [task] }, lang: "en" }),
    );
    const tasks = html.split("</details>")[0];
    expect(tasks).not.toContain("None settled");
    expect(tasks).toContain(
      'Settled by request</dt><dd class="tabular-nums">' +
        new Intl.NumberFormat("en", {
          style: "currency",
          currency: "USD",
          maximumFractionDigits: 6,
        }).format(spent / 1e6),
    );
  },
);

it("hides the breakdown with incomplete or unbalanced evidence", () => {
  for (const receiptCoverage of [null, { ...coverage, balanced: false }]) {
    const html = renderToStaticMarkup(
      createElement(ExpenseActivity, {
        data: { ...data, coverage: receiptCoverage, tasks: [noPrice] },
        lang: "en",
      }),
    );
    expect(html).not.toContain("AI usage by task");
    expect(html).not.toContain("Drafts");
  }
});

it("separates an unavailable task breakdown from a verified empty month", () => {
  const missing = renderToStaticMarkup(createElement(ExpenseActivity, { data, lang: "en" }));
  expect(missing).toContain("Task totals unavailable");
  const empty = renderToStaticMarkup(
    createElement(ExpenseActivity, {
      data: {
        ...data,
        tasks: [],
        coverage: { ...coverage, days: [], requests: 0, matched: 0, succeeded: 0, unknown: 0 },
      },
      lang: "en",
    }),
  );
  expect(empty).toContain("No AI attempts recorded");
});

it.each(["en", "pl", "sv", "da"] as const)(
  "shows marked retries inside website checks with their own settlement status in %s",
  (lang) => {
    const labels = taskLabels[lang];
    const html = (amount: number | null) =>
      renderToStaticMarkup(
        createElement(ExpenseActivity, {
          lang,
          data: {
            ...data,
            tasks: [
              {
                ...noPrice,
                category: "website",
                auditRetries: {
                  attempts: 2,
                  settled: amount === null ? 0 : 1,
                  spent: amount,
                  reserved: 500000,
                },
              },
            ],
          },
        }),
      );
    const section = html(null).split("<h5")[1].split("</dl>")[0];
    expect(section).toContain(labels.auditRetries);
    expect(section).toContain(labels.auditRetryHint);
    expect(section).toContain(labels.none);
    expect(html(0).split("<h5")[1].split("</dl>")[0]).not.toContain(labels.none);
    expect(html(127).split("<h5")[1]).toContain(
      new Intl.NumberFormat(lang, {
        style: "currency",
        currency: "USD",
        maximumFractionDigits: 6,
      }).format(0.000127),
    );
    expect(
      renderToStaticMarkup(
        createElement(ExpenseActivity, {
          lang,
          data: { ...data, tasks: [{ ...noPrice, category: "website" }] },
        }),
      ),
    ).not.toContain(labels.auditRetries);
  },
);

it.each(["en", "pl", "sv", "da"] as const)(
  "distinguishes a daily settled zero with a remaining hold from no settled prices in %s",
  (lang) => {
    const partiallyPriced = { ...day, day: "2026-12-02", settled: 1, reserved: 1_500_000 };
    const combined = {
      ...coverage,
      days: [day, partiallyPriced],
      requests: 8,
      matched: 8,
      succeeded: 8,
      settled: 1,
      unknown: 7,
    };
    const html = renderToStaticMarkup(
      createElement(ExpenseActivity, {
        data: { ...data, coverage: combined, unconfirmed: 7 },
        lang,
      }),
    );
    const daily = html
      .split("<li ")
      .slice(1)
      .map((part) => part.split("</li>")[0]);
    const currency = new Intl.NumberFormat(lang, { style: "currency", currency: "USD" });
    expect(daily).toHaveLength(2);
    expect(daily[0]).toContain(taskLabels[lang].none);
    expect(daily[0]).not.toContain(currency.format(0));
    expect(daily[1]).toContain(currency.format(0));
    expect(daily[1]).toContain(currency.format(1.5));
    expect(daily[1]).not.toContain(taskLabels[lang].none);
  },
);

const later = {
  ...day,
  day: "2026-12-04",
  requests: 1,
  succeeded: 1,
  matched: 0,
  reserved: 500_000,
};
const other = {
  ...later,
  day: day.day,
  provider: "dataforseo",
  model: "other",
  tokensComplete: false,
  inputTokens: 0,
  outputTokens: 0,
};

it.each(["en", "pl", "sv", "da"] as const)(
  "limits the OpenAI statement to its UTC interval while retaining all monthly attempts in %s",
  (lang) => {
    const month = {
      ...coverage,
      requests: 6,
      succeeded: 6,
      unknown: 6,
      days: [other, day, later],
    };
    const html = renderToStaticMarkup(
      createElement(ExpenseActivity, {
        data: { ...data, statement, coverage: month, unconfirmed: 6 },
        lang,
      }),
    );
    const comparison = html.split("<dl")[0].replace(/<[^>]+>/g, " ");
    expect(comparison).toContain("4 / 4");
    expect(comparison).not.toContain("4 / 6");
    expect(comparison).toMatch(/2026-12-01[ T]+00:00.*2026-12-03[ T]+11:00/);
    expect(comparison).toContain("UTC");
    if (lang === "en") expect(comparison).toMatch(/inclusiv|through|including/i);
    expect(html).toContain("6 / 6");
    expect(html).toContain("4 / 6");
    expect(html).toContain(other.provider);
    expect(html).toContain(later.day);
  },
);

it("hides stale statement and daily money when the budget and receipts disagree", () => {
  const priced = { ...day, settled: 1, spent: 550_000, reserved: 1_500_000 };
  const mismatch = { ...coverage, balanced: false, settled: 1, unknown: 3, days: [priced] };
  const html = renderToStaticMarkup(
    createElement(ExpenseActivity, {
      data: {
        ...data,
        unconfirmed: 3,
        statement: { ...statement, reserved: priced.reserved },
        coverage: mismatch,
      },
      lang: "en",
    }),
  );
  expect(html).toContain('role="alert"');
  expect(html).toContain(day.model);
  expect(html).not.toContain("OpenAI reported spend");
  expect(html).not.toContain("$");
});

it.each(["missing", "duplicate"])("hides a statement with a %s day/model group", (kind) => {
  const first = { ...day, requests: 2, succeeded: 2, matched: 2, reserved: 1_000_000 };
  const second = { ...first, day: "2026-12-02" };
  const group = statement.groups[0];
  const groups =
    kind === "missing"
      ? [group]
      : [
          { ...group, cents: 3 },
          { ...group, cents: 4 },
        ];
  const html = renderToStaticMarkup(
    createElement(ExpenseActivity, {
      data: {
        ...data,
        statement: { ...statement, groups },
        coverage: { ...coverage, days: [first, second] },
      },
      lang: "en",
    }),
  );
  expect(html).not.toContain("OpenAI reported spend");
  expect(html).not.toContain("$0.07");
  expect(html).toContain(first.day);
  expect(html).toContain(second.day);
  expect(html).toContain("$1.00");
});

it("retains a provider-reported zero rounded to cents even when all attempts are priced", () => {
  const priced = { ...day, settled: 4, spent: 127, reserved: 0 };
  const bill = {
    ...statement,
    cents: 0,
    reserved: 0,
    groups: [{ ...statement.groups[0], cents: 0 }],
  };
  const html = renderToStaticMarkup(
    createElement(ExpenseActivity, {
      data: {
        ...data,
        unconfirmed: 0,
        statement: bill,
        coverage: { ...coverage, settled: 4, unknown: 0, days: [priced] },
      },
      lang: "en",
    }),
  );
  const comparison = html.split("<dl")[0];
  expect(comparison).toContain("OpenAI reported spend");
  expect(comparison).toContain("$0.00");
  expect(comparison).toContain("rounded to cents");
  expect(html).toContain("$0.000127");
});

it("labels each daily amount with only its own day and the last day with its cutoff", () => {
  const a = { ...day, requests: 2, succeeded: 2, matched: 2, reserved: 1000000 };
  const b = { ...a, day: "2026-12-03" };
  const groups = [
    { day: a.day, model: a.model, cents: 3 },
    { day: b.day, model: b.model, cents: 4 },
  ];
  const html = renderToStaticMarkup(
    createElement(ExpenseActivity, {
      data: {
        ...data,
        coverage: { ...coverage, days: [a, b] },
        statement: { ...statement, groups },
      },
      lang: "en",
    }),
  );
  const rows = html.split("<li ");
  expect(rows[0]).toContain("$0.07");
  expect(rows[1]).toContain("$0.03 · 2026-12-01 UTC");
  expect(rows[1]).not.toContain("2026-12-03");
  expect(rows[2]).toContain("$0.04 · 2026-12-03 00:00 – 11:00 UTC (inclusive)");
  expect(rows[2]).not.toContain("2026-12-01");
});
