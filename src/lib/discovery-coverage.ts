import { z } from "zod";
import { lockedPanelSchema, type CitationReport } from "./citation-protocol";
import type { PanelProtocol } from "./citation-panel";
import { canonicalUuid } from "./pg-uuid";

const integer = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const slot = integer.max(40);
const outcomes = z
  .object({
    complete: slot,
    failed: slot,
    truncated: slot,
    missed: slot,
    protocol_deviant: slot,
  })
  .strict();

/** Only slot and attempt counts may cross this boundary. There is no score,
 * mention count, identifier, URL, document label or original answer. */
export const discoveryCoverageSchema = z
  .object({
    format: z.literal("discovery_coverage_counts_v1"),
    planned: z.literal(40),
    observed: slot,
    erased: slot.nullable(),
    knownErasedMinimum: slot,
    neverObserved: slot.nullable(),
    coverageComplete: z.boolean(),
    excluded: integer,
    unassignedLiveAttempts: integer.max(100),
    additionalLiveAttempts: integer,
    additionalErasedAttempts: integer,
    outcomes,
  })
  .strict()
  .refine((r) => {
    const known = r.observed + r.knownErasedMinimum;
    return (
      known <= r.planned &&
      r.unassignedLiveAttempts <= r.excluded &&
      (!r.coverageComplete || r.unassignedLiveAttempts === 0) &&
      Object.values(r.outcomes).reduce((a, b) => a + b, 0) === r.observed &&
      (r.coverageComplete
        ? r.erased === r.knownErasedMinimum && r.neverObserved === r.planned - known
        : r.erased === null && r.neverObserved === null)
    );
  });
export type DiscoveryCoverage = z.infer<typeof discoveryCoverageSchema>;
export type DiscoverySnapshot = {
  panels: readonly PanelProtocol[];
  reports: readonly CitationReport[];
  erasureOverflow: number;
};

// An unassignable malformed capture contributes one protocol deviation to
// the canonical report and one exclusion, but occupies no planned slot.
const liveTallies = outcomes.extend({ protocol_deviant: integer.max(100) }).strict();

const selection = z
  .object({
    ownerId: z.string().uuid(),
    panelId: z.string().uuid(),
    panelVersion: z.number().int().min(1).max(1000),
  })
  .strict();

/** Scope has already been established by the owner-only project read.
 * Select a single immutable version. Do not merge historical panels or
 * convert incomplete erasure history to an exact number of missing slots. */
export function discoveryCoverage(
  snapshot: DiscoverySnapshot,
  input: z.infer<typeof selection>,
): DiscoveryCoverage | null {
  try {
    const pick = selection.parse(input);
    const id = canonicalUuid(pick.panelId);
    const panels = snapshot.panels.filter(
      (p) => canonicalUuid(p.panelId) === id && p.version === pick.panelVersion,
    );
    const reports = snapshot.reports.filter(
      (r) => canonicalUuid(r.panelId) === id && r.panelVersion === pick.panelVersion,
    );
    if (panels.length !== 1 || reports.length !== 1) return null;
    const panel = lockedPanelSchema.parse(panels[0]);
    const r = reports[0];
    if (
      panel.kind !== "discovery" ||
      !panel.approval ||
      canonicalUuid(panel.approval.approvedBy) !== canonicalUuid(pick.ownerId) ||
      r.kind !== "discovery" ||
      !Array.isArray(r.brandRuns) ||
      r.brandRuns.length ||
      r.recorded !== r.observed + r.erased ||
      !integer.safeParse(snapshot.erasureOverflow).success ||
      (!r.coverageComplete && r.neverObserved !== null)
    )
      return null;
    // erasureOverflow describes orphan records belonging to no matching panel.
    // Never attribute them to the selected version.
    const tallies = liveTallies.parse(r.outcomes);
    const unassigned = Object.values(tallies).reduce((sum, n) => sum + n, 0) - r.observed;
    return discoveryCoverageSchema.parse({
      format: "discovery_coverage_counts_v1",
      planned: r.planned,
      observed: r.observed,
      erased: r.coverageComplete ? r.erased : null,
      knownErasedMinimum: r.erased,
      neverObserved: r.neverObserved,
      coverageComplete: r.coverageComplete,
      excluded: r.excluded,
      additionalLiveAttempts: r.liveExtra,
      additionalErasedAttempts: r.erasedExtra,
      unassignedLiveAttempts: unassigned,
      outcomes: { ...tallies, protocol_deviant: tallies.protocol_deviant - unassigned },
    });
  } catch {
    return null;
  }
}
