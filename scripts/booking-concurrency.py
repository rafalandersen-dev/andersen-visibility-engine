#!/usr/bin/env python3
"""Reproduce the manual booking/late delete gap. Usage: python3 -I scripts/booking-concurrency.py CHECKOUT.

Needs pg_config for PostgreSQL 15-18 in PATH. Uses only one fresh private Unix socket,
never a running cluster. No external dependencies, migration writes or scheduled jobs.
"""
import argparse
import contextlib
from pathlib import Path
import os
import re
import select
import shutil
import subprocess as sp
import tempfile
import time
import uuid


def check(condition, message):
    if not condition:
        raise RuntimeError(message)


def migration_ddl(root):
    migrations = root / "supabase" / "migrations"

    def sql(name, start="", end=""):
        source = (migrations / (name + ".sql")).read_text(encoding="utf-8")
        begin = source.index(start)
        stop = source.index(end, begin) if end else len(source)
        return source[begin:stop]

    weekly = "20260910180000_weekly_executor"
    # Keep the actual storage tables, batch, queue, approval and trigger definitions.
    # Only the auth identity and app roles are simulated. No unrelated jobs/extensions.
    return "\n".join([
        """
        CREATE ROLE authenticated; CREATE ROLE service_role; CREATE ROLE anon;
        CREATE SCHEMA auth;
        CREATE TABLE auth.users(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          deleted_at timestamptz, banned_until timestamptz);
        CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql SECURITY DEFINER
          SET search_path='' AS $$ SELECT id FROM auth.users LIMIT 1 $$;
        GRANT USAGE ON SCHEMA auth TO authenticated,service_role;
        """,
        sql("20260719120000_scheduled_publishes", "-- 1. The queue.", "-- 2. Atomic claim."),
        sql("20260726120000_workspace_entities", "CREATE TABLE public.workspace_entities", "-- Project cap"),
        sql("20260909160000_generation_result_recovery", "CREATE OR REPLACE FUNCTION public.apply_workspace_entity_batch"),
        sql("20260726120000_workspace_entities", "REVOKE ALL ON FUNCTION public.apply_workspace_entity_batch",
            "-- ---- One-call read"),
        sql("20260909200000_project_knowledge", "CREATE FUNCTION public.assert_knowledge_project",
            "CREATE FUNCTION public.read_project_knowledge"),
        sql("20260910170000_publication_approval"),
        sql(weekly, "CREATE FUNCTION public.schedule_approved_publication", "-- Rollout preserves"),
        sql(weekly, "ALTER TABLE public.scheduled_publishes DROP CONSTRAINT"),
        sql("20260911020000_project_team_reads", "", "-- Called only inside"),
        sql("20260911060000_project_team_approval_policy", "", "CREATE FUNCTION public.invalidate_project_team_approvals"),
        sql("20260911105000_scheduled_publish_fairness"),
    ])


# Lab-only alternative. No edited migration text. Pending inserts consume the
# locked workspace revision. Existing hold logic already advances it for review.
# Require separate, confirmed cancellation before deleting while a booking exists.
GUARD = """
BEGIN;
CREATE FUNCTION public.lab_pending_revision() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF TG_TABLE_SCHEMA<>'public' OR TG_TABLE_NAME<>'scheduled_publishes'
    OR TG_OP<>'INSERT' OR TG_WHEN<>'AFTER' OR TG_LEVEL<>'ROW' THEN
    RAISE EXCEPTION 'wrong_trigger_scope';
  END IF;
  UPDATE public.workspace_meta SET rev=rev+1 WHERE user_id=NEW.user_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'no_workspace'; END IF;
  RETURN NEW;
END; $$;
REVOKE ALL ON FUNCTION public.lab_pending_revision() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER lab_pending_revision AFTER INSERT ON public.scheduled_publishes
  FOR EACH ROW WHEN (NEW.status='pending') EXECUTE FUNCTION public.lab_pending_revision();

CREATE FUNCTION public.lab_protect_active_booking() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF TG_TABLE_SCHEMA<>'public' OR TG_TABLE_NAME<>'workspace_entities'
    OR TG_OP<>'DELETE' OR TG_WHEN<>'BEFORE' OR TG_LEVEL<>'ROW' THEN
    RAISE EXCEPTION 'wrong_trigger_scope';
  END IF;
  -- The auth.users ON DELETE CASCADE sees its parent already gone. Let
  -- existing cascades and the registered schedule cleanup run unchanged.
  IF NOT EXISTS (SELECT 1 FROM auth.users WHERE id=OLD.user_id) THEN RETURN OLD; END IF;
  PERFORM 1 FROM public.workspace_meta WHERE user_id=OLD.user_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'no_workspace'; END IF;
  PERFORM 1 FROM public.scheduled_publishes q
    WHERE q.user_id=OLD.user_id AND q.status IN ('pending','publishing','review_required')
      AND ((OLD.collection='content' AND q.asset_id=OLD.entity_id)
        OR (OLD.collection='projects' AND q.project_id=OLD.entity_id))
    ORDER BY q.id FOR UPDATE;
  IF FOUND THEN RAISE EXCEPTION 'active_booking' USING ERRCODE='40001'; END IF;
  RETURN OLD;
END; $$;
REVOKE ALL ON FUNCTION public.lab_protect_active_booking() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER lab_protect_active_booking BEFORE DELETE ON public.workspace_entities
  FOR EACH ROW WHEN (OLD.collection IN ('content','projects'))
  EXECUTE FUNCTION public.lab_protect_active_booking();
COMMIT;
"""

