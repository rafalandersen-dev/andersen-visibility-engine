import type { ExpenseCoverage } from "./expense-coverage";
import type { compareStatement } from "./expense-statement.server";

type Statement = ReturnType<typeof compareStatement>;
const count = (n: number) => Number.isSafeInteger(n) && n >= 0;
function dayInPeriod(day: string, period: string) {
  if (typeof day !== "string" || !/^\d{4}-\d\d-\d\d$/.test(day) || !day.startsWith(period + "-"))
    return false;
  const d = new Date(day);
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === day;
}

/** Amounts are comparable only for the complete, balanced daily groups.
 * The server alone can match individual attempts against the exact cutoff. */
export function compareScope(c: ExpenseCoverage | null, bill: Statement, period: string) {
  if (
    !c ||
    c.balanced !== true ||
    !count(c.requests) ||
    !Array.isArray(c.days) ||
    !bill ||
    !count(bill.requests) ||
    !bill.requests ||
    !count(bill.cents) ||
    !count(bill.reserved) ||
    !Array.isArray(bill.groups) ||
    !/^\d{4}-(0[1-9]|1[0-2])$/.test(period) ||
    typeof bill.asOf !== "string" ||
    !/^\d{4}-\d\d-\d\dT([01]\d|2[0-3]):[0-5]\d$/.test(bill.asOf)
  )
    return null;
  const through = bill.asOf.slice(0, 10);
  if (!dayInPeriod(through, period)) return null;
  const local = new Set<string>(),
    seen = new Set<string>();
  let total = 0,
    compared = 0,
    otherProviders = 0,
    laterOpenAI = 0,
    held = 0;
  for (const row of c.days) {
    if (
      !row ||
      !dayInPeriod(row.day, period) ||
      !count(row.requests) ||
      !row.requests ||
      typeof row.provider !== "string" ||
      !row.provider.trim() ||
      typeof row.model !== "string" ||
      !row.model.trim()
    )
      return null;
    const id = JSON.stringify([row.day, row.provider, row.model]);
    if (seen.has(id)) return null;
    seen.add(id);
    total += row.requests;
    if (row.provider !== "openai") otherProviders += row.requests;
    else if (row.day > through) laterOpenAI += row.requests;
    else {
      if (
        row.model === "other" ||
        row.matched !== row.requests ||
        !row.tokensComplete ||
        !count(row.reserved)
      )
        return null;
      local.add(JSON.stringify([row.day, row.model]));
      compared += row.requests;
      held += row.reserved;
    }
  }
  if (total !== c.requests || held !== bill.reserved || bill.requests !== compared) return null;
  let cents = 0;
  for (const g of bill.groups) {
    if (!g || !count(g.cents) || !local.delete(JSON.stringify([g.day, g.model]))) return null;
    cents += g.cents;
  }
  if (local.size || cents !== bill.cents) return null;
  return {
    from: period + "-01 00:00",
    through: bill.asOf.replace("T", " "),
    compared,
    otherProviders,
    laterOpenAI,
  };
}

export function settlement(
  coverage: ExpenseCoverage | null,
  spent: number,
  requests = coverage?.requests,
  settled = coverage?.settled,
) {
  if (
    !coverage?.balanced ||
    requests === undefined ||
    settled === undefined ||
    !count(requests) ||
    !count(settled) ||
    settled > requests ||
    !count(spent) ||
    (settled === 0 && spent !== 0)
  )
    return "missing";
  return settled === 0 ? "none" : "priced";
}
