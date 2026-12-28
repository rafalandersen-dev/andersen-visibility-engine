// Disposable PGlite-only cross-check. The caller session and initial review are synthetic.
// The authority, queue, evidence/hold and review triggers below use the migration definitions.
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { capturePublicationSnapshot } from "./publication-evidence";
import { buildActiveInternalPaths } from "./publish-targets";
import { liveIdentity, isLivePublished } from "./scheduled-published-updates";
import type { ContentAsset, Project } from "./types";

const db = new PGlite();
const owner = "10000000-0000-4000-8000-000000000001";
const attempt = "10000000-0000-4000-8000-000000000002";
const other = "10000000-0000-4000-8000-000000000003";
const at = "2099-12-01T10:00:00.123456Z";
const project = {
  id: "p",
  name: "Synthetic",
  websiteUrl: "https://site.invalid",
  connectorType: "wordpress",
  wordpress: { siteUrl: "https://site.invalid", defaultPostType: "post" },
  publishMode: "manualLive",
  autoScheduler: { enabled: true, mode: "auto_publish" },
} as unknown as Project;
const draft = {
  id: "a",
  projectId: "p",
  title: "Synthetic",
  slug: "one",
  status: "Approved",
  markdown: "Synthetic article",
} as ContentAsset;
const snapshot = (asset: ContentAsset) =>
  capturePublicationSnapshot(asset, project, buildActiveInternalPaths(project, [asset]));
const migration = (name: string, from?: string, until?: string) => {
  const sql = readFileSync("supabase/migrations/" + name + ".sql", "utf8");
  const start = from ? sql.indexOf(from) : 0;
  const end = until ? sql.indexOf(until, start) : sql.length;
  if (start < 0 || end <= start) throw Error("Missing migration slice: " + name);
  return sql.slice(start, end);
};
const weekly = "20260910180000_weekly_executor";
const team = "20260911060000_project_team_approval_policy";
const knowledge = "20260911010000_output_knowledge_reviews";
const workspace = "20260726120000_workspace_entities";

beforeAll(async () => {
  await db.exec(`
    CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS; CREATE ROLE anon;
    CREATE SCHEMA auth; CREATE TABLE auth.users(id uuid PRIMARY KEY, deleted_at timestamptz, banned_until timestamptz);
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT NULL::uuid $$;
    SET TIME ZONE 'Asia/Kathmandu';
  `);
  for (const ddl of [
    migration("20260719120000_scheduled_publishes", "-- 1. The queue.", "-- 2. Atomic claim."),
    migration(workspace, "CREATE TABLE public.workspace_entities", "-- Project cap"),
    migration("20260907190000_auto_scheduler_leases"),
    migration(
      "20260909160000_generation_result_recovery",
      "CREATE OR REPLACE FUNCTION public.apply_workspace_entity_batch",
    ),
    migration(
      workspace,
      "REVOKE ALL ON FUNCTION public.apply_workspace_entity_batch",
      "-- ---- One-time backfill",
    ),
    migration(
      "20260909200000_project_knowledge",
      "CREATE FUNCTION public.assert_knowledge_project",
      "CREATE FUNCTION public.read_project_knowledge",
    ),
    migration(
      "20260910150000_weekly_preparation",
      undefined,
      "CREATE FUNCTION public.begin_weekly_preparation_stage",
    ),
    migration("20260910170000_publication_approval"),
    migration(
      weekly,
      "CREATE FUNCTION public.arm_scheduler_publication",
      "-- One bounded account-scoped read",
    ),
    migration(
      weekly,
      "CREATE FUNCTION public.schedule_approved_publication",
      "-- Rollout preserves",
    ),
    migration(weekly, "ALTER TABLE public.scheduled_publishes DROP CONSTRAINT"),
    migration("20260910200000_publication_evidence"),
    migration(knowledge, undefined, "-- One account lock"),
    migration(
      knowledge,
      "CREATE FUNCTION public.invalidate_output_knowledge_review",
      "-- Evidence changes withdraw",
    ),
    migration("20260911020000_project_team_reads", undefined, "-- Called only inside"),
    migration(team, undefined, "CREATE FUNCTION public.invalidate_project_team_approvals"),
    migration(team, "CREATE FUNCTION public.read_publication_reviewed_images"),
    migration("20260911105000_scheduled_publish_fairness"),
    migration("20261228160000_publication_send_holds"),
  ])
    await db.exec(ddl);
  await db.exec("CREATE TEMP TABLE milo_atomic_fixture(marker boolean)");
  const extension = readFileSync("scripts/atomic-booking-compatibility.sql", "utf8");
  await expect(db.exec(extension)).rejects.toThrow("fixture_incomplete");
  await db.exec("ROLLBACK");
  await db.exec(readFileSync("scripts/atomic-booking-lab.sql", "utf8"));
  await db.exec("DROP TABLE pg_temp.milo_atomic_fixture");
  for (const setup of ["", "CREATE TEMP VIEW milo_atomic_fixture AS SELECT true AS marker"]) {
    if (setup) await db.exec(setup);
    await expect(db.exec(extension)).rejects.toThrow("fixture_only");
    await db.exec("ROLLBACK");
    expect(
      (await db.query("SELECT proname FROM pg_proc WHERE proname='begin_claimed_publication'"))
        .rows,
    ).toEqual([]);
  }
  await db.exec(
    "DROP VIEW pg_temp.milo_atomic_fixture; CREATE TEMP TABLE milo_atomic_fixture(marker boolean)",
  );
  await db.exec(extension);
}, 30000);
afterAll(async () => {
  await db.close();
});

