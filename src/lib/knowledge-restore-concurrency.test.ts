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

import {
  checkKnowledgeRestore,
  confirmedKnowledgeRestore,
  knowledgeRestoreHash,
  matchesKnowledgeRestoreReadback,
} from "./knowledge-restore";
import {
  selectProjectKnowledge,
  type KnowledgeRecord,
  type KnowledgeSource,
} from "./project-knowledge";
import {
  KnowledgeUnavailableError,
  revertProjectKnowledgeRecord,
  type KnowledgeRpc,
} from "./project-knowledge.server";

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

const service = "SET LOCAL ROLE service_role;";
const schema = `
  CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
  GRANT USAGE ON SCHEMA public TO service_role;
  CREATE SCHEMA auth; CREATE TABLE auth.users(id uuid PRIMARY KEY);
  CREATE TABLE public.workspace_meta(user_id uuid PRIMARY KEY);
  CREATE TABLE public.workspace_entities(
    user_id uuid,collection text,entity_id text,data jsonb DEFAULT '{}'::jsonb
  );`;
const literal = (value: unknown) => "'" + String(value).replaceAll("'", "''") + "'";

function fixtures() {
  const scope = { ownerId: randomUUID(), projectId: "p" };
  const time = "2025-03-04T10:00:00Z";
  const source: KnowledgeSource = {
    ...scope,
    id: randomUUID(),
    revision: 1,
    kind: "document",
    label: "Brand",
    fingerprint: "a".repeat(64),
    observedAt: time,
    status: "active",
  };
  const second = {
    ...source,
    id: randomUUID(),
    label: "Other document",
    fingerprint: "b".repeat(64),
  };
  const target: KnowledgeRecord = {
    ...scope,
    id: randomUUID(),
    revision: 1,
    sourceId: source.id,
    sourceRevision: 1,
    key: "service.duration",
    category: "fact",
    appliesTo: "both",
    value: "60 minutes",
    locator: "Page 2",
    status: "accepted",
    updatedAt: time,
    reviewedAt: time,
  };
  const current = {
    ...target,
    revision: 2,
    value: "45 minutes",
    updatedAt: "2025-03-05T10:00:00Z",
    reviewedAt: "2025-03-05T10:00:00Z",
  };
  const competitor = { ...target, id: randomUUID(), sourceId: second.id, value: "90 minutes" };
  const edited = { ...current, revision: 3, value: "30 minutes" };
  const revoked: KnowledgeSource = { ...source, revision: 2, status: "revoked" };
  return { scope, source, second, target, current, competitor, edited, revoked };
}

