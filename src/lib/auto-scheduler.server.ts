/**
 * Monthly Auto-Scheduler — the server runner (owner spec 2026-07-23).
 *
 * Invoked by pg_cron (~25th) via /api/auto-scheduler/run. For every project
 * that opted in (Project.autoScheduler.enabled) it fills NEXT month's calendar:
 * compute cadence slots, cap by the plan's remaining monthly content quota,
 * draft candidates through the SAME generation pipeline the editor uses, then
 * per mode either arms real go-lives (auto_publish) or holds everything as
 * ready drafts for the owner (approve_first) and says so by email.
 *
 * Owner guardrails, enforced here and re-checked at fire time by the publish
 * cron (defence in depth — this runner never bypasses publishBlockers):
 * - never exceed quota            → runTarget(min(slots, remaining))
 * - never double-book a slot      → booked instants dropped in computeMonthlySlots
 * - never publish hookless        → auto_publish arms ONLY hook-approved assets
 * - never publish unresolved links→ autoResolveInternalLinks + publishBlockers
 * - approve_first NEVER publishes → that branch never touches the queue
 *
 * Mutation discipline (workspace.server.ts contract): all AI/model/network I/O
 * happens before each pure re-runnable mutateWorkspace callback, which
 * appends the completed article and advances their opportunities. Queue rows are
 * inserted only AFTER the blob write succeeds, so a lost race can never leave
 * an armed row pointing at an asset that was never persisted.
 */
import { z } from "zod";
import { enabledSchedulerConfig } from "./saved-scheduler-config";
import { monthlySchedulerDrafts } from "./scheduler-capacity";
import { stableStringify } from "./workspace-entities";
import type { ContentAsset, DiscoverySuggestion, Opportunity, Project, ServiceItem } from "./types";
import {
  AutoSchedulerConfig,
  autoResolveInternalLinks,
  automaticTopicKeys,
  blockedRefillKeys,
  usableRefillTitle,
  needsPaidDiscovery,
  computeMonthlySlots,
  nextMonthOf,
  refillableSuggestions,
  runTarget,
  unfilledSchedulerSlots,
  selectMonthlyPlanTopics,
  type ScheduleSlot,
} from "./auto-scheduler";
import { GenerationResultUnavailableError } from "./generation-result.server";
import { generateContentCore, generateOpportunitiesCore } from "./ai.functions";
import { readWorkspaceRow, mutateWorkspace, type WorkspaceData } from "./workspace.server";
import { buildActiveInternalPaths, effectivePublishMode } from "./publish-targets";
import { publishBlockers } from "./checklist";
import { approveHook, newHookFromProposal, validateHook } from "./hook";
import { isSitemapInventoryFresh } from "./sitemap";
import { fetchSitemapInventoryCore } from "./sitemap.functions";
import { slugifyForPublish } from "./markdown";
import { remainingAiUsage, UsageLimitError, UsageUnavailableError } from "./ai-usage.server";
import { AiExpenseUnavailableError } from "./ai-expense.server";
import { draftContentLanguage, projectContentLanguage } from "./content-languages";
import {
  acquireSchedulerLease,
  assertSchedulerLease,
  releaseSchedulerLease,
} from "./auto-scheduler-lease.server";

// ---------------------------------------------------------------------------
// Summary shape (heartbeat + email + route response)
// ---------------------------------------------------------------------------

export interface ProjectRunReport {
  projectId: string;
  projectName: string;
  mode: AutoSchedulerConfig["mode"];
  slots: number;
  remainingQuota: number;
  target: number;
  generated: number;
  armed: number;
  held: number;
  /** Slots outside the quota-capped target. Never double count these as attempted work. */
  quotaSkipped: number;
  /** Empty slots within the target (missing candidates, failed or stopped work). */
  flaggedEmpty: number;
  /** Per-article notes: hook fallback, link remaps, arming refusals… */
  notes: string[];
  /** Recipient for the run-summary email (from the project config). */
  summaryEmailTo?: string;
  summaryEmailStatus?: "accepted" | "unconfirmed" | "skipped";
  error?: string;
}

class SchedulerPartialFailure extends Error {
  constructor(
    readonly report: ProjectRunReport,
    error: unknown,
  ) {
    super(error instanceof Error ? error.message : "Scheduler recovery review required.");
    this.report = {
      ...report,
      held: Math.max(0, report.generated - report.armed),
      flaggedEmpty: Math.max(0, report.target - report.generated),
      error: this.message,
    };
  }
}

export interface AutoScheduleRunSummary {
  planned: { year: number; month: number };
  workspaces: number;
  projects: ProjectRunReport[];
}

// ---------------------------------------------------------------------------
// Admin access
// ---------------------------------------------------------------------------

/**
 * Loosely-typed admin handle (same pattern as schedule.functions.ts /
 * publish-cron.server.ts): ai_usage / scheduled_publishes / the heartbeat RPC
 * are not in the generated client types. supabaseAdmin is a Proxy — always
 * call from()/rpc() as methods, never detach them.
 */
interface QueryChain extends PromiseLike<{ data: unknown; error: unknown; count: number | null }> {
  select(cols: string, options: { count: "exact" }): QueryChain;
  eq(col: string, v: unknown): QueryChain;
  in(col: string, v: unknown[]): QueryChain;
  limit(max: number): QueryChain;
  abortSignal(signal: AbortSignal): QueryChain;
  retry(on: false): QueryChain;
}
interface AdminClient {
  from: (table: string) => QueryChain;
  rpc: (
    fn: string,
    args?: Record<string, unknown>,
  ) => PromiseLike<{ data: unknown; error: { message: string } | null }>;
}