type Ticket = { id: string; publishAt: string; status: string; rev: number };
type Claim = { id: string; publishAt: string; claimedAt: string };
async function asRole<T extends Record<string, unknown>>(
  role: "authenticated" | "service_role",
  sql: string,
  args: unknown[],
) {
  await db.exec("SET ROLE " + role);
  try {
    return (await db.query<T>(sql, args)).rows[0];
  } finally {
    await db.exec("RESET ROLE");
  }
}
async function seed(asset: ContentAsset = draft, approve = true) {
  await db.exec(
    "TRUNCATE auth.users,workspace_meta,workspace_entities,scheduled_publishes,auto_scheduler_leases CASCADE",
  );
  await db.query("INSERT INTO auth.users(id) VALUES ($1)", [owner]);
  await db.query("INSERT INTO workspace_meta(user_id,rev) VALUES ($1,7)", [owner]);
  await db.query(
    "INSERT INTO workspace_entities(user_id,collection,entity_id,data) VALUES ($1,'projects','p',$2),($1,'content','a',$3)",
    [owner, project, asset],
  );
  const hash = (await snapshot(asset)).version.hash;
  if (approve)
    await db.query("SELECT set_publication_approval($1,'p','a',7,$2,true)", [owner, hash]);
  await db.query(
    `INSERT INTO output_knowledge_reviews(user_id,project_id,asset_id,review_id,version_hash,context_hash)
    VALUES ($1,'p','a',gen_random_uuid(),$2,repeat('b',64))`,
    [owner, hash],
  );
}
beforeEach(async () => {
  await seed();
});
async function state() {
  return (
    await db.query<{
      rev: number;
      asset: ContentAsset;
      active: boolean;
      withdrawn: boolean;
      review: string;
      queue: number;
      evidence: number;
      holds: number;
    }>(
      `SELECT m.rev::int, e.data AS asset, r.active, r.withdrawn_at IS NOT NULL AS withdrawn, r.review_id AS review,
    (SELECT count(*)::int FROM scheduled_publishes WHERE status IN ('pending','publishing','review_required')) AS queue,
    (SELECT count(*)::int FROM publication_evidence) AS evidence,
    (SELECT count(*)::int FROM publication_send_holds) AS holds
    FROM workspace_meta m JOIN workspace_entities e USING (user_id)
    JOIN output_knowledge_reviews r ON r.user_id=m.user_id AND r.asset_id=e.entity_id
    WHERE m.user_id=$1 AND e.collection='content' AND e.entity_id='a'`,
      [owner],
    )
  ).rows[0];
}
async function commit(
  action: "manual" | "cancel" | "automatic" = "manual",
  prior?: Ticket,
  lease?: string,
) {
  const { asset, rev } = await state();
  const cancel = action === "cancel";
  const hash = cancel ? null : (await snapshot(asset)).version.hash;
  const destination = !cancel && isLivePublished(asset) ? liveIdentity(asset) : null;
  return (
    await asRole<{ receipt: Ticket }>(
      "service_role",
      "SELECT atomic_booking_lab.commit_booking($1,$2,'p','a',$3,$4,$5,$6,$7,$8,$9,$10,$11) AS receipt",
      [
        action,
        owner,
        rev,
        asset,
        prior?.id ?? null,
        prior?.publishAt ?? null,
        prior?.status ?? null,
        cancel ? null : at,
        hash,
        destination,
        lease ?? null,
      ],
    )
  ).receipt;
}
async function begin(claim?: Claim, id = attempt) {
  const snap = await snapshot((await state()).asset);
  const args: unknown[] = [owner, id, snap.version.hash, snap];
  if (claim) args.push(claim.id, claim.publishAt, claim.claimedAt);
  return (
    await asRole<{ ok: boolean }>(
      "service_role",
      claim
        ? "SELECT atomic_booking_lab.begin_claimed_publication($1,'p','a',$2,$3,$4,$5,$6,$7) AS ok"
        : "SELECT public.begin_publication_evidence($1,'p','a',$2,$3,$4) AS ok",
      args,
    )
  ).ok;
}
async function finish(outcome: "unknown" | "rejected" | "published") {
  return (
    await asRole<{ ok: boolean }>(
      "service_role",
      "SELECT finish_publication_evidence($1,'p',$2,$3,$4) AS ok",
      [
        owner,
        attempt,
        outcome,
        {
          verification: "connector_response_only",
          externalId: outcome === "published" ? "17" : "",
          liveUrl: outcome === "published" ? "https://site.invalid/one" : "",
          publishedAt: outcome === "published" ? "2026-12-28T15:00:00Z" : null,
        },
      ],
    )
  ).ok;
}
async function batch(
  upserts: unknown[],
  deletes: unknown[],
  rev: number,
  role: "authenticated" | "service_role" = "authenticated",
) {
  return asRole(role, "SELECT apply_workspace_entity_batch($1,$2,$3,'{}',$4)", [
    owner,
    JSON.stringify(upserts),
    JSON.stringify(deletes),
    rev,
  ]);
}

