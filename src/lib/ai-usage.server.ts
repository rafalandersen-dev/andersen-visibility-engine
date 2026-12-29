/**
 * AI spend metering.
 *
 * The plan limits have been advertised on the pricing page since launch and
 * enforced in exactly zero places: `monthlyContentGenerations`,
 * `monthlyMiloScores` and their siblings had no call sites at all. Until now the
 * only thing limiting AI spend was how many clicks it took a user to generate
 * something — which is precisely the friction the redesign is removing, so this
 * has to land before generation gets easier.
 *
 * Enforced at the single chokepoint every AI server function passes through,
 * downstream of `requireSupabaseAuth` (so the user is known and verified) and
 * upstream of the model call (so a refusal costs nothing). Every other candidate
 * fails: a disabled button is a button, the client store is browser memory, the
 * in-flight `once()` guard is a per-tab Set that dies on reload, and a Postgres
 * trigger would fire after the money was already spent.
 *
 * The claim is atomic in Postgres. Read-decide-write in three steps would let
 * two tabs both pass the check at the cap boundary.
 *
 * Plans resolve from server-owned entitlements. AI_METERING_ENFORCED controls
 * interactive quota enforcement, not whether an unrecorded call is allowed:
 * every claim must return a valid confirmation before costly work starts.
 * Background callers can require enforcement even during a record-only beta.
 * This counter is not yet a monetary budget or a delivered-result allowance.
 */
import { PLAN_LIMITS, type PlanId, type PlanLimits } from "./billing";
import type { EntitledPlanResult } from "./entitlements.server";

/** Which advertised limit a given AI call draws from. */
export type UsageBucket =
  | "contentGeneration"
  | "improveDraft"
  | "miloScore"
  | "audit"
  | "authority"
  | "gscImport"
  | "imageGeneration"
  | "linkVerify"
  | "aiCredits";

const BUCKET_LIMIT: Record<UsageBucket, keyof PlanLimits> = {
  contentGeneration: "monthlyContentGenerations",
  improveDraft: "monthlyImproveDrafts",
  miloScore: "monthlyMiloScores",
  audit: "monthlyAudits",
  authority: "monthlyAuthorityGenerations",
  gscImport: "monthlyGscImports",
  imageGeneration: "monthlyImageGenerations",
  linkVerify: "monthlyLinkVerifications",
  aiCredits: "monthlyAiCredits",
};

/**
 * Owners get a raised ceiling, never an absent one.
 *
 * `canUseFeature` starts with `if (opts.isOwner) return true`, and copying that
 * precedent here would mean the account with five projects and the MCP connector
 * attached is the one account that can never hit a wall — while a gateway 402
 * from its spend would stop AI for every paying customer at once.
 */
export const OWNER_MULTIPLIER = 10;

/** Calendar month in UTC. Stable across timezones and trivially human-readable. */
export function usagePeriod(now = new Date()): string {
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
}

/** -1 means unlimited: still recorded, so spend stays visible. */
export function capFor(plan: PlanId, bucket: UsageBucket, isOwner = false): number {
  const limits = PLAN_LIMITS[plan];
  const raw = limits?.[BUCKET_LIMIT[bucket]];
  const cap = typeof raw === "number" ? raw : 0;
  if (cap < 0) return -1;
  return isOwner ? cap * OWNER_MULTIPLIER : cap;
}

export function usageLimitEnforced(background?: boolean) {
  return background === true || (process.env.AI_METERING_ENFORCED ?? "").trim() === "true";
}

export class UsageLimitError extends Error {
  readonly code = "usage_limit";
  constructor(
    readonly bucket: UsageBucket,
    readonly used: number,
    readonly cap: number,
    message: string,
  ) {
    super(message);
    this.name = "UsageLimitError";
  }
}

const FRIENDLY: Record<UsageBucket, string> = {
  contentGeneration: "content generations",
  improveDraft: "draft improvements",
  miloScore: "Milo Score runs",
  audit: "site audits",
  authority: "authority analyses",
  imageGeneration: "image generations",
  linkVerify: "link verifications",
  gscImport: "Search Console imports",
  aiCredits: "AI credits",
};

type Claim = { used: number; cap: number; allowed: boolean };

export class UsageUnavailableError extends Error {
  readonly code = "usage_unavailable";
  constructor(readonly bucket: UsageBucket) {
    super(
      "Milo cannot verify your AI usage right now. AI work is paused; please try again later. You can still read and edit your content.",
    );
    this.name = "UsageUnavailableError";
  }
}

