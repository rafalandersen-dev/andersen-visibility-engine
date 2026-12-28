/**
 * Scheduled-publish runner. Invoked every 5 minutes by the pg_cron job
 * 'scheduled-publish-run' through /api/publish/run-scheduled.
 *
 * Claim semantics live in Postgres (`claim_scheduled_publishes`, FOR UPDATE
 * SKIP LOCKED), so overlapping ticks can never hand the same row to two
 * runners. This module owns what happens after a row is claimed:
 *
 *   success            → row 'published', asset marked live in the workspace
 *   known failure      → row back to 'pending' for another attempt, until
 *                        max attempts, then 'failed'
 *   permanent failure  → row 'failed' immediately (retrying cannot help)
 *
 * A row left in 'publishing' means this process died mid-flight. Those are
 * NEVER republished — see reap_stale_scheduled_publishes in the migration.
 */
import { z } from "zod";
import { isPublishPreflightCapacityError } from "./publish-outcome";
import {
  publishAssetServerSide,
  recordScheduledPublishFailure,
  isPermanentPublishError,
} from "./publish.server";

/** Attempts after which a repeatedly-failing row is parked for good. */
export const MAX_PUBLISH_ATTEMPTS = 3;

// Database timestamps are also claim tokens. Keep the full original spelling
// for .match(), including the provider's offset and up to six fractional digits.
const queueTime = z
  .string()
  .datetime({ offset: true })
  .refine(
    (value) =>
      Number.isFinite(Date.parse(value)) &&
      /T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/.test(value),
  );
const scopeId = z.string().refine((id) => id.trim().length > 0 && id === id.trim());
function dueAtClaim({ publish_at, claimed_at }: { publish_at: string; claimed_at: string }) {
  const delta = Date.parse(publish_at) - Date.parse(claimed_at);
  if (delta !== 0) return delta < 0;
  // JS dates truncate PostgreSQL's last three fractional digits.
  const micros = (stamp: string) => (/\.(\d+)/.exec(stamp)?.[1] ?? "").padEnd(6, "0");
  return micros(publish_at) <= micros(claimed_at);
}
const scheduledRow = z
  .object({
    id: z.string().uuid(),
    user_id: z.string().uuid(),
    project_id: scopeId,
    asset_id: scopeId,
    status: z.literal("publishing"),
    claimed_at: queueTime,
    publish_at: queueTime,
    attempts: z.number().int().min(1).max(MAX_PUBLISH_ATTEMPTS),
    preflight_attempts: z.number().int().min(0).max(12).optional(),
    preflight_started_at: queueTime.nullable().optional(),
  })
  .refine(dueAtClaim);
type ScheduledRow = z.infer<typeof scheduledRow>;

// Check the entire reply before any connector starts. Even a malformed second
// copy casts doubt on the first. The active index is unique on asset_id and the
// fair claim RPC can hand out at most two rows per owner.
function validateClaims(data: unknown[]): Array<ScheduledRow | null> {
  const byId = new Map<string, number>(),
    byAsset = new Map<string, number>(),
    byOwner = new Map<string, number>();
  const count = (counts: Map<string, number>, key: unknown) => {
    if (typeof key === "string") counts.set(key, (counts.get(key) ?? 0) + 1);
  };
  for (const raw of data) {
    if (!raw || typeof raw !== "object") continue;
    const obj = raw as Record<string, unknown>;
    count(byId, typeof obj.id === "string" ? obj.id.toLowerCase() : undefined);
    count(byAsset, obj.asset_id);
    count(byOwner, typeof obj.user_id === "string" ? obj.user_id.toLowerCase() : undefined);
  }
  return data.map((raw) => {
    const parsed = scheduledRow.safeParse(raw);
    if (!parsed.success) return null;
    const row = parsed.data;
    if (
      byId.get(row.id.toLowerCase()) !== 1 ||
      byAsset.get(row.asset_id) !== 1 ||
      (byOwner.get(row.user_id.toLowerCase()) ?? 0) > 2
    )
      return null;
    return row;
  });
}

function preflightRetryAt(attempt: number): string {
  return new Date(Date.now() + Math.min(60, 2 ** Math.min(attempt - 1, 6)) * 60000).toISOString();
}

export interface RunSummary {
  claimed: number;
  published: number;
  retrying: number;
  failed: number;
  reaped: number;
  recordingFailed: number;
}

/**
 * PostgREST returns a BUILDER, not a Promise. It is awaitable (thenable) but has
 * no .catch/.finally, so typing it as Promise invites `rpc(...).catch(...)` —
 * which compiles and then throws a TypeError at runtime. Declaring PromiseLike
 * makes that mistake a type error instead of a production incident.
 */