it("preserves the original review on booking, replacement and cancellation, and withdraws it on an article edit", async () => {
  const { review } = await state();
  const first = await commit();
  expect(await state()).toMatchObject({ review, active: true, withdrawn: false, rev: 8 });
  const next = await commit("manual", first);
  expect(next.id).not.toBe(first.id);
  expect(await state()).toMatchObject({ review, active: true, withdrawn: false, rev: 9 });
  await commit("cancel", next);
  const cleared = await state();
  expect(cleared).toMatchObject({ review, active: true, withdrawn: false, rev: 10, asset: draft });
  await batch(
    [
      {
        collection: "content",
        entity_id: "a",
        expected_data: cleared.asset,
        data: { ...cleared.asset, markdown: "New copy" },
      },
    ],
    [],
    cleared.rev,
  );
  expect(await state()).toMatchObject({ review, active: false, withdrawn: true, rev: 11 });
});

it("retains review through a held slot and cancellation, while a genuine edit on an armed article withdraws it", async () => {
  const { review } = await state();
  const ticket = await commit();
  await db.query("UPDATE scheduled_publishes SET status='review_required' WHERE id=$1", [
    ticket.id,
  ]);
  expect(await state()).toMatchObject({
    review,
    active: true,
    withdrawn: false,
    asset: { scheduledPublishStatus: "review_required" },
  });
  expect(await begin()).toBe(false);
  await commit("cancel", { ...ticket, status: "review_required" });
  expect(await state()).toMatchObject({ review, active: true, withdrawn: false, queue: 0 });
  const replacement = await commit();
  const { rev, asset } = await state();
  await batch(
    [
      {
        collection: "content",
        entity_id: "a",
        expected_data: asset,
        data: { ...asset, title: "Edited" },
      },
    ],
    [],
    rev,
  );
  expect(await state()).toMatchObject({
    review,
    active: false,
    withdrawn: true,
    queue: 1,
    asset: { title: "Edited", scheduledPublishQueueId: replacement.id },
  });
});

