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
import { setupStudyRace } from "./study-race-fixture";
import { PGlite } from "@electric-sql/pglite";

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
it("requires a real database in the hosted Linux job", () => {
  if (
    process.platform === "linux" &&
    process.env.GITHUB_ACTIONS === "true" &&
    process.env.RUNNER_ENVIRONMENT === "github-hosted"
  )
    expect(bin).not.toBe("");
  else expect(bin).toBe("");
});
const fixture = setupStudyRace;
type Fixture = ReturnType<typeof fixture>;
const state = (f: Fixture, id: string) => `SELECT
  (SELECT count(*) FROM public.lab_transition)=1 AND
  (SELECT count(*) FROM public.citation_panels WHERE document->>'status'='locked')=2 AND
  (SELECT count(*) FROM public.ai_answer_evidence)=0 AND
  EXISTS(SELECT 1 FROM public.lab_transition WHERE user_id='${f.owner}' AND project_id='${f.project}'
     AND prior_panel='${f.archive}' AND prior_version=2 AND active_panel='${id}' AND active_version=2)`;
const revise = (
  f: Fixture,
) => `SELECT public.save_citation_panel_draft('${f.owner}','${f.project}','${f.a}',1,
 (SELECT document||'{"version":2}'::jsonb FROM public.citation_panels WHERE panel_id='${f.a}' AND version=1)) IS NOT NULL`;
const removePrompt = (f: Fixture) =>
  `SELECT public.remove_ai_answer_evidence('${f.owner}','${f.project}','prompt','${f.prompt}')`;
const baseline = (f: Fixture) =>
  `SELECT document::text FROM public.citation_panels WHERE panel_id='${f.archive}' AND version=2`;
const allowed = `SELECT bool_and(NOT has_function_privilege(r,'public.lab_restart(uuid,text,uuid,integer,uuid,integer,jsonb,jsonb,jsonb)','execute')
 AND NOT has_table_privilege(r,'public.lab_transition','SELECT,INSERT,UPDATE,DELETE'))
 FROM unnest(ARRAY['anon','authenticated','service_role']) r`;

it.each([
  ["new model", { changeModel: true }, "study_method_changed"],
  ["different language, fresh binding", { promptLanguage: "Polish" }, "study_language_changed"],
  ["different region", { promptLanguage: "en-US" }, "study_language_changed"],
  ["missing language", { promptLanguage: " " }, "study_language_changed"],
  [
    "ambiguous Stockholm cutoff",
    { firstSlot: "2099-09-27T00:30:00.000Z" },
    "study_boundary_invalid",
  ],
  [
    "nonexistent Stockholm cutoff",
    { firstSlot: "2099-03-01T01:30:00.000Z" },
    "study_boundary_invalid",
  ],
] as const)(
  "refuses %s directly at approval",
  async (_label, options, reason) => {
    const f = fixture(options),
      db = new PGlite();
    try {
      await db.exec(f.setup);
      await expect(db.query(f.restartA)).rejects.toThrow(reason);
      expect((await db.query("SELECT count(*)::int AS n FROM public.lab_transition")).rows).toEqual(
        [{ n: 0 }],
      );
    } finally {
      await db.close();
    }
  },
  30000,
);

