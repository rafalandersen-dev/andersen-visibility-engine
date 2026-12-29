import { nextMonthOf } from "./auto-scheduler";
import { enabledSchedulerConfig } from "./saved-scheduler-config";
import { z } from "zod";
import { forecastDemand, forecastBalance, type ForecastInput } from "./schedule-forecast";
import {
  forecastInput,
  forecastReceipt,
  type ForecastReceipt,
  type ForecastRequest,
} from "./schedule-forecast.contract";
import { readGenerationCapacity, type CapacityReader } from "./generation-capacity.server";

type Result = { data: unknown; error: unknown; count?: number | null };
interface Read extends PromiseLike<Result> {
  select(fields: string, options: { count: "exact" }): Read;
  eq(field: string, value: string): Read;
  in(field: string, values: string[]): Read;
  or(filter: string): Read;
  limit(max: number): Read;
  abortSignal(signal: AbortSignal): Read;
  retry(on: false): Read;
}
interface Store {
  from(table: string): Read;
  rpc(fn: "read_workspace_scheduler_controls", args: { p_user: string }): Pick<Read, "abortSignal">;
}
const unavailable = { status: "unavailable" } as const;
const id = z
  .string()
  .min(1)
  .max(200)
  .refine((s) => s === s.trim());
// Require every projected column. Validate the actual cadence only for enabled
// monthly siblings, since the selected project's proposed values replace it.
const field = z.unknown().refine((value) => value !== undefined);
const project = z
  .object({
    entity_id: id,
    id,
    enabled: z.boolean().nullable(),
    weekdays: field,
    timeZone: field,
    publishTime: field,
    mode: field,
  })
  .strict()
  .refine((p) => p.entity_id === p.id);
const asset = z
  .object({
    projectId: id,
    autoScheduledFor: z.string().nullable(),
    autoSchedulerPlannedAt: z.string().nullable(),
    scheduledPublishAt: z.string().nullable(),
  })
  .strict();
const queued = z
  .object({
    project_id: id,
    publish_at: z.string(),
    status: z.enum(["pending", "publishing", "review_required"]),
  })
  .strict();
const engines = z
  .array(z.object({ projectId: id, engine: z.enum(["monthly", "weekly", "paused"]) }).strict())
  .max(1000);
