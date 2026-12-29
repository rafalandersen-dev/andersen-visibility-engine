import { computeMonthlySlots, nextMonthOf, unfilledSchedulerSlots } from "./auto-scheduler";
import { enabledSchedulerConfig } from "./saved-scheduler-config";
import { instantKey } from "./schedule-instant";
import { schedulerPeriodSchema } from "./weekly-preparation";
import type { ContentAsset, Project, ScheduledPublish } from "./types";
import type { OperationalNotificationEvent } from "./operational-notifications";

export interface SchedulerDemand {
  projectId: string;
  title: string;
  timeZone: string;
  plannedPeriod: string;
  missing: number;
}

/** Held weekly drafts can straddle a month or year boundary. Let the slot
 * matcher intersect their actual instants with this month's cadence. Only a
 * matching month marker may reserve a legacy draft with no known instant. */
export function monthlySchedulerDrafts(
  content: readonly Pick<
    ContentAsset,
    "projectId" | "autoScheduledFor" | "autoSchedulerPlannedAt" | "scheduledPublishAt"
  >[],
  projectId: string,
  plannedPeriod: string,
) {
  return content.filter(
    (asset) =>
      asset.projectId === projectId &&
      (asset.autoScheduledFor === plannedPeriod ||
        (typeof asset.autoScheduledFor === "string" &&
          asset.autoScheduledFor.startsWith("week:") &&
          schedulerPeriodSchema.safeParse(asset.autoScheduledFor).success &&
          instantKey(asset.autoSchedulerPlannedAt ?? "") !== null)),
  );
}

/** Matches the monthly scheduler's preparation horizon and saved-draft accounting. */
export function schedulerDemand(args: {
  projects: Project[];
  assets: ContentAsset[];
  scheduled: ScheduledPublish[];
  now: Date;
}): SchedulerDemand[] {
  const planned = nextMonthOf(args.now);
  const plannedPeriod = `${planned.year}-${String(planned.month).padStart(2, "0")}`;
  return args.projects.flatMap((project) => {
    // Only eligible schedules generate work. Never create a default demand
    // or drop alerts for other projects because a saved schedule needs repair.
    const cfg = enabledSchedulerConfig(project.autoScheduler);
    if (!cfg) return [];
    const content = args.assets.filter((asset) => asset.projectId === project.id);
    const booked = args.scheduled
      .filter(
        (q) =>
          q.projectId === project.id &&
          ["pending", "publishing", "review_required"].includes(q.status),
      )
      .map((q) => q.publishAt);
    booked.push(
      ...content.flatMap((asset) => (asset.scheduledPublishAt ? [asset.scheduledPublishAt] : [])),
    );
    const missing = unfilledSchedulerSlots(
      computeMonthlySlots(planned.year, planned.month, cfg),
      booked,
      monthlySchedulerDrafts(content, project.id, plannedPeriod),
    ).length;
    return missing
      ? [
          {
            projectId: project.id,
            title: project.businessName || project.name,
            timeZone: cfg.timeZone,
            plannedPeriod,
            missing,
          },
        ]
      : [];
  });
}

export type GenerationCapacity =
  | { status: "verified"; remaining: number; usagePeriod: string }
  | { status: "unavailable"; usagePeriod: string };

/** A planning warning only: no quota reservation, execution or entitlement change. */
export function schedulerCapacityNotifications(
  demand: SchedulerDemand[],
  capacity: GenerationCapacity,
): OperationalNotificationEvent[] {
  const total = demand.reduce((sum, project) => sum + project.missing, 0);
  if (!total) return [];
  if (capacity.status === "verified" && (capacity.remaining === -1 || capacity.remaining >= total))
    return [];
  const kind =
    capacity.status === "verified" ? "generation_capacity_low" : "generation_capacity_unavailable";
  return demand.map((project) => ({
    key: JSON.stringify([project.projectId, kind, capacity.usagePeriod, project.plannedPeriod]),
    kind,
    projectId: project.projectId,
    targetId: project.projectId,
    title: project.title.slice(0, 300),
    dueAt: null,
    detail: {
      timeZone: project.timeZone,
      plannedPeriod: project.plannedPeriod,
      usagePeriod: capacity.usagePeriod,
      missing: project.missing,
      total,
      ...(capacity.status === "verified" ? { remaining: capacity.remaining } : {}),
    },
  }));
}
