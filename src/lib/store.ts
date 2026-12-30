import { CLEARED_SCHEDULE_FIELDS } from "./publish-outcome";
import {
  changesProjects,
  checkedWorkspaceRevision,
  checkProjectBatch,
  checkLocalChanges,
  includeProjectReverts,
  rememberProjectWrite,
  type PendingProjectWrite,
  WorkspaceProjectConflictError,
} from "./workspace-project-guard";
import { changedBrandOwnerFields } from "./knowledge-brand";
/**
 * Milo Growth — global app store.
 *
 * Reactive store built on `useSyncExternalStore`. Persistence is now backed by
 * the Lovable Cloud `workspaces` table (one row per signed-in user, JSON blob).
 *
 * Lifecycle:
 *   1. On sign-in the `_authenticated` layout calls `hydrateForUser(userId)`.
 *      - Fetches `workspaces.data` for the user.
 *      - If no row exists yet, seeds the user's workspace from `mock-data` so
 *        the Free Preview / first-run demo is immediately useful.
 *   2. Every action goes through `setState`, which debounces a server upsert.
 *   3. On sign-out the layout calls `resetStore()` so the next user does not
 *      see the previous user's data while their workspace is loading.
 *
 * Project-limit enforcement (`addProject`) reads `isOwner` from the caller —
 * owner bypass logic lives in `src/lib/auth.tsx`.
 */
import { useRef, useSyncExternalStore } from "react";
import { createSelectorCache } from "./selector-cache";
import { linkedAssetFor } from "./pipeline";
import { normalizeInternalPath } from "./markdown";
import type {
  Project,
  ServiceItem,
  Opportunity,
  DiscoverySuggestion,
  OpportunityLifecycleStatus,
  CalendarItem,
  ContentAsset,
  AuditResult,
  CompetitorAnalysisResult,
  AuthorityAnalysisResult,
  AuthorityOpportunity,
  AiEvaluationRun,
  AiVisibilityAnalysisResult,
  BacklinkAnalysisResult,
  LinkMarketplaceOrder,
  OutreachDraft,
  GrowthTask,
  PendingAction,
  PublishingConnectorType,
  WordPressPublishingSettings,
  ShopifyPublishingSettings,
} from "./types";
import type { AgencyBranding, BillingProfile, SubscriptionPlan } from "./billing";
import {
  seedProjects,
  seedServices,
  seedOpportunities,
  seedCalendar,
  seedContent,
} from "./mock-data";
import { supabase } from "@/integrations/supabase/client";
import { MARKET_CURRENCY, planPrice, projectLimitFor } from "./billing";
import {
  newOpportunityRecord,
  opportunityDeduplicationKey,
  opportunityView,
  restoreOpportunityRecord,
  transitionOpportunityRecord,
} from "./opportunities";

interface State {
  projects: Project[];
  services: ServiceItem[];
  opportunities: Opportunity[];
  discoverySuggestions: DiscoverySuggestion[];
  calendar: CalendarItem[];
  content: ContentAsset[];
  audits: AuditResult[];
  competitorAnalyses: CompetitorAnalysisResult[];
  authorityAnalyses: AuthorityAnalysisResult[];
  aiVisibilityAnalyses: AiVisibilityAnalysisResult[];
  /** Backlinks v1 — DataForSEO-powered link profile + gap analyses. */
  backlinkAnalyses: BacklinkAnalysisResult[];
  /** Marketplace v1 — reviewable sponsored-publication requests. */
  linkMarketplaceOrders: LinkMarketplaceOrder[];
  /** AI Outreach v1 — drafts and review queue; sending is a separate integration. */
  outreachDrafts: OutreachDraft[];
  /** Authority Builder v2 — trackable authority opportunities. */
  authorityOpportunities: AuthorityOpportunity[];
  /** AI Provider Router — internal model evaluation runs (latest 20). */
  aiEvaluationRuns: AiEvaluationRun[];
  /** Phase 1A — growth tasks (created via the Claude connector; UI follows).
   * MUST stay in the persisted snapshot: server-written tasks would otherwise
   * be dropped by the enumerated client save. */
  tasks: GrowthTask[];
  /** Phase 1B — proposals created via the Claude connector, resolved in the UI.
   * MUST stay in the persisted snapshot: server-written proposals would
   * otherwise be dropped by the enumerated client save. */
  pendingActions: PendingAction[];
  /** Billing v1 — workspace-level billing profile + subscription (optional). */
  billingProfile?: BillingProfile;
  subscription?: SubscriptionPlan;
  /** Agency white-label branding (persisted via meta extras; agency plan only). */
  agencyBranding?: AgencyBranding;
  activeProjectId: string;
  /** Whether the active user's workspace has been loaded from Cloud. */
  hydrated: boolean;
  /**
   * The last hydrate attempt FAILED (2026-07-25 outage lesson): a backend blip
   * must read as "couldn't load", never as "you have no workspace" — the old
   * empty-with-hydrated:true fallback dumped real users into the onboarding
   * wizard as if their data were gone. Never persisted.
   */
  hydrationFailed: boolean;
  /** The user whose workspace is currently in memory (null = signed out). */
  userId: string | null;
  /**
   * Optimistic-concurrency counter for the user's workspaces row. Saves ECHO
   * this value; the DB trigger (workspaces_rev_guard) verifies the echo and
   * increments. NEVER stored inside the `data` JSONB blob, and rev-only local
   * updates bypass setState/scheduleSave so they can't trigger another save.
   */
  rev: number;
}

const emptyState: State = {
  projects: [],
  services: [],
  opportunities: [],
  discoverySuggestions: [],
  calendar: [],
  content: [],
  audits: [],
  competitorAnalyses: [],
  authorityAnalyses: [],
  aiVisibilityAnalyses: [],
  backlinkAnalyses: [],
  linkMarketplaceOrders: [],
  outreachDrafts: [],
  authorityOpportunities: [],
  aiEvaluationRuns: [],
  tasks: [],
  pendingActions: [],
  activeProjectId: "",
  hydrated: false,
  hydrationFailed: false,
  userId: null,
  rev: 0,
};

// SSR / first-render snapshot uses the seed demo so public-side prerender and
// the brief moment before hydration still render a coherent shell.
const ssrSnapshot: State = {
  projects: seedProjects,
  services: seedServices,
  opportunities: seedOpportunities,
  discoverySuggestions: [],
  calendar: seedCalendar,
  content: seedContent,
  audits: [],
  competitorAnalyses: [],
  authorityAnalyses: [],
  aiVisibilityAnalyses: [],
  backlinkAnalyses: [],
  linkMarketplaceOrders: [],
  outreachDrafts: [],
  authorityOpportunities: [],
  aiEvaluationRuns: [],
  tasks: [],
  pendingActions: [],
  activeProjectId: seedProjects[0]?.id ?? "",
  hydrated: false,
  hydrationFailed: false,
  userId: null,
  rev: 0,
};

let state: State = ssrSnapshot;
const listeners = new Set<() => void>();

// Device-only selection identity. A → B → A in a single React batch must
// still retire callbacks captured on the first visit to A.
let activeProjectRevision = 0;
let notifiedProject = state.activeProjectId;
let notifiedProjects = state.projects;
let notifiedUnique = state.projects.filter((p) => p.id === notifiedProject).length === 1;
export const getActiveProjectRevision = () => activeProjectRevision;
const notify = () => {
  if (state.activeProjectId !== notifiedProject || state.projects !== notifiedProjects) {
    const unique = state.projects.filter((p) => p.id === state.activeProjectId).length === 1;
    if (state.activeProjectId !== notifiedProject || notifiedUnique !== unique)
      activeProjectRevision++;
    notifiedProject = state.activeProjectId;
    notifiedProjects = state.projects;
    notifiedUnique = unique;
  }
  listeners.forEach((l) => l());
};

// ---- Cloud persistence (debounced) ----
let saveTimer: ReturnType<typeof setTimeout> | null = null;
const SAVE_DEBOUNCE_MS = 600;

// ---- Workspace persistence status (AS) ----
// Reported, never authoritative: the save path itself is unchanged. The status is derived lazily
// per "persistence version" so a render never re-runs the diff, and a burst of edits runs it once.
let persistenceVersion = 0;
let saveInFlight = 0;
let editSeq = 0;
let lastSaveOutcome: SaveOutcomeRecord | null = null;
let lastPersistenceBump: "edit" | "other" = "other";
let saveStatusCache: { version: number; value: WorkspaceSaveStatus } | null = null;
const persistenceListeners = new Set<() => void>();
function touchPersistence(kind: "edit" | "other") {
  persistenceVersion += 1;
  lastPersistenceBump = kind;
  persistenceListeners.forEach((l) => l());
}

// P0 fix 2026-07-25: device-local active project. The blob's activeProjectId
// is whatever ANY tab/device saved last — restoring it on hydrate (and, worse,
// on conflict rehydrate) flipped this tab's active project mid-session, and
// mutations issued right after bound to the flipped project. localStorage wins.
function activeProjectStorageKey(userId: string): string {
  return `milo.activeProject.${userId}`;
}
function readStoredActiveProject(userId: string): string {
  try {
    return window.localStorage.getItem(activeProjectStorageKey(userId)) ?? "";
  } catch {
    return "";
  }
}
function writeStoredActiveProject(userId: string, projectId: string): void {
  try {
    window.localStorage.setItem(activeProjectStorageKey(userId), projectId);
  } catch {
    /* private mode etc. — the blob value remains the fallback */
  }
}

export const subscribeWorkspaceSaveStatus = (listener: () => void) => {
  persistenceListeners.add(listener);
  return () => {
    persistenceListeners.delete(listener);
  };
};

