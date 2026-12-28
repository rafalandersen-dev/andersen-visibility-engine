import {
  isolatedDesign,
  isolatedRollback,
  PROJECT_RESOURCE,
} from "../../scripts/mcp-project-lifecycle/isolated-design.mjs";
import {
  privateDesign,
  privateRollback,
} from "../../scripts/mcp-project-lifecycle/private-design.mjs";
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
const oauthMigrations = [
  "20260707130000_oauth_server.sql",
  "20260707140000_oauth_authorization_requests.sql",
  "20260708210000_refresh_tokens.sql",
];
function fixture(user: string, createRoles = true, includeModels = true) {
  const sources = [
    "20260628183811_2a8a511e-1dda-48a6-a5a3-426f72d8c4de.sql",
    ...oauthMigrations,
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
    createRoles
      ? "CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;"
      : "",
    `CREATE SCHEMA auth;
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
    ...(includeModels
      ? [
          readFileSync("scripts/mcp-project-lifecycle/lifecycle-design.sql", "utf8"),
          readFileSync("scripts/mcp-project-lifecycle/record-design.sql", "utf8"),
        ]
      : []),
  ].join("\n");
}

it.skipIf(!bin)(
  "serializes project and record access, OAuth issuance and disconnect in real PostgreSQL",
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
      execFileSync(join(bin, cmd), args, {
        ...options,
        input,
        stdio: "pipe",
      }).trim();
    let database = "postgres";
    const client = () => [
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
      database,
    ];
    const sql = (input: string) => run("psql", client(), input);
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
        const leader = promisify(execFile)(join(bin, "psql"), [...client(), "-f", script], options);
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
        return {
          prepare,
          approve,
          active,
          revoke,
          deny,
          insert,
          remove,
          counts,
        };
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
      sql(`BEGIN; ${asOwner} UPDATE workspace_entities SET data=data||'{"businessName":"Changed"}'::jsonb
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
          expect(await race(op(check), c.remove)).toEqual({
            first: "t",
            second: order,
          });
        else
          expect(await race(c.remove, op(check), check)).toEqual({
            first: order,
            second: "f",
          });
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

      // A project rename serializes with the first watch and with existing readers.
      // A failed save must leave the original decision usable. A committed one
      // permits another review, but cannot carry the previous decision forward.
      const rename = (key: string) =>
        `${asOwner} UPDATE workspace_entities SET data=data||'{"name":"Updated"}'::jsonb
         WHERE user_id='${owner}' AND collection='projects' AND entity_id='${key}' RETURNING entity_id`;
      const firstRequest = randomUUID();
      insertProject("watch_first");
      const initial = await race(op(prepare("watch_first", firstRequest)), rename("watch_first"));
      expect(initial.first).toMatch(uuid);
      expect(initial.second).toBe("watch_first");
      expect(
        call(
          none(
            `pilot_life.approve('${owner}','watch_first','trial','${firstRequest}','${initial.first}')`,
          ),
        ),
      ).toBe("none");
      expect(call(prepare("watch_first", randomUUID()))).toMatch(uuid);
      for (const key of ["read_first", "rename_first"]) {
        const c = choice(key);
        const old = call(c.approve);
        expect(old).toMatch(uuid);
        const check = c.active(old);
        expect(await race(rename(key), op(check), check, "ROLLBACK")).toEqual({
          first: key,
          second: "t",
        });
        if (key === "read_first")
          expect(await race(op(check), rename(key))).toEqual({ first: "t", second: key });
        else expect(await race(rename(key), op(check), check)).toEqual({ first: key, second: "f" });
        expect(call(check)).toBe("f");
        expect(call(prepare(key, randomUUID()))).toMatch(uuid);
      }

      // The service can only use the review API. Workspace writes use the owner's
      // RLS path. The shared lifecycle counts above remain an independent check.
      expect(
        sql(`SELECT has_schema_privilege('authenticated','pilot_life','USAGE'),
        has_table_privilege('service_role','pilot_life.record_choice','SELECT'),
        has_function_privilege('service_role','pilot_life.pin_alias_target()','EXECUTE'),
        has_function_privilege('service_role','pilot_life.read_record(uuid,text,text,uuid,text,text,text)','EXECUTE')`),
      ).toBe("f|f|f|t");
      const records = choice("records");
      const recordGrant = call(records.approve);
      expect(recordGrant).toMatch(uuid);
      const childInsert = (
        key: string,
        id = key,
      ) => `INSERT INTO workspace_entities(user_id,collection,entity_id,data)
        VALUES ('${owner}','content','${key}','{"id":"${id}","projectId":"records","title":"reviewed"}')
        RETURNING entity_id`;
      function record(key: string, pending = false) {
        const insert = childInsert(key);
        expect(sql(`BEGIN; ${asOwner} ${insert}; COMMIT;`)).toBe(key);
        const args = `'${owner}','records','trial','${recordGrant}','content','${key}'`;
        const ticket = call(`pilot_life.preview_record(${args})->>'ticket'`);
        expect(ticket).toMatch(uuid);
        const approve = `pilot_life.decide_record(${args},'${ticket}',true)`;
        const read = none(`pilot_life.read_record(${args},'milo.content.read')->>'title'`);
        const withdraw = `pilot_life.revoke_record('${owner}','${ticket}')`;
        const where = `WHERE user_id='${owner}' AND collection='content' AND entity_id='${key}'`;
        const update = `${asOwner} UPDATE workspace_entities SET data=data||'{"title":"replacement"}'::jsonb ${where} RETURNING entity_id`;
        const recreate = `${asOwner} DELETE FROM workspace_entities ${where}; ${insert}`;
        expect(call(read)).toBe("none");
        if (!pending) {
          expect(call(approve)).toBe("t");
          expect(call(read)).toBe("reviewed");
        }
        return { read, approve, withdraw, update, recreate };
      }

      // Both arrival orders: a pinned read finishes before the writer, or a busy
      // read must retry after the mutation and see its actual commit/rollback.
      for (const change of ["update", "recreate", "withdraw"] as const) {
        for (const order of ["reader", "writer"]) {
          const key = change + "_" + order;
          const item = record(key);
          const mutation = change === "withdraw" ? op(item.withdraw) : item[change];
          const changed = change === "withdraw" ? "t" : key;
          const read = op(item.read);
          if (order === "reader") {
            expect(await race(read, mutation)).toEqual({
              first: "reviewed",
              second: changed,
            });
          } else {
            expect(await race(mutation, read, item.read, "ROLLBACK")).toEqual({
              first: changed,
              second: "reviewed",
            });
            expect(await race(mutation, read, item.read)).toEqual({
              first: changed,
              second: "none",
            });
          }
          expect(call(item.read)).toBe("none");
          expect(call(item.approve)).toBe("f");
        }
      }

      // An alias on a different DB key conflicts with the exact key being
      // inspected. Test insert during retrieval and update during owner review.
      const visible = record("visible");
      const alias = `${asOwner} ${childInsert("alias", "visible")}`;
      expect(await race(op(visible.read), alias)).toEqual({
        first: "reviewed",
        second: "alias",
      });
      expect(call(visible.read)).toBe("none");
      const pending = record("pending", true);
      const moveAlias = `${asOwner} UPDATE workspace_entities SET data=data||'{"id":"pending"}'::jsonb
        WHERE user_id='${owner}' AND collection='content' AND entity_id='alias' RETURNING entity_id`;
      expect(await race(moveAlias, op(pending.approve), pending.approve)).toEqual({
        first: "alias",
        second: "f",
      });
      expect(call(pending.read)).toBe("none");

      // A project alias also conflicts. Fresh snapshots are required for the
      // post-lock alias check, even when the owner previously approved the row.
      const last = record("parent");
      expect(
        sql(`BEGIN ISOLATION LEVEL REPEATABLE READ; ${service} SELECT ${last.read}; COMMIT;`),
      ).toBe("none");
      const shadow = `${asOwner} INSERT INTO workspace_entities(user_id,collection,entity_id,data)
        VALUES ('${owner}','projects','shadow','{"id":"records","name":"Shadow"}') RETURNING entity_id`;
      expect(await race(shadow, op(last.read), last.read, "ROLLBACK")).toEqual({
        first: "shadow",
        second: "reviewed",
      });
      // A parent revocation invalidates the untouched record ticket.
      for (const end of ["ROLLBACK", "COMMIT"] as const) {
        expect(await race(op(records.revoke(recordGrant)), op(last.read), last.read, end)).toEqual({
          first: "t",
          second: end === "COMMIT" ? "none" : "reviewed",
        });
      }
      expect(call(last.read)).toBe("none");

      // The disconnect model changes table privileges. Keep it in an empty second
      // database inside this same private cluster. Roles are cluster-wide.
      sql("CREATE DATABASE disconnect_fixture TEMPLATE template0;");
      database = "disconnect_fixture";
      expect(
        sql(
          "SELECT current_database(), current_setting('listen_addresses') = '' AND inet_server_addr() IS NULL; SHOW data_directory;",
        ),
      ).toBe("disconnect_fixture|t\n" + data);
      sql(
        [
          ...oauthMigrations.map((name) => readFileSync(join("supabase/migrations", name), "utf8")),
          "SET pilot_disconnect.fixture = 'hosted-disposable-pg';",
          readFileSync("scripts/mcp-project-lifecycle/disconnect-design.sql", "utf8"),
        ].join("\n"),
      );

      // Deterministic identifiers only, no credential material. All twelve
      // contenders must wait on the actual owner/client row, never a test lock.
      let serial = 0;
      const tag = () => (++serial).toString(16).padStart(64, "0");
      const redirect = "https://client.example/callback";
      for (const kind of ["approval", "code", "refresh"] as const) {
        for (const disconnectFirst of [true, false]) {
          for (const end of ["COMMIT", "ROLLBACK"] as const) {
            const id = `fixture_${kind}_${disconnectFirst}_${end}`;
            const request = randomUUID();
            sql(`INSERT INTO public.oauth_clients(client_id,redirect_uris)
                VALUES ('${id}',ARRAY['${redirect}']);
              INSERT INTO public.oauth_authorization_requests
                (id,client_id,redirect_uri,scope,code_challenge,resource,expires_at)
                VALUES ('${request}','${id}','${redirect}','milo.projects.read offline_access',
                'sample-challenge','https://milogrowth.com/api/mcp',clock_timestamp()+interval '10 minutes');`);
            const args = `'${owner}','${id}'`;
            const prepare = `pilot_disconnect.prepare(${args},'${request}')`;
            const generation = call(prepare);
            expect(generation).toMatch(uuid);
            const code = tag();
            const refresh = tag();
            const approve = `pilot_disconnect.approve(${args},'${request}','${generation}','${code}')`;
            const exchange = `pilot_disconnect.mint(${args},'authorization_code','${code}','${tag()}','${refresh}','${redirect}','sample-challenge')`;
            const rotate = `pilot_disconnect.mint(${args},'refresh_token','${refresh}','${tag()}','${tag()}',NULL,NULL)`;
            if (kind !== "approval") expect(call(approve)).toBe("t");
            if (kind === "refresh") expect(call(exchange)).toBe("t");
            const issue = {
              approval: approve,
              code: exchange,
              refresh: rotate,
            }[kind];
            // disconnect returns void. Supply a non-empty completion marker for race().
            const disconnect = `'closed' FROM pilot_disconnect.disconnect(${args})`;
            const result = disconnectFirst
              ? await race(op(disconnect), op(issue), undefined, end)
              : await race(op(issue), op(disconnect), undefined, end);
            const rollback = end === "ROLLBACK";
            expect(result, id).toEqual(
              disconnectFirst
                ? { first: "closed", second: rollback ? "t" : "f" }
                : { first: "t", second: "closed" },
            );

            // When the disconnect rolls back the waiting issuer must succeed
            // exactly once. When issuance rolls back there must be no trace of it.
            const issued = disconnectFirst ? rollback : !rollback;
            const approved = Number(kind !== "approval" || issued);
            const tokens = Number(kind === "refresh") + Number(kind !== "approval" && issued);
            const rotated = Number(kind === "refresh" && issued);
            const where = `WHERE user_id='${owner}' AND client_id='${id}'`;
            const check = (closed: boolean) => {
              const changed = closed ? "t" : "f";
              expect(
                sql(`
                SELECT generation <> '${generation}', cutoff > '-infinity'
                  FROM pilot_disconnect.pair WHERE owner_id='${owner}' AND client_id='${id}';
                SELECT count(*), count(consumed_at) FROM public.oauth_authorization_requests WHERE id='${request}';
                SELECT count(*), count(revoked_at) FROM public.oauth_consents ${where};
                SELECT count(*), count(consumed_at) FROM public.oauth_authorization_codes ${where};
                SELECT count(*), count(revoked_at), count(rotated_at), count(DISTINCT refresh_family_id)
                  FROM public.oauth_tokens ${where};`),
                id,
              ).toBe(
                [
                  `${changed}|${changed}`,
                  `1|${approved}`,
                  `${approved}|${closed ? approved : 0}`,
                  `${approved}|${closed || tokens > 0 ? approved : 0}`,
                  `${tokens}|${closed ? tokens : 0}|${rotated}|${Number(tokens > 0)}`,
                ].join("\n"),
              );
            };
            if (disconnectFirst && rollback) {
              check(false);
              expect(call(disconnect)).toBe("closed");
            }
            check(true);
            expect(call(none(prepare))).toBe("none");
            expect(call(issue)).toBe("f");
            check(true);
          }
        }
      }
      // Include all owners and clients to catch stray grants outside a tested pair.
      expect(
        sql(`
        SELECT count(*), count(consumed_at) FROM public.oauth_authorization_requests;
        SELECT count(*), count(consumed_at) FROM public.oauth_authorization_codes;
        SELECT count(*), count(revoked_at) FROM public.oauth_consents;
        SELECT count(*), count(revoked_at), count(rotated_at), count(DISTINCT refresh_family_id)
          FROM public.oauth_tokens;`),
      ).toBe("12|10\n10|10\n10|10\n8|8|2|6");

      // A third database starts with empty OAuth and project state. The bound
      // design removes the direct record and issuance helpers used above.
      sql("CREATE DATABASE bound_fixture TEMPLATE template0;");
      database = "bound_fixture";
      expect(
        sql("SELECT current_database(), inet_server_addr() IS NULL; SHOW data_directory;"),
      ).toBe("bound_fixture|t\n" + data);
      sql(
        [
          fixture(owner, false),
          "SET pilot_disconnect.fixture = 'hosted-disposable-pg';",
          ...["disconnect", "binding", "projection"].map((name) =>
            readFileSync(`scripts/mcp-project-lifecycle/${name}-design.sql`, "utf8"),
          ),
        ].join("\n"),
      );
      insertProject("records");
      sql(childInsert("unreviewed"));
      for (const readerFirst of [true, false]) {
        const id = readerFirst ? "bound_reader" : "bound_writer";
        const request = randomUUID();
        sql(`INSERT INTO public.oauth_clients(client_id,client_name,redirect_uris)
            VALUES ('${id}','Synthetic',ARRAY['${redirect}']);
          INSERT INTO public.oauth_authorization_requests
            (id,client_id,redirect_uri,scope,code_challenge,resource,expires_at)
            VALUES ('${request}','${id}','${redirect}','milo.projects.read milo.content.read offline_access',
            'sample-challenge','https://milogrowth.com/api/mcp',clock_timestamp()+interval '10 minutes');`);
        const pair = `'${owner}','${id}'`;
        const args = `'${owner}','records','${id}'`;
        const handle = call(
          `pilot_bound.prepare(${args},'${request}',clock_timestamp()+interval '1 hour')->>'handle'`,
        );
        expect(handle).toMatch(uuid);
        const code = tag();
        const grant = call(`pilot_bound.approve(${args},'${request}','${handle}','${code}')`);
        expect(grant).toMatch(uuid);
        let access = tag();
        const refresh = tag();
        const nextAccess = tag();
        const exchange = `pilot_bound.mint(${pair},'authorization_code','${code}','${access}','${refresh}','${redirect}','sample-challenge')`;
        const rotate = `pilot_bound.mint(${pair},'refresh_token','${refresh}','${nextAccess}','${tag()}',NULL,NULL)`;

        for (const change of ["rotate", "edit", "revoke", "disconnect"] as const) {
          const key = id + "_" + change;
          expect(sql(childInsert(key))).toBe(key);
          const target = `${args},'${grant}','content','${key}'`;
          const ticket = call(`pilot_life.preview_record(${target})->>'ticket'`);
          expect(ticket).toMatch(uuid);
          expect(call(`pilot_life.decide_record(${target},'${ticket}',true)`)).toBe("t");
          // Compare the entire projection. An unexpected field, sibling, or
          // replacement yields "false", distinct from SQL NULL ("none").
          const check = () =>
            none(`pilot_bound.project_read(${args},'${grant}','${access}','get_content','${key}') =
            '{"projects":[{"id":"records","name":"Synthetic"}],"services":[],"audits":[],
            "opportunities":[],"authorityOpportunities":[],
            "content":[{"id":"${key}","projectId":"records","title":"reviewed"}]}'::jsonb`);
          const read = check();
          if (change === "rotate") {
            expect(call(read)).toBe("none");
            if (readerFirst) {
              expect(call(exchange)).toBe("t");
              expect(await race(op(read), op(exchange))).toEqual({
                first: "true",
                second: "f",
              });
            } else {
              for (const end of ["ROLLBACK", "COMMIT"] as const)
                expect(await race(op(exchange), op(read), read, end)).toEqual({
                  first: "t",
                  second: end === "COMMIT" ? "true" : "none",
                });
            }
          }
          expect(call(read)).toBe("true");
          const mutation = {
            rotate: op(rotate),
            edit: `${asOwner} UPDATE workspace_entities SET data=data||'{"title":"replacement"}'::jsonb
              WHERE user_id='${owner}' AND collection='content' AND entity_id='${key}' RETURNING true`,
            revoke: op(`pilot_life.revoke_record('${owner}','${ticket}')`),
            disconnect: op(`true FROM pilot_bound.disconnect(${pair})`),
          }[change];
          if (readerFirst) {
            expect(await race(op(read), mutation)).toEqual({
              first: "true",
              second: "t",
            });
          } else {
            for (const end of ["ROLLBACK", "COMMIT"] as const)
              expect(await race(mutation, op(read), read, end)).toEqual({
                first: "t",
                second: end === "COMMIT" ? "none" : "true",
              });
          }
          expect(call(read)).toBe("none");
          if (change === "rotate") {
            access = nextAccess;
            expect(call(check())).toBe("true");
          }
        }
      }
      expect(
        sql(`
        SELECT count(*), count(closed_at) FROM pilot_life.choice;
        SELECT count(*), count(consumed_at) FROM public.oauth_authorization_codes;
        SELECT count(*), count(revoked_at) FROM public.oauth_consents;
        SELECT count(*), count(revoked_at), count(rotated_at) FROM public.oauth_tokens;
        SELECT count(*), count(DISTINCT grant_id) FROM pilot_bound.issued;`),
      ).toBe("2|2\n2|2\n2|2\n4|4|2\n4|2");
      // Owner controls retire the raw helpers. Use a fresh database so no
      // earlier ticket can be carried over by accident.
      sql("CREATE DATABASE owner_fixture TEMPLATE template0;");
      database = "owner_fixture";
      expect(
        sql("SELECT current_database(), inet_server_addr() IS NULL; SHOW data_directory;"),
      ).toBe("owner_fixture|t\n" + data);
      sql(
        [
          fixture(owner, false),
          "SET pilot_disconnect.fixture = 'hosted-disposable-pg';",
          ...["disconnect", "binding", "projection", "owner"].map((name) =>
            readFileSync(`scripts/mcp-project-lifecycle/${name}-design.sql`, "utf8"),
          ),
        ].join("\n"),
      );
      insertProject("records");
      expect(sql(childInsert("one"))).toBe("one");
      expect(sql(childInsert("two"))).toBe("two");
      for (const readerFirst of [true, false]) {
        const id = readerFirst ? "owner_reader" : "owner_writer";
        const request = randomUUID();
        sql(`INSERT INTO public.oauth_clients(client_id,client_name,redirect_uris)
            VALUES ('${id}','Synthetic',ARRAY['${redirect}']);
          INSERT INTO public.oauth_authorization_requests
            (id,client_id,redirect_uri,scope,code_challenge,resource,expires_at)
            VALUES ('${request}','${id}','${redirect}','milo.projects.read milo.content.read offline_access',
            'sample-challenge','https://milogrowth.com/api/mcp',clock_timestamp()+interval '10 minutes');`);
        const pair = `'${owner}','${id}'`;
        const args = `'${owner}','records','${id}'`;
        const handle = call(
          `pilot_bound.prepare(${args},'${request}',clock_timestamp()+interval '1 hour')->>'handle'`,
        );
        expect(handle).toMatch(uuid);
        const code = tag();
        const grant = call(`pilot_bound.approve(${args},'${request}','${handle}','${code}')`);
        expect(grant).toMatch(uuid);
        const access = tag();
        expect(
          call(
            `pilot_bound.mint(${pair},'authorization_code','${code}','${access}','${tag()}','${redirect}','sample-challenge')`,
          ),
        ).toBe("t");
        const ownerGrant = `'${owner}','${grant}'`;
        for (const key of ["one", "two"]) {
          const ticket = call(`pilot_bound.preview(${ownerGrant},'content','${key}')->>'ticket'`);
          expect(ticket).toMatch(uuid);
          const share = `pilot_bound.decide(${ownerGrant},'${ticket}',true)`;
          const read = none(
            `pilot_bound.project_read(${args},'${grant}','${access}','get_content','${key}') #>> '{content,0,id}'`,
          );
          expect(call(read)).toBe("none");
          if (key === "one") {
            for (const end of ["ROLLBACK", "COMMIT"] as const)
              expect(await race(op(share), op(read), read, end)).toEqual({
                first: "t",
                second: end === "COMMIT" ? key : "none",
              });
          } else expect(call(share)).toBe("t");
          expect(call(read)).toBe(key);
          const stop =
            key === "one"
              ? `pilot_bound.withdraw(${ownerGrant},'${ticket}')`
              : `pilot_bound.revoke(${ownerGrant})`;
          if (readerFirst)
            expect(await race(op(read), op(stop))).toEqual({
              first: key,
              second: "t",
            });
          else
            for (const end of ["ROLLBACK", "COMMIT"] as const)
              expect(await race(op(stop), op(read), read, end)).toEqual({
                first: "t",
                second: end === "COMMIT" ? "none" : key,
              });
          expect(call(read)).toBe("none");
        }
      }
      expect(
        sql(`
        SELECT count(*), count(approved_at), count(closed_at) FROM pilot_life.record_choice;
        SELECT count(*), count(revoked_at) FROM public.oauth_consents;
        SELECT count(*), count(revoked_at) FROM public.oauth_tokens;`),
      ).toBe("4|4|4\n2|2\n2|2");
      // Test the separate credential tables under the same hosted process.
      // Approval, exchange and rotation share a per-owner, per-client gate.
      sql("CREATE DATABASE separate_fixture TEMPLATE template0;");
      database = "separate_fixture";
      expect(
        sql("SELECT current_database(), inet_server_addr() IS NULL; SHOW data_directory;"),
      ).toBe("separate_fixture|t\n" + data);
      sql(fixture(owner, false, false));
      insertProject("records");
      const source = "separate_client";
      const challenge = "a".repeat(43);
      const old = tag();
      sql(`INSERT INTO public.oauth_clients(client_id,client_name,redirect_uris)
            VALUES ('${source}','Synthetic',ARRAY['${redirect}']);
          INSERT INTO public.oauth_tokens(user_id,client_id,scope,resource,access_token_hash,access_expires_at)
            VALUES ('${owner}','${source}','milo.projects.read','https://milogrowth.com/api/mcp','${old}',clock_timestamp()+interval '1 hour');
          SET pilot_disconnect.fixture='hosted-disposable-pg';
          ${isolatedDesign()}`);
      const identity = `'${owner}','records','${source}'`;
      const disconnect = op(`true FROM pilot_bound.disconnect('${owner}','${source}')`);
      const alive = (digest: string) => call(`pilot_bound.resolve('${digest}') IS NOT NULL`);
      for (const scenario of [
        "code",
        "refresh",
        "disconnect-code",
        "disconnect-refresh",
        "revoke-refresh",
      ] as const) {
        for (const end of ["ROLLBACK", "COMMIT"] as const) {
          const request = call(
            `pilot_bound.request('${source}','${redirect}','milo.projects.read offline_access','${challenge}','state')`,
          );
          expect(request).toMatch(uuid);
          const handle = call(
            `pilot_bound.prepare(${identity},'${request}',clock_timestamp()+interval '1 hour')->>'handle'`,
          );
          expect(handle).toMatch(uuid);
          const code = tag(),
            access = tag(),
            refresh = tag(),
            second = tag();
          const grant = call(`pilot_bound.approve(${identity},'${request}','${handle}','${code}')`);
          expect(grant).toMatch(uuid);
          const exchange = (target: string) =>
            `pilot_bound.exchange('${source}','authorization_code','${code}','${target}','${refresh}','${redirect}','${challenge}','${PROJECT_RESOURCE}') IS NOT NULL`;
          const rotate = (target: string) =>
            `pilot_bound.exchange('${source}','refresh_token','${refresh}','${target}','${tag()}',NULL,NULL,'${PROJECT_RESOURCE}') IS NOT NULL`;
          const isRefresh = scenario.endsWith("refresh");
          if (isRefresh) expect(call(exchange(access))).toBe("t");
          const first =
            scenario === "code"
              ? op(exchange(access))
              : scenario === "refresh"
                ? op(rotate(tag()))
                : scenario === "revoke-refresh"
                  ? op(`pilot_bound.revoke('${owner}','${grant}')`)
                  : disconnect;
          const later = isRefresh ? rotate(second) : exchange(second);
          expect(await race(first, op(later), undefined, end)).toEqual({
            first: "t",
            second: end === "COMMIT" ? "f" : "t",
          });
          expect(alive(second)).toBe(end === "COMMIT" ? "f" : "t");
          expect(alive(access)).toBe(scenario === "code" && end === "COMMIT" ? "t" : "f");
          if (scenario === "refresh" && end === "COMMIT") {
            // Replaying the same refresh credential retires its winning successor.
            expect(
              sql(
                `SELECT count(*) FROM pilot_oauth.oauth_tokens WHERE revoked_at IS NULL AND rotated_at IS NULL`,
              ),
            ).toBe("0");
          }
          sql(`BEGIN; ${disconnect}; COMMIT;`);
          expect(
            call(
              `count(*) FROM public.oauth_tokens WHERE access_token_hash='${old}' AND revoked_at IS NULL AND rotated_at IS NULL`,
            ),
          ).toBe("1");
          expect(
            sql("SELECT count(*) FROM pilot_oauth.oauth_tokens WHERE revoked_at IS NULL"),
          ).toBe("0");
        }
      }
      // A committed increment at the final available slot excludes the waiter.
      // Rolling it back leaves that slot for the waiter, without changing the
      // account-wide bucket for the same key and period.
      sql(readFileSync("supabase/migrations/20260708190000_oauth_rate_limits.sql", "utf8"));
      for (const end of ["COMMIT", "ROLLBACK"] as const) {
        const key = tag();
        const tick = "'2026-01-01 00:00:00+00'::timestamptz";
        sql(`INSERT INTO public.oauth_rate_limits(bucket,key,window_start,count)
          VALUES('mcp','${key}',${tick},41),('project_mcp','${key}',${tick},119)`);
        const increment = op(`public.bump_rate_limit('project_mcp','${key}',${tick})`);
        expect(await race(increment, increment, undefined, end)).toEqual({
          first: "120",
          second: end === "COMMIT" ? "121" : "120",
        });
        expect(
          sql(`SELECT count FROM public.oauth_rate_limits WHERE key='${key}' ORDER BY bucket`),
        ).toBe(end === "COMMIT" ? "41\n121" : "41\n120");
      }

      // Simulate permanent removal only in this private cluster. The fixture
      // owner performs the auth deletion. All project operations use the service.
      // Every account deliberately shares the same app, project and record keys.
      const removalOwner = () => {
        const account = randomUUID();
        sql(`INSERT INTO auth.users(id) VALUES ('${account}');
          INSERT INTO public.workspace_meta(user_id) VALUES ('${account}');
          INSERT INTO public.workspace_entities(user_id,collection,entity_id,data) VALUES
            ('${account}','projects','records','{"id":"records","name":"Synthetic"}'),
            ('${account}','content','sample','{"id":"sample","projectId":"records","title":"${account}"}');`);
        const target = `'${account}','records','${source}'`;
        const selectProject = () => {
          const request = call(
            `public.pilot_project_request('${source}','${redirect}','milo.projects.read milo.content.read offline_access','${challenge}','state')`,
          );
          expect(request).toMatch(uuid);
          const handle = call(
            `public.pilot_project_prepare(${target},'${request}',clock_timestamp()+interval '1 hour')->>'handle'`,
          );
          expect(handle).toMatch(uuid);
          return { request, handle };
        };
        const reviewed = selectProject();
        const code = tag(),
          access = tag();
        const grant = call(
          `public.pilot_project_approve(${target},'${reviewed.request}','${reviewed.handle}','${code}')`,
        );
        expect(grant).toMatch(uuid);
        expect(
          call(
            `public.pilot_project_exchange('${source}','authorization_code','${code}','${access}','${tag()}','${redirect}','${challenge}','${PROJECT_RESOURCE}') IS NOT NULL`,
          ),
        ).toBe("t");
        const ticket = call(
          `public.pilot_project_preview('${account}','${grant}','content','sample')->>'ticket'`,
        );
        expect(ticket).toMatch(uuid);
        expect(call(`public.pilot_project_decide('${account}','${grant}','${ticket}',true)`)).toBe(
          "t",
        );
        const pending = selectProject();
        const read = none(
          `public.pilot_project_project_read(${target},'${grant}','${access}','get_content','sample')->'content'->0->>'title'`,
        );
        const verify = (present: boolean) => {
          // Check request IDs too. Nulling the owner would leave both a used
          // request and a pending review behind while passing an owner-only count.
          expect(
            sql(`SELECT
            (SELECT count(*) FROM auth.users WHERE id='${account}'),
            (SELECT count(*) FROM pilot_oauth.oauth_authorization_requests WHERE review_owner='${account}'),
            (SELECT count(*) FROM pilot_oauth.oauth_authorization_requests WHERE id IN ('${reviewed.request}','${pending.request}')),
            (SELECT count(*) FROM pilot_oauth.oauth_authorization_codes WHERE user_id='${account}'),
            (SELECT count(*) FROM pilot_oauth.oauth_consents WHERE user_id='${account}'),
            (SELECT count(*) FROM pilot_oauth.oauth_tokens WHERE user_id='${account}'),
            (SELECT count(*) FROM pilot_life.project WHERE owner_id='${account}'),
            (SELECT count(*) FROM pilot_life.choice WHERE owner_id='${account}'),
            (SELECT count(*) FROM pilot_life.record_choice WHERE owner_id='${account}'),
            (SELECT count(*) FROM pilot_bound.review WHERE owner_id='${account}'),
            (SELECT count(*) FROM pilot_bound.issued WHERE grant_id='${grant}'),
            (SELECT count(*) FROM pilot_disconnect.pair WHERE owner_id='${account}')`),
          ).toBe(present ? "1|2|2|1|1|1|1|2|1|2|1|1" : "0|0|0|0|0|0|0|0|0|0|0|0");
          expect(call(none(`public.pilot_project_resolve('${access}')->>'ownerId'`))).toBe(
            present ? account : "none",
          );
          expect(call(read)).toBe(present ? account : "none");
        };
        const remove = `DELETE FROM auth.users WHERE id='${account}' RETURNING id`;
        return { account, read, remove, verify };
      };
      const sibling = removalOwner();
      sibling.verify(true);
      for (const order of ["delete-rollback", "delete-commit", "read-commit"] as const) {
        const { account, read, remove, verify } = removalOwner();
        verify(true);
        if (order === "read-commit") {
          // A pinned read finishes first. Only then can the deletion commit.
          expect(await race(op(read), remove)).toEqual({ first: account, second: account });
        } else {
          // The contender must observe NOWAIT before the leader finishes.
          const rollback = order === "delete-rollback";
          expect(await race(remove, op(read), read, rollback ? "ROLLBACK" : "COMMIT")).toEqual({
            first: account,
            second: rollback ? account : "none",
          });
        }
        verify(order === "delete-rollback");
        sibling.verify(true);
        expect(
          call(`count(*) FROM public.oauth_tokens WHERE user_id='${owner}' AND client_id='${source}'
            AND access_token_hash='${old}' AND revoked_at IS NULL AND rotated_at IS NULL`),
        ).toBe("1");
      }

      // Same psql session is required for the install receipt. Exercise a
      // complete teardown with the owner helpers while retaining legacy data.
      sql("CREATE DATABASE teardown_fixture TEMPLATE template0;");
      database = "teardown_fixture";
      expect(
        sql("SELECT current_database(), inet_server_addr() IS NULL; SHOW data_directory;"),
      ).toBe("teardown_fixture|t\n" + data);
      sql(fixture(owner, false, false));
      insertProject("records");
      expect(
        sql(`
        INSERT INTO public.oauth_clients(client_id,client_name,redirect_uris)
            VALUES ('${source}','Synthetic',ARRAY['${redirect}']);
        INSERT INTO public.oauth_tokens(user_id,client_id,scope,resource,access_token_hash,access_expires_at)
            VALUES ('${owner}','${source}','milo.projects.read','https://milogrowth.com/api/mcp','${old}',clock_timestamp()+interval '1 hour');
        SET pilot_disconnect.fixture='hosted-disposable-pg';
        ${isolatedDesign()}
        BEGIN;
        ${service}
        SELECT public.pilot_project_connections(p_owner => '${owner}', p_limit => 5, p_after => NULL)->'connections'='[]'::jsonb;
        SELECT count(*) FROM pg_proc WHERE pronamespace='public'::regnamespace
          AND proname ~ '^pilot_project_' AND NOT prosecdef AND pronargdefaults=0
          AND NOT has_function_privilege('authenticated',oid,'EXECUTE')
          AND NOT has_function_privilege('anon',oid,'EXECUTE')
          AND has_function_privilege('service_role',oid,'EXECUTE');
        COMMIT;
        ${isolatedRollback()}
        SELECT count(*) FROM pg_proc WHERE pronamespace='public'::regnamespace AND proname ~ '^pilot_project_';
        SELECT count(*) FROM pg_namespace WHERE nspname IN ('pilot_oauth','pilot_disconnect','pilot_life','pilot_bound');
        SELECT count(*) FROM public.workspace_entities WHERE user_id='${owner}' AND entity_id='records';
        SELECT count(*) FROM pg_trigger WHERE tgrelid='public.workspace_entities'::regclass AND tgname LIKE 'pilot_%';
        BEGIN;
        ${service}
        SELECT count(*) FROM public.oauth_tokens WHERE access_token_hash='${old}' AND revoked_at IS NULL;
        SELECT has_function_privilege('service_role','public.consume_refresh_token(text,timestamptz)','EXECUTE');
        COMMIT;`),
      ).toBe("t\n15\n0\n0\n1\n0\n1\nt");

      // Keep installation and teardown in one session, including the temporary
      // receipt. A second administrator connection only runs the cleanup check.
      sql("CREATE DATABASE private_fixture TEMPLATE template0;");
      database = "private_fixture";
      const outsider = randomUUID(),
        registration = randomUUID(),
        alternate = randomUUID();
      const otherCallback = "https://client.example/other";
      const emailTag = `encode(sha256(convert_to('${owner}:reviewer@studio.example','UTF8')),'hex')`;
      const trial = `'${owner}','${registration}','${source}','${redirect}',${emailTag}`;
      const trialCode = tag(),
        trialAccess = tag();
      const trialRequest = (clientId: string, callback: string) =>
        `public.pilot_project_request('${clientId}','${callback}','milo.projects.read','${challenge}','state')`;
      const legacy = `SELECT
        (SELECT jsonb_agg(to_jsonb(c) ORDER BY c.id) FROM public.oauth_clients c) AS registry,
        (SELECT jsonb_agg(to_jsonb(t) ORDER BY t.id) FROM public.oauth_tokens t) AS tokens`;
      // Catch refusals inside a subtransaction. The receipt assertion stays
      // outside the exception handler so a successful call cannot pass as denied.
      const refuse = (expression: string) => `
        BEGIN
          receipt := (${expression})::text;
        EXCEPTION WHEN integrity_constraint_violation OR insufficient_privilege OR raise_exception
          THEN receipt := NULL;
        END;
        IF receipt IS NOT NULL THEN RAISE EXCEPTION 'unexpected trial receipt'; END IF;`;
      const held = randomUUID(),
        available = randomUUID(),
        fresh = randomUUID();
      const privateScript = join(dir, "trial.sql"),
        locked = join(dir, "trial.locked");
      writeFileSync(
        privateScript,
        `
        SELECT current_database(),inet_server_addr() IS NULL; SHOW data_directory;
        ${fixture(owner, false, false)}
        ALTER TABLE auth.users ADD COLUMN email text, ADD COLUMN email_confirmed_at timestamptz;
        UPDATE auth.users SET email='reviewer@studio.example',email_confirmed_at=now() WHERE id='${owner}';
        INSERT INTO auth.users(id,email,email_confirmed_at) VALUES ('${outsider}','other@studio.example',now());
        INSERT INTO public.workspace_meta(user_id) VALUES ('${outsider}');
        INSERT INTO public.workspace_entities(user_id,collection,entity_id,data) VALUES
          ('${owner}','projects','records','{"id":"records","name":"Synthetic"}'),
          ('${outsider}','projects','records','{"id":"records","name":"Synthetic"}');
        INSERT INTO public.oauth_clients(id,client_id,client_name,redirect_uris) VALUES
          ('${registration}','${source}','Synthetic',ARRAY['${redirect}','${otherCallback}']),
          ('${alternate}','another_app','Second',ARRAY['${redirect}']);
        INSERT INTO public.oauth_tokens(user_id,client_id,scope,resource,access_token_hash,access_expires_at)
          VALUES ('${owner}','${source}','milo.projects.read','https://milogrowth.com/api/mcp','${old}',clock_timestamp()+interval '1 hour');
        CREATE TEMP TABLE saved_legacy AS ${legacy};
        SET pilot_disconnect.fixture='hosted-disposable-pg';
        ${privateDesign()}
        SELECT count(*) FROM pg_roles WHERE rolname IN ('anon','authenticated','service_role')
          AND NOT has_function_privilege(oid,'pilot_bound.configure_trial(uuid,uuid,text,text,text)','EXECUTE');
        BEGIN;
        ${service}
        SELECT public.pilot_project_trial(${trial});
        DO $closed$ DECLARE receipt text;
        BEGIN
          ${refuse(trialRequest(source, redirect))}
        END; $closed$;
        COMMIT;
        SELECT count(*) FROM pilot_oauth.oauth_authorization_requests;
        SELECT pilot_bound.configure_trial(${trial});
        BEGIN;
        ${service}
        SELECT public.pilot_project_trial(${trial}),
          public.pilot_project_trial('${owner}','${alternate}','${source}','${redirect}',${emailTag});
        DO $trial$ DECLARE receipt text; req uuid; handle uuid; approved uuid;
        BEGIN
          ${refuse(trialRequest(source, otherCallback))}
          ${refuse(trialRequest("another_app", redirect))}
          req := ${trialRequest(source, redirect)};
          IF req IS NULL THEN RAISE EXCEPTION 'no trial request'; END IF;
          ${refuse(`public.pilot_project_prepare('${outsider}','records','${source}',req,clock_timestamp()+interval '1 hour')`)}
          handle := (public.pilot_project_prepare(${identity},req,clock_timestamp()+interval '1 hour')->>'handle')::uuid;
          approved := public.pilot_project_approve(${identity},req,handle,'${trialCode}');
          IF approved IS NULL OR handle IS NULL THEN RAISE EXCEPTION 'no trial approval'; END IF;
          IF public.pilot_project_exchange('${source}','authorization_code','${trialCode}','${trialAccess}',
            '${tag()}','${redirect}','${challenge}','${PROJECT_RESOURCE}') IS NULL
            THEN RAISE EXCEPTION 'no trial exchange'; END IF;
        END; $trial$;
        SELECT public.pilot_project_resolve('${trialAccess}')->>'ownerId'='${owner}';
        COMMIT;
        SELECT
          (SELECT count(*) FROM pilot_oauth.oauth_authorization_requests),
          (SELECT count(*) FROM pilot_disconnect.pair),
          (SELECT count(*) FROM pilot_life.project),
          (SELECT count(*) FROM pilot_life.choice),
          (SELECT count(*) FROM pilot_bound.review),
          (SELECT count(*) FROM pilot_oauth.oauth_authorization_codes),
          (SELECT count(*) FROM pilot_oauth.oauth_consents),
          (SELECT count(*) FROM pilot_oauth.oauth_tokens),
          (SELECT count(*) FROM pilot_bound.issued);
        SELECT count(*) FROM pg_roles WHERE rolname IN ('anon','authenticated','service_role')
          AND NOT has_function_privilege(oid,'pilot_bound.expire_unclaimed(integer)','EXECUTE');
        INSERT INTO pilot_oauth.oauth_authorization_requests
          (id,client_id,redirect_uri,scope,code_challenge,resource,created_at,expires_at)
          SELECT id,'${source}','${redirect}','milo.projects.read','${challenge}','${PROJECT_RESOURCE}',
            now()-interval '15 minutes',now()+offset_minutes*interval '1 minute'
          FROM (VALUES ('${held}'::uuid,-2),('${available}'::uuid,-1),('${fresh}'::uuid,5)) s(id,offset_minutes);
        BEGIN ISOLATION LEVEL READ COMMITTED;
        SELECT id FROM pilot_oauth.oauth_authorization_requests WHERE id='${held}' FOR UPDATE
        \\g ${locked}
        DO $wait$
        DECLARE deadline timestamptz := clock_timestamp()+interval '8 seconds';
        BEGIN
          WHILE EXISTS (SELECT FROM pilot_oauth.oauth_authorization_requests WHERE id='${available}') LOOP
            IF clock_timestamp()>=deadline THEN RAISE EXCEPTION 'Cleanup did not commit while locked'; END IF;
            PERFORM pg_sleep(0.02);
          END LOOP;
        END; $wait$;
        COMMIT;
        SELECT pilot_bound.expire_unclaimed(1);
        SELECT pilot_bound.expire_unclaimed(100);
        SELECT count(*),count(*) FILTER (WHERE id='${fresh}'),
          count(*) FILTER (WHERE review_owner='${owner}' AND consumed_at IS NOT NULL)
          FROM pilot_oauth.oauth_authorization_requests;
        UPDATE auth.users SET email='changed@studio.example' WHERE id='${owner}';
        BEGIN;
        ${service}
        SELECT public.pilot_project_trial(${trial}), public.pilot_project_resolve('${trialAccess}') IS NULL;
        COMMIT;
        ${privateRollback()}
        SELECT count(*) FROM pg_proc WHERE pronamespace='public'::regnamespace AND proname ~ '^pilot_project_';
        SELECT count(*) FROM pg_namespace WHERE nspname IN ('pilot_oauth','pilot_disconnect','pilot_life','pilot_bound');
        SELECT a.registry=b.registry,a.tokens=b.tokens FROM saved_legacy a CROSS JOIN (${legacy}) b;`,
      );
      const installer = promisify(execFile)(
        join(bin, "psql"),
        [...client(), "-f", privateScript],
        options,
      );
      const sweep = (async () => {
        const deadline = Date.now() + 9000;
        while (!existsSync(locked) || !readFileSync(locked, "utf8").trim()) {
          if (Date.now() > deadline) throw Error("No private request lock observed");
          await delay(20);
        }
        expect(readFileSync(locked, "utf8").trim()).toBe(held);
        // Confirm actual contention before the sweep. The first request is the
        // oldest eligible one, so a one-row batch must skip it to make progress.
        return sql(`BEGIN ISOLATION LEVEL READ COMMITTED;
          SET LOCAL lock_timeout=1500;
          DO $probe$ BEGIN
            PERFORM 1 FROM pilot_oauth.oauth_authorization_requests WHERE id='${held}' FOR UPDATE NOWAIT;
            RAISE EXCEPTION 'Expected the oldest request to be locked';
          EXCEPTION WHEN lock_not_available THEN NULL;
          END; $probe$;
          SELECT pilot_bound.expire_unclaimed(1);
          SELECT count(*),count(*) FILTER (WHERE id='${held}'),count(*) FILTER (WHERE id='${available}')
            FROM pilot_oauth.oauth_authorization_requests;
          COMMIT;`);
      })();
      const [installed, swept] = await Promise.allSettled([installer, sweep]);
      if (installed.status === "rejected") throw installed.reason;
      if (swept.status === "rejected") throw swept.reason;
      expect(swept.value).toBe("1\n3|1|0");
      expect(installed.value.stdout.trim()).toBe(
        `private_fixture|t\n${data}\n3\nf\n0\nt\nt|f\nt\n1|1|1|1|1|1|1|1|1\n3\n1\n0\n2|1|1\nf|t\n0\n0\nt|t`,
      );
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
