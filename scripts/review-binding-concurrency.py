#!/usr/bin/env python3
"""Exercise private Review bindings in a fresh Unix-socket-only PostgreSQL lab.

Run python3 -I scripts/review-binding-concurrency.py CHECKOUT. No DSN, live worker,
connector, API, or network. Requires scripts/review-binding-lab.sql and scripts/review-transition-fixture/.
"""
import argparse
import json
from pathlib import Path
import runpy
import uuid

# Keep one implementation of the initdb, no-listener, proof-of-lock and cleanup
# checks. This file must be next to the repository's original rehearsal harness.
base = runpy.run_path(str(Path(__file__).with_name("atomic-booking-concurrency.py")))
check = base["check"]
owner = "10000000-0000-4000-8000-000000000001"
scope = f"'{owner}','p','a'"
where = f"user_id='{owner}' AND project_id='p' AND asset_id='a'"
slot = base["SLOT"]
claimed = "2099-12-01T10:00:01.123456Z"
version = "repeat('a',64)"
marker = "CREATE TEMP TABLE milo_atomic_fixture(marker boolean);\n"
disposable = "SET milo.fixture = 'disposable';\n"


def install(db, root):
    def part(name, start, end=None):
        data = (root / "supabase" / "migrations" / (name + ".sql")).read_text(encoding="utf-8")
        i = data.index(start)
        return data[i:data.index(end, i) if end else len(data)]

    def guarded(name):
        ddl = (root / "scripts" / name).read_text(encoding="utf-8")
        db.sql(marker + ddl, "fixture_only")
        db.sql(disposable + ddl, "fixture_only")
        db.sql(disposable + marker + ddl)

    base["install"](db, root)
    guarded("booking-transaction-api.sql")
    # Same team and provenance definitions and ordering as review-grant-origin.test.ts.
    db.sql(disposable + marker + "\n".join([
        part("20260911020000_project_team_reads",
             "CREATE FUNCTION public.assert_project_team_account", "CREATE TABLE public.project_team_media_limits"),
        part("20260911050000_project_team_edits", "CREATE FUNCTION public.project_team_authorship_hash",
             "CREATE FUNCTION public.save_project_team_draft"),
        part("20260911060000_project_team_approval_policy",
             "CREATE FUNCTION public.invalidate_project_team_approvals",
             "CREATE FUNCTION public.read_project_team_approval_policy"),
        part("20260927190000_citation_improvement_head_guard",
             "CREATE FUNCTION public.read_publication_approval_provenance_v1"),
        (root / "scripts" / "review-transition-fixture" / "capture.sql").read_text(encoding="utf-8"),
        (root / "scripts" / "review-transition-fixture" / "activate.sql").read_text(encoding="utf-8"),
    ]))
    guarded("review-binding-lab.sql")
    check(db.sql("SELECT slot_transition.enforcing();") == "t", "capture-only is insufficient")


def rev(db):
    return int(db.sql(f"SELECT rev FROM public.workspace_meta WHERE user_id='{owner}';"))


def epoch(db):
    return str(uuid.UUID(db.sql(f"SELECT epoch FROM review_trial.generation WHERE {where};")))


def explicit(expected, prior="NULL"):
    return f"""SET ROLE service_role;
      SELECT public.record_owner_publication_review_v1({scope},{expected},{version},
              '{uuid.uuid4()}',{prior},NULL);"""


def generic(expected, approve):
    return f"public.set_publication_approval({scope},{expected},{version},{'true' if approve else 'false'})"


def replace(expected, human):
    # Lab-only observer supplies the post-revocation token as a separate read
    # inside the writer transaction. The first stdout line must be the final
    # decision, never the intermediate revoke (Lab.pair's synchronization point).
    revoke = f"""SET ROLE service_role;
      DO $$ BEGIN IF {generic(expected, False)} IS DISTINCT FROM true
        THEN RAISE EXCEPTION 'fixture_revoke_failed'; END IF; END; $$;
      RESET ROLE;
      SELECT epoch AS prior FROM review_trial.generation WHERE {where} \\gset
    """
    if human:
        return revoke + explicit(expected, ":'prior'")
    return revoke + f"SET ROLE service_role; SELECT {generic(expected, True)};"


def replacement_tx(expected, human):
    # Lab.pair opens A's transaction but B is otherwise in psql autocommit.
    return "BEGIN;\n" + replace(expected, human) + "\nCOMMIT;"


def seed(db, human=True):
    db.sql(base["SEED"].split("SELECT set_publication_approval")[0].replace("auto_publish", "approve_first"))
    check(db.sql(f"SELECT count(*) FROM review_trial.generation WHERE {where};") == "0", "generation leaked")
    check(db.sql(explicit(7) if human else f"SET ROLE service_role; SELECT {generic(7, True)};") == "t",
          "initial grant failed")
    return epoch(db)


def booking(db):
    return base["request"](db, rev=rev(db)).replace(
        "atomic_booking_lab.commit_booking(", "public.commit_publication_booking_v1(")


