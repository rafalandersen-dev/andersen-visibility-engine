// Private test bridge. Supabase serializes the request, while the only transport
// is an in-memory PGlite transaction. The synthetic user starts without a workspace.
import { PGlite } from "@electric-sql/pglite";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { readFileSync } from "node:fs";

const owner = "10000000-0000-4000-8000-000000000001";
const origin = "https://booking-adapter.invalid";
const migration = (name: string, from?: string, until?: string) => {
  const sql = readFileSync("supabase/migrations/" + name + ".sql", "utf8");
  const start = from ? sql.indexOf(from) : 0;
  const end = until ? sql.indexOf(until, start) : sql.length;
  if (start < 0 || end <= start) throw Error("Missing migration slice: " + name);
  return sql.slice(start, end);
};
const weekly = "20260910180000_weekly_executor";
const team = "20260911060000_project_team_approval_policy";
const knowledge = "20260911010000_output_knowledge_reviews";
const workspace = "20260726120000_workspace_entities";

async function install(db: PGlite) {
  await db.exec(`
    CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS; CREATE ROLE anon;
    CREATE SCHEMA auth; CREATE TABLE auth.users(id uuid PRIMARY KEY, deleted_at timestamptz, banned_until timestamptz);
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT NULL::uuid $$;
    SET TIME ZONE 'Asia/Kathmandu';
  `);
  for (const ddl of [
    migration("20260719120000_scheduled_publishes", "-- 1. The queue.", "-- 3. Cron shared secret"),
    migration(workspace, "CREATE TABLE public.workspace_entities", "-- Project cap"),
    migration("20260907190000_auto_scheduler_leases"),
    migration(
      "20260909160000_generation_result_recovery",
      "CREATE OR REPLACE FUNCTION public.apply_workspace_entity_batch",
    ),
    migration(
      workspace,
      "REVOKE ALL ON FUNCTION public.apply_workspace_entity_batch",
      "-- ---- One-time backfill",
    ),
    migration(
      "20260909200000_project_knowledge",
      "CREATE FUNCTION public.assert_knowledge_project",
      "CREATE FUNCTION public.read_project_knowledge",
    ),
    migration(
      "20260910150000_weekly_preparation",
      undefined,
      "CREATE FUNCTION public.begin_weekly_preparation_stage",
    ),
    migration("20260910170000_publication_approval"),
    migration(
      weekly,
      "CREATE FUNCTION public.arm_scheduler_publication",
      "-- One bounded account-scoped read",
    ),
    migration(
      weekly,
      "CREATE FUNCTION public.schedule_approved_publication",
      "-- Rollout preserves",
    ),
    migration(weekly, "ALTER TABLE public.scheduled_publishes DROP CONSTRAINT"),
    migration("20260910200000_publication_evidence"),
    migration(knowledge, undefined, "-- One account lock"),
    migration(
      knowledge,
      "CREATE FUNCTION public.invalidate_output_knowledge_review",
      "-- Evidence changes withdraw",
    ),
    migration("20260911020000_project_team_reads", undefined, "-- Called only inside"),
    migration(team, undefined, "CREATE FUNCTION public.invalidate_project_team_approvals"),
    migration(team, "CREATE FUNCTION public.read_publication_reviewed_images"),
    migration("20260911105000_scheduled_publish_fairness"),
    migration("20261228160000_publication_send_holds"),
  ])
    await db.exec(ddl);
  await db.exec("CREATE TEMP TABLE milo_atomic_fixture(marker boolean)");
  await db.exec(readFileSync("scripts/atomic-booking-lab.sql", "utf8"));
  await db.exec(readFileSync("scripts/atomic-booking-compatibility.sql", "utf8"));
  await db.exec(readFileSync("scripts/booking-transaction-api.sql", "utf8"));
  // Local stand-in for the server's scoped schedule read. No queue write grant.
  await db.exec(
    "GRANT SELECT (id,user_id,project_id,asset_id,publish_at,status,claimed_at) ON public.scheduled_publishes TO service_role",
  );
  await db.query("INSERT INTO auth.users(id) VALUES ($1)", [owner]);
}

