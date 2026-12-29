import { marketBinding } from "./panel-market";
import { sameQuestionLanguage } from "./panel-language";
import { z } from "zod";
import {
  DISCOVERY_ROUNDS,
  MAX_PANEL_QUESTIONS,
  discoveryFinalBoundaryIssue,
  discoveryScheduleValid,
  panelQuestionSchema,
  panelProtocolSchema,
  type BrandRun,
  type PanelProtocol,
} from "./citation-panel";
import {
  V1_DISCOVERY_QUESTIONS,
  V1_DISCOVERY_ROUNDS,
  canonicalUuid,
  panelDraftSchema,
  v1DiscoveryQuestionsDistinct,
  type CitationReport,
} from "./citation-protocol";

/**
 * Pure helpers for the owner's panel draft/lock UI (Citation Intelligence P2 contracts, owner authoring stage).
 * They only shape and pre-check a draft; the released `save_citation_panel_draft` / `lock_citation_panel` RPCs
 * remain authoritative (prompt binding, the 10×4 discovery grid, the prospective Stockholm schedule, the single
 * discovery baseline, owner-minted approval). Nothing here schedules, collects, locks or approves by itself.
 */
export const STOCKHOLM = "Europe/Stockholm" as const;

/** Two A–Z letters derived from the client name for the panel-local question ids (`XX-D01`/`XX-B01`). */
export function questionIdPrefix(clientName: string): string {
  const letters = clientName
    .normalize("NFKD")
    .replace(/[^A-Za-z]/g, "")
    .toUpperCase();
  return letters.length >= 2 ? letters.slice(0, 2) : "MG";
}
export function questionIdFor(prefix: string, kind: PanelProtocol["kind"], index: number): string {
  return `${prefix}-${kind === "discovery" ? "D" : "B"}${String(index + 1).padStart(2, "0")}`;
}

/** A saved prompt revision the owner can bind as a panel question (from `readAnswerEvidenceFn.prompts`). */
export interface PromptChoice {
  id: string;
  revision: number;
  text: string;
  language: string;
  market?: string;
}

function promptRevisionKey(id: string, revision: number) {
  return `${canonicalUuid(id)}:${revision}`;
}

/** Keep every selected position while the prompt library changes. Only the explicit
 * empty placeholder is optional. A missing or ambiguous revision is never replaced
 * with the latest revision, or with the browser's first available option. */
export function resolvePanelQuestions(
  form: Pick<PanelDraftForm, "kind" | "questionKeys" | "questionLanguage" | "client">,
  prompts: readonly PromptChoice[],
) {
  const available = new Map<string, PromptChoice | null>();
  for (const prompt of prompts) {
    if (
      !panelQuestionSchema.shape.promptId.safeParse(prompt.id).success ||
      !panelQuestionSchema.shape.promptRevision.safeParse(prompt.revision).success
    )
      continue;
    const key = promptRevisionKey(prompt.id, prompt.revision);
    available.set(key, available.has(key) ? null : prompt);
  }
  const options = [...available].flatMap(([key, prompt]) => (prompt ? [{ key, prompt }] : []));
  const selected = new Set<string>();
  const texts = new Set<string>();
  const rows = form.questionKeys.map((raw) => {
    // Match the exact UUID:revision representation. Coercion would accept "01", "1.0", etc.
    const key = raw.toLowerCase();
    const prompt = available.get(key);
    const duplicate =
      selected.has(key) || (form.kind === "discovery" && !!prompt && texts.has(prompt.text));
    selected.add(key);
    if (prompt) texts.add(prompt.text);
    const market = prompt ? marketBinding(prompt.market, form.client.market) : null;
    const issue = !key
      ? null
      : !prompt
        ? ("unavailable" as const)
        : duplicate
          ? ("duplicate" as const)
          : !sameQuestionLanguage(prompt.language, form.questionLanguage)
            ? ("language" as const)
            : market === "conflict"
              ? ("market" as const)
              : null;
    return { key, prompt, issue, market };
  });
  // A country-only panel can accept questions for individual cities. It does
  // not establish that two different local audiences are comparable.
  const unverified = rows.flatMap((row, i) => {
    if (row.issue || !row.prompt) return [];
    if (
      row.market === "unverified" ||
      rows.some(
        (other) =>
          !other.issue &&
          other.market === "match" &&
          marketBinding(row.prompt?.market, other.prompt?.market) === "unverified",
      )
    )
      return [i];
    return [];
  });
  return {
    options,
    rows,
    unverified,
    valid: rows.some((row) => row.prompt) && !rows.some((row) => row.issue),
  };
}