const MAX_USAGE = 2_147_483_647;
export const AI_USAGE_LOOKUP_TIMEOUT_MS = 10_000;

/** A late entitlement read must not claim quota, and a late quota claim must
 * not start a provider after the caller has already received an error. A claim
 * may still commit in Postgres; that uncertain usage is not assumed refunded.
 */
async function boundedUsageLookup<T>(bucket: UsageBucket, work: PromiseLike<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new UsageUnavailableError(bucket)),
          AI_USAGE_LOOKUP_TIMEOUT_MS,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function validUsed(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_USAGE;
}

function unavailable(bucket: UsageBucket, reason: string): never {
  // Log a bounded reason, never provider responses, credentials or user data.
  console.error("[ai-usage] work paused", { bucket, reason });
  throw new UsageUnavailableError(bucket);
}

function confirmedClaim(data: unknown, cap: number, units: number): Claim | undefined {
  if (!Array.isArray(data) || data.length !== 1) return undefined;
  const row = data[0] as Partial<Claim> | null;
  if (!row || !validUsed(row.used) || row.cap !== cap || typeof row.allowed !== "boolean")
    return undefined;
  if (row.allowed && (row.used < units || (cap >= 0 && row.used > cap))) return undefined;
  if (!row.allowed && (cap < 0 || row.used + units <= cap)) return undefined;
  return row as Claim;
}

/**
 * Claim `units` from a bucket, or throw. Returns the post-claim usage so a
 * caller can surface "3 of 10 used" without a second query.
 */
export async function claimAiUsage(args: {
  userId: string;
  bucket: UsageBucket;
  units?: number;
  now?: Date;
  /** Server-only background work must enforce quotas even in record-only beta. */
  enforceLimit?: boolean;
  /** Test seams; production resolves both server-side. */
  planOverride?: PlanId;
  isOwnerOverride?: boolean;
  /** Server-minted generation receipt; never accepted from browser input. */
  generationReceipt?: {
    id: string;
    operation: "generateContentCore" | "generateContentAssetFn" | "generateArticleImageCore";
    nativeAttemptId?: string;
  };
}): Promise<Claim> {
  const { userId, bucket } = args;
  const units = args.units ?? 1;
  if (!Number.isInteger(units) || units <= 0 || units > MAX_USAGE) {
    throw new RangeError("AI usage units must be a positive PostgreSQL integer.");
  }
  const receipt = args.generationReceipt;
  if (receipt && (units !== 1 || !["contentGeneration", "imageGeneration"].includes(bucket))) {
    throw new RangeError("Generation receipts require one content or image generation.");
  }
  // Entitlements and owner roles are resolved server-side, never from a workspace blob.
  const [plan, isOwner] = await boundedUsageLookup(
    bucket,
    Promise.all([
      args.planOverride !== undefined ? Promise.resolve(args.planOverride) : resolvePlan(userId),
      args.isOwnerOverride !== undefined
        ? Promise.resolve(args.isOwnerOverride)
        : resolveOwner(userId),
    ]),
  );
  const realCap = capFor(plan, bucket, isOwner);
  // Record-only mode may exceed the plan cap, but still requires a confirmed claim.
  const enforcing = usageLimitEnforced(args.enforceLimit);
  const cap = enforcing ? realCap : -1;

  let response: { data: unknown; error: { message: string } | null };
  try {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    // Proxy — call rpc as a METHOD. PostgREST returns a builder, not a Promise,
    // so this is awaited rather than .catch()-ed.
    const admin = supabaseAdmin as unknown as {
      rpc: (
        fn: string,
        params: Record<string, unknown>,
      ) => PromiseLike<{ data: unknown; error: { message: string } | null }>;
    };

    response = await boundedUsageLookup(
      bucket,
      admin.rpc(receipt ? "claim_generation_usage" : "claim_ai_usage", {
        p_user: userId,
        p_period: usagePeriod(args.now),
        p_bucket: bucket,
        p_cap: cap,
        ...(receipt
          ? {
              p_id: receipt.id,
              p_operation: receipt.operation,
              p_native_attempt: receipt.nativeAttemptId ?? null,
            }
          : { p_units: units }),
      }),
    );
  } catch {
    return unavailable(bucket, "claim_transport_failed");
  }
  if (!response || response.error) return unavailable(bucket, "claim_failed");
  if (receipt) {
    const row = Array.isArray(response.data) ? response.data[0] : null;
    if (
      !row ||
      row.receipt_id !== receipt.id ||
      row.claim_status !== (row.allowed === true ? "reserved" : "denied")
    )
      return unavailable(bucket, "generation_claim_unconfirmed");
  }
  const row = confirmedClaim(response.data, cap, units);
  if (!row) return unavailable(bucket, "claim_unconfirmed");
  if (!row.allowed) {
    throw new UsageLimitError(
      bucket,
      row.used,
      realCap,
      `You have used all ${realCap} ${FRIENDLY[bucket]} on your plan this month. They reset on the 1st — or upgrade for more.`,
    );
  }
  return { ...row, cap: realCap };
}

