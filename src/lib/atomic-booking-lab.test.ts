// In-memory side of the private booking lab. No network adapter or live services.
// The service boundary supplies the server-derived reviewed version and destination.
import { beforeAll, afterAll, it, expect } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import {
  liveIdentity,
  isLivePublished,
  scheduledUpdateIntent,
  updateRefusal,
  firingUpdateIntent,
} from "./scheduled-published-updates";
import { publicationVersion } from "./publication-version";
import { buildActiveInternalPaths } from "./publish-targets";
import { instantKey } from "./schedule-instant";
import type { ContentAsset, Project } from "./types";
const db = new PGlite();
const owner = "10000000-0000-4000-8000-000000000001";
const other = "10000000-0000-4000-8000-000000000002";
const at = "2099-12-01T10:00:00.123456Z",
  offset = "2099-12-01T15:45:00.123456+05:45";
const project = {
  id: "p",
  websiteUrl: "https://site.invalid",
  publishMode: "manualLive",
  connectorType: "wordpress",
  autoScheduler: { enabled: true, mode: "auto_publish" },
} as unknown as Project;
const draft = {
  id: "a",
  projectId: "p",
  title: "Synthetic",
  markdown: "Local",
  status: "Approved",
  slug: "a",
} as ContentAsset;
const version = async (a: ContentAsset) =>
  (await publicationVersion(a, project, buildActiveInternalPaths(project, [a]))).hash;
const sql = (name: string, start?: string | null, end?: string) => {
  const raw = readFileSync("supabase/migrations/" + name + ".sql", "utf8");
  const a = start ? raw.indexOf(start) : 0,
    b = end ? raw.indexOf(end, a) : raw.length;
  if (a < 0 || b <= a) throw new Error(name);
  return raw.slice(a, b);
};
const weekly = "20260910180000_weekly_executor";
const book = sql(
  weekly,
  "CREATE FUNCTION public.schedule_approved_publication",
  "-- Rollout preserves",
);
const batch = sql(
  "20260909160000_generation_result_recovery",
  "CREATE OR REPLACE FUNCTION public.apply_workspace_entity_batch",
);
const bundle = "20260726120000_workspace_entities";

