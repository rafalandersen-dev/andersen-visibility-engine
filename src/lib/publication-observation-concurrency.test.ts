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
  "20260909200000_project_knowledge.sql",
  "20260910170000_publication_approval.sql",
  "20260910200000_publication_evidence.sql",
];
const json = (value: unknown) => "'" + JSON.stringify(value).replaceAll("'", "''") + "'::jsonb";
const source = { id: "gsc", rows: [{ clicks: 3 }] };
const changed = { id: "gsc", rows: [{ clicks: 4 }] };
const observation = { clicks: 3 };
const service = "SET LOCAL ROLE service_role;";
const writer = "SET LOCAL ROLE fixture_writer;";

// Require the exact rejection. Neither a timeout nor a false return proves the guard worked.
function rejectLink(
  call: string,
  reason: "observation_source_changed" | "observation_immutable" | "observation_capacity",
) {
  return `${service}
    DO $check$
    BEGIN
      BEGIN
        PERFORM ${call};
      EXCEPTION WHEN raise_exception THEN
        IF SQLERRM <> '${reason}' THEN RAISE; END IF;
        RETURN;
      END;
      RAISE EXCEPTION 'Unexpectedly admitted observation';
    END;
    $check$;
    SELECT '${reason}'`;
}

it.skipIf(!hosted)(
  "locks the saved publication import in both orders and serializes replay and the final observation slot",
  async () => {
    const bin = hostedPostgres();
    const owner = randomUUID(),
      publication = randomUUID(),
      hash = "a".repeat(64);
    const schema = [
      `CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
       CREATE ROLE fixture_writer;
       GRANT USAGE ON SCHEMA public TO service_role, fixture_writer;
       CREATE SCHEMA auth; CREATE TABLE auth.users(id uuid PRIMARY KEY);
       CREATE TABLE workspace_meta(user_id uuid PRIMARY KEY, rev bigint DEFAULT 1);
       CREATE TABLE workspace_entities(user_id uuid,collection text,entity_id text,data jsonb DEFAULT '{}'::jsonb,PRIMARY KEY(user_id,collection,entity_id));
       CREATE TABLE weekly_preparation_stages(user_id uuid,project_id text,publish_at timestamptz,stage text,output_id uuid,request_id uuid,input_hash text,state text);
       GRANT SELECT, UPDATE(data) ON workspace_entities TO fixture_writer;`,
      ...migrations.map((name) => readFileSync(join("supabase/migrations", name), "utf8")),
      readFileSync("scripts/qa/publication-observation-proposal.sql", "utf8"),
      `INSERT INTO auth.users VALUES ('${owner}');
       INSERT INTO workspace_meta(user_id) VALUES ('${owner}');
       INSERT INTO workspace_entities VALUES
        ('${owner}','projects','p','{}'),
        ('${owner}','content','a','{"projectId":"p","status":"Approved"}');
       BEGIN; ${service}
       SELECT set_publication_approval('${owner}','p','a',1,'${hash}',true);
       SELECT begin_publication_evidence('${owner}','p','a','${publication}','${hash}',
        ${json({ assetId: "a", projectId: "p", version: { hash }, sources: [], knowledgeReferences: [] })});
       SELECT finish_publication_evidence('${owner}','p','${publication}','published',
        '{"liveUrl":"https://synthetic.example/a","publishedAt":"2026-08-15T12:00:00Z"}');
       COMMIT;`,
    ].join("\n");
    const dir = mkdtempSync("/tmp/milo-observation-pg-");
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
      "57473",
      "-d",
      "postgres",
    ];
    const sql = (input: string) => run("psql", client, input);
    const control = (...args: string[]) => run("pg_ctl", ["-D", data, "-w", "-t", "10", ...args]);

    // Deliberately skip workspace_meta in this simulated import writer. Otherwise
    // the old account lock alone would block the link and mask a missing project lock.
    const project = `user_id='${owner}' AND collection='projects' AND entity_id='p'`;
    const replace = (
      imports: unknown[],
    ) => `${writer} UPDATE workspace_entities SET data=${json({ gscLite: { imports } })}
      WHERE ${project} RETURNING data#>'{gscLite,imports}' = ${json(imports)}`;
    const link = (saved: unknown, observed = observation) =>
      `public.link_publication_observation('${owner}','p','${publication}',${json(saved)},${json(observed)})`;
    const accept = (saved: unknown) => `${service} SELECT ${link(saved)}`;
    const exec = (stmt: string) => sql(`BEGIN; ${stmt}; COMMIT;`);
    const count = () => sql("SELECT count(*) FROM publication_observations;");
    const original = () =>
      sql("SELECT row_to_json(o) FROM publication_observations o WHERE import_id='gsc';");
    const imports = () =>
      JSON.parse(sql(`SELECT data#>'{gscLite,imports}' FROM workspace_entities WHERE ${project};`));

    async function race(
      first: string,
      second: string,
      expected: string,
      end: "COMMIT" | "ROLLBACK" = "COMMIT",
    ) {
      const token = randomUUID();
      const ready = join(dir, token + ".ready"),
        script = join(dir, token + ".sql");
      const followerName = "milo_observation_" + token;
      // The leader owns its row lock until PostgreSQL identifies this exact
      // follower waiting on this backend. The handoff file alone is insufficient.
      writeFileSync(
        script,
        `BEGIN;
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
              WHERE application_name='${followerName}' AND wait_event_type='Lock'
                AND pg_backend_pid()=ANY(pg_blocking_pids(pid))
            );
            IF clock_timestamp() >= deadline THEN RAISE EXCEPTION 'No competing observation lock observed'; END IF;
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
          if (Date.now() > deadline) throw Error("First operation failed to acquire its lock");
          await delay(20);
        }
        expect(readFileSync(ready, "utf8").trim()).toBe("t");
        return exec(`SET LOCAL application_name='${followerName}'; ${second}`);
      })();
      const [a, b] = await Promise.allSettled([leader, follower]);
      if (a.status === "rejected") throw a.reason;
      if (b.status === "rejected") throw b.reason;
      expect(a.value.stdout.trim()).toBe("blocked");
      expect(b.value).toBe(expected);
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
        `-h '' -p 57473 -k ${dir} -c unix_socket_permissions=0700`,
        "start",
      );
      expect(
        sql(
          "SELECT current_setting('listen_addresses') = '' AND inet_server_addr() IS NULL; SHOW data_directory;",
        ),
      ).toBe("t\n" + data);
      expect(sql(schema)).toBe("t\nt\nt");
      const stale = rejectLink(link(source), "observation_source_changed");
      for (const replacement of [[changed], [source, changed], [source, source]]) {
        expect(exec(replace([source]))).toBe("t");
        expect(imports()).toEqual([source]);
        await race(replace(replacement), stale, "observation_source_changed");
        expect(imports()).toEqual(replacement);
        expect(count()).toBe("0");
      }

      // The service links the saved version first. The writer must wait and may
      // then replace the source, without rewriting the retained evidence.
      expect(exec(replace([source]))).toBe("t");
      await race(accept(source), replace([changed]), "t");
      expect(imports()).toEqual([changed]);
      const retained = original();
      expect(JSON.parse(retained)).toMatchObject({
        user_id: owner,
        project_id: "p",
        publication_id: publication,
        import_id: source.id,
        import_hash: sql(`SELECT encode(sha256(convert_to(${json(source)}::text,'UTF8')),'hex');`),
        observation,
      });
      expect(exec(stale)).toBe("observation_source_changed");
      expect(exec(rejectLink(link(changed), "observation_immutable"))).toBe(
        "observation_immutable",
      );
      expect(exec(replace([source]))).toBe("t");
      expect(exec(rejectLink(link(source, { clicks: 4 }), "observation_immutable"))).toBe(
        "observation_immutable",
      );
      expect(exec(accept(source))).toBe("t");
      expect(original()).toBe(retained);
      expect(count()).toBe("1");

      const second = { id: "rollback" },
        retry = { id: "retry" };
      expect(exec(replace([source, second, retry]))).toBe("t");
      await race(replace([source]), accept(second), "t", "ROLLBACK");
      expect(imports()).toEqual([source, second, retry]);
      expect(count()).toBe("2");
      await race(accept(retry), accept(retry), "t");
      expect(count()).toBe("3");

      const more = Array.from({ length: 18 }, (_, i) => ({ id: "slot-" + i }));
      expect(exec(replace([source, second, retry, ...more]))).toBe("t");
      const fill = more
        .slice(0, 16)
        .map((item) => "SELECT " + link(item))
        .join(";\n");
      expect(exec(service + fill)).toBe(Array(16).fill("t").join("\n"));
      expect(count()).toBe("19");
      await race(
        accept(more[16]),
        rejectLink(link(more[17]), "observation_capacity"),
        "observation_capacity",
      );
      expect(count()).toBe("20");
      expect(
        sql(
          "SELECT import_id FROM publication_observations WHERE import_id IN ('slot-16','slot-17');",
        ),
      ).toBe("slot-16");
      expect(exec(accept(source))).toBe("t");
      expect(count()).toBe("20");
      expect(original()).toBe(retained);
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