async function admin(): Promise<AdminClient> {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  return supabaseAdmin as unknown as AdminClient;
}

/**
 * Pending go-live instants for this PROJECT (never double-book against these).
 * Project-scoped on both halves: two sites publishing at the same instant is
 * not a conflict — an unscoped query would let project A starve project B's
 * identical default cadence entirely.
 */
async function bookedInstants(
  userId: string,
  projectId: string,
  content: ContentAsset[],
): Promise<string[]> {
  const db = await admin();
  // A capped page could hide an occupied minute. Count only active bookings
  // on this project and reject incomplete results before requesting quota.
  const { data, error, count } = await db
    .from("scheduled_publishes")
    .select("publish_at", { count: "exact" })
    .eq("user_id", userId)
    .eq("project_id", projectId)
    .in("status", ["pending", "publishing", "review_required"])
    .limit(1001)
    .abortSignal(AbortSignal.timeout(10_000))
    .retry(false);
  if (error !== null || !Array.isArray(data) || data.length !== count || data.length > 1000)
    throw Error("incomplete_queue");
  const instant = z
    .string()
    .datetime({ offset: true })
    .refine((value) => Number.isFinite(Date.parse(value)));
  const queue = z
    .array(z.object({ publish_at: instant }))
    .parse(data)
    .map((r) => r.publish_at);
  const mirrors = content.map((a) => a.scheduledPublishAt).filter((v): v is string => Boolean(v));
  return [...queue, ...mirrors].filter(Boolean);
}

// ---------------------------------------------------------------------------
// Per-article assembly
// ---------------------------------------------------------------------------

/** Server-side twin of the client asset builder in generateContentForOpportunity. */
export function buildAssetFromGeneration(
  gen: Awaited<ReturnType<typeof generateContentCore>>,
  opp: Opportunity,
  project: Project,
  nowIso: string,
  plannedKey: string,
): ContentAsset {
  return {
    id: gen.resultId ?? crypto.randomUUID(),
    knowledgeReferences: gen.knowledgeReferences,
    sourceDependencies: gen.sourceDependencies,
    projectId: opp.projectId,
    opportunityId: opp.id,
    title: opp.title,
    slug: slugifyForPublish(opp.title),
    metaTitle: gen.metaTitle,
    metaDescription: gen.metaDescription,
    h1: gen.h1 || opp.title,
    outline: gen.outline ?? [],
    faq: gen.faq ?? [],
    cta: gen.cta || opp.recommendedCta,
    markdown: gen.markdown,
    internalLinks: gen.internalLinks ?? [],
    schemaSuggestions: gen.schemaSuggestions ?? [],
    editorNotes: gen.editorNotes ?? "",
    status: "Draft",
    updatedAt: nowIso,
    assetType: "article",
    sourceOpportunityId: opp.id,
    sourceOpportunityTitle: opp.title,
    // Persist the same canonical language used by the draft generator.
    language: draftContentLanguage(opp.language, project),
    createdAt: nowIso,
    // Auto-drafted long-form is always a v3 article — hook-gated like the editor path.
    visualModelVersion: 3,
    autoScheduledFor: plannedKey,
    // The generated proposals ride along (H1): attachBestHook consumes them,
    // and the editor's Hook panel offers them when a draft is held for review.
    ...((gen as { hookProposals?: ContentAsset["hookProposals"] }).hookProposals?.length
      ? { hookProposals: (gen as { hookProposals?: ContentAsset["hookProposals"] }).hookProposals }
      : {}),
  } as ContentAsset;
}

/**
 * Server-side hook selection: first generated proposal whose resulting asset
 * passes the SAME validateHook gate the editor enforces. Returns the asset
 * with an APPROVED hook, or null when no proposal survives — the caller then
 * holds the draft (never publish hookless).
 */
export function attachBestHook(asset: ContentAsset, nowIso: string): ContentAsset | null {
  for (const proposal of asset.hookProposals ?? []) {
    const hooked: ContentAsset = {
      ...asset,
      hook: approveHook(newHookFromProposal(proposal, crypto.randomUUID(), nowIso), nowIso),
    };
    const v = validateHook(hooked);
    if (v.blockers.length === 0) return hooked;
  }
  return null;
}

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

type MonthlyCandidate = {
  opportunity: Opportunity;
} & ({ source: "board" | "generated" } | { source: "suggestion"; suggestion: DiscoverySuggestion });

/** Existing board items must still exist. A refill needs its original pending
 * suggestion, while live Discover must still own a new, unused ID. After the
 * write only the scheduler's own status/link changes are expected. */
