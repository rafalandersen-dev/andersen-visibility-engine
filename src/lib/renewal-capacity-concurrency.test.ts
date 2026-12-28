import { execFile, execFileSync } from "node:child_process";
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
import {
  deniedBatch,
  fixture,
  owner,
  reviewFixture,
  rollback,
  seed,
  stage,
} from "../../scripts/renewal-capacity-review/fixture";

// Only the hosted Linux job may create a cluster. No dependency installs,
// system service, inherited libpq connection parameters or TCP listeners.
const env = { PATH: "/usr/bin:/bin", LANG: "C", LC_ALL: "C" };
const requiredJob =
  process.env.GITHUB_ACTIONS === "true" && process.env.GITHUB_JOB === "frozen-locks";
function hostedPostgres() {
  if (
    process.platform !== "linux" ||
    !requiredJob ||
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

it.skipIf(!requiredJob)(
  "a new project waits for a concurrent plan change and honors the committed lower limit",
  async () => {
    // A missing hosted prerequisite must fail this job, never silently skip the race.
    if (!bin)
      throw new Error("Hosted disposable PostgreSQL is unavailable for renewal verification");
    const dir = mkdtempSync("/tmp/milo-renewal-");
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
      sql(fixture);
      const guards =
        "SELECT prosrc FROM pg_proc WHERE proname IN ('enforce_workspace_project_cap','workspace_entities_project_cap') ORDER BY proname;";
      const original = sql(guards);
      sql([reviewFixture, stage, seed].join("\n"));

      // psql closes the result file before entering the DO block. Keep the
      // transaction open until the server confirms the second backend is
      // actually blocked by THIS transaction. No ordering by elapsed time.
      writeFileSync(
        script,
        `BEGIN;
      UPDATE public.entitlements SET plan_id='starter' WHERE user_id='${owner}';
      SELECT true
      \\g ${ready}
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
          if (Date.now() > deadline) throw Error("Plan change did not reach the lock");
          await delay(20);
        }
        expect(readFileSync(ready, "utf8").trim()).toBe("t");
        return sql(`BEGIN; SET LOCAL application_name='milo_second';
        ${deniedBatch}
        SELECT count(*) FROM public.workspace_entities WHERE collection='projects';
        COMMIT;`);
      })();
      const [a, b] = await Promise.allSettled([leader, follower]);
      if (a.status === "rejected") throw a.reason;
      if (b.status === "rejected") throw b.reason;
      expect(a.value.stdout.trim()).toBe("blocked");
      expect(b.value).toBe("1");
      expect(sql(`SELECT plan_id FROM public.entitlements WHERE user_id='${owner}';`)).toBe(
        "starter",
      );
      sql([reviewFixture, rollback].join("\n"));
      expect(sql(guards)).toBe(original);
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