/** The owner's editable draft form model (no ids/approval — those are derived/minted). */
export interface PanelDraftForm {
  kind: PanelProtocol["kind"];
  client: { name: string; market: string };
  questionLanguage: string;
  interfaceLanguage: string;
  surface: {
    service: string;
    interface: string;
    mode: "consumer-web" | "search";
    searchMode: string;
    modelLabel: string;
    webSearchEvidenced: PanelProtocol["surface"]["webSearchEvidenced"];
  };
  session: {
    personalisation: PanelProtocol["session"]["personalisation"];
    signedIn: PanelProtocol["session"]["signedIn"];
    memory: PanelProtocol["session"]["memory"];
    customInstructions: PanelProtocol["session"]["customInstructions"];
    connectedTools: PanelProtocol["session"]["connectedTools"];
    accountTier: string;
  };
  collection: {
    country: string;
    city: string;
    devicePermission: PanelProtocol["collection"]["devicePermission"];
    vpn: "unknown" | "yes" | "no";
  };
  /** Prompt keys `${id}:${revision}` in panel order. An empty string is an unselected row. */
  questionKeys: string[];
  /** Discovery only: the first intended weekly slot in Stockholm local wall-clock time. */
  firstSlot: { date: string; time: string };
}

export function emptyPanelDraftForm(seed: {
  clientName: string;
  market: string;
  language: string;
}): PanelDraftForm {
  return {
    kind: "discovery",
    client: { name: seed.clientName, market: seed.market },
    questionLanguage: seed.language,
    interfaceLanguage: seed.language,
    surface: {
      service: "",
      interface: "",
      mode: "consumer-web",
      searchMode: "",
      modelLabel: "",
      webSearchEvidenced: "unknown",
    },
    session: {
      personalisation: "non_personalised",
      signedIn: "signed_out",
      memory: "off",
      customInstructions: "none",
      connectedTools: "none",
      accountTier: "",
    },
    collection: { country: "", city: "", devicePermission: "unknown", vpn: "unknown" },
    questionKeys: [],
    firstSlot: { date: "", time: "10:00" },
  };
}

/** Minutes east of UTC for the instant `ms` in `timeZone` (via Intl; no library). */
export function tzOffsetMinutes(ms: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(ms));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? "0");
  const asUtc = Date.UTC(
    get("year"),
    get("month") - 1,
    get("day"),
    get("hour") === 24 ? 0 : get("hour"),
    get("minute"),
    get("second"),
  );
  return Math.round((asUtc - ms) / 60000);
}

/** Stockholm wall-clock (`YYYY-MM-DDTHH:MM`) of a UTC instant, via Intl. */
function stockholmWallClock(ms: number): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: STOCKHOLM,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).formatToParts(new Date(ms));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  const hour = get("hour") === "24" ? "00" : get("hour");
  return `${get("year")}-${get("month")}-${get("day")}T${hour}:${get("minute")}`;
}

/** Why a Stockholm wall-clock date + time cannot become an instant (i18n keys under
 * `citationAuthoring.panels.slotIssue.*`): a calendar date that does not exist, a local time skipped by the
 * spring-forward transition (`nonexistent`), or a local time that occurs twice at the autumn fall-back
 * (`ambiguous`). The owner is asked to choose another hour; an entered time is NEVER silently shifted. */