def claim(db, queue, pinned=None):
    queue = str(uuid.UUID(queue))
    expected = pinned or epoch(db)
    check(db.sql(f"SELECT epoch FROM review_trial.slot WHERE queue_id='{queue}';") == expected,
          "booking did not capture the exact human grant")
    check(db.sql(f"""UPDATE public.scheduled_publishes
       SET status='publishing',claimed_at='{claimed}',attempts=attempts+1
       WHERE id='{queue}' AND status='pending' AND publish_at='{slot}' RETURNING id;""") == queue,
          "synthetic claim missing")
    return queue


def admit(db, queue, attempt):
    # Freeze all three claim fields before starting the competing transactions.
    snap = db.sql("""SELECT jsonb_build_object('assetId','a','projectId','p','title','Synthetic',
      'slug','a','markdown','Local','version',jsonb_build_object('algorithm','milo-publication-v1','hash',repeat('a',64)),
      'destination',jsonb_build_object('connector','wordpress','type','blogPost',
      'binding',public.publication_dispatch_binding(a.data,p.data)))::text
      FROM workspace_entities a,workspace_entities p WHERE a.collection='content' AND p.collection='projects';""")
    record = dict(json.loads(snap), scheduledQueueId=queue, scheduledClaimedAt=claimed,
                  scheduledWorkspaceRevision=rev(db))
    wire = json.dumps(record).replace("'", "''")
    return f"""SET ROLE service_role;
      SELECT public.begin_claimed_publication_v1({scope},'{attempt}',{version},
        '{wire}'::jsonb,'{queue}','{slot}','{claimed}');"""


def verify(db, queue=None, attempt=None):
    counts = db.sql("""SELECT (SELECT count(*) FROM public.scheduled_publishes),
         (SELECT count(*) FROM slot_transition.binding),(SELECT count(*) FROM slot_transition.capture_error),
         (SELECT count(*) FROM public.publication_evidence),(SELECT count(*) FROM public.publication_send_holds),
         (SELECT count(*) FROM review_trial.slot),(SELECT count(*) FROM review_trial.admitted);""")
    n, m = int(queue is not None), int(attempt is not None)
    check(counts == f"{n}|{n}|0|{m}|{m}|{n}|{m}", f"unexpected booking, binding, capture, evidence, hold, pin or admission counts: {counts}")
    if not queue:
        check(db.sql("SELECT data ? 'scheduledPublishQueueId' FROM workspace_entities WHERE collection='content';")
              == "f", "unexpected booking mirror")
        return
    check(db.sql(f"""SELECT count(*) FROM slot_transition.binding b
          JOIN public.scheduled_publishes q ON q.id=b.queue_id
          WHERE q.id='{queue}' AND q.status='publishing' AND q.claimed_at='{claimed}' AND q.attempts=1
          AND b.saved_mode='review' AND b.source='schedule_approved_publication' AND b.version_hash={version};""")
          == "1", "claim or binding changed")
    if attempt:
        check(db.sql(f"""SELECT count(*) FROM public.publication_evidence e
             JOIN public.publication_send_holds h ON h.attempt_id=e.id AND h.user_id=e.user_id
             AND h.asset_id=e.asset_id AND h.project_id=e.project_id
             JOIN review_trial.admitted a ON a.attempt_id=e.id AND a.user_id=e.user_id AND a.project_id=e.project_id
             JOIN review_trial.slot s ON s.queue_id=a.queue_id AND s.epoch=a.epoch
             WHERE s.queue_id='{queue}' AND e.id='{attempt}' AND e.snapshot->>'scheduledQueueId'='{queue}'
               AND e.outcome='started' AND e.version_hash={version};""") == "1", "lost the winning attempt")


def prove(db, queue, permitted):
    attempt = uuid.uuid4()
    if permitted:
        check(db.sql(admit(db, queue, attempt)) == "t", "expected single admission")
        check(db.sql(admit(db, queue, uuid.uuid4())) == "f", "second admission")
    else:
        db.sql(admit(db, queue, attempt), "review_decision_changed")
    verify(db, queue, attempt if permitted else None)


def verify_grant(db, original, changed):
    check((epoch(db) != original) == changed, "unexpected grant generation")
    check(db.sql(f"SELECT approved AND version_hash={version} FROM publication_approvals WHERE {where};")
          == "t", "grant is not affirmative for the same version")


def capture_races(db):
    seed(db, human=False)
    db.sql(booking(db), "review_human_required")
    verify(db)
    print("Generic approval alone cannot authorize Review capture.")
    for human in (False, True):
        for rollback in (False, True):
            old = seed(db)
            request, renewal = booking(db), replace(rev(db), human)
            print("Revoke and", "explicitly" if human else "generically", "regrant before capture")
            refused = not human and not rollback
            result, ticket = db.pair(renewal, request, "review_human_required" if refused else None, rollback=rollback)
            check(result == "t", "regrant failed")
            verify_grant(db, old, not rollback)
            if refused:
                verify(db)
            else:
                prove(db, claim(db, ticket), True)

    for rollback in (False, True):
        old = seed(db)
        print("Capture before same-hash revoke and explicit regrant")
        # A committed booking increments rev. A caller that only saw the prior
        # workspace must fail, then retry with a freshly read workspace.
        request, renewal = booking(db), replacement_tx(rev(db), True)
        ticket, result = db.pair(request, renewal, None if rollback else "publication_workspace_changed",
                                  rollback=rollback)
        if rollback:
            check(result == "t", "waiting regrant lost after rollback")
            verify(db)
            verify_grant(db, old, True)
            prove(db, claim(db, db.sql(booking(db))), True)
        else:
            verify_grant(db, old, False)
            check(db.sql(replacement_tx(rev(db), True)) == "t", "retry failed")
            verify_grant(db, old, True)
            prove(db, claim(db, ticket, old), False)


