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
import { forecastInput } from "./schedule-forecast.contract";
import type { ContentAsset, DiscoverySuggestion, Opportunity, Project, ServiceItem } from "./types";
import {
  AutoSchedulerConfig,
  autoResolveInternalLinks,
  computeMonthlySlots,
  nextMonthOf,
  normalizeAutoSchedulerConfig,
  refillableSuggestions,
  runTarget,
  unfilledSchedulerSlots,
  selectCandidates,
  type ScheduleSlot,
} from "./auto-scheduler";
import { GenerationResultUnavailableError } from "./generation-result.server";
import { generateContentCore, generateOpportunitiesCore } from "./ai.functions";
import { readWorkspaceRow, mutateWorkspace, type WorkspaceData } from "./workspace.server";
import { buildActiveInternalPaths } from "./publish-targets";
import { usesAtomicBookings } from "./booking-transaction.server";
import { publishBlockers } from "./checklist";
import { approveHook, newHookFromProposal, validateHook } from "./hook";
import { isSitemapInventoryFresh } from "./sitemap";
import { fetchSitemapInventoryCore } from "./sitemap.functions";
import { slugifyForPublish } from "./markdown";
import { remainingAiUsage, UsageLimitError, UsageUnavailableError } from "./ai-usage.server";
import { AiExpenseUnavailableError } from "./ai-expense.server";
import { contentLangToProjectLanguage } from "./onboarding";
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
  /** A submitted booking may already be live in the queue. Do not count
   * it as either a confirmed booking or a draft held for review. */
  unconfirmed?: number;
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
      held: Math.max(0, report.generated - report.armed - (report.unconfirmed ?? 0)),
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
    // P1-7 (2026-07-25): the opportunity's language wins; project is fallback.
    language:
      opp.language ??
      (project.primaryContentLanguage
        ? contentLangToProjectLanguage(project.primaryContentLanguage)
        : "English"),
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