/** Memoized per persistence version; the diff runs only on a transition into "dirty" or a settle. */
export function getWorkspaceSaveStatus(): WorkspaceSaveStatus {
  if (saveStatusCache && saveStatusCache.version === persistenceVersion)
    return saveStatusCache.value;
  const previous = saveStatusCache?.value;
  const version = persistenceVersion;
  const value = deriveWorkspaceSaveStatus({
    hydrated: state.hydrated,
    userId: state.userId,
    epoch: workspaceEpoch,
    saveInFlight,
    hasBaseline: lastSavedDoc !== null,
    editSeq,
    lastOutcome: lastSaveOutcome,
    saveScheduled: saveTimer !== null,
    isDirty: () => {
      // An edit on top of an already-dirty workspace stays dirty; the next settle re-diffs.
      if (previous?.kind === "unsaved" && lastPersistenceBump === "edit") return true;
      return hasUnsavedWorkspaceChanges();
    },
  });
  saveStatusCache = { version, value };
  return value;
}

/** Store a DB-acknowledged rev locally. Bypasses setState/scheduleSave on purpose. */
function applyRev(rev: number) {
  state = { ...state, rev };
  notify();
}

// P0 fix 2026-07-25: conflict recovery merges instead of wiping (see
// workspace-merge.ts for the incident and the per-field contract).
import { type WorkspaceSnapshot } from "./workspace-merge";
import {
  deriveWorkspaceSaveStatus,
  NOT_READY_SAVE_STATUS,
  type SaveOutcomeRecord,
  type WorkspaceSaveStatus,
} from "./workspace-save-status";
import {
  assembleWorkspaceDoc,
  stableStringify,
  diffWorkspaceDocs,
  splitWorkspaceDoc,
  type WorkspaceBundle,
} from "./workspace-entities";

/** Enumerated persisted fields — rev is deliberately NOT part of `data`. */
function persistedSnapshot(s: State): WorkspaceSnapshot {
  return {
    projects: s.projects,
    services: s.services,
    opportunities: s.opportunities,
    discoverySuggestions: s.discoverySuggestions,
    calendar: s.calendar,
    content: s.content,
    audits: s.audits,
    competitorAnalyses: s.competitorAnalyses,
    authorityAnalyses: s.authorityAnalyses,
    aiVisibilityAnalyses: s.aiVisibilityAnalyses,
    backlinkAnalyses: s.backlinkAnalyses,
    linkMarketplaceOrders: s.linkMarketplaceOrders,
    outreachDrafts: s.outreachDrafts,
    authorityOpportunities: s.authorityOpportunities,
    aiEvaluationRuns: s.aiEvaluationRuns,
    tasks: s.tasks,
    pendingActions: s.pendingActions,
    billingProfile: s.billingProfile,
    // `subscription` is deliberately NOT persisted: entitlements live in the
    // service-role-only public.entitlements table and are mirrored into state
    // read-only by refreshEntitlement(). Saving it here would be a no-op
    // anyway (apply_workspace_entity_batch strips it), but leaving it out
    // makes the read-only contract explicit.
    agencyBranding: s.agencyBranding,
    activeProjectId: s.activeProjectId,
  };
}

/** Build a full hydrated State from a fetched workspaces row (hydrate + conflict rehydrate). */
function stateFromRow(userId: string, d: Partial<State>, rev: number): State {
  return {
    projects: d.projects ?? [],
    services: d.services ?? [],
    opportunities: d.opportunities ?? [],
    discoverySuggestions: d.discoverySuggestions ?? [],
    calendar: d.calendar ?? [],
    content: d.content ?? [],
    audits: d.audits ?? [],
    competitorAnalyses: d.competitorAnalyses ?? [],
    authorityAnalyses: d.authorityAnalyses ?? [],
    aiVisibilityAnalyses: d.aiVisibilityAnalyses ?? [],
    backlinkAnalyses: d.backlinkAnalyses ?? [],
    linkMarketplaceOrders: d.linkMarketplaceOrders ?? [],
    outreachDrafts: d.outreachDrafts ?? [],
    authorityOpportunities: d.authorityOpportunities ?? [],
    aiEvaluationRuns: d.aiEvaluationRuns ?? [],
    tasks: d.tasks ?? [],
    pendingActions: d.pendingActions ?? [],
    billingProfile: d.billingProfile,
    // Legacy value in the blob is ignored — refreshEntitlement() supplies it.
    subscription: undefined,
    agencyBranding: d.agencyBranding,
    activeProjectId: (() => {
      const stored = typeof window === "undefined" ? "" : readStoredActiveProject(userId);
      const projects = d.projects ?? [];
      if (stored && projects.some((p) => p.id === stored)) return stored;
      return d.activeProjectId ?? projects[0]?.id ?? "";
    })(),
    hydrated: true,
    hydrationFailed: false,
    userId,
    rev,
  };
}

/**
 * Per-entity persistence (scale migration 2026-07-26).
 *
 * A save no longer uploads the whole workspace doc (169-801 kB): it DIFFS the
 * current snapshot against the last doc known to be in the DB and sends only
 * the changed entities through ONE atomic RPC (~2 kB). Consequences:
 *  - project upserts and removals use the existing revision precondition.
 *    Other rows keep their existing batch and content guards. Only a known
 *    conflict or gap requires the extra read, never a full-document write.
 *  - the 2026-07-25 outage class (800 kB upsert storms) is structurally gone.
 *
 * `lastSavedDoc` is the diff baseline: the doc as READ from the server (set on
 * hydrate/reload) or as last successfully saved. Never persisted.
 */
let lastSavedDoc: WorkspaceSnapshot | null = null;
// The last revision known to describe ALL cached project rows. A successful
// non-project batch may skip another session's change. Never trust state.rev
// alone for a project write after such a gap.
let projectRevision: number | null = null;
let pendingProjectWrite: PendingProjectWrite | null = null;
// Invalidates asynchronous operations across hydration attempts and sign-out,
// including a sign-out/sign-in cycle for the same account.
let workspaceEpoch = 0;
let workspaceReloadSequence = 0;

// Review M3 (2026-07-25): saves are SERIALIZED. Overlapping saves could diff
// against the same baseline and double-apply; chaining guarantees each save
// snapshots AFTER the previous one advanced the baseline.
let saveChain: Promise<void> = Promise.resolve();

export function saveWorkspaceNow(): Promise<void> {
  const epoch = workspaceEpoch;
  const userId = state.userId;
  const next = saveChain.then(() => saveWorkspaceUnchained(epoch, userId));
  // Keep the chain alive through failures; callers still see the rejection.
  saveChain = next.catch(() => undefined);
  return next;
}

async function saveWorkspaceUnchained(
  epoch: number,
  requestedUserId: State["userId"],
): Promise<void> {
  // Status tracking only (AS): the body below is the unchanged save path. A save that never
  // reaches the network (session changed, not hydrated) is not reported as activity.
  if (
    workspaceEpoch !== epoch ||
    state.userId !== requestedUserId ||
    typeof window === "undefined" ||
    !state.hydrated ||
    !state.userId
  ) {
    return saveWorkspaceBody(epoch, requestedUserId);
  }
  const startedAtEdit = editSeq;
  saveInFlight += 1;
  touchPersistence("other");
  let outcome: SaveOutcomeRecord["kind"] = "unconfirmed";
  let reason: SaveOutcomeRecord["reason"] = "rejected";
  let projectConflict = false;
  try {
    await saveWorkspaceBody(epoch, requestedUserId);
    outcome = "confirmed";
  } catch (e) {
    projectConflict = e instanceof WorkspaceProjectConflictError;
    if (projectConflict || (e instanceof Error && /changed in another session/i.test(e.message)))
      reason = "conflict";
    throw e;
  } finally {
    if (workspaceEpoch === epoch) {
      saveInFlight -= 1;
      if (state.userId === requestedUserId) {
        lastSaveOutcome = {
          kind: outcome,
          reason,
          epoch,
          userId: requestedUserId,
          editSeq: startedAtEdit,
          ...(projectConflict ? { conflictScope: "project" as const } : {}),
        };
      }
    }
    touchPersistence("other");
  }
}

