/**
 * Monthly Auto-Scheduler — pure planning logic (owner spec 2026-07-23).
 *
 * Each month (~25th, pg_cron) the server fills NEXT month's content calendar
 * for every project that opted in: compute the cadence slots, cap by the plan's
 * remaining monthly content quota, pick candidates from the Plan board, and
 * hand each one to the generation pipeline. This module is the deterministic
 * half of that job — slot math, candidate ordering, quota capping and automatic
 * internal-link resolution. It does NO I/O and touches no store, so every rule
 * the runner enforces is provable here.
 *
 * Hard guardrails (owner-stated) enforced by these functions:
 * - never exceed the plan quota (target = min(slots, remaining quota));
 * - never double-book a slot (already-booked instants are dropped first);
 * - never leave an unresolved internal link in auto mode (near-miss links are
 *   remapped to the closest real page, everything else is unlinked — the
 *   publish gate still re-checks at fire time).
 */
import type { ContentAsset, DiscoverySuggestion, Opportunity } from "./types";
import { opportunityDeduplicationKey, opportunityLifecycleStatus } from "./opportunities";
import {
  classifyInternalLinks,
  linkPathToTextAt,
  normalizeInternalPath,
  replaceLinkPathAt,
} from "./markdown";

// ---------------------------------------------------------------------------
// Config (persisted on Project.autoScheduler)
// ---------------------------------------------------------------------------

export interface AutoSchedulerConfig {
  enabled: boolean;
  /** ISO weekdays to publish on, 1=Mon..7=Sun. Owner default: Tue+Thu. */
  weekdays: number[];
  /** "HH:mm" local wall-clock time in `timeZone`. Owner default: 09:00. */
  publishTime: string;
  /** IANA zone the wall-clock time is anchored to (e.g. "Europe/Stockholm"). */
  timeZone: string;
  /** auto_publish arms real go-lives; approve_first holds at Ready for the owner. */
  mode: "auto_publish" | "approve_first";
  /** Recipient of the run-summary email; empty → no email. */
  summaryEmail?: string;
}

export const AUTO_SCHEDULER_DEFAULTS: Omit<AutoSchedulerConfig, "enabled"> = {
  weekdays: [2, 4],
  publishTime: "09:00",
  timeZone: "Europe/Stockholm",
  mode: "approve_first",
};

/** Normalise a possibly-partial persisted config against the defaults. */
export function normalizeAutoSchedulerConfig(
  raw: Partial<AutoSchedulerConfig> | undefined,
): AutoSchedulerConfig {
  const weekdays = (raw?.weekdays ?? AUTO_SCHEDULER_DEFAULTS.weekdays)
    .filter((d) => Number.isInteger(d) && d >= 1 && d <= 7)
    .sort((a, b) => a - b);
  return {
    enabled: raw?.enabled === true,
    weekdays: weekdays.length ? [...new Set(weekdays)] : [...AUTO_SCHEDULER_DEFAULTS.weekdays],
    publishTime: /^([01]\d|2[0-3]):[0-5]\d$/.test(raw?.publishTime ?? "")
      ? (raw!.publishTime as string)
      : AUTO_SCHEDULER_DEFAULTS.publishTime,
    timeZone: raw?.timeZone?.trim() || AUTO_SCHEDULER_DEFAULTS.timeZone,
    mode: raw?.mode === "auto_publish" ? "auto_publish" : "approve_first",
    ...(raw?.summaryEmail?.trim() ? { summaryEmail: raw.summaryEmail.trim() } : {}),
  };
}

// ---------------------------------------------------------------------------
// Timezone math — zoned wall-clock → UTC instant, no dependencies
// ---------------------------------------------------------------------------

/**
 * The zone's UTC offset (ms) at a given instant, via Intl. Two-pass below makes
 * this exact across DST transitions for every real publish time.
 */
function zoneOffsetMs(instant: Date, timeZone: string): number {
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
  const parts: Record<string, number> = {};
  for (const p of dtf.formatToParts(instant)) {
    if (p.type !== "literal") parts[p.type] = Number(p.value);
  }
  const asUtc = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour === 24 ? 0 : parts.hour,
    parts.minute,
    parts.second,
  );
  return asUtc - instant.getTime();
}

type WallTime = { year: number; month: number; day: number; hour: number; minute: number };

/** Round-trip the offsets on either side of the requested calendar day.
 * A gap has no real instant. A fold has two, including half-hour rollbacks.
 * Plan the first occurrence and honor a pre-existing booking of either. */