// Legacy partial schedules may omit cadence fields. Reject malformed supplied
// values before claiming a lease instead of inventing new scheduling intent.
const monthlyConfig = z.object({
  enabled: z.literal(true),
  weekdays: forecastInput.shape.weekdays.optional(),
  publishTime: forecastInput.shape.publishTime.optional(),
  timeZone: forecastInput.shape.timeZone.optional(),
  mode: z.enum(["approve_first", "auto_publish"]).optional(),
  summaryEmail: z
    .string()
    .trim()
    .max(320)
    .pipe(z.union([z.literal(""), z.string().email()]))
    .optional(),
});
function savedConfig(project: Project) {
  const checked = monthlyConfig.safeParse(project.autoScheduler);
  return checked.success ? normalizeAutoSchedulerConfig(checked.data) : null;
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
    JSON.stringify(savedConfig(matches[0])) !== JSON.stringify(cfg)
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
        const cfg = savedConfig(project);
        if (!cfg) throw new Error("invalid_scheduler_config");
        // Validate configuration before acquiring a lease or spending on generation.
        if (cfg.mode === "auto_publish") usesAtomicBookings();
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
              ...(p.unconfirmed ? { unconfirmed: p.unconfirmed } : {}),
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
  { ws, project }: { ws: WorkspaceData; project: Project },
  now: Date,
  planned: { year: number; month: number },
  lease: string,
): Promise<ProjectRunReport> {
  const { ownerId: userId, projectId, cfg } = scope;
  const services = (Array.isArray(ws.services) ? (ws.services as ServiceItem[]) : []).filter(
    (s) => (s as { projectId?: string }).projectId === projectId,
  );
  const content = Array.isArray(ws.content) ? (ws.content as ContentAsset[]) : [];
  const opportunities = (
    Array.isArray(ws.opportunities) ? (ws.opportunities as Opportunity[]) : []
  ).filter((o) => o.projectId === projectId);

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

  async function mayStartWork() {
    if (!(await monthlySnapshot(scope))) {
      report.error = "scheduler_context_changed";
      report.flaggedEmpty = report.target - report.generated;
      report.held = report.generated - report.armed;
      delete report.summaryEmailTo;
      return false;
    }
    await assertSchedulerLease(userId, projectId, lease);
    return true;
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
      content.filter((a) => a.projectId === projectId && a.autoScheduledFor === plannedKey),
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
    const inventory = await fetchSitemapInventoryCore(project.websiteUrl).catch(() => null);
    if (inventory) liveProject = { ...project, sitemapInventory: inventory };
  }

  // ---- 3. Candidates (Planned → Queued → Discover refill) -----------------
  let candidates = selectCandidates(opportunities, report.target);
  const acceptedSuggestionIds: string[] = [];
  if (candidates.length < report.target) {
    const needed = report.target - candidates.length;
    const suggestions = (
      Array.isArray(ws.discoverySuggestions)
        ? (ws.discoverySuggestions as DiscoverySuggestion[])
        : []
    ).filter((sug) => sug.projectId === projectId);
    let refill = refillableSuggestions(suggestions, needed);
    if (refill.length < needed) {
      try {
        if (!(await mayStartWork())) return report;
      } catch (error) {
        throw new SchedulerPartialFailure(report, error);
      }
      // Live Discover, exactly like the Plan page button.
      const fresh = await generateOpportunitiesCore(
        userId,
        {
          project: liveProject,
          services,
          existingTitles: [...opportunities, ...candidates].map((o) => o.title),
        },
        { enforceLimit: true },
      ).catch((error: unknown) => {
        if (
          error instanceof UsageUnavailableError ||
          error instanceof UsageLimitError ||
          error instanceof AiExpenseUnavailableError
        )
          throw new SchedulerPartialFailure(report, error);
        return null;
      });
      if (fresh?.opportunities?.length) {
        const extra = (fresh.opportunities as Opportunity[])
          .slice(0, needed - refill.length)
          .map(
            (o) =>
              ({ ...o, id: crypto.randomUUID(), projectId, status: "captured" }) as Opportunity,
          );
        candidates = [...candidates, ...refill.map(suggestionToOpportunity), ...extra];
        acceptedSuggestionIds.push(...refill.map((sug) => sug.id));
        refill = [];
      }
    }
    if (refill.length) {
      candidates = [...candidates, ...refill.map(suggestionToOpportunity)];
      acceptedSuggestionIds.push(...refill.map((sug) => sug.id));
    }
    candidates = candidates.slice(0, report.target);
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
    asset: ContentAsset;
    opportunity: Opportunity;
    slot: ScheduleSlot;
    armable: boolean;
  }> = [];
  async function persistPrepared(batch: typeof prepared) {
    // Persist each completed article before starting another provider operation.
    // The booking step owns the schedule fields once the draft is saved.
    const acceptedAndDrafted = acceptedSuggestionIds.filter((id) =>
      batch.some((p) => p.opportunity.id === id),
    );
    const persisted = await mutateWorkspace(userId, (data) => {
      const wsContent = Array.isArray(data.content) ? (data.content as ContentAsset[]) : [];
      const wsOpps = Array.isArray(data.opportunities) ? (data.opportunities as Opportunity[]) : [];
      const wsSugs = Array.isArray(data.discoverySuggestions)
        ? (data.discoverySuggestions as DiscoverySuggestion[])
        : [];
      const wsProjects = Array.isArray(data.projects) ? (data.projects as Project[]) : [];
      const existingOppIds = new Set(wsOpps.map((o) => o.id));
      const existingAssetIds = new Set(wsContent.map((a) => a.id));
      const newOpps = batch
        .map((p) => p.opportunity)
        .filter((o) => !existingOppIds.has(o.id))
        .map((o) => ({ ...o, status: "drafting" }) as Opportunity);
      const newAssetIds = batch.map((p) => p.asset.id).filter((id) => !existingAssetIds.has(id));
      return {
        data: {
          ...data,
          projects:
            liveProject === project
              ? wsProjects
              : wsProjects.map((p) =>
                  p.id === projectId ? { ...p, sitemapInventory: liveProject.sitemapInventory } : p,
                ),
          content: [
            ...wsContent,
            // Re-runnable: never append an asset id twice on a mutation retry.
            ...batch.map((p) => p.asset).filter((a) => !existingAssetIds.has(a.id)),
          ],
          opportunities: [
            ...wsOpps.map((o) =>
              batch.some((p) => p.opportunity.id === o.id && newAssetIds.includes(p.asset.id))
                ? ({
                    ...o,
                    status: "drafting",
                    currentContentAssetId: batch.find((p) => p.opportunity.id === o.id)!.asset.id,
                  } as Opportunity)
                : o,
            ),
            ...newOpps.map((o) => ({
              ...o,
              currentContentAssetId: batch.find((p) => p.opportunity.id === o.id)?.asset.id,
            })),
          ],
          // A suggestion is consumed only when its article actually got drafted —
          // a failed generation must not burn it (it stays available next run).
          discoverySuggestions: wsSugs.map((sug) =>
            acceptedAndDrafted.includes(sug.id)
              ? { ...sug, status: "accepted" as const, acceptedOpportunityId: sug.id }
              : sug,
          ),
        },
        result: { newAssetIds },
      };
    });

    report.generated++;
    // ---- 6. Arm go-lives (auto_publish only) ----
    for (const p of batch) {
      // A recovery/owner save may have won while generation was returning.
      // Only a draft inserted by this mutation can inherit its auto approval.
      if (!p.armable || !persisted.result.newAssetIds.includes(p.asset.id)) continue;
      try {
        const { armSchedulerPublication } = await import("./scheduler-approval.server");
        const booking = await armSchedulerPublication(
          userId,
          p.asset,
          liveProject,
          [...content, ...prepared.map((item) => item.asset), p.asset],
          lease,
          p.slot.publishAt,
        );
        report.armed++;
        if (booking === "atomic") continue;
      } catch (error) {
        if (error instanceof Error && error.message === "schedule_unconfirmed") {
          report.unconfirmed = 1;
          report.notes.push(
            `The booking for "${p.asset.title}" may already be queued. Check the schedule before making changes.`,
          );
          // Stop this project, preserving the existing recovery path. Never
          // resubmit an admission or add a second mirror after a lost reply.
          throw error;
        }
        if (error instanceof Error && error.message === "publication_in_flight") {
          report.notes.push(
            `A previous send of "${p.asset.title}" is unresolved. Check publication history and the destination before scheduling or publishing it again.`,
          );
          continue;
        }
        report.notes.push(`Check the schedule and review "${p.asset.title}" before booking it.`);
        continue;
      }
      try {
        const { mirrorAutomaticBooking } = await import("./schedule-booking.server");
        await mirrorAutomaticBooking(
          userId,
          { projectId: liveProject.id, assetId: p.asset.id },
          p.slot.publishAt,
        );
      } catch {
        report.notes.push(
          "A booking was queued but its editor status could not be confirmed. Refresh the schedule before making changes.",
        );
      }
    }
  }
  for (const [i, opportunity] of candidates.entries()) {
    try {
      if (!(await mayStartWork())) return report;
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
        { enforceLimit: true },
      );
    } catch (e) {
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

    // Hook: approve the best generated proposal, or hold (never publish hookless).
    const hooked = attachBestHook(asset, nowIso);
    let armable = cfg.mode === "auto_publish";
    if (hooked) {
      asset = hooked;
    } else {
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
    const completed = { asset, opportunity, slot, armable };
    try {
      await persistPrepared([completed]);
    } catch (error) {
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
    subject: report.unconfirmed
      ? `Milo auto-scheduler — Check the ${monthLabel} schedule for ${report.projectName}`
      : `Milo auto-scheduler — ${report.projectName}: ${report.generated} drafted for ${monthLabel}`,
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
