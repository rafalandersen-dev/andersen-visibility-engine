import type { ContentAsset, Opportunity, Project, ScheduledPublish } from "./types";
import {
  computeMonthlySlots,
  matchesScheduleSlot,
  normalizeAutoSchedulerConfig,
  zonedTimeToUtc,
} from "./auto-scheduler";
import { publishReadiness } from "./calendar-schedule";
import { opportunityLifecycleStatus } from "./opportunities";
import { effectivePublishMode } from "./publish-targets";
import { z } from "zod";
import { hasPriorPublication } from "./scheduled-published-updates";
import { matchesScheduledBooking } from "./publish-outcome";
import { instantKey } from "./schedule-instant";

const incidentId = z.string().uuid();
// A live article may have many old failed rows. Surface only a failed update
// tied to the exact booking. The worker may have parked the queue row without
// completing the workspace write, so also recognize the still-armed intent.
function failedUpdate(
  asset: ContentAsset,
  row: ScheduledPublish,
  queue: ScheduledPublish[],
): boolean {
  if (row.status !== "failed" || !incidentId.safeParse(row.id).success) return false;
  const slot = instantKey(row.publishAt);
  if (!slot) return false;
  if (asset.scheduledPublishStatus === "failed") {
    const ref = asset.scheduledUpdateFailure;
    if (
      !ref ||
      ref.queueId !== row.id ||
      instantKey(ref.publishAt) !== slot ||
      asset.scheduledPublishQueueId !== undefined ||
      asset.scheduledPublishAt !== undefined ||
      asset.scheduledPublishedUpdate !== undefined
    )
      return false;
  } else if (
    asset.scheduledPublishedUpdate?.queueId !== row.id ||
    !matchesScheduledBooking(asset, { queueId: row.id, publishAt: row.publishAt })
  )
    return false;
  // A later booking can already be in the queue while the article snapshot
  // is stale. Use creation order, not the intended publication date.
  const created = instantKey(row.createdAt);
  if (!created) return false;
  const [whole, fraction] = created.split(":");
  return !queue.some((other) => {
    if (other.assetId !== row.assetId || other === row) return false;
    if (other.id === row.id || ["pending", "publishing", "review_required"].includes(other.status))
      return true;
    const when = instantKey(other.createdAt);
    if (!when) return true;
    const [time, micros] = when.split(":");
    return Number(time) > Number(whole) || (time === whole && micros > fraction);
  });
}

export type OperationalNotificationKind =
  | "approval_due"
  | "publication_failed"
  | "manual_overdue"
  | "cadence_gap"
  | "scheduler_recovery"
  | "generation_capacity_low"
  | "generation_capacity_unavailable";
export interface OperationalNotificationEvent {
  key: string;
  kind: OperationalNotificationKind;
  projectId: string;
  targetId: string;
  title: string;
  dueAt: string | null;
  detail: {
    timeZone: string;
    missing?: number;
    total?: number;
    remaining?: number;
    plannedPeriod?: string;
    usagePeriod?: string;
    queueId?: string;
  };
}
function localDay(now: Date, zone: string) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const get = (k: string) => Number(parts.find((p) => p.type === k)?.value);
  return new Date(Date.UTC(get("year"), get("month") - 1, get("day")));
}
function deadline(value: string, timeZone: string): Date {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const [year, month, day] = value.split("-").map(Number);
    if (new Date(Date.UTC(year, month - 1, day)).toISOString().slice(0, 10) !== value)
      throw new Error("invalid_notification_deadline");
    return zonedTimeToUtc({ year, month, day, hour: 23, minute: 59 }, timeZone);
  }
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) throw new Error("invalid_notification_deadline");
  return date;
}
/** A saved weekly preparation stage (`read_weekly_preparation_stages`), with the
 * project and week it was read for. `state` is already `unknown` for a running stage
 * whose lease is gone. */
