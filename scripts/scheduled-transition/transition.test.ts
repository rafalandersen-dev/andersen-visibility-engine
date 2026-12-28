import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { capturePublicationSnapshot } from "../../src/lib/publication-evidence";
import type { ContentAsset, Project } from "../../src/lib/types";

const file = (name: string) =>
  readFileSync("scripts/scheduled-transition/" + name + ".sql", "utf8");
const migration = (name: string) => readFileSync("supabase/migrations/" + name + ".sql", "utf8");
const capture = file("capture"),
  activate = file("activate"),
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
const rows = async (q: string, args: unknown[] = []) =>
  (await db.query<Record<string, unknown>>(q, args)).rows;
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
const arm = async (period = "2099-09", identified = false) => {
  const lease = await service<string>("SELECT claim_auto_scheduler_lease($1,'p',$2) AS result", [
    owner,
    period,
  ]);
  try {
    return await service<boolean | string | null>(
      identified
        ? `SELECT arm_identified_scheduler_publication(p_user=>$1,p_project=>'p',p_asset=>'a',
           p_expected=>$2,p_hash=>$3,p_publish=>$4,p_token=>$5) AS result`
        : "SELECT arm_scheduler_publication($1,'p','a',$2,$3,$4,$5) AS result",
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
beforeEach(async () => {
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
  await db.query(
    "INSERT INTO workspace_entities VALUES ($1,'projects','p',$2),($1,'content','a',$3)",
    [owner, { ...project, autoScheduler: auto }, asset],
  );
}, 30000);
afterEach(async () => {
  await db?.close();
});

const queue = () => rows("SELECT * FROM scheduled_publishes ORDER BY id");
const workspace = () => rows("SELECT * FROM workspace_entities ORDER BY collection,entity_id");
const counts = async () =>
  (
    await rows(
      "SELECT pending::int,in_flight::int,missing::int,withdrawn::int,unresolved::int FROM slot_transition.readiness",
    )
  )[0];
const blocked = async (sql: string, reason = "transition_not_ready") => {
  await expect(db.exec(sql)).rejects.toThrow(reason);
  await db.exec("ROLLBACK");
};
const bindings = () =>
  rows(
    "SELECT queue_id,source,saved_mode,version_hash FROM slot_transition.binding ORDER BY queue_id",
  );
type Bound = {
  id: string;
  claimed_at: string;
  approved_version_hash: string;
  approved_dispatch: { isUpdate: boolean };
};
const take = async () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse(at) + 86400000);
  try {
    return await service<Bound>("SELECT claim_bound_scheduled_publishes(1,3) AS result");
  } finally {
    clock.mockRestore();
  }
};
const stamp = (c: Bound) => ({ scheduledClaimedAt: c.claimed_at });
async function populate(total: number) {
  for (let index = 1; index <= total; index++) {
    const draft = {
      ...asset,
      id: "sample-" + index,
      slug: "example-" + index,
      title: "Example " + index,
    };
    await db.query("INSERT INTO workspace_entities VALUES($1,'content',$2,$3)", [
      owner,
      draft.id,
      draft,
    ]);
    const v = (await capturePublicationSnapshot(draft, project, [])).version.hash;
    await service("SELECT set_publication_approval($1,'p',$2,$3,$4,true) AS result", [
      owner,
      draft.id,
      await revision(),
      v,
    ]);
    const time = new Date(Date.parse(at) + index * 3600000).toISOString();
    await service("SELECT schedule_approved_publication($1,'p',$2,$3,$4,$5) AS result", [
      owner,
      draft.id,
      await revision(),
      v,
      time,
    ]);
  }
}
it("keeps all historical bookings byte-for-byte identical during capture and refused activation", async () => {
  await populate(200);
  const previous = await queue(),
    assets = await workspace();
  expect(previous).toHaveLength(200);
  await db.exec(capture);
  expect(await counts()).toMatchObject({ pending: 200, missing: 200, in_flight: 0 });
  expect(await bindings()).toEqual([]);
  await blocked(activate);
  expect(await queue()).toEqual(previous);
  expect(await workspace()).toEqual(assets);
  const id = await book();
  expect(await bindings()).toEqual([
    { queue_id: id, source: explicit, saved_mode: "autopilot", version_hash: hash },
  ]);
  expect(await counts()).toMatchObject({ pending: 201, missing: 200 });
  await blocked(activate);
  const stillAll = await queue();
  expect(stillAll).toHaveLength(201);
  expect(stillAll.filter((r) => r.id !== id)).toEqual(previous);
  await db.exec(rollback);
  expect(await queue()).toEqual(stillAll);
  expect(await receipt()).toEqual([]);
}, 30000);

it("lets old work finish under the old worker and admits only the new claim after cutover", async () => {
  const legacy = await book();
  await db.exec(capture);
  expect(await claim()).toBe(legacy);
  await blocked(activate);
  await db.exec("UPDATE scheduled_publishes SET status='failed'");
  const id = await book();
  const before = await queue();
  expect(await counts()).toMatchObject({ pending: 1, missing: 0, in_flight: 0, unresolved: 0 });
  await db.exec(activate);
  expect(await queue()).toEqual(before);
  await expect(claim()).rejects.toThrow(/claim_scheduled_publishes/);
  await blocked(rollback, "transition_active_rollback");
  const current = await take();
  expect(current).toMatchObject({
    id,
    approved_version_hash: hash,
    approved_dispatch: { isUpdate: false },
  });
  await expect(admit(id)).rejects.toThrow("transition_claim_changed");
  await expect(admit(id, { scheduledClaimedAt: "2001-01-01T00:00:00Z" })).rejects.toThrow(
    "transition_claim_changed",
  );
  await expect(admit()).rejects.toThrow("transition_claim_required");
  expect(await receipt()).toEqual([]);
  expect(await admit(id, stamp(current))).toBe(true);
  expect(await receipt()).toEqual([
    { facts: { admission: explicit, savedPreparation: "autopilot" } },
  ]);
  expect(await counts()).toMatchObject({ in_flight: 1, unresolved: 1 });
});
it("captures only new automatic admissions, never a refused duplicate", async () => {
  await db.exec(capture);
  expect(await arm()).toBe(true);
  expect(await arm()).toBe(false);
  expect(await bindings()).toMatchObject([
    { source: automatic, saved_mode: "autopilot", version_hash: hash },
  ]);
  await setConfig(review);
  await setConfig(auto);
  expect(await counts()).toMatchObject({ missing: 0, withdrawn: 1 });
  await blocked(activate);
  const replacement = await book();
  await db.exec(activate);
  const c = await take();
  expect(c.id).toBe(replacement);
  await setConfig(manual);
  expect(await admit(c.id, stamp(c))).toBe(true);
  expect(await receipt()).toEqual([
    { facts: { admission: explicit, savedPreparation: "autopilot" } },
  ]);
});
it("returns only a fresh automatic ID even when a cancelled booking shares its exact slot", async () => {
  await db.exec(capture);
  await db.exec(activate);
  const old = await arm("2099-09", true);
  expect(old).toMatch(/^[a-f0-9-]{36}$/);
  expect(await arm("2099-09", true)).toBeNull();
  expect(await arm()).toBe(false);
  await db.query("UPDATE scheduled_publishes SET status='cancelled' WHERE id=$1", [old]);
  const fresh = await arm("2099-09", true);
  expect(fresh).toMatch(/^[a-f0-9-]{36}$/);
  expect(fresh).not.toBe(old);
  expect(
    await rows(
      `SELECT q.id,q.status FROM scheduled_publishes q
    JOIN slot_transition.binding b ON b.queue_id=q.id
    WHERE b.user_id=$1 AND b.project_id='p' AND b.asset_id='a' AND b.publish_at=$2
      AND b.source=$3 AND b.version_hash=$4 ORDER BY q.status`,
      [owner, at, automatic, hash],
    ),
  ).toEqual([
    { id: old, status: "cancelled" },
    { id: fresh, status: "pending" },
  ]);
  await blocked(rollback, "transition_active_rollback");
  expect((await take()).id).toBe(fresh);
});
it("rolls back both approval and automatic insertion on a mismatched binding", async () => {
  await db.exec(capture);
  await db.exec(activate);
  // Only the disposable fixture owner can simulate a corrupted capture.
  await db.exec(`CREATE FUNCTION damage_binding() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN NEW.version_hash:=repeat('0',64); RETURN NEW; END; $$;
    CREATE TRIGGER damage_binding BEFORE INSERT ON slot_transition.binding
      FOR EACH ROW EXECUTE FUNCTION damage_binding();`);
  await expect(arm("2099-09", true)).rejects.toThrow("transition_scheduler_identity_changed");
  expect(await queue()).toEqual([]);
  expect(await bindings()).toEqual([]);
  expect(await rows("SELECT * FROM publication_approvals")).toEqual([]);
});
it("refuses a stale automatic claim even after a pause and resume", async () => {
  await db.exec(capture);
  await db.exec(activate);
  await arm();
  const c = await take();
  await control("paused", 0);
  await control("monthly", 1);
  await expect(admit(c.id, stamp(c))).rejects.toThrow("transition_withdrawn");
  expect(await receipt()).toEqual([]);
  expect(await rows("SELECT * FROM publication_send_holds")).toEqual([]);
});
it("will not cut over an unresolved attempt even after terminal queue cleanup", async () => {
  await db.exec(capture);
  await ownerGrant();
  expect(await admit()).toBe(true);
  expect(await counts()).toMatchObject({ pending: 0, unresolved: 1 });
  await blocked(activate);
  expect(await receipt()).toEqual([{ facts: null }]);
});
it("protects new capture, original service contracts and rollback", async () => {
  const legacy = await book();
  const original = Object.keys((await queue())[0]).sort();
  await db.exec(capture);
  for (const role of ["anon", "authenticated", "service_role"]) {
    expect(
      await rows("SELECT has_schema_privilege($1,'slot_transition','USAGE') AS visible", [role]),
    ).toEqual([{ visible: false }]);
  }
  const id = await book();
  expect(id).not.toBe(legacy);
  expect(Object.keys((await queue())[0]).sort()).toEqual(original);
  await db.exec(activate);
  await expect(
    db.query("UPDATE scheduled_publishes SET publish_at=publish_at+interval '1 hour' WHERE id=$1", [
      id,
    ]),
  ).rejects.toThrow("transition_identity_changed");
  await db.exec("UPDATE scheduled_publishes SET status='cancelled' WHERE status='pending'");
  await expect(
    db.exec(
      "INSERT INTO scheduled_publishes(user_id,project_id,asset_id,publish_at,status) SELECT user_id,project_id,asset_id,publish_at,'publishing' FROM scheduled_publishes LIMIT 1",
    ),
  ).rejects.toThrow("transition_unbound_insert");
  const before = await queue();
  await db.exec(rollback);
  expect(await queue()).toEqual(before);
  expect(await rows("SELECT to_regnamespace('slot_transition') AS present")).toEqual([
    { present: null },
  ]);
  const fresh = await book();
  expect(await claim()).toBe(fresh);
});

it.each(["content", "projects"])(
  "does not revive a captured booking after a %s deletion and re-creation",
  async (collection) => {
    await db.exec(capture);
    const id = await book();
    const saved = (
      await db.query<{ entity_id: string; data: unknown }>(
        "SELECT entity_id,data FROM workspace_entities WHERE collection=$1",
        [collection],
      )
    ).rows[0];
    await db.query("DELETE FROM workspace_entities WHERE collection=$1", [collection]);
    await db.query("INSERT INTO workspace_entities VALUES ($1,$2,$3,$4)", [
      owner,
      collection,
      saved.entity_id,
      saved.data,
    ]);
    // The existing deletion guard already cancels pending slots.
    expect(await counts()).toMatchObject({ pending: 0, withdrawn: 0 });
    expect(await queue()).toMatchObject([{ id, status: "cancelled" }]);
    await db.exec(activate);
    await expect(db.exec("UPDATE scheduled_publishes SET status='publishing'")).rejects.toThrow(
      "transition_inactive",
    );
  },
);
it("keeps a failed capture visible after natural queue completion and permits shadow removal", async () => {
  await db.exec(capture);
  await db.exec(
    "UPDATE workspace_entities SET data=data||'{\"connectorType\":\"unsupported\"}'::jsonb WHERE collection='projects'",
  );
  const id = await book();
  expect(await counts()).toMatchObject({ pending: 1, missing: 1 });
  expect(await bindings()).toEqual([]);
  await db.exec("UPDATE scheduled_publishes SET status='failed'");
  await blocked(activate, "transition_capture_error");
  await db.exec(rollback);
  expect(await queue()).toMatchObject([{ id, status: "failed" }]);
});
it("rejects a failed replacement after enforcement without invalidating the old slot", async () => {
  await db.exec(capture);
  const id = await book();
  await db.exec(activate);
  await db.exec(
    "UPDATE workspace_entities SET data=data||'{\"connectorType\":\"unsupported\"}'::jsonb WHERE collection='projects'",
  );
  await expect(book("2099-09-16T08:00:00Z")).rejects.toThrow("invalid_publication_connector");
  expect(await queue()).toMatchObject([{ id, status: "pending" }]);
  expect(await bindings()).toMatchObject([{ queue_id: id }]);
});
it("blocks a pending legacy writer at commit before it could poison the bound batch", async () => {
  await db.exec(capture);
  await db.exec(activate);
  await ownerGrant();
  await blocked(
    `BEGIN; SELECT slot_transition.schedule_approved_publication('${owner}','p','a',1,'${hash}','${at}'); COMMIT;`,
    "transition_unbound_insert",
  );
  expect(await queue()).toEqual([]);
  expect(await receipt()).toEqual([]);
  const id = await book();
  expect((await take()).id).toBe(id);
});
it("rechecks the approval protections at activation without touching the queue", async () => {
  await db.exec(capture);
  await book();
  const before = await queue();
  await db.exec("ALTER TABLE workspace_entities DISABLE TRIGGER withdraw_publication_approval");
  await blocked(activate, "transition_incomplete_guards");
  expect(await queue()).toEqual(before);
});
it("preserves only service execution for scheduling and the bound worker, including across rollback", async () => {
  const permissions = () =>
    rows(
      `SELECT role,has_function_privilege(role,'public.schedule_approved_publication(uuid,text,text,bigint,text,timestamptz)','execute') AS manual,has_function_privilege(role,'public.arm_scheduler_publication(uuid,text,text,bigint,text,timestamptz,uuid)','execute') AS automatic FROM unnest(ARRAY['anon','authenticated','service_role']) role`,
    );
  const identified =
    "public.arm_identified_scheduler_publication(uuid,text,text,bigint,text,timestamptz,uuid)";
  const absent = () => rows("SELECT to_regprocedure($1) IS NULL AS absent", [identified]);
  const start = await permissions();
  expect(start.map((r) => [r.manual, r.automatic])).toEqual([
    [false, false],
    [false, false],
    [true, true],
  ]);
  await db.exec(capture);
  expect(await absent()).toEqual([{ absent: true }]);
  expect(await permissions()).toEqual(start);
  await db.exec(activate);
  expect(
    await rows(
      `SELECT prosecdef AS definer, proconfig AS config, prorettype::regtype::text AS result,
      has_function_privilege('anon',oid,'execute') AS anon,
      has_function_privilege('authenticated',oid,'execute') AS authenticated,
      has_function_privilege('service_role',oid,'execute') AS service
    FROM pg_proc WHERE oid=to_regprocedure($1)`,
      [identified],
    ),
  ).toEqual([
    {
      definer: true,
      config: ['search_path=""'],
      result: "uuid",
      anon: false,
      authenticated: false,
      service: true,
    },
  ]);
  expect(
    await rows(
      "SELECT has_function_privilege(role,'public.claim_bound_scheduled_publishes(integer,integer)','execute') AS allowed FROM unnest(ARRAY['anon','authenticated','service_role']) role",
    ),
  ).toEqual([{ allowed: false }, { allowed: false }, { allowed: true }]);
  expect(
    await rows(
      "SELECT has_table_privilege('service_role','slot_transition.binding','SELECT') AS read,has_table_privilege('service_role','slot_transition.binding','UPDATE') AS modify",
    ),
  ).toEqual([{ read: false, modify: false }]);
  expect(await permissions()).toEqual(start);
  await db.exec(rollback);
  expect(await permissions()).toEqual(start);
  expect(await absent()).toEqual([{ absent: true }]);
  expect(await arm()).toBe(true);
});

it.each(["content", "projects"])(
  "does not revive an in-flight claim after deleting and re-creating %s",
  async (collection) => {
    await db.exec(capture);
    await db.exec(activate);
    await book();
    const current = await take();
    const saved = (
      await db.query<{ entity_id: string; data: unknown }>(
        "SELECT entity_id,data FROM workspace_entities WHERE collection=$1",
        [collection],
      )
    ).rows[0];
    await db.query("DELETE FROM workspace_entities WHERE collection=$1", [collection]);
    await db.query("INSERT INTO workspace_entities VALUES ($1,$2,$3,$4)", [
      owner,
      collection,
      saved.entity_id,
      saved.data,
    ]);
    await ownerGrant();
    await expect(admit(current.id, stamp(current))).rejects.toThrow("transition_withdrawn");
    expect(await receipt()).toEqual([]);
  },
);
