import {
  ACCURACY_STATES,
  RECOMMENDATION_STATES,
  SUPPORT_STATES,
  answerClaimIssues,
  findingSchema,
  type BusinessFact,
  type Finding,
  type NativeEvidenceBinding,
} from "./citation-finding";
import type { CitationPanelScope } from "./citation-record";
import type { EvidenceRow } from "./answer-evidence";
import type { CitationBusinessFactSummary } from "./citation-business-fact";

/**
 * Pure state + mapping for the owner's finding authoring form (both gap families). The form keeps observation,
 * hypothesis, source support and factual accuracy as DISTINCT sections; `draftToFinding` builds the exact
 * `findingSchema` record (no extra field, no default approval, reviewer = the authenticated owner) and reports
 * schema issues by path. Evidence, source records and dated facts are referenced by their EXACT stored ids and
 * revisions (never free text), and `staleSelections` detects a draft whose references no longer exist in the
 * fresh reads. Saving/reopening/versioning happens through the existing record functions.
 */
export interface SupportDraft {
  claimSpan: string;
  citedUrl: string;
  status: (typeof SUPPORT_STATES)[number];
  sourcePassage: string;
  sourceCapturedAt: string;
  reason: string;
  /** Exact stored source record pin, or null (owner-recorded provenance only, not independently inspectable). */
  selectedRecord: {
    sourceId: string;
    recordId: string;
    sourceRevision: number;
    recordRevision: number;
  } | null;
}
export interface AccuracyDraft {
  claimSpan: string;
  status: (typeof ACCURACY_STATES)[number];
  /** The exact stored fact ROW (id + version + logical id + kind) the claim was compared with, or null. */
  fact: {
    factRowId: string;
    factId: string;
    factVersion: number;
    factKind: BusinessFact["kind"];
  } | null;
}
/** One cited saved native report in the draft: its artifact id plus, when the owner has selected its
 * CURRENT parsed material, the authoritative binding from the owner parsed-material read. `binding: null`
 * is a preserved legacy/bare reference (kept on edit, never silently dropped, never auto-inspectable). */
export interface NativeDraftRef {
  id: string;
  binding: NativeEvidenceBinding | null;
}
export interface FindingDraft {
  findingId: string;
  /** Head ROW being edited: version (0 for a new finding) + its immutable row id (null for a new finding). The
   * row id is the ABA-proof half of the token: a deleted head recreated under the same number is a different
   * row, and the server refuses a write on top of a row the owner never inspected. */
  expectedVersion: number;
  expectedHeadId: string | null;
  family: Finding["family"];
  scope: CitationPanelScope | null;
  /** Exact answer-evidence row id (from the saved captures) — required for both families. */
  answerId: string | null;
  /** Optional cited source id (project knowledge source). */
  sourceId: string | null;
  /** Cited saved native reports (0..n). A finding with natives and no answer is "native-only". */
  natives: NativeDraftRef[];
  entityMatch: Finding["entityMatch"];
  answerComplete: boolean;
  citationsComplete: boolean;
  observation: string;
  hypothesis: string;
  competitorCited: "yes" | "no" | "unknown";
  ownCited: "yes" | "no" | "unknown";
  recommendation: {
    enabled: boolean;
    status: (typeof RECOMMENDATION_STATES)[number];
    passage: string;
    target: string;
    suitability: "fits" | "does_not_fit" | "unknown";
  };
  support: SupportDraft[];
  accuracy: AccuracyDraft[];
  priority: Finding["priority"];
  decision: Finding["decision"];
}

export function newFindingDraft(findingId: string, family: Finding["family"]): FindingDraft {
  return {
    findingId,
    expectedVersion: 0,
    expectedHeadId: null,
    family,
    scope: null,
    answerId: null,
    sourceId: null,
    natives: [],
    entityMatch: "ambiguous",
    answerComplete: true,
    citationsComplete: true,
    observation: "",
    hypothesis: "",
    competitorCited: "unknown",
    ownCited: "unknown",
    recommendation: {
      enabled: false,
      status: "unclear",
      passage: "",
      target: "",
      suitability: "unknown",
    },
    support: [],
    accuracy: [],
    priority: { harm: "medium", relevance: "medium", fixability: "medium" },
    decision: "needs_second_review",
  };
}
export function emptySupport(): SupportDraft {
  return {
    claimSpan: "",
    citedUrl: "",
    status: "not_checked",
    sourcePassage: "",
    sourceCapturedAt: "",
    reason: "",
    selectedRecord: null,
  };
}
export function emptyAccuracy(): AccuracyDraft {
  return { claimSpan: "", status: "not_checked", fact: null };
}

