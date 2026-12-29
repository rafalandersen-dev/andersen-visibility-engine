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
function section(name: string, start: string, end: string) {
  const text = migration(name);
  const a = text.indexOf(start),
    b = text.indexOf(end, a);
  if (a < 0 || b <= a) throw Error("Missing migration boundaries in " + name);
  return text.slice(a, b);
}
const json = (obj: unknown) => "'" + JSON.stringify(obj).replaceAll("'", "''") + "'::jsonb";

// A custom connector has independent draft and live endpoints. Both operations
// start with the same current, approved article and real JS destination binding.
async function article(user: string, project: Project, id: string) {
  const asset = {
    id,
    projectId: "p",
    slug: id,
    title: "Article " + id,
    markdown: "Approved text",
    status: "Approved",
  } as ContentAsset;
  const snapshot = await capturePublicationSnapshot(asset, project, []);
  const hash = snapshot.version.hash;
  const binding = json(snapshot.destination.binding);
  return {
    seed: `INSERT INTO workspace_entities VALUES ('${user}','content','${id}',${json(asset)});
      SELECT set_publication_approval('${user}','p','${id}',1,'${hash}',true);`,
    reserve: (attempt: string) =>
      `SELECT reserve_standalone_draft('${user}','p','${id}','${attempt}','${hash}',1,'custom',${binding})`,
    book: `schedule_approved_publication('${user}','p','${id}',1,'${hash}',clock_timestamp()+interval '1 hour')`,
    live: (attempt: string) =>
      `begin_publication_evidence('${user}','p','${id}','${attempt}','${hash}',${json(snapshot)})`,
  };
}

// A clean rejection from the new trigger is required. A false return, a
// different exception or a timeout must not be mistaken for that protection.
function requireHeld(operation: string) {
  return `DO $held$
    BEGIN
      BEGIN
        PERFORM ${operation};
      EXCEPTION WHEN raise_exception THEN
        IF SQLERRM <> 'standalone_draft_held' THEN RAISE; END IF;
        RETURN;
      END;
      RAISE EXCEPTION 'Admission did not encounter the draft reservation';
    END;
    $held$;
    SELECT 'held'`;
}

