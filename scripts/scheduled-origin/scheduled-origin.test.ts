import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { capturePublicationSnapshot } from "../../src/lib/publication-evidence";
import type { ContentAsset, Project } from "../../src/lib/types";

const file = (name: string) => readFileSync("scripts/scheduled-origin/" + name + ".sql", "utf8");
const migration = (name: string) => readFileSync("supabase/migrations/" + name + ".sql", "utf8");
// Optionally exercise both review layers, with the version guard installed first.
const paired = process.env.MILO_TEST_SCHEDULED_VERSION === "1";
const claimChanged = paired ? "scheduled_version_claim_changed" : "scheduled_origin_claim_changed";
const stage = file("stage"),
  rollback = file("rollback");
const owner = "10000000-0000-4000-8000-000000000001";
const at = "2099-09-15T07:00:00Z";
const manual = { enabled: false, mode: "auto_publish" };
const review = { enabled: true, mode: "approve_first" };
const auto = { enabled: true, mode: "auto_publish" };
const explicit = "schedule_approved_publication",
  automatic = "arm_scheduler_publication";
const project = {
  id: "p",
  name: "Example",
  publishMode: "manualLive",
  connectorType: "custom",
  websiteUrl: "https://site.example",
  publishEndpoint: "https://site.example/draft",
  livePublishEndpoint: "https://site.example/live",
} as Project;
const asset = {
  id: "a",
  projectId: "p",
  title: "One",
  slug: "one",
  markdown: "Reviewed article.",
  status: "Approved",
  autoSchedulerPlannedAt: at,
} as ContentAsset;
const snapshot = await capturePublicationSnapshot(asset, project, []);
const hash = snapshot.version.hash;
let db: PGlite;
const service = async <T = unknown>(query: string, args: unknown[] = []) =>
  db.transaction(async (tx) => {
    await tx.exec("SET LOCAL ROLE service_role");
    return (await tx.query<{ result: T }>(query, args)).rows[0].result;
  });
const rows = async (q: string, args: unknown[] = []) => (await db.query(q, args)).rows;
const facts = () =>
  rows("SELECT queue_id,source,saved_mode FROM scheduled_origin.booking ORDER BY publish_at");
const receipt = () => rows("SELECT snapshot->'scheduledOrigin' AS facts FROM publication_evidence");
const setConfig = async (cfg: unknown, id = "p") => {
  await db.query(
    "UPDATE workspace_entities SET data=jsonb_set(data,'{autoScheduler}',$1::jsonb) WHERE collection='projects' AND entity_id=$2",
    [JSON.stringify(cfg), id],
  );
  await db.exec("UPDATE workspace_meta SET rev=rev+1");
};
const control = (engine: string, revision: number) =>
  service("SELECT set_project_scheduler_control($1,'p',$2,$3,$4) AS result", [
    owner,
    revision,
    engine,
    { preparationWeekday: 5, preparationTime: "16:00", reviewLeadHours: 48 },
  ]);
const revision = async () =>
  (await db.query<{ rev: number }>("SELECT rev::int AS rev FROM workspace_meta")).rows[0].rev;
const ownerGrant = async () =>
  service("SELECT set_publication_approval($1,'p','a',$2,$3,true) AS result", [
    owner,
    await revision(),
    hash,
  ]);
const book = async (date = at) => {
  await ownerGrant();
  return (
    await service<{ id: string }>(
      "SELECT schedule_approved_publication($1,'p','a',$2,$3,$4) AS result",
      [owner, await revision(), hash, date],
    )
  ).id;
};
const arm = async (period = "2099-09") => {
  const lease = await service<string>("SELECT claim_auto_scheduler_lease($1,'p',$2) AS result", [
    owner,
    period,
  ]);
  try {
    return await service<boolean>(
      "SELECT arm_scheduler_publication($1,'p','a',$2,$3,$4,$5) AS result",
      [owner, await revision(), hash, at, lease],
    );
  } finally {
    expect(
      await service("SELECT release_auto_scheduler_lease($1,'p',$2) AS result", [owner, lease]),
    ).toBe(true);
  }
};
const claim = async () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse(at) + 86400000);
  try {
    return await service<string>("SELECT id AS result FROM claim_scheduled_publishes(1,3)");
  } finally {
    clock.mockRestore();
  }
};
const admit = async (id?: string, extra: Record<string, unknown> = {}) =>
  service<boolean>("SELECT begin_publication_evidence($1,'p','a',$2,$3,$4) AS result", [
    owner,
    randomUUID(),
    hash,
    {
      ...snapshot,
      ...(id ? { scheduledQueueId: id, scheduledWorkspaceRevision: await revision() } : {}),
      ...extra,
    },
  ]);
