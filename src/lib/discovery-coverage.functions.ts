import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { z } from "zod";
import { evidenceProjectId } from "./answer-evidence";
import { discoveryCoverage, discoveryCoverageSchema } from "./discovery-coverage";

const selection = z
  .object({
    expectedOwnerId: z.string().uuid(),
    projectId: evidenceProjectId,
    panelId: z.string().uuid(),
    panelVersion: z.number().int().min(1).max(1000),
  })
  .strict();

// A client owner ID only detects a session switch. Read a single resolved
// snapshot under the authenticated owner and return only the validated counts.
export const readDiscoveryCoverageFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: unknown) => {
    const parsed = selection.safeParse(input);
    if (!parsed.success) throw new Error("discovery_coverage_unavailable");
    return parsed.data;
  })
  .handler(async ({ data, context }) => {
    const ownerId = context.userId;
    if (ownerId !== data.expectedOwnerId) throw new Error("discovery_coverage_unavailable");
    try {
      const { readResolvedCaptures } = await import("./citation-protocol.server");
      const snapshot = await readResolvedCaptures({ ownerId, projectId: data.projectId });
      const counts = discoveryCoverage(snapshot, {
        ownerId,
        panelId: data.panelId,
        panelVersion: data.panelVersion,
      });
      return discoveryCoverageSchema.parse(counts);
    } catch {
      // Never serialize validation issues, account details or underlying storage errors.
      throw new Error("discovery_coverage_unavailable");
    }
  });
