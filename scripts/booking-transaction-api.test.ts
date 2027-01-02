// Private synthetic SDK/SQL rehearsal. Never uses a hosted Supabase instance.
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { bookingTransactionDb } from "./booking-transaction-db";
import { capturePublicationSnapshot } from "../src/lib/publication-evidence";
import { buildActiveInternalPaths } from "../src/lib/publish-targets";
import { instantKey } from "../src/lib/schedule-instant";
import type { ContentAsset, Project } from "../src/lib/types";

let lab: Awaited<ReturnType<typeof bookingTransactionDb>>;
const schedule = "commit_publication_booking_v1";
const admit = "begin_claimed_publication_v1";
const at = "2099-12-01T10:00:00.123456Z";
const offset = "2099-12-01T15:45:00.123456+05:45";
const project = {
  id: "p",
  websiteUrl: "https://site.invalid",
  publishMode: "manualLive",
  connectorType: "wordpress",
  wordpress: { siteUrl: "https://site.invalid", defaultPostType: "post" },
  autoScheduler: { enabled: true, mode: "auto_publish" },
} as unknown as Project;
const article = {
  id: "a",
  projectId: "p",
  title: "Synthetic",
  markdown: "Private only",
  status: "Approved",
  slug: "a",
} as ContentAsset;
const snapshot = (asset: ContentAsset) =>
  capturePublicationSnapshot(asset, project, buildActiveInternalPaths(project, [asset]));
const projection = "id,user_id,project_id,asset_id,publish_at,status";
const active = (claim = false, assetId = "a") =>
  lab.client
    .from("scheduled_publishes")
    .select(claim ? projection + ",claimed_at" : projection)
    .eq("user_id", lab.owner)
    .eq("project_id", "p")
    .eq("asset_id", assetId)
    .in("status", ["pending", "review_required", "publishing"])
    .limit(2)
    .abortSignal(AbortSignal.timeout(10000))
    .retry(false);
const submit = (args: Record<string, unknown>) =>
  lab.client.rpc(schedule, args).abortSignal(AbortSignal.timeout(10000)).retry(false);
async function saved() {
  return (
    await lab.db.query<{ rev: number; asset: ContentAsset }>(
      `
    SELECT m.rev::int, e.data AS asset FROM public.workspace_meta m JOIN public.workspace_entities e USING(user_id)
    WHERE m.user_id=$1 AND e.collection='content' AND e.entity_id='a'`,
      [lab.owner],
    )
  ).rows[0];
}
async function request(action = "manual") {
  const { rev, asset } = await saved();
  return {
    action,
    owner_id: lab.owner,
    project: "p",
    article: "a",
    expected: rev,
    saved: asset,
    prior_id: asset.scheduledPublishQueueId ?? null,
    prior_at: asset.scheduledPublishAt ?? null,
    prior_state: asset.scheduledPublishStatus ?? null,
    requested: action === "cancel" ? null : at,
    version_hash: action === "cancel" ? null : (await snapshot(asset)).version.hash,
    destination: null,
    lease: null,
  };
}
beforeAll(async () => {
  lab = await bookingTransactionDb();
}, 30000);
afterAll(async () => {
  await lab?.close();
});
beforeEach(async () => {
  const { db, owner } = lab;
  await db.exec(
    "TRUNCATE workspace_meta, workspace_entities, scheduled_publishes,auto_scheduler_leases CASCADE",
  );
  await db.query("INSERT INTO workspace_meta(user_id,rev) VALUES($1,7)", [owner]);
  await db.query(
    "INSERT INTO workspace_entities(user_id,collection,entity_id,data) VALUES($1,'projects','p',$2),($1,'content','a',$3)",
    [owner, project, article],
  );
  await db.query("SELECT set_publication_approval($1,'p','a',7,$2,true)", [
    owner,
    (await snapshot(article)).version.hash,
  ]);
  lab.calls.length = 0;
});

