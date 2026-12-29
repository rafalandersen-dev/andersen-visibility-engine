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

// Use only the hosted runner's native tools and a new private Unix socket.
// No inherited libpq settings, provider, application clients or remote service.
const hosted =
  process.platform === "linux" &&
  process.env.GITHUB_ACTIONS === "true" &&
  process.env.RUNNER_ENVIRONMENT === "github-hosted";
const env = { PATH: "/usr/bin:/bin", LANG: "C", LC_ALL: "C" };
function hostedPostgres() {
  if (!hosted || !process.getuid?.()) throw Error("Requires non-root GitHub-hosted Linux");
  const bin = execFileSync("pg_config", ["--bindir"], {
    env,
    encoding: "utf8",
    timeout: 3000,
  }).trim();
  if (!isAbsolute(bin)) throw Error("Invalid PostgreSQL tools path");
  for (const name of ["initdb", "postgres", "pg_ctl", "psql"])
    accessSync(join(bin, name), constants.X_OK);
  return bin;
}
const migrations = [
  "20260719160000_ai_usage.sql",
  "20260907110000_ai_usage_fail_closed.sql",
  "20260909150000_generation_usage_receipts.sql",
];
const service = "SET LOCAL ROLE service_role;";
const period = "2027-01";
const identity = () => ({ receipt: randomUUID(), attempt: randomUUID() });
type Claim = ReturnType<typeof identity>;
function request(owner: string, id: Claim) {
  return `SELECT row_to_json(c) FROM (
    SELECT current_user AS actor, r.* FROM public.claim_generation_usage(
      '${id.receipt}', '${owner}', '${period}', 'imageGeneration', 120,
      'generateArticleImageCore', '${id.attempt}'
    ) r
  ) c`;
}
const outcome = (id: Claim, allowed: boolean) => ({
  actor: "service_role",
  receipt_id: id.receipt,
  allowed,
  used: 120,
  cap: 120,
  claim_status: allowed ? "reserved" : "denied",
});

it.skipIf(!hosted)(
  "blocks a second weekly image on the last allowance, denies it on commit and admits it on rollback",
  async () => {
    const bin = hostedPostgres();
    const schema = [
      "CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;",
      "GRANT USAGE ON SCHEMA public TO service_role;",
      ...migrations.map((name) => readFileSync(join("supabase/migrations", name), "utf8")),
    ].join("\n");
    const dir = mkdtempSync("/tmp/milo-image-pg-");
    const data = join(dir, "data");
    const options = {
      cwd: dir,
      env: {
        ...env,
        HOME: dir,
        PGCONNECT_TIMEOUT: "4",
        PGOPTIONS:
          "-c statement_timeout=15000 -c lock_timeout=12000 -c idle_in_transaction_session_timeout=20000",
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
      "57472",
      "-d",
      "postgres",
    ];
    const sql = (input: string) => run("psql", client, input);
    const control = (...args: string[]) => run("pg_ctl", ["-D", data, "-w", "-t", "10", ...args]);

    async function race(end: "COMMIT" | "ROLLBACK") {
      const owner = randomUUID(),
        first = identity(),
        second = identity();
      const ready = join(dir, end + ".ready"),
        script = join(dir, end + ".sql");
      const followerName = "milo_image_" + second.attempt;
      expect(
        sql(`BEGIN; ${service}
      SELECT used, allowed FROM public.claim_ai_usage('${owner}','${period}','imageGeneration',120,119);
      COMMIT;`),
      ).toBe("119|t");

      // Distinct receipts and native attempts contend on the same usage counter,
      // never on replay of an idempotency key. A timed delay is not proof of overlap.
      writeFileSync(
        script,
        `BEGIN;
      ${service}
      ${request(owner, first)}
      \\g ${ready}
      RESET ROLE;
      DO $wait$
      DECLARE deadline timestamptz := clock_timestamp() + interval '8 seconds';
      BEGIN
        LOOP
          PERFORM pg_stat_clear_snapshot();
          EXIT WHEN EXISTS (
            SELECT 1 FROM pg_stat_activity
            WHERE application_name='${followerName}' AND wait_event_type='Lock'
            AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
          );
          IF clock_timestamp() >= deadline THEN RAISE EXCEPTION 'No competing image claim observed'; END IF;
          PERFORM pg_sleep(0.02);
        END LOOP;
      END;
      $wait$;
      SELECT 'blocked';
      ${end};`,
      );
      const leader = promisify(execFile)(join(bin, "psql"), [...client, "-f", script], options);
      const follower = (async () => {
        const deadline = Date.now() + 7000;
        while (!existsSync(ready) || !readFileSync(ready, "utf8").endsWith("\n")) {
          if (Date.now() >= deadline) throw Error("First claim did not reserve the last image");
          await delay(20);
        }
        expect(JSON.parse(readFileSync(ready, "utf8"))).toEqual(outcome(first, true));
        return sql(`BEGIN; SET LOCAL application_name='${followerName}'; ${service}
        ${request(owner, second)}; COMMIT;`);
      })();
      const [a, b] = await Promise.allSettled([leader, follower]);
      if (a.status === "rejected") throw a.reason;
      if (b.status === "rejected") throw b.reason;
      expect(a.value.stdout.trim()).toBe("blocked");
      const rolledBack = end === "ROLLBACK";
      expect(JSON.parse(b.value)).toEqual(outcome(second, rolledBack));

      // Inspect the durable counter and all receipts from a fresh connection.
      // A rolled-back first claim must leave neither a charge nor a receipt.
      expect(sql(`SELECT period,bucket,used FROM public.ai_usage WHERE user_id='${owner}';`)).toBe(
        period + "|imageGeneration|120",
      );
      const rows = sql(`BEGIN; ${service}
      SELECT id,native_attempt_id,period,bucket,operation,claim_cap,units,state,settled_at IS NOT NULL
      FROM public.ai_generation_usage_receipts WHERE user_id='${owner}';
      COMMIT;`)
        .split("\n")
        .sort();
      const receipt = (id: Claim, allowed: boolean) =>
        `${id.receipt}|${id.attempt}|${period}|imageGeneration|generateArticleImageCore|120|1|${allowed ? "reserved|f" : "denied|t"}`;
      expect(rows).toEqual(
        rolledBack
          ? [receipt(second, true)]
          : [receipt(first, true), receipt(second, false)].sort(),
      );
    }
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
        `-h '' -p 57472 -k ${dir} -c unix_socket_permissions=0700`,
        "start",
      );
      expect(
        sql(
          "SELECT current_setting('listen_addresses') = '' AND inet_server_addr() IS NULL; SHOW data_directory;",
        ),
      ).toBe("t\n" + data);
      sql(schema);
      await race("COMMIT");
      await race("ROLLBACK");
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
