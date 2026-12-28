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
import { capturePublicationSnapshot } from "./publication-evidence";
import type { ContentAsset, Project } from "./types";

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
const migration = (name: string) => readFileSync(join("supabase/migrations", name), "utf8");
const json = (obj: unknown) => "'" + JSON.stringify(obj).replaceAll("'", "''") + "'::jsonb";

it.skipIf(!bin)(
  "serializes two real PostgreSQL sessions attempting the same approved publication",
  async () => {
    const user = randomUUID(),
      first = randomUUID(),
      second = randomUUID();
    expect(first).not.toBe(second);
    const asset = {
      id: "a",
      projectId: "p",
      slug: "one",
      title: "One",
      markdown: "Approved text",
      status: "Approved",
    } as ContentAsset;
    const project = {
      id: "p",
      name: "Site",
      publishMode: "manualLive",
      connectorType: "custom",
      websiteUrl: "https://example.com",
      publishEndpoint: "https://example.com/draft",
      livePublishEndpoint: "https://example.com/live",
    } as Project;
    const snapshot = await capturePublicationSnapshot(asset, project, []);
    const queue = migration("20260719120000_scheduled_publishes.sql");
    const start = queue.indexOf("-- 1. The queue."),
      end = queue.indexOf("-- 3. Cron shared secret");
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const fixture = [
      `CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
    CREATE SCHEMA auth; CREATE TABLE auth.users(id uuid PRIMARY KEY);
    CREATE TABLE workspace_meta(user_id uuid PRIMARY KEY, rev bigint DEFAULT 1);
    CREATE TABLE workspace_entities(user_id uuid,collection text,entity_id text,data jsonb DEFAULT '{}'::jsonb,PRIMARY KEY(user_id,collection,entity_id));
    CREATE TABLE weekly_preparation_stages(user_id uuid,project_id text,publish_at timestamptz,stage text,output_id uuid,request_id uuid,input_hash text,state text);`,
      queue.slice(start, end),
      migration("20260909200000_project_knowledge.sql"),
      migration("20260910170000_publication_approval.sql"),
      migration("20260910200000_publication_evidence.sql"),
      migration("20261228160000_publication_send_holds.sql"),
      `INSERT INTO auth.users VALUES ('${user}');
    INSERT INTO workspace_meta(user_id) VALUES ('${user}');
    INSERT INTO workspace_entities VALUES ('${user}','projects','p',${json(project)}), ('${user}','content','a',${json(asset)});
    SELECT set_publication_approval('${user}','p','a',1,'${snapshot.version.hash}',true);`,
    ].join("\n");
    const admit = (id: string) =>
      `SELECT begin_publication_evidence('${user}','p','a','${id}','${snapshot.version.hash}',${json(snapshot)})`;

    const dir = mkdtempSync("/tmp/milo-pg-");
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
      "57468",
      "-d",
      "postgres",
    ];
    const sql = (input: string) => run("psql", client, input);
    const control = (...args: string[]) => run("pg_ctl", ["-D", data, "-w", "-t", "10", ...args]);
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
      control(
        "-l",
        join(dir, "postgres.log"),
        "-o",
        `-h '' -p 57468 -k ${dir} -c unix_socket_permissions=0700`,
        "start",
      );
      expect(
        sql(
          "SELECT current_setting('listen_addresses') = '' AND inet_server_addr() IS NULL; SHOW data_directory;",
        ),
      ).toBe("t\n" + data);
      expect(sql(fixture)).toBe("t");

      // psql closes the result file before entering the DO block. Keep the
      // transaction open until the server confirms the second backend is
      // actually blocked by THIS transaction. No ordering by elapsed time.
      const race = async (
        before: string,
        after: string,
        finish: "COMMIT" | "ROLLBACK" = "COMMIT",
      ) => {
        const script = join(dir, randomUUID() + ".sql");
        const ready = join(dir, randomUUID() + ".ready");
        writeFileSync(
          script,
          `BEGIN;
      ${before}
      \\g ${ready}
      RESET ROLE;
      DO $wait$
      DECLARE deadline timestamptz := clock_timestamp() + interval '8 seconds';
      BEGIN
        LOOP
          PERFORM pg_stat_clear_snapshot();
          EXIT WHEN EXISTS (
            SELECT 1 FROM pg_stat_activity
            WHERE application_name='milo_second' AND wait_event_type='Lock'
              AND pg_backend_pid()=ANY(pg_blocking_pids(pid))
          );
          IF clock_timestamp() >= deadline THEN RAISE EXCEPTION 'No competing lock observed'; END IF;
          PERFORM pg_sleep(0.02);
        END LOOP;
      END;
      $wait$;
      SELECT 'blocked';
      ${finish};`,
        );
        const leader = promisify(execFile)(join(bin, "psql"), [...client, "-f", script], options);
        const follower = (async () => {
          const deadline = Date.now() + 7000;
          while (!existsSync(ready) || !readFileSync(ready, "utf8").trim()) {
            if (Date.now() > deadline) throw Error("Leader did not reach the lock barrier");
            await delay(20);
          }
          expect(readFileSync(ready, "utf8").trim()).toBe("t");
          return sql(`BEGIN; SET LOCAL application_name='milo_second';
        ${after}; COMMIT;`);
        })();
        const [a, b] = await Promise.allSettled([leader, follower]);
        if (a.status === "rejected") throw a.reason;
        if (b.status === "rejected") throw b.reason;
        expect(a.value.stdout.trim()).toBe("blocked");
        return b.value;
      };
      const service = (input: string) => `SET LOCAL ROLE service_role; ${input}`;
      expect(await race(service(admit(first)), service(admit(second)))).toBe("f");
      expect(
        sql(`SELECT count(*) FROM publication_evidence;
      SELECT count(*) FROM publication_send_holds;
      SELECT count(*) FROM publication_evidence e JOIN publication_send_holds h
        ON (h.user_id,h.project_id,h.asset_id,h.attempt_id)=(e.user_id,e.project_id,e.asset_id,e.id)
        WHERE e.user_id='${user}' AND e.project_id='p' AND e.asset_id='a'
        AND e.id='${first}' AND e.outcome='started';
      SELECT count(*) FROM publication_evidence WHERE id='${second}';`),
      ).toBe("1\n1\n1\n0");

      // Keep the first race's evidence intact. This separate asset exercises
      // the actual manual admission RPC, queue guards and staged receipt trigger.
      const original = { ...asset, id: "b", slug: "two", title: "Two" };
      const edited = { ...original, markdown: "Replacement text" };
      const initial = await capturePublicationSnapshot(original, project, []);
      const replacement = await capturePublicationSnapshot(edited, project, []);
      expect(replacement.version.hash).not.toBe(initial.version.hash);
      const weekly = migration("20260910180000_weekly_executor.sql");
      const manual = weekly.indexOf("CREATE FUNCTION public.schedule_approved_publication(");
      expect(manual).toBeGreaterThan(0);
      const staged = (name: string) =>
        readFileSync(join("scripts/scheduled-version", name + ".sql"), "utf8");
      sql(`BEGIN; ${weekly.slice(manual)}
        ${migration("20260911105000_scheduled_publish_fairness.sql")}
        COMMIT;
        ${staged("stage")}
        INSERT INTO workspace_entities VALUES('${user}','content','b',${json(original)});`);
      const approve = (rev: number, hash: string) =>
        `SELECT set_publication_approval('${user}','p','b',${rev},'${hash}',true)`;
      const book = (rev: number, hash: string) =>
        `schedule_approved_publication('${user}','p','b',${rev},'${hash}',now()+interval '1 hour')`;
      expect(sql(`BEGIN; ${service(approve(1, initial.version.hash))}; COMMIT;`)).toBe("t");
      // The fixture owner's edit must wait for the real scheduler's workspace lock.
      // After it reapproves, the first booking still holds the old digest.
      expect(
        await race(
          service(
            `SELECT ${book(1, initial.version.hash)}->>'approved_version_hash'='${initial.version.hash}'`,
          ),
          `UPDATE workspace_meta SET rev=2 WHERE user_id='${user}';
         UPDATE workspace_entities SET data=${json(edited)} WHERE user_id='${user}' AND collection='content' AND entity_id='b';
         ${service(approve(2, replacement.version.hash))}`,
        ),
      ).toBe("t");
      const oldId =
        sql(`SELECT q.id FROM scheduled_publishes q JOIN publication_approvals a USING(user_id,project_id,asset_id)
        WHERE q.status='pending' AND q.approved_version_hash='${initial.version.hash}' AND a.version_hash='${replacement.version.hash}' AND a.approved;`);
      expect(oldId).toMatch(/^[a-f0-9-]{36}$/);
      // The disposable fixture advances the row to the claimed state without
      // changing the slot or the machine clock. PGlite covers the due-time RPC.
      const markClaim = (id: string) =>
        expect(
          sql(`UPDATE scheduled_publishes SET status='publishing',attempts=attempts+1,claimed_at=now()
        WHERE id='${id}' AND status='pending' RETURNING true;`),
        ).toBe("t");
      const attempt = randomUUID();
      const scheduled = (queueId: string) =>
        `begin_publication_evidence('${user}','p','b','${attempt}','${replacement.version.hash}',${json({ ...replacement, scheduledQueueId: queueId, scheduledWorkspaceRevision: 2 })})`;
      const refused = (id: string) =>
        service(`DO $verify$ BEGIN
        PERFORM ${scheduled(id)};
        RAISE EXCEPTION 'expected queue binding refusal';
        EXCEPTION WHEN raise_exception THEN IF SQLERRM <> 'scheduled_version_claim_changed' THEN RAISE; END IF;
        END; $verify$; SELECT true`);
      markClaim(oldId);
      expect(sql(`BEGIN; ${refused(oldId)}; COMMIT;`)).toBe("t");
      const requeue = (id: string) =>
        `UPDATE scheduled_publishes SET status='pending' WHERE id='${id}' AND status='publishing' RETURNING true`;
      expect(sql(requeue(oldId) + ";")).toBe("t");
      const freshId = sql(
        `BEGIN; ${service(`SELECT ${book(2, replacement.version.hash)}->>'id'`)}; COMMIT;`,
      );
      expect(freshId).toMatch(/^[a-f0-9-]{36}$/);
      expect(freshId).not.toBe(oldId);
      markClaim(freshId);
      // Admission has to contend on the queue row itself. Commit of the
      // competing retry invalidates it. Rollback leaves exactly one valid claim.
      expect(await race(requeue(freshId), refused(freshId))).toBe("t");
      expect(
        sql(`SELECT count(*) FROM publication_evidence WHERE asset_id='b';
        SELECT count(*) FROM publication_send_holds WHERE asset_id='b';`),
      ).toBe("0\n0");
      markClaim(freshId);
      expect(
        await race(requeue(freshId), service(`SELECT ${scheduled(freshId)}`), "ROLLBACK"),
      ).toBe("t");
      expect(
        sql(`SELECT count(*) FROM publication_evidence e JOIN scheduled_publishes q
          ON q.id=(e.snapshot->>'scheduledQueueId')::uuid AND e.version_hash=q.approved_version_hash
        JOIN publication_send_holds h ON h.attempt_id=e.id
        WHERE q.id='${freshId}' AND q.status='publishing' AND e.id='${attempt}' AND e.asset_id='b';
        SELECT count(*) FROM scheduled_publishes WHERE id='${oldId}' AND status='cancelled';`),
      ).toBe("1\n1");
      expect(() => sql(staged("rollback"))).toThrow(/scheduled_version_drain_active_queue/);
      sql(`UPDATE scheduled_publishes SET status='failed' WHERE id='${freshId}';
          ${staged("rollback")}`);
      expect(
        sql(
          `SELECT snapshot->>'scheduledQueueId' FROM publication_evidence WHERE id='${attempt}';`,
        ),
      ).toBe(freshId);

      // A separate disposable database with the original fair queue, both
      // scheduling RPCs and the full approval policy. Roles are cluster-wide.
      sql("CREATE DATABASE transition_fixture;");
      client[client.length - 1] = "transition_fixture";
      const transition = (part: string) =>
        readFileSync(join("scripts/scheduled-transition", part + ".sql"), "utf8");
      const transitionFixture = [
        "BEGIN;",
        `CREATE SCHEMA auth; CREATE TABLE auth.users(id uuid PRIMARY KEY, deleted_at timestamptz, banned_until timestamptz);
       CREATE TABLE workspace_meta(user_id uuid PRIMARY KEY, rev bigint DEFAULT 1);
       CREATE TABLE workspace_entities(user_id uuid,collection text,entity_id text,data jsonb DEFAULT '{}'::jsonb,PRIMARY KEY(user_id,collection,entity_id));
       CREATE TABLE ai_generation_usage_receipts(id uuid PRIMARY KEY,user_id uuid,native_attempt_id uuid);
       CREATE TABLE ai_generation_results(receipt_id uuid PRIMARY KEY,user_id uuid,payload jsonb,discarded_at timestamptz);
       CREATE TABLE project_team_members(owner_id uuid,project_id text,actor_id uuid,active boolean,expires_at timestamptz,revision bigint,role text);`,
        queue.slice(start, end),
        migration("20260907190000_auto_scheduler_leases.sql"),
        migration("20260909200000_project_knowledge.sql"),
        migration("20260910150000_weekly_preparation.sql"),
        migration("20260910170000_publication_approval.sql"),
        weekly,
        migration("20260910200000_publication_evidence.sql"),
        migration("20260911060000_project_team_approval_policy.sql"),
        migration("20260911105000_scheduled_publish_fairness.sql"),
        migration("20261228160000_publication_send_holds.sql"),
        `INSERT INTO auth.users(id) VALUES ('${user}');
       INSERT INTO workspace_meta(user_id) VALUES ('${user}');
       INSERT INTO workspace_entities VALUES('${user}','projects','p',${json(project)}),('${user}','content','b',${json(original)});`,
        "COMMIT;",
        transition("capture"),
      ].join("\n");
      sql(transitionFixture);
      expect(sql(`BEGIN; ${service(approve(1, initial.version.hash))}; COMMIT;`)).toBe("t");
      const originalId = sql(
        `BEGIN; ${service(`SELECT ${book(1, initial.version.hash)}->>'id'`)}; COMMIT;`,
      );
      expect(originalId).toMatch(/^[a-f0-9-]{36}$/);
      // The scheduler can keep taking bookings during capture, but stale
      // approval of a replacement cannot alter the captured source hash.
      expect(
        await race(
          service(`SELECT ${book(1, initial.version.hash)}->>'status'='pending'`),
          `UPDATE workspace_meta SET rev=2;
         UPDATE workspace_entities SET data=${json(edited)} WHERE collection='content' AND entity_id='b';
         ${service(approve(2, replacement.version.hash))}`,
        ),
      ).toBe("t");
      expect(
        sql(
          `SELECT count(*) FROM slot_transition.binding WHERE version_hash='${initial.version.hash}';`,
        ),
      ).toBe("2");
      const selected = sql(
        `BEGIN; ${service(`SELECT ${book(2, replacement.version.hash)}->>'id'`)}; COMMIT;`,
      );
      expect(selected).toMatch(/^[a-f0-9-]{36}$/);
      expect(
        sql("SELECT pending,missing,in_flight,unresolved FROM slot_transition.readiness;"),
      ).toBe("1|0|0|0");
      sql(transition("activate"));
      markClaim(selected);
      // A retry that wins the queue lock must invalidate the old claim. A
      // rolled-back retry must permit one send on the exact current claim.
      const currentStamp = () =>
        sql(`SELECT to_jsonb(claimed_at)#>>'{}' FROM scheduled_publishes WHERE id='${selected}';`);
      const boundRequest = (stamp: string) =>
        `begin_publication_evidence('${user}','p','b','${attempt}','${replacement.version.hash}',${json({ ...replacement, scheduledQueueId: selected, scheduledWorkspaceRevision: 2, scheduledClaimedAt: stamp })})`;
      const rejectAttempt = (stamp: string) =>
        service(`DO $verify$ BEGIN
       PERFORM ${boundRequest(stamp)};
       RAISE EXCEPTION 'expected bound claim refusal';
       EXCEPTION WHEN raise_exception THEN IF SQLERRM <> 'transition_claim_changed' THEN RAISE; END IF;
       END; $verify$; SELECT true`);
      const previousStamp = currentStamp();
      expect(await race(requeue(selected), rejectAttempt(previousStamp))).toBe("t");
      // Use an already aged claim for the admission and cleanup races. No sleep
      // or clock changes. Both workers still have the same exact claim token.
      expect(
        sql(`UPDATE scheduled_publishes SET status='publishing',attempts=attempts+1,
        claimed_at=now()-interval '16 minutes' WHERE id='${selected}' AND status='pending' RETURNING true;`),
      ).toBe("t");
      const nextStamp = currentStamp();
      expect(nextStamp).not.toBe(previousStamp);
      expect(sql(`BEGIN; ${rejectAttempt(previousStamp)}; COMMIT;`)).toBe("t");
      expect(
        sql(
          "SELECT count(*) FROM publication_evidence; SELECT count(*) FROM publication_send_holds;",
        ),
      ).toBe("0\n0");
      expect(
        await race(requeue(selected), service(`SELECT ${boundRequest(nextStamp)}`), "ROLLBACK"),
      ).toBe("t");
      expect(
        sql(`SELECT count(*) FROM publication_evidence e JOIN publication_send_holds h ON e.id=h.attempt_id
       WHERE e.snapshot#>>'{scheduledOrigin,admission}'='schedule_approved_publication' AND
         (e.snapshot->>'scheduledClaimedAt')::timestamptz='${nextStamp}'::timestamptz;
       SELECT pending,in_flight,unresolved FROM slot_transition.readiness;`),
      ).toBe("1\n0|1|1");
      expect(() => sql(transition("rollback"))).toThrow(/transition_active_rollback/);
      const cleanup = (part: "stage" | "rollback") =>
        "CREATE TEMP TABLE milo_scheduled_cleanup_rehearsal (dummy boolean);\n" +
        readFileSync(join("scripts/scheduled-cleanup", part + ".sql"), "utf8");
      const rpc = "public.reap_identified_scheduled_publishes_v2()";
      sql(cleanup("stage"));
      const take = service(`SELECT count(*)=1 AND bool_and(id='${selected}' AND user_id='${user}'
        AND project_id='p' AND asset_id='b' AND claimed_at='${nextStamp}'::timestamptz)
        FROM ${rpc}`);
      // A rolled-back cleanup must leave both the old claim and original evidence.
      expect(
        await race(
          take,
          `SELECT status='publishing' FROM scheduled_publishes WHERE id='${selected}' FOR UPDATE`,
          "ROLLBACK",
        ),
      ).toBe("t");
      // Both workers run the real service function. The second sees zero rows
      // only AFTER the lock holder commits. Never release the unresolved send.
      expect(await race(take, service(`SELECT count(*) FROM ${rpc}`))).toBe("0");
      expect(
        sql(`SELECT status,claimed_at='${nextStamp}'::timestamptz,last_error LIKE 'Publishing was interrupted%'
        FROM scheduled_publishes WHERE id='${selected}';
        SELECT count(*) FROM publication_evidence e JOIN publication_send_holds h ON e.id=h.attempt_id
        WHERE e.id='${attempt}' AND e.outcome='started';
        SELECT pending,in_flight,unresolved FROM slot_transition.readiness;`),
      ).toBe("failed|t|t\n1\n0|0|1");
      sql(cleanup("rollback"));
      expect(
        sql(`SELECT to_regprocedure('${rpc}') IS NULL,
        to_regprocedure('public.reap_stale_scheduled_publishes(interval)') IS NOT NULL;
        SELECT count(*) FROM publication_send_holds;`),
      ).toBe("t|t\n1");

      // Exercise both commit orders for an already-sent result on a fresh
      // queue. The original trigger contract stays unmodified in both cases.
      sql("CREATE DATABASE cleanup_fixture;");
      client[client.length - 1] = "cleanup_fixture";
      sql(queue.slice(start, end));
      sql(cleanup("stage"));
      for (const finishFirst of [true, false]) {
        const id = randomUUID();
        const [stamp, due] =
          sql(`INSERT INTO scheduled_publishes(id,user_id,project_id,asset_id,publish_at,status,claimed_at,attempts)
          VALUES('${id}','${user}','p','late',now()-interval '2 hours','publishing',now()-interval '16 minutes',1)
          RETURNING to_jsonb(claimed_at)#>>'{}',to_jsonb(publish_at)#>>'{}';`).split("|");
        const close = `UPDATE scheduled_publishes SET status='published',published_at=now()
          WHERE id='${id}' AND user_id='${user}' AND project_id='p' AND asset_id='late'
          AND publish_at='${due}'::timestamptz AND status='publishing' AND claimed_at='${stamp}'::timestamptz RETURNING true`;
        const reap = service(`SELECT count(*)=1 AND bool_and(id='${id}') FROM ${rpc}`);
        if (finishFirst) expect(await race(close, reap)).toBe("f");
        else
          expect(await race(reap, `WITH settled AS (${close}) SELECT count(*) FROM settled`)).toBe(
            "0",
          );
        expect(
          sql(
            `SELECT status,published_at IS NOT NULL,attempts FROM scheduled_publishes WHERE id='${id}';`,
          ),
        ).toBe(finishFirst ? "published|t|1" : "failed|f|1");
      }
      sql(cleanup("rollback"));
      expect(sql("SELECT count(*) FROM scheduled_publishes;")).toBe("2");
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