it("requires a real temporary marker and installed booking plus evidence implementations", async () => {
  const db = new PGlite();
  const api = readFileSync("scripts/booking-transaction-api.sql", "utf8");
  try {
    for (const setup of [
      "",
      "CREATE TABLE public.milo_atomic_fixture(marker boolean)",
      "CREATE TEMP VIEW milo_atomic_fixture AS SELECT true AS marker",
    ]) {
      if (setup) await db.exec(setup);
      await expect(db.exec(api)).rejects.toThrow("fixture_only");
      await db.exec("ROLLBACK");
    }
    await db.exec(
      "DROP VIEW pg_temp.milo_atomic_fixture; CREATE TEMP TABLE milo_atomic_fixture(marker boolean)",
    );
    await expect(db.exec(api)).rejects.toThrow("fixture_incomplete");
    await db.exec("ROLLBACK");
    expect(
      (await db.query("SELECT proname FROM pg_proc WHERE proname IN ($1,$2)", [schedule, admit]))
        .rows,
    ).toEqual([]);
  } finally {
    await db.close();
  }
}, 30000);

it("grants only service access to both fixed-search-path entry points and refuses unexpected profiles or arguments", async () => {
  const { rows } = await lab.db.query(
    `SELECT proname,prosecdef,proconfig,
    has_function_privilege('anon',p.oid,'EXECUTE') AS anonymous,
    has_function_privilege('authenticated',p.oid,'EXECUTE') AS authenticated,
    has_function_privilege('service_role',p.oid,'EXECUTE') AS service
    FROM pg_proc p WHERE pronamespace='public'::regnamespace AND proname IN ($1,$2) ORDER BY proname`,
    [schedule, admit],
  );
  expect(rows).toEqual(
    [admit, schedule].map((proname) => ({
      proname,
      prosecdef: true,
      proconfig: ['search_path=""'],
      anonymous: false,
      authenticated: false,
      service: true,
    })),
  );
  const args = await request();
  expect((await lab.client.schema("atomic_booking_lab").rpc(schedule, args)).status).toBe(406);
  expect((await submit({ ...args, lease: undefined })).status).toBe(404);
  expect((await submit({ ...args, extra: 1 })).status).toBe(404);
  expect((await lab.client.from("scheduled_publishes").select("*")).status).toBe(400);
  expect((await lab.client.from("scheduled_publishes").delete().eq("id", "a")).status).toBe(405);
  expect(lab.calls).toEqual([]);
});

it("returns the exact scoped booking on admission, replacement and cancellation in a different offset", async () => {
  const args = await request();
  const booked = await submit(args);
  expect(booked.error).toBeNull();
  const first = booked.data;
  expect(first).toEqual({
    id: expect.any(String),
    status: "pending",
    publish_at: offset,
    created_at: expect.any(String),
    attempts: 0,
    user_id: lab.owner,
    asset_id: "a",
    project_id: "p",
    rev: 8,
  });
  expect(instantKey(first.created_at)).not.toBeNull();
  expect((await active()).data).toEqual([
    {
      id: first.id,
      user_id: lab.owner,
      project_id: "p",
      asset_id: "a",
      publish_at: offset,
      status: "pending",
    },
  ]);
  expect((await active(false, "unrelated")).data).toEqual([]);
  expect((await submit(args)).error?.message).toBe("stale_revision");
  const second = await submit({ ...(await request()), prior_at: at });
  expect(second.data).toMatchObject({ status: "pending", rev: 9, publish_at: offset });
  expect(second.data.id).not.toBe(first.id);
  const cancel = await request("cancel");
  expect((await submit({ ...cancel, prior_id: first.id })).error?.message).toBe("booking_changed");
  expect(
    (await submit({ ...cancel, prior_at: "2099-12-01T10:00:00.123457Z" })).error?.message,
  ).toBe("booking_changed");
  await lab.db.query("UPDATE scheduled_publishes SET attempts=2 WHERE id=$1", [second.data.id]);
  expect((await submit({ ...cancel, prior_at: at })).data).toEqual({
    ...second.data,
    rev: 10,
    status: "cancelled",
    attempts: 2,
  });
  expect((await active()).data).toEqual([]);
  expect(await saved()).toEqual({ rev: 10, asset: article });
});