SEED = """
TRUNCATE auth.users,scheduled_publishes CASCADE;
INSERT INTO auth.users DEFAULT VALUES;
INSERT INTO workspace_meta(user_id,rev) VALUES(auth.uid(),7);
INSERT INTO workspace_entities(user_id,collection,entity_id,data)
VALUES (auth.uid(),'projects','p','{"id":"p"}'),
       (auth.uid(),'content','a','{"id":"a","projectId":"p","status":"Approved"}');
SELECT set_publication_approval(auth.uid(),'p','a',7,repeat('a',64),true);
"""
ARM = """SET ROLE service_role;
SELECT schedule_approved_publication(auth.uid(),'p','a',7,repeat('a',64),
  '2099-12-01T10:00:00Z')->>'id';"""


def delete(rev, project=False):
    target = '{"collection":"projects","entity_id":"p"}' if project else '{"collection":"content","entity_id":"a"}'
    return f"""SET ROLE authenticated;
        SELECT apply_workspace_entity_batch(auth.uid(),'[]','[{target}]','{{}}',{rev});"""


STATE = """
SELECT rev,
       EXISTS(SELECT FROM workspace_entities WHERE collection='content'),
       EXISTS(SELECT FROM workspace_entities WHERE collection='content' AND data?'scheduledPublishAt'),
       (SELECT coalesce(string_agg(status,',' ORDER BY status),'empty') FROM scheduled_publishes)
FROM workspace_meta;
"""