export function wallTimeInstants(local: WallTime, timeZone: string): Date[] {
  const guess = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute);
  const day = 86_400_000;
  const offsets = new Set(
    [guess - day, guess, guess + day].map((t) => zoneOffsetMs(new Date(t), timeZone)),
  );
  return [...offsets]
    .map((offset) => new Date(guess - offset))
    .filter((utc) => utc.getTime() + zoneOffsetMs(utc, timeZone) === guess)
    .sort((a, b) => a.getTime() - b.getTime());
}

/**
 * The UTC instant at which `timeZone`'s wall clock reads the given local time.
 * Throws on an unknown zone (the runner catches per-project and reports).
 */
export function zonedTimeToUtc(
  local: { year: number; month: number; day: number; hour: number; minute: number },
  timeZone: string,
): Date {
  const guess = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute);
  const offset1 = zoneOffsetMs(new Date(guess), timeZone);
  const offset2 = zoneOffsetMs(new Date(guess - offset1), timeZone);
  return new Date(guess - offset2);
}

// ---------------------------------------------------------------------------
// Slot computation
// ---------------------------------------------------------------------------

export interface ScheduleSlot {
  /** UTC instant, ISO with Z — the exact string handed to the schedule queue. */
  publishAt: string;
  /** Local calendar day "YYYY-MM-DD" in the project zone, for emails/UI. */
  localDate: string;
  /** Other UTC instant for an already occupied repeated wall time. */
  repeatedAt?: string;
}

const bookedMinute = (value?: string) => (value ? Math.floor(Date.parse(value) / 60_000) : NaN);

/** Reservations use the project wall minute. Never use this comparison to
 * authorize a stage, an approval or a dispatch at a different instant. */
export function matchesScheduleSlot(slot: ScheduleSlot, value?: string) {
  const minute = bookedMinute(value);
  return minute === bookedMinute(slot.publishAt) || minute === bookedMinute(slot.repeatedAt);
}

/**
 * All cadence slots in the given month (1-12), sorted ascending. Instants that
 * collide (to the minute) with `bookedInstants` are dropped — the never-double-
 * book guardrail; booked = pending scheduled_publishes + already-live mirrors.
 */
export function computeMonthlySlots(
  year: number,
  month: number,
  config: Pick<AutoSchedulerConfig, "weekdays" | "publishTime" | "timeZone">,
  bookedInstants: Iterable<string> = [],
): ScheduleSlot[] {
  const [hour, minute] = config.publishTime.split(":").map(Number);
  const booked = new Set(Array.from(bookedInstants, bookedMinute).filter(Number.isFinite));
  const slots: ScheduleSlot[] = [];
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  for (let day = 1; day <= daysInMonth; day++) {
    // ISO weekday of the local calendar day (zone-independent — a calendar
    // date has the same weekday everywhere).
    const isoWeekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay() || 7;
    if (!config.weekdays.includes(isoWeekday)) continue;
    const instants = wallTimeInstants({ year, month, day, hour, minute }, config.timeZone);
    if (!instants.length || instants.some((utc) => booked.has(Math.floor(utc.getTime() / 60_000))))
      continue;
    slots.push({
      publishAt: instants[0].toISOString(),
      ...(instants[1] ? { repeatedAt: instants[1].toISOString() } : {}),
      localDate: `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`,
    });
  }
  return slots;
}

/** The {year, month} of the month AFTER the instant (the month being planned). */
export function nextMonthOf(now: Date): { year: number; month: number } {
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth() + 1; // 1-12
  return m === 12 ? { year: y + 1, month: 1 } : { year: y, month: m + 1 };
}

// ---------------------------------------------------------------------------
// Candidate selection (owner: Planned → Queued → top Ideas)
// ---------------------------------------------------------------------------

const IMPACT_RANK = { high: 0, medium: 1, low: 2 } as const;
const PRIORITY_RANK = { High: 0, Medium: 1, Low: 2 } as const;

function candidateRank(o: Opportunity): number {
  const impact = o.businessImpact ? IMPACT_RANK[o.businessImpact] : 1;
  const priority = PRIORITY_RANK[o.priority] ?? 1;
  return impact * 10 + priority;
}

function openPlanSlot(row: Opportunity) {
  const stage = opportunityLifecycleStatus(row);
  return (stage === "prioritized" || stage === "captured") && !row.currentContentAssetId;
}

function usableTopic(row: Opportunity | DiscoverySuggestion) {
  return (
    row &&
    !row.deletedAt &&
    typeof row.title === "string" &&
    !!row.title.trim() &&
    typeof row.id === "string" &&
    !!row.id.trim() &&
    typeof row.projectId === "string" &&
    !!row.projectId.trim()
  );
}

