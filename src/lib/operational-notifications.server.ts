import { readWorkspaceRow } from "./workspace.server";
import { normalizeAutoSchedulerConfig } from "./auto-scheduler";
import { localWeekStart, schedulerPeriodSchema } from "./weekly-preparation";
import { z } from "zod";
import {
  operationalNotifications,
  type WeeklyNotificationStage,
} from "./operational-notifications";
import { readWeeklyStages } from "./weekly-stage.server";
import { schedulerDemand, schedulerCapacityNotifications } from "./scheduler-capacity";
import { readGenerationCapacity } from "./generation-capacity.server";
import { usagePeriod } from "./ai-usage.server";
import { operationalEmailAllowedFor } from "./operational-email-gate";
import type { Project, ContentAsset, Opportunity } from "./types";
const identity = z.string().min(1).max(200);
const entity = z.object({ id: identity }).passthrough();
const projectSchema = entity.extend({ name: z.string(), businessName: z.string() }).passthrough();
const assetSchema = entity
  .extend({
    projectId: identity,
    title: z.string(),
    status: z.string(),
    updatedAt: z.string().max(100),
  })
  .passthrough();
const opportunitySchema = entity
  .extend({ projectId: identity, title: z.string(), status: z.string() })
  .passthrough();
const queueSchema = z.object({
  id: identity,
  project_id: identity,
  asset_id: identity,
  publish_at: z.string().datetime({ offset: true }),
  status: z.enum(["pending", "publishing", "published", "failed", "cancelled", "review_required"]),
  attempts: z.number().int().nonnegative(),
  created_at: z.string(),
});
const leaseSchema = z.object({
  project_id: identity,
  planned_period: schedulerPeriodSchema,
  status: z.enum(["active", "released", "unknown"]),
  acquired_at: z.string().datetime({ offset: true }),
  lease_until: z.string().datetime({ offset: true }),
});
const snapshotSchema = z.object({
  projects: z.array(projectSchema).default([]),
  content: z.array(assetSchema).default([]),
  opportunities: z.array(opportunitySchema).default([]),
});
// An ambiguous scan could replace a real alert with a different title or
// resolve the current inbox by omission. Keep the last confirmed scan intact.
function uniqueIds(rows: ReadonlyArray<{ id: string }>) {
  if (new Set(rows.map((row) => row.id)).size !== rows.length)
    throw new Error("notification_identity_ambiguous");
}
type Response = { data: unknown; error: unknown; count?: number | null };
/** Never clear active alerts based on a silently truncated database response. */
function completeNotificationSource(
  response: Response,
): response is Response & { data: unknown[] } {
  return (
    !response.error &&
    Array.isArray(response.data) &&
    Number.isInteger(response.count) &&
    response.count! >= 0 &&
    response.count! <= 1000 &&
    response.data.length === response.count
  );
}
interface Query extends PromiseLike<Response> {
  select(columns: string, options?: { count: "exact" }): Query;
  eq(column: string, value: unknown): Query;
  order(column: string, options?: { ascending: boolean }): Query;
  limit(n: number): Query;
}
interface Admin {
  from(table: string): Query;
  rpc(name: string, args?: Record<string, unknown>): PromiseLike<Response>;
}
/** Bounds the per-scan weekly stage reads (two short RPCs per project). */
const MAX_WEEKLY_NOTIFICATION_PROJECTS = 50;
async function admin(): Promise<Admin> {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  return supabaseAdmin as unknown as Admin;
}
async function notificationOperation<T>(operation: PromiseLike<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("notification_operation_timeout")), 10000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
export async function refreshOperationalNotifications(
  userId: string,
  now = new Date(),
): Promise<boolean> {
  const row = await notificationOperation(readWorkspaceRow(userId));
  if (!row) return false; // unavailable source must never clear an existing inbox
  const snapshot = snapshotSchema.parse(row.data);
  uniqueIds(snapshot.projects);
  uniqueIds(snapshot.content);
  const db = await admin();
  const response = await notificationOperation(
    db
      .from("scheduled_publishes")
      .select("id,project_id,asset_id,publish_at,status,attempts,created_at", { count: "exact" })
      .eq("user_id", userId)
      .order("id")
      .limit(1001),
  );
  if (!completeNotificationSource(response)) throw new Error("notification_queue_unavailable");
  const scheduled = z
    .array(queueSchema)
    .parse(response.data)
    .map((r) => ({
      id: r.id,
      projectId: r.project_id,
      assetId: r.asset_id,
      publishAt: r.publish_at,
      status: r.status,
      attempts: r.attempts,
      createdAt: r.created_at,
    }));
  uniqueIds(scheduled);
  const leaseResponse = await notificationOperation(
    db
      .from("auto_scheduler_leases")
      .select("project_id,planned_period,status,acquired_at,lease_until", { count: "exact" })
      .eq("user_id", userId)
      .order("project_id")
      .limit(1001),
  );
  if (!completeNotificationSource(leaseResponse))
    throw new Error("notification_scheduler_unavailable");
  const schedulerLeases = z
    .array(leaseSchema)
    .parse(leaseResponse.data)
    .map((r) => ({
      projectId: r.project_id,
      plannedPeriod: r.planned_period,
      status: r.status,
      acquiredAt: r.acquired_at,
      leaseUntil: r.lease_until,
    }));
  const enabledProjects = snapshot.projects.filter(
    (p) => (p as unknown as Project).autoScheduler?.enabled === true,
  );
  let controls: Array<{ projectId: string; engine: "monthly" | "weekly" | "paused" }> = [];
  if (enabledProjects.length) {
    const response = await notificationOperation(
      db.rpc("read_workspace_scheduler_controls", { p_user: userId }),
    );
    if (response.error) throw new Error("notification_scheduler_control_unavailable");
    controls = z
      .array(
        z.object({ projectId: identity, engine: z.enum(["monthly", "weekly", "paused"]) }).strict(),
      )
      .max(1000)
      .parse(response.data);
    if (new Set(controls.map((c) => c.projectId)).size !== controls.length)
      throw new Error("notification_scheduler_control_unavailable");
  }
  const engine = (id: string) => controls.find((c) => c.projectId === id)?.engine ?? "monthly";
  // Saved weekly work for the current and next project-local week, for weekly AND
  // paused engines: pausing after preparation must not hide drafts awaiting review.
  // A failed read aborts the scan (like every other source) so it can never resolve
  // existing reminders by omission.
  const weeklyProjects = (enabledProjects as unknown as Project[]).filter((p) =>
    ["weekly", "paused"].includes(engine(p.id)),
  );
  if (weeklyProjects.length > MAX_WEEKLY_NOTIFICATION_PROJECTS)
    throw new Error("notification_scan_too_large");
  const weeklyStages: WeeklyNotificationStage[] = [];
  for (const project of weeklyProjects) {
    const current = localWeekStart(
      now,
      normalizeAutoSchedulerConfig(project.autoScheduler).timeZone,
    );
    const next = new Date(Date.parse(`${current}T00:00:00Z`) + 7 * 86400000)
      .toISOString()
      .slice(0, 10);
    for (const period of [`week:${current}`, `week:${next}`]) {
      const stages = await notificationOperation(
        readWeeklyStages({ ownerId: userId, projectId: project.id }, period, (name, args) =>
          db.rpc(name, args),
        ),
      );
      for (const s of stages)
        weeklyStages.push({
          projectId: project.id,
          period,
          publishAt: s.publishAt,
          stage: s.stage,
          state: s.state,
          requestId: s.requestId,
          outputId: s.outputId,
          deliveredAt: s.deliveredAt,
        });
    }
  }
  const notificationProjects = (snapshot.projects as unknown as Project[]).map((p) =>
    engine(p.id) === "paused"
      ? {
          ...p,
          autoScheduler: { ...normalizeAutoSchedulerConfig(p.autoScheduler), enabled: false },
        }
      : p,
  );
  const events = operationalNotifications({
    projects: notificationProjects,
    assets: snapshot.content as unknown as ContentAsset[],
    opportunities: snapshot.opportunities as unknown as Opportunity[],
    scheduled,
    schedulerLeases,
    weeklyStages,
    now,
  });
  const demand = schedulerDemand({
    projects: (snapshot.projects as unknown as Project[]).filter((p) => engine(p.id) === "monthly"),
    assets: snapshot.content as unknown as ContentAsset[],
    scheduled,
    now,
  });
  if (demand.length) {
    // A stalled allowance check must leave publication and approval alerts
    // available, just like a rejected read. Keep other source failures fatal.
    const controller = new AbortController();
    const capacity = await notificationOperation(
      readGenerationCapacity(userId, now, db, controller.signal),
    ).catch(() => {
      controller.abort();
      return { status: "unavailable", usagePeriod: usagePeriod(now) } as const;
    });
    events.push(...schedulerCapacityNotifications(demand, capacity));
  }
  if (events.length > 500) throw new Error("notification_scan_too_large");
  const synced = await notificationOperation(
    db.rpc("sync_operational_notifications", {
      p_user: userId,
      p_workspace_rev: row.rev,
      p_scanned_at: now.toISOString(),
      p_events: events,
    }),
  );
  if (synced.error || typeof synced.data !== "boolean")
    throw new Error("notification_sync_unavailable");
  if (
    synced.data &&
    process.env.OPERATIONAL_EMAIL_ENABLED === "true" &&
    operationalEmailAllowedFor(userId)
  ) {
    try {
      const queued = await notificationOperation(
        db.rpc("queue_operational_email_digest", { p_user: userId }),
      );
      if (queued.error) console.warn("Operational digest could not be queued");
    } catch {
      console.warn("Operational digest could not be queued");
    }
  }
  return synced.data;
}
export const notificationRowSchema = z
  .object({
    id: z.string().uuid(),
    project_id: identity,
    kind: z.enum([
      "approval_due",
      "publication_failed",
      "manual_overdue",
      "cadence_gap",
      "scheduler_recovery",
      "generation_capacity_low",
      "generation_capacity_unavailable",
    ]),
    target_id: identity,
    target_title: z.string(),
    due_at: z.string().nullable(),
    active: z.boolean(),
    read_at: z.string().nullable(),
    created_at: z.string(),
    detail: z.object({
      timeZone: z.string(),
      queueId: z.string().uuid().optional(),
      missing: z.number().optional(),
      total: z.number().optional(),
      remaining: z.number().int().nonnegative().optional(),
      plannedPeriod: schedulerPeriodSchema.optional(),
      usagePeriod: z
        .string()
        .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
        .optional(),
    }),
  })
  .superRefine((row, ctx) => {
    if (row.kind !== "generation_capacity_low" && row.kind !== "generation_capacity_unavailable")
      return;
    const d = row.detail;
    if (
      !d.plannedPeriod ||
      !d.usagePeriod ||
      !Number.isInteger(d.missing) ||
      !Number.isInteger(d.total) ||
      (d.missing ?? 0) < 1 ||
      (d.total ?? 0) < (d.missing ?? 0) ||
      (row.kind === "generation_capacity_low"
        ? d.remaining === undefined
        : d.remaining !== undefined)
    ) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "invalid_capacity_notification" });
    }
  });