function matchesMonthlyTopic(
  data: WorkspaceData,
  expected: Project,
  candidate: MonthlyCandidate,
  attached?: ContentAsset,
): boolean {
  const { opportunity } = candidate;
  const { id, projectId } = opportunity;
  const projects = Array.isArray(data.projects)
    ? (data.projects as Project[]).filter((p) => p?.id === expected.id)
    : [];
  const current = projects[0];
  if (
    !id ||
    projectId !== expected.id ||
    projects.length !== 1 ||
    current.websiteUrl !== expected.websiteUrl ||
    projectContentLanguage(current) !== projectContentLanguage(expected) ||
    !Array.isArray(data.opportunities ?? []) ||
    !Array.isArray(data.discoverySuggestions ?? [])
  )
    return false;

  const plan = (data.opportunities ?? []) as Opportunity[];
  const discovery = (data.discoverySuggestions ?? []) as DiscoverySuggestion[];
  const rows = plan.filter((o) => o?.id === id);
  const suggestions = discovery.filter((s) => s?.id === id);
  // A different ID can acquire the same topic while the model or the
  // workspace write is pending. Recheck at dispatch, every write and arming.
  if (candidate.source !== "board") {
    const keys = automaticTopicKeys(
      candidate.source === "suggestion" ? candidate.suggestion : opportunity,
    );
    const blocked = blockedRefillKeys(plan, discovery, {
      ownId: id,
      includePending: candidate.source === "generated",
    });
    if (!keys.length || keys.some((key) => blocked.has(key))) return false;
  }
  const fingerprint = (row: Opportunity | DiscoverySuggestion, project: Project) =>
    stableStringify({ ...row, language: draftContentLanguage(row.language, project) });
  try {
    const language = draftContentLanguage(opportunity.language, expected);
    if (attached) {
      const assets = Array.isArray(data.content)
        ? (data.content as ContentAsset[]).filter((a) => a?.id === attached.id)
        : [];
      if (
        assets.length !== 1 ||
        assets[0].projectId !== projectId ||
        assets[0].opportunityId !== id ||
        assets[0].sourceOpportunityId !== id ||
        assets[0].language !== language
      )
        return false;
    }
    if (candidate.source === "board" || attached) {
      const wanted = attached
        ? { ...opportunity, status: "drafting" as const, currentContentAssetId: attached.id }
        : opportunity;
      if (rows.length !== 1 || fingerprint(rows[0], current) !== fingerprint(wanted, expected))
        return false;
    } else if (rows.length) return false;
    if (candidate.source === "suggestion") {
      const wanted = attached
        ? { ...candidate.suggestion, status: "accepted" as const, acceptedOpportunityId: id }
        : candidate.suggestion;
      return (
        !candidate.suggestion.acceptedOpportunityId &&
        suggestions.length === 1 &&
        fingerprint(suggestions[0], current) === fingerprint(wanted, expected)
      );
    }
    return candidate.source !== "generated" || suggestions.length === 0;
  } catch {
    // An unsupported language cannot be silently replaced with the project default.
    return false;
  }
}

interface MonthlyScope {
  ownerId: string;
  projectId: string;
  cfg: AutoSchedulerConfig;
  revision: number;
}

/** A lease serializes runners. The owner can still disable or edit the schedule. */
async function monthlySnapshot({ ownerId, projectId, cfg, revision }: MonthlyScope) {
  const { readSchedulerControl } = await import("./weekly-preparation.server");
  const [control, row] = await Promise.all([
    readSchedulerControl({ ownerId, projectId }),
    readWorkspaceRow(ownerId),
  ]);
  if (!row || !Array.isArray(row.data.projects)) throw new Error("workspace_missing");
  const matches = (row.data.projects as Project[]).filter((p) => p?.id === projectId);
  if (
    control.engine !== "monthly" ||
    control.revision !== revision ||
    matches.length !== 1 ||
    JSON.stringify(enabledSchedulerConfig(matches[0].autoScheduler)) !== JSON.stringify(cfg)
  )
    return null;
  return { ws: row.data, project: matches[0] };
}

