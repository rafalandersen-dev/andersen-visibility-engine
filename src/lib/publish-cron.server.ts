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
import { claimAtOrAfterSlot } from "./schedule-instant";
import { isPublishPreflightCapacityError } from "./publish-outcome";
import {
  type FailureTarget,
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
  publish_at: string;
  status: string;
  claimed_at: string;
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
} & ScheduledOutcomeWriter;

async function adminClient(): Promise<AdminClient> {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  // supabaseAdmin is a Proxy — call rpc/from as METHODS, never detach them.
  return supabaseAdmin as unknown as AdminClient;
}

type ScheduledOutcomeFilter = {
  eq(column: string, value: string | number): ScheduledOutcomeFilter;
  select(columns: "id,status"): PromiseLike<{ data: unknown; error: unknown }>;
};
type ScheduledOutcomeWriter = {
  from(table: "scheduled_publishes"): {
    update(patch: Record<string, unknown>): ScheduledOutcomeFilter;
  };
};

function validClaim(row: ScheduledRow): boolean {
  const keys = [row.id, row.user_id, row.project_id, row.asset_id, row.publish_at, row.claimed_at];
  return (
    keys.every((value) => typeof value === "string" && value.trim().length > 0) &&
    row.status === "publishing" &&
    Number.isSafeInteger(row.attempts) &&
    row.attempts >= 1 &&
    row.attempts <= MAX_PUBLISH_ATTEMPTS
  );
}

async function setRow(
  admin: ScheduledOutcomeWriter,
  row: ScheduledRow,
  patch: Record<string, unknown>,
  recordedAt = new Date().toISOString(),
): Promise<boolean | "held"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (!validClaim(row)) return false;
    // Keep the database's full timestamp precision, including a sub-millisecond reclaim.
    const write = admin
      .from("scheduled_publishes")
      .update({ ...patch, updated_at: recordedAt })
      .eq("id", row.id)
      .eq("user_id", row.user_id)
      .eq("project_id", row.project_id)
      .eq("asset_id", row.asset_id)
      .eq("publish_at", row.publish_at)
      .eq("status", "publishing")
      .eq("claimed_at", row.claimed_at)
      .eq("attempts", row.attempts)
      .select("id,status");
    const result: unknown = await Promise.race([
      Promise.resolve(write),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("queue_recording_timeout")), 10_000);
      }),
    ]);
    if (
      typeof result !== "object" ||
      result === null ||
      !("error" in result) ||
      !("data" in result)
    ) {
      return false;
    }
    if (result.error !== null || !Array.isArray(result.data) || result.data.length !== 1)
      return false;
    const saved: unknown = result.data[0];
    if (
      typeof saved !== "object" ||
      saved === null ||
      !("id" in saved) ||
      saved.id !== row.id ||
      !("status" in saved)
    )
      return false;
    // The approval trigger can park a retry. Report what actually happened.
    if (patch.status === "pending" && saved.status === "review_required") return "held";
    return saved.status === patch.status;
  } catch {
    console.error("[publish-cron] queue outcome could not be recorded", { id: row.id });
    return false;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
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

  // Cleanup parks interrupted claims but returns no project, booking ID or
  // time. Keep existing approvals and replacement bookings intact. Report
  // every parked row for reconciliation rather than guessing which one fired.
  const cleanup = await admin.rpc("reap_stale_scheduled_publishes");
  if (cleanup?.error !== null || !Array.isArray(cleanup.data))
    throw new Error("scheduled_cleanup_unconfirmed");
  const reaped = cleanup.data.length;

  const limit = Math.max(1, Math.min(20, Number.isFinite(batchSize) ? Math.floor(batchSize) : 20));
  const { data, error } = await admin.rpc("claim_scheduled_publishes", {
    // Every claimed row starts immediately below. The bounded concurrent batch
    // shares the request window instead of multiplying the source-check deadline
    // by twenty through serial processing. Never claim more than twenty rows.
    batch_size: limit,
    max_attempts: MAX_PUBLISH_ATTEMPTS,
  });
  if (error !== null || !Array.isArray(data) || data.length > limit)
    throw new Error("claim_failed");

  const rows = data as ScheduledRow[];
  // The active index permits one booking per article. Inspect the entire
  // bounded reply first so even a malformed duplicate invalidates both rows.
  const ids = rows.map((row) => (typeof row?.id === "string" ? row.id.toLowerCase() : undefined));
  const summary: RunSummary = {
    claimed: rows.length,
    published: 0,
    retrying: 0,
    failed: 0,
    reaped,
    recordingFailed: reaped,
  };

  await Promise.all(
    rows.map(async (row, index) => {
      if (
        !row ||
        !validClaim(row) ||
        !ids[index] ||
        !row.user_id ||
        !row.project_id ||
        !row.asset_id ||
        !claimAtOrAfterSlot(row.publish_at, row.claimed_at) ||
        ids.indexOf(ids[index]) !== ids.lastIndexOf(ids[index]) ||
        rows.some((other, j) => j !== index && other?.asset_id === row.asset_id)
      ) {
        summary.recordingFailed += 1;
        return;
      }
      const failureTarget: FailureTarget = {};
      try {
        const result = await publishAssetServerSide(row.user_id, row.asset_id, {
          actor: { actorId: row.user_id, initiator: "scheduler" },
          projectId: row.project_id,
          queueId: row.id,
          publishAt: row.publish_at,
          claimedAt: row.claimed_at,
          failureTarget,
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
        if (
          permanent &&
          e &&
          typeof e === "object" &&
          (e as { bookingUnconfirmed?: unknown }).bookingUnconfirmed === true
        ) {
          // This claim cannot authorize any write to the current article.
          // Never turn a mismatched booking into a retry or a success.
          const parked = await setRow(admin, row, {
            status: "failed",
            last_error: message,
            retry_after: null,
          });
          summary.recordingFailed += 1;
          if (parked) summary.failed += 1;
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
        // Only a confirmed claim owner can write the corresponding failure note.
        const recordedAt = new Date().toISOString();
        const recorded = await setRow(
          admin,
          row,
          terminal
            ? { status: "failed", last_error: message, ...preflightPatch, retry_after: null }
            : {
                status: "pending",
                last_error: message,
                ...preflightPatch,
                ...(capacity ? { attempts: Math.max(0, row.attempts - 1) } : {}),
              },
          recordedAt,
        );
        if (recorded === true) {
          if (terminal) summary.failed += 1;
          else summary.retrying += 1;
          try {
            await recordScheduledPublishFailure(
              row.user_id,
              row.asset_id,
              message,
              terminal,
              sourceHold,
              row.project_id,
              { queueId: row.id, publishAt: row.publish_at },
              { recordedAt, matches: failureTarget.matches },
            );
          } catch {
            summary.recordingFailed += 1;
            console.error("[publish-cron] failure note could not be recorded", { id: row.id });
          }
        } else if (recorded === "held") {
          // The approval trigger has already written a review note.
          summary.failed += 1;
        } else {
          summary.recordingFailed += 1;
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
