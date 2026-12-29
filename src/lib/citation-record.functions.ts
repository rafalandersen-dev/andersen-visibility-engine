import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { z } from "zod";
import { evidenceProjectId } from "./answer-evidence";
import {
  citationFindingStageSchema,
  citationImprovementStageSchema,
  inspectedHeadRefinement,
} from "./citation-record";
const scope = z.object({ projectId: evidenceProjectId, expectedOwnerId: z.string().uuid() });
export const saveCitationFindingFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((v: unknown) =>
    scope
      .extend(citationFindingStageSchema.shape)
      .strict()
      .superRefine(inspectedHeadRefinement)
      .parse(v),
  )
  .handler(async ({ data, context }) => {
    if (context.userId !== data.expectedOwnerId) throw Error("evidence_owner_changed");
    // Evidence rows are immutable. Re-read from the signed-in project so the
    // presence of a checkbox cannot turn an incomplete answer into proof of absence.
    // The write RPC separately enforces project, capture and head bindings.
    const refs = data.finding.evidence.filter((entry) => entry.kind === "answer");
    if (refs.length) {
      const { readAnswerEvidence } = await import("./answer-evidence.server");
      const { answers } = await readAnswerEvidence({
        ownerId: context.userId,
        projectId: data.projectId,
      });
      const { answerComplete, citationsComplete } = data.finding.capture;
      for (const ref of refs) {
        const input = answers.find((row) => row.id.toLowerCase() === ref.id.toLowerCase())?.input;
        if (
          !input ||
          ((answerComplete || citationsComplete) && input.status !== "complete") ||
          (citationsComplete && !input.citationsComplete)
        )
          throw Error("citation_record_unavailable");
      }
    }
    return (await import("./citation-record.server")).saveCitationFinding(
      { ownerId: context.userId, projectId: data.projectId },
      {
        scope: data.scope,
        finding: data.finding,
        expectedVersion: data.expectedVersion ?? null,
        expectedHeadId: data.expectedHeadId ?? null,
      },
    );
  });
export const readCitationFindingsFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((v: unknown) => scope.strict().parse(v))
  .handler(async ({ data, context }) => {
    if (context.userId !== data.expectedOwnerId) throw Error("evidence_owner_changed");
    return (await import("./citation-record.server")).readCitationFindings({
      ownerId: context.userId,
      projectId: data.projectId,
    });
  });
export const getCitationFindingFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((v: unknown) => scope.extend({ id: z.string().uuid() }).strict().parse(v))
  .handler(async ({ data, context }) => {
    if (context.userId !== data.expectedOwnerId) throw Error("evidence_owner_changed");
    return (await import("./citation-record.server")).getCitationFinding(
      { ownerId: context.userId, projectId: data.projectId },
      data.id,
    );
  });
export const removeCitationFindingFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((v: unknown) => scope.extend({ id: z.string().uuid() }).strict().parse(v))
  .handler(async ({ data, context }) => {
    if (context.userId !== data.expectedOwnerId) throw Error("evidence_owner_changed");
    return (await import("./citation-record.server")).removeCitationFinding(
      { ownerId: context.userId, projectId: data.projectId },
      data.id,
    );
  });
export const saveCitationImprovementFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((v: unknown) =>
    scope
      .extend(citationImprovementStageSchema.shape)
      .strict()
      .superRefine(inspectedHeadRefinement)
      .parse(v),
  )
  .handler(async ({ data, context }) => {
    if (context.userId !== data.expectedOwnerId) throw Error("evidence_owner_changed");
    const target = { ownerId: context.userId, projectId: data.projectId };
    const input = {
      scope: data.scope,
      improvement: data.improvement,
      binding: data.binding,
      changeBinding: data.changeBinding,
      expectedVersion: data.expectedVersion ?? null,
      expectedHeadId: data.expectedHeadId ?? null,
      expectedFindingRowIds: data.expectedFindingRowIds ?? null,
    };
    await (await import("./study-baselines.server")).confirmStudyBaselines(target, input);
    return (await import("./citation-record.server")).saveCitationImprovement(target, input);
  });
export const readCitationImprovementsFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((v: unknown) => scope.strict().parse(v))
  .handler(async ({ data, context }) => {
    if (context.userId !== data.expectedOwnerId) throw Error("evidence_owner_changed");
    return (await import("./citation-record.server")).readCitationImprovements({
      ownerId: context.userId,
      projectId: data.projectId,
    });
  });
export const getCitationImprovementFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((v: unknown) => scope.extend({ id: z.string().uuid() }).strict().parse(v))
  .handler(async ({ data, context }) => {
    if (context.userId !== data.expectedOwnerId) throw Error("evidence_owner_changed");
    return (await import("./citation-record.server")).getCitationImprovement(
      { ownerId: context.userId, projectId: data.projectId },
      data.id,
    );
  });
export const removeCitationImprovementFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((v: unknown) => scope.extend({ id: z.string().uuid() }).strict().parse(v))
  .handler(async ({ data, context }) => {
    if (context.userId !== data.expectedOwnerId) throw Error("evidence_owner_changed");
    return (await import("./citation-record.server")).removeCitationImprovement(
      { ownerId: context.userId, projectId: data.projectId },
      data.id,
    );
  });