export async function runMonthlyAutoScheduler(now = new Date()): Promise<AutoScheduleRunSummary> {
  const planned = nextMonthOf(now);
  // Per-entity backend: list every workspace user (migrated ∪ legacy blob),
  // then assemble each doc via readWorkspaceRow — which also lazily backfills
  // stragglers, so the monthly run doubles as a migration sweep.
  const { listWorkspaceUserIds, readWorkspaceRow } = await import("./workspace.server");
  let userIds: string[];
  try {
    userIds = await listWorkspaceUserIds();
  } catch {
    throw new Error("auto_scheduler_workspace_scan_failed");
  }

  const db = await admin();
  const summary: AutoScheduleRunSummary = { planned, workspaces: 0, projects: [] };
  for (const userId of userIds) {
    let data: WorkspaceData;
    try {
      data = (await readWorkspaceRow(userId))?.data ?? {};
    } catch {
      continue; // one unreadable workspace must not kill the whole run
    }
    const projects = Array.isArray(data.projects) ? (data.projects as Project[]) : [];
    const enabled = projects.filter(
      (p) => typeof p?.id === "string" && p.autoScheduler?.enabled === true,
    );
    if (!userId || enabled.length === 0) continue;
    summary.workspaces++;
    for (const project of enabled) {
      let report: ProjectRunReport;
      let scope: MonthlyScope | undefined;
      try {
        const { readSchedulerControl } = await import("./weekly-preparation.server");
        const control = await readSchedulerControl({ ownerId: userId, projectId: project.id });
        if (control.engine !== "monthly") continue;
        const cfg = enabledSchedulerConfig(project.autoScheduler);
        if (!cfg) throw new Error("invalid_scheduler_config");
        const current = { ownerId: userId, projectId: project.id, cfg, revision: control.revision };
        const lease = await acquireSchedulerLease(
          userId,
          project.id,
          `${planned.year}-${String(planned.month).padStart(2, "0")}`,
        );
        // This snapshot and the queue and allowance checks below all precede
        // any paid work. A failure at this point can release our own token.
        const snapshot = await monthlySnapshot(current).catch(async (error) => {
          await releaseSchedulerLease(userId, project.id, lease);
          throw error;
        });
        if (!snapshot) {
          await releaseSchedulerLease(userId, project.id, lease);
          continue;
        }
        scope = current;
        report = await runForProject(current, snapshot, now, planned, lease);
        try {
          await releaseSchedulerLease(userId, project.id, lease);
        } catch (error) {
          throw new SchedulerPartialFailure(report, error);
        }
      } catch (e) {
        report =
          e instanceof SchedulerPartialFailure
            ? e.report
            : {
                projectId: project.id,
                projectName: project.businessName || project.name,
                mode:
                  project.autoScheduler?.mode === "auto_publish" ? "auto_publish" : "approve_first",
                slots: 0,
                remainingQuota: 0,
                target: 0,
                generated: 0,
                armed: 0,
                held: 0,
                quotaSkipped: 0,
                flaggedEmpty: 0,
                notes: [],
                // Only a verified monthly snapshot can authorize an error report.
                ...(scope?.cfg.summaryEmail ? { summaryEmailTo: scope.cfg.summaryEmail } : {}),
                error: e instanceof Error ? e.message : String(e),
              };
      }
      summary.projects.push(report);
      // Email + heartbeat PER PROJECT, not at the end: a run that exceeds the
      // cron HTTP timeout mid-way still reports every project it completed.
      if (scope && report.summaryEmailTo) {
        report.summaryEmailStatus = await sendSummaryEmail(scope, report, planned).catch(
          () => "unconfirmed" as const,
        );
        if (report.summaryEmailStatus !== "accepted") delete report.summaryEmailTo;
      }
      await db
        .rpc("record_cron_heartbeat", {
          job: "monthly-auto-scheduler",
          summary: {
            planned,
            projects: summary.projects.map((p) => ({
              id: p.projectId,
              generated: p.generated,
              armed: p.armed,
              held: p.held,
              quotaSkipped: p.quotaSkipped,
              summaryEmailStatus: p.summaryEmailStatus ?? null,
              error: p.error ?? null,
            })),
          } as unknown as Record<string, unknown>,
        })
        .then(
          () => undefined,
          () => undefined, // heartbeat is telemetry, never a failure reason
        );
    }
  }
  return summary;
}

