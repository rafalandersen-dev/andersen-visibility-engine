#!/usr/bin/env python3
"""Offline SQL regression. Disposable PostgreSQL cluster on GitHub hosted Linux only.

Two service-role sessions contend in a new, private, disposable cluster. No
connection options, credentials, account records or clients outside that cluster.
The only application inputs are the pinned migrations below. These tests cover
ordinary (non-test-window) SQL admission, not scheduler or provider execution.
"""
import hashlib
import json
import os
import pwd
from pathlib import Path
import select
import shutil
import signal
import subprocess as sp
import sys
import tempfile
import time
from contextlib import contextmanager
from uuid import UUID

HERE = Path(__file__).resolve().parent
MIGRATIONS = HERE.parent.parent / "supabase" / "migrations"
PINS = {
    "20260719160000_ai_usage": "cb1086cd2a4b847d4526be9a3ba4ed731b579a3d26ee4cb72a399bf2a6e35a56",
    "20260726120000_workspace_entities": "7d2199916710401841391b91b654cadef7cfb687b5f600005034de3a56ca2c94",
    "20260907110000_ai_usage_fail_closed": "48e317b1a651dd54bce5a277f6df01d124ab2dd5275f9422761286342d881392",
    "20260907140000_ai_expense_reservations": "491ba80eba3ee252a8a632839758a0e39f70a9eb4803a3b1131f951461d4f17e",
    "20260908210000_restricted_ai_expense_permits": "75850890ce5654f4564f1b5b37f2aa7ac48116f770f522c5ab72aab15203f998",
    "20260909150000_generation_usage_receipts": "bcfbee43141e3fda4430e0ceb93196c457eee578bc70e352871f2b2ca16182f2",
    "20260910150000_weekly_preparation": "c95517e647de31bd21967127d3540f9d3a44114f638ef053493c0e1e1b0024e0",
    "20260919120000_ai_expense_default_budgets": "d44e5faf90211d93518b1437d68e2a6e51409032c919c552db014154e77e3447",
    "20260919130000_manual_free_ai_budgets": "e6317953fb10bd33b7e9da4da6b85748e995d50c8253dd0dd765dcdb050e0375",
    "20261028170000_bounded_weekly_test_windows": "25019b0874493109258de5c8380cfb32bb12d4853e324bd2d8077bb067503263",
}


def schema():
    # Only the referenced auth.users key and roles are synthetic. Load exact
    # blocks of unrelated workspace/scheduler migrations to satisfy references.
    yield """CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
             CREATE SCHEMA auth; CREATE TABLE auth.users(id uuid PRIMARY KEY);"""
    for name, digest in PINS.items():
        raw = (MIGRATIONS / (name + ".sql")).read_bytes()
        if hashlib.sha256(raw).hexdigest() != digest:
            raise RuntimeError("migration changed, review before running: " + name)
        text = raw.decode("utf-8")

        def block(start, stop):
            pos = text.index(start)
            return text[pos:text.index(stop, pos)]

        if name.endswith("_workspace_entities"):
            yield block("CREATE TABLE public.workspace_entities", "CREATE TABLE public.workspace_meta")
        elif name.endswith("_weekly_preparation"):
            yield block("CREATE TABLE public.project_scheduler_control", "CREATE FUNCTION public.read_project_scheduler_control")
            yield block("CREATE TABLE public.weekly_preparation_stages", "CREATE FUNCTION public.begin_weekly_preparation_stage")
        elif name.endswith("_bounded_weekly_test_windows"):
            yield block("CREATE TABLE public.weekly_test_windows", "CREATE FUNCTION public.register_weekly_test_window")
            yield block("CREATE OR REPLACE FUNCTION public.reserve_ai_expense", "-- Re-assert that replacing")
        else:
            yield text


def check(condition, label):
    if not condition:
        raise RuntimeError(label)


