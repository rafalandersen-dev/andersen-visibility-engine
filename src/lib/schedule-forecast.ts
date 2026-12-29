import { z } from "zod";
import { nextMonthOf, type AutoSchedulerConfig } from "./auto-scheduler";
import { schedulerDemand } from "./scheduler-capacity";
import { validScheduleZone } from "./schedule-forecast.contract";
import { schedulerPeriodSchema } from "./weekly-preparation";
import type { ContentAsset, Project, ScheduledPublish } from "./types";

export interface ForecastInput {
  projects: Pick<Project, "id" | "autoScheduler">[];
  assets: Pick<
    ContentAsset,
    "projectId" | "autoScheduledFor" | "autoSchedulerPlannedAt" | "scheduledPublishAt"
  >[];
  scheduled: Pick<ScheduledPublish, "projectId" | "status" | "publishAt">[];
  controls: { projectId: string; engine: "monthly" | "weekly" | "paused" }[];
  now: Date;
  projectId: string;
  proposed: AutoSchedulerConfig;
}
export interface ForecastDemand {
  plannedPeriod: string;
  projectMissing: number;
  totalMissing: number;
}

const id = z
  .string()
  .min(1)
  .max(200)
  .refine((value) => value === value.trim());
const controls = z
  .array(z.object({ projectId: id, engine: z.enum(["monthly", "weekly", "paused"]) }))
  .max(1000);
// Ignore notification addresses and unrelated project data. Never invent a
// cadence by silently applying scheduler defaults to an incomplete proposal.
const cadence = z.object({
  enabled: z.literal(true),
  weekdays: z
    .array(z.number().int().min(1).max(7))
    .min(1)
    .max(7)
    .refine((days) => new Set(days).size === days.length),
  publishTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  timeZone: z.string().refine(validScheduleZone),
  mode: z.enum(["approve_first", "auto_publish"]),
});
const instant = z
  .string()
  .datetime({ offset: true })
  .refine((value) => Number.isFinite(Date.parse(value)));
const assetRows = z.array(
  z.object({
    projectId: id,
    autoScheduledFor: schedulerPeriodSchema.optional(),
    autoSchedulerPlannedAt: instant.optional(),
    scheduledPublishAt: instant.optional(),
  }),
);
const queueRows = z.array(
  z.object({
    projectId: id,
    status: z.enum([
      "pending",
      "publishing",
      "review_required",
      "cancelled",
      "failed",
      "published",
    ]),
    publishAt: instant,
  }),
);

/** Replace just the selected cadence for this preview. A missing control row is
 * monthly. An unavailable or ambiguous controls snapshot cannot be defaulted. */
export function forecastDemand(input: ForecastInput): ForecastDemand | null {
  const { projects, projectId, proposed, now } = input;
  if (!Array.isArray(projects) || !(now instanceof Date) || !Number.isFinite(now.getTime()))
    return null;
  const controlRows = controls.safeParse(input.controls);
  if (!controlRows.success) return null;
  const engines = new Map(controlRows.data.map((c) => [c.projectId, c.engine]));
  if (engines.size !== controlRows.data.length) return null;
  const seen = new Set<string>();
  const monthly: ForecastInput["projects"] = [];
  for (const project of projects) {
    if (!id.safeParse(project?.id).success || seen.has(project.id)) return null;
    seen.add(project.id);
    if ((engines.get(project.id) ?? "monthly") !== "monthly") continue;
    const cfg = project.id === projectId ? proposed : project.autoScheduler;
    if (cfg === undefined || cfg?.enabled === false) continue;
    const checked = cadence.safeParse(cfg);
    if (!checked.success) return null;
    monthly.push({ id: project.id, autoScheduler: checked.data });
  }
  if (!monthly.some((p) => p.id === projectId)) return null;
  const assets = assetRows.safeParse(input.assets);
  const scheduled = queueRows.safeParse(input.scheduled);
  if (!assets.success || !scheduled.success) return null;
  const { year, month } = nextMonthOf(now);
  try {
    // The existing planner's signature expects whole entities. Only its
    // scheduling fields are required for counts. Titles are never returned.
    const demand = schedulerDemand({
      projects: monthly,
      assets: assets.data,
      scheduled: scheduled.data,
      now,
    } as Parameters<typeof schedulerDemand>[0]);
    return {
      plannedPeriod: `${year}-${String(month).padStart(2, "0")}`,
      projectMissing: demand.find((p) => p.projectId === projectId)?.missing ?? 0,
      totalMissing: demand.reduce((total, row) => total + row.missing, 0),
    };
  } catch {
    // Invalid IANA zones make the shared monthly total unreliable.
    return null;
  }
}

export type ForecastBalance =
  | { status: "unknown" }
  | { status: "unlimited" }
  | { status: "verified"; remaining: number; shortfall: number; after: number };

/** Account-wide planning arithmetic only. A preview never reserves units. */
export function forecastBalance(
  totalMissing: number,
  remaining: number | null | undefined,
): ForecastBalance {
  if (
    !Number.isSafeInteger(totalMissing) ||
    totalMissing < 0 ||
    remaining == null ||
    !Number.isSafeInteger(remaining) ||
    remaining < -1
  )
    return { status: "unknown" };
  if (remaining === -1) return { status: "unlimited" };
  return {
    status: "verified",
    remaining,
    shortfall: Math.max(0, totalMissing - remaining),
    after: Math.max(0, remaining - totalMissing),
  };
}