beforeAll(async () => {
  await db.exec(
    "CREATE ROLE authenticated;CREATE ROLE service_role BYPASSRLS;CREATE ROLE anon;CREATE SCHEMA auth;CREATE TABLE auth.users(id uuid PRIMARY KEY, deleted_at timestamptz, banned_until timestamptz);CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT NULL::uuid $$;SET TIME ZONE 'Asia/Kathmandu'",
  );
  await db.query("insert into auth.users(id) values($1)", [owner]);
  for (const ddl of [
    sql("20260719120000_scheduled_publishes", "-- 1. The queue.", "-- 2. Atomic claim."),
    sql(
      "20260726120000_workspace_entities",
      "CREATE TABLE public.workspace_entities",
      "-- Project cap",
    ),
    batch,
    sql(
      "20260909200000_project_knowledge",
      "CREATE FUNCTION public.assert_knowledge_project",
      "CREATE FUNCTION public.read_project_knowledge",
    ),
    sql("20260910170000_publication_approval"),
    book,
    sql(weekly, "ALTER TABLE public.scheduled_publishes DROP CONSTRAINT"),
    sql("20260911020000_project_team_reads", null, "-- Called only inside"),
    sql(
      "20260911060000_project_team_approval_policy",
      null,
      "CREATE FUNCTION public.invalidate_project_team_approvals",
    ),
    sql(
      "20260911060000_project_team_approval_policy",
      "CREATE FUNCTION public.read_publication_reviewed_images",
    ),
    sql("20260911105000_scheduled_publish_fairness"),

    sql(
      bundle,
      "REVOKE ALL ON FUNCTION public.apply_workspace_entity_batch",
      "-- ---- One-time backfill",
    ),
  ])
    await db.exec(ddl);

  await db.exec(sql("20260907190000_auto_scheduler_leases"));
  await db.exec(
    sql(
      "20260910150000_weekly_preparation",
      null,
      "CREATE FUNCTION public.begin_weekly_preparation_stage",
    ),
  );
  await db.exec(
    sql(
      weekly,
      "CREATE FUNCTION public.arm_scheduler_publication",
      "-- One bounded account-scoped read",
    ),
  );
  const lab = readFileSync("scripts/atomic-booking-lab.sql", "utf8");
  // Refuse an absent marker, a same-named ordinary table, or a temporary
  // view. Even the installation DDL must be absent after a refused attempt.
  for (const setup of [
    "",
    "CREATE TABLE public.milo_atomic_fixture(marker bool)",
    "CREATE TEMP VIEW milo_atomic_fixture AS SELECT true AS marker",
  ]) {
    if (setup) await db.exec(setup);
    await expect(db.exec(lab)).rejects.toThrow("fixture_only");
    await db.exec("ROLLBACK");
    expect(
      (
        await db.query(
          "SELECT to_regnamespace('atomic_booking_lab') AS schema, to_regprocedure('public.lab_protect_active_booking()') AS guard",
        )
      ).rows,
    ).toEqual([{ schema: null, guard: null }]);
  }
  await db.exec("DROP VIEW pg_temp.milo_atomic_fixture; DROP TABLE public.milo_atomic_fixture");
  await db.exec("CREATE TEMP TABLE milo_atomic_fixture(marker bool)");
  await db.exec(lab);
  await db.exec(
    `CREATE FUNCTION public.fail_mirror() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF current_setting('milo.suppress',true)='yes' AND NEW.collection='content' THEN RETURN NULL; END IF; RETURN NEW; END; $$;CREATE TRIGGER test_suppress BEFORE UPDATE ON public.workspace_entities FOR EACH ROW EXECUTE FUNCTION public.fail_mirror();`,
  );
}, 30000);
afterAll(async () => {
  await db.close();
});
async function fresh(asset: ContentAsset = draft, approve = true) {
  await db.exec(
    "RESET ROLE;SET milo.suppress='no';TRUNCATE workspace_entities,workspace_meta,scheduled_publishes,publication_approvals,auto_scheduler_leases CASCADE;",
  );
  await db.query("insert into workspace_meta(user_id,rev) values($1,7)", [owner]);
  await db.query(
    "insert into workspace_entities(user_id,collection,entity_id,data) values($1,'projects','p',$2),($1,'content','a',$3)",
    [owner, JSON.stringify(project), JSON.stringify(asset)],
  );
  if (approve)
    await db.query("select set_publication_approval($1,'p','a',7,$2,true)", [
      owner,
      await version(asset),
    ]);
}
type Ticket = { id: string; publishAt: string; status: string };
type Snapshot = {
  rev: number;
  asset: ContentAsset;
  queue: Ticket[];
  approvals: number;
};
const state = async () =>
  (
    await db.query<Snapshot>(
      `SELECT rev::int,(SELECT data FROM public.workspace_entities WHERE collection='content' AND entity_id='a') AS asset,(SELECT COALESCE(jsonb_agg(jsonb_build_object('id',id,'status',status,'publishAt',publish_at) ORDER BY created_at,id),'[]') FROM scheduled_publishes) AS queue, (SELECT count(*)::int FROM public.publication_approvals) approvals FROM workspace_meta`,
    )
  ).rows[0];