// No request input enters a function name, named parameter or SQL type.
const parameters = [
  ["action", "text"],
  ["owner_id", "uuid"],
  ["project", "text"],
  ["article", "text"],
  ["expected", "bigint"],
  ["saved", "jsonb"],
  ["prior_id", "uuid"],
  ["prior_at", "timestamptz"],
  ["prior_state", "text"],
  ["requested", "timestamptz"],
  ["version_hash", "text"],
  ["destination", "text"],
  ["lease", "uuid"],
] as const;
const claimParameters = [
  ["p_user", "uuid"],
  ["p_project", "text"],
  ["p_asset", "text"],
  ["p_id", "uuid"],
  ["p_hash", "text"],
  ["p_snapshot", "jsonb"],
  ["p_queue_id", "uuid"],
  ["p_publish_at", "timestamptz"],
  ["p_claimed_at", "timestamptz"],
] as const;
const approvalParameters = [
  ["p_user", "uuid"],
  ["p_project", "text"],
  ["p_asset", "text"],
  ["p_hash", "text"],
] as const;
function rpcSpec(
  schema: string,
  name: string,
  fields: readonly (readonly [string, string])[],
  readOnly = false,
) {
  const args = fields.map(([key, type], i) => `${key} => $${i + 1}::${type}`).join(", ");
  return {
    schema,
    name,
    fields,
    readOnly,
    url: origin + "/rest/v1/rpc/" + name,
    sql: `SELECT ${schema}.${name}(${args}) AS receipt`,
  };
}
const endpoints = [
  rpcSpec("public", "commit_publication_booking_v1", parameters),
  rpcSpec("public", "begin_claimed_publication_v1", claimParameters),
  rpcSpec("public", "begin_publication_evidence", claimParameters.slice(0, 6)),
  rpcSpec("public", "finish_publication_evidence", [
    ["p_user", "uuid"],
    ["p_project", "text"],
    ["p_id", "uuid"],
    ["p_outcome", "text"],
    ["p_data", "jsonb"],
  ]),
  rpcSpec("public", "read_workspace_bundle", [["p_user_id", "uuid"]], true),
  rpcSpec("public", "read_publication_approval", approvalParameters, true),
  rpcSpec("public", "read_publication_reviewed_images", approvalParameters, true),
];
type Call = { name: string; args: Record<string, unknown> };

function refused(status: number, code: string, message: string) {
  return Response.json({ code, message, details: null, hint: null }, { status });
}
function databaseError(error: unknown) {
  // Avoid returning driver internals, SQL text or input parameters.
  const e = error as {
    code?: string;
    message?: string;
    detail?: string;
    hint?: string;
  };
  if (!e?.code || !e.message) return refused(500, "XX000", "Fixture transaction failed");
  const status =
    e.code === "42501"
      ? 403
      : e.code === "23503" || e.code === "23505"
        ? 409
        : e.code === "42P01" || e.code === "42883"
          ? 404
          : e.code.startsWith("XX")
            ? 500
            : 400;
  return Response.json(
    {
      code: e.code,
      message: e.message,
      details: e.detail ?? null,
      hint: e.hint ?? null,
    },
    { status },
  );
}