@contextmanager
def cluster():
    check(sys.platform == "linux" and os.getuid() != 0 and
          os.environ.get("GITHUB_ACTIONS") == "true" and
          os.environ.get("RUNNER_ENVIRONMENT") == "github-hosted",
          "requires hosted runner")
    config = shutil.which("pg_config", path="/usr/bin:/bin")
    check(config and os.path.isabs(config), "pg_config missing from PATH")
    with tempfile.TemporaryDirectory(prefix="usage-pg-", dir="/tmp") as tmp:
        root = Path(tmp)
        check(not any(c in tmp for c in ",'\"\n") and len(os.fsencode(tmp)) < 85,
              "need a shorter private path suitable for a Unix socket")
        env = {"HOME": tmp, "TMPDIR": tmp, "LC_ALL": "C", "TZ": "UTC", "PATH": "/usr/bin:/bin"}
        bin_dir = Path(sp.check_output([config, "--bindir"], env=env, cwd=tmp,
                                      timeout=5, text=True).strip())
        check(bin_dir.is_absolute(), "invalid PostgreSQL bindir")
        version = sp.check_output([bin_dir / "postgres", "--version"], env=env, cwd=tmp,
                                  timeout=5, text=True).split()
        check(version[:2] == ["postgres", "(PostgreSQL)"] and int(version[2].split(".")[0]) >= 15, "requires PostgreSQL 15+")
        data = root / "data"
        user, port = pwd.getpwuid(os.getuid()).pw_name, "55439"
        init = sp.run(
            [bin_dir / "initdb", "-D", data, "-U", user, "-E", "UTF8", "--no-locale",
             "--auth-local=peer", "--auth-host=reject", "--no-sync"],
            env=env, cwd=tmp, timeout=30, stdin=sp.DEVNULL, stdout=sp.DEVNULL, stderr=sp.PIPE,
        )
        if init.returncode:
            if b"shmget" in init.stderr and b"Operation not permitted" in init.stderr:
                raise RuntimeError("OS blocked PostgreSQL shared memory during initdb, no races ran")
            raise RuntimeError("isolated initdb failed")
        # The daemon is our own child, never pg_ctl against a supplied PGDATA.
        server = sp.Popen([bin_dir / "postgres", "-D", data, "-p", port, "-k", tmp,
                           "-c", "listen_addresses=", "-c", "unix_socket_permissions=0700",
                           "-c", "statement_timeout=15000", "-c", "idle_in_transaction_session_timeout=30000",
                           "-c", "shared_buffers=16MB", "-c", "max_connections=12",
                           "-c", "autovacuum=off", "-c", "jit=off"],
                          cwd=tmp, env=env, stdin=sp.DEVNULL, stdout=sp.DEVNULL,
                          stderr=sp.DEVNULL, start_new_session=True)
        try:
            limit = time.monotonic() + 15
            while True:
                check(server.poll() is None, "isolated postgres did not start")
                pidfile = data / "postmaster.pid"
                lines = pidfile.read_text().splitlines() if pidfile.exists() else []
                if len(lines) >= 8 and lines[7].strip() == "ready":
                    check(lines[0] == str(server.pid) and lines[4] == tmp and not lines[5].strip(),
                          "unexpected postmaster identity or listener")
                    break
                check(time.monotonic() < limit, "isolated cluster startup timeout")
                time.sleep(0.025)
            command = [bin_dir / "psql", "-X", "-w", "-qAt", "-P", "pager=off",
                       "-v", "ON_ERROR_STOP=1", "-h", tmp, "-p", port, "-U", user, "-d", "postgres"]
            yield command, env
        finally:
            if server.poll() is None:
                server.send_signal(signal.SIGINT)  # fast shutdown, roll back outstanding work
                try:
                    server.wait(timeout=10)
                except sp.TimeoutExpired:
                    server.send_signal(signal.SIGQUIT)
                    server.wait(timeout=10)


