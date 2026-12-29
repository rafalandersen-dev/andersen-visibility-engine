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

const migrations = [
  "20260719160000_ai_usage.sql",
  "20260726120000_workspace_entities.sql",
  "20260907110000_ai_usage_fail_closed.sql",
  "20260907230000_preserve_mcp_project_receipts.sql",
  "20260907233000_workspace_trigger_privileges.sql",
  "20260909140000_preserve_mcp_image_receipts.sql",
  "20260909150000_generation_usage_receipts.sql",
  "20260909160000_generation_result_recovery.sql",
];

const shims = `
  CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
  CREATE SCHEMA auth; CREATE TABLE auth.users(id uuid PRIMARY KEY);
  CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
    SELECT (nullif(current_setting('request.jwt.claims',true),'')::jsonb->>'sub')::uuid
  $$;
  CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$
    SELECT nullif(current_setting('request.jwt.claims',true),'')::jsonb->>'role'
  $$;
  GRANT USAGE ON SCHEMA public,auth TO anon,authenticated,service_role;
  CREATE FUNCTION public.has_role(uuid,text) RETURNS boolean LANGUAGE sql AS $$ SELECT false $$;`;

const project = {
  id: "p",
  name: "Synthetic",
  autoScheduler: { enabled: true, mode: "approve_first" },
};
const receipts = {
  mcpOpportunityBatches: [{ id: "synthetic-batch" }],
  mcpProfileFillRequests: [{ id: "synthetic-profile" }],
  mcpImageRequests: [{ id: "synthetic-image" }],
};
const original = { ...project, ...receipts };
const marker = { monthlyDiscoveryExhaustedFor: "2027-01" };
const renamed = { ...project, name: "Renamed in browser" };

type Role = "service_role" | "authenticated";
const literal = (value: unknown) => "'" + JSON.stringify(value).replaceAll("'", "''") + "'";
function asRole(owner: string, role: Role) {
  const claims = role === "authenticated" ? { role, sub: owner } : { role };
  return `SET LOCAL request.jwt.claims = ${literal(claims)}; SET LOCAL ROLE ${role};`;
}
const batch = (owner: string, data: object, rev: number | null) =>
  `public.apply_workspace_entity_batch('${owner}', ${literal([{ collection: "projects", entity_id: "p", ord: 0, data }])}::jsonb, '[]', '{}', ${rev ?? "NULL"})`;
const bundle = (owner: string) => `public.read_workspace_bundle('${owner}')`;
function checkedProject(text: string, rev: number, data: object) {
  const row = JSON.parse(text);
  expect(row.meta.rev).toBe(rev);
  expect(row.entities).toEqual([{ collection: "projects", entity_id: "p", ord: 0, data }]);
  return { rev: row.meta.rev as number, data: row.entities[0].data as Record<string, unknown> };
}

// A failed compare-and-swap must report the RPC's precise revision error.
// A timeout, permissions error or unrelated serialization failure fails the test.
function staleServiceWrite(owner: string) {
  return `DO $conflict$
    BEGIN
      PERFORM ${batch(owner, { ...original, ...marker }, 1)};
      RAISE EXCEPTION 'Stale service write unexpectedly succeeded';
    EXCEPTION WHEN SQLSTATE '40001' THEN
      IF SQLERRM <> 'workspace_conflict' THEN RAISE; END IF;
    END;
    $conflict$;
    SELECT 'workspace_conflict';`;
}

it.skipIf(!bin)(
  "reproduces monthly marker loss and verifies both workspace lock orders with the QA trigger",
  async () => {
    const fixture = [
      shims,
      ...migrations.map((name) => readFileSync(join("supabase/migrations", name), "utf8")),
    ].join("\n");
    // This is a QA fixture only. It is not in the application's migrations.
    const proposal = readFileSync("scripts/qa/monthly-discovery-proposal.sql", "utf8");
    const dir = mkdtempSync("/tmp/milo-discovery-pg-");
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
    const read = (owner: string, role: Role) =>
      sql(`BEGIN; ${asRole(owner, role)} SELECT ${bundle(owner)}; COMMIT;`);

    async function race(phase: "baseline" | "protected" | "reverse") {
      const owner = randomUUID();
      const reverse = phase === "reverse";
      const ready = join(dir, phase + ".ready");
      const script = join(dir, phase + ".sql");
      const followerName = "milo_discovery_" + phase;
      expect(
        sql(`
        INSERT INTO auth.users VALUES ('${owner}');
        INSERT INTO public.workspace_meta(user_id,active_project_id) VALUES ('${owner}','p');
        BEGIN; ${asRole(owner, "service_role")}
        SELECT ${batch(owner, original, 0)}; COMMIT;`),
      ).toBe("1");
      checkedProject(read(owner, "authenticated"), 1, original);
      // The old browser saw the project before the marker and knows no
      // receipt fields. It renames the project without a revision precondition.
      const browser = batch(owner, renamed, null);
      const service = batch(owner, { ...original, ...marker }, 1);
      const firstRole = reverse ? "authenticated" : "service_role";
      const secondRole = reverse ? "service_role" : "authenticated";

      // The leader publishes its uncommitted bundle to a private file. Only
      // a confirmed lock wait on this exact backend permits it to commit.
      writeFileSync(
        script,
        `BEGIN;
        ${asRole(owner, firstRole)}
        SELECT ${reverse ? browser : service};
        SELECT ${bundle(owner)}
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
        while (!existsSync(ready) || !readFileSync(ready, "utf8").endsWith("\n")) {
          if (Date.now() >= deadline) throw Error("Leader failed to prepare the workspace batch");
          await delay(20);
        }
        checkedProject(
          readFileSync(ready, "utf8"),
          2,
          reverse ? { ...renamed, ...receipts } : { ...original, ...marker },
        );
        return sql(`BEGIN; SET LOCAL application_name='${followerName}';
          ${asRole(owner, secondRole)}
          ${reverse ? staleServiceWrite(owner) : "SELECT " + browser + ";"}
          COMMIT;`);
      })();
      const [a, b] = await Promise.allSettled([leader, follower]);
      if (a.status === "rejected") throw a.reason;
      if (b.status === "rejected") throw b.reason;
      expect(a.value.stdout.trim()).toBe("2\nblocked");
      if (reverse) {
        expect(b.value).toBe("workspace_conflict");
        const latest = checkedProject(read(owner, "service_role"), 2, { ...renamed, ...receipts });
        expect(
          sql(`BEGIN; ${asRole(owner, "service_role")}
          SELECT ${batch(owner, { ...latest.data, ...marker }, latest.rev)}; COMMIT;`),
        ).toBe("3");
      } else {
        expect(b.value).toBe("3");
      }
      checkedProject(read(owner, "authenticated"), 3, {
        ...renamed,
        ...receipts,
        ...(phase === "baseline" ? {} : marker),
      });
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
        `-h '' -p 57469 -k ${dir} -c unix_socket_permissions=0700`,
        "start",
      );
      expect(
        sql(
          "SELECT current_setting('listen_addresses') = '' AND inet_server_addr() IS NULL; SHOW data_directory;",
        ),
      ).toBe("t\n" + data);
      sql(fixture);
      await race("baseline");
      sql(proposal);
      await race("protected");
      await race("reverse");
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