async function runForProject(
  scope: MonthlyScope,
  { ws, project: savedProject }: { ws: WorkspaceData; project: Project },
  now: Date,
  planned: { year: number; month: number },
  lease: string,
): Promise<ProjectRunReport> {
  const { ownerId: userId, projectId, cfg } = scope;
  // Pin the original inputs before quota, sitemap or Discover can yield.
  const project = structuredClone(savedProject);
  const suggestions = structuredClone(
    (Array.isArray(ws.discoverySuggestions)
      ? (ws.discoverySuggestions as DiscoverySuggestion[])
      : []
    ).filter((s) => s?.projectId === projectId),
  );
  const services = (Array.isArray(ws.services) ? (ws.services as ServiceItem[]) : []).filter(
    (s) => (s as { projectId?: string }).projectId === projectId,
  );
  const content = Array.isArray(ws.content) ? (ws.content as ContentAsset[]) : [];
  const opportunities = structuredClone(
    (Array.isArray(ws.opportunities) ? (ws.opportunities as Opportunity[]) : []).filter(
      (o) => o?.projectId === projectId,
    ),
  );

  const report: ProjectRunReport = {
    projectId,
    projectName: project.businessName || project.name,
    mode: cfg.mode,
    slots: 0,
    remainingQuota: 0,
    target: 0,
    generated: 0,
    armed: 0,
    held: 0,
    quotaSkipped: 0,
    flaggedEmpty: 0,
    notes: [],
    ...(cfg.summaryEmail ? { summaryEmailTo: cfg.summaryEmail } : {}),
  };

  const website = project.websiteUrl;
  const liveMode = effectivePublishMode(project);
  const destination = (p: Project) =>
    stableStringify([
      effectivePublishMode(p),
      p.connectorType,
      p.defaultDestinationType,
      p.publishEndpoint,
      p.livePublishEndpoint,
      p.wordpress,
      p.shopify,
    ]);
  const originalTarget = destination(project);
  const sameTarget = (current: Project) =>
    current.websiteUrl === website &&
    (cfg.mode !== "auto_publish" || destination(current) === originalTarget);

  function contextChanged() {
    report.error = "scheduler_context_changed";
    report.flaggedEmpty = report.target - report.generated;
    report.held = report.generated - report.armed;
    delete report.summaryEmailTo;
    return false;
  }

  // Discover only: the pinned same-project Plan and Discover rows must still
  // match what the scheduler cloned before awaiting quota or sitemap.
  function pinnedRowsUnchanged(
    value: unknown,
    pinned: readonly Opportunity[] | readonly DiscoverySuggestion[],
  ): boolean {
    if (value === undefined || value === null) return pinned.length === 0;
    if (!Array.isArray(value)) return false;
    const rows = value.filter(
      (row: { projectId?: unknown } | null | undefined) => row?.projectId === projectId,
    );
    return stableStringify(rows) === stableStringify(pinned);
  }

  // Malformed non-null markers count as spent: a hint may only ever withhold paid work.
  function discoverySpent(p: Project): boolean {
    const marker: unknown = p.monthlyDiscoveryExhaustedFor;
    if (marker === undefined || marker === null) return false;
    return (
      typeof marker !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(marker) || marker >= plannedKey
    );
  }

  async function mayStartWork(topics: MonthlyCandidate[] = [], pinDiscovery = false) {
    await assertSchedulerLease(userId, projectId, lease);
    const current = await monthlySnapshot(scope);
    return (
      (current &&
        sameTarget(current.project) &&
        projectContentLanguage(current.project) === projectContentLanguage(project) &&
        topics.every((topic) => matchesMonthlyTopic(current.ws, project, topic)) &&
        (!pinDiscovery ||
          (!discoverySpent(current.project) &&
            pinnedRowsUnchanged(current.ws.opportunities, opportunities) &&
            pinnedRowsUnchanged(current.ws.discoverySuggestions, suggestions)))) ||
      contextChanged()
    );
  }
  // Expense admission is asynchronous. Check again at the actual provider
  // boundary, and remember a refusal even when the AI adapter remaps errors.
  let dispatchFailure: SchedulerPartialFailure | undefined;
  async function beforeDispatch(topics: MonthlyCandidate[], pinDiscovery = false) {
    if (dispatchFailure) throw dispatchFailure;
    try {
      if (!(await mayStartWork(topics, pinDiscovery))) throw new Error("scheduler_context_changed");
    } catch (error) {
      dispatchFailure = new SchedulerPartialFailure(report, error);
      throw dispatchFailure;
    }
  }

  // ---- 1. Slots, quota, target -------------------------------------------
  const plannedKey = `${planned.year}-${String(planned.month).padStart(2, "0")}`;
  // Only release a failed preflight. Once work can reach a provider an
  // ambiguous outcome must stay protected by the existing recovery path.
  let slots: ReturnType<typeof unfilledSchedulerSlots>;
  try {
    const booked = await bookedInstants(
      userId,
      projectId,
      content.filter((a) => a.projectId === projectId),
    );
    slots = unfilledSchedulerSlots(
      computeMonthlySlots(planned.year, planned.month, cfg),
      booked,
      monthlySchedulerDrafts(content, projectId, plannedKey),
    );
  } catch {
    await releaseSchedulerLease(userId, projectId, lease);
    throw new Error("Scheduler queue unavailable. Preparation paused.");
  }
  report.slots = slots.length;
  try {
    report.remainingQuota = await remainingAiUsage({ userId, bucket: "contentGeneration", now });
    if (!Number.isSafeInteger(report.remainingQuota) || report.remainingQuota < -1)
      throw new UsageUnavailableError("contentGeneration");
  } catch {
    await releaseSchedulerLease(userId, projectId, lease);
    throw new UsageUnavailableError("contentGeneration");
  }
  // Remaining quota already excludes prior usage. Remove delivered drafts from
  // calendar capacity first, then cap only the new work by remaining quota.
  report.target = runTarget(slots.length, report.remainingQuota);
  report.quotaSkipped = report.slots - report.target;
  if (report.quotaSkipped > 0) {
    report.notes.push(
      report.quotaSkipped === 1
        ? "The monthly content quota left one slot unfilled."
        : "The monthly content quota left " + report.quotaSkipped + " slots unfilled.",
    );
  }
  if (report.target === 0) return report;

  // ---- 2. Sitemap first (page-map rule: never let the model guess paths) --
  let liveProject = project;
  if (project.websiteUrl && !isSitemapInventoryFresh(project.sitemapInventory, now.getTime())) {
    try {
      if (!(await mayStartWork())) return report;
    } catch (error) {
      await releaseSchedulerLease(userId, projectId, lease);
      throw new SchedulerPartialFailure(report, error);
    }
    const inventory = await fetchSitemapInventoryCore(website).catch(() => null);
    if (inventory) liveProject = { ...project, sitemapInventory: inventory };
  }

  // ---- 3. Candidates (Planned → Queued → Discover refill) -----------------
  const candidates: MonthlyCandidate[] = selectMonthlyPlanTopics(opportunities, report.target).map(
    (opportunity) => ({ source: "board", opportunity }),
  );
  if (candidates.length < report.target) {
    const refill = refillableSuggestions(
      suggestions,
      report.target - candidates.length,
      opportunities,
    );
    for (const suggestion of refill) {
      candidates.push({
        source: "suggestion",
        suggestion,
        opportunity: suggestionToOpportunity(suggestion),
      });
    }
    const needed = report.target - candidates.length;
    const wantsDiscovery =
      needed > 0 && needsPaidDiscovery(opportunities, suggestions, report.target);
    if (wantsDiscovery && discoverySpent(project)) {
      report.notes.push(
        "Automatic paid discovery skipped because the stored exhaustion marker is malformed or covers this or a later planned month.",
      );
    } else if (wantsDiscovery) {
      try {
        if (!(await mayStartWork(candidates, true))) return report;
      } catch (error) {
        throw new SchedulerPartialFailure(report, error);
      }
      // Live Discover, exactly like the Plan page button.
      const fresh = await generateOpportunitiesCore(
        userId,
        {
          project: liveProject,
          services,
          existingTitles: [
            ...opportunities.filter(
              (o) => !o.deletedAt && typeof o.title === "string" && o.title.trim(),
            ),
            ...refill,
          ].map((o) => o.title),
        },
        { enforceLimit: true, beforeDispatch: () => beforeDispatch(candidates, true) },
      ).catch((error: unknown) => {
        if (report.error) return null;
        if (dispatchFailure) throw dispatchFailure;
        if (
          error instanceof UsageUnavailableError ||
          error instanceof UsageLimitError ||
          error instanceof AiExpenseUnavailableError
        )
          throw new SchedulerPartialFailure(report, error);
        return null;
      });
      if (report.error) return report;
      // Scan the full response before applying the slot limit. A duplicate
      // never displaces a later unique idea or triggers a second Discover.
      const seen = blockedRefillKeys(opportunities, suggestions, { includePending: true });
      const generatedFrom = candidates.length;
      for (const item of fresh?.opportunities ?? []) {
        if (!usableRefillTitle(item?.title)) continue;
        const opportunity = {
          ...item,
          id: crypto.randomUUID(),
          projectId,
          status: "captured",
          creationMode: "milo_discovery",
        } as Opportunity;
        // Match the source used by the owner-facing Discover action.
        if (!opportunity.primarySource && !opportunity.source)
          opportunity.primarySource = "services_products";
        const [key] = automaticTopicKeys(opportunity);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        candidates.push({ source: "generated", opportunity });
        if (candidates.length === report.target) break;
      }
      if (
        fresh &&
        !dispatchFailure &&
        Array.isArray(fresh.opportunities) &&
        fresh.opportunities.length > 0 &&
        candidates.length === generatedFrom
      ) {
        // Pure and idempotent: safe under CAS re-runs and under the single retry below.
        const markExhausted = (data: WorkspaceData): { data: WorkspaceData; result: boolean } => {
          const projects = Array.isArray(data.projects) ? (data.projects as Project[]) : [];
          const matches = projects.filter((p) => p?.id === projectId);
          const target = matches.length === 1 ? matches[0] : undefined;
          if (!target || !sameTarget(target)) return { data, result: false };
          // Same, later or malformed marker already suppresses: leave it untouched.
          if (discoverySpent(target)) return { data, result: true };
          return {
            data: {
              ...data,
              projects: projects.map((p) =>
                p === target ? { ...p, monthlyDiscoveryExhaustedFor: plannedKey } : p,
              ),
            },
            result: true,
          };
        };
        const assertMarkerLease = async () => {
          try {
            await assertSchedulerLease(userId, projectId, lease);
          } catch (error) {
            throw new SchedulerPartialFailure(report, error);
          }
        };
        let ack: { result: boolean; rev: number } | undefined;
        await assertMarkerLease();
        try {
          ack = await mutateWorkspace<boolean>(userId, markExhausted);
        } catch {
          // One retry of this idempotent mutation only, after a fresh lease check.
          await assertMarkerLease();
          try {
            ack = await mutateWorkspace<boolean>(userId, markExhausted);
          } catch {
            // Second exception: stays unconfirmed, no further attempts.
          }
        }
        // An acknowledgement is not proof of storage: confirm from a fresh row, read-only from here on.
        let confirmed = false;
        if (ack?.result === true && Number.isSafeInteger(ack.rev) && ack.rev >= 0) {
          for (let attempt = 0; attempt < 2; attempt += 1) {
            await assertMarkerLease();
            let row: { data: WorkspaceData; rev: number } | null = null;
            try {
              row = await readWorkspaceRow(userId);
            } catch {
              continue;
            }
            // Missing, unsafe or stale revision is not authoritative: one more read at most.
            if (!row || !Number.isSafeInteger(row.rev) || row.rev < ack.rev) continue;
            // Fresh authoritative row: decide once, fail closed on anything but a valid stored marker.
            const projects: unknown = row.data?.projects;
            const matches = Array.isArray(projects)
              ? (projects as Project[]).filter((p) => p?.id === projectId)
              : [];
            const target = matches.length === 1 ? matches[0] : undefined;
            const marker: unknown = target?.monthlyDiscoveryExhaustedFor;
            confirmed =
              target !== undefined &&
              sameTarget(target) &&
              typeof marker === "string" &&
              /^\d{4}-(0[1-9]|1[0-2])$/.test(marker) &&
              marker >= plannedKey;
            break;
          }
        }
        if (confirmed !== true) {
          throw new SchedulerPartialFailure(
            report,
            new Error("scheduler_discovery_marker_unconfirmed"),
          );
        }
      }
    }
  }
  report.flaggedEmpty = Math.max(0, report.target - candidates.length);
  if (report.flaggedEmpty > 0) {
    report.notes.push(
      `${report.flaggedEmpty} slot(s) left empty — Discover could not supply enough opportunities.`,
    );
  }
  if (candidates.length === 0) return report;

  // ---- 4. Generate, prepare and persist each article before moving on -----
  const nowIso = now.toISOString();
  const prepared: Array<{
    draft: ContentAsset;
    asset: ContentAsset;
    candidate: MonthlyCandidate;
    slot: ScheduleSlot;
    armable: boolean;
  }> = [];
  async function persistPrepared(p: (typeof prepared)[number], authorized: boolean) {
    const { candidate, asset, draft } = p;
    const { opportunity } = candidate;
    const persisted = await mutateWorkspace(userId, (data) => {
      const wsContent = Array.isArray(data.content) ? (data.content as ContentAsset[]) : [];
      const existing = wsContent.filter((a) => a.id === asset.id);
      // A recovery may already have saved and edited this receipt. Never
      // overwrite it or infer permission to arm from an existing asset ID.
      if (
        existing.length === 1 &&
        existing[0].projectId === projectId &&
        existing[0].opportunityId === opportunity.id
      )
        return { data, result: { retainDraft: true } };
      // Re-evaluate every CAS attempt. The model's result is already retained
      // for owner review even when it no longer belongs on this board.
      if (existing.length || !matchesMonthlyTopic(data, project, candidate))
        throw new Error("scheduler_context_changed");
      const wsProjects = data.projects as Project[];
      const current = wsProjects.find((item) => item?.id === projectId)!;
      const wsOpps = (data.opportunities ?? []) as Opportunity[];
      const wsSugs = (data.discoverySuggestions ?? []) as DiscoverySuggestion[];
      const retainDraft =
        !authorized ||
        !sameTarget(current) ||
        JSON.stringify(enabledSchedulerConfig(current.autoScheduler)) !== JSON.stringify(cfg);
      const drafted = (o: Opportunity): Opportunity => ({
        ...o,
        status: "drafting",
        currentContentAssetId: asset.id,
      });
      return {
        data: {
          ...data,
          projects:
            retainDraft || liveProject === project
              ? wsProjects
              : wsProjects.map((item) =>
                  item.id === projectId
                    ? { ...item, sitemapInventory: liveProject.sitemapInventory }
                    : item,
                ),
          content: [...wsContent, retainDraft ? draft : asset],
          opportunities:
            candidate.source === "board"
              ? wsOpps.map((o) => (o.id === opportunity.id ? drafted(o) : o))
              : [...wsOpps, drafted(opportunity)],
          ...(candidate.source === "suggestion"
            ? {
                discoverySuggestions: wsSugs.map((sug) =>
                  sug.id === opportunity.id
                    ? { ...sug, status: "accepted" as const, acceptedOpportunityId: sug.id }
                    : sug,
                ),
              }
            : {}),
        },
        result: { retainDraft },
      };
    });

    report.generated++;
    if (persisted.result.retainDraft) return contextChanged();
    if (!p.armable) return true;
    // Queue first. The exact workspace revision checked by the optional
    // source guard is also the revision required by the atomic queue RPC.
    try {
      const { armSchedulerPublication } = await import("./scheduler-approval.server");
      await armSchedulerPublication(
        userId,
        asset,
        liveProject,
        [...content, ...prepared.map((item) => item.asset), asset],
        lease,
        p.slot.publishAt,
        (data) => matchesMonthlyTopic(data, project, candidate, asset),
      );
    } catch (error) {
      if (error instanceof Error && error.message === "scheduler_context_changed")
        return contextChanged();
      report.notes.push(`"${asset.title}": queue insert failed — left as a ready draft.`);
      return true;
    }
    report.armed++;
    await mutateWorkspace(userId, (data) => {
      const wsContent = Array.isArray(data.content) ? (data.content as ContentAsset[]) : [];
      return {
        data: {
          ...data,
          content: wsContent.map((a) =>
            a.id === asset.id && a.projectId === projectId && a.opportunityId === opportunity.id
              ? {
                  ...a,
                  scheduledPublishAt: p.slot.publishAt,
                  scheduledPublishStatus: "pending" as const,
                }
              : a,
          ),
        },
        result: null,
      };
    }).catch(() => undefined); // mirror is UI-only; the queue row is the truth
    return true;
  }
  for (const [i, candidate] of candidates.entries()) {
    const { opportunity } = candidate;
    try {
      if (!(await mayStartWork([candidate]))) return report;
    } catch (error) {
      throw new SchedulerPartialFailure(report, error);
    }
    const slot = slots[i];
    let gen: Awaited<ReturnType<typeof generateContentCore>>;
    try {
      gen = await generateContentCore(
        userId,
        {
          project: liveProject,
          services,
          opportunity,
          assetType: "article",
        },
        { enforceLimit: true, beforeDispatch: () => beforeDispatch([candidate]) },
      );
    } catch (e) {
      if (report.error) return report;
      if (dispatchFailure) throw dispatchFailure;
      if (
        e instanceof GenerationResultUnavailableError ||
        e instanceof UsageUnavailableError ||
        e instanceof UsageLimitError ||
        e instanceof AiExpenseUnavailableError
      ) {
        report.error = e.message;
        report.notes.push(
          "AI work paused. Remaining slots need attention; already prepared drafts are retained.",
        );
        report.flaggedEmpty += candidates.length - i;
        break;
      }
      report.notes.push(
        `"${opportunity.title}": generation failed (${e instanceof Error ? e.message : "error"}) — slot left empty.`,
      );
      report.flaggedEmpty++;
      continue;
    }
    if (!gen?.markdown) {
      report.notes.push(`"${opportunity.title}": empty generation — slot left empty.`);
      report.flaggedEmpty++;
      continue;
    }
    let asset: ContentAsset = {
      ...buildAssetFromGeneration(gen, opportunity, liveProject, nowIso, plannedKey),
      autoSchedulerPlannedAt: slot.publishAt,
    };

    // Auto link resolution against the real page map (owner guardrail).
    const corpus = [...content, ...prepared.map((p) => p.asset)];
    const active = new Set(buildActiveInternalPaths(liveProject, corpus));
    const resolved = autoResolveInternalLinks(asset.markdown, active);
    asset = { ...asset, markdown: resolved.markdown };
    if (resolved.remapped.length || resolved.unlinked.length) {
      report.notes.push(
        `"${opportunity.title}": links auto-resolved (${resolved.remapped.length} remapped, ${resolved.unlinked.length} unlinked).`,
      );
    }

    // A returned article remains useful even when its owner has just paused
    // preparation. Keep the original proposals for review, without any approval.
    const draft = asset;
    let unavailable: Error | undefined;
    const authorized = await mayStartWork().catch((error) => {
      unavailable = error instanceof Error ? error : new Error("scheduler_context_unavailable");
      return false;
    });
    // Hook: approve the best generated proposal, or hold (never publish hookless).
    const hooked = authorized ? attachBestHook(asset, nowIso) : null;
    let armable = authorized && cfg.mode === "auto_publish" && liveMode === "manualLive";
    if (hooked) {
      asset = hooked;
    } else if (authorized) {
      armable = false;
      report.notes.push(`"${opportunity.title}": no valid hook proposal — held for review.`);
    }

    if (armable) {
      // Arm only what the fire-time gate will accept: same consent + blockers.
      const armedShape = { ...asset, status: "Approved" as const };
      const blockers = publishBlockers(armedShape, liveProject, [...corpus, armedShape]);
      if (blockers.length) {
        armable = false;
        report.notes.push(
          `"${opportunity.title}": held — publish blockers: ${blockers.map((b) => b.label).join("; ")}.`,
        );
      } else {
        asset = armedShape;
      }
    }
    const completed = { draft, asset, candidate, slot, armable };
    try {
      const stillAuthorized = await persistPrepared(completed, authorized);
      if (unavailable) throw unavailable;
      if (!stillAuthorized) return report;
    } catch (error) {
      if (error instanceof Error && error.message === "scheduler_context_changed") {
        contextChanged();
        report.notes.push("The topic changed. Review the retained result before using it.");
      }
      throw new SchedulerPartialFailure(report, error);
    }
    prepared.push(completed);
  }
  report.held = prepared.length - report.armed;
  return report;
}