/**
 * Pick up to `target` opportunities to draft, in the owner's order: the
 * prioritized column first, then captured, each ranked by business impact then
 * priority. Only pre-drafting stages qualify — anything already drafting,
 * scheduled or beyond is someone's active work and is never touched. An
 * opportunity that already has a content asset is skipped (its draft exists;
 * regenerating would overwrite human work).
 */
export function selectCandidates(opportunities: Opportunity[], target: number): Opportunity[] {
  const eligible = opportunities.filter(openPlanSlot);
  const stageRank = (o: Opportunity) => (opportunityLifecycleStatus(o) === "prioritized" ? 0 : 1);
  return eligible
    .sort((a, b) => stageRank(a) - stageRank(b) || candidateRank(a) - candidateRank(b))
    .slice(0, Math.max(0, target));
}

/** Preserve every explicit owner choice, even with equal titles. Apply the
 * monthly eligibility filter here rather than changing weekly research's
 * separate paid fallback when its board selection is empty. */
export function selectMonthlyPlanTopics(opportunities: Opportunity[], target: number) {
  return selectCandidates(
    opportunities.filter((o) => usableTopic(o) && !o.archivedAt),
    target,
  );
}

/** Never add a paid Discover call solely because a duplicate or unusable
 * entry was filtered out. Count the slots already supplied to the scheduler
 * before applying the stricter automatic refill checks. */
export function needsPaidDiscovery(
  opportunities: Opportunity[],
  suggestions: DiscoverySuggestion[],
  target: number,
) {
  const supplied = new Set(
    suggestions.filter((s) => s.status === "suggested").map((s) => s.deduplicationKey || s.title),
  );
  return opportunities.filter(openPlanSlot).length + supplied.size < target;
}

/** Match Plan acceptance by normalized project/source/title. Recompute the
 * key even for old suggestions carrying a stale or opaque discovery key.
 * Retain that key as an alias, restricted to this project and source. */
export function automaticTopicKeys(row: Opportunity | DiscoverySuggestion): string[] {
  if (!usableTopic(row)) return [];
  const topic = { ...row, status: "captured" as const };
  const key = opportunityDeduplicationKey(topic);
  const stored = "deduplicationKey" in row ? row.deduplicationKey : undefined;
  if (typeof stored !== "string" || !stored.trim() || stored === key) return [key];
  const scope = opportunityDeduplicationKey({ ...topic, title: "" });
  return [key, stored.startsWith(scope) ? stored : JSON.stringify([scope, stored])];
}

/** AI normalization substitutes this numbered title when no usable topic was
 * returned. It may be shown for review but must never trigger automatic work. */
export function usableRefillTitle(title: unknown): title is string {
  return (
    typeof title === "string" && !!title.trim() && !/^SEO\s+opportunity\s+\d+$/i.test(title.trim())
  );
}

/** Dismissals are owner decisions. An accepted suggestion also owns its old
 * discovery key as long as its Plan row is still active, even after a rename.
 * When checking a saved draft, ignore only its own row and acceptance. */
export function blockedRefillKeys(
  opportunities: Opportunity[],
  suggestions: DiscoverySuggestion[],
  options: { ownId?: string; includePending?: boolean } = {},
) {
  const keys = new Set<string>();
  const active = new Set<string>();
  for (const row of opportunities) {
    if (!row || row.deletedAt) continue;
    active.add(JSON.stringify([row.projectId, row.id]));
    if (row.id !== options.ownId) automaticTopicKeys(row).forEach((key) => keys.add(key));
  }
  for (const s of suggestions) {
    if (!s || s.deletedAt || s.id === options.ownId) continue;
    const linked =
      s.acceptedOpportunityId && active.has(JSON.stringify([s.projectId, s.acceptedOpportunityId]));
    if (s.status === "dismissed" || linked || (options.includePending && s.status === "suggested"))
      automaticTopicKeys(s).forEach((key) => keys.add(key));
  }
  return keys;
}

/** Select pending suggestions in stored order before spending any draft
 * quota. Active Plan rows block refills even if already in progress. */
