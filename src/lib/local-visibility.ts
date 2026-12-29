import { z } from "zod";
import { evidenceCohorts, evidenceProjectId, type EvidenceRow } from "./answer-evidence";
import { citationAttribution, competitorHosts, sharedCitation } from "./answer-attribution";
import { hasVisibleAnswer } from "./evidence-eligibility";
import { canonicalUuid } from "./pg-uuid";

// A human decision for one local question. The business, service area, aliases, suitability
// and question kind are supplied explicitly. Never infer them from prose, domains or sentiment.
const text = (max: number) => z.string().trim().min(1).max(max);
const uuid = z.string().uuid();
export const localVisibilityScopeSchema = z
  .object({
    ownerId: uuid,
    projectId: evidenceProjectId,
    business: text(120),
    aliases: z.array(text(120)).max(10).optional(),
    market: text(80),
    location: text(120),
    language: text(40),
    service: text(120),
    promptId: uuid,
    promptRevision: z.number().int().min(1).max(1000),
    kind: z.enum(["discovery", "brand"]),
  })
  .strict();
export type LocalVisibilityScope = z.infer<typeof localVisibilityScopeSchema>;

// The first five choices explicitly attest a suitable local answer and a reviewed outcome for
// THIS business. A rival-only answer is an eligible omission, never an entity confirmation.
const dispositions = {
  recommended: "recommended",
  mentioned_only: "missed",
  explicitly_not_recommended: "missed",
  rival_only: "missed",
  not_present: "missed",
  wrong_business: "excluded",
  wrong_location: "excluded",
  wrong_service: "excluded",
  generic: "excluded",
  unclear: "pending",
} as const;
export type LocalVisibilityOutcome = keyof typeof dispositions;
export const LOCAL_VISIBILITY_OUTCOMES = Object.keys(dispositions) as [
  LocalVisibilityOutcome,
  ...LocalVisibilityOutcome[],
];
const decision = z
  .object({
    outcome: z.enum(LOCAL_VISIBILITY_OUTCOMES),
    reason: text(500).refine(hasVisibleAnswer),
    passage: text(4000).refine(hasVisibleAnswer).nullable(),
  })
  .strict();
function requirePassage(d: z.infer<typeof decision>, ctx: z.RefinementCtx) {
  const status = dispositions[d.outcome];
  if ((status === "recommended" || status === "missed") && !d.passage)
    ctx.addIssue({
      code: "custom",
      path: ["passage"],
      message: "Quote the local answer you reviewed",
    });
}
export const localVisibilityDecisionSchema = decision.superRefine(requirePassage);
export type LocalVisibilityDecision = z.infer<typeof localVisibilityDecisionSchema>;

export const localVisibilityReviewSchema = decision
  .extend({
    scope: localVisibilityScopeSchema,
    answerId: uuid,
    answerHash: z.string().regex(/^[0-9a-f]{64}$/),
    reviewerId: uuid,
    reviewedAt: z.string().datetime({ offset: true }),
  })
  .superRefine(requirePassage)
  .refine((r) => canonicalUuid(r.reviewerId) === canonicalUuid(r.scope.ownerId), {
    path: ["reviewerId"],
    message: "Only the owner may record this review",
  });
export type LocalVisibilityReview = z.infer<typeof localVisibilityReviewSchema>;

export type LocalVisibilityItem = {
  answerId: string;
  status: (typeof dispositions)[LocalVisibilityOutcome];
  reason:
    | LocalVisibilityOutcome
    | "unreviewed"
    | "conflict"
    | "invalid_review"
    | "failed"
    | "truncated"
    | "protocol"
    | "inconsistent";
  review: LocalVisibilityReview | null;
};
export type LocalVisibilityReport = {
  state: "observed" | "not_observed" | "not_measured";
  eligible: number;
  mentions: number;
  ownCitations: number;
  citationSamples: number;
  ambiguousCitations: number;
  recommended: number;
  missed: number;
  excluded: number;
  pending: number;
  sentiment: "insufficient";
  items: LocalVisibilityItem[];
};

// Compare the strict, parsed scope. UUID spelling and alias order are not identity changes.
function scopeKey({ aliases = [], ...scope }: LocalVisibilityScope) {
  return JSON.stringify({
    ...scope,
    ownerId: canonicalUuid(scope.ownerId),
    promptId: canonicalUuid(scope.promptId),
    aliases: [...aliases].sort(),
  });
}

/**
 * Pass the complete saved evidence snapshot for ONE authenticated owner/project, including
 * corrections outside the displayed window, and only current review heads. EvidenceRow itself
 * carries no owner/project. This pure projection does not authenticate or persist an annotation.
 * Panel captures have separate slot, approval and erasure rules and cannot enter this stream.
 */