// The single UTC convention for owner-declared instants (shared with fact validity).
export { instantDisplayDiffers, instantFromUtcInput, instantToUtcInput } from "./utc-instant";

/** A selected-record pin is only meaningful for the CITED source: when the owner changes or clears the cited
 * source, every pin that belongs to another source is cleared explicitly (never carried hidden under a new or
 * absent source). The claim text, status, passage and reason stay. */
export function retargetSource(
  draft: FindingDraft,
  sourceId: string | null,
): Pick<FindingDraft, "sourceId" | "support"> {
  const keep = (pinSource: string) =>
    sourceId !== null && pinSource.toLowerCase() === sourceId.toLowerCase();
  return {
    sourceId,
    support: draft.support.map((s) =>
      s.selectedRecord && !keep(s.selectedRecord.sourceId) ? { ...s, selectedRecord: null } : s,
    ),
  };
}

const tri = (v: "yes" | "no" | "unknown") => (v === "unknown" ? null : v === "yes");
const isoOrNull = (s: string) => {
  const t = s.trim();
  if (!t) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(t)) return `${t}T00:00:00Z`;
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(t)) return `${t}:00Z`;
  return Number.isNaN(Date.parse(t)) ? null : t;
};

/** Build the exact record for `saveCitationFindingFn`, or the schema issues (`path: message`). */
export function draftToFinding(
  draft: FindingDraft,
  ownerId: string,
  nowIso: string,
  answerCapturedAt: string | null,
): { ok: true; finding: Finding; scope: CitationPanelScope } | { ok: false; issues: string[] } {
  const issues: string[] = [];
  if (!draft.scope) issues.push("scope: choose a locked panel version");
  // Evidence is the captured answer and/or one or more saved native reports. A NATIVE-ONLY finding
  // (natives, no answer) asserts no answer-at-capture facts (forced below); answer/mixed are unchanged.
  const nativeOnly = !draft.answerId && draft.natives.length > 0;
  if (!draft.answerId && draft.natives.length === 0)
    issues.push("evidence: choose the captured answer or a saved native report");
  // The capture instant is the SAVED answer evidence's own `input.capturedAt`, resolved from the fresh read. It is
  // never invented: while the evidence read is pending/failed (null) or malformed, review is refused rather than
  // freezing a made-up date into the record.
  const captured =
    answerCapturedAt !== null && !Number.isNaN(Date.parse(answerCapturedAt))
      ? answerCapturedAt
      : null;
  if (draft.answerId && !captured)
    issues.push(
      "evidence: the captured answer's capture time is not loaded; wait for the evidence read (or reopen the answer) before reviewing",
    );
  // A pinned source record must belong to the CITED source; a pin under another or no cited source is refused.
  draft.support.forEach((s, i) => {
    if (
      s.selectedRecord &&
      (!draft.sourceId || s.selectedRecord.sourceId.toLowerCase() !== draft.sourceId.toLowerCase())
    )
      issues.push(
        `support.${i}.selectedRecord: the pinned record belongs to a source that is not the cited source; cite that source or clear the pin`,
      );
  });
  // A missing capture instant only blocks an ANSWER-backed finding; a native-only finding has no answer.
  if (issues.length || !draft.scope || (draft.answerId !== null && !captured))
    return { ok: false, issues };
  const review = { reviewer: ownerId, reviewedAt: nowIso };
  const evidence: Finding["evidence"] = [];
  if (draft.answerId) evidence.push({ kind: "answer", id: draft.answerId });
  if (draft.sourceId) evidence.push({ kind: "source", id: draft.sourceId });
  // Preserve EVERY cited native reference, bound (authoritative binding from the owner parsed-material
  // read) or bare/legacy (binding null → never auto-inspectable). Never silently drop one.
  for (const n of draft.natives)
    evidence.push(
      n.binding
        ? { kind: "native", id: n.id, nativeBinding: n.binding }
        : { kind: "native", id: n.id },
    );
  const support = draft.support.map((s) => {
    const assessed = s.status !== "not_checked";
    return {
      claimSpan: s.claimSpan.trim(),
      citedUrl: s.citedUrl.trim(),
      answerCapturedAt: captured,
      status: s.status,
      sourcePassage: assessed ? s.sourcePassage.trim() || null : null,
      sourceCapturedAt: assessed ? isoOrNull(s.sourceCapturedAt) : null,
      reason: s.reason.trim() || null,
      review: assessed ? review : null,
      selectedRecord: assessed ? s.selectedRecord : null,
    };
  });
  const accuracy = draft.accuracy.map((a) => {
    const assessed = a.status !== "not_checked" && a.status !== "unclear";
    return {
      claimSpan: a.claimSpan.trim(),
      factKind: a.fact?.factKind ?? "entity",
      status: a.status,
      factId: a.fact?.factId ?? null,
      factRowId: a.fact?.factRowId ?? null,
      factVersion: a.fact?.factVersion ?? null,
      captureEvidenceId: draft.answerId,
      review: assessed ? review : null,
    };
  });
  const candidate = {
    findingId: draft.findingId,
    family: draft.family,
    evidence,
    entityMatch: draft.entityMatch,
    // Native-only: FORCE the no-answer shape (decision #3) — the owner cannot assert answer/citation
    // completeness, competitor/own citation, a recommendation, or answer-anchored support/accuracy.
    capture: nativeOnly
      ? { answerComplete: false, citationsComplete: false }
      : { answerComplete: draft.answerComplete, citationsComplete: draft.citationsComplete },
    observation: draft.observation.trim(),
    hypothesis: draft.hypothesis.trim() || null,
    competitorCited: nativeOnly ? null : tri(draft.competitorCited),
    ownCited: nativeOnly ? null : tri(draft.ownCited),
    recommendation:
      !nativeOnly && draft.recommendation.enabled
        ? {
            status: draft.recommendation.status,
            passage: draft.recommendation.passage.trim() || null,
            target: draft.recommendation.target.trim() || null,
            suitability: draft.recommendation.suitability,
            review,
          }
        : null,
    support: nativeOnly ? [] : support,
    accuracy: nativeOnly ? [] : accuracy,
    priority: draft.priority,
    decision: draft.decision,
    review,
    secondReview: null,
    linkedTaskId: null,
  };
  const parsed = findingSchema.safeParse(candidate);
  if (parsed.success) issues.push(...answerClaimIssues(parsed.data));
  if (!parsed.success)
    issues.push(
      ...parsed.error.issues.map((i) => `${i.path.join(".") || "finding"}: ${i.message}`),
    );
  if (issues.length || !draft.scope) return { ok: false, issues };
  return { ok: true, finding: parsed.data!, scope: draft.scope };
}

