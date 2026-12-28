import { z } from "zod";

// Only named time zones are portable between the browser and the scheduler.
// A fixed offset can also become wrong at the next daylight saving transition.
export function validScheduleZone(zone: unknown): zone is string {
  if (
    typeof zone !== "string" ||
    !zone ||
    zone.length > 96 ||
    zone.trim() !== zone ||
    /^[+-]/.test(zone)
  )
    return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

// The owner is a stale-session check only. No submitted plan, queue,
// allowance, project names, notification addresses or publication mode.
export const forecastInput = z
  .object({
    expectedUserId: z.string().uuid(),
    projectId: z
      .string()
      .regex(/^[A-Za-z0-9_-]{1,64}$/)
      .nullable(),
    weekdays: z
      .array(z.number().int().min(1).max(7))
      .min(1)
      .max(7)
      .refine((a) => a.length === new Set(a).size),
    publishTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
    timeZone: z.string().min(1).max(96).refine(validScheduleZone),
  })
  .strict();
export type ForecastRequest = z.infer<typeof forecastInput>;
const count = z.number().int().min(0).max(2147483647);
const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);
export const forecastReceipt = z.union([
  z.object({ status: z.enum(["weekly", "paused", "unavailable"]) }).strict(),
  z
    .object({
      status: z.literal("ready"),
      usagePeriod: month,
      plannedPeriod: month,
      projectMissing: count.max(31),
      totalMissing: count,
      balance: z.union([
        z.object({ status: z.enum(["unknown", "unlimited"]) }).strict(),
        z
          .object({
            status: z.literal("verified"),
            remaining: count,
            after: count,
            shortfall: count,
          })
          .strict(),
      ]),
    })
    .strict()
    .refine((r) => {
      const b = r.balance;
      const [year, m] = r.usagePeriod.split("-").map(Number);
      const next =
        m === 12 ? String(year + 1) + "-01" : year + "-" + String(m + 1).padStart(2, "0");
      return (
        r.totalMissing >= r.projectMissing &&
        r.plannedPeriod === next &&
        (b.status !== "verified" ||
          (b.shortfall === Math.max(0, r.totalMissing - b.remaining) &&
            b.after === Math.max(0, b.remaining - r.totalMissing)))
      );
    }),
]);
export type ForecastReceipt = z.infer<typeof forecastReceipt>;
