#!/usr/bin/env python3
"""Race the proposed booking transaction in a disposable local cluster.
Usage: python3 -I scripts/atomic-booking-concurrency.py CHECKOUT.

Needs pg_config for PostgreSQL 15-18 in PATH. Uses only one fresh private Unix socket,
never a running cluster. No external dependencies, migration writes or scheduled jobs.
"""
import argparse
import contextlib
from pathlib import Path
import json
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
    reviews = "20260911010000_output_knowledge_reviews"
    # Keep the actual storage tables, batch, queue, approval and trigger definitions.
    # Only the auth identity and app roles are simulated. No unrelated jobs/extensions.
    return "\n".join([
        """
        CREATE ROLE authenticated; CREATE ROLE service_role; CREATE ROLE anon;
        CREATE SCHEMA auth;
        CREATE TABLE auth.users(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          deleted_at timestamptz, banned_until timestamptz);
        CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql SECURITY DEFINER
          SET search_path='' AS $$ SELECT id FROM auth.users WHERE current_setting('role')='authenticated' LIMIT 1 $$;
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
        sql("20260911060000_project_team_approval_policy", "CREATE FUNCTION public.read_publication_reviewed_images"),
        sql("20260911105000_scheduled_publish_fairness"),
        sql("20260907190000_auto_scheduler_leases"),
        sql("20260910150000_weekly_preparation", "", "CREATE FUNCTION public.begin_weekly_preparation_stage"),
        sql(weekly, "CREATE FUNCTION public.arm_scheduler_publication", "-- One bounded account-scoped read"),
        sql("20260910200000_publication_evidence"),
        sql("20261228160000_publication_send_holds"),
        sql(reviews, "", "-- One account lock"),
        sql(reviews, "CREATE FUNCTION public.invalidate_output_knowledge_review", "-- Evidence changes withdraw"),
    ])


SEED = """
TRUNCATE auth.users,scheduled_publishes CASCADE;
INSERT INTO auth.users(id) VALUES('10000000-0000-4000-8000-000000000001');
INSERT INTO workspace_meta(user_id,rev) VALUES('10000000-0000-4000-8000-000000000001',7);
INSERT INTO workspace_entities(user_id,collection,entity_id,data)
VALUES ('10000000-0000-4000-8000-000000000001','projects','p','{"id":"p","publishMode":"manualLive","connectorType":"wordpress",
          "websiteUrl":"https://site.invalid","autoScheduler":{"enabled":true,"mode":"auto_publish"}}'),
       ('10000000-0000-4000-8000-000000000001','content','a','{"id":"a","projectId":"p","status":"Approved","title":"Synthetic",
           "markdown":"Local","slug":"a","autoSchedulerPlannedAt":"2099-12-01T10:00:00.123456Z"}');
INSERT INTO output_knowledge_reviews(user_id,project_id,asset_id,review_id,version_hash,context_hash)
VALUES('10000000-0000-4000-8000-000000000001','p','a',gen_random_uuid(),repeat('a',64),repeat('b',64));
SELECT set_publication_approval('10000000-0000-4000-8000-000000000001','p','a',7,repeat('a',64),true);
"""


def delete(rev, project=False):
    target = '{"collection":"projects","entity_id":"p"}' if project else '{"collection":"content","entity_id":"a"}'
    return f"""SET ROLE authenticated;
        SELECT apply_workspace_entity_batch(auth.uid(),'[]','[{target}]','{{}}',{rev});"""


STATE = """
SELECT rev,
       EXISTS(SELECT FROM workspace_entities WHERE collection='content') AS article,
       EXISTS(SELECT FROM workspace_entities WHERE collection='content' AND data?'scheduledPublishAt') AS mirrored,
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
    home = Path(tempfile.mkdtemp(prefix="milo-atomic-pg-", dir="/tmp"))
    check(home.owner() and home.stat().st_uid == os.getuid() and home.stat().st_mode & 0o777 == 0o700,
          "expected private, owned directory")
    data = home / "data"
    private = dict(base, PATH=str(bindir) + ":/usr/bin:/bin", HOME=str(home), TMPDIR=str(home),
                   PGSYSCONFDIR=str(home), PGCONNECT_TIMEOUT="3", PGOPTIONS="-c statement_timeout=15000 -c client_min_messages=warning")
    psql = [str(bindir / "psql"), "-X", "-v", "ON_ERROR_STOP=1", "-Atq", "-v", "VERBOSITY=verbose", "-w",
            "-h", str(home), "-p", "5432", "-U", "milo_lab", "-d", "postgres"]
    ctl = [str(bindir / "pg_ctl"), "-D", str(data)]
    ready = [str(bindir / "pg_isready"), "-q", "-h", str(home), "-p", "5432",
             "-U", "milo_lab", "-d", "postgres", "-t", "2"]
    started = False
    try:
        sp.run([bindir / "initdb", "-D", data, "--username=milo_lab", "--no-locale", "--encoding=UTF8",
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
        server.sql("CREATE DATABASE milo_booking_lab;")
        isolated = Lab([*psql[:-1], "milo_booking_lab"], private)
        check(isolated.sql("SELECT current_database(),current_user,inet_client_addr() IS NULL;")
              == "milo_booking_lab|milo_lab|t", "wrong lab database")
        yield isolated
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

    def pair(self, first, second, expected_error=None, *, rollback=False, immediate=False):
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
            end = "ROLLBACK;\n" if rollback else "COMMIT;\n"
            if immediate:
                # The queue is held. Assert a NOWAIT refusal or SKIP LOCKED
                # result before allowing the first transaction to finish.
                out, err = b.communicate(timeout=6)
                second_result = self.outcome(b.returncode, out, err, expected_error)
                out, err = a.communicate(end, timeout=10)
                self.outcome(a.returncode, out, err, None)
                print("Verified immediate result with first transaction open.")
                return first_result, second_result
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
            out, err = a.communicate(end, timeout=10)
            self.outcome(a.returncode, out, err, None)
            out, err = b.communicate(timeout=10)
            second_result = self.outcome(b.returncode, out, err, expected_error)
            print("lock verified", "rollback" if rollback else "commit")
            return first_result, second_result
        finally:
            for proc in writers:
                if proc.poll() is None:
                    proc.kill()
                    proc.wait(timeout=5)


SLOT = "2099-12-01T10:00:00.123456Z"
DUE = "2000-12-01T10:00:00.123456Z"
PENDING = "8|t|t|pending"
CLAIM = "SET ROLE service_role; SELECT count(*) FROM public.claim_scheduled_publishes(1,3);"
BLIND = """SET ROLE authenticated; SELECT apply_workspace_entity_batch(auth.uid(),
  '[{"collection":"content","entity_id":"a","ord":0,"data":{"id":"a","projectId":"p","status":"Approved"}}]',
  '[]','{}',NULL);"""


def install(db, root):
    db.sql(migration_ddl(root))
    marker = "CREATE TEMP TABLE milo_atomic_fixture(marker boolean);\n"
    disposable = "SET milo.fixture = 'disposable';\n"
    for name in ("atomic-booking-lab.sql", "atomic-booking-compatibility.sql"):
        ddl = (root / "scripts" / name).read_text(encoding="utf-8")
        db.sql(marker + ddl, "fixture_only")
        db.sql(disposable + ddl, "fixture_only")
        db.sql(disposable + marker + ddl)
    print("Both experiments refused incomplete setup and installed in the disposable database.")


def fresh(db):
    check(db.sql(SEED) == "t", "approval missing")
    check(db.sql(STATE) == "7|t|f|empty", "wrong precondition")
    return str(uuid.UUID(db.sql("SELECT claim_auto_scheduler_lease('10000000-0000-4000-8000-000000000001','p','2099-12');")))


def request(db, action="manual", rev=7, prior=None, lease=None, slot=SLOT):
    # Both writers read their own inputs BEFORE the race. Never fetch the latest
    # row inside the RPC and pass it back as if the caller reviewed that version.
    saved = db.sql("SELECT data::text FROM workspace_entities WHERE collection='content' AND entity_id='a';")
    check(json.loads(saved)["projectId"] == "p", "wrong saved scope")
    old = f"'{uuid.UUID(prior)}','{slot}','pending'" if prior else "NULL,NULL,NULL"
    token = f"'{uuid.UUID(lease)}'" if lease else "NULL"
    tail = "NULL,NULL,NULL,NULL" if action == "cancel" else f"'{SLOT}',repeat('a',64),NULL,{token}"
    return f"""SET ROLE service_role; SET TIME ZONE 'Asia/Kathmandu';
      SELECT atomic_booking_lab.commit_booking('{action}','10000000-0000-4000-8000-000000000001','p','a',{rev},
        '{saved.replace("'", "''")}'::jsonb,{old},{tail})->>'id';"""


def confirm(db, token, state=PENDING, slot=SLOT):
    actual = db.sql(STATE)
    check(actual == state, f"expected {state}, got {actual}")
    check(db.sql(f"""SELECT count(*) FROM scheduled_publishes q JOIN workspace_entities a
        ON a.user_id=q.user_id AND a.collection='content' AND a.entity_id=q.asset_id
        WHERE q.id='{uuid.UUID(token)}' AND q.status='pending' AND q.publish_at='{slot}'
          AND q.attempts=0 AND q.claimed_at IS NULL AND q.user_id='10000000-0000-4000-8000-000000000001'
          AND q.project_id=a.data->>'projectId' AND q.asset_id='a' AND q.project_id='p'
          AND a.data->>'scheduledPublishQueueId'=q.id::text
          AND a.data->>'scheduledPublishStatus'=q.status
          AND (a.data->>'scheduledPublishAt')::timestamptz=q.publish_at;""") == "1", "ticket mismatch")
    check(db.sql("SELECT active FROM output_knowledge_reviews;") == "t", "schedule invalidated review")


def admission_races(db):
    for left, right in [("manual", "manual"), ("automatic", "manual"),
                        ("manual", "automatic"), ("automatic", "automatic")]:
        lease = fresh(db)
        manual, auto = request(db), request(db, "automatic", lease=lease)
        calls = {"manual": manual, "automatic": auto}
        print(left, "against", right)
        token, _ = db.pair(calls[left], calls[right], "stale_revision")
        confirm(db, token)

    for label, second, refusal in [
        ("article delete", delete(7), "workspace_conflict"),
        ("article delete no revision", delete("NULL"), "active_booking"),
        ("project delete", delete(7, True), "workspace_conflict"),
        ("project delete no revision", delete("NULL", True), "active_booking"),
        ("blind article save", BLIND, "active_booking"),
    ]:
        fresh(db)
        print(label)
        token, _ = db.pair(request(db), second, refusal)
        confirm(db, token)

    fresh(db)
    print("delete before booking")
    db.pair(delete(7), request(db), "stale_revision")
    check(db.sql(STATE) == "8|f|f|empty", "booking after deletion")
    lease = fresh(db)
    print("rollback first manual, allow waiting scheduler")
    lost, kept = db.pair(request(db), request(db, "automatic", lease=lease), rollback=True)
    check(lost != kept, "rolled-back ticket reused")
    confirm(db, kept)


def lifecycle_races(db):
    for cancel_first in (True, False):
        fresh(db)
        prior = db.sql(request(db))
        confirm(db, prior)
        cancel = request(db, "cancel", 8, prior)
        rebook = request(db, "manual", 8, prior)
        print("cancel before replacement" if cancel_first else "replacement before cancel")
        token, _ = db.pair(cancel, rebook, "stale_revision") if cancel_first else db.pair(rebook, cancel, "stale_revision")
        check(db.sql(f"SELECT status FROM scheduled_publishes WHERE id='{prior}';") == "cancelled",
              "predecessor not cancelled")
        if cancel_first:
            check(token == prior and db.sql(STATE) == "9|t|f|cancelled", "lost cancellation")
            check(db.sql(delete(9)) == "10", "deletion after cancellation refused")
        else:
            check(token != prior, "same-slot replacement reused predecessor")
            db.sql(request(db, "cancel", 9, prior), "booking_changed")
            confirm(db, token, "9|t|t|cancelled,pending")

    fresh(db)
    prior = db.sql(request(db))
    print("rollback replacement before cancellation")
    lost, kept = db.pair(request(db, "manual", 8, prior), request(db, "cancel", 8, prior), rollback=True)
    check(lost != kept and kept == prior and db.sql(STATE) == "9|t|f|cancelled", "partial replacement")
    fresh(db)
    prior = db.sql(request(db))
    saved = db.sql("SELECT data::text FROM workspace_entities WHERE collection='content';")
    blind = BLIND.replace('{"id":"a","projectId":"p","status":"Approved"}', saved.replace("'", "''"))
    print("cancel before delayed unversioned save")
    db.pair(request(db, "cancel", 8, prior), blind, "inactive_booking")
    check(db.sql(STATE) == "9|t|f|cancelled", "resurrected mirror")
    fresh(db)
    prior = db.sql(request(db))
    print("review hold before cancellation")
    db.pair("UPDATE scheduled_publishes SET status='review_required' RETURNING id;",
            request(db, "cancel", 8, prior), "stale_revision")
    check(db.sql(STATE) == "9|t|t|review_required", "lost review hold")
    db.sql(delete("NULL"), "active_booking")


def claim_races(db):
    for cancel_first in (True, False):
        fresh(db)
        prior = db.sql(request(db))
        # Simulate the passage of time in the disposable fixture only.
        db.sql(f"""BEGIN; UPDATE scheduled_publishes SET publish_at='{DUE}';
            UPDATE workspace_entities SET data=data||jsonb_build_object('scheduledPublishAt','{DUE}'::text)
            WHERE collection='content'; COMMIT;""")
        confirm(db, prior, slot=DUE)
        cancel = request(db, "cancel", 8, prior, slot=DUE)
        if cancel_first:
            print("claim skips locked cancellation")
            token, count = db.pair(cancel, CLAIM, immediate=True)
            check(token == prior and count == "0" and db.sql(STATE) == "9|t|f|cancelled", "claimed locked ticket")
            check(db.sql(CLAIM) == "0", "claimed cancelled ticket")
        else:
            print("cancel refuses locked claim")
            count, _ = db.pair(CLAIM, cancel, "55P03", immediate=True)
            check(count == "1" and db.sql(STATE) == "8|t|t|publishing", "claim missing")
            db.sql(cancel, "booking_changed")
            check(db.sql("SELECT attempts,claimed_at IS NOT NULL FROM scheduled_publishes;") == "1|t",
                  "claim modified by stale cancel")
            print("two workers retry the same claim")
            when = db.sql("SELECT claimed_at::text FROM scheduled_publishes;")
            winner = uuid.uuid4()
            left = admission(db, winner, (prior, when))
            right = admission(db, uuid.uuid4(), (prior, when))
            check(db.pair(left, right) == ("t", "f"), "two workers admitted for one claim")
            check(db.sql("SELECT attempt_id FROM publication_send_holds; SELECT id FROM publication_evidence;")
                  == f"{winner}\n{winner}", "wrong winner for claim")


def admission(db, token, claim=None):
    snapshot = db.sql("""SELECT jsonb_build_object('assetId','a','projectId','p','title','Synthetic',
      'slug','a','markdown','Local','version',jsonb_build_object('algorithm','milo-publication-v1','hash',repeat('a',64)),
      'destination',jsonb_build_object('connector','wordpress','type','blogPost',
      'binding',public.publication_dispatch_binding(a.data,p.data)))::text
      FROM workspace_entities a,workspace_entities p WHERE a.collection='content' AND p.collection='projects';""")
    routine, extra = "public.begin_publication_evidence", ""
    if claim:
        queue, when = claim
        routine = "atomic_booking_lab.begin_claimed_publication"
        extra = f",'{uuid.UUID(queue)}','{DUE}','{when}'"
    return f"""SET ROLE service_role;
      SELECT {routine}('10000000-0000-4000-8000-000000000001','p','a','{token}',repeat('a',64),
        '{snapshot.replace("'", "''")}'::jsonb{extra});"""


def evidence_races(db):
    fresh(db)
    print("booking before manual publication")
    ticket, result = db.pair(request(db), admission(db, uuid.uuid4()))
    check(result == "f", "manual publication admitted while booked")
    confirm(db, ticket)
    check(db.sql("SELECT count(*) FROM publication_send_holds; SELECT count(*) FROM publication_evidence;")
          == "0\n0", "unexpected hold or evidence")
    for label, second in [("booking", None), ("article deletion", delete(7)), ("project deletion", delete(7, True))]:
        fresh(db)
        attempt = uuid.uuid4()
        print("manual publication before", label)
        result, _ = db.pair(admission(db, attempt), second or request(db), "publication_in_flight")
        check(result == "t" and db.sql(STATE) == "7|t|f|empty", "manual admission not preserved")
        check(db.sql("""SELECT h.attempt_id,e.outcome FROM publication_send_holds h
            JOIN publication_evidence e ON e.id=h.attempt_id AND e.user_id=h.user_id
            AND e.project_id=h.project_id AND e.asset_id=h.asset_id;""") == f"{attempt}|started", "lost send evidence")


if __name__ == "__main__":
    args = argparse.ArgumentParser(description=__doc__)
    args.add_argument("checkout", type=Path)
    checkout = args.parse_args().checkout
    with cluster() as lab:
        install(lab, checkout)
        admission_races(lab)
        lifecycle_races(lab)
        claim_races(lab)
        evidence_races(lab)
    print("PASS")