export interface WeeklyNotificationStage {
  projectId: string;
  period: string;
  publishAt: string;
  stage: "research" | "content" | "image";
  state: string;
  requestId: string;
  outputId: string | null;
  deliveredAt: string | null;
}
const WEEKLY_STAGES = ["research", "content", "image"] as const;
/** Server snapshot only; queued publication data must come from the queue table. */
export function operationalNotifications(args: {
  projects: Project[];
  assets: ContentAsset[];
  opportunities: Opportunity[];
  scheduled: ScheduledPublish[];
  now: Date;
  schedulerLeases?: Array<{
    projectId: string;
    plannedPeriod: string;
    status: "active" | "released" | "unknown";
    acquiredAt: string;
    leaseUntil: string;
  }>;
  /** Saved weekly stages for the current and next local week, read for weekly and
   * paused engines so pausing after preparation never hides saved work. */
  weeklyStages?: WeeklyNotificationStage[];
}): OperationalNotificationEvent[] {
  const events: OperationalNotificationEvent[] = [];
  for (const project of args.projects) {
    const cfg = normalizeAutoSchedulerConfig(project.autoScheduler);
    const timeZone = cfg.timeZone;
    const today = localDay(args.now, timeZone); // also validates the project's time zone
    const assets = args.assets.filter((a) => a.projectId === project.id);
    const byId = new Map(assets.map((a) => [a.id, a]));
    const queue = args.scheduled.filter((q) => q.projectId === project.id);
    const add = (
      kind: OperationalNotificationKind,
      targetId: string,
      title: string,
      dueAt: string | null,
      version: string,
      detail = {},
    ) => {
      events.push({
        key: JSON.stringify([project.id, kind, targetId, version]),
        kind,
        projectId: project.id,
        targetId,
        title: title.slice(0, 300),
        dueAt,
        detail: { timeZone, ...detail },
      });
    };
    for (const lease of args.schedulerLeases ?? []) {
      if (lease.projectId !== project.id || lease.status === "released") continue;
      if (lease.status === "active" && Date.parse(lease.leaseUntil) > args.now.getTime()) continue;
      add(
        "scheduler_recovery",
        project.id,
        `${project.businessName || project.name} · ${lease.plannedPeriod}`,
        lease.leaseUntil,
        lease.acquiredAt,
      );
    }
    // A replacement may be current while an older draft still owns the slot.
    // Use the queue and the same opportunity precedence as publish-outcome.
    const activeOpportunityIds = new Set<string>();
    for (const q of queue) {
      const asset = byId.get(q.assetId);
      if (!asset) continue;
      if (q.status === "failed") {
        if (hasPriorPublication(asset) && !failedUpdate(asset, q, queue)) continue;
      } else if (asset.livePublishStatus === "published") continue;
      const linkedId = asset.opportunityId ?? asset.sourceOpportunityId;
      if (linkedId && ["pending", "publishing", "review_required"].includes(q.status))
        activeOpportunityIds.add(linkedId);
      if (q.status === "failed") {
        add("publication_failed", asset.id, asset.title, q.publishAt, `${q.id}:${q.publishAt}`, {
          queueId: q.id,
        });
      }
      const left = Date.parse(q.publishAt) - args.now.getTime();
      if (
        q.status === "pending" &&
        left >= 0 &&
        left <= 24 * 60 * 60_000 &&
        asset.status !== "Approved" &&
        asset.status !== "Exported"
      ) {
        add(
          "approval_due",
          asset.id,
          asset.title,
          q.publishAt,
          `${q.id}:${q.publishAt}:${asset.updatedAt}`,
        );
      }
    }
    // Weekly preparation (CW): each draft the weekly agents actually saved and
    // delivered for a future slot asks for the owner's review once, through the
    // existing approval channel. Derived from retained+delivered stages, never from a
    // summary action. The key is stable per content stage, so the inbox and digest
    // deduplicate it across scans, edits and pause/resume; it resolves when the
    // draft is approved, rejected, exported, published, removed, cancelled or its slot
    // passes. `detail` records how many of the slot's stages were delivered.
    const weekly = (args.weeklyStages ?? []).filter((s) => s.projectId === project.id);
    for (const content of weekly) {
      if (
        content.stage !== "content" ||
        content.state !== "retained" ||
        !content.deliveredAt ||
        !content.outputId ||
        Date.parse(content.publishAt) <= args.now.getTime()
      )
        continue;
      const slot = weekly.filter(
        (s) =>
          s.period === content.period && Date.parse(s.publishAt) === Date.parse(content.publishAt),
      );
      if (slot.some((s) => s.state === "cancelled")) continue;
      const asset = byId.get(content.outputId);
      if (
        !asset ||
        asset.livePublishStatus === "published" ||
        ["Approved", "Rejected", "Exported"].includes(asset.status) ||
        events.some((e) => e.kind === "approval_due" && e.targetId === asset.id)
      )
        continue;
      const delivered = WEEKLY_STAGES.filter((stage) =>
        slot.some((s) => s.stage === stage && s.state === "retained" && s.deliveredAt),
      ).length;
      add("approval_due", asset.id, asset.title, content.publishAt, `weekly:${content.requestId}`, {
        plannedPeriod: content.period,
        total: WEEKLY_STAGES.length,
        missing: WEEKLY_STAGES.length - delivered,
      });
    }
    for (const opportunity of args.opportunities.filter((o) => o.projectId === project.id)) {
      if (
        !opportunity.dueAt ||
        opportunity.archivedAt ||
        opportunity.deletedAt ||
        opportunity.publishedAt ||
        ["published", "archived"].includes(opportunityLifecycleStatus(opportunity))
      )
        continue;
      const asset =
        byId.get(opportunity.currentContentAssetId ?? "") ??
        assets.find((a) => (a.opportunityId ?? a.sourceOpportunityId) === opportunity.id);
      if (asset?.livePublishStatus === "published") continue;
      const queued =
        asset &&
        queue.some(
          (q) =>
            q.assetId === asset.id &&
            ["pending", "publishing", "published", "review_required"].includes(q.status),
        );
      if (queued || (asset && queue.some((q) => q.assetId === asset.id && q.status === "failed")))
        continue;
      const due = deadline(opportunity.dueAt, timeZone);
      const left = due.getTime() - args.now.getTime();
      if (
        asset &&
        left >= 0 &&
        left <= 24 * 60 * 60_000 &&
        asset.status !== "Approved" &&
        asset.status !== "Exported" &&
        // One approval reminder per draft: a weekly slot reminder already covers it.
        !events.some((e) => e.kind === "approval_due" && e.targetId === asset.id)
      ) {
        add(
          "approval_due",
          asset.id,
          asset.title,
          due.toISOString(),
          `${opportunity.dueAt}:${asset.updatedAt}`,
        );
      } else if (
        left < 0 &&
        !activeOpportunityIds.has(opportunity.id) &&
        effectivePublishMode(project) !== "autoPublishApproved"
      ) {
        add(
          "manual_overdue",
          opportunity.id,
          opportunity.title,
          due.toISOString(),
          `${opportunity.dueAt}:${opportunity.version ?? 0}`,
        );
      }
    }
    // Cadence belongs only to an explicitly enabled schedule. Finite quota alone
    // never invents a promise to publish weekly. Next week is project-local Mon–Sun.
    if (!cfg.enabled) continue;
    const weekday = today.getUTCDay() || 7;
    const monday = new Date(today);
    monday.setUTCDate(today.getUTCDate() + 8 - weekday);
    const end = new Date(monday);
    end.setUTCDate(end.getUTCDate() + 7);
    const startDay = monday.toISOString().slice(0, 10),
      endDay = end.toISOString().slice(0, 10);
    const months = new Map(
      [monday, new Date(end.getTime() - 1)].map((d) => [
        `${d.getUTCFullYear()}-${d.getUTCMonth()}`,
        d,
      ]),
    );
    const slots = [...months.values()]
      .flatMap((d) => computeMonthlySlots(d.getUTCFullYear(), d.getUTCMonth() + 1, cfg))
      .filter((s) => s.localDate >= startDay && s.localDate < endDay);
    const missing = slots.filter(
      (slot) =>
        !queue.some((q) => {
          const asset = byId.get(q.assetId);
          return (
            matchesScheduleSlot(slot, q.publishAt) &&
            ["pending", "publishing", "published"].includes(q.status) &&
            (q.status === "published" ||
              (asset && publishReadiness(asset, project, args.assets).ready))
          );
        }),
    );
    if (missing.length)
      add(
        "cadence_gap",
        project.id,
        project.businessName || project.name,
        missing[0].publishAt,
        JSON.stringify([startDay, cfg.weekdays, cfg.publishTime, timeZone]),
        { missing: missing.length, total: slots.length },
      );
  }
  if (events.length > 500) throw new Error("notification_scan_too_large");
  return events;
}