@contextlib.contextmanager
def cluster():
    check(os.geteuid() != 0, "initdb requires a non-root identity")
    config = shutil.which("pg_config")
    check(config and os.path.isabs(config), "pg_config required")
    base = {"LANG": "C", "LC_ALL": "C", "PATH": "/usr/bin:/bin"}
    bindir = Path(sp.check_output([config, "--bindir"], env=base, text=True).strip())
    check(bindir.is_absolute() and bindir.is_dir(), "expected installed PostgreSQL")
    version = sp.check_output([bindir / "postgres", "--version"], env=base, text=True).strip()
    check(re.search(r"PostgreSQL\) 1[5-8]\.", version), "requires PostgreSQL 15-18")
    print(version)
    home = Path(tempfile.mkdtemp(prefix="milo-queue-pg-", dir="/tmp"))
    check(home.owner() and home.stat().st_uid == os.getuid() and home.stat().st_mode & 0o777 == 0o700,
          "expected private, owned directory")
    data = home / "data"
    private = dict(base, PATH=str(bindir) + ":/usr/bin:/bin", HOME=str(home), TMPDIR=str(home),
                   PGSYSCONFDIR=str(home), PGCONNECT_TIMEOUT="3", PGOPTIONS="-c statement_timeout=15000 -c client_min_messages=warning")
    psql = [str(bindir / "psql"), "-X", "-v", "ON_ERROR_STOP=1", "-Atq", "-w",
            "-h", str(home), "-p", "5432", "-U", "lab_owner", "-d", "postgres"]
    ctl = [str(bindir / "pg_ctl"), "-D", str(data)]
    ready = [str(bindir / "pg_isready"), "-q", "-h", str(home), "-p", "5432",
             "-U", "lab_owner", "-d", "postgres", "-t", "2"]
    started = False
    try:
        sp.run([bindir / "initdb", "-D", data, "--username=lab_owner", "--no-locale", "--encoding=UTF8",
                "--auth-local=trust", "--auth-host=reject", "--no-sync"], env=private, stdout=sp.DEVNULL, check=True)
        sp.run([*ctl, "-l", str(home / "postgres.log"), "-o", f"-h '' -k {home} -F",
                "-w", "-t", "20", "start"], env=private, stdout=sp.DEVNULL, check=True)
        started = True
        server = Lab(psql, private)
        sockets = server.sql("SHOW listen_addresses; SHOW unix_socket_directories; SHOW data_directory; SELECT inet_server_addr() IS NULL;")
        # Empty listen_addresses contributes only a leading blank line.
        check(sockets.splitlines()[-1] == "t" and len(sockets.splitlines()) == 3, "unexpected listener")
        check(Path(sockets.splitlines()[0]).samefile(home) and Path(sockets.splitlines()[1]).samefile(data),
              "unexpected private cluster")
        print("Verified owned disposable data directory, private Unix socket, no TCP listener.")
        yield server
    finally:
        if started or (data / "postmaster.pid").exists():
            sp.run([*ctl, "-m", "fast", "-w", "-t", "20", "stop"], env=private, check=True, stdout=sp.DEVNULL)
        check(not (data / "postmaster.pid").exists(), "unexpected running server")
        check(not (home / ".s.PGSQL.5432").exists(), "private socket still present")
        check(sp.run(ready, env=private).returncode == 2, "expected no response from private socket")
        check(home.stat().st_uid == os.getuid() and not home.is_symlink(), "private directory changed")
        shutil.rmtree(home)
        check(not home.exists(), "cleanup incomplete")
        print("Verified no server response or socket. Removed only this run's fresh cluster.")


class Lab:
    def __init__(self, psql, env):
        self.psql, self.env = psql, env

    def sql(self, command, error=None):
        task = sp.run(self.psql, input=command+"\n", env=self.env, text=True,
                      stdout=sp.PIPE, stderr=sp.PIPE, timeout=20)
        return self.outcome(task.returncode, task.stdout, task.stderr, error)

    @staticmethod
    def outcome(code, out, err, error):
        if error:
            check(code == 3 and error in err, f"expected {error}, received {err[:250]}")
            return error
        check(code == 0, f"unexpected psql failure: {err[-600:]}")
        return out.strip()

    def blocked_pair(self, first, second, expected_error):
        # Two mutating sessions. A third, read-only observer confirms B was actually
        # blocked by A before commit. No assumed timing or sleep-only interleavings.
        writers = []
        try:
            def open_writer(tag):
                proc = sp.Popen(self.psql, env=dict(self.env, PGAPPNAME=tag), text=True,
                                stdin=sp.PIPE, stdout=sp.PIPE, stderr=sp.PIPE)
                writers.append(proc)
                return proc

            a = open_writer("lab_first")
            a.stdin.write("BEGIN;\n"+first+"\n")
            a.stdin.flush()
            check(select.select([a.stdout], [], [], 6)[0], "no first result")
            first_result = a.stdout.readline().strip()
            if not first_result:
                raise RuntimeError("first transaction failed: "+a.stderr.read(350))
            b = open_writer("lab_second")
            b.stdin.write(second+"\n")
            b.stdin.flush()
            limit = time.monotonic()+6
            while time.monotonic() < limit:
                if b.poll() is not None:
                    raise RuntimeError("second transaction did not wait: "+b.stderr.read(350))
                if self.sql("""SELECT EXISTS (SELECT 1 FROM pg_stat_activity a,pg_stat_activity b
                    WHERE a.application_name='lab_first' AND b.application_name='lab_second'
                    AND b.wait_event_type='Lock' AND a.pid=ANY(pg_blocking_pids(b.pid)));""") == "t":
                    break
                time.sleep(.015)
            else:
                raise RuntimeError("actual blocking was not observed")
            out, err = a.communicate("COMMIT;\n", timeout=10)
            self.outcome(a.returncode, out, err, None)
            out, err = b.communicate(timeout=10)
            self.outcome(b.returncode, out, err, expected_error)
            return first_result
        finally:
            for proc in writers:
                if proc.poll() is None:
                    proc.kill()
                    proc.wait(timeout=5)