/** Planning hint only. The atomic claim remains authoritative for each operation. */
export async function remainingAiUsage(args: {
  userId: string;
  bucket: UsageBucket;
  now?: Date;
}): Promise<number> {
  const [plan, isOwner] = await boundedUsageLookup(
    args.bucket,
    Promise.all([resolvePlan(args.userId), resolveOwner(args.userId)]),
  );
  const cap = capFor(plan, args.bucket, isOwner);
  if (cap < 0) return -1;
  let response: { data: { used?: unknown } | null; error: unknown };
  try {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    response = await boundedUsageLookup(
      args.bucket,
      supabaseAdmin
        .from("ai_usage")
        .select("used")
        .eq("user_id", args.userId)
        .eq("period", usagePeriod(args.now))
        .eq("bucket", args.bucket)
        .maybeSingle(),
    );
  } catch {
    return unavailable(args.bucket, "usage_read_transport_failed");
  }
  if (!response || response.error) return unavailable(args.bucket, "usage_read_failed");
  // Unlike a claim, an absent counter is valid: no successful use this month.
  const used = response.data === null ? 0 : response.data?.used;
  if (!validUsed(used)) return unavailable(args.bucket, "usage_read_invalid");
  return Math.max(0, cap - used);
}

export class ImageGenerationGateError extends Error {
  readonly code = "feature_gate";
  constructor(message: string) {
    super(message);
    this.name = "ImageGenerationGateError";
  }
}

/**
 * Hard plan gate for AI image generation — Pro/Agency only (owner decision
 * 2026-08-17). Unlike the metered buckets this is NOT behind
 * AI_METERING_ENFORCED: an image call is the most expensive single AI click in
 * the product, and the entitled plan resolves from the service-role-only
 * entitlements table, so this gate is trustworthy today. The owner bypass
 * follows the raised-ceiling philosophy above — the owner account keeps the
 * feature (batch tooling depends on it) while spend stays visible through the
 * recorded imageGeneration bucket.
 */
export async function assertImageGenerationAllowed(args: {
  userId: string;
  /** Test seams; production resolves both server-side. */
  planOverride?: PlanId;
  isOwnerOverride?: boolean;
}): Promise<void> {
  const [plan, isOwner] = await boundedUsageLookup(
    "imageGeneration",
    Promise.all([
      args.planOverride !== undefined
        ? Promise.resolve(args.planOverride)
        : resolvePlan(args.userId),
      args.isOwnerOverride !== undefined
        ? Promise.resolve(args.isOwnerOverride)
        : resolveOwner(args.userId),
    ]),
  );
  assertImagePlan(plan, isOwner);
}

export function assertImagePlan(plan: PlanId, isOwner: boolean) {
  if (isOwner) return;
  if (!PLAN_LIMITS[plan].imageGenerationEnabled) {
    throw new ImageGenerationGateError(
      "AI image generation is included in the Pro and Agency plans. Upgrade to generate images — or upload your own.",
    );
  }
}

/** Known access, a KNOWN plan restriction, or unconfirmed access (never a plan claim). */
export type AiEvaluationAccess = "allowed" | "restricted" | "unavailable";

export class AiEvaluationGateError extends Error {
  readonly code = "feature_gate";
  constructor(readonly access: Exclude<AiEvaluationAccess, "allowed">) {
    // Exact authored sentences: the client maps them to localized copy (ai-refusal-messages.ts).
    super(
      access === "restricted"
        ? "AI Evaluation is included in the Pro and Agency plans. Upgrade to run new comparisons — your saved evaluation history stays available."
        : "Milo cannot confirm AI Evaluation access right now. New comparisons are paused; please try again later. Your saved evaluation history stays available.",
    );
    this.name = "AiEvaluationGateError";
  }
}