export function localVisibilityReport(input: {
  scope: LocalVisibilityScope;
  rows: readonly EvidenceRow[];
  reviews: readonly LocalVisibilityReview[];
  start: string;
  end: string;
  cohortKey?: string;
}): LocalVisibilityReport {
  const scope = localVisibilityScopeSchema.parse(input.scope);
  const key = scopeKey(scope);
  const promptId = canonicalUuid(scope.promptId);
  const groups = evidenceCohorts([...input.rows], input.start, input.end).filter(
    (g) =>
      canonicalUuid(g.sample.prompt.id) === promptId &&
      g.sample.prompt.revision === scope.promptRevision &&
      g.sample.prompt.data.market === scope.market &&
      g.sample.prompt.data.language === scope.language &&
      (input.cohortKey === undefined || g.key === input.cohortKey),
  );
  const current = new Set(groups.flatMap((g) => g.answerIds.map(canonicalUuid)));
  const rows = new Map<string, EvidenceRow>();
  const duplicate = new Set<string>();
  for (const row of input.rows) {
    const id = canonicalUuid(row.id);
    if (!current.has(id)) continue;
    if (rows.has(id)) duplicate.add(id);
    else rows.set(id, row);
  }

  // Keep panel exclusions visible without letting their separate slots or snapshots change
  // the ordinary comparison. Conflicting ordinary snapshots still invalidate that comparison.
  const ordinary = groups.filter((g) => g.sample.input.captureContext === undefined);
  const competitors =
    ordinary.length === 1 ? JSON.stringify(competitorHosts(ordinary[0].sample.prompt)) : undefined;
  const comparable =
    ordinary.length === 1 &&
    [...rows.values()].every(
      ({ input: answer, prompt }) =>
        answer.captureContext !== undefined ||
        (prompt.data.brand === scope.business &&
          prompt.data.prompt === ordinary[0].sample.prompt.data.prompt &&
          prompt.data.websiteUrl === ordinary[0].sample.prompt.data.websiteUrl &&
          JSON.stringify(competitorHosts(prompt)) === competitors),
    );

  const decisions = new Map<string, (LocalVisibilityReview | null)[]>();
  for (const candidate of input.reviews) {
    const candidateScope = localVisibilityScopeSchema.safeParse(candidate?.scope);
    if (
      !candidateScope.success ||
      scopeKey(candidateScope.data) !== key ||
      typeof candidate.answerId !== "string"
    )
      continue;
    const id = canonicalUuid(candidate.answerId);
    if (!current.has(id)) continue;
    const review = localVisibilityReviewSchema.safeParse(candidate);
    const list = decisions.get(id) ?? [];
    list.push(review.success ? review.data : null);
    decisions.set(id, list);
  }
  const items: LocalVisibilityItem[] = [];
  for (const [id, row] of rows) {
    const answer = row.input;
    const item = (
      status: LocalVisibilityItem["status"],
      reason: LocalVisibilityItem["reason"],
      review: LocalVisibilityReview | null = null,
    ) => items.push({ answerId: row.id, status, reason, review });

    const captured = Date.parse(answer.capturedAt);
    if (
      duplicate.has(id) ||
      (answer.captureContext === undefined && !comparable) ||
      !Number.isFinite(captured) ||
      canonicalUuid(answer.promptId) !== promptId ||
      answer.promptRevision !== scope.promptRevision ||
      (answer.status === "complete" &&
        (answer.failure !== null || !hasVisibleAnswer(answer.rawAnswer)))
    ) {
      item("pending", "inconsistent");
      continue;
    }
    if (answer.status !== "complete") {
      item("excluded", answer.status);
      continue;
    }
    if (answer.captureContext !== undefined) {
      item("excluded", "protocol");
      continue;
    }
    const matches = decisions.get(id) ?? [];
    const review = matches[0];
    if (matches.length === 0) item("pending", "unreviewed");
    else if (matches.length > 1) item("pending", "conflict");
    else if (
      !review ||
      review.answerHash !== row.hash ||
      !(Date.parse(review.reviewedAt) >= captured) ||
      (review.passage !== null && !answer.rawAnswer.includes(review.passage))
    )
      item("pending", "invalid_review");
    else item(dispositions[review.outcome], review.outcome, review);
  }
  const count = (status: LocalVisibilityItem["status"]) =>
    items.filter((i) => i.status === status).length;
  // Count an answer once, even when it mentions multiple aliases or cites several URLs.
  // A review can establish a relevant answer while its citation list remains incomplete.
  let mentions = 0,
    citationSamples = 0,
    ambiguousCitations = 0,
    ownCitations = 0;
  for (const entry of items) {
    if (entry.status !== "recommended" && entry.status !== "missed") continue;
    if (
      entry.reason === "recommended" ||
      entry.reason === "mentioned_only" ||
      entry.reason === "explicitly_not_recommended"
    )
      mentions++;
    const row = rows.get(canonicalUuid(entry.answerId))!;
    if (!row.input.citationsComplete) continue;
    const ownCitation = citationAttribution(row.input, row.prompt);
    if (ownCitation !== null) {
      citationSamples++;
      if (ownCitation) ownCitations++;
    } else if (row.input.citations.some((url) => sharedCitation(url, row.prompt))) {
      ambiguousCitations++;
    }
  }
  const recommended = count("recommended");
  const missed = count("missed");
  return {
    state: recommended ? "observed" : missed ? "not_observed" : "not_measured",
    eligible: recommended + missed,
    mentions,
    ownCitations,
    citationSamples,
    ambiguousCitations,
    recommended,
    missed,
    excluded: count("excluded"),
    pending: count("pending"),
    sentiment: "insufficient",
    items,
  };
}