const assertClean = async () => {
  expect(await receipt()).toEqual([]);
  expect(await rows("SELECT * FROM publication_send_holds")).toEqual([]);
  expect(await rows("SELECT * FROM scheduled_origin.admission")).toEqual([]);
};

beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
   CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
   CREATE SCHEMA auth; CREATE TABLE auth.users(id uuid PRIMARY KEY, deleted_at timestamptz, banned_until timestamptz);
   CREATE TABLE workspace_meta(user_id uuid PRIMARY KEY, rev bigint DEFAULT 1);
   CREATE TABLE workspace_entities(user_id uuid,collection text,entity_id text,data jsonb DEFAULT '{}'::jsonb,PRIMARY KEY(user_id,collection,entity_id));
   CREATE TABLE ai_generation_usage_receipts(id uuid PRIMARY KEY,user_id uuid,native_attempt_id uuid);
   CREATE TABLE ai_generation_results(receipt_id uuid PRIMARY KEY,user_id uuid,payload jsonb,discarded_at timestamptz);
   CREATE TABLE project_team_members(owner_id uuid,project_id text,actor_id uuid,active boolean,expires_at timestamptz,revision bigint,role text);
 `);
  await db.query("INSERT INTO auth.users(id) VALUES($1)", [owner]);
  await db.query("INSERT INTO workspace_meta(user_id) VALUES($1)", [owner]);
  const queue = migration("20260719120000_scheduled_publishes");
  await db.exec(
    queue.slice(queue.indexOf("-- 1. The queue."), queue.indexOf("-- 3. Cron shared secret")),
  );
  for (const item of [
    "20260907190000_auto_scheduler_leases",
    "20260909200000_project_knowledge",
    "20260910150000_weekly_preparation",
    "20260910170000_publication_approval",
    "20260910180000_weekly_executor",
    "20260910200000_publication_evidence",
    "20260911060000_project_team_approval_policy",
    "20260911105000_scheduled_publish_fairness",
    "20261228160000_publication_send_holds",
  ])
    await db.exec(migration(item));
  if (paired) await db.exec(readFileSync("scripts/scheduled-version/stage.sql", "utf8"));
  await db.exec(stage);
}, 30000);
afterAll(async () => {
  await db?.close();
});
beforeEach(async () => {
  await db.exec(
    "RESET ROLE; TRUNCATE workspace_entities,scheduled_publishes,auto_scheduler_leases,scheduled_origin.admission CASCADE; UPDATE workspace_meta SET rev=1;",
  );
  await db.query(
    "INSERT INTO workspace_entities VALUES ($1,'projects','p',$2),($1,'content','a',$3)",
    [owner, { ...project, autoScheduler: auto }, asset],
  );
});

it.each([
  [manual, "manual"],
  [review, "review"],
  [auto, "autopilot"],
  [{}, "manual"],
  [{ enabled: true }, "review"],
  [{ enabled: "true", mode: "auto_publish" }, null],
] as const)("separates explicit booking from saved settings %o", async (cfg, mode) => {
  await setConfig(cfg);
  const id = await book();
  expect(await facts()).toEqual([{ queue_id: id, source: explicit, saved_mode: mode }]);
  await setConfig(manual);
  await control("paused", 0);
  expect(await claim()).toBe(id);
  expect(await admit(id)).toBe(true);
  expect(await receipt()).toEqual([{ facts: { admission: explicit, savedPreparation: mode } }]);
});
it.each(["monthly", "weekly"])(
  "preserves a real %s scheduler booking across a proven retry",
  async (engine) => {
    if (engine === "weekly") await control("weekly", 0);
    const period = engine === "weekly" ? "week:2099-09-14" : "2099-09";
    expect(await arm(period)).toBe(true);
    expect(await arm(period)).toBe(false);
    expect(await rows("SELECT * FROM scheduled_origin.admission")).toEqual([]);
    const id = await claim();
    expect(await facts()).toEqual([{ queue_id: id, source: automatic, saved_mode: "autopilot" }]);
    await db.exec("UPDATE scheduled_publishes SET status='pending' WHERE status='publishing'");
    expect(await claim()).toBe(id);
    expect(await admit(id)).toBe(true);
    expect(await receipt()).toEqual([
      { facts: { admission: automatic, savedPreparation: "autopilot" } },
    ]);
  },
);
it.each([
  review,
  manual,
  { enabled: true, mode: "unknown" },
  { enabled: "true", mode: "auto_publish" },
  {},
])("does not revive an automatic slot after %o", async (cfg) => {
  expect(await arm()).toBe(true);
  await setConfig(cfg);
  await setConfig(auto);
  const id = await claim();
  await expect(admit(id)).rejects.toThrow("scheduled_origin_withdrawn");
  expect(await facts()).toEqual([{ queue_id: id, source: automatic, saved_mode: "autopilot" }]);
  await assertClean();
});
it("checks a change after claim and permits a fresh human replacement only", async () => {
  expect(await arm()).toBe(true);
  const old = await claim();
  await setConfig(review);
  await expect(admit(old)).rejects.toThrow("scheduled_origin_withdrawn");
  await assertClean();
  await db.exec("UPDATE scheduled_publishes SET status='review_required'");
  const id = await book("2099-09-15T09:00:00Z");
  expect(await facts()).toEqual([
    { queue_id: old, source: automatic, saved_mode: "autopilot" },
    { queue_id: id, source: explicit, saved_mode: "review" },
  ]);
  expect(await claim()).toBe(id);
  await expect(admit(old)).rejects.toThrow(claimChanged);
  expect(await admit(id)).toBe(true);
});
it("honors engine pause even after resume", async () => {
  await arm();
  await control("paused", 0);
  await control("monthly", 1);
  await expect(admit(await claim())).rejects.toThrow("scheduled_origin_withdrawn");
  await assertClean();
});
it("does not transfer unrelated project changes to an automatic slot", async () => {
  await arm();
  await db.query("INSERT INTO workspace_entities VALUES ($1,'projects','second',$2)", [
    owner,
    { ...project, id: "second", autoScheduler: auto },
  ]);
  await setConfig(review, "second");
  await setConfig({ ...auto, summaryEmail: "test@example.com" });
  expect(await admit(await claim())).toBe(true);
});
it("does not accept an unstamped claim, caller-supplied mode, other identity or pre-claim request", async () => {
  await arm();
  const [{ queue_id: id }] = (await facts()) as { queue_id: string }[];
  await expect(admit(id)).rejects.toThrow(claimChanged);
  await claim();
  await expect(admit()).rejects.toThrow("scheduled_origin_claim_required");
  await expect(admit(randomUUID())).rejects.toThrow(claimChanged);
  await expect(
    admit(id, { scheduledOrigin: { admission: explicit, savedPreparation: "manual" } }),
  ).rejects.toThrow("scheduled_origin_supplied");
  await assertClean();
});
it("retains a withdrawn or disabled claim only for explicit review with the same date", async () => {
  expect(await arm()).toBe(true);
  const id = await claim();
  await setConfig(manual);
  await expect(admit(id)).rejects.toThrow("scheduled_origin_withdrawn");
  await db.query(
    "UPDATE scheduled_publishes SET status='review_required',retry_after=NULL WHERE id=$1",
    [id],
  );
  expect(await rows("SELECT id,status,publish_at,attempts FROM scheduled_publishes")).toEqual([
    { id, status: "review_required", publish_at: new Date(at), attempts: 1 },
  ]);
  expect(
    await rows(
      "SELECT data->>'scheduledPublishStatus' AS status FROM workspace_entities WHERE collection='content'",
    ),
  ).toEqual([{ status: "review_required" }]);
  await assertClean();
});
it("does not require or accept a review hold as proof of legacy origin", async () => {
  await ownerGrant();
  await db.query(
    "INSERT INTO scheduled_publishes(user_id,project_id,asset_id,publish_at,status) VALUES($1,'p','a',$2,'pending')",
    [owner, at],
  );
  expect(await rows("SELECT status FROM scheduled_publishes")).toEqual([
    { status: "review_required" },
  ]);
  expect(await facts()).toEqual([]);
});
it("rolls back both an interrupted replacement and its booking fact", async () => {
  const id = await book();
  const rev = await revision();
  await expect(
    db.transaction(async (tx) => {
      await tx.exec("SET LOCAL ROLE service_role");
      await tx.query(
        "SELECT schedule_approved_publication($1,'p','a',$2,$3,'2099-09-15T08:00:00Z')",
        [owner, rev, hash],
      );
      throw new Error("simulate interrupted booking transaction");
    }),
  ).rejects.toThrow("simulate interrupted booking transaction");
  expect(await rows("SELECT id,status FROM scheduled_publishes")).toEqual([
    { id, status: "pending" },
  ]);
  expect(await facts()).toEqual([{ queue_id: id, source: explicit, saved_mode: "autopilot" }]);
  await assertClean();
});
it("does not classify a genuine interactive send", async () => {
  await ownerGrant();
  expect(await admit()).toBe(true);
  expect(await receipt()).toEqual([{ facts: null }]);
});
it("refuses failed automatic admission and cannot leak its source into the next booking", async () => {
  await setConfig(review);
  await expect(arm()).rejects.toThrow("scheduler_authority_changed");
  expect(await facts()).toEqual([]);
  await assertClean();
  const id = await book();
  expect(await facts()).toEqual([{ queue_id: id, source: explicit, saved_mode: "review" }]);
});
it("keeps origin bound to owner, project, asset, date and id", async () => {
  await arm();
  for (const assignment of [
    "user_id=gen_random_uuid()",
    "project_id='other'",
    "asset_id='other'",
    "publish_at=now()",
    "id=gen_random_uuid()",
  ]) {
    await expect(db.exec("UPDATE scheduled_publishes SET " + assignment)).rejects.toThrow(
      paired ? "scheduled_version_immutable" : "scheduled_origin_identity_changed",
    );
  }
  await db.exec("UPDATE scheduled_publishes SET status='cancelled'");
  await expect(db.exec("UPDATE scheduled_publishes SET status='publishing'")).rejects.toThrow(
    "scheduled_origin_spent",
  );
});
it("exposes only the original service RPCs and never permits direct origin writes", async () => {
  for (const role of ["anon", "authenticated", "service_role"]) {
    const flags = await rows(
      `SELECT has_schema_privilege($1,'scheduled_origin','USAGE') AS private,
     has_function_privilege($1,'public.schedule_approved_publication(uuid,text,text,bigint,text,timestamptz)','EXECUTE') AS manual,
     has_function_privilege($1,'public.arm_scheduler_publication(uuid,text,text,bigint,text,timestamptz,uuid)','EXECUTE') AS automatic,
     has_function_privilege($1,'scheduled_origin.schedule_approved_publication(uuid,text,text,bigint,text,timestamptz)','EXECUTE') AS old`,
      [role],
    );
    expect(flags).toEqual([
      {
        private: false,
        manual: role === "service_role",
        automatic: role === "service_role",
        old: false,
      },
    ]);
  }
  await expect(service("SELECT * FROM scheduled_origin.booking")).rejects.toThrow(
    "permission denied",
  );
  await expect(service("DELETE FROM scheduled_origin.withdrawal")).rejects.toThrow(
    "permission denied",
  );
  await db.exec("SELECT set_config('milo.scheduled_origin','schedule_approved_publication',false)");
  await arm();
  expect(await facts()).toMatchObject([{ source: automatic }]);
});
const refusesActive = async (script: string) => {
  await expect(db.exec(script)).rejects.toThrow("scheduled_origin_drain_active_queue");
  await db.exec("ROLLBACK");
};
it("blocks active rollback, leaves receipts and terminal rows intact, and restores service RPCs", async () => {
  await arm();
  await refusesActive(rollback);
  const id = await claim();
  await refusesActive(rollback);
  await admit(id);
  await db.exec("UPDATE scheduled_publishes SET status='published'");
  const before = await receipt();
  await db.exec(rollback);
  expect(await receipt()).toEqual(before);
  expect(await rows("SELECT id,status FROM scheduled_publishes")).toEqual([
    { id, status: "published" },
  ]);
  expect(await rows("SELECT to_regnamespace('scheduled_origin') AS private")).toEqual([
    { private: null },
  ]);
  const held = await book();
  await refusesActive(stage);
  await db.exec("UPDATE scheduled_publishes SET status='review_required' WHERE status='pending'");
  const queue = await rows("SELECT * FROM scheduled_publishes ORDER BY id");
  const entities = await rows("SELECT * FROM workspace_entities ORDER BY entity_id");
  await db.exec(stage);
  expect(await facts()).toEqual([]);
  expect(await rows("SELECT * FROM scheduled_publishes ORDER BY id")).toEqual(queue);
  expect(await rows("SELECT * FROM workspace_entities ORDER BY entity_id")).toEqual(entities);
  await expect(
    db.query("UPDATE scheduled_publishes SET status='publishing' WHERE id=$1", [held]),
  ).rejects.toThrow("scheduled_origin_missing");
});
