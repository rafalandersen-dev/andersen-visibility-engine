import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { z } from "zod";
import { weeklyPreparationSchema } from "./weekly-preparation";
import { sameControl } from "./weekly-control-review";
function requireOwner(expected: string, actual: string) {
  if (!actual || expected !== actual) throw new Error("scheduler_control_unavailable");
}
const project = z
  .object({
    expectedOwnerId: z.string().uuid(),
    projectId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  })
  .strict();
export const readSchedulerControlFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((v: unknown) => project.parse(v))
  .handler(async ({ data, context }) => {
    requireOwner(data.expectedOwnerId, context.userId);
    const { readSchedulerControl } = await import("./weekly-preparation.server");
    return readSchedulerControl({ ownerId: context.userId, projectId: data.projectId });
  });
export const setSchedulerControlFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((v: unknown) =>
    project
      .extend({
        expectedRevision: z.number().int().min(0).max(2147483645),
        engine: z.enum(["monthly", "weekly", "paused"]),
        preparation: weeklyPreparationSchema,
      })
      .parse(v),
  )
  .handler(async ({ data, context }) => {
    requireOwner(data.expectedOwnerId, context.userId);
    const { setSchedulerControl } = await import("./weekly-preparation.server");
    const { projectId, expectedRevision, engine, preparation } = data;
    const input = { expectedRevision, engine, preparation };
    return setSchedulerControl({ ownerId: context.userId, projectId }, input);
  });

export const readWeeklyPreparationFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((v: unknown) =>
    project.extend({ weekStart: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }).parse(v),
  )
  .handler(async ({ data, context }) => {
    requireOwner(data.expectedOwnerId, context.userId);
    const { readWeeklyPreparation, readSchedulerControl } =
      await import("./weekly-preparation.server");
    const scope = { ownerId: context.userId, projectId: data.projectId };
    const report = await readWeeklyPreparation(scope, data.weekStart);
    if (
      report.weekStart !== data.weekStart ||
      report.period !== "week:" + data.weekStart ||
      !sameControl(await readSchedulerControl(scope), report.control)
    ) {
      throw new Error("scheduler_control_unavailable");
    }
    return report;
  });

export const cancelWeeklySlotFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((v: unknown) => project.extend({ requestId: z.string().uuid() }).parse(v))
  .handler(async ({ data, context }) => {
    requireOwner(data.expectedOwnerId, context.userId);
    const { cancelWeeklySlot } = await import("./weekly-stage.server");
    return cancelWeeklySlot({ ownerId: context.userId, projectId: data.projectId }, data.requestId);
  });
