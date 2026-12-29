import type { CitationPanelScope as Study } from "./citation-record";
import { lockedPanelSchema, type ResolvedCapture, type CitationReport } from "./citation-protocol";
import { canonicalUuid, PG_UUID_RE } from "./pg-uuid";
import { approvalCovers, supportedInstantMs, type PanelProtocol } from "./citation-panel";

function uuid(value: unknown): string | null {
  return typeof value === "string" && PG_UUID_RE.test(value) ? canonicalUuid(value) : null;
}

/** Only accept current correction leaves from the server's resolved read. An
 * absent or ambiguous panel cannot establish an empty set of observations. */
export function selectStudyBaselines(
  scope: Study,
  panels: readonly PanelProtocol[],
  rows: readonly ResolvedCapture[],
): { id: string; capturedAt: string }[] | null {
  const panelId = uuid(scope?.panelId);
  const version = scope?.panelVersion;
  if (
    !panelId ||
    !Number.isSafeInteger(version) ||
    version < 1 ||
    !Array.isArray(panels) ||
    !Array.isArray(rows)
  )
    return null;

  const matches = panels.filter((p) => uuid(p?.panelId) === panelId && p.version === version);
  if (matches.length !== 1) return null;
  const panel: PanelProtocol = matches[0];
  if (
    !lockedPanelSchema.safeParse(panel).success ||
    panel.client.name !== scope.client?.name ||
    panel.client.market !== scope.client?.market
  )
    return null;

  const seen = new Set<string>();
  const baselines: { id: string; capturedAt: string }[] = [];
  for (const row of rows) {
    if (!row || uuid(row.panelId) !== panelId || row.panelVersion !== version) continue;
    const id = uuid(row.answerId);
    if (!id || seen.has(id)) return null;
    seen.add(id);
    const ctx = row.captureContext;
    const capturedAt = ctx?.time?.capturedAt;
    const brandOk =
      panel.kind === "discovery"
        ? row.brandRunId === null && row.brandRunResolved === null && ctx?.brandRunId === null
        : !!uuid(row.brandRunId) &&
          row.brandRunResolved === true &&
          uuid(ctx?.brandRunId) === uuid(row.brandRunId);
    if (
      row.panelResolved !== true ||
      row.kind !== panel.kind ||
      row.outcome !== "complete" ||
      row.contextMalformed !== false ||
      !Array.isArray(row.deviations) ||
      row.deviations.length !== 0 ||
      !ctx ||
      uuid(ctx.panelId) !== panelId ||
      ctx.panelVersion !== version ||
      !row.slot ||
      !ctx.slot ||
      !Number.isSafeInteger(row.slot.round) ||
      row.slot.round < 1 ||
      (panel.kind === "discovery" && row.slot.round > panel.rounds) ||
      !panel.questions.some((q) => q.id === ctx.slot.questionId) ||
      ctx.slot.round !== row.slot.round ||
      ctx.slot.questionId !== row.slot.questionId ||
      !brandOk ||
      typeof capturedAt !== "string" ||
      supportedInstantMs(capturedAt) === null
    )
      continue;
    baselines.push({ id: row.answerId, capturedAt });
  }
  return baselines;
}

export type BaselineSnapshot = {
  panels: readonly PanelProtocol[];
  captures: readonly ResolvedCapture[];
  reports: readonly CitationReport[];
};

export function currentStudyBaselines(scope: Study, data: BaselineSnapshot) {
  const reports = data.reports.filter(
    (r) => uuid(r.panelId) === uuid(scope.panelId) && r.panelVersion === scope.panelVersion,
  );
  // A truncated history can hide a second attempt at a seemingly clean slot.
  if (
    reports.length !== 1 ||
    reports[0].coverageComplete !== true ||
    !data.panels.some(
      (p) =>
        uuid(p.panelId) === uuid(scope.panelId) &&
        p.version === scope.panelVersion &&
        p.kind === reports[0].kind,
    )
  )
    return null;
  const eligible = selectStudyBaselines(scope, data.panels, data.captures);
  return eligible && eligible.length === reports[0].outcomes.complete ? eligible : null;
}

/** The capture must be strictly earlier than every known change time.
 * An invalid date is never evidence for a comparison. */
export function beforeChange(
  capturedAt: string,
  when: string | null,
  publishedAt?: string | null,
): boolean {
  const earlier = (at: string) => approvalCovers(capturedAt, at) && !approvalCovers(at, capturedAt);
  return !!when && earlier(when) && (publishedAt == null || earlier(publishedAt));
}

type FindingScope = Study & { id: string };
/** Scope belongs to all selected current finding rows, not just the first one. */
export function selectedStudy(
  ids: readonly string[],
  heads: readonly FindingScope[],
): Study | null {
  if (!ids.length) return null;
  let study: Study | null = null;
  for (const id of ids) {
    const matches = heads.filter((row) => uuid(row.id) === uuid(id));
    if (!uuid(id) || matches.length !== 1) return null;
    const { panelId, panelVersion, client } = matches[0];
    if (
      study &&
      (uuid(study.panelId) !== uuid(panelId) ||
        study.panelVersion !== panelVersion ||
        client.name !== study.client.name ||
        client.market !== study.client.market)
    )
      return null;
    study = { panelId, panelVersion, client };
  }
  return study;
}
