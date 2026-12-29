import { declaredHost, evidenceUrl } from "./evidence-url";
import type { AnswerEvidence, EvidencePrompt } from "./answer-evidence";
import { hasVisibleAnswer } from "./evidence-eligibility";

/** Host identity matches ordinary coverage. Paths and URL order do not determine ownership. */
export function competitorHosts(prompt: EvidencePrompt): string[] {
  return [...new Set(prompt.data.competitorUrls.map(declaredHost))].sort();
}

function attributionFor(prompt: EvidencePrompt) {
  const own = declaredHost(prompt.data.websiteUrl);
  const competitors = competitorHosts(prompt);
  return (source: string) => {
    const normalized = evidenceUrl(source);
    if (!normalized) return "invalid";
    const host = new URL(normalized).hostname;
    const matches = (domain: string) => host === domain || host.endsWith("." + domain);
    if (!matches(own)) return "other";
    return competitors.some(matches) ? "shared" : "own";
  };
}

/** A host may match both declared businesses, even when their URL paths differ. */
export function sharedCitation(url: string, prompt: EvidencePrompt): boolean {
  return attributionFor(prompt)(url) === "shared";
}

/**
 * A complete empty list measures absence. If the only matches are shared with
 * competitors, the answer cannot establish presence or absence for the owner.
 * Domain-level coverage and the original stored analysis remain unchanged.
 */
export function citationAttribution(input: AnswerEvidence, prompt: EvidencePrompt): boolean | null {
  if (
    input.status !== "complete" ||
    input.failure !== null ||
    !hasVisibleAnswer(input.rawAnswer) ||
    input.citationsComplete !== true
  )
    return null;
  const roles = input.citations.map(attributionFor(prompt));
  if (roles.includes("invalid")) return null;
  if (roles.includes("own")) return true;
  return roles.includes("shared") ? null : false;
}
