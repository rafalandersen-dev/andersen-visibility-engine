export type ExpenseCoverageRow = {
  state: string;
  outcome: string | null;
  provider: string;
  model: string;
  created_at: string;
  input_tokens: number | null;
  output_tokens: number | null;
  provider_request_id: string | null;
  reserved_microusd: number;
  actual_microusd: number | null;
};

type Counts = { settled: number; requests: number; succeeded: number; matched: number };
export type ExpenseCoverageDay = Counts & {
  day: string;
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  tokensComplete: boolean;
  reserved: number;
  spent: number;
};
export type ExpenseCoverage = Counts & {
  days: ExpenseCoverageDay[];
  balanced: boolean;
  unknown: number;
};

function valid(value: number | null): value is number {
  return value !== null && Number.isSafeInteger(value) && value >= 0;
}

export function expenseTimestamp(value: string) {
  // Require an explicit zone and reject dates JS would roll into the next month.
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value)
  )
    return null;
  const date = new Date(value);
  const local = new Date(value.slice(0, 10));
  if (
    !Number.isFinite(date.getTime()) ||
    !Number.isFinite(local.getTime()) ||
    !local.toISOString().startsWith(value.slice(0, 10))
  )
    return null;
  return date;
}

// Only known public product names leave the server. Never pass through arbitrary labels.
const providers = new Set(["openai", "dataforseo"]);
const models = new Set(["gpt-5.6-terra", "gpt-image-2-2026-04-21"]);

/** Match usage evidence only. No token-based pricing or changes to the ledger. */
export function summarizeExpenseCoverage(
  rows: readonly ExpenseCoverageRow[] | null,
  count: number | null,
  period: string,
  balance: { spent: number; reserved: number } | null,
): ExpenseCoverage | null {
  if (
    !Array.isArray(rows) ||
    !valid(count) ||
    count !== rows.length ||
    !/^\d{4}-(0[1-9]|1[0-2])$/.test(period) ||
    !balance ||
    !valid(balance.spent) ||
    !valid(balance.reserved) ||
    !valid(balance.spent + balance.reserved)
  )
    return null;

  // Count across the entire month, so a duplicate on another day disqualifies both.
  const refs = new Map<string, number>();
  for (const row of rows) {
    const ref = row?.provider_request_id;
    if (ref === null) continue;
    if (typeof ref !== "string" || !/^[A-Za-z0-9_-]{1,200}$/.test(ref)) return null;
    refs.set(ref, (refs.get(ref) ?? 0) + 1);
  }

  const groups = new Map<string, ExpenseCoverageDay>();
  let spent = 0,
    reserved = 0,
    succeeded = 0,
    matched = 0,
    settled = 0,
    unknown = 0;
  for (const row of rows) {
    const { state, outcome, reserved_microusd: hold, actual_microusd: actual } = row;
    const { input_tokens: input, output_tokens: output, provider_request_id: ref } = row;
    const day = expenseTimestamp(row.created_at)?.toISOString().slice(0, 10);
    if (
      !day ||
      day.slice(0, 7) !== period ||
      typeof row.provider !== "string" ||
      !row.provider.trim() ||
      row.provider.length > 80 ||
      typeof row.model !== "string" ||
      !row.model.trim() ||
      row.model.length > 160 ||
      !["reserved", "unknown", "settled"].includes(state) ||
      (state === "reserved"
        ? outcome !== null
        : !["succeeded", "failed", "uncertain"].includes(outcome ?? "")) ||
      !valid(hold) ||
      !hold ||
      (state === "settled" ? !valid(actual) : actual !== null) ||
      (input !== null && !valid(input)) ||
      (output !== null && !valid(output))
    )
      return null;
    const provider = providers.has(row.provider) ? row.provider : "other";
    const model = models.has(row.model) ? row.model : "other";
    const key = [day, provider, model].join("|");
    const group = groups.get(key) ?? {
      day,
      provider,
      model,
      requests: 0,
      settled: 0,
      succeeded: 0,
      matched: 0,
      inputTokens: 0,
      outputTokens: 0,
      tokensComplete: true,
      reserved: 0,
      spent: 0,
    };
    group.requests++;
    if (input === null || output === null) group.tokensComplete = false;
    group.inputTokens += input ?? 0;
    group.outputTokens += output ?? 0;
    if (outcome === "succeeded") {
      succeeded++;
      group.succeeded++;
      if (ref && refs.get(ref) === 1 && input !== null && output !== null) {
        matched++;
        group.matched++;
      }
    }
    if (state === "unknown") unknown++;
    if (actual === null) {
      reserved += hold;
      group.reserved += hold;
    } else {
      settled++;
      group.settled++;
      spent += actual;
      group.spent += actual;
    }
    if (!valid(group.inputTokens) || !valid(group.outputTokens) || !valid(spent + reserved))
      return null;
    groups.set(key, group);
  }
  return {
    days: Array.from(groups.keys())
      .sort()
      .map((key) => groups.get(key)!),
    settled,
    requests: count,
    succeeded,
    matched,
    unknown,
    balanced: reserved === balance.reserved && spent === balance.spent,
  };
}
