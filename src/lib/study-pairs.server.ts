import { z } from "zod";
import { evidenceProjectId } from "./answer-evidence";
import { reviewHeads } from "./study-citation-review";

import { canonicalUuid } from "./pg-uuid";
import { readResolvedCaptures } from "./citation-protocol.server";
import {
  readCitationFindings,
  readCitationImprovements,
  getCitationFinding,
  getCitationImprovement,
  getStudyInspectionDetail,
} from "./citation-record.server";
import { readPublicationEvidence } from "./publication-evidence.server";
import { readChangeArtifacts } from "./citation-change.server";
import { studyPairs } from "./study-pairs";

const query = z
  .object({
    ownerId: z.string().uuid(),
    projectId: evidenceProjectId,
    panelId: z.string().uuid(),
    panelVersion: z.number().int().min(1).max(1000),
  })
  .strict();
type Request = z.infer<typeof query>;
const same = (a: string, b: string) => canonicalUuid(a) === canonicalUuid(b);
const unchanged = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

async function group<T>(
  checkpoint: () => void,
  ids: readonly string[],
  read: (id: string) => Promise<T>,
) {
  const entries = new Map<string, T>();
  // Bound simultaneous requests, including on projects with many findings.
  for (let i = 0; i < ids.length; i += 4) {
    checkpoint();
    const rows = await Promise.all(
      ids.slice(i, i + 4).map(async (id) => [id, await read(id)] as const),
    );
    for (const [id, row] of rows) entries.set(id, row);
  }
  return entries;
}

/** All reads are scoped by the signed-in owner. Lists bound the work and
 * detect changed heads at the end. Separate reads are not a transaction. */
export async function readStudyPairs(raw: Request) {
  try {
    // Stop issuing additional batches before the view reaches its timeout.
    const expiry = Date.now() + 24000;
    const checkpoint = () => {
      if (Date.now() >= expiry) throw Error();
    };
    const { ownerId, projectId, panelId, panelVersion } = query.parse(raw);
    const target = { ownerId, projectId };
    const snapshot = await readResolvedCaptures(target);
    const panels = snapshot.panels.filter(
      (p) => same(p.panelId, panelId) && p.version === panelVersion,
    );
    if (panels.length !== 1) throw Error();
    const panel = panels[0];
    if (
      !panel.approval ||
      !same(panel.approval.approvedBy, ownerId) ||
      panel.kind !== "discovery" ||
      panel.status !== "locked" ||
      !panel.schedule
    )
      throw Error();
    const load = () =>
      Promise.all([readCitationFindings(target), readCitationImprovements(target)]);
    const initial = await load();
    const [{ findings }, { improvements }] = initial;
    const inStudy = (r: {
      panelId: string;
      panelVersion: number;
      client: { name: string; market: string };
    }) =>
      same(r.panelId, panelId) &&
      r.panelVersion === panelVersion &&
      r.client.name === panel.client.name &&
      r.client.market === panel.client.market;
    if (
      findings.some(
        (r) => inStudy(r) && (!same(r.actorId, ownerId) || !same(r.reviewerId, ownerId)),
      ) ||
      improvements.some((r) => inStudy(r) && !same(r.actorId, ownerId))
    )
      throw Error();
    const findingIds = reviewHeads(findings, { panelId, panelVersion, client: panel.client }).map(
      (r) => r.id,
    );
    // Previous deliveries remain relevant to the baseline even after a revision
    // or withdrawal. Only eligible heads can count toward proof.
    const improvementIds = improvements
      .filter((r) => inStudy(r) && r.scopeEnforcedAt)
      .map((r) => r.id);
    const findingDetails = await group(checkpoint, findingIds, (id) =>
      getCitationFinding(target, id),
    );
    const inspectionRows = new Set(
      improvements
        .filter(
          (r) => inStudy(r) && r.scopeEnforcedAt && r.independentStatus === "independently_inspected",
        )
        .map((r) => r.id),
    );
    const readDetail = (id: string) =>
      inspectionRows.has(id)
        ? getStudyInspectionDetail(target, id)
        : getCitationImprovement(target, id);
    const improvementDetails = await group(checkpoint, improvementIds, readDetail);
    const changes = [...improvementDetails.values()];
    const pubIds = [
      ...new Set(
        changes.flatMap((d) =>
          d.publicationBinding ? [canonicalUuid(d.publicationBinding.publicationId)] : [],
        ),
      ),
    ];
    const publications = await group(checkpoint, pubIds, async (id) => {
      const row = await readPublicationEvidence(target, 0, undefined, id);
      if (row.items.length !== 1 || !same(row.items[0].id, id)) throw Error();
      return row.items[0];
    });
    checkpoint();
    const artifacts = changes.some((d) => d.changeBinding)
      ? (await readChangeArtifacts(target)).artifacts
      : [];
    const report = studyPairs({
      panel,
      snapshot,
      attempts: [...publications.values()],
      artifacts,
      findings,
      findingDetails,
      improvements,
      improvementDetails,
    });
    if (!report) throw Error();
    checkpoint();
    // A late withdrawal can leave the summary and owner verification unchanged
    // if another inspector still has a positive head. Recheck full detail too.
    const inspectedIds = [...inspectionRows];
    const finalDetails = await group(checkpoint, inspectedIds, readDetail);
    for (const id of inspectedIds) {
      if (!unchanged(improvementDetails.get(id), finalDetails.get(id))) throw Error();
    }
    checkpoint();
    const [fresh, latest] = await Promise.all([readResolvedCaptures(target), load()]);
    checkpoint();
    if (!unchanged(initial, latest) || !unchanged(snapshot, fresh)) throw Error();
    return { panelId: panel.panelId, panelVersion: panel.version, report };
  } catch {
    throw Error("study_comparison_unavailable");
  }
}
