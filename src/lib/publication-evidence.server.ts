import { z } from "zod";
import type { ContentAsset, Project } from "./types";
import { assertLivePublicationAllowed } from "./publication-authority";
import type { KnowledgeRpc } from "./project-knowledge.server";
import {
  capturePublicationSnapshot,
  evidencePublicUrl,
  outcomeDataSchema,
  evidenceRowSchema,
  observationFromImport,
  type OutcomeData,
} from "./publication-evidence";
import {
  ambiguousTransportFailure,
  isPermanentPublishError,
  PUBLICATION_UNCONFIRMED,
  PublishNotPossibleError,
  PublishRecordingFailedError,
  PublishTransportError,
} from "./publish-outcome";
const scopeSchema = z
  .object({ ownerId: z.string().uuid(), projectId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/) })
  .strict();
type Scope = z.infer<typeof scopeSchema>;
async function call(name: string, args: Record<string, unknown>, injected?: KnowledgeRpc) {
  const rpc =
    injected ??
    (async (name, params) => {
      const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
      return (supabaseAdmin as unknown as { rpc: KnowledgeRpc }).rpc(name, params);
    });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      rpc(name, args),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Error("publication_evidence_unavailable")), 10000);
      }),
    ]);
    if (!result || result.error) throw Error("publication_evidence_unavailable");
    return result.data;
  } finally {
    clearTimeout(timer);
  }
}
export async function withPublicationEvidence<T>(args: {
  ownerId: string;
  asset: ContentAsset;
  project: Project;
  paths: string[];
  /** From a server-side scheduler claim only. The admission trigger checks it under lock. */
  scheduledClaim?: { queueId: string; workspaceRevision: number; claimedAt?: string | null };
  publish: () => Promise<T>;
  /** Server-derived initiator of this publication (candidate 20260928120000): the authenticated interactive
   * session, or the scheduler acting under the owner's authority. Recorded best-effort right after the
   * evidence row exists; without it a later independent inspection reads the performer as unavailable. */
  actor?: { actorId: string; initiator: "interactive" | "scheduler" };
  outcome: (result: T) => {
    success: boolean;
    retryable?: boolean;
    liveUrl?: string;
    externalId?: string;
    publishedAt?: string;
  };
  rpc?: KnowledgeRpc;
}) {
  const scope = scopeSchema.parse({ ownerId: args.ownerId, projectId: args.project.id });
  assertLivePublicationAllowed(args.asset, args.project);
  const snapshot = await capturePublicationSnapshot(args.asset, args.project, args.paths),
    id = crypto.randomUUID();
  let admitted: unknown;
  try {
    const claim = args.scheduledClaim;
    const dispatch =
      claim === undefined
        ? snapshot
        : {
            ...snapshot,
            scheduledQueueId: z.string().uuid().parse(claim.queueId),
            // Preserve all six fractional digits from the database claim.
            scheduledClaimedAt: z.string().datetime({ offset: true }).parse(claim.claimedAt),
            scheduledWorkspaceRevision: z
              .number()
              .int()
              .min(0)
              .max(Number.MAX_SAFE_INTEGER)
              .parse(claim.workspaceRevision),
          };
    admitted = await call(
      "begin_publication_evidence",
      {
        p_user: scope.ownerId,
        p_project: scope.projectId,
        p_asset: args.asset.id,
        p_id: id,
        p_hash: snapshot.version.hash,
        p_snapshot: dispatch,
      },
      args.rpc,
    );
  } catch {
    const error = new PublishNotPossibleError(
      "Publication evidence could not be saved. No publication was started.",
    );
    throw args.scheduledClaim !== undefined
      ? Object.assign(error, { publicationHold: true })
      : error;
  }
  if (admitted !== true)
    throw Object.assign(
      new PublishNotPossibleError(
        "No publication was started for this request. Check the destination and publication history for an earlier attempt before sending again.",
      ),
      { publicationHold: true },
    );
  if (args.actor) {
    try {
      await call(
        "record_publication_actor",
        {
          p_user: scope.ownerId,
          p_project: scope.projectId,
          p_id: id,
          p_actor: args.actor.actorId,
          p_initiator: args.actor.initiator,
        },
        args.rpc,
      );
    } catch {
      // Provenance only: a missing actor record never blocks publishing; it makes performer independence
      // unavailable for that attempt (fail-closed on the inspection side).
    }
  }
  const empty: OutcomeData = {
    liveUrl: "",
    externalId: "",
    publishedAt: null,
    verification: "connector_response_only",
  };
  const finish = (outcome: string, data: OutcomeData) =>
    call(
      "finish_publication_evidence",
      {
        p_user: scope.ownerId,
        p_project: scope.projectId,
        p_id: id,
        p_outcome: outcome,
        p_data: data,
      },
      args.rpc,
    ).then((result) => {
      if (result !== true) throw Error("publication_evidence_unavailable");
    });
  let result: T;
  try {
    result = await args.publish();
  } catch (error) {
    const rejected = error instanceof PublishTransportError && error.retryable;
    await finish(rejected ? "rejected" : "unknown", empty).catch(() => {});
    // A connector can throw after dispatch, even if the outcome write also failed.
    // The scheduler treats a plain exception as retryable. Never replay an unknown send.
    if (!rejected && !isPermanentPublishError(error))
      throw ambiguousTransportFailure(PUBLICATION_UNCONFIRMED);
    throw error;
  }
  let returned: ReturnType<typeof args.outcome>, data: OutcomeData;
  try {
    returned = args.outcome(result);
    data = outcomeDataSchema.parse({
      liveUrl: evidencePublicUrl(returned.liveUrl),
      externalId: (returned.externalId ?? "").slice(0, 500),
      publishedAt: returned.success ? (returned.publishedAt ?? new Date().toISOString()) : null,
      verification: "connector_response_only",
    });
  } catch {
    throw new PublishRecordingFailedError(
      "The connector returned, but its evidence could not be validated. Do not publish again; inspect the destination and publication history.",
    );
  }
  try {
    await finish(
      returned.success ? "published" : returned.retryable ? "rejected" : "unknown",
      data,
    );
  } catch {
    if (returned.success)
      throw new PublishRecordingFailedError(
        "The connector reported publication, but the evidence result could not be confirmed. Do not publish again; inspect the destination and publication history.",
        data.liveUrl,
      );
  }
  return result;
}
/** Manual RPCs keep the returned connector identity even when evidence acknowledgement fails. */
export async function withManualPublicationEvidence<T extends { success: boolean; error?: string }>(
  args: Parameters<typeof withPublicationEvidence<T>>[0],
): Promise<T & { recordingFailed?: boolean }> {
  let reported: T | undefined;
  try {
    return await withPublicationEvidence({
      ...args,
      publish: async () => {
        reported = await args.publish();
        return reported;
      },
    });
  } catch (error) {
    if (!(error instanceof PublishRecordingFailedError) || !reported) throw error;
    return {
      ...reported,
      success: false,
      recordingFailed: true,
      retryable: false,
      error: error.message,
    };
  }
}

