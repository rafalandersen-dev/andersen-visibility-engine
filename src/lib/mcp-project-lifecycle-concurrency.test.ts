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

// The same synthetic prerequisites as scripts/mcp-project-lifecycle/exercise.mjs.
// No application client, tokens, connection strings or existing PostgreSQL service.
function fixture(user: string) {
  const sources = [
    "20260628183811_2a8a511e-1dda-48a6-a5a3-426f72d8c4de.sql",
    "20260707130000_oauth_server.sql",
    "20260707140000_oauth_authorization_requests.sql",
    "20260708210000_refresh_tokens.sql",
    "20260719160000_ai_usage.sql",
    "20260726120000_workspace_entities.sql",
    "20260727100000_agency_plan_project_cap.sql",
    "20260730205423_d6fe67e4-58c0-4848-86bd-649615604d1c.sql",
    "20260907230000_preserve_mcp_project_receipts.sql",
    "20260907233000_workspace_trigger_privileges.sql",
    "20260909140000_preserve_mcp_image_receipts.sql",
    "20260909150000_generation_usage_receipts.sql",
    "20260909160000_generation_result_recovery.sql",
    "20261114130000_renewal_capacity_limits.sql",
  ];
  return [
    `CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
    CREATE SCHEMA auth;
    CREATE TABLE auth.users(id uuid PRIMARY KEY, deleted_at timestamptz, banned_until timestamptz);
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT nullif(current_setting('request.uid',true),'')::uuid $$;
    CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql AS $$ SELECT nullif(current_setting('request.jwt.claim.role',true),'') $$;
    CREATE FUNCTION public.has_role(uuid,text) RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
    CREATE FUNCTION public.tg_set_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.updated_at=now(); RETURN NEW; END $$;
    GRANT USAGE ON SCHEMA public,auth TO anon,authenticated,service_role;
    INSERT INTO auth.users(id) VALUES ('${user}');`,
    ...sources.map((name) => readFileSync(join("supabase/migrations", name), "utf8")),
    `GRANT SELECT,INSERT,UPDATE,DELETE ON public.workspace_entities,public.workspace_meta TO authenticated;
    INSERT INTO public.workspace_meta(user_id) VALUES('${user}');`,
    readFileSync("scripts/mcp-project-lifecycle/lifecycle-design.sql", "utf8"),
  ].join("\n");
}

