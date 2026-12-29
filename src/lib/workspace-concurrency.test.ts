import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  accessSync,
  constants,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { expect, it } from "vitest";
// Only the hosted Linux job may create a cluster. No dependency installs,
// system service, inherited libpq connection parameters or TCP listeners.
const env = { PATH: "/usr/bin:/bin", LANG: "C", LC_ALL: "C" };
function hostedPostgres() {
  if (
    process.platform !== "linux" ||
    process.env.GITHUB_ACTIONS !== "true" ||
    process.env.RUNNER_ENVIRONMENT !== "github-hosted" ||
    process.getuid?.() === 0
  )
    return "";
  try {
    const dir = execFileSync("pg_config", ["--bindir"], {
      env,
      encoding: "utf8",
      timeout: 3000,
    }).trim();
    if (!isAbsolute(dir)) return "";
    for (const name of ["initdb", "postgres", "pg_ctl", "psql"])
      accessSync(join(dir, name), constants.X_OK);
    return dir;
  } catch {
    return "";
  }
}
const bin = hostedPostgres();
if (process.env.GITHUB_ACTIONS === "true" && !bin) {
  throw Error("The hosted workspace test requires native PostgreSQL");
}
const migration = (name: string) => readFileSync(join("supabase/migrations", name), "utf8");

const owner = randomUUID();
const recovery = migration("20260909160000_generation_result_recovery.sql");
const batchAt = recovery.indexOf("CREATE OR REPLACE FUNCTION public.apply_workspace_entity_batch");
if (batchAt < 0) throw Error("Missing workspace batch migration");
const fixture = [
  `CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
   CREATE SCHEMA auth; CREATE TABLE auth.users(id uuid PRIMARY KEY);
   INSERT INTO auth.users VALUES ('${owner}');
   CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT '${owner}'::uuid $$;
   CREATE FUNCTION public.has_role(uuid,text) RETURNS boolean LANGUAGE sql AS $$ SELECT false $$;
   CREATE FUNCTION public.active_plan_id(uuid) RETURNS text LANGUAGE sql AS $$ SELECT 'freePreview'::text $$;
   CREATE TABLE public.workspaces(user_id uuid PRIMARY KEY, data jsonb);`,
  migration("20260726120000_workspace_entities.sql"),
  migration("20260907233000_workspace_trigger_privileges.sql"),
  recovery.slice(batchAt),
  migration("20261114130000_renewal_capacity_limits.sql"),
  readFileSync("scripts/qa/workspace-backfill-once-proposal.sql", "utf8"),
].join("\n");

const project = (enabled: boolean) => ({
  collection: "projects",
  entity_id: "p",
  ord: 0,
  data: { id: "p", autoScheduler: { enabled } },
});
const stale = JSON.stringify([
  project(true),
  { collection: "content", entity_id: "draft", data: { id: "draft" } },
]);
const claim = `SELECT public.backfill_workspace_entities('${owner}','${stale}','{}') AS won`;
const remove = `DO $$ BEGIN
 IF public.apply_workspace_entity_batch('${owner}','[]','${stale}','{}',0) IS DISTINCT FROM 1
 THEN RAISE EXCEPTION 'Failed to remove migrated rows'; END IF;
END; $$;`;
const save = (enabled: boolean, rev: number) =>
  `public.apply_workspace_entity_batch('${owner}','${JSON.stringify([project(enabled)])}','[]','{}',${rev})`;
const rejectStale = `DO $$ BEGIN
  BEGIN PERFORM ${save(true, 2)};
  EXCEPTION WHEN SQLSTATE '40001' THEN
    IF SQLERRM <> 'workspace_conflict' THEN RAISE; END IF;
    RETURN;
  END;
  RAISE EXCEPTION 'Stale activation was accepted';
END; $$; SELECT 'blocked-stale' AS outcome`;
const verify = `SELECT jsonb_build_object(
 'rev',(SELECT rev FROM workspace_meta WHERE user_id='${owner}'),
 'rows',(SELECT coalesce(jsonb_agg(data),'[]') FROM workspace_entities WHERE user_id='${owner}')
) AS snapshot`;
const paused = { rev: 3, rows: [project(false).data] };

// Offline syntax / ordered semantics only. No cluster or overlapping connections.
it("ordered PGlite SQL smoke only", async () => {
  const { PGlite } = await import("@electric-sql/pglite");
  const db = new PGlite();
  try {
    await db.exec(fixture);
    await db.exec("SET ROLE authenticated");
    expect((await db.query(claim)).rows).toEqual([{ won: true }]);
    await db.exec(remove);
    expect((await db.query(claim)).rows).toEqual([{ won: false }]);
    await db.exec(`SELECT ${save(true, 1)}; SELECT ${save(false, 2)};`);
    const statements = await db.exec(rejectStale);
    expect(statements.at(-1)?.rows).toEqual([{ outcome: "blocked-stale" }]);
    await db.exec("RESET ROLE");
    expect((await db.query(verify)).rows).toEqual([{ snapshot: paused }]);
  } finally {
    await db.close();
  }
}, 30000);

