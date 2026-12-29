import { z } from "zod";
const timestamp = z.string().max(32).datetime({ offset: true });
// Validate the calendar date before parsing. Convert only whole seconds through
// Date so PostgreSQL's six fractional digits survive an offset change.
export function instantKey(value: string): string | null {
  if (!timestamp.safeParse(value).success || value.startsWith("0000-")) return null;
  const parts = /^([^.]+?)(?:\.(\d{1,6}))?(Z|[+-](?:0\d|1[0-5]):?[0-5]\d)$/.exec(value);
  if (!parts) return null;
  const whole = Date.parse(parts[1] + parts[3]);
  return Number.isFinite(whole) ? whole + ":" + (parts[2] ?? "").padEnd(6, "0") : null;
}

/** Database time may carry microseconds even on the same millisecond. */
export function claimAtOrAfterSlot(publishAt: string, claimedAt?: string) {
  const due = instantKey(publishAt);
  const claim = instantKey(claimedAt ?? "");
  if (!due || !claim) return false;
  const [when, fraction] = due.split(":");
  const [at, micros] = claim.split(":");
  return Number(at) > Number(when) || (at === when && micros >= fraction);
}
