/** Read-only preflight for a native text request. Actual expense admission still runs. */
export function setupBudgetReady(input: {
  rows: unknown;
  userId: string;
  period: string;
  globalCapMicrousd: number;
  accountCapMicrousd: number | null;
  requiresManualBudget: boolean;
  reserve: number;
}): boolean {
  const count = (value: unknown): value is number =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  const { rows, userId, period, globalCapMicrousd, accountCapMicrousd, reserve } = input;
  if (
    typeof userId !== "string" ||
    userId.trim() === "" ||
    typeof period !== "string" ||
    !/^\d{4}-(0[1-9]|1[0-2])$/.test(period) ||
    !count(globalCapMicrousd) ||
    globalCapMicrousd === 0 ||
    (accountCapMicrousd !== null && (!count(accountCapMicrousd) || accountCapMicrousd === 0)) ||
    typeof input.requiresManualBudget !== "boolean" ||
    !count(reserve) ||
    reserve === 0 ||
    reserve > 1_000_000_000_000 ||
    !Array.isArray(rows) ||
    rows.length > 2
  ) {
    return false;
  }
  const userScope = `user:${userId}`;
  const provided: Record<string, number | null> = {
    global: globalCapMicrousd,
    [userScope]: accountCapMicrousd,
  };
  const remaining = new Map<string, number>();
  let userManual = false;
  for (const row of rows as unknown[]) {
    if (typeof row !== "object" || row === null || Array.isArray(row)) return false;
    const r = row as Record<string, unknown>;
    const { scope, cap_microusd: cap, reserved_microusd: reserved, spent_microusd: spent } = r;
    if (
      (scope !== "global" && scope !== userScope) ||
      remaining.has(scope) ||
      r.period !== period ||
      r.paused !== false ||
      r.requires_permit !== false ||
      (r.provenance !== "manual" && r.provenance !== "auto") ||
      !count(cap) ||
      !count(reserved) ||
      !count(spent)
    )
      return false;
    const effectiveCap = r.provenance === "manual" ? cap : (provided[scope] ?? cap);
    remaining.set(scope, effectiveCap - spent - reserved);
    if (scope === userScope && r.provenance === "manual") userManual = true;
  }
  if (input.requiresManualBudget && !userManual) return false;
  for (const scope of ["global", userScope]) {
    const available = remaining.get(scope) ?? provided[scope];
    if (available === null || available === undefined || available < reserve) return false;
  }
  return true;
}
