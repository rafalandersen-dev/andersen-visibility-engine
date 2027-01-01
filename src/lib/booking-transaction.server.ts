// Shared server-only write for manual and automatic booking and cancellation.
// Each caller first verifies the owner's authority against the saved workspace.
// Never fall back to the older two-write path after starting this operation.
import { z } from "zod";
import type { ContentAsset, Project } from "./types";
import { instantKey } from "./schedule-instant";
import { savedAssetKey } from "./schedule-snapshot";
import { publicationVersion } from "./publication-version";
import { buildActiveInternalPaths } from "./publish-targets";
import {
  isLivePublished,
  liveIdentity,
  scheduledUpdateRefusal,
} from "./scheduled-published-updates";

// Enabling v1 is a coordinated switch after the hosted API and all callers
// are verified. An absent setting preserves the existing release.
export function usesAtomicBookings() {
  const mode = process.env.MILO_BOOKING_MODE;
  if (mode === undefined || mode === "legacy") return false;
  if (mode === "atomic-v1") return true;
  throw new Error("booking_mode_invalid");
}

export type BookingInput = {
  owner: string;
  project: Project;
  content: ContentAsset[];
  assetId: string;
  action: "manual" | "automatic" | "cancel";
  rev: number;
  expectedAsset: string;
  expectedHash: string | null;
  prior: { id: string; publishAt: string; status: "pending" | "review_required" } | null;
  requested: string | null;
  lease: string | null;
};

const uuid = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i)
  .transform((value) => value.toLowerCase());
const instant = z.string().refine((value) => instantKey(value) !== null);
const priorSchema = z
  .object({ id: uuid, publishAt: instant, status: z.enum(["pending", "review_required"]) })
  .nullable();
const receipt = z
  .object({
    id: uuid,
    user_id: uuid,
    project_id: z.string().min(1),
    asset_id: z.string().min(1),
    publish_at: instant,
    created_at: instant,
    attempts: z.number().int().safe().nonnegative(),
    status: z.enum(["pending", "cancelled"]),
    rev: z.number().int().positive().safe(),
  })
  .strict();
export type BookingReceipt = z.infer<typeof receipt>;

function changed(): never {
  throw new Error("schedule_changed");
}
function unconfirmed(): never {
  throw new Error("schedule_unconfirmed");
}

function checkPrior(asset: ContentAsset, prior: BookingInput["prior"]) {
  const {
    scheduledPublishAt: at,
    scheduledPublishQueueId: id,
    scheduledPublishStatus: status,
    scheduledPublishedUpdate: update,
  } = asset;
  if (prior === null) {
    if (
      at !== undefined ||
      id !== undefined ||
      update !== undefined ||
      (status !== undefined && !["cancelled", "failed", "published"].includes(status))
    )
      changed();
    return;
  }
  // Old rows may contain only an instant and status. SQL must still lock
  // the exact queue row identified by the caller's authoritative inspection.
  if (
    status !== prior.status ||
    !at ||
    instantKey(at) !== instantKey(prior.publishAt) ||
    (id !== undefined && id !== prior.id) ||
    (update !== undefined && update?.queueId !== prior.id)
  )
    changed();
}

async function prepare(input: BookingInput) {
  // Freeze the caller's data before the asynchronous checks. A later edit must
  // not change the body, prior identity or expected response of this attempt.
  const {
    owner,
    project,
    content,
    assetId,
    action,
    rev,
    expectedAsset,
    expectedHash,
    requested,
    lease,
    prior: rawPrior,
  } = structuredClone(input);
  const prior = priorSchema.parse(rawPrior);
  if (
    !Number.isSafeInteger(rev) ||
    rev < 0 ||
    rev >= Number.MAX_SAFE_INTEGER ||
    typeof project.id !== "string" ||
    !/^[A-Za-z0-9_-]{1,64}$/.test(project.id) ||
    typeof assetId !== "string" ||
    !assetId.trim() ||
    !Array.isArray(content) ||
    !["manual", "automatic", "cancel"].includes(action)
  )
    changed();
  const matches = content.filter((a) => a.id === assetId);
  const asset = matches[0];
  if (
    matches.length !== 1 ||
    asset.projectId !== project.id ||
    (await savedAssetKey(asset)) !== expectedAsset
  )
    changed();
  checkPrior(asset, prior);

  let versionHash: string | null = null;
  let destination: string | null = null;
  if (action === "cancel") {
    if (!prior || requested !== null || lease !== null) changed();
  } else {
    instant.parse(requested);
    if (scheduledUpdateRefusal(asset, project)) changed();
    if (isLivePublished(asset)) destination = liveIdentity(asset);
    if (action === "automatic") {
      if (
        prior !== null ||
        !uuid.safeParse(lease).success ||
        destination !== null ||
        asset.sourceHeldPublishAt !== undefined ||
        asset.scheduledPublishStatus !== undefined ||
        asset.scheduledUpdateFailure !== undefined ||
        (asset.livePublishStatus !== undefined && asset.livePublishStatus !== "notPublished") ||
        asset.liveUrl ||
        instantKey(asset.autoSchedulerPlannedAt ?? "") !== instantKey(requested ?? "")
      )
        changed();
    } else if (lease !== null) changed();
    const paths = buildActiveInternalPaths(
      project,
      content.filter((a) => a.projectId === project.id),
    );
    versionHash = (await publicationVersion(asset, project, paths)).hash;
  }
  if (versionHash !== expectedHash) changed();
  return {
    action,
    owner_id: uuid.parse(owner),
    project: project.id,
    article: assetId,
    expected: rev,
    saved: asset,
    prior_id: prior?.id ?? null,
    prior_at: prior?.publishAt ?? null,
    prior_state: prior?.status ?? null,
    requested,
    version_hash: versionHash,
    destination,
    lease,
  };
}