async function prepare(prior?: Ticket, action: string = "manual") {
  const { asset, rev } = await state();
  return {
    action,
    owner,
    project: "p",
    assetId: "a",
    expected: rev,
    saved: asset,
    prior,
    requested: action === "cancel" ? null : at,
    hash: action === "cancel" ? null : await version(asset),
    destination: action !== "cancel" && isLivePublished(asset) ? liveIdentity(asset) : null,
    lease: null as string | null,
  };
}
type Request = Awaited<ReturnType<typeof prepare>>;
async function send(args: Request, lose = false) {
  for (const value of [args.requested, args.prior?.publishAt]) {
    if (value != null && instantKey(value) === null) throw new Error("invalid_instant");
  }
  await db.exec("SET ROLE service_role");
  try {
    const { rows } = await db.query<{ receipt: Ticket & { rev: number } }>(
      "SELECT atomic_booking_lab.commit_booking($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) AS receipt",
      [
        args.action,
        args.owner,
        args.project,
        args.assetId,
        args.expected,
        JSON.stringify(args.saved),
        args.prior?.id ?? null,
        args.prior?.publishAt ?? null,
        args.prior?.status ?? null,
        args.requested,
        args.hash,
        args.destination,
        args.lease,
      ],
    );
    if (lose) throw new Error("ack_lost");
    return rows[0].receipt;
  } finally {
    await db.exec("RESET ROLE");
  }
}
async function automatic() {
  await fresh({ ...draft, autoSchedulerPlannedAt: at }, false);
  const lease = (
    await db.query<{ token: string }>(
      "select claim_auto_scheduler_lease($1,'p','2099-12') AS token",
      [owner],
    )
  ).rows[0].token;
  expect(lease).toBeTruthy();
  return { ...(await prepare(undefined, "automatic")), lease };
}
function active(s: Snapshot, rev: number) {
  expect(s.rev).toBe(rev);
  const fresh = s.queue.filter((q) => q.status === "pending");
  expect(fresh).toHaveLength(1);
  expect(s.asset.scheduledPublishQueueId).toBe(fresh[0].id);
  expect(s.asset.scheduledPublishStatus).toBe("pending");
  expect(s.asset.scheduledPublishAt).toBe(fresh[0].publishAt);
  expect(instantKey(fresh[0].publishAt)).toBe(instantKey(at));
  return fresh[0];
}
it("keeps the mirror with an accepted booking and cancellation even if both replies are lost", async () => {
  await fresh();
  const request = await prepare();
  await expect(send(request, true)).rejects.toThrow("ack_lost");
  const saved = await state(),
    book = active(saved, 8);
  await expect(send(request)).rejects.toThrow("stale_revision");
  expect(await state()).toEqual(saved);
  const cancel = await prepare(book, "cancel");
  await expect(send(cancel, true)).rejects.toThrow("ack_lost");
  const cleared = await state();
  expect(cleared).toMatchObject({
    rev: 9,
    queue: [{ id: book.id, status: "cancelled" }],
  });
  expect(cleared.asset).toEqual(draft);
  await expect(send(cancel)).rejects.toThrow("stale_revision");
  expect(await state()).toEqual(cleared);
});
it("refuses older IDs, changed instants and changed status after replacement at exactly the same instant", async () => {
  await fresh();
  const first = await send(await prepare());
  const replacement = await prepare(first);
  await expect(send({ ...replacement, requested: offset }, true)).rejects.toThrow("ack_lost");
  const saved = await state(),
    second = active(saved, 9);
  expect(second.id).not.toBe(first.id);
  expect(saved.queue).toHaveLength(2);
  expect(saved.queue).toContainEqual({
    id: first.id,
    status: "cancelled",
    publishAt: first.publishAt,
  });
  await expect(send(replacement)).rejects.toThrow("stale_revision");
  for (const wrong of [
    first,
    { ...second, publishAt: at.replace("456", "457") },
    { ...second, status: "review_required" },
    undefined,
  ]) {
    for (const action of ["cancel", "manual"])
      await expect(send(await prepare(wrong, action))).rejects.toThrow("booking_changed");
  }
  expect(await state()).toEqual(saved);
  const end = await send(await prepare({ ...second, publishAt: at }, "cancel"));
  expect(end).toMatchObject({ rev: 10, id: second.id, status: "cancelled" });
});
it.each(["manual", "automatic", "replace", "cancel"])(
  "rolls back queue and approval on a silently skipped workspace update for %s",
  async (mode) => {
    await fresh();
    const req =
      mode === "automatic"
        ? await automatic()
        : mode === "manual"
          ? await prepare()
          : await prepare(await send(await prepare()), mode === "replace" ? "manual" : "cancel");
    const prev = await state();
    await db.exec("SET milo.suppress='yes'");
    await expect(send(req)).rejects.toThrow("write_unconfirmed");
    expect(await state()).toEqual(prev);
    await db.exec("SET milo.suppress='no'");
    expect((await send(req)).rev).toBe(prev.rev + 1);
  },
);

