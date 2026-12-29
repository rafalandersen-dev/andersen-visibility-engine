import type { BusinessFact } from "./citation-finding";
import type { CitationBusinessFactSummary as Version } from "./citation-business-fact";
import type { FactDraft } from "./citation-business-fact-ui";
import { compareFactTime } from "./citation-fact-time";

export type FactProposal = Pick<FactDraft, "expectedVersion" | "expectedHeadId"> & {
  fact: BusinessFact;
};
const sameId = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

// Confirmation is server-stamped. Identity and the exact declared meaning
// must still agree, including both ends of the owner's validity interval.
export function sameFact(a: BusinessFact, b: BusinessFact) {
  return (
    sameId(a.factId, b.factId) &&
    sameId(a.confirmedBy, b.confirmedBy) &&
    a.kind === b.kind &&
    a.value === b.value &&
    compareFactTime(a.validFrom, b.validFrom) === 0 &&
    (a.validUntil === null || b.validUntil === null
      ? a.validUntil === b.validUntil
      : compareFactTime(a.validUntil, b.validUntil) === 0)
  );
}

export function inspectFact(proposal: FactProposal, rows: readonly Version[]) {
  const { fact, expectedVersion, expectedHeadId } = proposal;
  const versions = rows
    .filter((v) => sameId(v.record.factId, fact.factId))
    .sort((a, b) => b.version - a.version);
  const head: Version | undefined = versions[0];
  const invalid =
    versions.some((v) => !sameId(v.record.confirmedBy, fact.confirmedBy)) ||
    new Set(versions.map((v) => v.version)).size !== versions.length ||
    new Set(versions.map((v) => v.id.toLowerCase())).size !== versions.length;
  const match = versions.find((v) => sameFact(v.record, fact));
  const matchesSource = head
    ? expectedHeadId !== null &&
      sameId(head.id, expectedHeadId) &&
      expectedVersion === head.version &&
      head.record.kind === fact.kind
    : expectedHeadId === null && expectedVersion === 0;
  const status =
    invalid || !matchesSource
      ? "conflict"
      : !match
        ? "ready"
        : match === head
          ? "unchanged"
          : "historical";
  return { head, match, status, invalid } as const;
}

export type FactAttempt = { proposal: FactProposal; receipt: Version | null };

// A returned row can be a replay of ANY earlier version. Verify the latest
// scoped row on a fresh read. A lost reply can prove only what is stored.
export function resolveFactAttempt({ proposal, receipt }: FactAttempt, rows: readonly Version[]) {
  const { fact, expectedVersion, expectedHeadId } = proposal;
  const { head, match, invalid } = inspectFact(proposal, rows);
  if (invalid || !head) return "unconfirmed";
  if (match && match !== head) return "historical";
  if (!match)
    return head.version === expectedVersion && head.id === expectedHeadId
      ? "unconfirmed"
      : "conflict";
  if (
    head.version !== expectedVersion + 1 ||
    head.predecessorDeleted ||
    (expectedHeadId === null
      ? head.supersedesId !== null
      : !head.supersedesId ||
        !sameId(head.supersedesId, expectedHeadId) ||
        !rows.some(
          (r) =>
            sameId(r.id, expectedHeadId) &&
            r.version === expectedVersion &&
            sameId(r.record.factId, fact.factId) &&
            r.record.kind === fact.kind,
        ))
  )
    return "conflict";
  if (!receipt) return "observed";
  if (
    !sameId(receipt.id, head.id) ||
    receipt.version !== head.version ||
    receipt.supersedesId !== head.supersedesId ||
    receipt.predecessorDeleted ||
    !sameFact(receipt.record, head.record) ||
    compareFactTime(receipt.record.confirmedAt, head.record.confirmedAt) !== 0
  )
    return "conflict";
  return "saved";
}