/** Prefill an edit draft from a stored, VALID finding record, anchored to the ROW the owner actually inspected
 * (`inspected.id` + `inspected.version`, never the list's head): the next save is version `version + 1` ONLY if
 * that row is still the head — otherwise the server conflicts and the owner compares the current head first. */
export function draftFromRecord(
  record: Finding,
  scope: CitationPanelScope,
  inspected: { id: string; version: number },
): FindingDraft {
  const answer = record.evidence.find((e) => e.kind === "answer")?.id ?? null;
  const source = record.evidence.find((e) => e.kind === "source")?.id ?? null;
  // Every cited native reference is carried back, binding preserved (bound) or null (legacy/bare), so an
  // edit never silently drops native evidence and never auto-binds a bare reference.
  const natives: NativeDraftRef[] = record.evidence
    .filter((e) => e.kind === "native")
    .map((e) => ({ id: e.id, binding: e.nativeBinding ?? null }));
  const fromTri = (v: boolean | null): "yes" | "no" | "unknown" =>
    v === null ? "unknown" : v ? "yes" : "no";
  return {
    findingId: record.findingId,
    expectedVersion: inspected.version,
    expectedHeadId: inspected.id,
    family: record.family,
    scope,
    answerId: answer,
    sourceId: source,
    natives,
    entityMatch: record.entityMatch,
    answerComplete: record.capture.answerComplete,
    citationsComplete: record.capture.citationsComplete,
    observation: record.observation,
    hypothesis: record.hypothesis ?? "",
    competitorCited: fromTri(record.competitorCited),
    ownCited: fromTri(record.ownCited),
    recommendation: record.recommendation
      ? {
          enabled: true,
          status: record.recommendation.status,
          passage: record.recommendation.passage ?? "",
          target: record.recommendation.target ?? "",
          suitability: record.recommendation.suitability,
        }
      : { enabled: false, status: "unclear", passage: "", target: "", suitability: "unknown" },
    support: record.support.map((s) => ({
      claimSpan: s.claimSpan,
      citedUrl: s.citedUrl,
      status: s.status,
      sourcePassage: s.sourcePassage ?? "",
      sourceCapturedAt: s.sourceCapturedAt ?? "",
      reason: s.reason ?? "",
      selectedRecord: s.selectedRecord
        ? {
            sourceId: s.selectedRecord.sourceId,
            recordId: s.selectedRecord.recordId,
            sourceRevision: s.selectedRecord.sourceRevision,
            recordRevision: s.selectedRecord.recordRevision ?? 1,
          }
        : null,
    })),
    accuracy: record.accuracy.map((a) => ({
      claimSpan: a.claimSpan,
      status: a.status,
      fact:
        a.factRowId && a.factId && a.factVersion
          ? {
              factRowId: a.factRowId,
              factId: a.factId,
              factVersion: a.factVersion,
              factKind: a.factKind,
            }
          : null,
    })),
    priority: { ...record.priority },
    decision: record.decision,
  };
}