class Session:
    def __init__(self, command, env):
        self.proc = sp.Popen(command, env=env, cwd=env["HOME"], stdin=sp.PIPE, stdout=sp.PIPE,
                             stderr=sp.DEVNULL, start_new_session=True)

    def __enter__(self):
        return self

    def __exit__(self, *_):
        try:
            self.proc.stdin.close()
        except BrokenPipeError:
            pass
        try:
            self.proc.wait(timeout=2)
        except sp.TimeoutExpired:
            self.proc.kill()
            self.proc.wait()
        self.proc.stdout.close()

    def send(self, sql):
        self.proc.stdin.write((sql + "\n\\echo __END__\n").encode())
        self.proc.stdin.flush()

    def receive(self):
        buf = b""
        deadline = time.monotonic() + 18
        while not buf.endswith(b"__END__\n"):
            wait = max(0, deadline - time.monotonic())
            check(select.select([self.proc.stdout], [], [], wait)[0], "session timeout")
            part = os.read(self.proc.stdout.fileno(), 4096)
            check(part, "session failed or SQL rejected")
            buf += part
        return buf[:-len(b"__END__\n")].decode().strip()

    def query(self, sql):
        self.send(sql)
        return self.receive()

    def expect(self, sql, expected):
        check(self.query(sql) == expected, "unexpected SQL result")

    def as_service(self, sql, expected, rollback=False):
        end = " ROLLBACK;" if rollback else " COMMIT;"
        self.expect("BEGIN; SET LOCAL ROLE service_role; " + sql + end, expected)


class Race:
    def __init__(self, first, second):
        self.a, self.b = first, second
        self.count = 0
        for conn in (first, second):
            conn.expect("""SELECT current_setting('server_version_num')::integer >= 150000
                           AND current_setting('listen_addresses') = ''
                           AND inet_server_addr() IS NULL AND inet_client_addr() IS NULL
                           AND current_setting('transaction_isolation') = 'read committed';""", "t")
        self.waiter = int(second.query("SELECT pg_backend_pid();"))
        check(self.waiter != int(first.query("SELECT pg_backend_pid();")), "need two sessions")

    def run(self, label, first, expected_a, second, expected_b, rollback=False):
        print("Checking " + label, flush=True)
        for conn in (self.a, self.b):
            conn.expect("BEGIN; SET LOCAL ROLE service_role; SELECT current_user;", "service_role")
        self.a.expect(first, expected_a)
        self.b.send(second)
        deadline = time.monotonic() + 5
        while self.a.query(f"SELECT pg_backend_pid() = ANY(pg_blocking_pids({self.waiter}));") != "t":
            check(time.monotonic() < deadline, "waiter did not block on holder")
            time.sleep(0.01)
        self.a.expect("ROLLBACK;" if rollback else "COMMIT;", "")
        check(self.b.receive() == expected_b, "unexpected waiter decision")
        self.b.expect("COMMIT;", "")
        self.count += 1


def identity(number):
    return str(UUID(int=number))


ACCOUNT, PEER = identity(1), identity(2)
MONTH = "2026-12"


def claim(bucket, number):
    operation = {"contentGeneration": "generateContentCore", "imageGeneration": "generateArticleImageCore"}[bucket]
    return f"""SELECT used,cap,allowed,receipt_id='{identity(number)}',claim_status
        FROM public.claim_generation_usage('{identity(number)}','{ACCOUNT}','{MONTH}',
          '{bucket}',3,'{operation}','{identity(1000 + number)}');"""


def settle(number, outcome):
    return f"""SELECT receipt_id='{identity(number)}',state
        FROM public.settle_generation_usage('{identity(number)}','{ACCOUNT}','{outcome}');"""