it("fences stale snapshots, unrelated approvals, unreviewed dates and foreign scopes before mutation", async () => {
  await fresh();
  const req = await prepare(),
    prev = await state();
  for (const patch of [
    { owner: other },
    { project: "missing" },
    { assetId: "other" },
    { expected: 6 },
    { saved: { ...req.saved, title: "Not saved" } },
    { hash: "f".repeat(64) },
    { requested: "1999-01-01T10:00:00Z" },
    { requested: "infinity" },
  ]) {
    await expect(send({ ...req, ...patch })).rejects.toThrow();
    expect(await state()).toEqual(prev);
  }
  await db.query("SELECT public.apply_workspace_entity_batch($1,$2,'[]','{}',7)", [
    owner,
    JSON.stringify([
      {
        collection: "content",
        entity_id: "a",
        ord: 0,
        expected_data: draft,
        data: { ...draft, title: "New revision" },
      },
    ]),
  ]);
  const edited = await state();
  expect(edited.rev).toBe(8);
  await expect(send(req)).rejects.toThrow("stale_revision");
  await expect(send({ ...req, expected: 8 })).rejects.toThrow("snapshot_changed");
  await expect(send(await prepare())).rejects.toThrow("schedule_approval_changed");
  expect(await state()).toEqual(edited);
});
it("denies schema and direct function access to browser roles", async () => {
  const rows = (
    await db.query<{ role: string; usage: boolean; can_call: boolean }>(
      `SELECT rolname AS role,has_schema_privilege(rolname,'atomic_booking_lab','usage') AS usage,has_function_privilege(rolname,'atomic_booking_lab.commit_booking(text,uuid,text,text,bigint,jsonb,uuid,timestamptz,text,timestamptz,text,text,uuid)','execute') AS can_call FROM pg_roles WHERE rolname IN ('authenticated','anon','service_role') ORDER BY rolname`,
    )
  ).rows;
  expect(rows).toEqual(
    ["anon", "authenticated", "service_role"].map((role) => ({
      role,
      usage: role === "service_role",
      can_call: role === "service_role",
    })),
  );
});
it("keeps both booking triggers private and refuses an unexpected attachment", async () => {
  expect(
    (
      await db.query(`SELECT rolname FROM pg_roles WHERE rolname IN ('authenticated','anon','service_role')
      AND (has_function_privilege(rolname,'public.lab_protect_active_booking()','execute')
           OR has_function_privilege(rolname,'public.lab_protect_booking_mirror()','execute'))`)
    ).rows,
  ).toEqual([]);
  await db.exec("BEGIN");
  try {
    await db.exec(`CREATE TEMP TABLE unrelated(marker boolean);
      INSERT INTO unrelated VALUES (true);
      CREATE TRIGGER misapplied BEFORE DELETE ON unrelated
        FOR EACH ROW EXECUTE FUNCTION public.lab_protect_active_booking()`);
    await expect(db.exec("DELETE FROM unrelated")).rejects.toThrow("wrong_trigger_scope");
  } finally {
    await db.exec("ROLLBACK");
  }
});
// Exercise the real SECURITY DEFINER batch RPC. Even with this fixture's
// null auth.uid(), an outer authenticated role is not the service.
async function saveRow(
  data: unknown,
  options: {
    service?: boolean;
    collection?: string;
    entity?: string;
    expected?: ContentAsset;
    rev?: number;
  } = {},
) {
  await db.exec(options.service ? "SET ROLE service_role" : "SET ROLE authenticated");
  try {
    await db.query("SELECT apply_workspace_entity_batch($1,$2,'[]','{}',$3)", [
      owner,
      JSON.stringify([
        {
          collection: options.collection ?? "content",
          entity_id: options.entity ?? "a",
          expected_data: options.expected,
          data,
        },
      ]),
      options.rev ?? null,
    ]);
  } finally {
    await db.exec("RESET ROLE");
  }
}
it.each(["pending", "publishing", "review_required"])(
  "rejects blind replacement, removal or reassignment of a %s mirror while allowing normal text edits",
  async (status) => {
    await fresh();
    const ticket = await send(await prepare());
    if (status !== "pending")
      await db.query("UPDATE scheduled_publishes SET status=$1 WHERE id=$2", [status, ticket.id]);
    const saved = await state();
    const changes = [
      { ...saved.asset, scheduledPublishAt: at.replace("456", "457") },
      { ...saved.asset, scheduledPublishStatus: "published" },
      { ...saved.asset, scheduledPublishError: "fabricated" },
    ];
    for (const candidate of [
      draft,
      { ...saved.asset, scheduledPublishQueueId: other },
      { ...saved.asset, sourceHeldPublishAt: at },
      {
        ...saved.asset,
        scheduledPublishedUpdate: {
          queueId: ticket.id,
          versionHash: "a".repeat(64),
          identity: "fabricated",
        },
      },
      { ...saved.asset, scheduledPublishQueueId: null },
      { ...saved.asset, projectId: "other" },
      { ...saved.asset, id: "other" },
      { ...draft, livePublishStatus: "published" },
      ...(status === "review_required" ? [] : changes),
    ]) {
      await expect(saveRow(candidate)).rejects.toThrow("active_booking");
      expect(await state()).toEqual(saved);
    }
    await expect(saveRow(draft, { expected: saved.asset, rev: saved.rev })).rejects.toThrow(
      "active_booking",
    );
    await expect(
      saveRow({ ...saved.asset, projectId: "other" }, { service: true }),
    ).rejects.toThrow("active_booking");
    const edit = { ...saved.asset, markdown: "Legitimate revision" };
    await saveRow(edit);
    expect(await state()).toEqual({ ...saved, rev: saved.rev + 1, asset: edit });
    // The existing hold trigger restores a held status, date and error before
    // this guard runs. An already corrected save is harmless.
    if (status === "review_required")
      for (const change of changes) {
        await saveRow(change);
        expect((await state()).asset).toEqual(saved.asset);
      }
  },
);
it("protects the project and article storage key against conflicting aliases", async () => {
  await fresh();
  await send(await prepare());
  const saved = await state();
  await expect(
    saveRow({ ...project, id: "moved" }, { collection: "projects", entity: "p" }),
  ).rejects.toThrow("active_booking");
  await expect(
    saveRow({ ...saved.asset, projectId: "other" }, { entity: "alias" }),
  ).rejects.toThrow("active_booking");
  await expect(saveRow(project, { collection: "projects", entity: "alias" })).rejects.toThrow(
    "active_booking",
  );
  expect(await state()).toEqual(saved);
  await saveRow({ ...project, name: "Updated name" }, { collection: "projects", entity: "p" });
  expect(await state()).toEqual({ ...saved, rev: saved.rev + 1 });
});
it("protects a live update intent even if the altered intent carries the same queue ID", async () => {
  await fresh({ ...draft, wordpressPostId: 77, livePublishStatus: "published" });
  await send(await prepare());
  const saved = await state();
  const intent = saved.asset.scheduledPublishedUpdate!;
  expect(intent.queueId).toBe(saved.queue[0].id);
  for (const change of [
    undefined,
    { ...intent, identity: "other" },
    { ...intent, versionHash: "a".repeat(64) },
  ]) {
    await expect(saveRow({ ...saved.asset, scheduledPublishedUpdate: change })).rejects.toThrow(
      "active_booking",
    );
  }
  expect(await state()).toEqual(saved);
});
it("permits worker retry notices and a recorded success while the publishing claim is still active", async () => {
  await fresh();
  const ticket = await send(await prepare());
  const booked = await state();
  await saveRow(
    { ...booked.asset, scheduledPublishError: "preflight retry" },
    { service: true, rev: booked.rev },
  );
  await db.query(
    "UPDATE scheduled_publishes SET status='publishing',attempts=1,claimed_at=now() WHERE id=$1",
    [ticket.id],
  );
  const receipt = { ...draft, livePublishStatus: "published", wordpressPostId: 123 };
  await expect(saveRow(receipt)).rejects.toThrow("active_booking");
  await saveRow(receipt, { service: true, rev: booked.rev + 1 });
  await db.query(
    "UPDATE scheduled_publishes SET status='published',published_at=now() WHERE id=$1",
    [ticket.id],
  );
  expect((await state()).asset).toEqual(receipt);
});
it("declines replacement and cancellation of an in-flight booking", async () => {
  await fresh();
  const book = await send(await prepare());
  await db.exec("UPDATE scheduled_publishes SET status='publishing',claimed_at=now(),attempts=1");
  const locked = await state();
  for (const a of ["manual", "cancel"])
    await expect(send(await prepare(book, a))).rejects.toThrow("booking_changed");
  expect(await state()).toEqual(locked);
});
it("preserves live destination and binds exact replacement intent to the newly issued ID", async () => {
  const live = {
    ...draft,
    liveUrl: "https://site.invalid/a",
    publishPlatform: "wordpress",
    wordpressPostId: 77,
    livePublishStatus: "published",
  } as ContentAsset;
  await fresh(live);
  const req = await prepare();
  await expect(send({ ...req, destination: null })).rejects.toThrow(
    "missing_or_unexpected_identity",
  );
  await expect(
    send({
      ...req,
      destination: liveIdentity({ ...live, wordpressPostId: 98 }),
    }),
  ).rejects.toThrow("wrong_destination");
  const b = await send(req);
  const renewed = await send(await prepare(b));
  const cur = await state();
  active(cur, 9);
  const intent = cur.asset.scheduledPublishedUpdate!;
  expect(intent).toEqual(scheduledUpdateIntent(live, renewed.id, req.hash!));
  expect(firingUpdateIntent(cur.asset, b.id)).toBeUndefined();
  expect(updateRefusal(cur.asset, intent, await version(cur.asset))).toBeNull();
  expect(updateRefusal({ ...cur.asset, wordpressPostId: 99 }, intent, req.hash!)).toBeTruthy();
  expect(updateRefusal(cur.asset, intent, "a".repeat(64))).toBeTruthy();
  await send(await prepare(renewed, "cancel"));
  expect((await state()).asset).toEqual(live);
  await fresh({ ...live, wordpressPostId: undefined });
  await expect(send(await prepare())).rejects.toThrow("wrong_destination");
  expect((await state()).queue).toEqual([]);
});
it("binds automatic admission to a valid lease and resolves the new ID even when only a boolean was returned", async () => {
  const req = await automatic();
  const start = await state();
  await expect(send({ ...req, lease: other })).rejects.toThrow("lease_not_active");
  await expect(send({ ...req, requested: at.replace("456", "457") })).rejects.toThrow(
    "not_a_fresh_draft",
  );
  expect(await state()).toEqual(start);
  await expect(send(req, true)).rejects.toThrow("ack_lost");
  const saved = await state();
  active(saved, 8);
  expect(saved.approvals).toBe(1);
  await expect(send(req)).rejects.toThrow("stale_revision");
  await expect(
    send({ ...(await prepare(undefined, "automatic")), lease: req.lease }),
  ).rejects.toThrow("booking_changed");
  expect(await state()).toEqual(saved);
  const expired = await automatic();
  await db.exec("UPDATE auto_scheduler_leases SET lease_until=now()-interval '1 second'");
  await expect(send(expired)).rejects.toThrow("lease_not_active");
});
it("rejects a revision-checked delete or write prepared before the booking", async () => {
  await fresh();
  const before = await state();
  await send(await prepare());
  const booked = await state();
  for (const [changes, deletions] of [
    [[], [{ collection: "content", entity_id: "a" }]],
    [
      [
        {
          collection: "content",
          entity_id: "a",
          expected_data: before.asset,
          data: { ...before.asset, title: "stale write" },
        },
      ],
      [],
    ],
  ]) {
    await expect(
      db.query("SELECT apply_workspace_entity_batch($1,$2,$3,'{}',$4)", [
        owner,
        JSON.stringify(changes),
        JSON.stringify(deletions),
        before.rev,
      ]),
    ).rejects.toThrow("workspace_conflict");
    expect(await state()).toEqual(booked);
  }
});
it("honors the real review hold trigger and requires fresh confirmation of its status", async () => {
  await fresh();
  const ticket = await send(await prepare());
  const old = await prepare(ticket, "cancel");
  await db.query("UPDATE scheduled_publishes SET status='review_required' WHERE id=$1", [
    ticket.id,
  ]);
  const held = await state();
  expect(held.rev).toBe(9);
  expect(held.asset.scheduledPublishStatus).toBe("review_required");
  await expect(send(old)).rejects.toThrow("stale_revision");
  await expect(send(await prepare(ticket, "cancel"))).rejects.toThrow("booking_changed");
  expect(await state()).toEqual(held);
  await send(await prepare(held.queue[0], "cancel"));
  expect((await state()).asset).toEqual(draft);
});
it("accepts a legacy time-only mirror only with the actual prior UUID and rejects a conflicting ID", async () => {
  await fresh();
  const ticket = await send(await prepare());
  await db.query(
    "UPDATE workspace_entities SET data=data||jsonb_build_object('scheduledPublishQueueId',$1::uuid) WHERE collection='content'",
    [other],
  );
  await expect(send(await prepare(ticket, "cancel"))).rejects.toThrow("booking_changed");
  await db.exec(
    "UPDATE workspace_entities SET data=data-'scheduledPublishQueueId' WHERE collection='content'",
  );
  await expect(send(await prepare({ ...ticket, id: other }, "cancel"))).rejects.toThrow(
    "booking_changed",
  );
  await send(await prepare(ticket, "cancel"));
  expect((await state()).asset).toEqual(draft);
});
it("will not cancel a colliding project booking, even with its actual ID and time", async () => {
  await fresh();
  const ticket = await send(await prepare());
  await db.exec("UPDATE scheduled_publishes SET project_id='other' WHERE asset_id='a'");
  const prior = await state();
  for (const action of ["cancel", "manual"])
    await expect(send(await prepare(ticket, action))).rejects.toThrow("booking_changed");
  expect(await state()).toEqual(prior);
});
it("requires the actual enabled automatic scheduler even when the owner has a valid lease", async () => {
  const req = await automatic();
  await db.exec(
    "UPDATE workspace_entities SET data=jsonb_set(data,'{autoScheduler,enabled}','false') WHERE collection='projects'",
  );
  const prior = await state();
  await expect(send(req)).rejects.toThrow("scheduler_authority_changed");
  expect(await state()).toEqual(prior);
});
it("rejects rounded or unzoned instants before SQL and detects ambiguous stored mirror time", async () => {
  await fresh();
  const ticket = await send(await prepare());
  for (const publishAt of [offset.slice(0, -6), at.replace("456", "4561")]) {
    await expect(send(await prepare({ ...ticket, publishAt }, "cancel"))).rejects.toThrow(
      "invalid_instant",
    );
    await db.query(
      "UPDATE workspace_entities SET data=data||jsonb_build_object('scheduledPublishAt',$1::text) WHERE collection='content'",
      [publishAt],
    );
    await expect(send(await prepare(ticket, "cancel"))).rejects.toThrow("booking_changed");
    expect((await state()).queue[0].status).toBe("pending");
  }
});