it("keeps live update intent and automatic booking metadata outside the reviewed deliverable", async () => {
  const live = {
    ...draft,
    livePublishStatus: "published" as const,
    liveUrl: "https://site.invalid/one",
    wordpressPostId: 17,
  };
  await seed(live);
  const original = await state();
  const ticket = await commit();
  expect(await state()).toMatchObject({
    review: original.review,
    active: true,
    asset: { scheduledPublishedUpdate: { queueId: ticket.id } },
  });
  await commit("cancel", ticket);
  expect(await state()).toMatchObject({ review: original.review, active: true, queue: 0 });
  await seed({ ...draft, autoSchedulerPlannedAt: at }, false);
  const fresh = await state();
  const { token } = await asRole<{ token: string }>(
    "service_role",
    "SELECT claim_auto_scheduler_lease($1,'p','2099-12') AS token",
    [owner],
  );
  const automatic = await commit("automatic", undefined, token);
  expect(await state()).toMatchObject({
    review: fresh.review,
    active: true,
    queue: 1,
    asset: { scheduledPublishQueueId: automatic.id },
  });
});

it.each(["started", "unknown"] as const)(
  "blocks new bookings and article/project removal while a manual attempt is %s",
  async (outcome) => {
    expect(await begin()).toBe(true);
    if (outcome === "unknown") expect(await finish(outcome)).toBe(true);
    const before = await state();
    expect(before).toMatchObject({ queue: 0, evidence: 1, holds: 1, active: true });
    await expect(commit()).rejects.toThrow("publication_in_flight");
    for (const [collection, entity_id] of [
      ["content", "a"],
      ["projects", "p"],
    ]) {
      await expect(batch([], [{ collection, entity_id }], before.rev)).rejects.toThrow(
        "publication_in_flight",
      );
    }
    expect(await state()).toEqual(before);
    const { rows } = await db.query("SELECT id,outcome FROM publication_evidence");
    expect(rows).toEqual([{ id: attempt, outcome }]);
  },
);

it("leaves an immutable rejection receipt and admits a new booking after the hold is released", async () => {
  expect(await begin()).toBe(true);
  expect(await finish("rejected")).toBe(true);
  expect(await state()).toMatchObject({ evidence: 1, holds: 0, queue: 0 });
  await commit();
  expect(await state()).toMatchObject({ evidence: 1, holds: 0, queue: 1 });
  expect(await begin(undefined, other)).toBe(false);
  expect((await db.query("SELECT id,outcome FROM publication_evidence")).rows).toEqual([
    { id: attempt, outcome: "rejected" },
  ]);
});

it("an active booking rejects a separate manual send until cancellation", async () => {
  const ticket = await commit();
  const initial = await state();
  expect(await begin()).toBe(false);
  expect(await state()).toEqual(initial);
  await commit("cancel", ticket);
  expect(await begin()).toBe(true);
  expect(await state()).toMatchObject({ queue: 0, evidence: 1, holds: 1 });
});