def usage(race):
    db = race.a
    db.as_service(f"SELECT * FROM public.claim_ai_usage('{PEER}','{MONTH}','aiCredits',0,1);", "0|0|f")
    credits = f"SELECT * FROM public.claim_ai_usage('{ACCOUNT}','{MONTH}','aiCredits',1,1);"
    race.run("first and last AI credit", credits, "1|1|t", credits, "1|1|f")
    db.expect(f"SELECT used FROM public.ai_usage WHERE bucket='aiCredits' AND user_id='{ACCOUNT}';", "1")
    for bucket, n in (("contentGeneration", 10), ("imageGeneration", 20)):
        db.as_service(f"SELECT * FROM public.claim_ai_usage('{ACCOUNT}','{MONTH}','{bucket}',3,2);", "2|3|t")
        counter = f"SELECT used FROM public.ai_usage WHERE bucket='{bucket}';"
        history = f"""SELECT string_agg(state,',' ORDER BY id) FROM public.ai_generation_usage_receipts
                      WHERE bucket='{bucket}' AND user_id='{ACCOUNT}' AND period='{MONTH}';"""
        accepted, denied, replay = "3|3|t|t|reserved", "3|3|f|t|denied", "3|3|f|t|replayed"
        race.run(bucket + " final unit", claim(bucket, n), accepted, claim(bucket, n+1), denied)
        db.expect(counter, "3")
        db.expect(history, "reserved,denied")
        refund = settle(n, "released")
        race.run(bucket + " simultaneous release", refund, "t|released", refund, "t|released")
        db.expect(counter, "2")
        db.as_service(claim(bucket, n), "2|3|f|t|replayed")
        db.expect(counter, "2")
        race.run(bucket + " rollback leaves unit available", claim(bucket, n+2), accepted,
                 claim(bucket, n+3), accepted, rollback=True)
        db.expect(history, "released,denied,reserved")
        db.expect(counter, "3")
        db.as_service(settle(n+3, "released"), "t|released")
        same = claim(bucket, n+4)
        race.run(bucket + " duplicate receipt", same, accepted, same, replay)
        finish = settle(n+4, "completed")
        race.run(bucket + " simultaneous completion", finish, "t|completed", finish, "t|completed")
        db.as_service(same, replay)
        db.expect(counter, "3")
        db.expect(history, "released,denied,released,completed")


def reserve(n, user=ACCOUNT):
    return f"""SELECT allowed,reason,period=to_char(now() AT TIME ZONE 'UTC','YYYY-MM')
          FROM public.reserve_ai_expense('{identity(n)}','{user}','{identity(n+5000)}',
             'synthetic','offline','generateContentCore',500);"""


def reconcile(n, unknown=False):
    fields = "NULL,'uncertain'" if unknown else "300,'succeeded','synthetic'"
    return f"SELECT * FROM public.reconcile_ai_expense('{identity(n)}','{ACCOUNT}',{fields});"


def budget(db, global_cap, account_cap):
    db.expect(f"""TRUNCATE public.ai_expense_requests, public.ai_expense_budgets;
        INSERT INTO public.ai_expense_budgets(scope,period,cap_microusd,spent_microusd)
        SELECT scope,to_char(now() AT TIME ZONE 'UTC','YYYY-MM'),cap,100 FROM
          (VALUES('global',{global_cap}),('user:{ACCOUNT}',{account_cap}),('user:{PEER}',1100)) v(scope,cap);""", "")


def balances(db, expected, records):
    # Check both ledgers and the inactive account independently of the RPC response.
    db.expect("""SELECT scope,reserved_microusd,spent_microusd FROM public.ai_expense_budgets
              WHERE NOT paused AND reserved_microusd+spent_microusd <= cap_microusd ORDER BY scope;""",
              f"global|{expected}\nuser:{ACCOUNT}|{expected}\nuser:{PEER}|0|100")
    db.expect("""SELECT request_id,state,coalesce(actual_microusd,-1)
                 FROM public.ai_expense_requests ORDER BY request_id;""", records)


