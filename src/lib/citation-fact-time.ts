import { instantKey } from "./schedule-instant";

export function compareFactTime(left: string, right: string) {
  const a = instantKey(left),
    b = instantKey(right);
  if (a === null || b === null) return null;
  const [x, u] = a.split(":"),
    [y, v] = b.split(":");
  return Math.sign(Number(x) - Number(y) || Number(u) - Number(v));
}

export function factCovers(interval: { validFrom: string; validUntil: string | null }, at: string) {
  const start = compareFactTime(at, interval.validFrom);
  return (
    start !== null &&
    start >= 0 &&
    (interval.validUntil === null || compareFactTime(at, interval.validUntil) === -1)
  );
}

/** Show every significant digit, including a boundary smaller than a millisecond. */
export function exactFactTime(input: string) {
  const key = instantKey(input);
  if (!key) return input;
  const [ms, micros] = key.split(":");
  const iso = new Date(Number(ms)).toISOString();
  const fraction = micros.replace(/0+$/, "");
  const clock = iso.slice(0, 19).replace("T", " ");
  return (fraction ? clock + "." + fraction : clock.replace(/:00$/, "")) + " UTC";
}
