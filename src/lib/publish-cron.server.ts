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
import { isPublishPreflightCapacityError } from "./publish-outcome";
import {
  publishAssetServerSide,
  recordScheduledPublishFailure,
  isPermanentPublishError,
} from "./publish.server";

/** Attempts after which a repeatedly-failing row is parked for good. */
export const MAX_PUBLISH_ATTEMPTS = 3;

interface ScheduledRow {
  id: string;
  user_id: string;
  project_id: string;
  asset_id: string;
  approved_version_hash?: string | null;
  approved_dispatch?: { isUpdate: boolean } | null;
  claimed_at?: string | null;
  attempts: number;
  preflight_attempts?: number;
  preflight_started_at?: string | null;
}

function preflightRetryAt(attempt: number): string {
  return new Date(Date.now() + Math.min(60, 2 ** Math.min(attempt - 1, 6)) * 60000).toISOString();
}

export interface RunSummary {
  claimed: number;
  published: number;
  alreadyLive: number;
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
      eq: (
        col: string,
        val: string,
      ) => PromiseLike<{ error: { message: string } | null; data?: unknown }>;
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

async function setRow(
  admin: AdminClient,
  id: string,
  patch: Record<string, unknown>,
  claim?: ScheduledRow,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // Never resurrect a stale reviewed/skipped claim after a reap or replacement.
    if (claim && !claim.claimed_at) return false;
    const update = admin
      .from("scheduled_publishes")
      .update({ ...patch, updated_at: new Date().toISOString() });
    const { error, data } = await Promise.race([
      claim
        ? update.match({ id, status: "publishing", claimed_at: claim.claimed_at! }).select("id")
        : update.eq("id", id),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("queue_recording_timeout")), 10_000);
      }),
    ]);
    if (error) throw new Error(error.message);
    return !claim || (Array.isArray(data) && data.length === 1 && data[0]?.id === id);
  } catch {
    console.error("[publish-cron] queue outcome could not be recorded", { id });
    return false;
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

  // Park anything a dead run left claimed, before taking new work — and tell each
  // asset about it. The reaper used to go terminal in silence, so the editor kept
  // promising "Goes live Tuesday 09:00" for a publish that had been abandoned.
  const { data: reapedData, error: reapError } = await admin.rpc("reap_stale_scheduled_publishes");
  if (reapError) console.error("[publish-cron] reap failed", reapError.message);
  const reapedRows = Array.isArray(reapedData)
    ? (reapedData as Array<{ user_id: string; asset_id: string; last_error: string }>)
    : [];
  for (const r of reapedRows) {
    // One bad row must not abort the batch, and the queue row is already parked.
    await recordScheduledPublishFailure(r.user_id, r.asset_id, r.last_error, true).catch((err) =>
      console.error("[publish-cron] could not record reaped failure on asset", {
        assetId: r.asset_id,
        message: err instanceof Error ? err.message : "error",
      }),
    );
  }
  const reaped = reapedRows.length;

  const { data, error } = await admin.rpc("claim_scheduled_publishes", {
    // Every claimed row starts immediately below. The bounded concurrent batch
    // shares the request window instead of multiplying the source-check deadline
    // by twenty through serial processing. Never claim more than twenty rows.
    batch_size: Math.max(1, Math.min(20, Number.isFinite(batchSize) ? Math.floor(batchSize) : 20)),
    max_attempts: MAX_PUBLISH_ATTEMPTS,
  });
  if (error) {
    console.error("[publish-cron] claim failed", error.message);
    throw new Error("claim_failed");
  }

  const rows = Array.isArray(data) ? (data as ScheduledRow[]) : [];
  const summary: RunSummary = {
    claimed: rows.length,
    published: 0,
    alreadyLive: 0,
    retrying: 0,
    failed: 0,
    reaped,
    recordingFailed: 0,
  };

  await Promise.all(
    rows.map(async (row) => {
      try {
        const result = await publishAssetServerSide(row.user_id, row.asset_id, {
          actor: { actorId: row.user_id, initiator: "scheduler" },
          projectId: row.project_id,
          queueId: row.id,
          approvedVersionHash: row.approved_version_hash ?? null,
          approvedUpdate: row.approved_dispatch?.isUpdate ?? null,
        });
        if ("alreadyLive" in result) {
          if (
            await setRow(
              admin,
              row.id,
              { status: "cancelled", retry_after: null, last_error: null },
              row,
            )
          )
            summary.alreadyLive++;
          else summary.recordingFailed++;
          return;
        }
        const recorded = await setRow(admin, row.id, {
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
          const recorded = await setRow(
            admin,
            row.id,
            {
              status: "review_required",
              retry_after: null,
            },
            row,
          );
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

        // Record on the asset on EVERY attempt, not only the last one. A user
        // whose credentials were rotated should see why nothing published now,
        // not after the third silent retry.
        const terminal = permanent || exhausted;
        const sourceHold = Boolean(
          e && typeof e === "object" && (e as { sourceHold?: unknown }).sourceHold === true,
        );
        await recordScheduledPublishFailure(
          row.user_id,
          row.asset_id,
          message,
          terminal,
          sourceHold,
          row.project_id,
        ).catch((err) =>
          console.error("[publish-cron] could not record failure on asset", {
            rowId: row.id,
            message: err instanceof Error ? err.message : "error",
          }),
        );

        if (terminal) {
          const recorded = await setRow(admin, row.id, {
            status: "failed",
            last_error: message,
            ...preflightPatch,
            retry_after: null,
          });
          if (recorded) summary.failed += 1;
          else summary.recordingFailed += 1;
        } else {
          // Retryable means the connector PROVED nothing was created on the site,
          // so another attempt cannot produce a duplicate.
          const recorded = await setRow(admin, row.id, {
            status: "pending",
            last_error: message,
            // Preflight consumes its own bounded retry budget, without spending a
            // connector attempt. Exponential cooldown preserves other owners' turns.
            ...preflightPatch,
            ...(capacity ? { attempts: Math.max(0, row.attempts - 1) } : {}),
          });
          if (recorded) summary.retrying += 1;
          else summary.recordingFailed += 1;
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
    if (!response || response.error) throw new Error("heartbeat_unconfirmed");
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