async function saveWorkspaceBody(epoch: number, requestedUserId: State["userId"]): Promise<void> {
  const assertCurrent = () => {
    if (workspaceEpoch !== epoch || state.userId !== requestedUserId) {
      throw new Error("The workspace session changed. Reopen the current workspace before saving.");
    }
  };
  assertCurrent();
  if (typeof window === "undefined") return;
  if (!state.hydrated || !state.userId) return;
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  const userId = state.userId;
  const capturedEdit = editSeq;
  const snapshot = persistedSnapshot(state);
  const diff = diffWorkspaceDocs(
    (lastSavedDoc ?? {}) as Record<string, unknown>,
    snapshot as Record<string, unknown>,
  );
  if (pendingProjectWrite)
    includeProjectReverts(
      diff,
      pendingProjectWrite,
      (lastSavedDoc ?? {}) as Record<string, unknown>,
    );
  if (diff.isEmpty) return;
  const savedContent = Array.isArray(lastSavedDoc?.content)
    ? (lastSavedDoc.content as ContentAsset[])
    : [];

  const guarded = changesProjects(diff);
  let known = projectRevision;
  let inspected = false;
  // Reconcile an unknown outcome before sending another write. A second
  // offline attempt must not replace the only evidence of the first one.
  let condition = guarded && pendingProjectWrite === null ? known : null;
  const inspect = async () => {
    inspected = true;
    const read = await boundedBundleRead(userId);
    assertCurrent();
    if (read === RELOAD_TIMED_OUT || read.error || !read.data || !lastSavedDoc)
      throw new Error("The latest project state could not be confirmed.");
    const check = checkProjectBatch(
      lastSavedDoc as Record<string, unknown>,
      diff,
      read.data as unknown as WorkspaceBundle,
      pendingProjectWrite,
    );
    // A definitive revision mismatch cannot be resolved by reading an
    // equally old snapshot, or one older than a revision already observed.
    if ((condition !== null && check.revision <= condition) || check.revision < state.rev)
      throw new WorkspaceProjectConflictError();
    condition = check.revision;
    known = check.complete ? condition : null;
  };

  const applyBatch = async () => {
    assertCurrent();
    if (guarded && condition === null) throw new WorkspaceProjectConflictError();
    if (inspected && capturedEdit !== editSeq)
      checkLocalChanges(
        diff,
        diffWorkspaceDocs(
          snapshot as Record<string, unknown>,
          persistedSnapshot(state) as Record<string, unknown>,
        ),
      );
    const sentAt = condition;
    const remember = () => {
      if (
        guarded &&
        sentAt !== null &&
        workspaceEpoch === epoch &&
        state.userId === requestedUserId
      )
        pendingProjectWrite = rememberProjectWrite(diff, sentAt);
    };
    try {
      const response = await supabase.rpc(
        "apply_workspace_entity_batch" as never,
        {
          p_user_id: userId,
          p_upserts: diff.upserts.map((row) =>
            row.collection === "content"
              ? {
                  ...row,
                  expected_data: savedContent.find((a) => a.id === row.entity_id) ?? null,
                }
              : row,
          ),
          p_deletes: diff.deletes,
          p_meta: diff.meta,
          p_expected_rev: condition,
        } as never,
      );
      if (guarded && sentAt !== null) {
        if (response.error) {
          // SQL refusals are definitive. A lost response or transport
          // failure might have committed. Never repeat it in this operation.
          if (!/^[A-Z0-9]{5}$/.test(response.error.code ?? "")) remember();
        } else if (checkedWorkspaceRevision(response.data) !== sentAt + 1) remember();
      }
      return response;
    } catch (error) {
      remember();
      throw error;
    }
  };

  if (guarded && condition === null) await inspect();
  let { data: newRev, error } = await applyBatch();
  assertCurrent();
  if (error && !guarded && /workspace_not_migrated/i.test(error.message ?? "")) {
    // Legacy repair for non-project batches only. Requires the serialized
    // backfill migration so a losing caller can never recreate rows.
    const { entities, meta } = splitWorkspaceDoc(snapshot as Record<string, unknown>);
    const { data: created, error: backfillError } = await supabase.rpc(
      "backfill_workspace_entities" as never,
      {
        p_user_id: userId,
        p_entities: entities,
        p_meta: meta,
      } as never,
    );
    assertCurrent();
    if (backfillError) throw backfillError;
    if (typeof created !== "boolean") throw new Error("workspace_backfill_unexpected");
    if (created) {
      // A new marker can cover preexisting rows. Confirm the snapshot once.
      const fresh = await boundedBundleRead(userId);
      assertCurrent();
      if (fresh === RELOAD_TIMED_OUT) throw new Error("workspace_read_failed");
      if (fresh.error) throw fresh.error;
      const bundle = fresh.data as WorkspaceBundle | null;
      if (
        !bundle ||
        !Array.isArray(bundle.entities) ||
        checkedWorkspaceRevision(bundle.meta?.rev) === null
      )
        throw new Error("workspace_read_failed");
      if (
        !diffWorkspaceDocs(snapshot as Record<string, unknown>, assembleWorkspaceDoc(bundle))
          .isEmpty
      )
        throw new WorkspaceProjectConflictError();
      lastSavedDoc = snapshot;
      // The next project write must inspect the recovered version first.
      projectRevision = null;
      return;
    }
    // Review MEDIUM-1: created=false means a CONCURRENT actor migrated the
    // user between our failed batch and the backfill — which then no-opped
    // (already migrated). Advancing the baseline here would silently
    // discard every local edit. Retry the batch against the now-existing
    // meta row instead, and fall through to the shared confirm/throw path.
    pendingProjectWrite = null;
    known = null;
    ({ data: newRev, error } = await applyBatch());
    assertCurrent();
  }
  // Only a definite revision rejection can trigger one read and conditional
  // resubmission. Timeouts, unknown outcomes and content refusals never do.
  const revisionConflict = (failure: { code?: string; message?: string } | null) =>
    failure?.code === "40001" && failure.message === "workspace_conflict";
  if (guarded && revisionConflict(error)) {
    if (inspected) throw new WorkspaceProjectConflictError();
    await inspect();
    ({ data: newRev, error } = await applyBatch());
    assertCurrent();
    if (revisionConflict(error)) throw new WorkspaceProjectConflictError();
  }
  if (error && /workspace_content_changed/i.test(error.message ?? "")) {
    const { toast } = await import("sonner");
    assertCurrent();
    toast.error(
      "This draft changed in another session. Your local edits are still here. Copy them before refreshing to open the saved version.",
    );
    throw new Error(
      "This draft changed in another session. Copy your local edits before refreshing.",
    );
  }
  if (error) throw error; // project-cap + all other errors keep their existing paths
  if (state.userId === userId) {
    const revision = checkedWorkspaceRevision(newRev);
    if (guarded && (condition === null || revision === null || revision !== condition + 1))
      throw new Error("The project save was not acknowledged.");
    projectRevision = known !== null && revision === known + 1 ? revision : null;
    pendingProjectWrite = null;
    lastSavedDoc = snapshot; // baseline advances only after a confirmed write
    applyRev(Number(newRev ?? state.rev + 1));
  }
}

function scheduleSave() {
  if (typeof window === "undefined") return;
  if (!state.hydrated || !state.userId) return;
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    try {
      await saveWorkspaceNow();
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (/Project limit reached/i.test(message)) {
        const { toast } = await import("sonner");
        toast.error(message);
      } else {
        console.warn("[workspace] save failed", e);
      }
    }
  }, SAVE_DEBOUNCE_MS);
}

export const setState = (updater: (s: State) => State) => {
  state = updater(state);
  editSeq += 1;
  scheduleSave();
  notify();
  touchPersistence("edit");
};

/** State change that must NOT trigger a workspace save (server-owned data). */
const setStateNoSave = (updater: (s: State) => State) => {
  state = updater(state);
  notify();
};

export const getState = () => state;

/** Read-only workspace session identity for callers that must suppress stale settlements:
 * the real hydration/sign-out epoch plus the signed-in user and hydration flag. */
export const getWorkspaceSaveContext = (): {
  epoch: number;
  userId: string | null;
  hydrated: boolean;
} => ({ epoch: workspaceEpoch, userId: state.userId, hydrated: state.hydrated });

/** True while the current snapshot differs from the last CONFIRMED save (or nothing is confirmable yet). */
export function hasUnsavedWorkspaceChanges(): boolean {
  if (!state.hydrated || !state.userId || pendingProjectWrite) return true;
  return !diffWorkspaceDocs(
    (lastSavedDoc ?? {}) as Record<string, unknown>,
    persistedSnapshot(state) as Record<string, unknown>,
  ).isEmpty;
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
};

// ---- Hydration lifecycle ----

/**
 * Load the workspace for `userId` from Cloud, seeding from mock-data if the
 * user has no row yet. Idempotent per (userId).
 */
export async function hydrateForUser(userId: string): Promise<void> {
  if (state.userId === userId && state.hydrated) return;
  const epoch = ++workspaceEpoch;
  // Old requests retain their lifecycle guards; the new session must not wait
  // for an old account's network request before it can save its own work.
  saveChain = Promise.resolve();
  const isCurrent = () => workspaceEpoch === epoch && state.userId === userId;

  // Reset visible state to a clean loading shell scoped to this user.
  lastSavedDoc = null;
  projectRevision = null;
  pendingProjectWrite = null;
  saveInFlight = 0;
  lastSaveOutcome = null;
  state = { ...emptyState, userId };
  notify();
  touchPersistence("other");

  try {
    // Per-entity read: ONE RPC returns {meta, entities}; null = not migrated.
    const { data: bundleRaw, error } = await supabase.rpc(
      "read_workspace_bundle" as never,
      {
        p_user_id: userId,
      } as never,
    );
    if (!isCurrent()) return;
    if (error) throw error;

    if (bundleRaw) {
      const bundle = bundleRaw as unknown as WorkspaceBundle;
      const doc = assembleWorkspaceDoc(bundle);
      state = stateFromRow(userId, doc as Partial<State>, Number(bundle.meta.rev ?? 0));
      lastSavedDoc = doc as WorkspaceSnapshot; // diff baseline = the doc as stored
      projectRevision = checkedWorkspaceRevision(bundle.meta.rev);
    } else {
      // Legacy blob (pre-migration) or first-run. Either way the backfill RPC
      // creates the entity rows + meta marker; the blob is never written again.
      const { data: row, error: rowError } = await supabase
        .from("workspaces")
        .select("data,rev")
        .eq("user_id", userId)
        .maybeSingle();
      if (!isCurrent()) return;
      if (rowError) throw rowError;

      const r = row as { data?: unknown } | null;
      const doc = r?.data && typeof r.data === "object" ? (r.data as Record<string, unknown>) : {};
      const { entities, meta } = splitWorkspaceDoc(doc);
      const { error: backfillError } = await supabase.rpc(
        "backfill_workspace_entities" as never,
        {
          p_user_id: userId,
          p_entities: entities,
          p_meta: meta,
        } as never,
      );
      if (!isCurrent()) return;
      // Never accept local edits on a failed migration, or replay a
      // full optimistic snapshot over a workspace migrated by another tab.
      if (backfillError) throw backfillError;
      // Even a new migration marker may cover a preexisting project row.
      // Use the actual committed snapshot, including any preserved pauses.
      const fresh = await boundedBundleRead(userId);
      if (!isCurrent()) return;
      if (fresh === RELOAD_TIMED_OUT) throw new Error("workspace_read_failed");
      if (fresh.error) throw fresh.error;
      const bundle = fresh.data as WorkspaceBundle | null;
      const revision =
        bundle && typeof bundle === "object" && Array.isArray(bundle.entities)
          ? checkedWorkspaceRevision(bundle.meta?.rev)
          : null;
      if (!bundle || revision === null) throw new Error("workspace_read_failed");
      const current = assembleWorkspaceDoc(bundle);
      state = stateFromRow(userId, current as Partial<State>, revision);
      lastSavedDoc = current as WorkspaceSnapshot;
      projectRevision = revision;
    }
  } catch (e) {
    if (!isCurrent()) return;
    // 2026-07-25 outage lesson: NEVER present a load failure as an empty
    // workspace. Fail loudly instead: the authenticated layout renders a
    // retry screen while hydrationFailed is set, saves stay disabled
    // (hydrated:false), and the onboarding guard stays inert.
    console.warn("[workspace] hydrate failed — showing retry screen", e);
    state = { ...emptyState, hydrationFailed: true, userId };
    lastSavedDoc = null;
    projectRevision = null;
    pendingProjectWrite = null;
  }
  notify();
  touchPersistence("other");
  // Entitlement is server-owned; mirror it in after the workspace loads.
  await refreshEntitlement();
}

