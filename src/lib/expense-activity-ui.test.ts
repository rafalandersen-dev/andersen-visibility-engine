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
