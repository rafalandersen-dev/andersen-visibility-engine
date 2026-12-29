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
import { expect, it, vi } from "vitest";
import { runScheduledPublishes } from "./publish-cron.server";

const io = vi.hoisted(() => ({ rpc: vi.fn(), from: vi.fn(), send: vi.fn(), failure: vi.fn() }));
vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: { rpc: io.rpc, from: io.from },
}));
vi.mock("./publish.server", () => ({
  publishAssetServerSide: io.send,
  recordScheduledPublishFailure: io.failure,
  isPermanentPublishError: () => true,
}));

// Only a fresh, private socket on a hosted Linux runner. Never inherit a
// database address, credentials or libpq configuration from the runner.
const env = { PATH: "/usr/bin:/bin", LANG: "C", LC_ALL: "C" };
function hostedPostgres() {
  if (
    process.platform !== "linux" ||
    process.env.GITHUB_ACTIONS !== "true" ||
    process.env.RUNNER_ENVIRONMENT !== "github-hosted" ||
    !process.getuid?.()
  )
    return "";
  try {
    const dir = execFileSync("pg_config", ["--bindir"], {
      env,
      encoding: "utf8",
      timeout: 3000,
    }).trim();
    if (!isAbsolute(dir)) return "";
    for (const name of ["initdb", "postgres", "pg_ctl", "psql"]) {
      accessSync(join(dir, name), constants.X_OK);
    }
    return dir;
  } catch {
    return "";
  }
}
const bin = hostedPostgres();

const migration = (name: string) =>
  readFileSync(join("supabase/migrations", name + ".sql"), "utf8");
function section(file: string, start: string, end: string) {
  const a = file.indexOf(start),
    b = file.indexOf(end, a);
  if (a < 0 || b <= a) throw Error("Queue migration section changed");
  return file.slice(a, b);
}
function schema() {
  const first = migration("20260719120000_scheduled_publishes");
  const weekly = migration("20260910180000_weekly_executor");
  return [
    `
  CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
  CREATE TABLE public.publication_approvals(user_id uuid,project_id text,asset_id text,approved boolean);
  CREATE TABLE public.workspace_entities(user_id uuid,collection text,entity_id text,data jsonb);
  CREATE TABLE public.workspace_meta(user_id uuid,rev bigint);`,
    section(first, "CREATE TABLE IF NOT EXISTS public.scheduled_publishes", "-- 2. Atomic claim"),
    section(
      first,
      "CREATE OR REPLACE FUNCTION public.reap_stale_scheduled_publishes",
      "-- 3. Cron",
    ),
    section(
      weekly,
      "ALTER TABLE public.scheduled_publishes DROP CONSTRAINT",
      "-- Also cover writes",
    ),
    migration("20260911105000_scheduled_publish_fairness"),
    section(
      weekly,
      "CREATE TRIGGER hold_unapproved_scheduled_publish",
      "UPDATE public.scheduled_publishes SET status='review_required'",
    ),
    `
  GRANT USAGE ON SCHEMA public TO service_role;
  GRANT SELECT, UPDATE ON public.scheduled_publishes TO service_role;`,
  ].join("\n");
}
const service = "SET LOCAL ROLE service_role; SET LOCAL TIME ZONE 'UTC';";
const filters = [
  "id",
  "user_id",
  "project_id",
  "asset_id",
  "publish_at",
  "status",
  "claimed_at",
  "attempts",
];
const json = (value: unknown) => "'" + JSON.stringify(value).replaceAll("'", "''") + "'";
// Bind the actual PostgREST builder values through typed PostgreSQL records.
// No timestamps pass through JavaScript Date conversion.
function finish(claim: Record<string, unknown>, patch: Record<string, unknown>) {
  return `PREPARE finish_claim(jsonb,jsonb) AS
 WITH updated AS (
   UPDATE public.scheduled_publishes q SET status=p.status, published_at=p.published_at,
     last_error=p.last_error, updated_at=p.updated_at
   FROM jsonb_populate_record(NULL::public.scheduled_publishes,$1) c,
        jsonb_populate_record(NULL::public.scheduled_publishes,$2) p
   WHERE q.id=c.id AND q.user_id=c.user_id AND q.project_id=c.project_id
     AND q.asset_id=c.asset_id AND q.publish_at=c.publish_at AND q.status=c.status
     AND q.claimed_at=c.claimed_at AND q.attempts=c.attempts
   RETURNING q.id,q.status
 ) SELECT coalesce(jsonb_agg(updated),'[]'::jsonb) FROM updated;
 EXECUTE finish_claim(${json(claim)},${json(patch)});`;
}
// A zero test threshold makes the real, committed claim eligible immediately.
const reap = "SELECT count(*) FROM public.reap_stale_scheduled_publishes(interval '0 seconds');";
type Phase = "reaper" | "success" | "rollback" | "reclaimed";