/**
 * AI Evaluation access — Pro/Agency only (`PLAN_LIMITS.aiEvaluationEnabled`).
 * Fresh server-side plan and owner reads, each bounded on its own, so either
 * POSITIVE authority suffices: a known Pro/Agency plan OR a verified platform
 * owner is allowed even when the other read is unavailable. It is restricted
 * only when BOTH are known (lower plan, verified non-owner); any other
 * incomplete evidence is unavailable. Never throws.
 */
export async function resolveAiEvaluationAccess(args: {
  userId: string;
  bucket: UsageBucket;
}): Promise<AiEvaluationAccess> {
  try {
    const [plan, owner] = await Promise.all([
      boundedUsageLookup(args.bucket, resolvePlanResult(args.userId)).catch(
        (): EntitledPlanResult => ({ ok: false }),
      ),
      boundedUsageLookup(args.bucket, resolveOwnerResult(args.userId)).catch((): OwnerResult => ({
        ok: false,
      })),
    ]);
    if (owner.ok && owner.isOwner) return "allowed";
    if (plan.ok && PLAN_LIMITS[plan.planId]?.aiEvaluationEnabled === true) return "allowed";
    return plan.ok && owner.ok ? "restricted" : "unavailable";
  } catch {
    return "unavailable";
  }
}

/**
 * Hard gate for every AI Evaluation call, before its quota claim, monetary
 * reservation or provider call, so a downgrade stops the next call even
 * mid-comparison. The owner bypass covers this feature only; quota and the
 * monetary budget still apply downstream.
 */
export async function assertAiEvaluationAllowed(args: {
  userId: string;
  bucket: UsageBucket;
}): Promise<void> {
  const access = await resolveAiEvaluationAccess(args);
  if (access !== "allowed") throw new AiEvaluationGateError(access);
}

/** Plan read that PRESERVES lookup uncertainty (see resolveEntitledPlanResult). */
async function resolvePlanResult(userId: string): Promise<EntitledPlanResult> {
  try {
    const { resolveEntitledPlanResult } = await import("./entitlements.server");
    return await resolveEntitledPlanResult(userId);
  } catch {
    return { ok: false };
  }
}

/**
 * The caller's plan, from public.entitlements — a service-role-write-only
 * table. The old source (workspace_meta.subscription) was client-writable, so
 * a user could PATCH themselves onto the agency tier. Fails closed: no row,
 * non-paid status, lapsed period or a read error all resolve to freePreview.
 */
async function resolvePlan(userId: string): Promise<PlanId> {
  try {
    const { resolveEntitledPlan } = await import("./entitlements.server");
    return await resolveEntitledPlan(userId);
  } catch {
    // Unknown plan must not mean "unlimited".
    return "freePreview";
  }
}

/**
 * Owner role read that PRESERVES lookup uncertainty. The role comes only from
 * server-owned public.user_roles, keyed by the authenticated server `userId` —
 * never a caller/workspace-supplied flag. A successfully-read absent row is a
 * KNOWN non-owner (`{ ok: true, isOwner: false }`); a query error or thrown
 * exception is `{ ok: false }`. Callers that must not silently lower an owner to
 * a non-owner allowance (e.g. the native account cap) branch on `ok`.
 */
export type OwnerResult = { ok: true; isOwner: boolean } | { ok: false };

export async function resolveOwnerResult(userId: string): Promise<OwnerResult> {
  try {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const admin = supabaseAdmin as unknown as {
      from: (t: string) => {
        select: (c: string) => {
          eq: (
            c: string,
            v: string,
          ) => {
            eq: (
              c: string,
              v: string,
            ) => {
              maybeSingle: () => PromiseLike<{ data: unknown; error: unknown }>;
            };
          };
        };
      };
    };
    const { data, error } = await admin
      .from("user_roles")
      .select("role")
      .eq("user_id", userId)
      .eq("role", "owner")
      .maybeSingle();
    if (error) return { ok: false };
    if (data === null) return { ok: true, isOwner: false };
    if (
      typeof data !== "object" ||
      Array.isArray(data) ||
      !("role" in data) ||
      data.role !== "owner"
    )
      return { ok: false };
    return { ok: true, isOwner: true };
  } catch {
    return { ok: false };
  }
}

/** Owner role, from the table the client cannot write. Never trusts a caller.
 * Fail-closed for usage quotas: an uncertain read resolves to the non-owner
 * (lower) ceiling, so a transient failure can never raise a quota. */
async function resolveOwner(userId: string): Promise<boolean> {
  const result = await resolveOwnerResult(userId);
  return result.ok ? result.isOwner : false;
}