async function claim(ticket: Ticket) {
  // Expedite just this fixture's future booking, keeping the queue and article aligned.
  const due = "2021-12-01T10:00:00.123456Z";
  await db.query("UPDATE scheduled_publishes SET publish_at=$1 WHERE id=$2", [due, ticket.id]);
  await db.query(
    "UPDATE workspace_entities SET data=jsonb_set(data,'{scheduledPublishAt}',to_jsonb($1::text)) WHERE collection='content' AND entity_id='a'",
    [due],
  );
  await db.exec("UPDATE workspace_meta SET rev=rev+1");
  const { claimed } = await asRole<{ claimed: Claim }>(
    "service_role",
    `
    SELECT jsonb_build_object('id',id,'publishAt',publish_at,'claimedAt',claimed_at) AS claimed
    FROM claim_scheduled_publishes(1,3)`,
    [],
  );
  expect(claimed.id).toBe(ticket.id);
  return { ...claimed, publishAt: due };
}
it("admits only the actual publishing claim, records a single receipt and accepts a matching worker result", async () => {
  const ticket = await commit();
  const pinned = await claim(ticket);
  const before = await state();
  expect(await begin()).toBe(false);
  for (const mismatch of [
    { id: other },
    { publishAt: "2021-12-01T10:00:00.123457Z" },
    { claimedAt: at },
  ]) {
    expect(await begin({ ...pinned, ...mismatch })).toBe(false);
  }
  expect(await state()).toEqual(before);
  expect(await begin(pinned)).toBe(true);
  expect(await begin(pinned, other)).toBe(false);
  expect(await state()).toMatchObject({ active: true, evidence: 1, holds: 1, queue: 1 });
  expect(await finish("published")).toBe(true);
  const data = {
    ...draft,
    livePublishStatus: "published",
    liveUrl: "https://site.invalid/one",
    wordpressPostId: 17,
  };
  await batch(
    [{ collection: "content", entity_id: "a", expected_data: before.asset, data }],
    [],
    before.rev,
    "service_role",
  );
  expect((await state()).asset).toEqual(data);
  expect((await db.query("SELECT id,outcome FROM publication_evidence")).rows).toEqual([
    { id: attempt, outcome: "published" },
  ]);
});

it("keeps the original admission routine private and the two public entry points service-only", async () => {
  const { rows } =
    await db.query(`SELECT p.proname, has_function_privilege('anon',p.oid,'EXECUTE') AS anon,
       has_function_privilege('authenticated',p.oid,'EXECUTE') AS authenticated,
       has_function_privilege('service_role',p.oid,'EXECUTE') AS service
    FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname IN ('atomic_booking_lab','public') AND p.proname IN
      ('admit_evidence','begin_publication_evidence','begin_claimed_publication')
    ORDER BY p.proname`);
  expect(rows).toEqual(
    ["admit_evidence", "begin_claimed_publication", "begin_publication_evidence"].map(
      (proname) => ({
        proname,
        anon: false,
        authenticated: false,
        service: proname !== "admit_evidence",
      }),
    ),
  );
});

it("an unresolved legacy receipt without a hold row still blocks booking and manual dispatch, but not account erasure", async () => {
  const snap = await snapshot(draft);
  await db.query(
    `INSERT INTO publication_evidence(user_id,project_id,id,asset_id,version_hash,snapshot,outcome)
    VALUES($1,'p',$2,'a',$3,$4,'unknown')`,
    [owner, attempt, snap.version.hash, snap],
  );
  await expect(commit()).rejects.toThrow("publication_in_flight");
  expect(await begin(undefined, other)).toBe(false);
  expect(await state()).toMatchObject({ queue: 0, evidence: 1, holds: 0, rev: 7 });
  await db.query("DELETE FROM auth.users WHERE id=$1", [owner]);
  expect((await db.query("SELECT id FROM publication_evidence")).rows).toEqual([]);
});

it("a real claimed update cannot run after its queue-bound update intent has been lost", async () => {
  await seed({
    ...draft,
    livePublishStatus: "published",
    liveUrl: "https://site.invalid/one",
    wordpressPostId: 17,
  });
  const pinned = await claim(await commit());
  const { asset } = await state();
  // Simulate older service data; an ordinary browser cannot erase the intent.
  await db.exec(
    "UPDATE workspace_entities SET data=data-'scheduledPublishedUpdate' WHERE collection='content'",
  );
  expect(await begin(pinned)).toBe(false);
  expect(await state()).toMatchObject({ queue: 1, active: true, evidence: 0, holds: 0 });
  await db.query("UPDATE workspace_entities SET data=$1 WHERE collection='content'", [asset]);
  expect(await begin(pinned)).toBe(true);
  expect(await state()).toMatchObject({ queue: 1, active: true, evidence: 1, holds: 1 });
});