it.skipIf(!bin)(
  "hosted PostgreSQL only: waiting backfill cannot restore deletions and stale activation cannot undo pause",
  async () => {
    const dir = mkdtempSync("/tmp/workspace-race-");
    const data = join(dir, "data");
    const options = {
      cwd: dir,
      env: {
        ...env,
        HOME: dir,
        PGCONNECT_TIMEOUT: "4",
        PGOPTIONS: "-c statement_timeout=15000 -c lock_timeout=12000",
      },
      timeout: 20_000,
      encoding: "utf8" as const,
    };
    const run = (cmd: string, args: string[], input?: string) =>
      execFileSync(join(bin, cmd), args, { ...options, input, stdio: "pipe" }).trim();
    const client = [
      "-X",
      "-qAt",
      "-w",
      "-v",
      "ON_ERROR_STOP=1",
      "-h",
      dir,
      "-p",
      "57469",
      "-d",
      "postgres",
    ];
    const sql = (input: string) => run("psql", client, input);
    const control = (...args: string[]) => run("pg_ctl", ["-D", data, "-w", "-t", "10", ...args]);
    const startCluster = () => {
      control(
        "-l",
        join(dir, "postgres.log"),
        "-o",
        `-h '' -p 57469 -k ${dir} -c unix_socket_permissions=0700`,
        "start",
      );
      expect(
        sql(
          "SELECT current_setting('listen_addresses') = '' AND inet_server_addr() IS NULL; SHOW data_directory;",
        ),
      ).toBe("t\n" + data);
    };

    const race = async (
      lead: string,
      follow: string,
      expected: "f" | "blocked-stale",
      afterWait = "",
    ) => {
      // Use a distinct handoff file per race. A stale ready marker could allow
      // the follower to run before a new transaction has acquired its lock.
      const tag = randomUUID();
      const waitEvent = afterWait ? "AND wait_event = 'advisory'" : "";
      const ready = join(dir, tag + ".ready");
      const script = join(dir, tag + ".sql");
      // psql closes the result file before entering the DO block. Keep the
      // transaction open until the server confirms the second backend is
      // actually blocked by THIS transaction. No ordering by elapsed time.
      writeFileSync(
        script,
        `BEGIN;
      SET LOCAL ROLE authenticated;
      ${lead}
      \\g ${ready}
      RESET ROLE;
      DO $wait$
      DECLARE deadline timestamptz := clock_timestamp() + interval '8 seconds';
      BEGIN
        LOOP
          PERFORM pg_stat_clear_snapshot();
          EXIT WHEN EXISTS (
            SELECT 1 FROM pg_stat_activity
            WHERE application_name='milo_${tag}' AND wait_event_type='Lock'
              ${waitEvent} AND pg_backend_pid()=ANY(pg_blocking_pids(pid))
          );
          IF clock_timestamp() >= deadline THEN RAISE EXCEPTION 'No competing lock observed'; END IF;
          PERFORM pg_sleep(0.02);
        END LOOP;
      END;
      $wait$;
      SET LOCAL ROLE authenticated;
      ${afterWait}
      SELECT 'blocked';
      COMMIT;`,
      );
      const leader = promisify(execFile)(join(bin, "psql"), [...client, "-f", script], options);
      const follower = (async () => {
        const deadline = Date.now() + 7000;
        while (!existsSync(ready) || !readFileSync(ready, "utf8").trim()) {
          if (Date.now() > deadline) throw Error("First transaction did not reach admission");
          await delay(20);
        }
        expect(readFileSync(ready, "utf8").trim()).toBe("t");
        return sql(`BEGIN; SET LOCAL application_name='milo_${tag}'; SET LOCAL ROLE authenticated;
        ${follow}; COMMIT;`);
      })();
      const [a, b] = await Promise.allSettled([leader, follower]);
      if (a.status === "rejected") throw a.reason;
      if (b.status === "rejected") throw b.reason;
      expect(a.value.stdout.trim()).toBe("blocked");
      expect(b.value).toBe(expected);
    };

    try {
      run("initdb", [
        "-D",
        data,
        "--no-sync",
        "--auth-local=peer",
        "--auth-host=reject",
        "--encoding=UTF8",
        "--locale=C",
      ]);
      startCluster();

      sql(fixture);
      // The winner deletes both rows while the delayed claim is visibly
      // waiting on this owner's advisory lock, then commits both operations.
      await race(claim, claim, "f", remove);
      expect(JSON.parse(sql(verify))).toEqual({ rev: 1, rows: [] });
      expect(sql(`SET ROLE authenticated; SELECT ${save(true, 1)};`)).toBe("2");
      await race(`SELECT ${save(false, 2)} = 3`, rejectStale, "blocked-stale");
      expect(JSON.parse(sql(verify))).toEqual(paused);
    } finally {
      const pid = join(data, "postmaster.pid");
      if (existsSync(pid)) {
        try {
          control("-m", "fast", "stop");
        } catch {
          if (existsSync(pid)) control("-m", "immediate", "stop");
        }
      }
      if (!existsSync(pid)) rmSync(dir, { recursive: true, force: true });
    }
  },
  120_000,
);