it.skipIf(!hosted)(
  "checks a waiting restore after conflicting facts, rollback, record edits and source revocation",
  async () => {
    const bin = hostedPostgres();
    const migration = readFileSync(
      "supabase/migrations/20260909200000_project_knowledge.sql",
      "utf8",
    );
    const dir = mkdtempSync("/tmp/milo-restore-pg-");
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
      "57476",
      "-d",
      "postgres",
    ];
    const sql = (input: string) => run("psql", client, input);
    const control = (...args: string[]) => run("pg_ctl", ["-D", data, "-w", "-t", "10", ...args]);

    const read = (expression: string) =>
      JSON.parse(sql(`BEGIN; ${service} SELECT ${expression}; COMMIT;`));

    async function race(phase: "conflict" | "rollback" | "edit" | "revoke") {
      const { scope, source, second, target, current, competitor, edited, revoked } = fixtures();
      const owner = scope.ownerId;
      const base = `'${owner}','p'`;
      const state = `public.read_project_knowledge(${base})`;
      const history = (before: unknown) =>
        `public.read_project_knowledge_history(${base},'record','${target.id}',${before ?? "NULL"})`;
      const save = (row: KnowledgeRecord | KnowledgeSource) =>
        `public.save_project_knowledge(${base},'${"sourceId" in row ? "record" : "source"}','${row.id}',${row.revision - 1},${literal(JSON.stringify(row))}::jsonb)`;

      sql(`INSERT INTO auth.users VALUES ('${owner}');
        INSERT INTO public.workspace_meta VALUES ('${owner}');
        INSERT INTO public.workspace_entities(user_id,collection,entity_id) VALUES ('${owner}','projects','p');
        BEGIN; ${service}
        SELECT ${save(source)}; SELECT ${save(second)};
        SELECT ${save(target)}; SELECT ${save(current)};
        COMMIT;`);
      const reviewed = checkKnowledgeRestore(
        scope,
        { source, target, current },
        read(state),
        read(history(2)),
        new Date().toISOString(),
      );
      const hash = await knowledgeRestoreHash(reviewed);
      const competing = phase === "edit" ? edited : phase === "revoke" ? revoked : competitor;
      const ready = join(dir, phase + ".ready");
      const script = join(dir, phase + ".sql");
      const followerName = "milo_restore_" + phase;
      // The writer holds the workspace lock while the service reads the old
      // committed state. Release only once its actual append is waiting on us.
      writeFileSync(
        script,
        `BEGIN;
      ${service}
      SELECT ${save(competing)}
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
          IF clock_timestamp() >= deadline THEN RAISE EXCEPTION 'Restore did not wait for writer'; END IF;
          PERFORM pg_sleep(0.02);
        END LOOP;
      END;
      $wait$;
      SELECT 'blocked';
      ${phase === "rollback" ? "ROLLBACK" : "COMMIT"};`,
      );
      const leader = promisify(execFile)(join(bin, "psql"), [...client, "-f", script], options);
      const follower = (async () => {
        const deadline = Date.now() + 7000;
        while (!existsSync(ready) || !readFileSync(ready, "utf8").endsWith("\n")) {
          if (Date.now() >= deadline) throw Error("Competing knowledge write not ready");
          await delay(20);
        }
        expect(JSON.parse(readFileSync(ready, "utf8"))).toEqual(competing);

        const calls: string[] = [];
        const replies: { data: unknown; error: unknown }[] = [];
        const rpc: KnowledgeRpc = async (name, args) => {
          calls.push(name);
          if (args.p_user !== owner || args.p_project !== "p") throw Error("Unexpected scope");
          if (name === "read_project_knowledge") return { data: read(state), error: null };
          if (args.p_kind !== "record" || args.p_id !== target.id) throw Error("Unexpected record");
          if (name === "read_project_knowledge_history")
            return { data: read(history(args.p_before)), error: null };
          if (name !== "save_project_knowledge" || args.p_expected !== 2)
            throw Error("Unexpected append");
          // Capture exactly SQLSTATE 40001. Timeouts, grant mistakes and other
          // SQL failures must never count as a successful concurrency check.
          const reply = JSON.parse(
            sql(`BEGIN; ${service} SET LOCAL application_name='${followerName}';
            DO $append$
            DECLARE receipt jsonb;
            BEGIN
              receipt := public.save_project_knowledge(${base},'record','${target.id}',2,
                ${literal(JSON.stringify(args.p_payload))}::jsonb);
              PERFORM set_config('qa.reply',jsonb_build_object('data',receipt,'error',NULL)::text,true);
            EXCEPTION WHEN SQLSTATE '40001' THEN
              PERFORM set_config('qa.reply',jsonb_build_object('data',NULL,'error',SQLERRM)::text,true);
            END;
            $append$;
            SELECT current_setting('qa.reply'); COMMIT;`),
          );
          replies.push(reply);
          return reply;
        };

        const restore = revertProjectKnowledgeRecord(scope, target.id, 2, 1, hash, rpc);
        if (phase === "rollback") {
          const saved = await restore;
          expect(saved).toEqual(replies[0]?.data);
        } else {
          await expect(restore).rejects.toBeInstanceOf(KnowledgeUnavailableError);
        }
        const appended = phase === "conflict" || phase === "rollback";
        expect(calls).toEqual([
          "read_project_knowledge_history",
          "read_project_knowledge",
          "save_project_knowledge",
          ...(appended ? ["read_project_knowledge"] : []),
        ]);
        expect(replies).toHaveLength(1);
        return replies[0];
      })();
      const [writer, restore] = await Promise.allSettled([leader, follower]);
      if (writer.status === "rejected") throw writer.reason;
      if (restore.status === "rejected") throw restore.reason;
      expect(writer.value.stdout.trim()).toBe("blocked");

      // Check committed data again in fresh sessions, independent of the
      // service's own confirmation. No retries, undo writes or missing history.
      const reply = restore.value;
      const latest: { records: KnowledgeRecord[]; sources: KnowledgeSource[] } = read(state);
      const versions = read(history(null));
      if (phase === "edit" || phase === "revoke") {
        expect(reply).toEqual({
          data: null,
          error: phase === "edit" ? "knowledge_changed" : "knowledge_source_changed",
        });
        expect(versions).toEqual(phase === "edit" ? [edited, current, target] : [current, target]);
        expect(latest.records).toEqual([phase === "edit" ? edited : current]);
        expect(latest.sources).toContainEqual(phase === "revoke" ? revoked : source);
        return;
      }

      expect(reply.error).toBeNull();
      expect(confirmedKnowledgeRestore(reviewed, reply.data)).toBe(true);
      expect(versions).toEqual([reply.data, current, target]);
      expect(latest.records).toContainEqual(reply.data);
      const conflict = phase === "conflict";
      expect(latest.records).toHaveLength(conflict ? 2 : 1);
      if (conflict) expect(latest.records).toContainEqual(competitor);
      const now = new Date().toISOString();
      for (const channel of ["text", "visual"] as const) {
        const selected = selectProjectKnowledge(
          latest.sources,
          latest.records,
          scope,
          channel,
          now,
        );
        expect(selected.conflicts).toEqual(conflict ? [target.key] : []);
        expect(selected.records).toEqual(conflict ? [] : [reply.data]);
      }
      expect(matchesKnowledgeRestoreReadback(reviewed, reply.data, latest, now)).toBe(!conflict);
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
        `-h '' -p 57476 -k ${dir} -c unix_socket_permissions=0700`,
        "start",
      );
      expect(
        sql(
          "SELECT current_setting('listen_addresses') = '' AND inet_server_addr() IS NULL; SHOW data_directory;",
        ),
      ).toBe("t\n" + data);
      sql(schema + "\n" + migration);
      await race("conflict");
      await race("rollback");
      await race("edit");
      await race("revoke");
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