// A refusal must be a recognized database error. Never read a timeout,
// arbitrary proxy error, malformed response or missing row as a safe retry.
const databaseError = z
  .object({
    code: z.string().regex(/^[A-Z0-9]{5}$/),
    message: z.string(),
    hint: z.string().nullish(),
    details: z.string().nullish(),
  })
  .strict();
const refusals = new Set([
  "P0001:invalid_request",
  "P0001:stale_revision",
  "P0001:snapshot_changed",
  "P0001:booking_changed",
  "P0001:invalid_cancel",
  "P0001:invalid_booking",
  "P0001:missing_or_unexpected_identity",
  "P0001:wrong_destination",
  "P0001:not_a_fresh_draft",
  "P0001:lease_not_active",
  "P0001:automatic_refused",
  "P0001:invalid_manual",
  "P0001:schedule_approval_changed",
  "P0001:schedule_in_flight",
  "P0001:scheduler_publication_changed",
  "P0001:scheduler_authority_changed",
  "40001:active_booking",
  "40001:inactive_booking",
  "40001:publication_in_flight",
  "40001:workspace_conflict",
  "40001:workspace_content_changed",
  "40001:publication_workspace_changed",
  "22023:knowledge_project_unavailable",
  "42501:publication_asset_unavailable",
]);

const refused = z.object({
  error: databaseError,
  data: z.null(),
  status: z.number().int(),
});

export function isPublicationHold(result: unknown): boolean {
  const parsed = refused.safeParse(result);
  return (
    parsed.success &&
    parsed.data.status === 400 &&
    parsed.data.error.code === "40001" &&
    parsed.data.error.message === "publication_in_flight"
  );
}

export function refusedBookingWrite(result: unknown): boolean {
  const parsed = refused.safeParse(result);
  if (!parsed.success) return false;
  const { code, message } = parsed.data.error;
  const expectedStatus = code === "42501" ? 403 : 400;
  return parsed.data.status === expectedStatus && refusals.has(code + ":" + message);
}

type BookingDatabase = {
  rpc(
    name: "commit_publication_booking_v1",
    args: Awaited<ReturnType<typeof prepare>>,
  ): {
    abortSignal(signal: AbortSignal): {
      retry(enabled: false): PromiseLike<{ data: unknown; error: unknown; status: number }>;
    };
  };
};

export async function commitBooking(input: BookingInput): Promise<BookingReceipt> {
  if (!usesAtomicBookings()) changed();
  const args = await prepare(input).catch(changed);
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const db = supabaseAdmin as unknown as BookingDatabase;
  const submit = async () =>
    db
      .rpc("commit_publication_booking_v1", args)
      .abortSignal(AbortSignal.timeout(10000))
      .retry(false);
  const result = await submit().catch(unconfirmed);
  if (result?.error !== null || result.status !== 200) {
    if (isPublicationHold(result)) throw new Error("publication_in_flight");
    if (refusedBookingWrite(result)) changed();
    unconfirmed();
  }
  const parsed = receipt.safeParse(result.data);
  if (!parsed.success) unconfirmed();
  const ack = parsed.data;
  const cancel = args.action === "cancel";
  if (
    ack.rev !== args.expected + 1 ||
    ack.user_id !== args.owner_id ||
    ack.project_id !== args.project ||
    ack.asset_id !== args.article ||
    (!cancel && ack.attempts !== 0) ||
    ack.status !== (cancel ? "cancelled" : "pending") ||
    (cancel ? ack.id !== args.prior_id : ack.id === args.prior_id) ||
    instantKey(ack.publish_at) !== instantKey((cancel ? args.prior_at : args.requested) ?? "")
  )
    unconfirmed();
  return ack;
}