function exact<T extends z.ZodTypeAny>(response: Result, shape: T, limit: number): z.infer<T>[] {
  if (
    response.error !== null ||
    !Array.isArray(response.data) ||
    response.count !== response.data.length ||
    response.data.length > limit
  )
    throw Error("Incomplete planning snapshot");
  return z.array(shape).parse(response.data);
}
// Use only selected scheduling fields. In particular, never fall back to
// readWorkspaceRow: that path can migrate workspace data or load article bodies.
async function projected(
  userId: string,
  input: ForecastRequest,
  now: Date,
  signal: AbortSignal,
): Promise<ForecastReceipt> {
  new Intl.DateTimeFormat("en", { timeZone: input.timeZone });
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const db = supabaseAdmin as unknown as Store;
  const [settings, control] = await Promise.all([
    db
      .from("workspace_entities")
      .select(
        "entity_id,id:data->id,enabled:data->autoScheduler->enabled,weekdays:data->autoScheduler->weekdays,timeZone:data->autoScheduler->timeZone,publishTime:data->autoScheduler->publishTime,mode:data->autoScheduler->mode",
        { count: "exact" },
      )
      .eq("user_id", userId)
      .eq("collection", "projects")
      .limit(101)
      .abortSignal(signal)
      .retry(false),
    db
      .rpc("read_workspace_scheduler_controls", { p_user: userId })
      .abortSignal(signal)
      .retry(false),
  ]);
  if (control.error !== null || signal.aborted) return unavailable;
  const rows = exact(settings, project, 100);
  if (new Set(rows.map((p) => p.id)).size !== rows.length) return unavailable;
  const controls = engines.parse(control.data);
  if (new Set(controls.map((c) => c.projectId)).size !== controls.length) return unavailable;
  // A new project has no prior slots. Use an unpersisted unique identity
  // which cannot come from an existing project or the form.
  const projectId = input.projectId ?? crypto.randomUUID();
  if (input.projectId !== null) {
    if (!rows.some((p) => p.id === projectId)) return unavailable;
    const engine = controls.find((c) => c.projectId === projectId)?.engine;
    if (engine === "weekly" || engine === "paused") return { status: engine };
  }
  const projects: ForecastInput["projects"] = [{ id: projectId }];
  for (const row of rows) {
    if (row.id === projectId || row.enabled !== true) continue;
    const engine = controls.find((c) => c.projectId === row.id)?.engine;
    if (engine === "weekly" || engine === "paused") continue;
    // Missing JSON paths are returned as null for legacy partial schedules.
    // Malformed supplied values make the account total unverifiable.
    const autoScheduler = enabledSchedulerConfig({
      enabled: true,
      weekdays: row.weekdays ?? undefined,
      publishTime: row.publishTime ?? undefined,
      timeZone: row.timeZone ?? undefined,
      mode: row.mode ?? undefined,
    });
    if (!autoScheduler) return unavailable;
    projects.push({ id: row.id, autoScheduler });
  }
  // Use only server-derived dates in PostgREST expressions. A three-day
  // buffer covers wall-clock offsets on both the slot and the stored mirror.
  // A weekly draft held for review has a planned instant but no queue mirror.
  // Month-only held drafts count independently of their publication date.
  const { year, month } = nextMonthOf(now);
  const day = (monthIndex: number, date: number) =>
    new Date(Date.UTC(year, monthIndex, date)).toISOString().slice(0, 10);
  const from = day(month - 1, -2),
    until = day(month, 4),
    planned = day(month - 1, 1).slice(0, 7);
  const [content, queue, capacity] = await Promise.all([
    db
      .from("workspace_entities")
      .select(
        "projectId:data->projectId,autoScheduledFor:data->autoScheduledFor,autoSchedulerPlannedAt:data->autoSchedulerPlannedAt,scheduledPublishAt:data->scheduledPublishAt",
        { count: "exact" },
      )
      .eq("user_id", userId)
      .eq("collection", "content")
      .or(
        `data->>autoScheduledFor.eq.${planned},and(data->>autoSchedulerPlannedAt.gte.${from},data->>autoSchedulerPlannedAt.lt.${until}),and(data->>scheduledPublishAt.gte.${from},data->>scheduledPublishAt.lt.${until})`,
      )
      .limit(1001)
      .abortSignal(signal)
      .retry(false),
    db
      .from("scheduled_publishes")
      .select("project_id,publish_at,status", { count: "exact" })
      .eq("user_id", userId)
      .in("status", ["pending", "publishing", "review_required"])
      .or(`and(publish_at.gte.${from},publish_at.lt.${until})`)
      .limit(1001)
      .abortSignal(signal)
      .retry(false),
    readGenerationCapacity(userId, now, supabaseAdmin as unknown as CapacityReader, signal),
  ]);
  if (signal.aborted) return unavailable;
  const assets = exact(content, asset, 1000).map((a) => ({
    projectId: a.projectId,
    autoScheduledFor: a.autoScheduledFor ?? undefined,
    autoSchedulerPlannedAt: a.autoSchedulerPlannedAt ?? undefined,
    scheduledPublishAt: a.scheduledPublishAt ?? undefined,
  }));
  const scheduled = exact(queue, queued, 1000).map((q) => ({
    projectId: q.project_id,
    publishAt: q.publish_at,
    status: q.status,
  }));
  const demand = forecastDemand({
    projects,
    assets,
    scheduled,
    controls,
    now,
    projectId,
    proposed: {
      enabled: true,
      mode: "approve_first",
      publishTime: input.publishTime,
      timeZone: input.timeZone,
      weekdays: input.weekdays,
    },
  });
  if (!demand || signal.aborted) return unavailable;
  return forecastReceipt.parse({
    status: "ready",
    ...demand,
    usagePeriod: capacity.usagePeriod,
    balance: forecastBalance(
      demand.totalMissing,
      capacity.status === "verified" ? capacity.remaining : null,
    ),
  });
}

/** A read-only estimate for the authenticated account. Never authorizes a run. */
export async function readScheduleForecast(
  userId: string,
  raw: unknown,
  now = new Date(),
): Promise<ForecastReceipt> {
  const parsed = forecastInput.safeParse(raw);
  if (!parsed.success || userId !== parsed.data.expectedUserId || !Number.isFinite(now.getTime()))
    return unavailable;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      projected(userId, parsed.data, now, controller.signal),
      new Promise<typeof unavailable>((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          resolve(unavailable);
        }, 8500);
      }),
    ]);
  } catch {
    return unavailable;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