function suggestionToOpportunity(sug: DiscoverySuggestion): Opportunity {
  const { status: _status, deduplicationKey: _k, generatedAt: _g, ...rest } = sug;
  return { ...(rest as Omit<Opportunity, "status">), status: "captured" } as Opportunity;
}

// ---------------------------------------------------------------------------
// Summary email (direct Resend — no user session in a cron context)
// ---------------------------------------------------------------------------

type SummaryStatus = NonNullable<ProjectRunReport["summaryEmailStatus"]>;
const inFlightSummaries = new Set<string>();

async function sendSummaryEmail(
  scope: MonthlyScope,
  report: ProjectRunReport,
  planned: { year: number; month: number },
): Promise<SummaryStatus> {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey || !report.summaryEmailTo || report.summaryEmailTo !== scope.cfg.summaryEmail)
    return "skipped";
  const monthLabel = `${planned.year}-${String(planned.month).padStart(2, "0")}`;
  const lines = [
    `<p><strong>${escapeHtml(report.projectName)}</strong> — auto-scheduler run for ${monthLabel}.</p>`,
    report.error && report.slots === 0
      ? ""
      : `<p>Slots: ${report.slots} · Quota at start: ${report.remainingQuota < 0 ? "unlimited" : report.remainingQuota} · Drafted: ${report.generated} · Armed: ${report.armed} · Held for review: ${report.held} · Empty: ${report.slots - report.generated}</p>`,
    report.mode === "approve_first"
      ? `<p>Nothing publishes until you approve it: review the drafts in Milo → Content, approve, and drop them on the calendar.</p>`
      : `<p>Armed articles go live automatically at their slot time. Anything held needs your review in Milo.</p>`,
    report.notes.length
      ? `<ul>${report.notes.map((n) => `<li>${escapeHtml(n)}</li>`).join("")}</ul>`
      : "",
    report.error ? `<p style="color:#b91c1c">Run error: ${escapeHtml(report.error)}</p>` : "",
  ];
  const body = JSON.stringify({
    from: "Milo Growth <noreply@milogrowth.com>",
    to: [report.summaryEmailTo],
    subject: `Milo auto-scheduler — ${report.projectName}: ${report.generated} drafted for ${monthLabel}`,
    html: lines.filter(Boolean).join("\n"),
  });
  // Identical overlapping calls share an in-flight guard and a provider key across
  // workers. Only the digest goes in the header, never an address or project ID.
  const bytes = new TextEncoder().encode(
    JSON.stringify([scope.ownerId, scope.projectId, monthLabel, body]),
  );
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const key =
    "monthly-summary-" + Array.from(digest, (n) => n.toString(16).padStart(2, "0")).join("");
  if (!(await monthlySnapshot(scope))) return "skipped";
  if (inFlightSummaries.has(key)) return "skipped";
  inFlightSummaries.add(key);
  try {
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      signal: AbortSignal.timeout(10_000),
      redirect: "error",
      headers: {
        Authorization: "Bearer " + apiKey,
        "Content-Type": "application/json",
        "Idempotency-Key": key,
      },
      body,
    });
    return response.ok ? "accepted" : "unconfirmed";
  } finally {
    inFlightSummaries.delete(key);
  }
}

function escapeHtml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}