export function resetStore(): void {
  workspaceEpoch += 1;
  saveChain = Promise.resolve();
  lastSavedDoc = null;
  projectRevision = null;
  pendingProjectWrite = null; // diff baseline is per signed-in user
  saveInFlight = 0;
  lastSaveOutcome = null;

  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  state = ssrSnapshot;
  notify();
  touchPersistence("other");
}

/**
 * Re-fetch the current user's workspace row and replace state IN PLACE (no
 * loading-shell reset, no save). Unlike hydrateForUser, this has no
 * already-hydrated early-return — it is for reflecting a SERVER-side mutation
 * the client didn't make locally (e.g. owner resolution of a pending action)
 * so the UI shows the new server state + rev immediately. A fresh state object
 * (and fresh collection arrays via stateFromRow) drives useStore re-renders.
 * Never throws; a failed reload simply leaves the current state untouched.
 * Dirty local edits take precedence. A skipped reload requires a later refresh
 * after saving; it must not silently discard edits or undo a concurrent save.
 */
/** What a reload did. `applied`: fresh server truth replaced the clean local
 * workspace. `unsaved`: refused (before or after the read) because local changes
 * are not saved — they are never overwritten. `unavailable`: the read failed, passed
 * its deadline or returned nothing. `skipped`: not this hydrated user any more (sign-out/switch,
 * a newer reload or a save superseded it). Existing callers may ignore it. */
export type WorkspaceReloadResult = "applied" | "unsaved" | "unavailable" | "skipped";
/** CX: a reload read that has not answered within this deadline is abandoned
 * (aborted where the client supports it) and reported `unavailable`. Its late
 * response can never apply: nothing awaits it any more. */
export const WORKSPACE_RELOAD_TIMEOUT_MS = 15_000;
const RELOAD_TIMED_OUT = Symbol("reload timed out");
async function boundedBundleRead(
  userId: string,
): Promise<typeof RELOAD_TIMED_OUT | { data: unknown; error: unknown }> {
  const abort = new AbortController();
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const query = supabase.rpc(
    "read_workspace_bundle" as never,
    {
      p_user_id: userId,
    } as never,
  );
  const request =
    typeof (query as { abortSignal?: unknown }).abortSignal === "function"
      ? query.abortSignal(abort.signal)
      : query;
  const read = await Promise.race([
    request,
    new Promise<typeof RELOAD_TIMED_OUT>((resolve) => {
      deadline = setTimeout(() => {
        abort.abort();
        resolve(RELOAD_TIMED_OUT);
      }, WORKSPACE_RELOAD_TIMEOUT_MS);
    }),
  ]).finally(() => clearTimeout(deadline));
  return read;
}

// Audit-only cleanliness ignores device selection and the never-persisted subscription.
// Never ignore actual edits or pending saves.
function isAuditSetupClean(baseline: WorkspaceSnapshot | null): boolean {
  // A local revert can look clean while an earlier save may have committed.
  if (!baseline || pendingProjectWrite !== null || saveInFlight !== 0 || saveTimer != null)
    return false;
  const current = persistedSnapshot(state) as Record<string, unknown>;
  const projected: Record<string, unknown> = { ...(baseline as Record<string, unknown>) };
  for (const key of ["activeProjectId", "subscription"]) {
    if (key in current) projected[key] = current[key];
    else delete projected[key];
  }
  return diffWorkspaceDocs(projected, current).isEmpty;
}

export async function reloadWorkspaceForUser(
  userId: string,
  options: { auditSetup?: boolean } = {},
): Promise<WorkspaceReloadResult> {
  if (typeof window === "undefined") return "skipped";
  const epoch = workspaceEpoch;
  const sequence = ++workspaceReloadSequence;
  const baseline = lastSavedDoc;
  const isClean = () =>
    pendingProjectWrite === null &&
    saveInFlight === 0 &&
    (options.auditSetup === true
      ? isAuditSetupClean(baseline)
      : !!baseline &&
        diffWorkspaceDocs(
          baseline as Record<string, unknown>,
          persistedSnapshot(state) as Record<string, unknown>,
        ).isEmpty);
  if (state.userId !== userId || !state.hydrated) return "skipped";
  if (!isClean()) return "unsaved";
  try {
    const read = await boundedBundleRead(userId);
    if (read === RELOAD_TIMED_OUT) return "unavailable";
    const { data: bundleRaw } = read;
    // Guard against a user switch mid-flight: only apply if still the same user.
    if (
      state.userId !== userId ||
      workspaceEpoch !== epoch ||
      workspaceReloadSequence !== sequence ||
      lastSavedDoc !== baseline
    )
      return "skipped";
    if (!isClean()) return "unsaved";
    const bundle = bundleRaw as WorkspaceBundle | null;
    const rev = checkedWorkspaceRevision(bundle?.meta?.rev);
    if (read.error || !bundle || !Array.isArray(bundle.entities) || rev === null)
      return "unavailable";
    const doc = assembleWorkspaceDoc(bundle);
    // Workspace rows cannot grant or revoke a plan. Keep the latest display
    // mirror supplied by the separate authoritative entitlement request.
    state = {
      ...stateFromRow(userId, doc as Partial<State>, rev),
      subscription: state.subscription,
    };
    lastSavedDoc = doc as WorkspaceSnapshot; // fresh server truth = fresh baseline
    projectRevision = rev;
    notify();
    touchPersistence("other");
    return "applied";
  } catch (e) {
    console.warn("[workspace] reload failed", e);
    return "unavailable";
  }
}

// ---- React hook ----

const shallowEqual = (a: unknown, b: unknown): boolean => {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) return false;
    return true;
  }
  if (a && b && typeof a === "object" && typeof b === "object") {
    const ak = Object.keys(a as object);
    const bk = Object.keys(b as object);
    if (ak.length !== bk.length) return false;
    for (const k of ak) {
      if (!Object.is((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]))
        return false;
    }
    return true;
  }
  return false;
};

export function useStore<T>(selector: (s: State) => T): T {
  const cache = useRef<ReturnType<typeof createSelectorCache<State, T>> | null>(null);
  const serverCache = useRef<ReturnType<typeof createSelectorCache<State, T>> | null>(null);
  if (!cache.current) cache.current = createSelectorCache<State, T>(shallowEqual);
  if (!serverCache.current) serverCache.current = createSelectorCache<State, T>(shallowEqual);
  // A notification can run a selector closed over the PREVIOUS project id.
  // React then rerenders with the new id but the same state object. Cache both
  // identities, or that second selector is never evaluated and its rows vanish.
  return useSyncExternalStore(
    subscribe,
    () => cache.current!.read(state, selector),
    () => serverCache.current!.read(ssrSnapshot, selector),
  );
}

// The setup transaction already committed the active project. Only update this device.
export function selectConfirmedAuditProject(ownerId: string, epoch: number, id: string): void {
  const rows = state.projects.filter((p) => p.id === id);
  if (
    !ownerId ||
    !id ||
    !state.hydrated ||
    state.userId !== ownerId ||
    epoch !== workspaceEpoch ||
    !isAuditSetupClean(lastSavedDoc) ||
    rows.length !== 1 ||
    rows[0].setupComplete !== true ||
    getConfirmedSetup(ownerId, id)?.unchanged !== true
  ) {
    throw new Error("onboarding_project_changed");
  }
  writeStoredActiveProject(ownerId, id);
  if (state.activeProjectId !== id) {
    setStateNoSave((s) => ({ ...s, activeProjectId: id }));
    touchPersistence("other");
  }
}

export async function insertAuditSetup(
  ownerId: string,
  epoch: number,
  rev: number,
  project: Project,
  services: ServiceItem[],
  isOwner: boolean,
): Promise<void> {
  const changed = () => new Error("onboarding_project_changed");
  if (
    !ownerId ||
    !state.hydrated ||
    state.userId !== ownerId ||
    epoch !== workspaceEpoch ||
    !Number.isSafeInteger(rev) ||
    rev < 0 ||
    rev !== state.rev ||
    !isAuditSetupClean(lastSavedDoc)
  ) {
    throw changed();
  }

  const rows = state.projects.filter((p) => p.id === project.id);
  if (!project.id || rows.length > 1) throw changed();
  const index = state.projects.findIndex((p) => p.id === project.id);
  if (index < 0 && !isOwner) {
    const cap = projectLimitFor(state.subscription);
    if (state.projects.length >= cap) throw new ProjectLimitError(cap);
  }

  const ids = new Set<string>();
  for (const service of services) {
    if (
      !service.id ||
      service.projectId !== project.id ||
      ids.has(service.id) ||
      state.services.some((s) => s.id === service.id)
    ) {
      throw changed();
    }
    ids.add(service.id);
  }

  const { error } = await supabase.rpc(
    "apply_workspace_entity_batch" as never,
    {
      p_user_id: ownerId,
      p_expected_rev: rev,
      p_upserts: [
        {
          collection: "projects",
          entity_id: project.id,
          ord: index >= 0 ? index : state.projects.length,
          data: project,
        },
        ...services.map((service, i) => ({
          collection: "services",
          entity_id: service.id,
          ord: state.services.length + i,
          data: service,
        })),
      ],
      p_deletes: [],
      p_meta: { activeProjectId: project.id },
    } as never,
  );
  if (error) {
    if (error.code === "40001") throw changed();
    throw new Error(error.message || "onboarding_project_save_failed");
  }
}

