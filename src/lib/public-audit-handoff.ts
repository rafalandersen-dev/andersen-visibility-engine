/**
 * Free homepage audit → first saved action.
 *
 * The public audit has no report-by-id endpoint, so the ONE observation + fix the owner may save travels in
 * an unguessable, short-lived browser reference (localStorage, so an email-confirmation link opened in a new
 * tab of the same browser still finds it). Only the reference (`?audit=`) appears in the validated internal
 * auth redirect; the findings never do. Another browser or device has no entry and gets a rerun path.
 *
 * The public result stays in this browser until the signed-in owner asks to save it. Saving uses the
 * existing opportunity model and the owner workspace; the action is never invented — it is the audit's own wording for its weakest scanned category.
 */
import {
  PUBLIC_AUDIT_CATEGORY_KEYS,
  PUBLIC_AUDIT_FALLBACK_EXPLANATION,
  isCleanPageUrl,
  type PublicAiVisibilityAudit,
  type PublicAuditCategoryKey,
} from "./public-audit";
import type { Opportunity, Project } from "./types";
import { isProjectSetupComplete } from "./onboarding";
import { newOpportunityRecord } from "./opportunities";

export const HANDOFF_TTL_MS = 2 * 60 * 60 * 1000;
export const HANDOFF_ONBOARDING_PATH = "/app/onboarding";
const KEY_PREFIX = "milo_audit_handoff:";
const REF_RE = /^[a-f0-9]{32}$/;
const MAX_TEXT = 1000;
export const AUDIT_REQUEST_PREFIX = "free-audit:";
// Saved tasks mark a verified final page in their evidence; records saved before this existed lack it.
const PAGE_SOURCE_LABEL = "Page source";
const PAGE_SOURCE_VERIFIED = "Verified final page";

export interface AuditFirstAction {
  category: PublicAuditCategoryKey;
  /** The scan's own explanation for the category — what was seen on the page. */
  observation: string;
  /** The scan's own first suggestion for that category — what to change. */
  recommendation: string;
  /** The page the Worker actually fetched (after any redirect), not necessarily the address that was typed. */
  url: string;
  /** ISO timestamp the scan ran. */
  observedAt: string;
  businessName?: string;
  /** Set only when `url` came from the Worker's scanned page field. Required to travel; absent on saved records that predate it. */
  pageVerified?: true;
}

export type HandoffStorage = Pick<Storage, "getItem" | "setItem" | "removeItem" | "key" | "length">;

type AuditReceipt = { projectId: string; opportunityId: string };
type ReadFailure = { status: "missing" | "expired" | "unavailable" };
export type HandoffRead =
  | { status: "ok"; action: AuditFirstAction; pendingProjectId?: string }
  | ({ status: "receipt" } & AuditReceipt)
  | ReadFailure;

export function auditWebsiteParam(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  const raw = value.trim();
  if (
    !raw ||
    raw.length > 2048 ||
    /[\s\\]/.test(raw) ||
    raw.startsWith("/") ||
    (/^[a-z][a-z\d+.-]*:/i.test(raw) &&
      !/^https?:\/\//i.test(raw) &&
      !/^[\w.-]+:\d+(?:\/|$)/.test(raw))
  )
    return;
  try {
    const url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return;
    return url.origin + (url.pathname === "/" ? "" : url.pathname);
  } catch {
    return;
  }
}

export function siteHost(value: string | undefined): string {
  const site = auditWebsiteParam(value);
  return site ? new URL(site).host.replace(/^www\./, "") : "";
}

export function validObservedAt(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|[+-]\d\d:\d\d)$/.test(value) &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value.slice(0, 10) + "T00:00:00Z").toISOString().startsWith(value.slice(0, 10))
  );
}

/**
 * The weakest scanned category that carries both the scan's explanation and a suggestion. A category that is
 * already strong, lacks real text, or only has the "not enough information" placeholder is never presented as
 * an action. Returns null rather than inventing one — including when the report carries no verified scanned
 * page (older Worker or cache row): the requested address is not evidence of which page was read.
 */