def money(race):
    db = race.a
    yes, no, duplicate = "t|reserved|t", "f|budget_exhausted|t", "f|duplicate_request|t"
    budget(db, 1100, 100)
    db.as_service(reserve(100), no)
    balances(db, "0|100", "")
    budget(db, 1100, 600)
    # Mirror the preceding scheduler-stage claim with its exact native ID.
    db.expect("TRUNCATE public.ai_generation_usage_receipts, public.ai_usage;", "")
    use = f"""SELECT used,allowed,claim_status FROM public.claim_generation_usage(
        '{identity(200)}','{ACCOUNT}',to_char(now() AT TIME ZONE 'UTC','YYYY-MM'),
        'contentGeneration',1,'generateContentCore','{identity(101)}');"""
    db.as_service(use, "1|t|reserved")
    race.run("last account budget, global headroom", reserve(101), yes, reserve(102), no)
    balances(db, "500|100", identity(101) + "|reserved|-1")
    race.run("unknown cost keeps full reservation", reconcile(101, True), "unknown|f", reserve(103), no)
    balances(db, "500|100", identity(101) + "|unknown|-1")
    db.as_service(settle(200, "released"), "t|released")
    db.as_service(use, "0|f|replayed")
    db.as_service(reserve(101), duplicate)
    db.as_service(reserve(109), no)
    db.expect("""SELECT r.state AS generation_state,u.used,e.state AS expense_state,e.reserved_microusd
        FROM public.ai_generation_usage_receipts r
        JOIN public.ai_usage u USING(user_id,period,bucket)
        JOIN public.ai_expense_requests e ON e.user_id=r.user_id
          AND e.period=r.period AND e.request_id=r.native_attempt_id;""", "released|0|unknown|500")
    balances(db, "500|100", identity(101) + "|unknown|-1")
    race.run("concurrent reconciliation after unknown", reconcile(101), "settled|f", reconcile(101), "settled|f")
    balances(db, "0|400", identity(101) + "|settled|300")
    budget(db, 600, 1100)
    race.run("last shared global budget, separate accounts", reserve(104), yes, reserve(105, PEER), no)
    balances(db, "500|100", identity(104) + "|reserved|-1")
    budget(db, 1100, 1100)
    race.run("duplicate money reservation with headroom", reserve(106), yes, reserve(106), duplicate)
    balances(db, "500|100", identity(106) + "|reserved|-1")
    db.as_service(reconcile(106), "settled|f")
    db.as_service(reserve(106), duplicate)
    balances(db, "0|400", identity(106) + "|settled|300")
    budget(db, 1100, 1100)
    db.as_service(reserve(107), yes)
    overrun = f"""SELECT * FROM public.reconcile_ai_expense(
                '{identity(107)}','{ACCOUNT}',600,'succeeded','synthetic');"""
    db.as_service(overrun, "settled|t")
    db.as_service(overrun, "settled|t")
    db.as_service(reserve(108, PEER), "f|budget_paused|t")
    db.expect("""SELECT scope,reserved_microusd,spent_microusd,paused
                 FROM public.ai_expense_budgets ORDER BY scope;""",
              f"global|0|700|t\nuser:{ACCOUNT}|0|700|t\nuser:{PEER}|0|100|f")
    db.expect("""SELECT request_id,state,actual_microusd
                 FROM public.ai_expense_requests ORDER BY request_id;""",
              identity(107) + "|settled|600")


class SerialPlan:
    """Export the same SQL in commit order. No connection or waiting simulated."""
    as_service = Session.as_service

    def __init__(self):
        self.a = self
        self.checks = []
        self.label = "initial limits"

    def expect(self, sql, expected):
        self.checks.append([self.label, sql, expected])

    def run(self, label, first, expected_a, second, expected_b, rollback=False):
        self.label = label
        self.as_service(first, expected_a, rollback)
        self.as_service(second, expected_b)


def interrupted(*_):
    raise KeyboardInterrupt()


def main():
    signal.signal(signal.SIGTERM, interrupted)
    signal.signal(signal.SIGHUP, interrupted)
    migrations = list(schema())
    if sys.argv[1:] == ["--serial-json"]:
        plan = SerialPlan()
        usage(plan)
        money(plan)
        print(json.dumps({"migrations": migrations, "checks": plan.checks}))
        return
    check(len(sys.argv) == 1, "unexpected arguments")
    with cluster() as params, Session(*params) as a, Session(*params) as b:
        race = Race(a, b)
        for index, migration in enumerate(migrations):
            try:
                a.expect(migration, "")
            except RuntimeError as exc:
                raise RuntimeError(f"schema step {index} failed") from exc
        usage(race)
        money(race)
    check(race.count == 16, "incomplete contention check")
    print(f"PASS {race.count} observed blocked transactions, private cluster removed.")


if __name__ == "__main__":
    try:
        main()
    except (KeyboardInterrupt, Exception) as error:
        # Never print provider payloads, fixture rows, command lines or local settings.
        reason = str(error) if type(error) is RuntimeError else type(error).__name__
        sys.exit("FAIL " + reason)