it("exercises unchanged admission, cancellation, rollback and identity checks in one local session", async () => {
  const f = fixture(),
    db = new PGlite();
  try {
    await db.exec(f.setup);
    const check = async (statement: string) =>
      expect((await db.query("SELECT (" + statement + ") AS ok")).rows).toEqual([{ ok: true }]);
    await check(allowed);
    await expect(db.query(f.original)).rejects.toThrow("citation_discovery_baseline_exists");
    const saved = (await db.query(baseline(f))).rows;
    for (const [lead, follow, reason] of [
      [f.restartA, f.restartB, "study_history_ambiguous"],
      [f.restartB, f.restartA, "study_history_ambiguous"],
      [f.restartA, f.restartA, "citation_panel_changed"],
      [revise(f), f.restartA, "citation_panel_changed"],
      [removePrompt(f), f.restartB, "citation_question_unbound"],
    ]) {
      await db.exec("BEGIN");
      try {
        await check(lead);
        await expect(db.query(follow)).rejects.toThrow(reason);
      } finally {
        await db.exec("ROLLBACK");
      }
    }
    await db.exec("BEGIN ISOLATION LEVEL REPEATABLE READ");
    try {
      await expect(db.query(f.restartA)).rejects.toThrow("study_fresh_snapshot_required");
    } finally {
      await db.exec("ROLLBACK");
    }
    await check(f.restartB);
    await check(state(f, f.b));
    expect((await db.query(baseline(f))).rows).toEqual(saved);
  } finally {
    await db.close();
  }
}, 30000);

it.skipIf(!bin)(
  "serializes replacement approvals in independent PostgreSQL sessions",
  async () => {
    const f = setupStudyRace();
    const dir = mkdtempSync("/tmp/milo-study-pg-");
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
        `-h '' -p 57469 -k ${dir} -c unix_socket_permissions=0700`,
        "start",
      );
      expect(
        sql(
          "SELECT current_setting('listen_addresses') = '' AND inet_server_addr() IS NULL; SHOW data_directory;",
        ),
      ).toBe("t\n" + data);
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
            WHERE application_name='study_contender' AND wait_event_type='Lock'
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
          return sql(`BEGIN; SET LOCAL application_name='study_contender';
        ${after}; COMMIT;`);
        })();
        const [a, b] = await Promise.allSettled([leader, follower]);
        if (a.status === "rejected") throw a.reason;
        if (b.status === "rejected") throw b.reason;
        expect(a.value.stdout.trim()).toBe("blocked");
        return b.value;
      };

      // Build the schema once, then clone the idle seed for every race. Each
      // blocked operation must wait on the first transaction before it finishes.
      sql("CREATE DATABASE study_seed");
      const selectFixtureDatabase = (name: string) => {
        client[client.length - 1] = name;
      };
      selectFixtureDatabase("study_seed");
      sql(f.setup);
      expect(sql(allowed)).toBe("t");
      expect(sql("SHOW transaction_isolation")).toBe("read committed");
      const archived = sql(baseline(f));
      expect(archived.length).toBeGreaterThan(0);
      expect(() => sql(f.original)).toThrow(/citation_discovery_baseline_exists/);
      const cases = [
        { leader: f.restartA, follower: f.restartB, winner: f.a, error: "study_history_ambiguous" },
        { leader: f.restartB, follower: f.restartA, winner: f.b, error: "study_history_ambiguous" },
        { leader: f.restartA, follower: f.restartA, winner: f.a, error: "citation_panel_changed" },
        { leader: f.restartA, follower: f.restartB, winner: f.b, rollback: true },
        { leader: revise(f), follower: f.restartA, error: "citation_panel_changed" },
        { leader: removePrompt(f), follower: f.restartB, error: "citation_question_unbound" },
        { leader: removePrompt(f), follower: f.restartA, winner: f.a, rollback: true },
      ];
      for (const [index, c] of cases.entries()) {
        selectFixtureDatabase("postgres");
        const name = "study_case_" + index;
        sql("CREATE DATABASE " + name + " TEMPLATE study_seed");
        selectFixtureDatabase(name);
        const run = race(c.leader, c.follower, c.rollback ? "ROLLBACK" : "COMMIT");
        if (c.error) await expect(run).rejects.toThrow(c.error);
        else expect(await run).toBe("t");
        expect(sql(baseline(f))).toBe(archived);
        if (c.winner) expect(sql(state(f, c.winner))).toBe("t");
        else
          expect(
            sql(`SELECT count(*) FROM lab_transition;
            SELECT count(*) FROM citation_panels WHERE document->>'status'='locked';
            SELECT count(*) FROM ai_answer_evidence`),
          ).toBe("0\n1\n0");
      }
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
