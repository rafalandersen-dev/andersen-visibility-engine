// Test-only reviewed slot cancellation. Neither proposal is a migration.
// PGlite checks serialized outcomes on every runner. Only GitHub-hosted Linux
// starts an isolated PostgreSQL server to establish genuine lock contention.
import { PGlite } from "@electric-sql/pglite";
import { execFile, execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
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
import { afterAll, beforeAll, describe, expect, it } from "vitest";
// Only the hosted Linux job may create a cluster. No dependency installs,
// system service, inherited libpq connection parameters or TCP listeners.
const env = { PATH: "/usr/bin:/bin", LANG: "C", LC_ALL: "C" };
const hosted =
  process.platform === "linux" &&
  process.env.GITHUB_ACTIONS === "true" &&
  process.env.RUNNER_ENVIRONMENT === "github-hosted";
function hostedPostgres() {
  if (!hosted || !process.getuid?.()) throw Error("Requires non-root GitHub-hosted Linux");
  const dir = execFileSync("pg_config", ["--bindir"], {
    env,
    encoding: "utf8",
    timeout: 3000,
  }).trim();
  if (!isAbsolute(dir)) throw Error("Invalid PostgreSQL tools path");
  for (const name of ["initdb", "postgres", "pg_ctl", "psql"])
    accessSync(join(dir, name), constants.X_OK);
  return dir;
}
function proposal(name: string, digest: string) {
  const script = readFileSync(join("scripts/qa", name), "utf8");
  if (createHash("sha256").update(script).digest("hex") !== digest)
    throw Error("Unexpected proposal content in " + name);
  return script;
}
const migration = (name: string) => readFileSync(join("supabase/migrations", name), "utf8");
function section(name: string, start: string, end: string) {
  const text = migration(name);
  const a = text.indexOf(start),
    b = text.indexOf(end, a);
  if (a < 0 || b <= a) throw Error("Missing migration boundaries in " + name);
  return text.slice(a, b);
}
const json = (obj: unknown) => "'" + JSON.stringify(obj).replaceAll("'", "''") + "'::jsonb";

const period = "week:2099-10-19";
const nextPeriod = "week:2099-10-26";
const instant = "2099-10-25T00:30:00.123Z";

// Isolate the queue from cron, and take the current lease / stage RPCs and
// policy schema without unrelated monetary admission or deployment preflights.
// No observation windows or paid work are provisioned in this fixture.
function schema() {
  const windows = "20261028170000_bounded_weekly_test_windows.sql";
  return [
    "BEGIN;",
    `CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
     CREATE SCHEMA auth; CREATE TABLE auth.users(id uuid PRIMARY KEY);
     CREATE TABLE public.workspace_meta(user_id uuid PRIMARY KEY, rev bigint DEFAULT 0);
     CREATE TABLE public.workspace_entities(user_id uuid,collection text,entity_id text,data jsonb DEFAULT '{}',PRIMARY KEY(user_id,collection,entity_id));
     CREATE TABLE public.ai_generation_usage_receipts(id uuid PRIMARY KEY,user_id uuid,native_attempt_id uuid);
     CREATE TABLE public.ai_generation_results(receipt_id uuid PRIMARY KEY,user_id uuid,payload jsonb,discarded_at timestamptz);`,
    section(
      "20260719120000_scheduled_publishes.sql",
      "-- 1. The queue.",
      "-- 3. Cron shared secret",
    ),
    migration("20260907190000_auto_scheduler_leases.sql"),
    migration("20260909200000_project_knowledge.sql"),
    migration("20260910150000_weekly_preparation.sql"),
    migration("20260910170000_publication_approval.sql"),
    migration("20260910180000_weekly_executor.sql"),
    migration("20260910200000_publication_evidence.sql"),
    section(windows, "CREATE TABLE public.weekly_test_windows (", "-- Registration, read and stop"),
    section(
      windows,
      "CREATE OR REPLACE FUNCTION public.claim_auto_scheduler_lease(",
      "-- Monetary admission",
    ),
    migration("20261228160000_publication_send_holds.sql"),
    proposal(
      "standalone-draft-reservations-proposal.sql",
      "f4e5179556452b91809c8ee7a2976a04298e33d4d0ca401fee44b15812090cc2",
    ),
    proposal(
      "reviewed-weekly-slot-proposal.sql",
      "01922ff9f5ec766a3c1fb2982558574710553212c444c447edef1189243d907e",
    ),
    // A separate observer verifies the exact account lock before starting a
    // contender. No grant to service_role or the browser roles is needed.
    `CREATE FUNCTION public.fixture_account_busy(u uuid) RETURNS boolean
     LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
     BEGIN
       PERFORM 1 FROM public.workspace_meta WHERE user_id=u FOR UPDATE NOWAIT;
       IF NOT FOUND THEN RAISE EXCEPTION 'fixture_account_missing'; END IF;
       RETURN false;
     EXCEPTION WHEN lock_not_available THEN RETURN true;
     END; $$;
     REVOKE ALL ON FUNCTION public.fixture_account_busy(uuid) FROM PUBLIC,anon,authenticated,service_role;`,
    // Test-only invoker. Use the real claim, begin, mark-unknown and release
    // functions so a stale confirmation fails even after the worker is gone.
    `CREATE FUNCTION public.fixture_add_stage(u uuid) RETURNS boolean
     LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
     DECLARE t uuid; s jsonb;
     BEGIN
       t := public.claim_auto_scheduler_lease(u,'p','${period}');
       s := public.begin_weekly_preparation_stage(u,'p',t,1,'${instant}','content',repeat('a',64));
       IF s->>'acquired' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'fixture_stage_missing'; END IF;
       IF public.finish_weekly_preparation_stage(u,'p',(s->>'requestId')::uuid,repeat('a',64),NULL)
         IS NOT TRUE THEN RAISE EXCEPTION 'fixture_finish_failed'; END IF;
       RETURN public.release_auto_scheduler_lease(u,'p',t);
     END; $$;
     REVOKE ALL ON FUNCTION public.fixture_add_stage(uuid) FROM PUBLIC,anon,authenticated;
     GRANT EXECUTE ON FUNCTION public.fixture_add_stage(uuid) TO service_role;`,
    "COMMIT;",
  ].join("\n");
}

// A different exception, timeout or a false return is not the expected hold.
// The inner exception block rolls back a losing contender's speculative claim.
function refusal(
  operation: string,
  error: string,
  condition: "raise_exception" | "serialization_failure" = "raise_exception",
) {
  return `DO $held$
    BEGIN
      BEGIN
        PERFORM ${operation};
      EXCEPTION WHEN ${condition} THEN
        IF SQLERRM <> '${error}' THEN RAISE; END IF;
        RETURN;
      END;
      RAISE EXCEPTION 'Missing expected refusal';
    END;
    $held$;
    SELECT true AS ok`;
}
const orderings = [
  "double cancel",
  "stage first",
  "cancel before stage",
  "lease first",
  "cancel before lease",
  "queue first",
  "cancel before queue",
] as const;

function scenario(order: (typeof orderings)[number]) {
  const owner = randomUUID(),
    request = randomUUID(),
    output = randomUUID(),
    token = randomUUID();
  const state = order === "double cancel" ? "unknown" : "retained";
  const status = state === "unknown" ? "unknown" : "released";
  const review = {
    projectId: "p",
    weekStart: period.slice(5),
    timeZone: "Europe/Stockholm",
    revision: 1,
    publishAt: instant,
    entries: [
      {
        requestId: request,
        outputId: output,
        stage: "research",
        state,
        deliveredAt: null,
        outputChanged: false,
      },
    ],
  };
  const seed = `BEGIN;
  INSERT INTO auth.users VALUES ('${owner}');
  INSERT INTO public.workspace_meta(user_id) VALUES ('${owner}');
  INSERT INTO public.workspace_entities VALUES
    ('${owner}','projects','p','{"autoScheduler":{"enabled":true}}'),
    ('${owner}','content','${owner}','{"projectId":"p","status":"Approved"}');
  DO $seed$ BEGIN
    PERFORM public.set_project_scheduler_control('${owner}','p',0,'weekly',
      '{"preparationWeekday":5,"preparationTime":"16:00","reviewLeadHours":48}');
    PERFORM public.set_publication_approval('${owner}','p','${owner}',1,repeat('b',64),true);
  END; $seed$;
  INSERT INTO public.auto_scheduler_leases(user_id,project_id,planned_period,token,status,lease_until,finished_at)
    VALUES ('${owner}','p','${period}','${token}','${status}',now()-interval '1 minute',now()-interval '1 minute');
  INSERT INTO public.weekly_preparation_stages(user_id,project_id,publish_at,stage,period,control_revision,lease_token,request_id,output_id,input_hash,state)
    VALUES ('${owner}','p','${instant}','research','${period}',1,'${token}','${request}','${output}',repeat('c',64),'${state}');
  COMMIT;`;
  const cancel = `public.cancel_reviewed_weekly_slot('${owner}','p',${json(review)})`;
  const add = `public.fixture_add_stage('${owner}')`;
  const book = `public.schedule_approved_publication('${owner}','p','${owner}',1,repeat('b',64),'${instant}')`;
  const claim = `public.claim_auto_scheduler_lease('${owner}','p','${nextPeriod}') IS NOT NULL`;
  const result = (op: string) => `SELECT ${op} AS ok`;
  const plans = {
    "double cancel": [result(cancel), result(cancel), false],
    "stage first": [result(add), result(cancel), false],
    "cancel before stage": [result(cancel), refusal(add, "weekly_slot_cancelled"), true],
    "lease first": [result(claim), result(cancel), false],
    "cancel before lease": [result(cancel), result(claim), true],
    "queue first": [
      result(`(${book}->>'status')='pending'`),
      refusal(cancel, "weekly_cancel_queue_first"),
      true,
    ],
    "cancel before queue": [result(cancel), refusal(book, "schedule_approval_changed"), true],
  } as const;
  const [lead, follow, expectedResult] = plans[order];
  const cancelled = order === "double cancel" || order.startsWith("cancel before");
  const active = order === "lease first" || order === "cancel before lease";
  const check = `SELECT json_build_object(
    'revision',(SELECT rev FROM public.workspace_meta WHERE user_id='${owner}'),
    'stages',(SELECT json_agg(json_build_array(stage,state) ORDER BY stage) FROM public.weekly_preparation_stages WHERE user_id='${owner}'),
    'lease',(SELECT json_build_array(planned_period,status,token='${token}'::uuid) FROM public.auto_scheduler_leases WHERE user_id='${owner}'),
    'queue',(SELECT json_agg(json_build_array(status,attempts)) FROM public.scheduled_publishes WHERE user_id='${owner}')
  ) AS summary;`;
  const expected = {
    revision: cancelled ? 2 : 1,
    stages:
      order === "stage first"
        ? [
            ["content", "unknown"],
            ["research", "retained"],
          ]
        : [["research", cancelled ? "cancelled" : "retained"]],
    lease: active ? [nextPeriod, "active", false] : [period, "released", order !== "stage first"],
    queue: order === "queue first" ? [["pending", 0]] : null,
  };
  const accountBusy = `SELECT public.fixture_account_busy('${owner}') AS busy;`;
  return {
    seed,
    accountBusy,
    lead,
    follow,
    expectedResult,
    check,
    expected,
    end: "COMMIT" as const,
  };
}

// The last acknowledgement can arrive after an owner has reviewed an expired
// attempt. A committed cancellation must reject that acknowledgement without
// deleting the retained provider output. A committed acknowledgement instead
// invalidates the stale selection. Neither may affect the repeated local hour.
const lateOrders = [
  { title: "finish then stale cancellation", first: "finish", end: "COMMIT", cancelled: false },
  { title: "cancellation then late finish", first: "cancel", end: "COMMIT", cancelled: true },
  {
    title: "rolled-back finish then cancellation",
    first: "finish",
    end: "ROLLBACK",
    cancelled: true,
  },
  {
    title: "rolled-back cancellation then finish",
    first: "cancel",
    end: "ROLLBACK",
    cancelled: false,
  },
] as const;
type End = "COMMIT" | "ROLLBACK";
function lateScenario(order: (typeof lateOrders)[number], held: boolean) {
  const owner = randomUUID(),
    token = randomUUID(),
    receipt = randomUUID();
  const research = {
    requestId: randomUUID(),
    outputId: randomUUID(),
    stage: "research",
    state: "retained",
    deliveredAt: null,
    outputChanged: false,
  };
  const content = {
    requestId: randomUUID(),
    outputId: randomUUID(),
    stage: "content",
    state: "unknown",
    deliveredAt: null,
    outputChanged: false,
  };
  const other = { requestId: randomUUID(), outputId: randomUUID() };
  const review = {
    projectId: "p",
    weekStart: period.slice(5),
    timeZone: "Europe/Stockholm",
    revision: 1,
    publishAt: instant,
    entries: [research, content],
  };
  const later = "2099-10-25T01:30:00.123Z";
  const article = { projectId: "p", kind: "content", assetId: content.outputId };
  const leaseStatus = order.cancelled && !held ? "released" : "unknown";
  const seed = `BEGIN;
    INSERT INTO auth.users VALUES ('${owner}');
    INSERT INTO public.workspace_meta(user_id) VALUES ('${owner}');
    INSERT INTO public.workspace_entities VALUES
      ('${owner}','projects','p','{"autoScheduler":{"enabled":true}}');
    DO $seed$ BEGIN
      PERFORM public.set_project_scheduler_control('${owner}','p',0,'weekly',
        '{"preparationWeekday":5,"preparationTime":"16:00","reviewLeadHours":48}');
    END; $seed$;
    INSERT INTO public.auto_scheduler_leases(user_id,project_id,planned_period,token,status,lease_until,finished_at)
      VALUES ('${owner}','p','${period}','${token}','unknown',now()-interval '1 minute',now()-interval '1 minute');
    INSERT INTO public.weekly_preparation_stages(user_id,project_id,publish_at,stage,period,control_revision,lease_token,request_id,output_id,input_hash,state,result)
      VALUES ('${owner}','p','${instant}','research','${period}',1,'${token}','${research.requestId}','${research.outputId}',repeat('b',64),'retained','{"prior":true}'),
        ('${owner}','p','${instant}','content','${period}',1,'${token}','${content.requestId}','${content.outputId}',repeat('a',64),'running',NULL),
        ('${owner}','p','${later}','research','${period}',1,'${token}','${other.requestId}','${other.outputId}',repeat('c',64),'${held ? "unknown" : "retained"}',${held ? "NULL" : json({ later: true })});
    INSERT INTO public.ai_generation_usage_receipts VALUES ('${receipt}','${owner}','${content.requestId}');
    INSERT INTO public.ai_generation_results VALUES ('${receipt}','${owner}',${json(article)},NULL);
    INSERT INTO public.scheduled_publishes (user_id,project_id,asset_id,publish_at,status,attempts,published_at)
      VALUES ('${owner}','p','history','2098-09-10T09:00:00Z','published',1,'2098-09-10T09:00:01Z');
    COMMIT;`;
  const cancel = `public.cancel_reviewed_weekly_slot('${owner}','p',${json(review)})`;
  const finish = `public.finish_weekly_preparation_stage('${owner}','p','${content.requestId}',repeat('a',64),${json({ receiptId: receipt })})`;
  const lead = `SELECT ${order.first === "finish" ? finish : cancel} AS ok`;
  const follow =
    order.first === "finish"
      ? `SELECT ${cancel} AS ok`
      : order.cancelled
        ? refusal(finish, "weekly_stage_changed", "serialization_failure")
        : `SELECT ${finish} AS ok`;
  const check = `SELECT json_build_object(
    'revision',(SELECT rev FROM public.workspace_meta WHERE user_id='${owner}'),
    'sameWallTime',('${instant}'::timestamptz AT TIME ZONE 'Europe/Stockholm')=('${later}'::timestamptz AT TIME ZONE 'Europe/Stockholm'),
    'stages',(SELECT json_agg(json_build_array(request_id,output_id,publish_at=CASE WHEN request_id='${other.requestId}'::uuid THEN '${later}'::timestamptz ELSE '${instant}'::timestamptz END,state,result) ORDER BY publish_at,stage)
      FROM public.weekly_preparation_stages WHERE user_id='${owner}'),
    'lease',(SELECT json_build_array(planned_period,status,token='${token}'::uuid,finished_at=lease_until) FROM public.auto_scheduler_leases WHERE user_id='${owner}'),
    'retained',(SELECT json_agg(json_build_array(u.id,u.native_attempt_id,r.payload,r.discarded_at))
      FROM public.ai_generation_usage_receipts u JOIN public.ai_generation_results r ON r.user_id=u.user_id AND r.receipt_id=u.id WHERE u.user_id='${owner}'),
    'queue',(SELECT json_agg(json_build_array(asset_id,status,attempts,published_at='2098-09-10T09:00:01Z'::timestamptz)) FROM public.scheduled_publishes WHERE user_id='${owner}')
    ) AS summary;`;
  const expected = {
    revision: order.cancelled ? 2 : 1,
    sameWallTime: true,
    stages: [
      [
        content.requestId,
        content.outputId,
        true,
        order.cancelled ? "cancelled" : "retained",
        order.cancelled ? null : { receiptId: receipt },
      ],
      [
        research.requestId,
        research.outputId,
        true,
        order.cancelled ? "cancelled" : "retained",
        { prior: true },
      ],
      [
        other.requestId,
        other.outputId,
        true,
        held ? "unknown" : "retained",
        held ? null : { later: true },
      ],
    ],
    lease: [period, leaseStatus, true, leaseStatus === "unknown"],
    retained: [[receipt, content.requestId, article, null]],
    queue: [["history", "published", 1, true]],
  };
  const accountBusy = `SELECT public.fixture_account_busy('${owner}') AS busy;`;
  return {
    seed,
    accountBusy,
    lead,
    follow,
    expectedResult: order.first === "cancel" || order.cancelled,
    check,
    expected,
    end: order.end,
  };
}
const cases = [
  ...orderings.map((order) => ({ title: order, setup: () => scenario(order) })),
  ...lateOrders.flatMap((order) =>
    [false, true].map((held) => ({
      title: (held ? "held peer, " : "saved peer, ") + order.title,
      setup: () => lateScenario(order, held),
    })),
  ),
];

describe("weekly slot serial outcomes in PGlite", () => {
  let db: PGlite;
  beforeAll(async () => {
    db = new PGlite();
    expect((await db.exec(schema())).flatMap((r) => r.rows)).toEqual([]);
  }, 30000);
  afterAll(async () => {
    await db?.close();
  });
  async function action(sql: string, end: End = "COMMIT") {
    const results = await db.exec(`BEGIN; SET LOCAL ROLE service_role; ${sql}; ${end};`);
    return results.flatMap((r) => r.rows);
  }
  it.each(cases)("$title", async ({ setup }) => {
    const c = setup();
    expect((await db.exec(c.seed)).flatMap((r) => r.rows)).toEqual([]);
    expect((await db.query(c.accountBusy)).rows).toEqual([{ busy: false }]);
    expect(await action(c.lead, c.end)).toEqual([{ ok: true }]);
    expect(await action(c.follow)).toEqual([{ ok: c.expectedResult }]);
    expect((await db.query(c.check)).rows).toEqual([{ summary: c.expected }]);
  });
});

it.skipIf(!hosted)(
  "observes weekly cancellation, stage, lease, booking and late finish contention, including rollbacks, on two PostgreSQL backends",
  async () => {
    const bin = hostedPostgres();
    const dir = mkdtempSync("/tmp/milo-weekly-pg-");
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
      accountBusy: string,
      lead: string,
      follow: string,
      expected: "f" | "t",
      end: End,
    ) => {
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
            WHERE application_name='milo_weekly_second' AND wait_event_type='Lock'
              AND pg_backend_pid()=ANY(pg_blocking_pids(pid))
          );
          IF clock_timestamp() >= deadline THEN RAISE EXCEPTION 'No competing lock observed'; END IF;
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
        while (!existsSync(ready) || !readFileSync(ready, "utf8").trim()) {
          if (Date.now() > deadline) throw Error("First transaction did not reach its lock");
          await delay(20);
        }
        expect(readFileSync(ready, "utf8").trim()).toBe("t");
        expect(sql(accountBusy)).toBe("t");
        return sql(`BEGIN; SET LOCAL application_name='milo_weekly_second'; SET LOCAL ROLE service_role;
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

      expect(sql(schema())).toBe("");
      for (const { title: order, setup } of cases) {
        const c = setup();
        expect(sql(c.seed), order).toBe("");
        try {
          await race(c.accountBusy, c.lead, c.follow, c.expectedResult ? "t" : "f", c.end);
        } catch (cause) {
          throw new Error("Weekly contention case failed, " + order, { cause });
        }
        expect(JSON.parse(sql(c.check)), order).toEqual(c.expected);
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