it("rolls back admission and the mirror if the returned row has an invalid creation instant", async () => {
  await lab.db
    .exec(`CREATE FUNCTION pg_temp.corrupt_creation_time() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN NEW.created_at:='infinity'; RETURN NEW; END; $$;
    CREATE TRIGGER synthetic_invalid_time BEFORE INSERT ON scheduled_publishes
      FOR EACH ROW EXECUTE FUNCTION pg_temp.corrupt_creation_time()`);
  try {
    const reply = await submit(await request());
    expect(reply.error?.message).toBe("write_unconfirmed");
    expect(await saved()).toEqual({ rev: 7, asset: article });
    expect((await active()).data).toEqual([]);
  } finally {
    await lab.db.exec(
      "DROP TRIGGER synthetic_invalid_time ON scheduled_publishes; DROP FUNCTION pg_temp.corrupt_creation_time()",
    );
  }
});

it("the three authoritative reads and active queue lookup never consume a dropped commit response", async () => {
  const args = await request();
  lab.loseNextReceipt();
  const bundle = await lab.client.rpc("read_workspace_bundle", { p_user_id: lab.owner });
  expect(bundle.data.meta.rev).toBe(7);
  const review = { p_user: lab.owner, p_project: "p", p_asset: "a", p_hash: args.version_hash };
  expect((await lab.client.rpc("read_publication_approval", review)).data).toBe(true);
  expect((await lab.client.rpc("read_publication_reviewed_images", review)).data).toEqual({
    images: null,
  });
  expect((await active()).data).toEqual([]);
  expect((await submit(args)).status).toBe(0);
  const row = await saved();
  expect(row.rev).toBe(8);
  expect((await active()).data).toMatchObject([{ id: row.asset.scheduledPublishQueueId }]);
  expect(lab.calls.map((c) => c.name)).toEqual([
    "read_workspace_bundle",
    "read_publication_approval",
    "read_publication_reviewed_images",
    "activeRow",
    schedule,
    "activeRow",
  ]);
});

it("returns the real automatic row, then requires the exact worker claim for evidence", async () => {
  const { db, owner } = lab;
  await db.query("UPDATE workspace_entities SET data=$1 WHERE collection='content'", [
    { ...article, autoSchedulerPlannedAt: at },
  ]);
  const lease = (
    await db.query<{ token: string }>(
      "SELECT claim_auto_scheduler_lease($1,'p','2099-12') AS token",
      [owner],
    )
  ).rows[0].token;
  const booked = await submit({ ...(await request("automatic")), lease });
  expect(booked.data).toMatchObject({ status: "pending", attempts: 0, rev: 8, publish_at: offset });
  // Advance only this synthetic booking into the past and use the real claim function.
  const due = "2021-12-01T10:00:00.123456Z";
  await db.query("UPDATE scheduled_publishes SET publish_at=$1 WHERE id=$2", [due, booked.data.id]);
  await db.query(
    "UPDATE workspace_entities SET data=jsonb_set(data,'{scheduledPublishAt}',to_jsonb($1::text)) WHERE collection='content'",
    [due],
  );
  await db.exec(
    "UPDATE workspace_meta SET rev=rev+1; SELECT id FROM claim_scheduled_publishes_v1(1,3)",
  );
  const claimed = await active(true);
  expect(claimed.data).toMatchObject([
    { id: booked.data.id, status: "publishing", claimed_at: expect.any(String) },
  ]);
  const snap = await snapshot((await saved()).asset);
  const params = {
    p_user: owner,
    p_project: "p",
    p_asset: "a",
    p_id: "10000000-0000-4000-8000-000000000002",
    p_hash: snap.version.hash,
    p_snapshot: snap,
    p_queue_id: booked.data.id,
    p_publish_at: due,
    p_claimed_at: (claimed.data![0] as unknown as { claimed_at: string }).claimed_at,
  };
  expect((await lab.client.rpc(admit, { ...params, p_claimed_at: at })).data).toBe(false);
  expect(
    (await lab.client.rpc(admit, { ...params, p_publish_at: "2021-12-01T10:00:00.123457Z" })).data,
  ).toBe(false);
  expect((await lab.client.rpc(admit, params)).data).toBe(true);
  expect((await lab.client.rpc(admit, { ...params, p_id: owner })).data).toBe(false);
  expect((await db.query("SELECT id,outcome FROM publication_evidence")).rows).toEqual([
    { id: params.p_id, outcome: "started" },
  ]);
});