it.each(["pending", "review_required", "publishing"])(
  "blocks article and project deletion even if a %s booking's writer omitted a revision",
  async (status) => {
    await fresh();
    const ticket = await send(await prepare());
    if (status !== "pending")
      await db.query("update scheduled_publishes set status=$1 where id=$2", [status, ticket.id]);
    const booked = await state();
    for (const [collection, entity_id] of [
      ["content", "a"],
      ["projects", "p"],
    ]) {
      for (const rev of [null, booked.rev]) {
        await expect(
          db.query("SELECT apply_workspace_entity_batch($1,'[]',$2,'{}',$3)", [
            owner,
            JSON.stringify([{ collection, entity_id }]),
            rev,
          ]),
        ).rejects.toThrow("active_booking");
        expect(await state()).toEqual(booked);
      }
      await expect(
        db.query("delete from workspace_entities where collection=$1 and entity_id=$2", [
          collection,
          entity_id,
        ]),
      ).rejects.toThrow("active_booking");
      expect(await state()).toEqual(booked);
    }
  },
);
it("rolls back other deletions and metadata from a mixed batch with a booked article", async () => {
  await fresh();
  await db.exec("UPDATE workspace_meta SET active_project_id='p'");
  await db.query(
    "INSERT INTO workspace_entities(user_id,collection,entity_id,data) VALUES($1,'content','spare',$2)",
    [owner, JSON.stringify({ ...draft, id: "spare" })],
  );
  await send(await prepare());
  const saved = await state();
  const deletions = [
    { collection: "content", entity_id: "spare" },
    { collection: "content", entity_id: "a" },
  ];
  await expect(
    db.query("SELECT apply_workspace_entity_batch($1,'[]',$2,$3,NULL)", [
      owner,
      JSON.stringify(deletions),
      JSON.stringify({ activeProjectId: "unpublished" }),
    ]),
  ).rejects.toThrow("active_booking");
  expect(await state()).toEqual(saved);
  expect(
    (
      await db.query(
        "SELECT entity_id FROM workspace_entities WHERE collection='content' ORDER BY entity_id",
      )
    ).rows,
  ).toEqual([{ entity_id: "a" }, { entity_id: "spare" }]);
  expect((await db.query("SELECT active_project_id FROM workspace_meta")).rows).toEqual([
    { active_project_id: "p" },
  ]);
});
it("still permits unrelated deletions, then permits deletion after confirmed cancellation", async () => {
  await fresh();
  const ticket = await send(await prepare());
  await db.query(
    "insert into workspace_entities(user_id,collection,entity_id,data) values($1,'content','spare',$2)",
    [owner, JSON.stringify({ ...draft, id: "spare" })],
  );
  await db.exec("delete from workspace_entities where entity_id='spare'");
  expect((await state()).queue[0].id).toBe(ticket.id);
  await send(await prepare(ticket, "cancel"));
  await db.exec(
    "delete from workspace_entities where collection='content';delete from workspace_entities where collection='projects';",
  );
  expect((await state()).asset).toBeNull();
  expect((await state()).queue[0].status).toBe("cancelled");
});
it.each(["pending", "review_required", "publishing"])(
  "preserves the original account removal policy for %s",
  async (status) => {
    await fresh();
    const ticket = await send(await prepare());
    if (status !== "pending")
      await db.query("update scheduled_publishes set status=$1 where id=$2", [status, ticket.id]);
    await db.query("delete from auth.users where id=$1", [owner]);
    for (const table of ["workspace_entities", "workspace_meta", "publication_approvals"]) {
      expect((await db.query("select * from public." + table)).rows).toHaveLength(0);
    }
    // The queue has no owner FK. Preserve the existing cleanup contract.
    // Never claim that a request already being sent was cancelled.
    expect((await db.query("select id,status from public.scheduled_publishes")).rows).toEqual([
      {
        id: ticket.id,
        status: status === "publishing" ? "publishing" : "cancelled",
      },
    ]);
    await db.query("insert into auth.users(id) values($1)", [owner]);
  },
);