export function refillableSuggestions(
  suggestions: DiscoverySuggestion[],
  needed: number,
  opportunities: Opportunity[] = [],
): DiscoverySuggestion[] {
  if (!Number.isSafeInteger(needed) || needed <= 0) return [];
  const seen = blockedRefillKeys(opportunities, suggestions);
  const out: DiscoverySuggestion[] = [];
  for (const s of suggestions) {
    if (
      s?.status !== "suggested" ||
      !usableRefillTitle(s.title) ||
      s.acceptedOpportunityId ||
      s.currentContentAssetId ||
      s.archivedAt ||
      s.publishedAt ||
      s.canonicalUrl
    )
      continue;
    const keys = automaticTopicKeys(s);
    if (!keys.length || keys.some((key) => seen.has(key))) continue;
    keys.forEach((key) => seen.add(key));
    out.push(s);
    if (out.length >= needed) break;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Automatic internal-link resolution
// ---------------------------------------------------------------------------

/** Path similarity in [0,1]: shared /-segment tokens (order-insensitive Dice). */
function pathSimilarity(a: string, b: string): number {
  const tokens = (p: string) =>
    p
      .toLowerCase()
      .split(/[/\-_]+/)
      .filter(Boolean);
  const ta = tokens(a);
  const tb = new Set(tokens(b));
  if (!ta.length || !tb.size) return 0;
  const shared = ta.filter((t) => tb.has(t)).length;
  return (2 * shared) / (ta.length + tb.size);
}

/** Minimum similarity for a near-miss remap; below this the link is unlinked. */
const REMAP_THRESHOLD = 0.55;

/** The closest real path to a broken one, or null when nothing is close enough. */
export function closestKnownPath(broken: string, knownPaths: Iterable<string>): string | null {
  let best: string | null = null;
  let bestScore = 0;
  for (const known of knownPaths) {
    const score = pathSimilarity(broken, known);
    if (score > bestScore || (score === bestScore && best && known < best)) {
      best = known;
      bestScore = score;
    }
  }
  return bestScore >= REMAP_THRESHOLD ? best : null;
}

export interface AutoResolveResult {
  markdown: string;
  /** oldPath → newPath remaps applied (near-miss to a real page). */
  remapped: Array<{ from: string; to: string }>;
  /** Paths whose links were converted to plain text (nothing close enough). */
  unlinked: string[];
}

/**
 * Resolve every UNRESOLVED internal link without a human click: a near-miss is
 * remapped to the closest real page in the active path set, anything else is
 * unlinked (text kept, link dropped) — an auto-drafted article must never sit
 * hard-blocked on links nobody is around to fix. One occurrence per pass,
 * re-classifying after each rewrite, so occurrence indices never go stale
 * (the exact bug class PR #15 fixed in the manual resolver).
 */
export function autoResolveInternalLinks(
  markdown: string,
  activePaths: Set<string>,
): AutoResolveResult {
  const normalizedActive = new Set([...activePaths].map(normalizeInternalPath));
  const remapped: Array<{ from: string; to: string }> = [];
  const unlinked: string[] = [];
  let md = markdown;
  // Bounded: each pass strictly reduces the unresolved count by one.
  for (let guard = 0; guard < 200; guard++) {
    const unresolved = classifyInternalLinks(md, normalizedActive, new Set()).find(
      (l) => l.state === "UNRESOLVED",
    );
    if (!unresolved) break;
    const to = closestKnownPath(unresolved.path, normalizedActive);
    if (to && to !== unresolved.path) {
      md = replaceLinkPathAt(md, unresolved.path, unresolved.occurrence, to);
      remapped.push({ from: unresolved.path, to });
    } else {
      md = linkPathToTextAt(md, unresolved.path, unresolved.occurrence);
      unlinked.push(unresolved.path);
    }
  }
  return { markdown: md, remapped, unlinked };
}

// ---------------------------------------------------------------------------
// Quota capping
// ---------------------------------------------------------------------------

/**
 * How many articles this run may generate: the owner's never-exceed-quota
 * guardrail. `remainingQuota` < 0 (unlimited/owner) means no cap.
 */
export function runTarget(slotCount: number, remainingQuota: number): number {
  if (remainingQuota < 0) return slotCount;
  return Math.max(0, Math.min(slotCount, remainingQuota));
}

/** Retain completed work when resuming, including drafts not yet queued. */
export function unfilledSchedulerSlots(
  slots: ScheduleSlot[],
  booked: string[],
  drafted: Pick<ContentAsset, "autoSchedulerPlannedAt" | "scheduledPublishAt">[],
): ScheduleSlot[] {
  const occupied = new Set(booked.map(bookedMinute).filter(Number.isFinite));
  let legacyDrafts = 0;
  for (const draft of drafted) {
    const planned = bookedMinute(draft.autoSchedulerPlannedAt);
    const scheduled = bookedMinute(draft.scheduledPublishAt);
    if (Number.isFinite(planned)) occupied.add(planned);
    if (Number.isFinite(scheduled)) occupied.add(scheduled);
    if (!Number.isFinite(planned) && !Number.isFinite(scheduled)) legacyDrafts++;
  }
  // Older held drafts have only a month marker. Reserve earliest available
  // places deterministically; never invent actual publication queue rows.
  return slots
    .filter(
      (slot) =>
        !occupied.has(bookedMinute(slot.publishAt)) && !occupied.has(bookedMinute(slot.repeatedAt)),
    )
    .slice(legacyDrafts);
}
