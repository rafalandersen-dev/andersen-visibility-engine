import type { z } from "zod";
import type { citationImprovementStageInputSchema } from "./citation-record";
import type { KnowledgeRpc } from "./project-knowledge.server";
import { readResolvedCaptures } from "./citation-protocol.server";
import { readPublicationEvidence } from "./publication-evidence.server";
import { readChangeArtifacts } from "./citation-change.server";
import { canonicalUuid } from "./pg-uuid";
import { beforeChange, currentStudyBaselines } from "./study-baselines";

type Input = z.infer<typeof citationImprovementStageInputSchema>;
type Scope = { ownerId: string; projectId: string };
const sameId = (a: string, b: string) => canonicalUuid(a) === canonicalUuid(b);

async function changeTimes(target: Scope, input: Input, rpc?: KnowledgeRpc) {
  const { binding, changeBinding } = input;
  if (binding && !changeBinding) {
    const { items } = await readPublicationEvidence(target, 0, rpc, binding.publicationId);
    if (items.length !== 1) return null;
    const row = items[0];
    if (
      !sameId(row.id, binding.publicationId) ||
      row.assetId !== binding.assetId ||
      row.versionHash !== binding.versionHash ||
      row.outcome !== "published" ||
      !row.outcomeData?.liveUrl ||
      row.action?.id !== input.improvement.taskId
    )
      return null;
    return { when: row.finishedAt ?? row.startedAt, publishedAt: row.outcomeData.publishedAt };
  }
  if (changeBinding && !binding) {
    const { artifacts } = await readChangeArtifacts(target, rpc);
    const matches = artifacts.filter((a) => sameId(a.id, changeBinding.artifactId));
    if (
      matches.length !== 1 ||
      matches[0].artifactSha256 !== changeBinding.artifactSha256 ||
      !matches[0].approval?.approved ||
      !matches[0].approval.current
    )
      return null;
    const receipts = matches[0].receipts.filter((r) => sameId(r.id, changeBinding.receiptId));
    if (receipts.length !== 1 || !receipts[0].current) return null;
    return { when: receipts[0].performedAt, publishedAt: null };
  }
  return null;
}

/** Re-read the exact receipt and then resolve the owner study on every save,
 * including retries. This is a server preflight, not a transactional lock.
 * The write RPC still checks owner/project membership and the reviewed heads. */
export async function confirmStudyBaselines(
  target: Scope,
  input: Input,
  rpc?: KnowledgeRpc,
): Promise<void> {
  const { improvement, binding, changeBinding } = input;
  const ids = improvement.baselineCaptureIds;
  const result = (binding ?? changeBinding)?.ownerInspection?.checkResult;
  // Never prevent the owner from withdrawing or disputing a positive claim.
  if (!improvement.verification && (result === "does_not_show" || result === "inconclusive"))
    return;
  if (!ids.length && !improvement.verification && result !== "shows_approved_content") return;
  try {
    if (ids.length === 0 || new Set(ids.map(canonicalUuid)).size !== ids.length) throw Error();
    // Existing clients may save a draft with selected answers before
    // choosing a change. Verify membership now and check the dates at binding.
    const unbound = !binding && !changeBinding && !improvement.verification;
    const times = unbound ? null : await changeTimes(target, input, rpc);
    if (!unbound && !times) throw Error();
    const rows = currentStudyBaselines(input.scope, await readResolvedCaptures(target, rpc));
    if (!rows) throw Error();
    const eligible = new Set(
      rows
        .filter(
          (r) => unbound || (times && beforeChange(r.capturedAt, times.when, times.publishedAt)),
        )
        .map((r) => canonicalUuid(r.id)),
    );
    if (ids.some((id) => !eligible.has(canonicalUuid(id)))) throw Error();
  } catch {
    throw Error("citation_improvement_baseline_unresolved");
  }
}
