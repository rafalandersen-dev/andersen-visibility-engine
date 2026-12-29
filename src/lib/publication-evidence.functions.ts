import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { z } from "zod";

const project = z
  .object({
    expectedOwnerId: z.string().uuid(),
    projectId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  })
  .strict();

// The request only identifies the owner the UI expects. Storage always uses the
// authenticated user, and no read or link should survive an account switch.
function authenticatedScope(
  context: { userId: string; claims: { sub: string; role: string; is_anonymous?: boolean } },
  data: z.infer<typeof project>,
) {
  if (
    context.userId !== data.expectedOwnerId ||
    context.claims?.sub !== context.userId ||
    context.claims.role !== "authenticated" ||
    context.claims.is_anonymous === true
  )
    throw Error("evidence_owner_changed");
  return { ownerId: context.userId, projectId: data.projectId };
}

export const readPublicationEvidenceFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((v: unknown) => project.extend({ page: z.number().int().min(0).max(19) }).parse(v))
  .handler(async ({ data, context }) => {
    const scope = authenticatedScope(context, data);
    const { readPublicationEvidence } = await import("./publication-evidence.server");
    return readPublicationEvidence(scope, data.page);
  });

export const readPublicationSnapshotFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((v: unknown) => project.extend({ id: z.string().uuid() }).parse(v))
  .handler(async ({ data, context }) => {
    const scope = authenticatedScope(context, data);
    const { readPublicationSnapshot } = await import("./publication-evidence.server");
    return readPublicationSnapshot(scope, data.id);
  });

export const linkPublicationObservationFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((v: unknown) =>
    project
      .extend({
        id: z.string().uuid(),
        importId: z.string().max(100).regex(/\S/),
        expectedImportHash: z.string().regex(/^[a-f0-9]{64}$/),
      })
      .parse(v),
  )
  .handler(async ({ data, context }) => {
    const scope = authenticatedScope(context, data);
    const { linkPublicationObservation } = await import("./publication-evidence.server");
    return linkPublicationObservation(scope, data.id, data.importId, data.expectedImportHash);
  });
