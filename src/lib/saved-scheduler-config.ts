import { z } from "zod";
import { normalizeAutoSchedulerConfig, type AutoSchedulerConfig } from "./auto-scheduler";
import { forecastInput } from "./schedule-forecast.contract";

// Older projects may omit fields. Only missing fields can use the defaults:
// an invalid saved value must never move a run to a different time or mode.
const savedSchedule = z.object({
  enabled: z.boolean().optional(),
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

export function savedSchedulerConfig(raw: unknown): AutoSchedulerConfig | null {
  const checked = savedSchedule.safeParse(raw === undefined ? {} : raw);
  return checked.success ? normalizeAutoSchedulerConfig(checked.data) : null;
}

export function enabledSchedulerConfig(raw: unknown): AutoSchedulerConfig | null {
  const schedule = savedSchedulerConfig(raw);
  return schedule?.enabled ? schedule : null;
}