def admission_races(db):
    for human in (False, True):
        for rollback in (False, True):
            old = seed(db)
            queue = claim(db, db.sql(booking(db)))
            attempt = uuid.uuid4()
            print("Revoke and", "explicitly" if human else "generically", "regrant before admission")
            request, renewal = admit(db, queue, attempt), replace(rev(db), human)
            first, second = db.pair(renewal, request, None if rollback else "review_decision_changed",
                                    rollback=rollback)
            check(first == "t" and (not rollback or second == "t"), "wrong admission result")
            verify_grant(db, old, not rollback)
            verify(db, queue, attempt if rollback else None)
            if not rollback:
                # The exact same stale booking stays invalid on a fresh request.
                prove(db, queue, False)

    for rollback in (False, True):
        old = seed(db)
        queue = claim(db, db.sql(booking(db)))
        attempt = uuid.uuid4()
        print("Admission before same-hash revoke and generic regrant")
        request, renewal = admit(db, queue, attempt), replacement_tx(rev(db), False)
        check(db.pair(request, renewal, rollback=rollback) == ("t", "t"), "unexpected admission or regrant")
        verify_grant(db, old, True)
        if rollback:
            prove(db, queue, False)
        else:
            check(db.sql(admit(db, queue, uuid.uuid4())) == "f", "repeated dispatch")
            verify(db, queue, attempt)


def row_races(db):
    # No workspace lock here: exercise the grant guards themselves. A regular
    # non-key approval update must conflict, so KEY SHARE alone would fail.
    for admission in (False, True):
        for rollback in (False, True):
            old = seed(db)
            queue = claim(db, db.sql(booking(db))) if admission else None
            request = admit(db, queue, uuid.uuid4()) if admission else booking(db)
            writer = f"""UPDATE public.publication_approvals SET approved=false WHERE {where};
                UPDATE public.publication_approvals SET approved=true WHERE {where} RETURNING approved;"""
            print("Unserialized same-hash revoke and regrant before", "admission" if admission else "capture",
                  "rollback" if rollback else "commit")
            check(db.pair(writer, request, "55P03", rollback=rollback, immediate=True)[0] == "t",
                  "did not contend on a real update")
            verify(db, queue)
            verify_grant(db, old, not rollback)
            if admission:
                prove(db, queue, rollback)
            elif rollback:
                prove(db, claim(db, db.sql(booking(db))), True)
            else:
                db.sql(booking(db), "review_human_required")
                verify(db)



    # A two-write update can also hold FK locks on content and project.
    # Hold just the grant with NO KEY UPDATE to exercise the exact row guard.
    for admission in (False, True):
        for rollback in (False, True):
            old = seed(db)
            queue = claim(db, db.sql(booking(db))) if admission else None
            request = admit(db, queue, uuid.uuid4()) if admission else booking(db)
            writer = f"SELECT approved FROM publication_approvals WHERE {where} FOR NO KEY UPDATE;"
            print("Only the grant is locked before", "admission" if admission else "capture",
                  "rollback" if rollback else "commit")
            check(db.pair(writer, request, "55P03", rollback=rollback, immediate=True)[0] == "t",
                  "missing grant row")
            verify(db, queue)
            verify_grant(db, old, False)
            prove(db, queue if admission else claim(db, db.sql(booking(db))), True)


    # Reverse the order: while capture/admission has succeeded but not
    # committed, a direct writer must not be able to change the decision.
    for admission in (False, True):
        old = seed(db)
        queue = claim(db, db.sql(booking(db))) if admission else None
        attempt = uuid.uuid4()
        request = admit(db, queue, attempt) if admission else booking(db)
        writer = f"SELECT approved FROM publication_approvals WHERE {where} FOR NO KEY UPDATE NOWAIT;"
        print("Grant remains locked after", "admission" if admission else "capture")
        result, _ = db.pair(request, writer, "55P03", immediate=True)
        verify_grant(db, old, False)
        if admission:
            check(result == "t", "admission did not complete")
            verify(db, queue, attempt)
        else:
            prove(db, claim(db, result), True)


if __name__ == "__main__":
    args = argparse.ArgumentParser(description=__doc__)
    args.add_argument("checkout", type=Path)
    checkout = args.parse_args().checkout.resolve(strict=True)
    (checkout / "scripts" / "review-binding-lab.sql").resolve(strict=True)
    with base["cluster"]() as lab:
        install(lab, checkout)
        capture_races(lab)
        admission_races(lab)
        row_races(lab)
    print("PASS")
