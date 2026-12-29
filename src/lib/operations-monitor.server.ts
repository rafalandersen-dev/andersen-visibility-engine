import { resolveOwnerResult } from "./ai-usage.server";
import { PLAN_IDS, MARKET_CURRENCY } from "./billing";
import { stripeLifecycleConfig, planPrices } from "./stripe-lifecycle.server";
import {
  summarizeExpenseCoverage,
  type ExpenseCoverage,
  type ExpenseCoverageRow,
} from "./expense-coverage";
import { compareStatement } from "./expense-statement.server";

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

// Only these public category keys leave the server. An operation may be
// unrecognized or private. Never pass its original label to the browser.
type TaskCategory =
  | "drafts"
  | "images"
  | "website"
  | "visibility"
  | "planning"
  | "editing"
  | "research"
  | "assistant"
  | "other";
function taskCategory(operation: string): TaskCategory {
  switch (operation) {
    case "generateContentCore":
    case "generateContentAssetFn":
      return "drafts";
    case "generateArticleImageCore":
      return "images";
    case "generateAuditFn.retry":
    case "generateAuditFn":
    case "scanWebsiteCore":
      return "website";
    case "generateAiVisibilityFn":
      return "visibility";
    case "generateOpportunitiesCore":
    case "generateCalendarFn":
      return "planning";
    case "regenerateMetadataFn":
    case "regenerateFaqFn":
    case "regenerateCtaFn":
    case "evaluateContentQualityFn":
    case "improveContentDraftFn":
      return "editing";
    case "generateCompetitorGapFn":
    case "generateAuthorityFn":
    case "generateAuthorityOpportunitiesFn":
    case "generateBacklinksFn":
    case "backlink_monitoring":
    case "backlink_details":
    case "generateOutreachDraftFn":
      return "research";
    case "miloConversationRoute":
    case "miloSpecialistReply":
      return "assistant";
    default:
      return "other";
  }
}

type MarkedAuditRetries = {
  attempts: number;
  settled: number;
  spent: number | null;
  reserved: number;
};
function emptyTask(category: TaskCategory): {
  category: TaskCategory;
  attempts: number;
  succeeded: number;
  failed: number;
  uncertain: number;
  pending: number;
  settled: number;
  unknown: number;
  reserved: number;
  spent: number | null;
  auditRetries?: MarkedAuditRetries;
} {
  return {
    category,
    attempts: 0,
    succeeded: 0,
    failed: 0,
    uncertain: 0,
    pending: 0,
    settled: 0,
    unknown: 0,
    reserved: 0,
    spent: null as number | null,
  };
}

// Read the same complete, validated rows as the daily view. An outcome is
// independent of its price. A hold can remain even after a failure, and a
// reservation with no outcome does not prove a provider call was dispatched.
function summarizeTasks(
  rows: readonly (ExpenseCoverageRow & { operation: string })[] | null,
  coverage: ExpenseCoverage | null,
  balance: ReturnType<typeof summarizeBudget>,
) {
  if (!coverage?.balanced || !rows || !balance || rows.length !== coverage.requests) return null;
  const tasks = new Map<TaskCategory, ReturnType<typeof emptyTask>>();
  for (const row of rows) {
    if (typeof row.operation !== "string" || !row.operation.trim() || row.operation.length > 80)
      return null;
    const category = taskCategory(row.operation);
    const task = tasks.get(category) ?? emptyTask(category);
    task.attempts++;
    if (row.outcome === "succeeded") task.succeeded++;
    else if (row.outcome === "failed") task.failed++;
    else if (row.outcome === "uncertain") task.uncertain++;
    else if (row.state === "reserved" && row.outcome === null) task.pending++;
    else return null;
    if (row.actual_microusd === null) {
      task.reserved += row.reserved_microusd;
      if (row.state === "unknown") task.unknown++;
    } else {
      task.settled++;
      task.spent = (task.spent ?? 0) + row.actual_microusd;
    }
    // A client-declared retry intent is a subset of website checks. Do not
    // infer prior dispatch, prior cost or a match from similar reservations.
    if (row.operation === "generateAuditFn.retry") {
      const subset = (task.auditRetries ??= { attempts: 0, settled: 0, spent: null, reserved: 0 });
      subset.attempts++;
      if (row.actual_microusd === null) subset.reserved += row.reserved_microusd;
      else {
        subset.settled++;
        subset.spent = (subset.spent ?? 0) + row.actual_microusd;
      }
    }
    tasks.set(category, task);
  }

  let attempts = 0,
    succeeded = 0,
    unknown = 0,
    spent = 0,
    reserved = 0;
  for (const task of tasks.values()) {
    if (
      task.succeeded + task.failed + task.uncertain + task.pending !== task.attempts ||
      task.settled + task.unknown + task.pending !== task.attempts
    )
      return null;
    attempts += task.attempts;
    succeeded += task.succeeded;
    unknown += task.unknown;
    spent += task.spent ?? 0;
    reserved += task.reserved;
  }
  if (
    attempts !== coverage.requests ||
    succeeded !== coverage.succeeded ||
    unknown !== coverage.unknown ||
    spent !== balance.spent ||
    reserved !== balance.reserved
  )
    return null;
  return Array.from(tasks.values()).sort(
    (a, b) => b.attempts - a.attempts || a.category.localeCompare(b.category),
  );
}

export async function ownerOperations(userId: string) {
  const owner = await resolveOwnerResult(userId);
  if (!owner.ok || !owner.isOwner) return null;
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const period = new Date().toISOString().slice(0, 7);
  const [budget, uncertain, receipts] = await Promise.all([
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
    // Keep references on the server. An exact count detects truncated API pages.
    supabaseAdmin
      .from("ai_expense_requests")
      .select(
        "state,outcome,operation,provider,model,created_at,input_tokens,output_tokens,provider_request_id,reserved_microusd,actual_microusd",
        { count: "exact" },
      )
      .eq("period", period),
  ]);
  const summary = budget.error ? null : summarizeBudget(budget.data);
  const grouped = receipts.error
    ? null
    : summarizeExpenseCoverage(receipts.data, receipts.count, period, summary);
  const coverage = !uncertain.error && grouped?.unknown === uncertain.count ? grouped : null;
  return {
    period,
    summary,
    coverage,
    tasks: summarizeTasks(receipts.data, coverage, summary),
    statement: compareStatement(
      process.env.MILO_OPENAI_COST_REVIEW,
      period,
      coverage,
      receipts.data,
    ),
    unconfirmed: uncertain.error ? null : uncertain.count,
    checkout: checkoutCoverage(stripeLifecycleConfig()),
  };
}