def races(db, guarded):
    suite = "guard" if guarded else "current"
    pending = "8|t|f|pending"
    for label, second, refusal, baseline in [
        ("article delete at 7", delete(7), "workspace_conflict", "8|f|f|cancelled"),
        ("article delete unversioned", delete("NULL"), "active_booking", "8|f|f|cancelled"),
        ("project delete unversioned", delete("NULL", True), "active_booking", "8|t|f|cancelled"),
        ("same-slot second booking at 7", ARM, "schedule_approval_changed", "7|t|f|cancelled,pending"),
    ]:
        check(db.sql(SEED) == "t", "approval missing")
        check(db.sql(STATE) == "7|t|f|empty", "wrong precondition")
        token = uuid.UUID(db.blocked_pair(ARM, second, refusal if guarded else None))
        after = db.sql(STATE)
        first_status = db.sql(f"SELECT status FROM scheduled_publishes WHERE id='{token}';")
        check(first_status == ("pending" if guarded else "cancelled"), "wrong original booking")
        check(after == (pending if guarded else baseline), label+" unexpected state "+after)
        print(f"{suite}: {label}, lock verified, {refusal if guarded else 'committed'}, original {first_status}, state {after}")
    db.sql(SEED)
    db.blocked_pair(delete(7), ARM, "schedule_approval_changed")
    check(db.sql(STATE) == "8|f|f|empty", "late booking after deletion")
    print(f"{suite}: reverse order, lock verified, stale booking rejected.")


def controls(db):
    check(db.sql("""SELECT count(*) FROM pg_proc p WHERE p.pronamespace='public'::regnamespace
      AND p.proname IN ('lab_pending_revision','lab_protect_active_booking') AND p.prosecdef
      AND NOT EXISTS (SELECT FROM aclexplode(p.proacl) a WHERE a.grantee=0 AND privilege_type='EXECUTE')
      AND NOT has_function_privilege('authenticated',p.oid,'EXECUTE')
      AND NOT has_function_privilege('anon',p.oid,'EXECUTE')
      AND NOT has_function_privilege('service_role',p.oid,'EXECUTE');""") == "2", "trigger privileges")
    print("Both trigger functions deny direct execution to PUBLIC, anon, authenticated and service_role.")
    for status in ("pending","publishing","review_required"):
        db.sql(SEED)
        db.sql(ARM)
        if status != "pending":
            db.sql(f"UPDATE scheduled_publishes SET status='{status}';")
        before = db.sql(STATE)
        check(before.endswith("|"+status), "wrong status")
        db.sql(delete(int(before.split("|")[0])), "active_booking")
        check(db.sql(STATE) == before, "fresh-revision delete altered booking")
        db.sql("""INSERT INTO workspace_entities(user_id,collection,entity_id,data)
          VALUES(auth.uid(),'opportunities','a','{}'),(auth.uid(),'projects','other','{}');
          DELETE FROM workspace_entities WHERE collection='opportunities' OR entity_id='other';""")
        check(db.sql(STATE) == before, "unrelated delete altered booking")
        db.sql("DELETE FROM auth.users;")
        check(db.sql("SELECT (SELECT count(*) FROM workspace_meta),(SELECT count(*) FROM workspace_entities),(SELECT count(*) FROM publication_approvals);") == "0|0|0", "account cascade")
        expected = "publishing" if status == "publishing" else "cancelled"
        check(db.sql("SELECT status FROM scheduled_publishes;") == expected, "account queue cleanup changed")
        print(f"guard: {status}, current revision delete refused, unrelated deletes allowed, account cascade retained ({expected}).")
    db.sql(SEED)
    db.sql(ARM)
    db.sql("UPDATE scheduled_publishes SET status='cancelled';")
    db.sql(delete(8))
    check(db.sql(STATE) == "9|f|f|cancelled", "explicit cancellation then delete")
    print("guard: explicitly cancelled deletion still permitted.")


if __name__ == "__main__":
    args = argparse.ArgumentParser(description=__doc__)
    args.add_argument("checkout", type=Path)
    ddl = migration_ddl(args.parse_args().checkout)
    with cluster() as lab:
        lab.sql(ddl)
        print("State = revision | article exists | mirror present | queue statuses")
        races(lab, False)
        lab.sql(GUARD)
        races(lab, True)
        controls(lab)
    print("PASS")