export function selectFirstAction(audit: PublicAiVisibilityAudit): AuditFirstAction | null {
  const scanned = audit.scannedPageUrl;
  if (!isCleanPageUrl(scanned) || !auditWebsiteParam(scanned) || !validObservedAt(audit.auditedAt))
    return null;
  const candidates = PUBLIC_AUDIT_CATEGORY_KEYS.map((key, order) => ({
    key,
    order,
    category: audit.categories[key],
  }))
    .filter(({ category }) => {
      const observation = category.explanation.trim();
      const recommendation = (category.suggestions[0] ?? "").trim();
      return (
        category.status !== "strong" &&
        observation !== "" &&
        observation !== PUBLIC_AUDIT_FALLBACK_EXPLANATION &&
        recommendation !== "" &&
        observation.length <= MAX_TEXT &&
        recommendation.length <= MAX_TEXT
      );
    })
    .sort((a, b) => a.category.score - b.category.score || a.order - b.order);
  const best = candidates[0];
  if (!best) return null;
  const businessName = audit.extractedSignals?.detectedBusinessName?.trim();
  const action = {
    category: best.key,
    observation: best.category.explanation.trim(),
    recommendation: best.category.suggestions[0].trim(),
    url: scanned,
    observedAt: audit.auditedAt,
    ...(businessName ? { businessName } : {}),
    pageVerified: true as const,
  };
  return isVerifiedAction(action) ? action : null;
}

/** Only an action whose page came from a verified scan may travel through the browser handoff. */
export function isVerifiedAction(value: unknown): value is AuditFirstAction {
  return isAction(value) && (value as { pageVerified?: unknown }).pageVerified === true;
}