it.skipIf(!bin)(
  "checks the runner's publication update against a blocking reaper, rollback and lost claim",
  async () => {
    const dir = mkdtempSync("/tmp/milo-queue-cas-pg-");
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
      "57471",
      "-d",
      "postgres",
    ];
    const sql = (input: string) => run("psql", client, input);
    const control = (...args: string[]) => run("pg_ctl", ["-D", data, "-w", "-t", "10", ...args]);

    async function contend(phase: Phase, outcome: string) {
      const ready = join(dir, phase + ".ready"),
        script = join(dir, phase + ".sql");
      const followerName = "milo_queue_" + phase;
      const successFirst = phase === "success";
      const moveClaim = `WITH moved AS (
        UPDATE public.scheduled_publishes SET claimed_at=claimed_at+interval '1 microsecond'
        WHERE status='publishing' RETURNING id
      ) SELECT count(*) FROM moved;`;
      const first = successFirst ? outcome : phase === "reclaimed" ? moveClaim : reap;
      const second = successFirst ? reap : outcome;
      // The service-role operation must finish before the competing session
      // starts. Release the row lock only after observing this exact waiter.
      writeFileSync(
        script,
        `BEGIN;
        ${service}
        ${first}
        SELECT status FROM public.scheduled_publishes
        \\g ${ready}
        RESET ROLE;
        DO $wait$
        DECLARE deadline timestamptz := clock_timestamp() + interval '6 seconds';
        BEGIN
          LOOP
            PERFORM pg_stat_clear_snapshot();
            EXIT WHEN EXISTS (
              SELECT 1 FROM pg_stat_activity
              WHERE application_name='${followerName}' AND wait_event_type='Lock'
                AND pg_backend_pid()=ANY(pg_blocking_pids(pid))
            );
            IF clock_timestamp() >= deadline THEN RAISE EXCEPTION 'No competing lock observed'; END IF;
            PERFORM pg_sleep(0.02);
          END LOOP;
        END;
        $wait$;
        SELECT 'blocked';

        ${phase === "rollback" ? "ROLLBACK" : "COMMIT"};`,
      );
      const leader = promisify(execFile)(join(bin, "psql"), [...client, "-f", script], options);
      const follower = (async () => {
        const deadline = Date.now() + 5000;
        while (!existsSync(ready) || !readFileSync(ready, "utf8").endsWith("\n")) {
          if (Date.now() >= deadline) throw Error("Leader did not lock the scheduled row");
          await delay(20);
        }
        expect(readFileSync(ready, "utf8").trim()).toBe(
          successFirst ? "published" : phase === "reclaimed" ? "publishing" : "failed",
        );
        return sql(
          `BEGIN; SET LOCAL application_name='${followerName}'; ${service} ${second} COMMIT;`,
        );
      })();
      const [a, b] = await Promise.allSettled([leader, follower]);
      if (a.status === "rejected") throw a.reason;
      if (b.status === "rejected") throw b.reason;
      const lines = a.value.stdout.trim().split("\n");
      expect(lines).toHaveLength(2);
      expect(lines[1]).toBe("blocked");
      expect(successFirst ? b.value : lines[0]).toBe(successFirst ? "0" : "1");
      return JSON.parse(successFirst ? lines[0] : b.value) as unknown[];
    }

    async function race(phase: Phase) {
      for (const mock of Object.values(io)) mock.mockReset();
      const owner = randomUUID(),
        id = randomUUID();
      const publishedAt = new Date().toISOString();
      sql(`
        TRUNCATE public.scheduled_publishes,public.publication_approvals;
        INSERT INTO public.publication_approvals VALUES ('${owner}','studio','article',true);
        BEGIN;
        SET LOCAL milo.approved_queue_id='${id}';
        INSERT INTO public.scheduled_publishes(id,user_id,project_id,asset_id,publish_at)
          VALUES ('${id}','${owner}','studio','article','2025-11-17T08:00:00.123456Z');
        COMMIT;`);
      let claim: Record<string, unknown> = {};
      const read = (query: string) => sql(`BEGIN; ${service} ${query} COMMIT;`);
      io.rpc.mockImplementation(async (name: string, params?: Record<string, unknown>) => {
        if (name === "record_cron_heartbeat") return { data: true, error: null };
        if (name === "reap_stale_scheduled_publishes") {
          expect(read("SELECT count(*) FROM public.reap_stale_scheduled_publishes();")).toBe("0");
          return { data: [], error: null };
        }
        expect(name).toBe("claim_scheduled_publishes");
        expect(params).toEqual({ batch_size: 1, max_attempts: 3 });
        claim = JSON.parse(
          read("SELECT to_jsonb(q) FROM public.claim_scheduled_publishes(1,3) q;"),
        );
        expect(claim).toMatchObject({ id, user_id: owner, status: "publishing", attempts: 1 });
        expect(claim.publish_at).toContain(".123456");
        return { data: [structuredClone(claim)], error: null };
      });
      io.send.mockResolvedValue({
        platform: "wordpress",
        liveUrl: "https://site.invalid/article",
        publishedAt,
      });
      const won = phase === "success" || phase === "rollback";
      // The runner intentionally catches storage failures. Assert outside it
      // that the builder and both PostgreSQL sessions really completed.
      let observed: unknown[] | undefined;
      const faults: unknown[] = [];
      io.from.mockImplementation((table: string) => ({
        update(patch: Record<string, unknown>) {
          const seen = new Map<string, unknown>();
          return {
            eq(column: string, value: unknown) {
              if (!filters.includes(column) || seen.has(column))
                throw Error("Unexpected queue predicate");
              seen.set(column, value);
              return this;
            },
            async select(columns: string) {
              try {
                expect(table).toBe("scheduled_publishes");
                expect(columns).toBe("id,status");
                expect(seen.size).toBe(8);
                expect(Object.fromEntries(seen)).toEqual(
                  Object.fromEntries(filters.map((k) => [k, claim[k]])),
                );
                expect(patch).toEqual({
                  status: "published",
                  published_at: publishedAt,
                  last_error: null,
                  updated_at: expect.any(String),
                });
                observed = await contend(phase, finish(Object.fromEntries(seen), patch));
                return { data: observed, error: null };
              } catch (e) {
                faults.push(e);
                throw e;
              }
            },
          };
        },
      }));
      const summary = await runScheduledPublishes(1);
      if (faults.length) throw faults[0];
      expect(observed).toEqual(won ? [{ id, status: "published" }] : []);
      expect(summary).toEqual({
        claimed: 1,
        published: won ? 1 : 0,
        failed: 0,
        recordingFailed: won ? 0 : 1,
        retrying: 0,
        reaped: 0,
        heartbeatRecorded: true,
      });
      expect(io.send).toHaveBeenCalledExactlyOnceWith(
        owner,
        "article",
        expect.objectContaining({
          projectId: "studio",
          queueId: id,
          publishAt: claim.publish_at,
          claimedAt: claim.claimed_at,
        }),
      );
      expect(io.from).toHaveBeenCalledOnce();
      expect(io.failure).not.toHaveBeenCalled();
      const actual = JSON.parse(read("SELECT to_jsonb(q) FROM public.scheduled_publishes q;"));
      expect(actual).toMatchObject({
        id,
        user_id: owner,
        asset_id: "article",
        project_id: "studio",
        attempts: 1,
        publish_at: claim.publish_at,
        status: won ? "published" : phase === "reaper" ? "failed" : "publishing",
      });
      if (won) expect(Date.parse(actual.published_at)).toBe(Date.parse(publishedAt));
      else expect(actual.published_at).toBeNull();
      if (phase === "reaper") expect(actual.last_error).toContain("interrupted");
      expect(
        read(
          `SELECT claimed_at = (('${claim.claimed_at}')::timestamptz + interval '${phase === "reclaimed" ? 1 : 0} microsecond') FROM public.scheduled_publishes;`,
        ),
      ).toBe("t");
    }
    const network = vi.fn().mockRejectedValue(Error("Network forbidden"));
    vi.stubGlobal("fetch", network);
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
        `-h '' -p 57471 -k ${dir} -c unix_socket_permissions=0700`,
        "start",
      );
      expect(
        sql(
          "SELECT current_setting('listen_addresses') = '' AND inet_server_addr() IS NULL; SHOW data_directory;",
        ),
      ).toBe("t\n" + data);

      sql(schema());
      expect(sql(`BEGIN; ${service} SELECT current_user; COMMIT;`)).toBe("service_role");
      await race("reaper");
      await race("success");
      await race("rollback");
      await race("reclaimed");
      expect(network).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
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