const projection = "id,user_id,project_id,asset_id,publish_at,status";
async function activeRow(db: PGlite, calls: Call[], request: Request, url: URL) {
  if (request.method !== "GET") return refused(405, "PGRST101", "GET required");
  if (request.headers.get("accept-profile") !== "public")
    return refused(406, "PGRST106", "Expected public schema");
  const p = url.searchParams;
  const select = p.get("select");
  const ids = ["user_id", "project_id", "asset_id"].map((name) => p.get(name));
  if (
    p.size !== 6 ||
    (select !== projection && select !== projection + ",claimed_at") ||
    p.get("status") !== "in.(pending,review_required,publishing)" ||
    p.get("limit") !== "2" ||
    ids.some((value) => !value?.startsWith("eq.") || value.length === 3)
  )
    return refused(400, "PGRST100", "Unexpected fixture read");
  const [user_id, project_id, asset_id] = ids.map((value) => value!.slice(3));
  calls.push({ name: "activeRow", args: { user_id, project_id, asset_id, select } });
  try {
    const rows = await db.transaction(async (tx) => {
      await tx.exec("SET TRANSACTION READ ONLY; SET LOCAL ROLE service_role");
      const columns = select === projection ? projection : projection + ",claimed_at";
      return (
        await tx.query<{ row: unknown }>(
          `SELECT to_jsonb(s) AS row FROM (
        SELECT ${columns} FROM public.scheduled_publishes
        WHERE user_id=$1 AND project_id=$2 AND asset_id=$3
        AND status IN ('pending','review_required','publishing') LIMIT 2
      ) s`,
          [user_id, project_id, asset_id],
        )
      ).rows;
    });
    return Response.json(rows.map((r) => r.row));
  } catch (error) {
    return databaseError(error);
  }
}

function transport(db: PGlite, calls: Call[], faults: { loseReceipt: boolean }): typeof fetch {
  return async (input, init) => {
    const request = new Request(input, init);
    request.signal.throwIfAborted();
    const url = new URL(request.url);
    if (url.origin === origin && url.pathname === "/rest/v1/scheduled_publishes")
      return activeRow(db, calls, request, url);
    const endpoint = endpoints.find((spec) => spec.url === request.url);
    if (!endpoint) return refused(404, "PGRST202", "Unknown fixture endpoint");
    if (request.method !== "POST") return refused(405, "PGRST101", "POST required");
    if (request.headers.get("content-profile") !== endpoint.schema)
      return refused(406, "PGRST106", "Expected " + endpoint.schema + " schema");
    if (request.headers.get("content-type")?.split(";")[0] !== "application/json")
      return refused(415, "PGRST107", "Expected application/json");
    const body: unknown = await request.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body))
      return refused(400, "PGRST102", "Expected a JSON object");
    if (
      Object.keys(body).length !== endpoint.fields.length ||
      !endpoint.fields.every(([key]) => Object.hasOwn(body, key))
    )
      return refused(404, "PGRST202", "Unexpected " + endpoint.name + " arguments");
    const args = body as Record<string, unknown>;
    const values = endpoint.fields.map(([name, type]) =>
      type === "jsonb" ? JSON.stringify(args[name]) : args[name],
    );
    request.signal.throwIfAborted();
    calls.push({ name: endpoint.name, args });
    let receipt: unknown;
    try {
      receipt = await db.transaction(async (tx) => {
        // LOCAL resets on either commit or rollback, including a rejected SQL call.
        if (endpoint.readOnly) await tx.exec("SET TRANSACTION READ ONLY");
        await tx.exec("SET LOCAL ROLE service_role");
        return (await tx.query<{ receipt: unknown }>(endpoint.sql, values)).rows[0].receipt;
      });
    } catch (error) {
      return databaseError(error);
    }
    // Simulate only an ACK loss. The transaction and its role change have ended.
    if (faults.loseReceipt && !endpoint.readOnly && receipt !== false) {
      faults.loseReceipt = false;
      throw new TypeError("synthetic receipt lost");
    }
    return Response.json(receipt);
  };
}

export async function bookingTransactionDb(): Promise<{
  db: PGlite;
  owner: string;
  client: SupabaseClient;
  calls: Call[];
  loseNextReceipt: () => void;
  close: () => Promise<void>;
}> {
  const db = new PGlite();
  try {
    await install(db);
    const calls: Call[] = [];
    const faults = { loseReceipt: false };
    const client = createClient(origin, "synthetic", {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
      accessToken: async () => "synthetic",
      tracePropagation: false,
      global: { fetch: transport(db, calls, faults) },
    });
    return {
      db,
      owner,
      client,
      calls,
      loseNextReceipt() {
        faults.loseReceipt = true;
      },
      close: () => db.close(),
    };
  } catch (error) {
    await db.close();
    throw error;
  }
}