/** The audit imports one entity against the revision it actually read. A conflict must re-read before writing. */
export const auditSaveDeps = {
  getState,
  // Ignore device selection and obsolete subscription metadata only for the audit handoff.
  reloadWorkspaceForUser: (userId: string) => reloadWorkspaceForUser(userId, { auditSetup: true }),
  saveWorkspaceNow,
  async insertAtRevision(
    ownerId: string,
    rev: number,
    position: number,
    item: Opportunity,
  ): Promise<"inserted" | "conflict"> {
    const { error } = await supabase.rpc(
      "apply_workspace_entity_batch" as never,
      {
        p_user_id: ownerId,
        p_expected_rev: rev,
        p_upserts: [{ collection: "opportunities", entity_id: item.id, ord: position, data: item }],
        p_deletes: [],
        p_meta: {},
      } as never,
    );
    if (error?.code === "40001") return "conflict";
    if (error) throw error;
    return "inserted";
  },
};

const NO_CONFIRMED_OPPORTUNITIES: readonly Opportunity[] = [];
function getConfirmedOpportunities(): readonly Opportunity[] {
  return state.hydrated && state.userId && Array.isArray(lastSavedDoc?.opportunities)
    ? (lastSavedDoc.opportunities as Opportunity[])
    : NO_CONFIRMED_OPPORTUNITIES;
}

export function useConfirmedOpportunities(): readonly Opportunity[] {
  return useSyncExternalStore(
    subscribeWorkspaceSaveStatus,
    getConfirmedOpportunities,
    () => NO_CONFIRMED_OPPORTUNITIES,
  );
}

/** A restored setup belongs to its saved project even when another tab changed
 * the active selection. Only use this owner's acknowledged rows. A local
 * removal or an unconfirmed replacement must not become a navigation target. */
export function getConfirmedSetup(ownerId: string, projectId: string) {
  if (!ownerId || !projectId || !state.hydrated || state.userId !== ownerId || !lastSavedDoc)
    return null;
  const saved = lastSavedDoc as Partial<Pick<State, "projects" | "services">>;
  const project = saved.projects?.find((row) => row.id === projectId);
  const current = state.projects.find((row) => row.id === projectId);
  if (!project || !current) return null;
  return {
    project,
    services: (saved.services ?? []).filter((row) => row.projectId === projectId),
    unchanged: shallowEqual(project, current),
  };
}

/** Null means that the inputs or suggestions aren't confirmed, not that
 * this project needs a new paid run. Other projects never authorise this one. */
export function getConfirmedSetupTopics(
  ownerId: string,
  projectId: string,
): DiscoverySuggestion[] | null {
  const setup = getConfirmedSetup(ownerId, projectId);
  if (!lastSavedDoc || !setup?.unchanged || !setup.project.setupComplete) return null;
  const baseline = lastSavedDoc as Partial<
    Pick<State, "services" | "projects" | "opportunities" | "discoverySuggestions">
  >;
  if (
    state.projects.filter((row) => row.id === projectId).length !== 1 ||
    baseline.projects?.filter((row) => row.id === projectId).length !== 1
  )
    return null;
  for (const key of ["services", "opportunities", "discoverySuggestions"] as const) {
    const current = state[key].filter((row) => row.projectId === projectId);
    const saved = (baseline[key] ?? []).filter((row) => row.projectId === projectId);
    if (saved.length !== current.length || saved.some((row, i) => !shallowEqual(row, current[i])))
      return null;
  }
  const items = state.discoverySuggestions.filter(
    (row) => row.projectId === projectId && row.status === "suggested",
  );
  const ids = new Set(items.map((row) => row.id));
  if (
    ids.size !== items.length ||
    items.some((row) => !row.id || !row.title?.trim()) ||
    state.discoverySuggestions.some(
      (row) => ids.has(row.id) && (row.projectId !== projectId || row.status !== "suggested"),
    )
  )
    return null;
  return items;
}

/** Validate project inputs without replacing the open form. A missing, delayed or
 * malformed read is never permission to generate. The revision is also used to
 * make the append conditional on the exact workspace checked before generation. */
async function setupAppendPosition(
  ownerId: string,
  projectId: string,
  rev: number,
  additions: readonly DiscoverySuggestion[] = [],
): Promise<number | null> {
  const epoch = workspaceEpoch;
  const revision = getActiveProjectRevision();
  const baseline = lastSavedDoc;
  const valid = () =>
    !!baseline &&
    workspaceEpoch === epoch &&
    state.activeProjectId === projectId &&
    getActiveProjectRevision() === revision &&
    lastSavedDoc === baseline &&
    state.rev === rev &&
    Number.isSafeInteger(rev) &&
    rev >= 0 &&
    getConfirmedSetupTopics(ownerId, projectId) !== null;
  if (!valid() || !baseline) return null;
  const controller = new AbortController();
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    const query = supabase.rpc("read_workspace_bundle" as never, { p_user_id: ownerId } as never);
    const request =
      typeof query.abortSignal === "function" ? query.abortSignal(controller.signal) : query;
    const response = await Promise.race([
      request,
      new Promise<null>((resolve) => {
        deadline = setTimeout(() => {
          controller.abort();
          resolve(null);
        }, WORKSPACE_RELOAD_TIMEOUT_MS);
      }),
    ]);
    if (!valid() || !response) return null;
    const { data: raw, error } = response;
    if (error || !raw) return null;
    const bundle = raw as unknown as WorkspaceBundle;
    if (bundle.meta?.rev !== rev + (additions.length ? 1 : 0) || !Array.isArray(bundle.entities))
      return null;
    let nextOrdinal = 0;
    const seen = new Set<string>();
    for (const entity of bundle.entities) {
      if (entity.collection !== "discoverySuggestions") continue;
      const saved = entity.data as { id?: string; projectId?: string } | null;
      if (
        !saved ||
        typeof saved.id !== "string" ||
        !saved.id.trim() ||
        entity.entity_id !== saved.id ||
        typeof saved.projectId !== "string" ||
        !saved.projectId.trim() ||
        seen.has(saved.id) ||
        !Number.isSafeInteger(entity.ord) ||
        entity.ord < 0
      )
        return null;
      seen.add(saved.id);
      nextOrdinal = Math.max(nextOrdinal, entity.ord + 1);
    }
    const remote = assembleWorkspaceDoc(bundle);
    for (const key of ["projects", "services", "opportunities", "discoverySuggestions"] as const) {
      const inScope = (row: { id: string; projectId?: string }) =>
        (key === "projects" ? row.id : row.projectId) === projectId;
      const localRows = (baseline[key] ?? []) as { id: string; projectId?: string }[];
      const remoteRows = remote[key] as { id: string; projectId?: string }[];
      if (!Array.isArray(remoteRows) || !Array.isArray(localRows)) return null;
      // Use the entire suggestion collection to check cross-project identifiers
      // and the append position. Other collections are only relevant in scope.
      if (key === "discoverySuggestions") {
        if (stableStringify([...localRows, ...additions]) !== stableStringify(remoteRows))
          return null;
      } else if (
        stableStringify(localRows.filter(inScope)) !== stableStringify(remoteRows.filter(inScope))
      )
        return null;
    }
    return valid() ? nextOrdinal : null;
  } catch {
    return null;
  } finally {
    clearTimeout(deadline);
  }
}

export async function confirmedSetupStillCurrent(ownerId: string, projectId: string) {
  return (await setupAppendPosition(ownerId, projectId, state.rev)) !== null;
}

/** Save a single reviewed setup result. Never queue a retry or let an optimistic
 * row leak to Discover when either the commit or the readback is uncertain. */
export async function appendSetupTopics(
  ownerId: string,
  projectId: string,
  rev: number,
  items: DiscoverySuggestion[],
): Promise<void> {
  const changed = () => new Error("setup_topics_unconfirmed");
  const baseline = lastSavedDoc;
  const epoch = workspaceEpoch;
  const selection = getActiveProjectRevision();
  const pending = state.discoverySuggestions;
  const valid = () =>
    lastSavedDoc === baseline &&
    workspaceEpoch === epoch &&
    getActiveProjectRevision() === selection &&
    state.userId === ownerId &&
    state.rev === rev &&
    state.activeProjectId === projectId &&
    state.discoverySuggestions === pending &&
    getConfirmedSetupTopics(ownerId, projectId)?.length === 0;
  const ids = new Set(items.map((item) => item.id));
  if (
    !baseline ||
    !valid() ||
    !Number.isSafeInteger(rev) ||
    rev < 0 ||
    !items.length ||
    ids.size !== items.length ||
    items.some(
      (item) =>
        !item.id?.trim() ||
        !item.title?.trim() ||
        item.projectId !== projectId ||
        item.status !== "suggested",
    ) ||
    pending.some((row) => ids.has(row.id))
  )
    throw changed();
  const position = await setupAppendPosition(ownerId, projectId, rev);
  if (position === null || position + items.length - 1 > 2147483647 || !valid()) throw changed();
  const { data: nextRev, error } = await supabase.rpc(
    "apply_workspace_entity_batch" as never,
    {
      p_user_id: ownerId,
      p_expected_rev: rev,
      p_upserts: items.map((item, i) => ({
        collection: "discoverySuggestions",
        entity_id: item.id,
        ord: position + i,
        data: item,
      })),
      p_meta: {},
      p_deletes: [],
    } as never,
  );
  if (
    error ||
    nextRev !== rev + 1 ||
    !valid() ||
    (await setupAppendPosition(ownerId, projectId, rev, items)) === null ||
    !valid()
  )
    throw changed();
  const discoverySuggestions = [...pending, ...items];
  lastSavedDoc = { ...baseline, discoverySuggestions };
  setStateNoSave((s) => ({ ...s, rev: rev + 1, discoverySuggestions }));
  touchPersistence("other");
}