it("the ordinary evidence RPCs block a separate booking until a proven rejection releases the hold", async () => {
  const snap = await snapshot(article);
  const scope = { p_user: lab.owner, p_project: "p", p_id: "10000000-0000-4000-8000-000000000003" };
  const start = await lab.client.rpc("begin_publication_evidence", {
    ...scope,
    p_asset: article.id,
    p_hash: snap.version.hash,
    p_snapshot: snap,
  });
  expect(start.data).toBe(true);
  const args = await request();
  expect((await submit(args)).error?.message).toBe("publication_in_flight");
  const done = await lab.client.rpc("finish_publication_evidence", {
    ...scope,
    p_outcome: "rejected",
    p_data: {
      verification: "connector_response_only",
      externalId: "",
      liveUrl: "",
      publishedAt: null,
    },
  });
  expect(done.data).toBe(true);
  expect((await submit(args)).data).toMatchObject({ status: "pending", rev: 8 });
});

it("cannot switch protocols with an outstanding claim or consume a booking via a stale worker", async () => {
  const { db } = lab;
  const booking = await submit(await request());
  expect(booking.error).toBeNull();
  await db.query("UPDATE scheduled_publishes SET publish_at=now()-interval '1 minute'");
  const before = await saved();
  const state = async () =>
    (await db.query("SELECT id,status,attempts,claimed_at FROM scheduled_publishes")).rows;
  const untouched = await state();
  const service = (sql: string) => db.transaction(async tx => {
    await tx.exec("SET LOCAL ROLE service_role");
    return tx.query(sql);
  });
  for (const sql of [
    "SELECT * FROM claim_scheduled_publishes(1,3)",
    "SELECT * FROM reap_stale_scheduled_publishes()",
  ]) {
    await expect(service(sql)).rejects.toMatchObject({ code: "42501" });
    expect(await state()).toEqual(untouched);
    expect(await saved()).toEqual(before);
  }
  await expect(service("SELECT * FROM claim_scheduled_publishes_v1(21,3)"))
    .rejects.toThrow("invalid_worker_bounds");
  expect(await state()).toEqual(untouched);
  const claimed = await service("SELECT id,status,attempts FROM claim_scheduled_publishes_v1(1,3)");
  expect(claimed.rows).toEqual([{id: booking.data.id, status:"publishing", attempts:1}]);
  const activeClaim = await state();
  const api = readFileSync("scripts/booking-transaction-api.sql","utf8");
  try {
    await expect(db.exec(api)).rejects.toThrow("worker_drain_required");
  } finally {
    await db.exec("ROLLBACK");
  }
  expect(await state()).toEqual(activeClaim);
  expect(await saved()).toEqual(before);
  expect((await service("SELECT * FROM claim_scheduled_publishes_v1(1,3)")).rows).toEqual([]);
});

it("refuses versioned work if either legacy procedure regains service access", async () => {
  const { db } = lab;
  for (const target of ["claim_scheduled_publishes(integer,integer)", "reap_stale_scheduled_publishes(interval)"]) {
    for (const sql of ["SELECT * FROM prepare_scheduled_publishes_v1()", "SELECT * FROM claim_scheduled_publishes_v1(1,3)"]) {
      await expect(db.transaction(async tx => {
        await tx.exec("GRANT EXECUTE ON FUNCTION public." + target + " TO service_role; SET LOCAL ROLE service_role");
        await tx.query(sql);
        throw Error("unexpected permission");
      })).rejects.toThrow("legacy_worker_active");
    }
  }
});