/** References in the draft that no longer resolve in the FRESH reads (deleted/superseded evidence or facts). */
export function staleSelections(
  draft: FindingDraft,
  fresh: {
    answers: readonly Pick<EvidenceRow, "id">[];
    sources: readonly { id: string; revision: number; status: string }[];
    records: readonly { id: string; revision: number; sourceId: string; sourceRevision: number }[];
    facts: readonly CitationBusinessFactSummary[];
    lockedScopes: readonly { panelId: string; panelVersion: number }[];
    /** Saved native artifacts currently present for this owner/project (presence only — native records
     * are immutable, so a bound reference's material cannot drift; the exact binding/set is re-checked
     * authoritatively at save). Optional so answer-only callers need not pass it. */
    natives?: readonly { id: string }[];
  },
): string[] {
  const stale: string[] = [];
  const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const freshNatives = fresh.natives ?? [];
  if (draft.answerId && !fresh.answers.some((a) => eq(a.id, draft.answerId!))) stale.push("answer");
  draft.natives.forEach((n, i) => {
    if (!freshNatives.some((x) => eq(x.id, n.id))) stale.push(`native.${i}`);
  });
  if (draft.sourceId) {
    const src = fresh.sources.find((s) => eq(s.id, draft.sourceId!));
    if (!src || src.status !== "active") stale.push("source");
  }
  draft.support.forEach((s, i) => {
    if (!s.selectedRecord) return;
    const ok = fresh.records.some(
      (r) =>
        eq(r.id, s.selectedRecord!.recordId) &&
        eq(r.sourceId, s.selectedRecord!.sourceId) &&
        r.revision === s.selectedRecord!.recordRevision &&
        r.sourceRevision === s.selectedRecord!.sourceRevision,
    );
    if (!ok) stale.push(`support.${i}`);
  });
  draft.accuracy.forEach((a, i) => {
    if (!a.fact) return;
    const ok = fresh.facts.some(
      (f) => eq(f.id, a.fact!.factRowId) && f.version === a.fact!.factVersion,
    );
    if (!ok) stale.push(`accuracy.${i}`);
  });
  if (
    draft.scope &&
    !fresh.lockedScopes.some(
      (s) => eq(s.panelId, draft.scope!.panelId) && s.panelVersion === draft.scope!.panelVersion,
    )
  )
    stale.push("scope");
  return stale;
}

/** Map a surfaced server code to an i18n key under `citationAuthoring.saveError.*`. Meaningful wording only;
 * the raw code never reaches the owner. */
export function authoringErrorKey(code: string): string {
  switch (code) {
    case "citation_finding_version_conflict":
      return "versionConflict";
    case "citation_panel_scope_unauthenticated":
      return "scopeUnauthenticated";
    case "citation_finding_scope_drift":
      return "scopeDrift";
    case "citation_finding_capacity":
      return "capacity";
    default:
      return "unavailable";
  }
}