/**
 * A rejected save leaves the optimistic profile in memory across remounts.
 * Return null until this account's entire profile matches its confirmed
 * baseline. Undefined means the confirmed profile has no billing country.
 */
export function getConfirmedBillingCountry(userId: string | null): string | undefined | null {
  if (
    !userId ||
    state.userId !== userId ||
    !state.hydrated ||
    !lastSavedDoc ||
    !shallowEqual(state.billingProfile, lastSavedDoc.billingProfile)
  )
    return null;
  return state.billingProfile?.billingCountry;
}

export function useConfirmedBillingCountry(userId: string | null) {
  return useSyncExternalStore(
    subscribeWorkspaceSaveStatus,
    () => getConfirmedBillingCountry(userId),
    () => null,
  );
}

/** Reactive global workspace persistence status for the shell (SSR: not ready). */
export function useWorkspaceSaveStatus(): WorkspaceSaveStatus {
  return useSyncExternalStore(
    subscribeWorkspaceSaveStatus,
    getWorkspaceSaveStatus,
    () => NOT_READY_SAVE_STATUS,
  );
}

export const uid = () => Math.random().toString(36).slice(2, 10);

// --- sample (demo) data ---------------------------------------------------
// Rows that originate from `mock-data` are illustrative, not the user's own
// data. They keep their stable seed IDs forever, so identity is enough to tell
// them apart — no extra flag has to be persisted.
const SAMPLE_IDS: ReadonlySet<string> = new Set<string>([
  ...seedProjects.map((p) => p.id),
  ...seedServices.map((s) => s.id),
  ...seedOpportunities.map((o) => o.id),
  ...seedCalendar.map((c) => c.id),
  ...seedContent.map((c) => c.id),
]);

/** True when a row came from the seeded demo workspace rather than the user. */
export const isSampleId = (id: string | undefined | null): boolean =>
  Boolean(id) && SAMPLE_IDS.has(id as string);

/** Whether any seeded demo row is still present in the workspace. */
export const hasSampleData = (s: State): boolean =>
  s.projects.some((p) => isSampleId(p.id)) ||
  s.services.some((x) => isSampleId(x.id)) ||
  s.opportunities.some((x) => isSampleId(x.id)) ||
  s.calendar.some((x) => isSampleId(x.id)) ||
  s.content.some((x) => isSampleId(x.id));

/** One-click removal of every seeded demo row, keeping the user's own work. */
export const clearSampleData = () =>
  setState((s) => {
    const sampleProjectIds = new Set(s.projects.filter((p) => isSampleId(p.id)).map((p) => p.id));
    const keep = <T extends { id: string; projectId?: string }>(rows: T[]) =>
      rows.filter((r) => !isSampleId(r.id) && !(r.projectId && sampleProjectIds.has(r.projectId)));
    const projects = s.projects.filter((p) => !isSampleId(p.id));
    const activeProjectId = projects.some((p) => p.id === s.activeProjectId)
      ? s.activeProjectId
      : (projects[0]?.id ?? "");
    if (s.userId) writeStoredActiveProject(s.userId, activeProjectId);
    return {
      ...s,
      projects,
      services: keep(s.services),
      opportunities: keep(s.opportunities),
      calendar: keep(s.calendar),
      content: keep(s.content),
      activeProjectId,
    };
  });

// --- actions ---
export const setActiveProject = (id: string) =>
  setState((s) => {
    if (s.userId) writeStoredActiveProject(s.userId, id);
    return { ...s, activeProjectId: id };
  });

export const setAgencyBranding = (branding: AgencyBranding | undefined) =>
  setState((s) => ({ ...s, agencyBranding: branding }));

export class ProjectLimitError extends Error {
  constructor(public readonly max: number) {
    super(`Project limit reached (${max}). Upgrade your plan to add more projects.`);
    this.name = "ProjectLimitError";
  }
}

/**
 * Create a project. Non-owner accounts are capped at their ACTIVE PAID plan's
 * maxProjects (Free 1, Starter 1, Growth 3, Pro 5, Agency 15); the DB-side cap
 * trigger re-checks the same map from the authoritative plan. Projects already
 * above a reduced cap stay editable; only additions are refused. Owners bypass.
 */
export const addProject = (p: Omit<Project, "id">, opts: { isOwner: boolean }) => {
  const cap = projectLimitFor(state.subscription);
  if (!opts.isOwner && state.projects.length >= cap) {
    throw new ProjectLimitError(cap);
  }
  const id = uid();
  setState((s) => {
    if (s.userId) writeStoredActiveProject(s.userId, id);
    return { ...s, projects: [...s.projects, { ...p, id }], activeProjectId: id };
  });
  return id;
};

export const updateProject = (id: string, patch: Partial<Project>) =>
  setState((s) => ({
    ...s,
    projects: s.projects.map((p) =>
      p.id === id
        ? {
            ...p,
            ...patch,
            ...(patch.brandIntelligence
              ? {
                  brandOwnerFields: changedBrandOwnerFields(
                    p.brandIntelligence,
                    patch.brandIntelligence,
                    p.brandOwnerFields,
                  ),
                }
              : {}),
          }
        : p,
    ),
  }));

/**
 * Record that the user has explicitly approved one exact internal path for a
 * project (link-safety USER_APPROVED state). Stored in the project JSONB as
 * `approvedInternalPaths` — no migration. Deliberately per-path: there is no
 * "approve all" action, and an already-approved path is a no-op.
 */
export const approveProjectInternalPath = (projectId: string, path: string) => {
  const normalized = normalizeInternalPath(path);
  if (!normalized.startsWith("/")) return;
  setState((s) => ({
    ...s,
    projects: s.projects.map((p) => {
      if (p.id !== projectId) return p;
      const current = p.approvedInternalPaths ?? [];
      if (current.includes(normalized)) return p;
      return { ...p, approvedInternalPaths: [...current, normalized] };
    }),
  }));
};

export const addService = (item: Omit<ServiceItem, "id">) =>
  setState((s) => ({ ...s, services: [...s.services, { ...item, id: uid() }] }));

export const updateService = (id: string, patch: Partial<ServiceItem>) =>
  setState((s) => ({
    ...s,
    services: s.services.map((x) => (x.id === id ? { ...x, ...patch } : x)),
  }));

export const deleteService = (id: string) =>
  setState((s) => ({ ...s, services: s.services.filter((x) => x.id !== id) }));

export const updateOpportunity = (id: string, patch: Partial<Opportunity>) =>
  setState((s) => ({
    ...s,
    opportunities: s.opportunities.map((o) =>
      o.id === id
        ? {
            ...opportunityView(
              o,
              s.content.find((asset) =>
                o.currentContentAssetId
                  ? asset.id === o.currentContentAssetId
                  : asset.opportunityId === o.id,
              ),
            ),
            ...patch,
            updatedAt: patch.updatedAt ?? new Date().toISOString(),
            version: patch.version ?? (o.version ?? 1) + 1,
          }
        : o,
    ),
  }));

export const addOpportunities = (items: Opportunity[]) =>
  setState((s) => ({
    ...s,
    opportunities: [...s.opportunities, ...items.map((item) => newOpportunityRecord(item))],
  }));

export const addOpportunity = (
  item: Omit<Opportunity, "id" | "status"> & { id?: string; status?: Opportunity["status"] },
) => {
  const opportunity = newOpportunityRecord({ ...item, id: item.id ?? uid() });
  setState((s) => ({ ...s, opportunities: [...s.opportunities, opportunity] }));
  return opportunity;
};

/** Store a fresh discovery run without silently turning suggestions into work. */
export const replaceDiscoverySuggestions = (
  projectId: string,
  suggestions: DiscoverySuggestion[],
) =>
  setState((s) => ({
    ...s,
    discoverySuggestions: [
      ...s.discoverySuggestions.filter(
        (item) => item.projectId !== projectId || item.status === "accepted",
      ),
      ...suggestions,
    ],
  }));

/**
 * Accept selected suggestions atomically. The destination is always the
 * canonical Plan `captured` stage and existing active records are deduplicated.
 */
export const acceptDiscoverySuggestions = (ids: string[]): Opportunity[] => {
  const acceptedIds = new Set(ids);
  const created: Opportunity[] = [];
  setState((s) => {
    const existingKeys = new Set(
      s.opportunities
        .filter((opportunity) => !opportunity.deletedAt)
        .map(opportunityDeduplicationKey),
    );
    const acceptedBySuggestion = new Map<string, string>();

    for (const suggestion of s.discoverySuggestions) {
      if (!acceptedIds.has(suggestion.id) || suggestion.status !== "suggested") continue;
      if (existingKeys.has(suggestion.deduplicationKey)) continue;
      const {
        status: _suggestionStatus,
        deduplicationKey: _deduplicationKey,
        generatedAt,
        acceptedOpportunityId: _acceptedOpportunityId,
        ...base
      } = suggestion;
      const opportunity = newOpportunityRecord({
        ...base,
        id: uid(),
        status: "captured",
        createdAt: generatedAt,
      });
      created.push(opportunity);
      existingKeys.add(suggestion.deduplicationKey);
      acceptedBySuggestion.set(suggestion.id, opportunity.id);
    }

    return {
      ...s,
      opportunities: [...s.opportunities, ...created],
      discoverySuggestions: s.discoverySuggestions.map((suggestion) => {
        if (!acceptedIds.has(suggestion.id) || suggestion.status !== "suggested") return suggestion;
        return {
          ...suggestion,
          status: "accepted" as const,
          acceptedOpportunityId:
            acceptedBySuggestion.get(suggestion.id) ??
            s.opportunities.find(
              (opportunity) =>
                opportunityDeduplicationKey(opportunity) === suggestion.deduplicationKey,
            )?.id,
        };
      }),
    };
  });
  return created;
};