export type SlotIssue = "invalidDate" | "nonexistent" | "ambiguous";
/** The UTC instant (ISO, millisecond precision) of a Stockholm wall-clock date + time, verified by round trip:
 * the candidate instant must format back to exactly the requested wall-clock in Europe/Stockholm, and exactly
 * ONE candidate may do so. */
export function stockholmLocalInstant(
  date: string,
  time: string,
): { ok: true; iso: string } | { ok: false; reason: SlotIssue } {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  const t = /^(\d{2}):(\d{2})$/.exec(time);
  if (!m || !t) return { ok: false, reason: "invalidDate" };
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const [hh, mm] = [Number(t[1]), Number(t[2])];
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || hh > 23 || mm > 59)
    return { ok: false, reason: "invalidDate" };
  const guess = Date.UTC(y, mo - 1, d, hh, mm, 0, 0);
  const g = new Date(guess);
  // Date.UTC normalises an impossible day (30 February → 2 March): refuse instead of accepting the shifted date.
  if (g.getUTCFullYear() !== y || g.getUTCMonth() !== mo - 1 || g.getUTCDate() !== d)
    return { ok: false, reason: "invalidDate" };
  const wanted = `${date}T${time}`;
  // Every UTC offset in force within a day of the guess is a candidate (Stockholm: +60 or +120 minutes).
  const offsets = new Set([-12, 0, 12].map((h) => tzOffsetMinutes(guess + h * 3600000, STOCKHOLM)));
  const matches = [...new Set([...offsets].map((o) => guess - o * 60000))].filter(
    (utc) => stockholmWallClock(utc) === wanted,
  );
  if (matches.length === 0) return { ok: false, reason: "nonexistent" };
  if (matches.length > 1) return { ok: false, reason: "ambiguous" };
  return { ok: true, iso: new Date(matches[0]).toISOString() };
}
/** Convenience form of `stockholmLocalInstant`: the ISO instant, or null for any refusal. */
export function stockholmLocalToIso(date: string, time: string): string | null {
  const r = stockholmLocalInstant(date, time);
  return r.ok ? r.iso : null;
}

/** Weekly Stockholm slots: the same local wall-clock time, seven local days apart, one per round (DST-safe by
 * construction — each slot is converted from its own local date and round-trip verified). A round whose local
 * time does not exist or is ambiguous refuses the WHOLE schedule with the round and reason. */
export function weeklyStockholmSlotsResult(
  first: { date: string; time: string },
  rounds: number,
):
  | { ok: true; slots: Array<{ round: number; intendedAt: string }> }
  | { ok: false; round: number; reason: SlotIssue | "finalBoundary" } {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(first.date);
  if (!m || rounds < 1) return { ok: false, round: 1, reason: "invalidDate" };
  const firstCheck = stockholmLocalInstant(first.date, first.time);
  if (!firstCheck.ok) return { ok: false, round: 1, reason: firstCheck.reason };
  const slots: Array<{ round: number; intendedAt: string }> = [];
  for (let i = 0; i < rounds; i += 1) {
    const local = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + 7 * i));
    const date = local.toISOString().slice(0, 10);
    const r = stockholmLocalInstant(date, first.time);
    if (!r.ok) return { ok: false, round: i + 1, reason: r.reason };
    slots.push({ round: i + 1, intendedAt: r.iso });
  }
  // The implicit end of round four is a boundary, never a fifth observation.
  if (
    discoveryFinalBoundaryIssue({
      kind: "discovery",
      rounds,
      schedule: { timezone: STOCKHOLM, slots },
    })
  )
    return { ok: false, round: rounds, reason: "finalBoundary" };
  return { ok: true, slots };
}
export function weeklyStockholmSlots(
  first: { date: string; time: string },
  rounds: number,
): Array<{ round: number; intendedAt: string }> | null {
  const r = weeklyStockholmSlotsResult(first, rounds);
  return r.ok ? r.slots : null;
}

