import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";

const read = (file: string) => readFileSync(file, "utf8");
const migration = (name: string) => read("supabase/migrations/" + name + ".sql");
const stage = read("scripts/scheduled-cleanup/stage.sql");
const remove = read("scripts/scheduled-cleanup/rollback.sql");
const marker = "CREATE TEMP TABLE milo_scheduled_cleanup_rehearsal(dummy boolean);";
const fn = "public.reap_identified_scheduled_publishes_v2";
const old = "public.reap_stale_scheduled_publishes";
const owner = "10000000-0000-4000-8000-000000000001";
const other = "10000000-0000-4000-8000-000000000002";
const errorMessage =
  "Publishing was interrupted and the outcome is unknown. Check whether the post went live before scheduling it again.";
let db: PGlite;

beforeAll(async () => {
  db = new PGlite();
  // Only dependencies unrelated to the queue are stubs. The original queue,
  // stale cleanup, subsequent guards and scheduler SQL are the actual files.
  await db.exec(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
    CREATE SCHEMA auth; CREATE TABLE auth.users(id uuid PRIMARY KEY, deleted_at timestamptz, banned_until timestamptz);
    CREATE TABLE workspace_meta(user_id uuid PRIMARY KEY, rev bigint DEFAULT 1);
    CREATE TABLE workspace_entities(user_id uuid,collection text,entity_id text,data jsonb DEFAULT '{}'::jsonb,PRIMARY KEY(user_id,collection,entity_id));
    CREATE TABLE ai_generation_usage_receipts(id uuid PRIMARY KEY,user_id uuid,native_attempt_id uuid);
    CREATE TABLE ai_generation_results(receipt_id uuid PRIMARY KEY,user_id uuid,payload jsonb,discarded_at timestamptz);
    CREATE TABLE project_team_members(owner_id uuid,project_id text,actor_id uuid,active boolean,expires_at timestamptz,revision bigint,role text);
    INSERT INTO auth.users(id) VALUES('${owner}'),('${other}');
    INSERT INTO workspace_meta(user_id) VALUES('${owner}'),('${other}');`);
  const queue = migration("20260719120000_scheduled_publishes");
  const start = queue.indexOf("-- 1. The queue."),
    end = queue.indexOf("-- 3. Cron shared secret");
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  await db.exec(queue.slice(start, end));
  for (const name of [
    "20260907190000_auto_scheduler_leases",
    "20260909200000_project_knowledge",
    "20260910150000_weekly_preparation",
    "20260910170000_publication_approval",
    "20260910180000_weekly_executor",
    "20260910200000_publication_evidence",
    "20260911050000_project_team_edits",
    "20260911060000_project_team_approval_policy",
    "20260911105000_scheduled_publish_fairness",
    "20261228160000_publication_send_holds",
  ])
    await db.exec(migration(name));
}, 30_000);
afterAll(async () => {
  await db?.close();
});
afterEach(async () => {
  // All fixtures are local to the in-memory instance above.
  await db.exec(`ROLLBACK; RESET ROLE; DROP TABLE IF EXISTS pg_temp.milo_scheduled_cleanup_rehearsal;
    DROP FUNCTION IF EXISTS ${fn}(); DROP FUNCTION IF EXISTS ${fn}(interval);
    TRUNCATE scheduled_publishes,workspace_entities CASCADE;
    UPDATE workspace_meta SET rev=1;`);
});

const install = () => db.exec(marker + stage);
const query = async <T = Record<string, unknown>>(sql: string) => (await db.query<T>(sql)).rows;
const baseline = () =>
  query(`SELECT p.oid,p.proacl::text,pg_get_functiondef(p.oid) AS body,
  t.relacl::text,t.relrowsecurity FROM pg_proc p, pg_class t
  WHERE p.oid='${old}(interval)'::regprocedure AND t.oid='public.scheduled_publishes'::regclass`);
const queue = () =>
  query<{ q: Record<string, unknown> }>(
    "SELECT to_jsonb(q) q FROM scheduled_publishes q ORDER BY q.asset_id",
  );
const unrelated = () =>
  query(`SELECT
  (SELECT jsonb_agg(w ORDER BY w.entity_id) FROM workspace_entities w) AS workspace,
  (SELECT jsonb_agg(m ORDER BY m.user_id) FROM workspace_meta m) AS revisions,
  (SELECT jsonb_agg(a) FROM publication_approvals a) AS approvals,
  (SELECT jsonb_agg(e) FROM publication_evidence e) AS receipts,
  (SELECT jsonb_agg(h) FROM publication_send_holds h) AS holds`);
const blocked = async (sql: string, reason: string) => {
  await expect(db.exec(sql)).rejects.toThrow(reason);
  await db.exec("ROLLBACK");
};
const invoke = (rpc = fn) =>
  query<{ r: Record<string, unknown> }>(
    `SELECT to_jsonb(r) AS r FROM ${rpc}() r ORDER BY r.asset_id`,
  );
const stale = `INSERT INTO scheduled_publishes(user_id,project_id,asset_id,publish_at,claimed_at,status,attempts)
 VALUES ('${owner}','p','old',now()-interval '2 hours',now()-interval '20 minutes','publishing',2);`;

it("requires a disposable marker for both scripts and refuses to replace or drop unrelated functions", async () => {
  await blocked(stage, "scheduled_cleanup_isolation_required");
  await db.exec(
    marker + `CREATE FUNCTION ${fn}(interval) RETURNS integer LANGUAGE sql AS 'SELECT 1';`,
  );
  await blocked(stage, "scheduled_cleanup_name_in_use");
  await db.exec(
    `DROP FUNCTION ${fn}(interval); CREATE FUNCTION ${fn}() RETURNS integer LANGUAGE sql AS 'SELECT 7';`,
  );
  await blocked(remove, "scheduled_cleanup_unrecognized_function");
  expect(await query(`SELECT ${fn}() AS untouched`)).toEqual([{ untouched: 7 }]);
  await db.exec(`DROP FUNCTION ${fn}();`);
  await db.exec(stage);
  await blocked(stage, "scheduled_cleanup_name_in_use");
  await db.exec("DROP TABLE pg_temp.milo_scheduled_cleanup_rehearsal");
  await blocked(remove, "scheduled_cleanup_isolation_required");
  expect(await invoke()).toEqual([]);
});

it("keeps the existing endpoint and queue ACL unchanged and allows only service execution", async () => {
  const before = await baseline();
  expect(before).toHaveLength(1);
  await install();
  expect(await baseline()).toEqual(before);
  expect(
    await query(
      `SELECT pronargs,prosecdef,proconfig,pg_get_function_result(oid) AS result FROM pg_proc WHERE oid='${fn}()'::regprocedure`,
    ),
  ).toEqual([
    {
      pronargs: 0,
      prosecdef: true,
      proconfig: ['search_path=""'],
      result:
        "TABLE(id uuid, user_id uuid, project_id text, asset_id text, publish_at timestamp with time zone, claimed_at timestamp with time zone, last_error text)",
    },
  ]);
  for (const role of ["anon", "authenticated", "service_role"]) {
    await db.exec(`SET ROLE ${role}`);
    const service = role === "service_role";
    expect(
      await query(`SELECT has_function_privilege('${fn}()','EXECUTE') AS current,
      has_function_privilege('${old}(interval)','EXECUTE') AS legacy,
      has_table_privilege('public.scheduled_publishes','SELECT') AS read,
      has_table_privilege('public.scheduled_publishes','UPDATE') AS modify`),
    ).toEqual([{ current: service, legacy: service, read: false, modify: false }]);
    for (const rpc of [fn, old]) {
      if (service) expect(await invoke(rpc)).toEqual([]);
      else await expect(invoke(rpc)).rejects.toThrow(/permission denied/);
    }
    await db.exec("RESET ROLE");
  }
  await expect(query(`SELECT * FROM ${fn}(interval '0 seconds')`)).rejects.toThrow(
    /does not exist/,
  );
});

it("parks only genuinely stale claims across owners and leaves booking times, counters, held work and evidence intact", async () => {
  await db.exec(`INSERT INTO workspace_entities VALUES('${owner}','projects','p','{"id":"p"}'),
    ('${owner}','content','pending','{"projectId":"p","status":"Approved"}');
    SELECT set_publication_approval('${owner}','p','pending',1,repeat('a',64),true);
    SELECT schedule_approved_publication('${owner}','p','pending',1,repeat('a',64),now()+interval '1 day');
    INSERT INTO publication_evidence(user_id,project_id,id,asset_id,version_hash,snapshot,outcome)
      VALUES('${owner}','p',gen_random_uuid(),'a',repeat('b',64),'{}','unknown');
    INSERT INTO publication_send_holds SELECT user_id,project_id,asset_id,id FROM publication_evidence;`);
  await install();
  // A single transaction fixes now() at the exact same instant as in the RPC.
  await db.exec(`BEGIN;
    INSERT INTO scheduled_publishes(user_id,project_id,asset_id,publish_at,status,claimed_at,attempts,
      preflight_attempts,preflight_started_at,retry_after,last_error)
    SELECT CASE WHEN a='b' THEN '${other}'::uuid ELSE '${owner}'::uuid END,
      CASE WHEN a='b' THEN 'other-project' ELSE 'p' END,a,
      now()-interval '2 hours 123456 microseconds',state,now()-age,2,1,
      now()-interval '3 hours',now()-interval '1 hour','earlier'
    FROM (VALUES
      ('a','publishing',interval '15 minutes 1 microsecond'),
      ('b','publishing',interval '40 minutes 123456 microseconds'),
      ('edge','publishing',interval '15 minutes'),
      ('recent','publishing',interval '15 minutes' - interval '1 microsecond'),
      ('unclaimed','publishing',NULL),
      ('cancelled','cancelled',interval '2 hours'),
      ('held','review_required',interval '2 hours'),
      ('failed','failed',interval '2 hours'),
      ('live','published',interval '2 hours')) x(a,state,age);`);
  const before = await queue(),
    preserved = await unrelated();
  expect(before).toHaveLength(10);
  expect(before.map(({ q }) => q.status)).toContain("pending");
  const [stamp] = await query<{ now: string }>("SELECT to_jsonb(now()) AS now");
  await db.exec("SET LOCAL ROLE service_role");
  const changed = await invoke();
  expect(changed).toEqual(
    before.slice(0, 2).map(({ q }) => ({
      r: {
        id: q.id,
        user_id: q.user_id,
        project_id: q.project_id,
        asset_id: q.asset_id,
        publish_at: q.publish_at,
        claimed_at: q.claimed_at,
        last_error: errorMessage,
      },
    })),
  );
  expect(await invoke()).toEqual([]);
  expect(await invoke(old)).toEqual([]);
  expect(await query("SELECT * FROM claim_scheduled_publishes(20,3)")).toEqual([]);
  await db.exec("RESET ROLE");
  expect(await queue()).toEqual(
    before.map(({ q }) => ({
      q:
        q.asset_id === "a" || q.asset_id === "b"
          ? { ...q, status: "failed", updated_at: stamp.now, last_error: errorMessage }
          : q,
    })),
  );
  expect(await unrelated()).toEqual(preserved);
  await db.exec("COMMIT");
});

it("preserves the original interval and default caller before and after rollback without restoring expired rows", async () => {
  await db.exec(stale);
  const oldContract = await baseline(),
    before = await queue();
  await install();
  expect(await queue()).toEqual(before);
  await db.exec("SET ROLE service_role");
  expect(await query(`SELECT * FROM ${old}(interval '1 hour')`)).toEqual([]);
  expect(await invoke(old)).toEqual([
    { r: { user_id: owner, asset_id: "old", last_error: errorMessage } },
  ]);
  expect(await invoke()).toEqual([]);
  await db.exec("RESET ROLE");
  await db.exec(stale.replace("'old'", "'second'"));
  await db.exec("SET ROLE service_role");
  expect(await invoke()).toMatchObject([{ r: { asset_id: "second", last_error: errorMessage } }]);
  await db.exec("RESET ROLE");
  const finalRows = await queue();
  await db.exec(remove);
  expect(await queue()).toEqual(finalRows);
  expect(await baseline()).toEqual(oldContract);
  expect(await query(`SELECT to_regprocedure('${fn}()') IS NULL AS removed`)).toEqual([
    { removed: true },
  ]);
  await db.exec(stale.replace("'old'", "'third'"));
  await db.exec("SET ROLE service_role");
  expect(await invoke(old)).toEqual([
    { r: { user_id: owner, asset_id: "third", last_error: errorMessage } },
  ]);
});