export const dismissDiscoverySuggestion = (id: string) =>
  setState((s) => ({
    ...s,
    discoverySuggestions: s.discoverySuggestions.map((suggestion) =>
      suggestion.id === id ? { ...suggestion, status: "dismissed" as const } : suggestion,
    ),
  }));

export const undoAcceptedDiscoverySuggestions = (opportunityIds: string[]) => {
  const ids = new Set(opportunityIds);
  setState((s) => ({
    ...s,
    opportunities: s.opportunities.filter((opportunity) => !ids.has(opportunity.id)),
    discoverySuggestions: s.discoverySuggestions.map((suggestion) =>
      suggestion.acceptedOpportunityId && ids.has(suggestion.acceptedOpportunityId)
        ? { ...suggestion, status: "suggested" as const, acceptedOpportunityId: undefined }
        : suggestion,
    ),
  }));
};

export const transitionOpportunity = (
  id: string,
  to: OpportunityLifecycleStatus,
  fields: Partial<Opportunity> = {},
): Opportunity => {
  let updated: Opportunity | undefined;
  setState((s) => ({
    ...s,
    opportunities: s.opportunities.map((opportunity) => {
      if (opportunity.id !== id) return opportunity;
      // The SAME resolver the board and Home use. Its own inline find picked the
      // first asset by opportunityId (ignoring sourceOpportunityId and armed
      // precedence), so a drag validated against the board's chosen asset could
      // be re-validated here against a different one and throw on a move the board
      // itself invited.
      const linkedAsset = linkedAssetFor(opportunity, s.content);
      updated = transitionOpportunityRecord(opportunity, to, fields, linkedAsset);
      return updated;
    }),
  }));
  if (!updated) throw new Error("Opportunity not found.");
  return updated;
};

export const archiveOpportunity = (id: string) => transitionOpportunity(id, "archived");

export const restoreOpportunity = (id: string): Opportunity => {
  let restored: Opportunity | undefined;
  setState((s) => ({
    ...s,
    opportunities: s.opportunities.map((opportunity) => {
      if (opportunity.id !== id) return opportunity;
      restored = restoreOpportunityRecord(opportunity);
      return restored;
    }),
  }));
  if (!restored) throw new Error("Opportunity not found.");
  return restored;
};

/** Recoverable delete marker. A cleanup job may purge it after 30 days. */
export const deleteOpportunityRecoverably = (id: string): Opportunity => {
  let deleted: Opportunity | undefined;
  const now = new Date().toISOString();
  setState((s) => ({
    ...s,
    opportunities: s.opportunities.map((opportunity) => {
      if (opportunity.id !== id) return opportunity;
      const current = opportunityView(opportunity);
      if (current.status !== "archived") {
        throw new Error("Archive this opportunity before deleting it.");
      }
      deleted = {
        ...current,
        deletedAt: now,
        updatedAt: now,
        version: (current.version ?? 1) + 1,
      };
      return deleted;
    }),
  }));
  if (!deleted) throw new Error("Opportunity not found.");
  return deleted;
};

export const addCalendarItems = (items: CalendarItem[]) =>
  setState((s) => ({ ...s, calendar: [...s.calendar, ...items] }));

export const replacePlannedCalendar = (projectId: string, items: CalendarItem[]) =>
  setState((s) => ({
    ...s,
    calendar: [
      ...s.calendar.filter((c) => c.projectId !== projectId || c.status !== "Planned"),
      ...items,
    ],
  }));

export const updateCalendarItem = (id: string, patch: Partial<CalendarItem>) =>
  setState((s) => ({
    ...s,
    calendar: s.calendar.map((c) => (c.id === id ? { ...c, ...patch } : c)),
  }));

/** Edit only the planned (publish) date of a calendar item. Does not touch
 *  topic/type/intent/CTA/status/content linkage. */
export const updateCalendarItemDate = (id: string, plannedDate: string) =>
  setState((s) => ({
    ...s,
    calendar: s.calendar.map((c) => (c.id === id ? { ...c, plannedDate } : c)),
  }));

/** Remove a single calendar item. Linked content assets are NOT deleted. */
export const deleteCalendarItem = (id: string) =>
  setState((s) => ({ ...s, calendar: s.calendar.filter((c) => c.id !== id) }));

export const upsertContent = (asset: ContentAsset) =>
  setState((s) => {
    const exists = s.content.some((c) => c.id === asset.id);
    return {
      ...s,
      content: exists
        ? s.content.map((c) => (c.id === asset.id ? asset : c))
        : [...s.content, asset],
    };
  });

/** Permanently remove a content asset. Source opportunity and calendar item
 *  are left untouched. */
export const deleteContentAsset = (id: string) =>
  setState((s) => ({ ...s, content: s.content.filter((c) => c.id !== id) }));

// ---- Publishing v1 (Lovable / custom website connector) ----

type ProjectPublishingSettings = Partial<
  Pick<
    Project,
    | "publishingPlatform"
    | "publishEndpoint"
    | "publishSecret"
    | "publishSecretSet"
    | "defaultPublishMode"
    | "defaultDestinationType"
    | "livePublishEndpoint"
    | "publishMode"
  >
>;

/** Merge publishing settings into a project (leaves all other project fields intact). */
export const updateProjectPublishingSettings = (
  projectId: string,
  settings: ProjectPublishingSettings,
) =>
  setState((s) => ({
    ...s,
    projects: s.projects.map((p) => (p.id === projectId ? { ...p, ...settings } : p)),
  }));

/** Set the project's connector type and/or WordPress settings (merges wordpress fields). */
export const updateProjectConnector = (
  projectId: string,
  settings: {
    connectorType?: PublishingConnectorType;
    wordpress?: Partial<WordPressPublishingSettings>;
    shopify?: Partial<ShopifyPublishingSettings>;
  },
) =>
  setState((s) => ({
    ...s,
    projects: s.projects.map((p) =>
      p.id === projectId
        ? {
            ...p,
            connectorType: settings.connectorType ?? p.connectorType,
            wordpress: settings.wordpress ? { ...p.wordpress, ...settings.wordpress } : p.wordpress,
            shopify: settings.shopify ? { ...p.shopify, ...settings.shopify } : p.shopify,
          }
        : p,
    ),
  }));

/** Mark a content asset as successfully sent to the website as a draft. */
export const markContentAssetSent = (
  assetId: string,
  data: {
    publishDestinationType: ContentAsset["publishDestinationType"];
    publishSlug: string;
    publishedDraftUrl?: string;
    publishExternalId?: string;
    lastPublishedAt: string;
    publishPlatform?: ContentAsset["publishPlatform"];
    wordpressPostId?: number;
    wordpressPostType?: ContentAsset["wordpressPostType"];
    shopify?: Partial<
      Pick<
        ContentAsset,
        | "shopifyArticleId"
        | "shopifyArticleGid"
        | "shopifyBlogId"
        | "shopifyBlogGid"
        | "shopifyHandle"
        | "shopifyStatus"
      >
    >;
  },
) =>
  setState((s) => ({
    ...s,
    content: s.content.map((c) =>
      c.id === assetId
        ? {
            ...c,
            publishStatus: "sent" as const,
            publishDestinationType: data.publishDestinationType,
            publishSlug: data.publishSlug,
            publishedDraftUrl: data.publishedDraftUrl,
            publishExternalId: data.publishExternalId ?? c.publishExternalId,
            lastPublishedAt: data.lastPublishedAt,
            lastPublishError: undefined,
            publishPlatform: data.publishPlatform ?? c.publishPlatform,
            wordpressPostId: data.wordpressPostId ?? c.wordpressPostId,
            wordpressPostType: data.wordpressPostType ?? c.wordpressPostType,
            ...(data.shopify ?? {}),
          }
        : c,
    ),
  }));

/** Mark a content asset's publish attempt as failed (keeps all content intact). */
export const markContentAssetPublishFailed = (
  assetId: string,
  error: string,
  attemptedAt: string,
) =>
  setState((s) => ({
    ...s,
    content: s.content.map((c) =>
      c.id === assetId
        ? {
            ...c,
            publishStatus: "failed" as const,
            lastPublishError: error,
            lastPublishedAt: attemptedAt,
          }
        : c,
    ),
  }));

/** Reset a content asset's publish status back to "not sent". */
export const resetContentAssetPublishStatus = (assetId: string) =>
  setState((s) => ({
    ...s,
    content: s.content.map((c) =>
      c.id === assetId
        ? { ...c, publishStatus: "notSent" as const, lastPublishError: undefined }
        : c,
    ),
  }));

// ---- Publishing v1.1 (live publishing) ----

