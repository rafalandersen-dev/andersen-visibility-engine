import type { schedulerControlSchema } from "./weekly-preparation.server";
import type { z } from "zod";

export type Control = z.infer<typeof schedulerControlSchema>;
type Stage = { requestId: string; publishAt: string; state: string };
type Report = { weekStart: string; period: string; control: Control; stages: Stage[] };
type Refetch<T extends Report> = {
  isSuccess: boolean;
  isError: boolean;
  isFetching: boolean;
  fetchStatus: string;
  isPlaceholderData: boolean;
  data?: T;
};

export function sameControl(a: Control | undefined | null, b: Control, advance = 0) {
  return (
    !!a &&
    Number.isSafeInteger(a.revision) &&
    a.revision >= 0 &&
    a.revision === b.revision + advance &&
    a.engine === b.engine &&
    !!a.preparation &&
    !!b.preparation &&
    a.preparation.preparationWeekday === b.preparation.preparationWeekday &&
    a.preparation.preparationTime === b.preparation.preparationTime &&
    a.preparation.reviewLeadHours === b.preparation.reviewLeadHours
  );
}

export function currentReport<T extends Report>(query: Refetch<T>, week: string): T | undefined {
  if (
    query.isSuccess !== true ||
    query.isError !== false ||
    query.isFetching !== false ||
    query.fetchStatus !== "idle" ||
    query.isPlaceholderData !== false
  )
    return;
  const r = query.data;
  if (
    !r ||
    r.weekStart !== week ||
    r.period !== "week:" + week ||
    !r.control ||
    !Array.isArray(r.stages) ||
    new Set(r.stages.map((s) => s.requestId)).size !== r.stages.length
  )
    return;
  return r;
}

export function classifyReceipt(
  submitted: Control,
  receipt: Control | null,
  report: Report | undefined,
) {
  if (!report || report.control.revision <= submitted.revision) return "unknown";
  if (!sameControl(report.control, submitted, 1)) return "conflict";
  return sameControl(receipt, submitted, 1) ? "verified" : "unconfirmed";
}

function instant(value: string) {
  const ms = Date.parse(value);
  const match = /T\d\d:\d\d:\d\d(?:\.(\d{1,6}))?(?:Z|[+-]\d\d:\d\d)$/.exec(value);
  if (!Number.isFinite(ms) || !match) return null;
  return ms + ":" + (match[1] ?? "").padEnd(6, "0").slice(3);
}
/** The RPC cancels preparation for the whole instant. Each previously
 * observed request must still be accounted for at that instant. */
export function cancelledSlot(before: Stage[], selected: Stage, after: Stage[]) {
  const when = instant(selected.publishAt);
  if (
    !when ||
    !before.some((s) => s.requestId === selected.requestId && instant(s.publishAt) === when)
  )
    return false;
  const valid = (rows: Stage[]) =>
    new Set(rows.map((s) => s.requestId)).size === rows.length &&
    rows.every((s) => !!instant(s.publishAt));
  if (!valid(before) || !valid(after)) return false;
  const result = after.filter((s) => instant(s.publishAt) === when);
  return (
    result.every((s) => s.state === "cancelled") &&
    before
      .filter((s) => instant(s.publishAt) === when)
      .every((s) => result.some((r) => s.requestId === r.requestId))
  );
}
