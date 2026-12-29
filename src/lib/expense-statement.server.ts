import {
  expenseTimestamp,
  type ExpenseCoverage,
  type ExpenseCoverageRow,
} from "./expense-coverage";

// Point-in-time comparison with the USD totals displayed in the provider's
// dashboard. No allocation to attempts, budget release, or provider credentials.
export function compareStatement(
  raw: string | undefined,
  period: string,
  coverage: ExpenseCoverage | null,
  rows: readonly Pick<ExpenseCoverageRow, "provider" | "model" | "created_at">[] | null,
  now: Date = new Date(),
) {
  if (!coverage?.balanced || !raw || raw.length > 24000 || !/^\d{4}-\d{2}$/.test(period))
    return null;
  try {
    const report = JSON.parse(raw);
    if (
      report?.currency !== "USD" ||
      typeof report.asOf !== "string" ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\dZ$/.test(report.asOf) ||
      !report.asOf.startsWith(period + "-") ||
      !Number.isSafeInteger(report.cents) ||
      report.cents < 0 ||
      !Array.isArray(report.groups) ||
      !report.groups.length
    )
      return null;
    const date = new Date(report.asOf);
    if (!(date <= now) || date.toISOString().slice(0, 16) + "Z" !== report.asOf) return null;
    // A daily total cannot establish which calls preceded an intraday cutoff.
    // Check the original server rows and withhold a mixed day in full.
    if (!Array.isArray(rows) || rows.length !== coverage.requests) return null;
    const cutoffDay = report.asOf.slice(0, 10);
    const timed = new Map<string, number>();
    for (const row of rows) {
      if (row.provider !== "openai") continue;
      const at = expenseTimestamp(row.created_at);
      if (!at) return null;
      const day = at.toISOString().slice(0, 10);
      if (!day.startsWith(period + "-")) return null;
      if (day > cutoffDay) continue;
      // Date truncates PostgreSQL microseconds. At the exact UTC minute
      // any positive fraction of a second is already past the cutoff.
      if (at > date || (at.getTime() === date.getTime() && /\.\d*[1-9]/.test(row.created_at)))
        return null;
      const key = day + "|" + row.model;
      timed.set(key, (timed.get(key) ?? 0) + 1);
    }
    const used = new Set<string>();
    let cents = 0,
      requests = 0,
      reserved = 0;
    const groups: { day: string; model: string; cents: number }[] = [];
    for (const g of report.groups) {
      if (
        !Number.isSafeInteger(g?.cents) ||
        g.cents < 0 ||
        typeof g.day !== "string" ||
        g.day > cutoffDay ||
        !g.day.startsWith(period + "-")
      )
        return null;
      const row = coverage.days.find(
        (r) => r.day === g.day && r.model === g.model && r.provider === "openai",
      );
      if (
        !row ||
        row.model === "other" ||
        row.matched !== row.requests ||
        !row.tokensComplete ||
        row.requests !== g.calls ||
        row.inputTokens !== g.input ||
        row.outputTokens !== g.output
      )
        return null;
      const key = row.day + "|" + row.model;
      if (used.has(key) || timed.get(key) !== row.requests) return null;
      used.add(key);
      requests += row.requests;
      reserved += row.reserved;
      cents += g.cents;
      groups.push({ day: row.day, model: row.model, cents: g.cents });
    }
    // Reject partial matches on days included in the review. Newer days
    // stay visible separately, never implied to be part of the old total.
    if (
      cents !== report.cents ||
      requests !== report.calls ||
      timed.size !== used.size ||
      coverage.days.some(
        (r) => r.provider === "openai" && r.day <= cutoffDay && !used.has(r.day + "|" + r.model),
      )
    )
      return null;
    return { asOf: date.toISOString().slice(0, 16), cents, requests, reserved, groups };
  } catch {
    return null;
  }
}