/** Build the exact `panelDraftSchema` document for the next version (`expected + 1`). Returns the parsed draft or
 * the schema issues (paths → i18n-able messages); never invents a prompt text: every question copies the bound
 * prompt revision's text verbatim (the RPC refuses a drift). */
export function buildPanelDraft(
  form: PanelDraftForm,
  panelId: string,
  expectedVersion: number,
  prompts: readonly PromptChoice[],
): { ok: true; draft: z.infer<typeof panelDraftSchema> } | { ok: false; issues: string[] } {
  const prefix = questionIdPrefix(form.client.name);
  const { rows } = resolvePanelQuestions(form, prompts);
  const bindingIssues = rows.flatMap(({ issue }, index) =>
    issue ? [`questions.${index}: ${issue}`] : [],
  );
  const questions = rows.flatMap(({ prompt }, index) =>
    prompt
      ? [
          {
            id: questionIdFor(prefix, form.kind, index),
            promptId: prompt.id,
            promptRevision: prompt.revision,
            text: prompt.text,
            language: form.questionLanguage.trim(),
          },
        ]
      : [],
  );
  const rounds = form.kind === "discovery" ? DISCOVERY_ROUNDS : 0;
  // A discovery first slot that names a nonexistent/ambiguous Stockholm time or an impossible date is refused
  // here with the round and reason (the owner must choose another hour); nothing is shifted to make it fit.
  if (form.kind === "discovery" && form.firstSlot.date) {
    const r = weeklyStockholmSlotsResult(form.firstSlot, rounds);
    if (!r.ok)
      return {
        ok: false,
        issues: [
          r.reason === "finalBoundary" ? r.reason : `schedule: round ${r.round} ${r.reason}`,
        ],
      };
  }
  const schedule =
    form.kind === "discovery" && form.firstSlot.date
      ? (() => {
          const slots = weeklyStockholmSlots(form.firstSlot, rounds);
          return slots ? { timezone: STOCKHOLM, slots } : null;
        })()
      : null;
  const candidate = {
    panelId,
    version: expectedVersion + 1,
    kind: form.kind,
    client: { name: form.client.name.trim(), market: form.client.market.trim() },
    questionLanguage: form.questionLanguage.trim(),
    interfaceLanguage: form.interfaceLanguage.trim(),
    surface: {
      service: form.surface.service.trim(),
      interface: form.surface.interface.trim(),
      mode: form.surface.mode,
      searchMode: form.surface.searchMode.trim() || null,
      modelLabel: form.surface.modelLabel.trim() || null,
      webSearchEvidenced: form.surface.webSearchEvidenced,
    },
    session: {
      freshSession: true as const,
      personalisation: form.session.personalisation,
      signedIn: form.session.signedIn,
      memory: form.session.memory,
      customInstructions: form.session.customInstructions,
      connectedTools: form.session.connectedTools,
      ...(form.session.accountTier.trim() ? { accountTier: form.session.accountTier.trim() } : {}),
      extraInstruction: null,
      priorMessages: 0 as const,
    },
    collection: {
      country: form.collection.country.trim() || null,
      city: form.collection.city.trim() || null,
      devicePermission: form.collection.devicePermission,
      vpn: form.collection.vpn === "unknown" ? null : form.collection.vpn === "yes",
    },
    questions,
    rounds,
    ...(form.kind === "discovery" ? { schedule } : {}),
    status: "draft" as const,
    approval: null,
  };
  const parsed = panelDraftSchema.safeParse(candidate);
  if (!parsed.success)
    return {
      ok: false,
      issues: [
        ...bindingIssues,
        ...parsed.error.issues.map((i) => `${i.path.join(".") || "panel"}: ${i.message}`),
      ],
    };
  if (bindingIssues.length) return { ok: false, issues: bindingIssues };
  return { ok: true, draft: parsed.data };
}