export async function readPublicationEvidence(
  target: Scope,
  page = 0,
  rpc?: KnowledgeRpc,
  id?: string,
) {
  const s = scopeSchema.parse(target);
  return z
    .object({ items: z.array(evidenceRowSchema).max(50), total: z.number().int().min(0).max(1000) })
    .parse(
      await call(
        "read_publication_evidence",
        {
          p_user: s.ownerId,
          p_project: s.projectId,
          p_page: z.number().int().min(0).max(19).parse(page),
          p_id: id ? z.string().uuid().parse(id) : null,
        },
        rpc,
      ),
    );
}
export async function readPublicationSnapshot(target: Scope, id: string, rpc?: KnowledgeRpc) {
  const s = scopeSchema.parse(target);
  const result = await call(
    "read_publication_snapshot",
    { p_user: s.ownerId, p_project: s.projectId, p_id: z.string().uuid().parse(id) },
    rpc,
  );
  if (!result) throw Error("publication_evidence_missing");
  const parsed = z
    .object({ markdown: z.string().max(2000000) })
    .passthrough()
    .parse(result);
  return { markdown: parsed.markdown, json: JSON.stringify(result) };
}
export async function linkPublicationObservation(target: Scope, id: string, importId: string) {
  const s = scopeSchema.parse(target);
  z.string().uuid().parse(id);
  z.string().max(100).parse(importId);
  const publication = (await readPublicationEvidence(s, 0, undefined, id)).items[0];
  if (!publication) throw Error("publication_evidence_missing");
  const { readWorkspaceRow } = await import("./workspace.server");
  const workspace = await readWorkspaceRow(s.ownerId);
  const project = (workspace?.data.projects as Project[] | undefined)?.find(
    (p) => p.id === s.projectId,
  );
  const imp = project?.gscLite?.imports.find((i) => i.id === importId);
  if (!imp) throw Error("observation_import_missing");
  const observation = observationFromImport(imp, publication);
  if (
    (await call("link_publication_observation", {
      p_user: s.ownerId,
      p_project: s.projectId,
      p_id: id,
      p_import: imp,
      p_observation: observation,
    })) !== true
  )
    throw Error("publication_evidence_unavailable");
  return observation;
}
