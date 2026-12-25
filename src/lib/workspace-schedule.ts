import { formatDateTimeLocalInput, parseDateTimeLocalInput } from "./format";
import { pipelineStage, scheduledUpdateAt } from "./pipeline";
import type { ContentAsset } from "./types";

/** Calendar targets are local days. Noon avoids the UTC rollover of date-only parsing. */
export function calendarDate(value?: string): Date | undefined {
  if (!value || value.startsWith("0000-")) return undefined;
  return parseDateTimeLocalInput(`${value}T12:00`) ?? undefined;
}

export function calendarKey(date: Date): string {
  return formatDateTimeLocalInput(date).slice(0, 10);
}

// Match schedule.functions.ts without bringing the server module into the browser.
const MIN_LEAD_MS = 5 * 60_000;

type ScheduleTime =
  { instant: Date; error: null } | { instant: null; error: "invalid" | "ambiguous" | "soon" };

export function scheduleTime(value: string, now = Date.now()): ScheduleTime {
  const instant = parseDateTimeLocalInput(value);
  if (!instant || instant.getFullYear() < 1) return { instant: null, error: "invalid" };

  // Date picks the first occurrence of a repeated local time. Check whether the
  // offset after a rollback maps a second instant to the exact same input.
  const later = new Date(instant.getTime() + 24 * 60 * 60_000);
  const rollbackMinutes = later.getTimezoneOffset() - instant.getTimezoneOffset();
  if (rollbackMinutes > 0) {
    const second = new Date(instant.getTime() + rollbackMinutes * 60_000);
    if (formatDateTimeLocalInput(second) === value) return { instant: null, error: "ambiguous" };
  }
  if (instant.getTime() - now < MIN_LEAD_MS) return { instant: null, error: "soon" };
  return { instant, error: null };
}

/** A pending update keeps its live stage but still needs a calendar entry. */
export function isOnCalendar(asset: ContentAsset): boolean {
  const now = Date.now();
  return pipelineStage({ asset, now }) === "armed" || Boolean(scheduledUpdateAt(asset, now));
}