type AdminClient = {
  rpc: (
    fn: string,
    args?: Record<string, unknown>,
  ) => PromiseLike<{ data: unknown; error: { message: string } | null }>;
  from: (table: string) => {
    update: (row: Record<string, unknown>) => {
      match: (fields: Record<string, string>) => {
        select: (
          columns: string,
        ) => PromiseLike<{ error: { message: string } | null; data: unknown }>;
      };
    };
  };
};

async function adminClient(): Promise<AdminClient> {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  // supabaseAdmin is a Proxy — call rpc/from as METHODS, never detach them.
  return supabaseAdmin as unknown as AdminClient;
}

type QueueOutcome = "published" | "failed" | "pending" | "review_required";
async function setRow(
  admin: AdminClient,
  row: ScheduledRow,
  patch: Record<string, unknown> & { status: QueueOutcome },
): Promise<QueueOutcome | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const update = admin
      .from("scheduled_publishes")
      .update({ ...patch, updated_at: new Date().toISOString() })
      .match({
        id: row.id,
        user_id: row.user_id,
        project_id: row.project_id,
        asset_id: row.asset_id,
        status: "publishing",
        claimed_at: row.claimed_at,
        publish_at: row.publish_at,
      })
      .select("id,status");
    const { error, data } = await Promise.race([
      update,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("queue_recording_timeout")), 10_000);
      }),
    ]);
    if (error !== null || !Array.isArray(data) || data.length !== 1 || data[0]?.id !== row.id)
      return null;
    // The approval trigger can park a retry if approval changed in the meantime.
    // Keep that hold intact and never advertise a retry that was not saved.
    if (patch.status === "pending" && data[0].status === "review_required")
      return "review_required";
    return data[0].status === patch.status ? patch.status : null;
  } catch {
    console.error("[publish-cron] queue outcome could not be recorded", { id: row.id });
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Claim and process one batch of due publishes.
 * Errors on individual rows never abort the batch.
 */
export async function runScheduledPublishes(
  batchSize = 20,
): Promise<RunSummary & { heartbeatRecorded: boolean }> {
  const admin = await adminClient();

  // The legacy RPC parks interrupted sends atomically but reports only owner,
  // asset and error. It cannot identify a replacement booking. Leave the editor
  // untouched and include each parked row in the reconciliation count.
  const cleanup = await admin.rpc("reap_stale_scheduled_publishes");
  if (cleanup?.error !== null || !Array.isArray(cleanup.data))
    throw new Error("scheduled_cleanup_unconfirmed");
  const reaped = cleanup.data.length;

  // The database also caps claims at twenty. An oversized or unacknowledged
  // reply is ambiguous. Never retry a claim or treat it as an empty queue.
  const limit = Math.max(1, Math.min(20, Number.isFinite(batchSize) ? Math.floor(batchSize) : 20));
  const result = await admin.rpc("claim_scheduled_publishes", {
    batch_size: limit,
    max_attempts: MAX_PUBLISH_ATTEMPTS,
  });
  if (result?.error !== null || !Array.isArray(result.data) || result.data.length > limit)
    throw new Error("claim_failed");
  const rows = validateClaims(result.data);
  const summary: RunSummary = {
    claimed: rows.length,
    published: 0,
    retrying: 0,
    failed: 0,
    reaped,
    recordingFailed: reaped,
  };

  await Promise.all(
    rows.map(async (row) => {
      if (!row) {
        summary.recordingFailed++;
        return;
      }
      const delivery = {};
      try {
        const result = await publishAssetServerSide(row.user_id, row.asset_id, {
          actor: { actorId: row.user_id, initiator: "scheduler" },
          projectId: row.project_id,
          queueId: row.id,
          publishAt: row.publish_at,
          claimedAt: row.claimed_at,
          delivery,
        });
        const recorded = await setRow(admin, row, {
          status: "published",
          published_at: result.publishedAt,
          last_error: null,
        });
        if (!recorded) {
          summary.recordingFailed += 1;
          return; // A completed send must never enter the failure/retry handler.
        }
        summary.published += 1;
        console.info("[publish-cron] published", {
          rowId: row.id,
          platform: result.platform,
          attempts: row.attempts,
        });
      } catch (e) {
        const message = e instanceof Error ? e.message : "Publishing failed.";
        // Duck-typed rather than instanceof: PublishNotPossibleError (cannot
        // publish), PublishRecordingFailedError (published but unrecorded) and an
        // ambiguous PublishTransportError are all non-retryable, and instanceof is
        // fragile across module instances.
        const permanent = isPermanentPublishError(e);
        // attempts was already incremented by the claim.
        // An earlier attempt may already be live. The database review trigger
        // preserves the slot on the matching project and prevents automatic retry.
        // Do not run the terminal failure patch, which clears the owner's intent.
        if (
          permanent &&
          e &&
          typeof e === "object" &&
          (e as { publicationHold?: unknown }).publicationHold === true
        ) {
          const recorded = await setRow(admin, row, {
            status: "review_required",
            retry_after: null,
          });
          if (recorded) summary.failed += 1;
          else summary.recordingFailed += 1;
          return;
        }
        const capacity = !permanent && isPublishPreflightCapacityError(e);
        const preflightAttempts = (row.preflight_attempts ?? 0) + 1;
        const firstPreflight = row.preflight_started_at ?? new Date().toISOString();
        const preflightAge = Date.now() - Date.parse(firstPreflight);
        const exhausted = capacity
          ? preflightAttempts >= 12 ||
            !Number.isFinite(preflightAge) ||
            preflightAge >= 24 * 60 * 60 * 1000
          : row.attempts >= MAX_PUBLISH_ATTEMPTS;
        const preflightPatch = capacity
          ? {
              preflight_attempts: Math.min(preflightAttempts, 12),
              preflight_started_at: firstPreflight,
              retry_after: preflightRetryAt(preflightAttempts),
            }
          : {};

        const terminal = permanent || exhausted;
        const recorded = await setRow(
          admin,
          row,
          terminal
            ? { status: "failed", last_error: message, ...preflightPatch, retry_after: null }
            : {
                status: "pending",
                last_error: message,
                ...preflightPatch,
                // A preflight deferral did not spend a connector attempt.
                ...(capacity ? { attempts: Math.max(0, row.attempts - 1) } : {}),
              },
        );
        if (!recorded) {
          summary.recordingFailed++;
          return;
        }
        if (recorded === "review_required") {
          summary.failed++;
          return; // The database has already preserved the date on the workspace mirror.
        }
        if (terminal) summary.failed++;
        else summary.retrying++;
        // Only update the workspace after confirming that this exact claim won.
        const sourceHold = Boolean(
          e && typeof e === "object" && (e as { sourceHold?: unknown }).sourceHold === true,
        );
        try {
          await recordScheduledPublishFailure(
            row.user_id,
            row.asset_id,
            message,
            terminal,
            sourceHold,
            row.project_id,
            { queueId: row.id, publishAt: row.publish_at, delivery },
          );
        } catch {
          summary.recordingFailed++;
          console.error("[publish-cron] could not record failure on asset", { rowId: row.id });
        }
        console.error("[publish-cron] publish failed", {
          rowId: row.id,
          permanent,
          exhausted,
          attempts: row.attempts,
        });
      }
    }),
  );

  // Heartbeat last: a dead cron and an empty queue are otherwise
  // indistinguishable — both look like "nothing happened" — while a user's
  // article silently never goes live and the UI still says Scheduled.
  //
  // try/catch, NOT .catch(): rpc() returns a PostgREST builder, which is a
  // thenable but not a real Promise, so calling .catch() on it throws a
  // TypeError that took the whole run down and produced a 500 with no
  // heartbeat — the exact blind spot this heartbeat exists to remove.
  let heartbeatRecorded = false;
  let heartbeatTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    const response = await Promise.race([
      admin.rpc("record_cron_heartbeat", {
        job: "scheduled-publish-run",
        summary: summary as unknown as Record<string, unknown>,
      }),
      new Promise<never>((_, reject) => {
        heartbeatTimer = setTimeout(() => reject(new Error("heartbeat_timeout")), 10_000);
      }),
    ]);
    if (response?.error !== null) throw new Error("heartbeat_unconfirmed");
    heartbeatRecorded = true;
  } catch {
    console.error("[publish-cron] heartbeat could not be confirmed");
  } finally {
    clearTimeout(heartbeatTimer);
  }

  return { ...summary, heartbeatRecorded };
}

/** Age of the last successful runner tick, in seconds. null when it never ran. */
export async function scheduledPublishRunnerAgeSeconds(): Promise<number | null> {
  const admin = await adminClient();
  const { data, error } = await admin.rpc("cron_heartbeat_age_seconds", {
    job: "scheduled-publish-run",
  });
  if (error) return null;
  return typeof data === "number" ? data : null;
}