/** Why a stored DRAFT cannot lock yet (i18n keys under `citationAuthoring.lockIssue.*`), mirroring the lock RPC
 * so the owner sees the reasons before pressing "Approve and lock". Empty = ready as far as the client can tell. */
export function lockIssues(panel: PanelProtocol, nowMs: number): string[] {
  const issues: string[] = [];
  if (panel.status !== "draft") issues.push("notDraft");
  if (panel.surface.mode === "api") issues.push("apiSurface");
  if (panel.kind === "discovery") {
    if (panel.questions.length !== V1_DISCOVERY_QUESTIONS) issues.push("tenQuestions");
    if (panel.rounds !== V1_DISCOVERY_ROUNDS) issues.push("fourRounds");
    if (!v1DiscoveryQuestionsDistinct(panel)) issues.push("distinctQuestions");
    if (!discoveryScheduleValid(panel)) issues.push("schedule");
    else if (discoveryFinalBoundaryIssue(panel)) issues.push("finalBoundary");
    else if (panel.schedule && panel.schedule.slots.some((s) => Date.parse(s.intendedAt) < nowMs))
      issues.push("scheduleProspective");
  } else if (panel.schedule != null) issues.push("brandUnscheduled");
  return issues;
}

/** The single discovery lock is project-wide. A newer draft, a new panel ID,
 * or a different surface never replaces a locked version in the history. */
export function hasDiscoveryLock(history: readonly PanelProtocol[]): boolean {
  return history.some((panel) => panel.kind === "discovery" && panel.status === "locked");
}

/** Latest stored version per panel id (the head the owner edits/locks), newest first. */
export function panelHeads(panels: readonly PanelProtocol[]): PanelProtocol[] {
  const heads = new Map<string, PanelProtocol>();
  for (const p of panels) {
    const cur = heads.get(p.panelId.toLowerCase());
    if (!cur || p.version > cur.version) heads.set(p.panelId.toLowerCase(), p);
  }
  return [...heads.values()].sort((a, b) => b.version - a.version);
}

/** Current stored version number of a panel id (0 when none) — the `expected` a draft save / lock must pass. */
export function currentPanelVersion(panels: readonly PanelProtocol[], panelId: string): number {
  return panels
    .filter((p) => p.panelId.toLowerCase() === panelId.toLowerCase())
    .reduce((m, p) => Math.max(m, p.version), 0);
}

/** The LOCKED panel versions a finding/improvement may declare as scope (the trigger accepts nothing else). */
export function lockedScopes(panels: readonly PanelProtocol[]) {
  return panels
    .filter((p) => p.status === "locked" && p.approval)
    .map((p) => ({
      panelId: p.panelId,
      panelVersion: p.version,
      client: p.client,
      kind: p.kind,
      approvedAt: p.approval!.approvedAt,
    }))
    .sort((a, b) => Date.parse(b.approvedAt) - Date.parse(a.approvedAt));
}

/** Edit form from a stored draft (the owner revises the head draft into version head+1). */
export function formFromPanel(panel: PanelProtocol): PanelDraftForm {
  const first = panel.schedule?.slots.find((s) => s.round === 1)?.intendedAt;
  let firstSlot = { date: "", time: "10:00" };
  if (first) {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: STOCKHOLM,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    }).formatToParts(new Date(first));
    const g = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
    firstSlot = {
      date: `${g("year")}-${g("month")}-${g("day")}`,
      time: `${g("hour")}:${g("minute")}`,
    };
  }
  return {
    kind: panel.kind,
    client: { ...panel.client },
    questionLanguage: panel.questionLanguage,
    interfaceLanguage: panel.interfaceLanguage,
    surface: {
      service: panel.surface.service,
      interface: panel.surface.interface,
      mode: panel.surface.mode === "api" ? "consumer-web" : panel.surface.mode,
      searchMode: panel.surface.searchMode ?? "",
      modelLabel: panel.surface.modelLabel ?? "",
      webSearchEvidenced: panel.surface.webSearchEvidenced,
    },
    session: {
      personalisation: panel.session.personalisation,
      signedIn: panel.session.signedIn,
      memory: panel.session.memory,
      customInstructions: panel.session.customInstructions,
      connectedTools: panel.session.connectedTools,
      accountTier: panel.session.accountTier ?? "",
    },
    collection: {
      country: panel.collection.country ?? "",
      city: panel.collection.city ?? "",
      devicePermission: panel.collection.devicePermission,
      vpn: panel.collection.vpn === null ? "unknown" : panel.collection.vpn ? "yes" : "no",
    },
    questionKeys: panel.questions.map((q) => promptRevisionKey(q.promptId, q.promptRevision)),
    firstSlot,
  };
}