/** The latest stored version of a logical finding id in the owner list (0 when absent). */
export function headVersionOf(
  findings: readonly { findingId: string; version: number }[],
  findingId: string,
): number {
  return findings
    .filter((f) => f.findingId.toLowerCase() === findingId.toLowerCase())
    .reduce((m, f) => Math.max(m, f.version), 0);
}

/** One row per logical finding id — its current head (highest version) — for the edit picker. Historical
 * versions are never offered for editing: a save must be anchored to the head the owner actually inspected,
 * and a historical row can only be opened for comparison through the conflict path. */
export function headRows<T extends { findingId: string; version: number }>(
  findings: readonly T[],
): T[] {
  const heads = new Map<string, T>();
  for (const f of findings) {
    const key = f.findingId.toLowerCase();
    const current = heads.get(key);
    if (!current || f.version > current.version) heads.set(key, f);
  }
  return [...heads.values()];
}

/** Owner + project identity an authoring draft belongs to. Every draft is bound to it: a draft started under one
 * project is never displayed or submitted under another (the AppShell project picker swaps the active project in
 * place, so the identity — not the component instance — is the isolation boundary). */
export function authoringIdentity(ownerId: string, projectId: string): string {
  return `${ownerId.toLowerCase()}:${projectId}`;
}

/**
 * Pure authoring state machine for the finding author (the component only renders it and performs the async
 * calls). Guarantees that are regression-tested in node without a DOM:
 *  - The REVIEWED payload is frozen: `review` builds the exact record ONCE (with that instant's `reviewedAt`) and
 *    keeps it for the save and for every retry after a lost response, as long as the draft inputs are unchanged.
 *    A busy/error re-render, a "back to editing" without changes or a conflict acknowledgement never mints a new
 *    timestamp, so a retry is byte-identical and idempotent server-side. Any field edit invalidates it.
 *  - An edit is anchored to the ROW the owner inspected (`startEdit` carries `expectedHeadId` + version from the
 *    opened detail); a background list refetch never advances that token.
 *  - Conflict continuation is possible ONLY when the current head could be shown and validated; an invalid or
 *    unavailable head keeps the draft and explains, it never becomes a consent token.
 *  - State is bound to the owner+project identity; a different identity yields the initial state.
 */
export interface ReviewedPayload {
  /** Semantic key of the draft inputs the payload was built from (tokens excluded). */
  key: string;
  finding: Finding;
  scope: CitationPanelScope;
}
export interface AuthoringState {
  identity: string;
  draft: FindingDraft | null;
  stage: "edit" | "review";
  reviewed: ReviewedPayload | null;
  issues: string[];
  /** `citationAuthoring.saveError.*` key of the last failed action, or null. */
  errorKey: string | null;
  /** The current head after a version conflict: `record` is null when it could not be shown/validated. */
  conflict: { id: string; version: number; record: Finding | null } | null;
  saved: { version: number } | null;
}
type SavedCapture = Pick<EvidenceRow["input"], "capturedAt" | "status" | "citationsComplete">;

/** Owners can be more conservative than the saved capture, never more certain. */
export function captureLimits(answer: SavedCapture | null): Finding["capture"] {
  const answerComplete = answer?.status === "complete";
  return { answerComplete, citationsComplete: answerComplete && answer.citationsComplete === true };
}

export type AuthoringAction =
  | { type: "startNew"; draft: FindingDraft }
  | { type: "startEdit"; draft: FindingDraft }
  | { type: "edit"; patch: Partial<FindingDraft> }
  | { type: "review"; ownerId: string; nowIso: string; answer: SavedCapture | null }
  | { type: "back" }
  | { type: "saveStarted" }
  | { type: "saved"; version: number }
  | { type: "saveFailed"; code: string }
  | { type: "conflictLoaded"; head: { id: string; version: number; record: Finding | null } }
  | { type: "continueOnHead" }
  | { type: "unavailable" }
  | { type: "cancel" }
  | { type: "scopeChanged"; identity: string };

