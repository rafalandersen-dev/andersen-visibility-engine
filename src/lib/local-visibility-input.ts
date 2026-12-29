import { hasVisibleAnswer } from "./evidence-eligibility";
import type { EvidenceRow, EvidencePrompt } from "./answer-evidence";
import {
  localVisibilityScopeSchema,
  localVisibilityReviewSchema,
  type LocalVisibilityScope,
  type LocalVisibilityReview as Review,
} from "./local-visibility";
type Context = {
  ownerId: string;
  projectId: string;
  prompt: EvidencePrompt;
};

// The reviewer supplies the criteria. Never read project, owner or business identity from the form.
export function readLocalScope({ ownerId, projectId, prompt }: Context, data: FormData) {
  return localVisibilityScopeSchema.safeParse({
    ownerId,
    projectId,
    promptId: prompt.id,
    promptRevision: prompt.revision,
    business: prompt.data.brand,
    language: prompt.data.language,
    market: prompt.data.market,
    service: data.get("service"),
    location: data.get("location"),
    kind: data.get("kind"),
    aliases: String(data.get("aliases") ?? "")
      .split(/\r?\n/)
      .map((x) => x.trim())
      .filter(Boolean),
  });
}

// The inspector offers decisions on eligible, unreviewed rows only.
// This builds a temporary decision and has no authority to persist a review.
export function checkedLocalReview(
  scope: LocalVisibilityScope,
  row: EvidenceRow,
  draft: {
    checks: { checkBusiness: boolean; checkLocation: boolean; checkService: boolean };
    outcome: string;
    reason: string;
    passage: string;
  },
  reviewedAt: string,
): Review | null {
  const { checks, outcome, reason } = draft;
  // Browser text areas normalize CRLF to LF. Preserve the actual saved excerpt when it is pasted.
  const quote = draft.passage.trim();
  const passage = row.input.rawAnswer.includes(quote) ? quote : quote.replace(/\r?\n/g, "\r\n");
  if (
    !checks.checkBusiness ||
    !checks.checkLocation ||
    !checks.checkService ||
    row.prompt.id.toLowerCase() !== scope.promptId.toLowerCase() ||
    row.input.promptId.toLowerCase() !== scope.promptId.toLowerCase() ||
    row.prompt.revision !== scope.promptRevision ||
    row.input.promptRevision !== scope.promptRevision ||
    row.prompt.data.brand !== scope.business ||
    row.prompt.data.market !== scope.market ||
    row.prompt.data.language !== scope.language ||
    row.input.status !== "complete" ||
    row.input.failure !== null ||
    row.input.captureContext !== undefined ||
    !hasVisibleAnswer(row.input.rawAnswer) ||
    !hasVisibleAnswer(passage) ||
    !row.input.rawAnswer.includes(passage.trim()) ||
    !(Date.parse(reviewedAt) >= Date.parse(row.input.capturedAt))
  )
    return null;
  const candidate = localVisibilityReviewSchema.safeParse({
    scope,
    answerId: row.id,
    answerHash: row.hash,
    reviewerId: scope.ownerId,
    reviewedAt,
    outcome,
    reason,
    passage,
  });
  return candidate.success ? candidate.data : null;
}
