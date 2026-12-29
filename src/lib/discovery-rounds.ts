import { SLOT_OUTCOMES, type PanelProtocol, type SlotOutcome } from "./citation-panel";
import {
  lockedPanelSchema,
  type CitationReport,
  type ErasedSlot,
  type ResolvedCapture,
} from "./citation-protocol";
import { canonicalUuid, PG_UUID_RE } from "./pg-uuid";

/** Break down one locked discovery version from the same snapshot as its report.
 * Show no weekly counts unless every occupied slot reconciles. Empty slots are
 * unrecorded, including future slots. Only an explicit missed record is missed. */
export function discoveryRounds(
  panel: PanelProtocol,
  report: CitationReport,
  captures: readonly ResolvedCapture[],
  erasedSlots: readonly ErasedSlot[],
):
  | {
      round: number;
      observed: number;
      erased: number;
      neverObserved: number;
      outcomes: Record<SlotOutcome, number>;
    }[]
  | null {
  const inScope = (row: { panelId: string; panelVersion: number }) =>
    typeof row.panelId === "string" &&
    canonicalUuid(row.panelId) === canonicalUuid(panel.panelId) &&
    row.panelVersion === panel.version;
  if (
    !lockedPanelSchema.safeParse(panel).success ||
    panel.kind !== "discovery" ||
    report.kind !== "discovery" ||
    report.coverageComplete !== true ||
    report.planned !== 40 ||
    !inScope(report) ||
    !Array.isArray(report.brandRuns) ||
    report.brandRuns.length ||
    !Array.isArray(captures) ||
    !Array.isArray(erasedSlots)
  )
    return null;

  const questionIds = new Set(panel.questions.map((q) => q.id));
  const rounds = [1, 2, 3, 4].map((round) => ({
    round,
    observed: 0,
    erased: 0,
    neverObserved: 0,
    outcomes: Object.fromEntries(SLOT_OUTCOMES.map((o) => [o, 0])) as Record<SlotOutcome, number>,
  }));
  const taken = new Set<string>();
  const answers = new Set<string>();
  const claim = (round: number, questionId: string, answerId: string) => {
    if (!Number.isInteger(round) || round < 1 || round > 4 || !questionIds.has(questionId))
      return null;
    if (typeof answerId !== "string" || !PG_UUID_RE.test(answerId)) return null;
    const key = `${round}:${questionId}`;
    const id = canonicalUuid(answerId);
    if (taken.has(key) || answers.has(id)) return null;
    taken.add(key);
    answers.add(id);
    return rounds[round - 1];
  };

  for (const c of captures) {
    if (!c) return null;
    if (!inScope(c)) continue;
    if (c.panelResolved !== true || c.kind !== "discovery" || c.brandRunId !== null || !c.slot)
      return null;
    const outcome = SLOT_OUTCOMES.find((o) => o === c.outcome);
    const target = claim(c.slot.round, c.slot.questionId, c.answerId);
    if (outcome === undefined || !target) return null;
    target.observed += 1;
    target.outcomes[outcome] += 1;
  }
  for (const e of erasedSlots) {
    if (!e) return null;
    if (!inScope(e)) continue;
    if (e.panelResolved !== true || e.brandRunId !== null) return null;
    const target = claim(e.round, e.questionId, e.answerId);
    if (!target) return null;
    target.erased += 1;
  }
  for (const r of rounds) r.neverObserved = 10 - r.observed - r.erased;

  const total = (pick: (r: (typeof rounds)[number]) => number) =>
    rounds.reduce((sum, r) => sum + pick(r), 0);
  const observed = total((r) => r.observed);
  const erased = total((r) => r.erased);
  if (
    report.observed !== observed ||
    report.erased !== erased ||
    report.recorded !== observed + erased ||
    report.neverObserved !== total((r) => r.neverObserved) ||
    !report.outcomes ||
    typeof report.outcomes !== "object" ||
    Object.keys(report.outcomes).length !== SLOT_OUTCOMES.length ||
    SLOT_OUTCOMES.some((o) => report.outcomes[o] !== total((r) => r.outcomes[o]))
  )
    return null;

  return rounds;
}