it("rejects delayed legacy saves after cancellation, including recreation after deletion", async () => {
  await fresh();
  const ticket = await send(await prepare());
  const stale = (await state()).asset;
  await saveRow({ ...stale, sourceHeldPublishAt: at }, { service: true });
  await send(await prepare(ticket, "cancel"));
  const clean = await state();
  expect(clean.asset).toEqual(draft);
  for (const data of [
    stale,
    { ...draft, scheduledPublishAt: at },
    { ...draft, scheduledPublishQueueId: ticket.id },
    { ...draft, scheduledPublishStatus: "pending" },
  ]) {
    await expect(saveRow(data)).rejects.toThrow("inactive_booking");
    expect(await state()).toEqual(clean);
  }
  await saveRow({ ...draft, title: "Ordinary edit" });
  expect((await state()).asset.title).toBe("Ordinary edit");
  await db.exec("delete from workspace_entities where collection='content'");
  await expect(saveRow(stale)).rejects.toThrow("inactive_booking");
  expect((await state()).asset).toBeNull();
  await saveRow(draft);
  expect((await state()).asset).toEqual(draft);
  // The original article and its approval were deleted together.
  const recreated = await prepare();
  expect((await state()).approvals).toBe(0);
  await expect(send(recreated)).rejects.toThrow("schedule_approval_changed");
  await db.query("SELECT set_publication_approval($1,'p','a',$2,$3,true)", [
    owner,
    recreated.expected,
    recreated.hash,
  ]);
  const next = await send(await prepare());
  expect(next.id).not.toBe(ticket.id);
});