export function initialAuthoringState(identity: string): AuthoringState {
  return {
    identity,
    draft: null,
    stage: "edit",
    reviewed: null,
    issues: [],
    errorKey: null,
    conflict: null,
    saved: null,
  };
}
/** The draft inputs that determine the record — everything except the concurrency token. */
export function reviewKey(draft: FindingDraft, answer: SavedCapture | null): string {
  const { expectedVersion: _v, expectedHeadId: _h, ...inputs } = draft;
  return JSON.stringify([inputs, answer?.capturedAt ?? null, captureLimits(answer)]);
}
/** Whether the owner may acknowledge the current head and continue on top of it. */
export function canContinueOnHead(state: AuthoringState): boolean {
  return state.conflict !== null && state.conflict.record !== null;
}
/** Whether the FROZEN reviewed payload still matches the live evidence binding (draft inputs + the answer's
 * capture instant and completeness from the fresh read). A retry after a lost response or an unrelated refetch keeps it true; a
 * changed/vanished capture instant makes it false, and the save must be refused until the owner reviews again
 * (the frozen payload is never rebuilt behind the owner's back). */
export function reviewedBindingCurrent(
  state: AuthoringState,
  answer: SavedCapture | null,
): boolean {
  return (
    state.draft !== null &&
    state.reviewed !== null &&
    state.reviewed.key === reviewKey(state.draft, answer)
  );
}
export function authoringReducer(state: AuthoringState, action: AuthoringAction): AuthoringState {
  switch (action.type) {
    case "scopeChanged":
      return action.identity === state.identity ? state : initialAuthoringState(action.identity);
    case "startNew":
    case "startEdit":
      return { ...initialAuthoringState(state.identity), draft: action.draft };
    case "edit": {
      if (!state.draft) return state;
      // A field change invalidates the reviewed payload (a new review mints a new instant); the token is untouched.
      const draft = { ...state.draft, ...action.patch };
      // A human match belongs to the selected evidence and business, never to its replacement.
      if (
        draft.answerId !== state.draft.answerId ||
        draft.sourceId !== state.draft.sourceId ||
        (draft.scope !== state.draft.scope &&
          JSON.stringify(draft.scope) !== JSON.stringify(state.draft.scope)) ||
        (draft.natives !== state.draft.natives &&
          JSON.stringify(draft.natives) !== JSON.stringify(state.draft.natives))
      )
        draft.entityMatch = "ambiguous";
      if (
        state.draft.entityMatch === "confirmed" &&
        draft.entityMatch !== "confirmed" &&
        draft.decision === "accepted"
      )
        draft.decision = "needs_second_review";
      return { ...state, draft, reviewed: null, issues: [] };
    }
    case "review": {
      if (!state.draft) return state;
      const key = reviewKey(state.draft, action.answer);
      if (state.reviewed && state.reviewed.key === key)
        return { ...state, stage: "review", issues: [] };
      // Clamp only the new review. Preserve the inspected historical row and validate
      // any absence claim against the actual saved capture before freezing the payload.
      const limits = captureLimits(action.answer);
      const built = draftToFinding(
        {
          ...state.draft,
          answerComplete: state.draft.answerComplete && limits.answerComplete,
          citationsComplete: state.draft.citationsComplete && limits.citationsComplete,
        },
        action.ownerId,
        action.nowIso,
        action.answer?.capturedAt ?? null,
      );
      if (!built.ok) return { ...state, issues: built.issues, stage: "edit" };
      return {
        ...state,
        reviewed: { key, finding: built.finding, scope: built.scope },
        issues: [],
        stage: "review",
      };
    }
    case "back":
      return { ...state, stage: "edit" };
    case "saveStarted":
      return { ...state, errorKey: null, conflict: null, saved: null };
    case "saved":
      return { ...initialAuthoringState(state.identity), saved: { version: action.version } };
    case "saveFailed":
      return { ...state, errorKey: authoringErrorKey(action.code) };
    case "conflictLoaded":
      return state.errorKey === "versionConflict" ? { ...state, conflict: action.head } : state;
    case "continueOnHead": {
      if (!state.draft || !canContinueOnHead(state) || !state.conflict) return state;
      // Only the token moves to the INSPECTED head; the reviewed payload stays byte-identical for the retry.
      return {
        ...state,
        draft: {
          ...state.draft,
          expectedVersion: state.conflict.version,
          expectedHeadId: state.conflict.id,
        },
        conflict: null,
        errorKey: null,
      };
    }
    case "unavailable":
      return { ...state, errorKey: "unavailable" };
    case "cancel":
      return initialAuthoringState(state.identity);
    default:
      return state;
  }
}
