import { resolveOwnerResult } from "./ai-usage.server";
import { PLAN_IDS, MARKET_CURRENCY } from "./billing";
import { stripeLifecycleConfig, planPrices } from "./stripe-lifecycle.server";

type Budget = {
  cap_microusd: number;
  spent_microusd: number;
  reserved_microusd: number;
  paused: boolean;
};

export function summarizeBudget(row: Budget | null) {
  if (!row) return null;
  const { cap_microusd: cap, spent_microusd: spent, reserved_microusd: reserved, paused } = row;
  const used = spent + reserved;
  if (
    typeof paused !== "boolean" ||
    ![cap, spent, reserved, used].every((n) => Number.isSafeInteger(n) && n >= 0) ||
    !cap
  )
    return null;
  const remaining = Math.max(0, cap - used);
  return {
    cap,
    spent,
    reserved,
    remaining,
    paused,
    warning: paused || used / cap >= 0.8 || cap > 50_000_000,
  };
}

export function checkoutCoverage(config: ReturnType<typeof stripeLifecycleConfig>) {
  const plans = PLAN_IDS.filter((p) => p !== "freePreview");
  const currencies = Array.from(
    new Set(Object.values(MARKET_CURRENCY).map((c) => c.toLowerCase())),
  );
  const pairs = plans.flatMap((p) => currencies.map((c) => planPrices(config, "live", p, c)?.base));
  const mapped = pairs.filter((p) => p?.interval === "month" && p.intervalCount === 1).length;
  return { ready: config.checkoutReady("live"), mapped, total: pairs.length };
}

export async function ownerOperations(userId: string) {
  const owner = await resolveOwnerResult(userId);
  if (!owner.ok || !owner.isOwner) return null;
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const period = new Date().toISOString().slice(0, 7);
  const [budget, uncertain] = await Promise.all([
    supabaseAdmin
      .from("ai_expense_budgets")
      .select("cap_microusd,spent_microusd,reserved_microusd,paused")
      .eq("scope", "global")
      .eq("period", period)
      .maybeSingle(),
    supabaseAdmin
      .from("ai_expense_requests")
      .select("state", { count: "exact", head: true })
      .eq("period", period)
      .eq("state", "unknown"),
  ]);
  return {
    period,
    summary: budget.error ? null : summarizeBudget(budget.data),
    unconfirmed: uncertain.error ? null : uncertain.count,
    checkout: checkoutCoverage(stripeLifecycleConfig()),
  };
}