it("retires the prior failed edit only after a new approved transaction commits", async () => {
  const marker = { queueId: "10000000-0000-4000-8000-000000000057", publishAt: at };
  const failed: ContentAsset = {
    ...draft,
    liveUrl: "https://site.invalid/a",
    publishPlatform: "wordpress",
    wordpressPostId: 77,
    livePublishStatus: "published",
    scheduledPublishStatus: "failed",
    scheduledPublishError: "Previous edit failed",
    scheduledUpdateFailure: marker,
  };
  await fresh(failed);
  const original = await state();
  const req = await prepare();
  await expect(send({ ...req, destination: null })).rejects.toThrow("missing_or_unexpected_identity");
  expect(await state()).toEqual(original);

  // The response can disappear after SQL has committed. Read back once.
  await expect(send(req, true)).rejects.toThrow("ack_lost");
  const saved = await state();
  const ticket = active(saved, 8);
  expect(saved.asset.scheduledUpdateFailure).toBeUndefined();
  expect(saved.asset.scheduledPublishError).toBeUndefined();
  expect(saved.asset.scheduledPublishedUpdate).toEqual(
    scheduledUpdateIntent(failed, ticket.id, req.hash!),
  );
  expect(saved.asset.wordpressPostId).toBe(77);
  await expect(saveRow({ ...saved.asset, scheduledUpdateFailure: marker })).rejects.toThrow(
    "active_booking",
  );
  expect(await state()).toEqual(saved);
});

it("refuses an automatic draft with a prior incident even with a valid lease", async () => {
  await fresh({
    ...draft,
    autoSchedulerPlannedAt: at,
    scheduledUpdateFailure: { queueId: "10000000-0000-4000-8000-000000000057", publishAt: at },
  }, false);
  const lease = (
    await db.query<{ token: string }>(
      "select claim_auto_scheduler_lease($1,'p','2099-12') AS token",
      [owner],
    )
  ).rows[0].token;
  expect(lease).toBeTruthy();
  const before = await state();
  await expect(send({ ...(await prepare(undefined, "automatic")), lease })).rejects.toThrow(
    "not_a_fresh_draft",
  );
  expect(await state()).toEqual(before);
});
