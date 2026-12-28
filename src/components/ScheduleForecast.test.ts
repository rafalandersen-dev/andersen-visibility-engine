import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { forecastCopy } from "@/i18n/schedule-forecast";
import { forecastReceipt } from "@/lib/schedule-forecast.contract";
import type { OnboardingLanguage } from "@/lib/types";
import { ScheduleForecast, ForecastView } from "./ScheduleForecast";
const stub = vi.hoisted(() => ({ auth: vi.fn(), run: vi.fn() }));
vi.mock("@/lib/auth", () => ({ useAuth: stub.auth }));
vi.mock("@/i18n", () => ({ useAppLanguage: () => "en" }));
vi.mock("@/lib/schedule-forecast.functions", () => ({ previewScheduleFn: stub.run }));
afterEach(() => vi.clearAllMocks());
const ready = {
  status: "ready" as const,
  plannedPeriod: "2027-01",
  usagePeriod: "2026-12",
  projectMissing: 4,
  totalMissing: 12,
  balance: { status: "verified" as const, remaining: 9, after: 0, shortfall: 3 },
};
const render = (
  snapshot: Parameters<typeof ForecastView>[0]["snapshot"],
  locale: OnboardingLanguage = "en",
) => renderToStaticMarkup(createElement(ForecastView, { snapshot, locale, refresh: vi.fn() }));
it.each(["en", "pl", "sv", "da"] as const)(
  "shows both periods, demand and shortfall for %s",
  (locale) => {
    const h = render(ready, locale),
      t = forecastCopy[locale];
    expect(h).toContain("2027");
    expect(h).toContain("25");
    expect(h).toContain("06:00 UTC");
    expect(h).toContain("2026");
    for (const word of [t.title, t.selected, t.total, t.short, t.refresh])
      expect(h).toContain(word);
    for (const n of [4, 12, 9, 3]) expect(h).toContain(">" + n + "<");
    expect(h).toContain('role="status"');
    expect(h).toContain('type="button"');
    expect(h).not.toMatch(/undefined|NaN|Infinity|\$|@|SEK/);
    expect(h).not.toContain(t.available);
    expect(h).not.toMatch(/<input|<form/);
  },
);
it.each(["loading", "expired", "weekly", "paused", "unavailable"] as const)(
  "clears all amounts when %s",
  (status) => {
    const h = render({ status });
    expect(h).not.toMatch(/202[67]|<dd|<dl|>12</);
    expect(h).toContain(forecastCopy.en[status === "loading" ? "waiting" : status]);
  },
);
it("distinguishes an unknown allowance from no remaining drafts", () => {
  const unknown = render({ ...ready, balance: { status: "unknown" } });
  expect(unknown).toContain(">—<");
  expect(unknown).not.toContain(">0<");
  expect(unknown).not.toContain(forecastCopy.en.short);
  const empty = render({
    ...ready,
    balance: { status: "verified", remaining: 0, after: 0, shortfall: 12 },
  });
  expect(empty).toContain(">0<");
  expect(empty).toContain(forecastCopy.en.short);
  const enough = render({
    ...ready,
    balance: { status: "verified", remaining: 15, after: 3, shortfall: 0 },
  });
  expect(enough).toContain(forecastCopy.en.available);
  expect(enough).toContain(">3<");
  expect(render({ ...ready, balance: { status: "unlimited" } })).toContain(
    forecastCopy.en.unlimited,
  );
});
it("does not render a previous account's allowance or a disabled proposal", () => {
  const user = { id: "a" };
  const form = (enabled: boolean) =>
    renderToStaticMarkup(
      createElement(ScheduleForecast, {
        projectId: "garden",
        config: {
          enabled,
          mode: "approve_first",
          timeZone: "Europe/Stockholm",
          publishTime: "09:00",
          weekdays: [1, 3],
          summaryEmail: "never@studio.example",
        },
        revision: 0,
      }),
    );
  stub.auth.mockReturnValue({ user, session: { user: { id: "else" } } });
  expect(form(true)).toBe("");
  stub.auth.mockReturnValue({ user, session: { user } });
  expect(form(false)).toBe("");
  expect(form(true)).toContain(forecastCopy.en.waiting);
  expect(form(true)).not.toContain("studio.example");
  expect(stub.run).not.toHaveBeenCalled();
});
it.each([
  { totalMissing: 2 },
  { plannedPeriod: "2027-02" },
  { usagePeriod: "2026-13" },
  { balance: { ...ready.balance, after: 1 } },
  { balance: { ...ready.balance, shortfall: -1 } },
  { body: "private" },
])("rejects inconsistent or overbroad receipts %#", (patch) => {
  expect(forecastReceipt.safeParse(ready).success).toBe(true);
  expect(forecastReceipt.safeParse({ ...ready, ...patch }).success).toBe(false);
});
