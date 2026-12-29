import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { z } from "zod";
import { evidenceProjectId } from "./answer-evidence";

const selection = z
  .object({
    projectId: evidenceProjectId,
    expectedOwnerId: z.string().uuid(),
    panelId: z.string().uuid(),
    panelVersion: z.number().int().min(1).max(1000),
  })
  .strict();

export const readStudyPairsFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((raw: unknown) => {
    const checked = selection.safeParse(raw);
    if (!checked.success) throw Error("study_comparison_unavailable");
    return checked.data;
  })
  .handler(async ({ data, context }) => {
    if (context.userId !== data.expectedOwnerId) throw Error("study_comparison_unavailable");
    try {
      return await (
        await import("./study-pairs.server")
      ).readStudyPairs({
        ownerId: context.userId,
        projectId: data.projectId,
        panelId: data.panelId,
        panelVersion: data.panelVersion,
      });
    } catch {
      throw Error("study_comparison_unavailable");
    }
  });