export type OperationalNotificationRow = z.infer<typeof notificationRowSchema>;
export async function listOperationalNotifications(userId: string) {
  const db = await admin();
  const response = await db
    .from("operational_notifications")
    .select("id,project_id,kind,target_id,target_title,due_at,active,read_at,created_at,detail")
    .eq("user_id", userId)
    .eq("active", true)
    .order("created_at", { ascending: false })
    .limit(100);
  if (response.error) throw new Error("notifications_unavailable");
  return z.array(notificationRowSchema).parse(response.data);
}
/** Bounded, fair server sweep. No active browser session and no AI/email needed. */
export async function runOperationalNotificationSweep() {
  const db = await admin();
  const response = await notificationOperation(
    db.rpc("operational_notification_scan_targets", { p_limit: 20 }),
  );
  if (response.error) throw new Error("notification_targets_unavailable");
  const targets = z
    .array(z.object({ user_id: z.string().uuid() }))
    .max(20)
    .parse(response.data);
  const result = { scanned: 0, failed: 0, stale: 0 };
  await Promise.all(
    targets.map(async (target) => {
      try {
        if (await refreshOperationalNotifications(target.user_id)) result.scanned++;
        else result.stale++;
      } catch {
        result.failed++;
      }
    }),
  );
  return result;
}