it.skipIf(!bin)(
  "serializes standalone drafts against each other, live evidence and bookings, retaining unfinished reservations on restart",
  async () => {
    const user = randomUUID();
    const project = {
      id: "p",
      name: "Site",
      publishMode: "manualLive",
      connectorType: "custom",
      websiteUrl: "https://example.com",
      publishEndpoint: "https://example.com/draft",
      livePublishEndpoint: "https://example.com/live",
    } as Project;
    const [pair, draftFirst, liveFirst, draftBeforeBooking, bookingFirst] = await Promise.all(
      ["pair", "draft-first", "live-first", "draft-before-booking", "booking-first"].map((id) =>
        article(user, project, id),
      ),
    );
    const fixture = [
      `CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
    CREATE SCHEMA auth; CREATE TABLE auth.users(id uuid PRIMARY KEY);
    CREATE TABLE workspace_meta(user_id uuid PRIMARY KEY, rev bigint DEFAULT 1);
    CREATE TABLE workspace_entities(user_id uuid,collection text,entity_id text,data jsonb DEFAULT '{}'::jsonb,PRIMARY KEY(user_id,collection,entity_id));
    CREATE TABLE weekly_preparation_stages(user_id uuid,project_id text,publish_at timestamptz,stage text,output_id uuid,request_id uuid,input_hash text,state text);`,
      section(
        "20260719120000_scheduled_publishes.sql",
        "-- 1. The queue.",
        "-- 3. Cron shared secret",
      ),
      migration("20260909200000_project_knowledge.sql"),
      migration("20260910170000_publication_approval.sql"),
      // Install the real booking RPC, queue status constraint and admission
      // trigger. The weekly migration locks the queue inside its transaction.
      "BEGIN;",
      section(
        "20260910180000_weekly_executor.sql",
        "CREATE FUNCTION public.schedule_approved_publication(",
        "-- A stale pre-deploy tab/runner",
      ),
      "COMMIT;",
      migration("20260910200000_publication_evidence.sql"),
      migration("20261228160000_publication_send_holds.sql"),
      readFileSync("scripts/qa/standalone-draft-reservations-proposal.sql", "utf8"),
      `INSERT INTO auth.users VALUES ('${user}');
       INSERT INTO workspace_meta(user_id) VALUES ('${user}');
       INSERT INTO workspace_entities VALUES ('${user}','projects','p',${json(project)});`,
      pair.seed,
      draftFirst.seed,
      liveFirst.seed,
      draftBeforeBooking.seed,
      bookingFirst.seed,
    ].join("\n");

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
    const startCluster = () => {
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
    };

    const race = async (lead: string, follow: string, expected: "f" | "held") => {
      // Use a distinct handoff file per race. A stale ready marker could allow
      // the follower to run before a new transaction has acquired its lock.
      const tag = randomUUID();
      const ready = join(dir, tag + ".ready");
      const script = join(dir, tag + ".sql");
      // psql closes the result file before entering the DO block. Keep the
      // transaction open until the server confirms the second backend is
      // actually blocked by THIS transaction. No ordering by elapsed time.
      writeFileSync(
        script,
        `BEGIN;
      SET LOCAL ROLE service_role;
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
          if (Date.now() > deadline) throw Error("First transaction did not reach admission");
          await delay(20);
        }
        expect(readFileSync(ready, "utf8").trim()).toBe("t");
        return sql(`BEGIN; SET LOCAL application_name='milo_second'; SET LOCAL ROLE service_role;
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
      expect(sql(fixture)).toBe("t\nt\nt\nt\nt");

      const winner = randomUUID(),
        draft = randomUUID(),
        live = randomUUID(),
        draftDuringBooking = randomUUID();
      await race(pair.reserve(winner), pair.reserve(randomUUID()), "f");
      await race(draftFirst.reserve(draft), requireHeld(draftFirst.live(randomUUID())), "held");
      await race("SELECT " + liveFirst.live(live), liveFirst.reserve(randomUUID()), "f");

      await race(
        draftBeforeBooking.reserve(draftDuringBooking),
        requireHeld(draftBeforeBooking.book),
        "held",
      );
      await race(
        `SELECT (${bookingFirst.book}->>'status')='pending'`,
        bookingFirst.reserve(randomUUID()),
        "f",
      );

      const verify = () => {
        const rows = sql(`SELECT json_build_object(
          'reservations', (SELECT json_agg(json_build_array(asset_id,attempt_id,state) ORDER BY asset_id)
            FROM standalone_draft_attempts WHERE user_id='${user}' AND project_id='p'),
          'evidence', (SELECT json_agg(json_build_array(asset_id,id,outcome))
            FROM publication_evidence WHERE user_id='${user}' AND project_id='p'),
          'holds', (SELECT json_agg(json_build_array(asset_id,attempt_id))
            FROM publication_send_holds WHERE user_id='${user}' AND project_id='p'),
          'bookings', (SELECT json_agg(json_build_array(asset_id,status,attempts))
            FROM scheduled_publishes WHERE user_id='${user}' AND project_id='p'),
          'revision', (SELECT rev FROM workspace_meta WHERE user_id='${user}'));`);
        expect(JSON.parse(rows)).toEqual({
          reservations: [
            ["draft-before-booking", draftDuringBooking, "reserved"],
            ["draft-first", draft, "reserved"],
            ["pair", winner, "reserved"],
          ],
          evidence: [["live-first", live, "started"]],
          holds: [["live-first", live]],
          bookings: [["booking-first", "pending", 0]],
          revision: 1,
        });
      };
      verify();

      // Simulate losing the worker after COMMIT, before reporting the outcome.
      // Its connection is gone. Also restart the isolated server cleanly to
      // prove the hold is persisted, not just a session or advisory lock.
      control("-m", "fast", "stop");
      startCluster();
      verify();
      expect(
        sql(`BEGIN; SET LOCAL ROLE service_role;
        ${pair.reserve(winner)};
        ${pair.reserve(randomUUID())};
        ${requireHeld(pair.live(randomUUID()))};
        ${liveFirst.reserve(randomUUID())};
        ${requireHeld(draftBeforeBooking.book)};
        ${bookingFirst.reserve(randomUUID())};
        COMMIT;`),
      ).toBe("f\nf\nheld\nf\nheld\nf");
      verify();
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
