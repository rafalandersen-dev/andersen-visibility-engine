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
    const data = join(dir, "data"),
      ready = join(dir, "ready"),
      script = join(dir, "first.sql");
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
      writeFileSync(
        script,
        `BEGIN;
      SET LOCAL ROLE service_role;
      ${admit(first)}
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
      COMMIT;`,
      );
      const leader = promisify(execFile)(join(bin, "psql"), [...client, "-f", script], options);
      const follower = (async () => {
        const deadline = Date.now() + 7000;
        while (!existsSync(ready) || !readFileSync(ready, "utf8").trim()) {
          if (Date.now() > deadline) throw Error("First publication did not reach admission");
          await delay(20);
        }
        expect(readFileSync(ready, "utf8").trim()).toBe("t");
        return sql(`BEGIN; SET LOCAL application_name='milo_second'; SET LOCAL ROLE service_role;
        ${admit(second)}; COMMIT;`);
      })();
      const [a, b] = await Promise.allSettled([leader, follower]);
      if (a.status === "rejected") throw a.reason;
      if (b.status === "rejected") throw b.reason;
      expect(a.value.stdout.trim()).toBe("blocked");
      expect(b.value).toBe("f");
      expect(
        sql(`SELECT count(*) FROM publication_evidence;
      SELECT count(*) FROM publication_send_holds;
      SELECT count(*) FROM publication_evidence e JOIN publication_send_holds h
        ON (h.user_id,h.project_id,h.asset_id,h.attempt_id)=(e.user_id,e.project_id,e.asset_id,e.id)
        WHERE e.user_id='${user}' AND e.project_id='p' AND e.asset_id='a'
        AND e.id='${first}' AND e.outcome='started';
      SELECT count(*) FROM publication_evidence WHERE id='${second}';`),
      ).toBe("1\n1\n1\n0");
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
