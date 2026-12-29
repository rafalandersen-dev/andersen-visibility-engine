import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { auditAllowanceCopy } from "@/i18n/audit-allowance";
import { currentAuditSnapshot, nextAuditReset, type Snapshot } from "@/lib/use-audit-allowance";
import { AuditAllowanceNotice } from "./AuditAllowance";

const view = vi.hoisted(() => ({ language: "en" }));
vi.mock("@/i18n", () => ({ useAppLanguage: () => view.language }));
vi.mock("@/lib/auth", () => ({ useAuth: vi.fn() }));
vi.mock("@/lib/store", () => ({ useStore: vi.fn() }));
vi.mock("@/lib/audit-allowance.functions", () => ({ getAuditAllowanceFn: vi.fn() }));
const reading = {
  status: "verified",
  cap: 2,
  used: 1,
  remaining: 1,
  enforced: true,
  usagePeriod: "2026-12",
} as const;
const at = new Date("2026-12-31T23:59:59.999Z");
const show = (snapshot: Snapshot) =>
  renderToStaticMarkup(createElement(AuditAllowanceNotice, { snapshot, refresh: vi.fn() }));

describe("current audit allowance", () => {
  it("rejects a previously valid receipt across the UTC year boundary", () => {
    expect(currentAuditSnapshot(reading, at)).toEqual(reading);
    expect(currentAuditSnapshot(reading, new Date(at.getTime() + 1))).toEqual({
      status: "unavailable",
    });
  });
  it.each([
    ["2026-12", "2027-01"],
    ["2028-02", "2028-03"],
    ["2027-03", "2027-04"],
    ["2027-10", "2027-11"],
  ])("resets at UTC midnight after %s", (period, next) => {
    expect(nextAuditReset(period).toISOString()).toEqual(next + "-01T00:00:00.000Z");
  });
  it.each([
    { remaining: 2 },
    { usagePeriod: "2026-13" },
    { cap: -1 },
    { spent: 0.5 },
    { userId: "should-never-leave-server" },
    { enforced: "true" },
    { used: -1 },
  ])("treats inconsistent or extra fields as unavailable %o", (patch) => {
    expect(currentAuditSnapshot({ ...reading, ...patch }, at)).toEqual({ status: "unavailable" });
  });
});

describe.each(["en", "pl", "sv", "da"] as const)("audit notice in %s", (locale) => {
  const copy = auditAllowanceCopy[locale];
  it("displays remaining attempts, the UTC reset and failure warning", () => {
    view.language = locale;
    const markup = show(reading);
    expect(markup).toContain('role="status"');
    expect(markup).toContain(copy.title);
    expect(markup).toContain(copy.remaining.replace("{left}", "1").replace("{cap}", "2"));
    expect(markup).toContain(copy.warning);
    expect(markup).toContain(copy.refresh);
    expect(markup).toContain("2027");
    expect(markup).toContain("00:00 UTC");
    expect(markup).not.toMatch(/[{]|undefined|NaN|USD|OpenAI|Gemini/);
  });
  it("separates an enforced limit from a record-only overage", () => {
    view.language = locale;
    const over = { ...reading, used: 3, remaining: 0 };
    expect(show(over)).toContain('data-state="exhausted"');
    expect(show(over)).not.toContain(copy.advisory);
    expect(show({ ...over, enforced: false })).toContain(copy.advisory);
    expect(show({ ...over, enforced: false })).toContain('data-state="advisory"');
  });
  it("never treats a failed read as zero or unlimited", () => {
    view.language = locale;
    const markup = show({ status: "unavailable" });
    expect(markup).toContain(copy.unavailable);
    expect(markup).toContain(copy.warning);
    expect(markup).not.toContain(copy.unlimited);
    expect(markup).not.toContain("00:00");
  });
  it("avoids numeric sentinel values for an uncapped plan", () => {
    view.language = locale;
    const markup = show({ ...reading, cap: -1, remaining: -1 });
    expect(markup).toContain(copy.unlimited);
    expect(markup).not.toContain(">-1");
    expect(markup).not.toContain(copy.warning);
  });
  it.each(["checking", "running"] as const)(
    "shows no stale figures or refresh button when %s",
    (status) => {
      view.language = locale;
      const markup = show({ status });
      expect(markup).toContain(copy[status]);
      expect(markup).not.toContain("data-audit-refresh");
      expect(markup).not.toContain(copy.title);
    },
  );
});