function isAction(value: unknown): value is AuditFirstAction {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  const text = (x: unknown): x is string =>
    typeof x === "string" && x.trim() !== "" && x.length <= MAX_TEXT;
  return (
    PUBLIC_AUDIT_CATEGORY_KEYS.includes(v.category as PublicAuditCategoryKey) &&
    text(v.observation) &&
    text(v.recommendation) &&
    typeof v.url === "string" &&
    /^https?:\/\//i.test(v.url) &&
    !!auditWebsiteParam(v.url) &&
    !/[?#]/.test(v.url) &&
    validObservedAt(v.observedAt) &&
    v.observation !== PUBLIC_AUDIT_FALLBACK_EXPLANATION &&
    (v.businessName === undefined || text(v.businessName))
  );
}

/** localStorage, or null where the browser blocks it (reading the property itself can throw). */
export function browserHandoffStorage(): HandoffStorage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

export function auditRefFromParam(value: unknown): string | null {
  return typeof value === "string" && REF_RE.test(value) ? value : null;
}

function defaultRandomHex(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function purgeExpired(storage: HandoffStorage, now: number) {
  const stale: string[] = [];
  for (let i = 0; i < storage.length; i += 1) {
    const key = storage.key(i);
    if (!key?.startsWith(KEY_PREFIX)) continue;
    try {
      const parsed = JSON.parse(storage.getItem(key) ?? "null") as {
        expiresAt?: unknown;
      } | null;
      if (typeof parsed?.expiresAt !== "number" || parsed.expiresAt <= now) stale.push(key);
    } catch {
      stale.push(key);
    }
  }
  for (const key of stale) storage.removeItem(key);
}

/**
 * Store the action under a fresh reference. Returns the reference only once it reads back identically;
 * null when storage is unavailable, full or blocked (the caller then sends the owner on without a save).
 */
export function createHandoff(
  storage: HandoffStorage | null | undefined,
  action: AuditFirstAction,
  now = Date.now(),
  randomHex: () => string = defaultRandomHex,
): string | null {
  if (!storage || !isVerifiedAction(action)) return null;
  try {
    if (typeof navigator === "undefined" || typeof navigator.locks?.request !== "function")
      return null;
    purgeExpired(storage, now);
    const ref = randomHex();
    if (!REF_RE.test(ref)) return null;
    const body = JSON.stringify({
      v: 2,
      action,
      expiresAt: now + HANDOFF_TTL_MS,
    });
    storage.setItem(KEY_PREFIX + ref, body);
    if (storage.getItem(KEY_PREFIX + ref) !== body) return null;
    return ref;
  } catch {
    return null;
  }
}

// v1 entries (written before the scanned page was verified) stay unreadable, so they can never claim it.
type StoredHandoff = {
  v: 2;
  action: AuditFirstAction;
  expiresAt: number;
  ownerId?: string;
  pendingProjectId?: string;
};
type StoredReceipt = { v: 3; ownerId: string; expiresAt: number } & AuditReceipt;
type StoredRead = { status: "ok"; entry: StoredHandoff | StoredReceipt } | ReadFailure;

export function isHandoffChange(key: string | null, ref: string): boolean {
  return key === null || key === KEY_PREFIX + ref;
}

function validId(id: unknown): id is string {
  return typeof id === "string" && !!id.trim() && id.length <= 512;
}

function readEntry(
  storage: HandoffStorage | null | undefined,
  ref: string,
  now: number,
): StoredRead {
  if (!storage || !auditRefFromParam(ref)) return { status: "unavailable" };
  try {
    const raw = storage.getItem(KEY_PREFIX + ref);
    if (!raw) return { status: "missing" };
    const entry = JSON.parse(raw) as StoredHandoff | StoredReceipt | null;
    if (
      !entry ||
      !(entry.v === 2
        ? isVerifiedAction(entry.action) &&
          (entry.pendingProjectId === undefined ||
            (validId(entry.ownerId) && validId(entry.pendingProjectId)))
        : entry.v === 3 &&
          validId(entry.ownerId) &&
          validId(entry.projectId) &&
          validId(entry.opportunityId)) ||
      !Number.isSafeInteger(entry.expiresAt) ||
      entry.expiresAt > now + HANDOFF_TTL_MS ||
      (entry.ownerId !== undefined && (typeof entry.ownerId !== "string" || !entry.ownerId.trim()))
    ) {
      return { status: "unavailable" };
    }
    if (entry.expiresAt <= now) {
      storage.removeItem(KEY_PREFIX + ref);
      return { status: "expired" };
    }
    return { status: "ok", entry };
  } catch {
    return { status: "unavailable" };
  }
}

export function readHandoff(
  storage: HandoffStorage | null | undefined,
  ref: string,
  ownerId: string,
  now = Date.now(),
): HandoffRead {
  if (!ownerId) return { status: "unavailable" };
  const read = readEntry(storage, ref, now);
  if (read.status !== "ok") return read;
  if (read.entry.ownerId !== ownerId) return { status: "unavailable" };
  const entry = read.entry;
  return entry.v === 3
    ? { status: "receipt", projectId: entry.projectId, opportunityId: entry.opportunityId }
    : {
        status: "ok",
        action: entry.action,
        ...(entry.pendingProjectId ? { pendingProjectId: entry.pendingProjectId } : {}),
      };
}

/** All cooperating tabs serialize setup, claiming and save on the same reference. */
export async function withAuditHandoffLock<T>(ref: string, task: () => T | Promise<T>): Promise<T> {
  if (!auditRefFromParam(ref)) throw new AuditSaveError("unavailable");
  return await navigator.locks.request(KEY_PREFIX + ref, task);
}

/** First authenticated account claims this anonymous scan under a same-origin, cross-tab lock. */
export async function claimHandoff(
  storage: HandoffStorage | null | undefined,
  ref: string,
  ownerId: string,
): Promise<HandoffRead> {
  if (!storage || !auditRefFromParam(ref) || !ownerId) return { status: "unavailable" };
  try {
    return await withAuditHandoffLock(ref, () => {
      const read = readEntry(storage, ref, Date.now());
      if (read.status !== "ok") return read;
      if (read.entry.v === 2 && read.entry.ownerId === undefined) {
        storage.setItem(KEY_PREFIX + ref, JSON.stringify({ ...read.entry, ownerId }));
      }
      return readHandoff(storage, ref, ownerId);
    });
  } catch {
    return { status: "unavailable" };
  }
}

/** Consume the finding on confirmation. Keep only the owner's row pointers for the remaining lifetime. */
export function rememberAuditSave(
  storage: HandoffStorage | null,
  ref: string,
  ownerId: string,
  receipt: AuditReceipt,
): void {
  if (
    !storage ||
    !validId(ownerId) ||
    !validId(receipt.projectId) ||
    !validId(receipt.opportunityId)
  )
    return;
  const read = readEntry(storage, ref, Date.now());
  if (read.status !== "ok" || read.entry.v !== 2 || read.entry.ownerId !== ownerId) return;
  if (read.entry.pendingProjectId && read.entry.pendingProjectId !== receipt.projectId) return;
  const entry: StoredReceipt = {
    v: 3,
    ownerId,
    projectId: receipt.projectId,
    opportunityId: receipt.opportunityId,
    expiresAt: read.entry.expiresAt,
  };
  try {
    storage.setItem(KEY_PREFIX + ref, JSON.stringify(entry));
  } catch {
    // Don't leave the original text behind if the browser now refuses writes.
    discardHandoff(storage, ref, ownerId);
  }
}

/** A browser pointer alone cannot prove a save or supply any of the displayed content. */
export function resolveAuditReceipt(
  receipt: AuditReceipt,
  projects: readonly Project[],
  confirmed: readonly Opportunity[],
) {
  const matching = projects.filter((p) => p.id === receipt.projectId);
  const rows = confirmed.filter((o) => o.id === receipt.opportunityId);
  if (matching.length !== 1 || rows.length !== 1) return null;
  const [project] = matching;
  const [record] = rows;
  if (
    !auditProjectReady(project) ||
    record.projectId !== receipt.projectId ||
    !activeAuditOpportunity(record) ||
    confirmed.some(
      (o) => o !== record && o.projectId === receipt.projectId && o.requestId === record.requestId,
    )
  )
    return null;
  const action = savedAuditAction(record);
  if (
    !action ||
    record.requestId !== auditRequestId(action) ||
    !matchingProjects([project], action.url).length
  )
    return null;
  return {
    action,
    result: {
      status: "already-saved" as const,
      opportunityId: record.id,
      projectId: project.id,
      projectName: project.name,
    },
  };
}

export function discardHandoff(
  storage: HandoffStorage | null | undefined,
  ref: string,
  ownerId: string,
): void {
  try {
    if (readHandoff(storage, ref, ownerId).status === "ok") storage?.removeItem(KEY_PREFIX + ref);
  } catch {
    /* The reference still expires. */
  }
}

/** Paths contain only an opaque reference, or a public website prefill when no finding can travel. */
export function auditAuthPath(website: string, ref: string | null): string {
  const site = auditWebsiteParam(website);
  const params = new URLSearchParams({ source: "free-audit" });
  // A transferable finding already carries the verified page. Only the fallback needs a site.
  const next = new URLSearchParams();
  if (auditRefFromParam(ref)) next.set("audit", ref!);
  else if (site) next.set("site", site);
  if (next.size) params.set("redirect", `${HANDOFF_ONBOARDING_PATH}?${next}`);
  return `/auth?${params}`;
}

/**
 * Auth/onboarding path for continuing with a report. The verified final page is used whenever the Worker
 * reported one — with or without a transferable finding or browser storage — and the submitted address
 * only when it did not.
 */
export function auditSetupPath(
  audit: Pick<PublicAiVisibilityAudit, "normalizedUrl" | "scannedPageUrl"> | null | undefined,
  submittedUrl: string,
  ref: string | null,
): string {
  const scanned = audit?.scannedPageUrl;
  const site =
    isCleanPageUrl(scanned) && auditWebsiteParam(scanned)
      ? scanned
      : (audit?.normalizedUrl ?? submittedUrl);
  return auditAuthPath(site, ref);
}

export function auditProjectReady(project: Project): boolean {
  // Only projects created before the setup flag existed use business name as the fallback.
  return isProjectSetupComplete(project);
}

/** A subdirectory project covers its own pages; sibling storefronts on the same host stay separate. */
export function matchingProjects(projects: readonly Project[], url: string): Project[] {
  const page = auditWebsiteParam(url);
  if (!page) return [];
  const pageHost = siteHost(page);
  const pagePath = new URL(page).pathname;
  return projects.filter((project) => {
    const website = auditWebsiteParam(project.websiteUrl);
    if (!website || siteHost(website) !== pageHost) return false;
    const projectPath = new URL(website).pathname.replace(/\/+$/, "");
    return projectPath === "" || pagePath === projectPath || pagePath.startsWith(projectPath + "/");
  });
}

/** Stable per (project-independent) scan + category, so a repeat save finds the first one. */
export function auditRequestId(action: AuditFirstAction): string {
  return `${AUDIT_REQUEST_PREFIX}${action.category}:${action.observedAt}:${action.url}`;
}

export function isAuditOpportunity(o: Opportunity): boolean {
  return (
    o.source === "audit" &&
    typeof o.requestId === "string" &&
    o.requestId.startsWith(AUDIT_REQUEST_PREFIX)
  );
}

export function activeAuditOpportunity(o: Opportunity): boolean {
  return (
    isAuditOpportunity(o) && !o.deletedAt && o.status !== "archived" && o.status !== "Discarded"
  );
}

export function auditOpportunityFor(
  opportunities: readonly Opportunity[],
  projectId: string,
  action: AuditFirstAction,
): Opportunity | undefined {
  const requestId = auditRequestId(action);
  return opportunities.find((o) => o.projectId === projectId && o.requestId === requestId);
}

/** The saved record keeps the two parts apart: `summary` is the observation, `title` the fix. */
export function buildAuditOpportunity(
  action: AuditFirstAction,
  project: Project,
): Omit<Opportunity, "id" | "status"> {
  return {
    projectId: project.id,
    title: action.recommendation,
    summary: action.observation,
    reasonDiscovered: action.observation,
    businessValue: action.observation,
    language: project.primaryLanguage,
    contentType: "Landing Page",
    searchIntent: "Navigational",
    targetAudience: "",
    recommendedCta: "",
    priority: "Medium",
    source: "audit",
    primarySource: "site_audit",
    creationMode: "manual",
    requestId: auditRequestId(action),
    sourceRefs: [
      {
        sourceType: "free_homepage_audit",
        sourceRecordId: `${action.category}:${action.url}`,
        capturedAt: action.observedAt,
      },
    ],
    evidence: [
      { label: "Page", value: action.url },
      ...(action.pageVerified ? [{ label: PAGE_SOURCE_LABEL, value: PAGE_SOURCE_VERIFIED }] : []),
      { label: "Observed", value: action.observedAt },
      { label: "Category", value: action.category },
      { label: "Observation", value: action.observation },
      { label: "Recommendation", value: action.recommendation },
    ],
  };
}

/**
 * Read evidence from the original saved record, independently of any later edits to the task title.
 * `pageVerified` comes back only when the record was saved with the marker; earlier records lack it and
 * must keep presenting `url` as the originally recorded address.
 */
export function savedAuditAction(o: Opportunity): AuditFirstAction | null {
  if (!isAuditOpportunity(o) || !Array.isArray(o.evidence)) return null;
  const fields = new Map<string, string>();
  for (const item of o.evidence) {
    if (
      !item ||
      typeof item.label !== "string" ||
      typeof item.value !== "string" ||
      fields.has(item.label)
    )
      return null;
    fields.set(item.label, item.value);
  }
  const field = (label: string) => fields.get(label);
  // Legacy records may use their summary/title. A verified report must still
  // have both original fields, even if the task itself has since been edited.
  if (
    fields.has(PAGE_SOURCE_LABEL) &&
    (field(PAGE_SOURCE_LABEL) !== PAGE_SOURCE_VERIFIED ||
      !field("Observation") ||
      !field("Recommendation"))
  )
    return null;
  const action = {
    category: field("Category"),
    observedAt: field("Observed"),
    url: field("Page"),
    observation: field("Observation") ?? o.summary,
    recommendation: field("Recommendation") ?? o.title,
    ...(field(PAGE_SOURCE_LABEL) === PAGE_SOURCE_VERIFIED ? { pageVerified: true as const } : {}),
  };
  return isAction(action) && auditRequestId(action) === o.requestId ? action : null;
}

export function sameFinding(a: AuditFirstAction, b: AuditFirstAction) {
  return (
    a.category === b.category &&
    a.observedAt === b.observedAt &&
    a.url === b.url &&
    a.observation === b.observation &&
    a.recommendation === b.recommendation &&
    a.pageVerified === b.pageVerified
  );
}

type ScanTicket = {
  storage: HandoffStorage | null | undefined;
  ref: string;
  ownerId: string;
};

export interface SaveDeps {
  getState: () => {
    hydrated?: boolean;
    userId?: string | null;
    rev: number;
    projects: readonly Project[];
    opportunities: readonly Opportunity[];
  };
  reloadWorkspaceForUser: (
    ownerId: string,
  ) => Promise<"applied" | "unsaved" | "unavailable" | "skipped">;
  saveWorkspaceNow: () => Promise<void>;
  insertAtRevision: (
    ownerId: string,
    rev: number,
    position: number,
    item: Opportunity,
  ) => Promise<"inserted" | "conflict">;
}

export type SaveResult = {
  status: "saved" | "already-saved";
  opportunityId: string;
};
export class AuditSaveError extends Error {
  constructor(readonly reason: "project_mismatch" | "not_ready" | "not_persisted" | "unavailable") {
    super(reason);
    this.name = "AuditSaveError";
  }
}

export async function saveAuditAction(
  deps: SaveDeps,
  handoff: ScanTicket,
  projectId: string,
): Promise<SaveResult> {
  const { storage, ref, ownerId } = handoff;
  const ensureOwner = () => {
    const state = deps.getState();
    if (!ownerId || !state.hydrated || state.userId !== ownerId)
      throw new AuditSaveError("not_ready");
    return state;
  };
  ensureOwner();
  const read = readHandoff(storage, ref, ownerId);
  if (read.status !== "ok") throw new AuditSaveError("unavailable");
  const { action } = read;
  if (read.pendingProjectId && read.pendingProjectId !== projectId)
    throw new AuditSaveError("unavailable");
  // A stable entity ID lets independent tabs upsert a single opportunity even if both read an empty plan.
  const key = JSON.stringify([projectId, auditRequestId(action)]);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
  const id =
    "fa-" + Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  // Reload refuses to replace a dirty snapshot, including changes made while its read was in flight.
  const refresh = async () => {
    ensureOwner();
    let result = await deps.reloadWorkspaceForUser(ownerId);
    if (result === "unsaved") {
      ensureOwner();
      try {
        await deps.saveWorkspaceNow();
      } catch {
        throw new AuditSaveError("not_persisted");
      }
      ensureOwner();
      result = await deps.reloadWorkspaceForUser(ownerId);
    }
    const state = ensureOwner();
    if (result !== "applied") throw new AuditSaveError("not_persisted");
    return state;
  };

  const confirmedRecord = (opportunities: readonly Opportunity[]) => {
    const requestId = auditRequestId(action);
    const rows = opportunities.filter(
      (o) => o.id === id || (o.projectId === projectId && o.requestId === requestId),
    );
    if (!rows.length) return;
    const [record] = rows;
    const original = savedAuditAction(record);
    // The write is an upsert. A reused entity ID or an ambiguous match must
    // never replace someone’s edit or confirm a different scan as saved.
    if (
      rows.length !== 1 ||
      !validId(record.id) ||
      record.projectId !== projectId ||
      !activeAuditOpportunity(record) ||
      !original ||
      !sameFinding(action, original) ||
      opportunities.some((o) => o !== record && o.id === record.id)
    )
      throw new AuditSaveError("unavailable");
    return record;
  };
  const checkedProject = (state: ReturnType<SaveDeps["getState"]>) => {
    const sameId = state.projects.filter((p) => p.id === projectId);
    const [project] = sameId;
    if (
      sameId.length !== 1 ||
      !auditProjectReady(project) ||
      !matchingProjects([project], action.url).length
    )
      throw new AuditSaveError("project_mismatch");
    return project;
  };
  let state = await refresh();
  for (let attempt = 0; attempt < 2; attempt++) {
    ensureOwner();
    const current = readHandoff(storage, ref, ownerId);
    if (
      current.status !== "ok" ||
      !sameFinding(action, current.action) ||
      (current.pendingProjectId && current.pendingProjectId !== projectId)
    )
      throw new AuditSaveError("unavailable");
    const project = checkedProject(state);
    const existing = confirmedRecord(state.opportunities);
    if (existing) return { status: "already-saved", opportunityId: existing.id };
    const record = newOpportunityRecord({
      ...buildAuditOpportunity(action, project),
      id,
    });
    let status: "inserted" | "conflict" | undefined;
    try {
      status = await deps.insertAtRevision(ownerId, state.rev, state.opportunities.length, record);
    } catch {
      // The write may have reached the database before the response was lost. Verify before retrying.
    }
    state = await refresh();
    ensureOwner();
    checkedProject(state);
    const confirmed = confirmedRecord(state.opportunities);
    if (confirmed) {
      return {
        status: status === "conflict" ? "already-saved" : "saved",
        opportunityId: confirmed.id,
      };
    }
    if (status !== "conflict") break;
  }
  throw new AuditSaveError("not_persisted");
}

// One reviewed scan may be open in several tabs. Keep admission, the workspace
// confirmation and consumption of the ticket under the same origin-wide lock.
// Pin the project immediately before the first write. Even a lost reply or a
// closed tab must not let this ticket start another write to a different project.
export async function saveReviewedAudit(
  deps: SaveDeps,
  ticket: ScanTicket,
  projectId: string,
  reviewed: AuditFirstAction,
): Promise<SaveResult> {
  const { storage, ref, ownerId } = ticket;
  if (!storage || !auditRefFromParam(ref) || !validId(ownerId) || !validId(projectId))
    throw new AuditSaveError("unavailable");
  try {
    return await withAuditHandoffLock(ref, async () => {
      function checkedEntry() {
        const read = readEntry(storage, ref, Date.now());
        if (
          read.status !== "ok" ||
          read.entry.v !== 2 ||
          read.entry.ownerId !== ownerId ||
          !sameFinding(read.entry.action, reviewed) ||
          (read.entry.pendingProjectId && read.entry.pendingProjectId !== projectId)
        )
          throw new AuditSaveError("unavailable");
        return read.entry;
      }
      checkedEntry();
      const saved = await saveAuditAction(
        {
          ...deps,
          insertAtRevision: (...args) => {
            const current = checkedEntry();
            if (!current.pendingProjectId) {
              try {
                storage.setItem(
                  KEY_PREFIX + ref,
                  JSON.stringify({ ...current, pendingProjectId: projectId }),
                );
              } catch {
                throw new AuditSaveError("not_persisted");
              }
              if (checkedEntry().pendingProjectId !== projectId)
                throw new AuditSaveError("not_persisted");
            }
            return deps.insertAtRevision(...args);
          },
        },
        ticket,
        projectId,
      );
      checkedEntry();
      rememberAuditSave(storage, ref, ownerId, { projectId, opportunityId: saved.opportunityId });
      return saved;
    });
  } catch (error) {
    if (error instanceof AuditSaveError) throw error;
    throw new AuditSaveError("not_persisted");
  }
}