it.skipIf(!bin)(
  "serializes competing project approvals, denial, revocation and deletion in real PostgreSQL",
  async () => {
    const owner = randomUUID();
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
      sql(fixture(owner));
      const service =
        "SET LOCAL ROLE service_role; SET LOCAL request.jwt.claim.role='service_role';";
      const asOwner = `SET LOCAL ROLE authenticated; SET LOCAL request.jwt.claim.role='authenticated'; SET LOCAL request.uid='${owner}';`;
      const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
      const call = (expression: string) => sql(`BEGIN; ${service} SELECT ${expression}; COMMIT;`);
      const none = (expression: string) => `coalesce((${expression})::text,'none')`;

      // psql \g closes the marker only after the first command has run. The leader
      // releases its locks only after observing the second connection blocked by
      // this backend, never merely after a fixed delay. For a NOWAIT path the
      // contender must first catch SQLSTATE 55P03 with lock_timeout disabled.
      // Only then may it queue on a separate, test-only advisory barrier and retry.
      async function race(
        first: string,
        second: string,
        busyExpression?: string,
        end: "COMMIT" | "ROLLBACK" = "COMMIT",
      ) {
        const name = randomUUID();
        const ready = join(dir, name + ".ready");
        const script = join(dir, name + ".sql");
        const barrier = 176237;
        writeFileSync(
          script,
          `BEGIN;
          ${busyExpression ? `DO $$ BEGIN PERFORM pg_advisory_xact_lock(${barrier}); END $$;` : ""}
          ${first}
          \\g ${ready}
          RESET ROLE;
          DO $wait$
          DECLARE deadline timestamptz := clock_timestamp() + interval '8 seconds';
          BEGIN
            LOOP
              PERFORM pg_stat_clear_snapshot();
              EXIT WHEN EXISTS (
                SELECT 1 FROM pg_stat_activity
                WHERE application_name='${name}' AND wait_event_type='Lock'
                  AND wait_event ${busyExpression ? "=" : "<>"} 'advisory'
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
            if (Date.now() > deadline) throw Error("First lifecycle operation did not return");
            await delay(20);
          }
          return sql(`BEGIN;
            SET LOCAL application_name='${name}';
            ${
              busyExpression
                ? `${service}
              SET LOCAL lock_timeout=0;
              SET LOCAL statement_timeout=4000;
              DO $check$
              BEGIN
                PERFORM ${busyExpression};
                RAISE EXCEPTION 'Expected an immediate lock conflict';
              EXCEPTION WHEN lock_not_available THEN NULL;
              END;
              $check$;
              SET LOCAL statement_timeout=15000;
              SET LOCAL lock_timeout=12000;
              DO $$ BEGIN PERFORM pg_advisory_xact_lock(${barrier}); END $$;`
                : ""
            }
            ${second}; COMMIT;`);
        })();
        const [a, b] = await Promise.allSettled([leader, follower]);
        if (a.status === "rejected") throw a.reason;
        if (b.status === "rejected") throw b.reason;
        expect(a.value.stdout.trim()).toBe("blocked");
        return { first: readFileSync(ready, "utf8").trim(), second: b.value };
      }

      const insertProject = (project: string) =>
        sql(`INSERT INTO workspace_entities(user_id,collection,entity_id,data)
          VALUES ('${owner}','projects','${project}','{"id":"${project}","name":"Synthetic"}'::jsonb);`);
      function choice(project: string) {
        const insert = () => insertProject(project);
        insert();
        const request = randomUUID();
        const args = `'${owner}','${project}','trial'`;
        const prepare = `pilot_life.prepare(${args},'${request}',clock_timestamp()+interval '1 hour')`;
        const handle = call(prepare);
        expect(handle).toMatch(uuid);
        const approve = `pilot_life.approve(${args},'${request}','${handle}')`;
        const active = (id: string) => `pilot_life.active(${args},'${id}')`;
        const revoke = (id: string) => `pilot_life.close('${owner}','${id}',true)`;
        const deny = `pilot_life.close('${owner}','${handle}',false)`;
        const remove = `${asOwner} DELETE FROM workspace_entities WHERE user_id='${owner}' AND collection='projects' AND entity_id='${project}' RETURNING entity_id`;
        const counts = () =>
          sql(`SELECT count(*), count(grant_id), count(closed_at)
          FROM pilot_life.choice WHERE owner_id='${owner}' AND project_id='${project}';`);
        return { prepare, approve, active, revoke, deny, insert, remove, counts };
      }
      const op = (expr: string) => `${service} SELECT ${expr}`;

      // A losing, cross-project prepare must leave NO watch, even when it
      // waited on the unique request constraint. A later identity edit must
      // not permanently retire a project for which no selection was issued.
      const req = randomUUID();
      const prepare = (project: string, request: string) =>
        `pilot_life.prepare('${owner}','${project}','trial','${request}',clock_timestamp()+interval '1 hour')`;
      insertProject("winner");
      insertProject("loser");
      const selected = await race(op(prepare("winner", req)), op(none(prepare("loser", req))));
      expect(selected.first).toMatch(uuid);
      expect(selected.second).toBe("none");
      expect(call(none(prepare("winner", req)))).toBe("none");
      expect(
        sql("SELECT project_id FROM pilot_life.project; SELECT project_id FROM pilot_life.choice;"),
      ).toBe("winner\nwinner");
      sql(`BEGIN; ${asOwner} UPDATE workspace_entities SET data=data||'{"name":"Changed"}'::jsonb
        WHERE user_id='${owner}' AND collection='projects' AND entity_id='loser'; COMMIT;`);
      expect(call(prepare("loser", randomUUID()))).toMatch(uuid);

      // Exactly one approval survives. Retry is safe both after commit and rollback.
      for (const end of ["COMMIT", "ROLLBACK"] as const) {
        const c = choice("approval_" + end);
        const { first, second } = await race(op(c.approve), op(none(c.approve)), c.approve, end);
        expect(first).toMatch(uuid);
        expect(call(c.active(first))).toBe(end === "COMMIT" ? "t" : "f");
        if (end === "COMMIT") expect(second).toBe("none");
        else {
          expect(second).toMatch(uuid);
          expect(second).not.toBe(first);
          expect(call(c.active(second))).toBe("t");
        }
        expect(call(none(c.prepare))).toBe("none");
        expect(call(none(c.approve))).toBe("none");
        expect(c.counts()).toBe("1|1|0");
      }

      // Denying an unapproved handle and revoking a grant are distinct transitions.
      const denied = choice("denied");
      expect(await race(op(denied.deny), op(none(denied.approve)), denied.approve)).toEqual({
        first: "t",
        second: "none",
      });
      expect(denied.counts()).toBe("1|0|1");
      const approved = choice("approved");
      const won = await race(op(approved.approve), op(approved.deny));
      expect(won.first).toMatch(uuid);
      expect(won.second).toBe("f");
      expect(call(approved.active(won.first))).toBe("t");
      expect(approved.counts()).toBe("1|1|0");

      // An active permission check holds its row until the transaction ends.
      const read = op(approved.active(won.first));
      const close = op(approved.revoke(won.first));
      expect(await race(read, close)).toEqual({ first: "t", second: "t" });
      expect(call(approved.active(won.first))).toBe("f");
      expect(call(approved.revoke(won.first))).toBe("f");
      expect(approved.counts()).toBe("1|1|1");

      // Reversing the lock order of arrival: no check gets a positive result
      // during an unresolved revocation. A rollback restores the original grant.
      const revoked = choice("revoked");
      const grant = call(revoked.approve);
      expect(grant).toMatch(uuid);
      for (const end of ["ROLLBACK", "COMMIT"] as const) {
        const check = revoked.active(grant);
        expect(await race(op(revoked.revoke(grant)), op(check), check, end)).toEqual({
          first: "t",
          second: end === "COMMIT" ? "f" : "t",
        });
        expect(revoked.counts()).toBe(end === "COMMIT" ? "1|1|1" : "1|1|0");
      }

      // A project deletion either queues behind a pinned read or makes a new
      // check busy. Recreating the ID after commit cannot revive the old consent.
      for (const order of ["check_first", "delete_first"]) {
        const c = choice(order);
        const id = call(c.approve);
        expect(id).toMatch(uuid);
        const check = c.active(id);
        expect(await race(c.remove, op(check), check, "ROLLBACK")).toEqual({
          first: order,
          second: "t",
        });
        expect(call(none(c.approve))).toBe("none");
        if (order === "check_first")
          expect(await race(op(check), c.remove)).toEqual({ first: "t", second: order });
        else expect(await race(c.remove, op(check), check)).toEqual({ first: order, second: "f" });
        expect(call(check)).toBe("f");
        c.insert();
        expect(call(check)).toBe("f");
        expect(call(none(c.prepare))).toBe("none");
        expect(c.counts()).toBe("1|1|0");
      }
      expect(
        sql(`SELECT count(*),count(DISTINCT request_id),count(grant_id),count(DISTINCT grant_id),count(closed_at) FROM pilot_life.choice;
        SELECT count(*),count(live_owner) FROM pilot_life.project;
        SELECT count(*) FROM oauth_tokens; SELECT count(*) FROM oauth_consents;`),
      ).toBe("9|9|6|6|3\n9|7\n0\n0");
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
