#!/usr/bin/env python3
"""Run editor decision races in the existing Unix-socket-only PostgreSQL lab.

From a private checkout run python3 -I scripts/editor-review-concurrency.py .
No external connection, publication provider, scheduler or client credentials.
The fixture simulates authenticated calls with the database service role.
"""
import argparse
from pathlib import Path
import runpy
import uuid


# The original helper owns initdb, per-run socket, no-listener verification,
# observed lock waits and teardown. Never accept a DSN or an existing cluster.
review = runpy.run_path(str(Path(__file__).with_name("review-binding-concurrency.py")))
base = review["base"]
check = base["check"]
owner = review["owner"]
scope = review["scope"]
where = review["where"]
version = review["version"]
rev = review["rev"]
epoch = review["epoch"]
tasks = "collection='opportunities' AND entity_id='o' AND user_id='" + owner + "'"


def install(db, root):
    review["install"](db, root)
    for name in ("review-context-lab.sql", "review-editor-lab.sql"):
        ddl = (root / "scripts" / name).read_text(encoding="utf-8")
        db.sql(review["marker"] + ddl, "fixture_only")
        db.sql(review["disposable"] + ddl, "fixture_only")
        db.sql(review["disposable"] + review["marker"] + ddl)
    check(db.sql("SELECT slot_transition.enforcing();") == "t", "inactive fixture")


def preview(db):
    expected = rev(db)
    handle = db.sql(f"""SET ROLE service_role;
        SELECT public.preview_editor_review_trial({scope},{expected},{version})->>'contextId';""")
    return expected, str(uuid.UUID(handle))


def decide(view, approve):
    expected, handle = view
    return f"""SET ROLE service_role;
        SELECT public.commit_editor_review_trial({scope},{expected},{version},
            '{handle}',{'true' if approve else 'false'});"""


def verify_decision(db, expected_rev, approved, proofs, contexts=0):
    check(rev(db) == expected_rev, "unexpected workspace revision")
    expected = "t" if approved else "f"
    flags = db.sql(f"""SET ROLE service_role;
        SELECT public.read_editor_review_trial({scope},{expected_rev},{version}),
               public.read_publication_approval({scope},{version});""")
    check(flags == f"{expected}|{expected}", "approval and editor eligibility disagree")
    state = db.sql(f"""SELECT data->>'status',data->>'opportunityId'
        FROM workspace_entities WHERE collection='content' AND entity_id='a' AND user_id='{owner}';""")
    check(state == ("Approved|o" if approved else "In Review|o"), "incorrect article state")
    counts = db.sql(f"""SELECT (SELECT count(*) FROM review_trial.contexts WHERE {where}),
        (SELECT count(*) FROM review_trial.decision WHERE {where});""")
    check(counts == f"{contexts}|{proofs}", "unexpected open previews or decision history")


def seed(db):
    # The parent lab's generic writer cannot represent an explicit decision.
    fixture = base["SEED"].split("SELECT set_publication_approval")[0]
    key = '"id":"a","projectId":"p"'
    check(fixture.count(key) == 1 and fixture.count("auto_publish") == 1, "unexpected base seed")
    db.sql(fixture.replace("auto_publish", "approve_first").replace(key, key + ',"opportunityId":"o"'))
    db.sql(f"""INSERT INTO public.workspace_entities(user_id,collection,entity_id,data)
        VALUES('{owner}','opportunities','o',
        jsonb_build_object('id','o','projectId','p','status','in_review','title','Synthetic'));""")
    check(db.sql(decide(preview(db), True)) == "t", "seed grant was refused")
    verify_decision(db, 8, True, 1)
    return epoch(db)


def decision_races(db):
    # Both requests carry the identical frozen preview. A successful commit
    # consumes it. A rolled-back first request leaves it available to B.
    for first, second in ((True, True), (True, False), (False, True), (False, False)):
        for rollback in (False, True):
            original = seed(db)
            view = preview(db)
            print("Two decisions from one preview", first, second)
            loser = None if rollback else "review_context_changed"
            results = db.pair(decide(view, first), decide(view, second), loser, rollback=rollback)
            check(results == ("t", loser or "t"), "unexpected decision result")
            winner = second if rollback else first
            verify_decision(db, view[0] + 1, winner, 1 + int(winner))
            check(epoch(db) != original, "prior generation was retained")
            task = db.sql(f"""SELECT data->>'status',data->>'currentContentAssetId'
                FROM public.workspace_entities WHERE {tasks};""")
            check(task == ("approved|a" if winner else "in_review|a"), "task did not follow winner")
            review["verify"](db)


def task_snapshot(db):
    return db.sql(f"SELECT to_jsonb(w)::text FROM public.workspace_entities w WHERE {tasks};")


def admission_races(db):
    # A synthetic pending row is claimed directly. No scheduler or sender runs.
    for fault in ("missing", "archived"):
        for withdraw_first in (True, False):
            for rollback in (False, True):
                original = seed(db)
                queue = str(uuid.UUID(db.sql(review["booking"](db))))
                if fault == "missing":
                    db.sql(f"DELETE FROM public.workspace_entities WHERE {tasks};")
                else:
                    db.sql(f"""UPDATE public.workspace_entities SET data=data||jsonb_build_object(
                        'status','archived') WHERE {tasks};""")
                db.sql(f"UPDATE public.workspace_meta SET rev=rev+1 WHERE user_id='{owner}';")
                before = task_snapshot(db)
                check(bool(before) == (fault == "archived"), "wrong broken-link fixture")
                review["claim"](db, queue, original)
                view = preview(db)
                verify_decision(db, view[0], True, 1, contexts=1)
                attempt = uuid.uuid4()
                withdrawal = decide(view, False)
                admission = review["admit"](db, queue, attempt)
                print("Broken link", fault, "first", "withdrawal" if withdraw_first else "admission")
                if withdraw_first:
                    refusal = None if rollback else "publication_evidence_not_approved"
                    results = db.pair(withdrawal, admission, refusal, rollback=rollback)
                    check(results == ("t", refusal or "t"), "unexpected admission result")
                    admitted, withdrawn = rollback, not rollback
                else:
                    # A committed, already-admitted attempt must keep its
                    # original evidence and hold even after a later withdrawal.
                    results = db.pair(admission, withdrawal, rollback=rollback)
                    check(results == ("t", "t"), "withdrawal after admission failed")
                    admitted, withdrawn = not rollback, True
                verify_decision(db, view[0] + int(withdrawn), not withdrawn, 1,
                                contexts=int(not withdrawn))
                check((epoch(db) != original) == withdrawn, "unexpected decision generation")
                check(task_snapshot(db) == before, "invalid linked task changed")
                check(db.sql(f"SELECT epoch FROM review_trial.slot WHERE queue_id='{queue}';")
                      == original, "old booking was rebound")
                review["verify"](db, queue, attempt if admitted else None)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("checkout", type=Path)
    checkout = parser.parse_args().checkout.resolve(strict=True)
    check((checkout / "scripts").samefile(Path(__file__).parent), "use this script's own checkout")
    for name in ("review-context-lab.sql", "review-editor-lab.sql"):
        (checkout / "scripts" / name).resolve(strict=True)
    with base["cluster"]() as lab:
        install(lab, checkout)
        decision_races(lab)
        admission_races(lab)
    print("PASS: 16 editor races")