export const MAX_QUESTIONS = MAX_PANEL_QUESTIONS;
export const panelSchemaForDisplay = panelProtocolSchema;

/** A stored schedule instant rendered as Stockholm wall-clock (`YYYY-MM-DD HH:MM`) for the read-only detail
 * view; the exact stored UTC instant is shown beside it, never replaced. */
export function stockholmLocalLabel(iso: string): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso;
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: STOCKHOLM,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(new Date(ms));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")} ${get("hour")}:${get("minute")}`;
}

/** The same labelled wall clock in the plan, collection picker and review, independent of device time. */
export function stockholmSlotLabel(iso: string): string {
  return stockholmLocalLabel(iso) + " (" + STOCKHOLM + ")";
}

/** One approved, locked panel version as the coverage view shows it (CG-03B). `report` is the server's canonical
 * erased-aware report from the SAME resolved read; null means that read returned no report for this version and the
 * view must say so (never an empty success). Runs are this version's report rows joined to their approved run. */
export type PanelCoverageEntry = {
  key: string;
  panel: PanelProtocol;
  report: CitationReport | null;
  runs: { row: CitationReport["brandRuns"][number]; run: BrandRun | null }[];
};

/**
 * Join every locked + approved panel version of one resolved read to its report by SEMANTIC panel id and version
 * (stored panel documents keep the client's uuid spelling). Every locked version appears, including older ones
 * behind a newer draft head; drafts never do. Pure: it adds no numbers, derives no absence and never assigns
 * unattributed history (`erasureOverflow` stays a separate, global fact for the caller). Order: panels by their
 * newest version first, then each panel's versions newest first.
 */
export function panelCoverageEntries(result: {
  panels: readonly PanelProtocol[];
  brandRuns: readonly BrandRun[];
  reports: readonly CitationReport[];
}): PanelCoverageEntry[] {
  const key = (panelId: string, version: number) => `${canonicalUuid(panelId)}:${version}`;
  const reports = new Map(result.reports.map((r) => [key(r.panelId, r.panelVersion), r]));
  const runs = new Map(result.brandRuns.map((r) => [canonicalUuid(r.id), r]));
  const locked = result.panels.filter((p) => p.status === "locked" && !!p.approval);
  const newest = new Map<string, number>();
  for (const p of locked)
    newest.set(
      canonicalUuid(p.panelId),
      Math.max(newest.get(canonicalUuid(p.panelId)) ?? 0, p.version),
    );
  return [...locked]
    .sort(
      (a, b) =>
        (newest.get(canonicalUuid(b.panelId)) ?? 0) - (newest.get(canonicalUuid(a.panelId)) ?? 0) ||
        canonicalUuid(a.panelId).localeCompare(canonicalUuid(b.panelId)) ||
        b.version - a.version,
    )
    .map((panel) => {
      const report = reports.get(key(panel.panelId, panel.version)) ?? null;
      return {
        key: key(panel.panelId, panel.version),
        panel,
        report,
        runs: (report?.brandRuns ?? []).map((row) => ({
          row,
          run: runs.get(canonicalUuid(row.runId)) ?? null,
        })),
      };
    });
}