/** Mark a content asset as published live on the connected website. */
export const markContentAssetPublishedLive = (
  assetId: string,
  data: {
    liveUrl: string;
    livePublishedAt: string;
    publishExternalId?: string;
    publishPlatform?: ContentAsset["publishPlatform"];
    wordpressPostId?: number;
    wordpressPostType?: ContentAsset["wordpressPostType"];
    shopify?: Partial<
      Pick<
        ContentAsset,
        | "shopifyArticleId"
        | "shopifyArticleGid"
        | "shopifyBlogId"
        | "shopifyBlogGid"
        | "shopifyHandle"
        | "shopifyStatus"
      >
    >;
  },
) =>
  setState((s) => ({
    ...s,
    content: s.content.map((c) =>
      c.id === assetId
        ? {
            ...c,
            ...CLEARED_SCHEDULE_FIELDS,
            scheduledPublishError: undefined,
            livePublishStatus: "published" as const,
            liveUrl: data.liveUrl,
            livePublishedAt: data.livePublishedAt,
            livePublishError: undefined,
            autoPublishError: undefined,
            publishExternalId: data.publishExternalId ?? c.publishExternalId,
            publishPlatform: data.publishPlatform ?? c.publishPlatform,
            wordpressPostId: data.wordpressPostId ?? c.wordpressPostId,
            wordpressPostType: data.wordpressPostType ?? c.wordpressPostType,
            ...(data.shopify ?? {}),
            // A published asset is implicitly "sent" too (covers create-and-publish).
            publishStatus: c.publishStatus === "notSent" ? ("sent" as const) : c.publishStatus,
          }
        : c,
    ),
  }));

/** Mark a content asset's live-publish attempt as failed (content + draft state preserved). */
export const markContentAssetLivePublishFailed = (
  assetId: string,
  error: string,
  attemptedAt: string,
  opts?: { auto?: boolean },
) =>
  setState((s) => ({
    ...s,
    content: s.content.map((c) =>
      c.id === assetId
        ? {
            ...c,
            livePublishStatus: "failed" as const,
            livePublishError: error,
            livePublishAttemptedAt: attemptedAt,
            ...(opts?.auto ? { autoPublishAttemptedAt: attemptedAt, autoPublishError: error } : {}),
          }
        : c,
    ),
  }));

// ---- Site Audit ----

/** Store the latest audit for a project (one audit per project — replaces any prior). */
export const upsertAudit = (audit: AuditResult) =>
  setState((s) => ({
    ...s,
    audits: [...s.audits.filter((a) => a.projectId !== audit.projectId), audit],
  }));

/** Mark finding ids as already converted into Opportunities (dedup). */
export const markFindingsConverted = (auditId: string, findingIds: string[]) =>
  setState((s) => ({
    ...s,
    audits: s.audits.map((a) =>
      a.id === auditId
        ? {
            ...a,
            convertedFindingIds: Array.from(new Set([...a.convertedFindingIds, ...findingIds])),
          }
        : a,
    ),
  }));

// ---- Competitor Gap ----

/** Store the latest competitor analysis for a project (one per project — replaces any prior). */
export const upsertCompetitorAnalysis = (analysis: CompetitorAnalysisResult) =>
  setState((s) => ({
    ...s,
    competitorAnalyses: [
      ...s.competitorAnalyses.filter((a) => a.projectId !== analysis.projectId),
      analysis,
    ],
  }));

/** Mark gap ids as already converted into Opportunities (dedup). */
export const markGapsConverted = (analysisId: string, gapIds: string[]) =>
  setState((s) => ({
    ...s,
    competitorAnalyses: s.competitorAnalyses.map((a) =>
      a.id === analysisId
        ? { ...a, convertedGapIds: Array.from(new Set([...a.convertedGapIds, ...gapIds])) }
        : a,
    ),
  }));

// ---- Authority ----

/** Store the latest authority analysis for a project (one per project — replaces any prior). */
export const upsertAuthorityAnalysis = (analysis: AuthorityAnalysisResult) =>
  setState((s) => ({
    ...s,
    authorityAnalyses: [
      ...s.authorityAnalyses.filter((a) => a.projectId !== analysis.projectId),
      analysis,
    ],
  }));

/** Mark authority item ids as already converted into Opportunities (dedup). */
export const markAuthorityItemsConverted = (analysisId: string, itemIds: string[]) =>
  setState((s) => ({
    ...s,
    authorityAnalyses: s.authorityAnalyses.map((a) =>
      a.id === analysisId
        ? { ...a, convertedItemIds: Array.from(new Set([...a.convertedItemIds, ...itemIds])) }
        : a,
    ),
  }));

// ---- Authority Builder v2 ----

export const addAuthorityOpportunities = (items: AuthorityOpportunity[]) =>
  setState((s) => ({ ...s, authorityOpportunities: [...items, ...s.authorityOpportunities] }));

export const updateAuthorityOpportunity = (id: string, patch: Partial<AuthorityOpportunity>) =>
  setState((s) => ({
    ...s,
    authorityOpportunities: s.authorityOpportunities.map((a) =>
      a.id === id ? { ...a, ...patch, updatedAt: new Date().toISOString() } : a,
    ),
  }));

export const removeAuthorityOpportunity = (id: string) =>
  setState((s) => ({
    ...s,
    authorityOpportunities: s.authorityOpportunities.filter((a) => a.id !== id),
  }));

// ---- AI evaluation runs (latest 20) ----

export const addAiEvaluationRun = (run: AiEvaluationRun) =>
  setState((s) => ({ ...s, aiEvaluationRuns: [run, ...s.aiEvaluationRuns].slice(0, 20) }));

export const updateAiEvaluationRun = (id: string, patch: Partial<AiEvaluationRun>) =>
  setState((s) => ({
    ...s,
    aiEvaluationRuns: s.aiEvaluationRuns.map((r) => (r.id === id ? { ...r, ...patch } : r)),
  }));

// ---- Billing (workspace-level) ----

export const setBillingProfile = (profile: BillingProfile) =>
  setState((s) => ({ ...s, billingProfile: profile }));

/**
 * Mirror the AUTHORITATIVE entitlement (public.entitlements, service-role
 * write only) into client state for display and soft UI gating. There is no
 * client-side setter: the browser cannot grant itself a plan, and anything
 * unreadable resolves to Free Preview.
 */
export async function refreshEntitlement(): Promise<void> {
  const epoch = workspaceEpoch;
  const userId = state.userId;
  if (!userId) return;
  const isCurrent = () => workspaceEpoch === epoch && state.userId === userId;
  try {
    const { getMyEntitlementFn } = await import("./entitlements.functions");
    if (!isCurrent()) return;
    const { entitlement } = await getMyEntitlementFn();
    if (!isCurrent()) return;
    const paid = entitlement.planId !== "freePreview";
    const market = state.billingProfile?.billingMarket ?? "Other";
    setStateNoSave((s) => ({
      ...s,
      subscription: paid
        ? {
            planId: entitlement.planId,
            status: entitlement.status,
            billingMarket: market,
            currency: MARKET_CURRENCY[market],
            priceMonthly: planPrice(market, entitlement.planId),
            paddleCustomerId: entitlement.providerCustomerId,
            paddleSubscriptionId: entitlement.providerSubscriptionId,
            currentPeriodEnd: entitlement.currentPeriodEnd,
            cancelAtPeriodEnd: entitlement.cancelAtPeriodEnd,
            updatedAt: entitlement.updatedAt,
          }
        : undefined,
    }));
  } catch {
    if (!isCurrent()) return;
    // Fail closed: no entitlement data means Free Preview.
    setStateNoSave((s) => ({ ...s, subscription: undefined }));
  }
}

// ---- AI Visibility ----

/** Store the latest AI Visibility analysis for a project (one per project — replaces any prior). */
export const upsertAiVisibilityAnalysis = (analysis: AiVisibilityAnalysisResult) =>
  setState((s) => ({
    ...s,
    aiVisibilityAnalyses: [
      ...s.aiVisibilityAnalyses.filter((a) => a.projectId !== analysis.projectId),
      analysis,
    ],
  }));

// ---- Backlinks v1 ----

/** Store the latest backlink analysis for a project (one per project — replaces any prior). */
export const upsertBacklinkAnalysis = (analysis: BacklinkAnalysisResult) =>
  setState((s) => ({
    ...s,
    backlinkAnalyses: [
      ...s.backlinkAnalyses.filter((a) => a.projectId !== analysis.projectId),
      analysis,
    ],
  }));

/** Mark backlink recommendation ids as already converted into Opportunities (dedup). */
export const markBacklinkRecommendationsConverted = (
  analysisId: string,
  recommendationIds: string[],
) =>
  setState((s) => ({
    ...s,
    backlinkAnalyses: s.backlinkAnalyses.map((a) =>
      a.id === analysisId
        ? {
            ...a,
            convertedRecommendationIds: Array.from(
              new Set([...a.convertedRecommendationIds, ...recommendationIds]),
            ),
          }
        : a,
    ),
  }));

// ---- Sponsored publication marketplace v1 ----

export const addLinkMarketplaceOrder = (order: LinkMarketplaceOrder) =>
  setState((s) => ({ ...s, linkMarketplaceOrders: [...s.linkMarketplaceOrders, order] }));

export const updateLinkMarketplaceOrder = (id: string, patch: Partial<LinkMarketplaceOrder>) =>
  setState((s) => ({
    ...s,
    linkMarketplaceOrders: s.linkMarketplaceOrders.map((order) =>
      order.id === id ? { ...order, ...patch, updatedAt: new Date().toISOString() } : order,
    ),
  }));

// ---- AI Outreach v1 ----

export const addOutreachDraft = (draft: OutreachDraft) =>
  setState((s) => ({ ...s, outreachDrafts: [...s.outreachDrafts, draft] }));

export const updateOutreachDraft = (id: string, patch: Partial<OutreachDraft>) =>
  setState((s) => ({
    ...s,
    outreachDrafts: s.outreachDrafts.map((draft) =>
      draft.id === id ? { ...draft, ...patch, updatedAt: new Date().toISOString() } : draft,
    ),
  }));

/** Mark visibility gap ids as already converted into Opportunities (dedup). */
export const markVisibilityGapsConverted = (analysisId: string, gapIds: string[]) =>
  setState((s) => ({
    ...s,
    aiVisibilityAnalyses: s.aiVisibilityAnalyses.map((a) =>
      a.id === analysisId
        ? { ...a, convertedGapIds: Array.from(new Set([...a.convertedGapIds, ...gapIds])) }
        : a,
    ),
  }));
