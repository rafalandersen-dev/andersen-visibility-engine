import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";

let db: PGlite;
const sql = (name: string) => readFileSync(`supabase/migrations/${name}.sql`, "utf8");
const candidate = readFileSync("scripts/qa/workspace-backfill-once-proposal.sql", "utf8");
const original = sql("20260726120000_workspace_entities");
const owner = "00000000-0000-4000-8000-000000000001";
const other = "00000000-0000-4000-8000-000000000002";
const row = (collection: string, id: string, ord = 0) => ({
  collection,
  entity_id: id,
  ord,
  data: { id },
});
const project = row("projects", "p");
const draft = row("content", "a");
const meta = { activeProjectId: "p", billingProfile: { market: "SE" }, extras: { brand: "demo" } };
const backfill = async (rows: unknown, user = owner) =>
  (
    await db.query<{ created: boolean }>(
      "SELECT public.backfill_workspace_entities($1,$2,$3) AS created",
      [user, JSON.stringify(rows), JSON.stringify(meta)],
    )
  ).rows[0].created;
const read = async () =>
  (await db.query<{ doc: unknown }>("SELECT public.read_workspace_bundle($1) AS doc", [owner]))
    .rows[0].doc;

beforeAll(async () => {
  db = new PGlite();
  await db.exec(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
    CREATE SCHEMA auth; CREATE TABLE auth.users(id uuid PRIMARY KEY);
    INSERT INTO auth.users VALUES ('${owner}'), ('${other}');
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$
      SELECT nullif(current_setting('request.uid', true),'')::uuid $$;
    CREATE FUNCTION public.has_role(uuid,text) RETURNS boolean LANGUAGE sql AS $$ SELECT false $$;
    CREATE FUNCTION public.active_plan_id(uuid) RETURNS text LANGUAGE sql AS $$ SELECT 'freePreview'::text $$;
    CREATE TABLE public.workspaces(user_id uuid PRIMARY KEY, data jsonb);
  `);
  await db.exec(original);
  await db.exec(sql("20260907233000_workspace_trigger_privileges"));
  const recovery = sql("20260909160000_generation_result_recovery");
  await db.exec(
    recovery.slice(
      recovery.indexOf("CREATE OR REPLACE FUNCTION public.apply_workspace_entity_batch"),
    ),
  );
  await db.exec(sql("20261114130000_renewal_capacity_limits"));
}, 30_000);

beforeEach(async () => {
  await db.exec(
    "RESET ROLE; TRUNCATE public.workspaces,public.workspace_entities,public.workspace_meta;",
  );
  await db.exec(candidate);
  await db.exec(`SET request.uid='${owner}'; SET ROLE authenticated;`);
});
afterAll(async () => {
  await db?.close();
});

// PGlite is single-session. Park the second caller with the original rows,
// then let the winner finish and delete them before the delayed call arrives.
it.each(["released", "candidate"] as const)(
  "delayed hydration after deletion (%s)",
  async (version) => {
    if (version === "released") {
      await db.exec("RESET ROLE");
      await db.exec(
        original.slice(
          original.indexOf("CREATE OR REPLACE FUNCTION public.backfill_workspace_entities"),
        ),
      );
      await db.exec("SET ROLE authenticated");
    }
    const stale = [project, draft];
    expect(await backfill(stale)).toBe(true);
    await db.query("SELECT public.apply_workspace_entity_batch($1,'[]',$2,'{}',0)", [
      owner,
      JSON.stringify(stale),
    ]);
    const deleted = await read();
    expect(deleted).toMatchObject({ meta: { rev: 1 }, entities: [] });
    expect(await backfill(stale)).toBe(false);
    if (version === "released") {
      expect(await read()).toMatchObject({ meta: { rev: 1 }, entities: [draft, project] });
    } else {
      expect(await read()).toEqual(deleted);
    }
  },
);

it("bootstrap keeps metadata and order, then refuses even malformed delayed input before parsing", async () => {
  await db.exec("BEGIN");
  try {
    expect(await backfill([project, draft])).toBe(true);
    expect(
      (
        await db.query(
          "SELECT 1 FROM pg_locks WHERE pid=pg_backend_pid() AND locktype='advisory' AND granted AND mode='ExclusiveLock'",
        )
      ).rows,
    ).toHaveLength(1);
    await db.exec("COMMIT");
  } catch (error) {
    await db.exec("ROLLBACK");
    throw error;
  }
  const saved = await read();
  expect(saved).toMatchObject({
    meta: {
      active_project_id: "p",
      rev: 0,
      billing_profile: meta.billingProfile,
      extras: meta.extras,
    },
    entities: [draft, project],
  });
  expect(await backfill({ broken: true })).toBe(false);
  expect(await backfill([row("projects", "too-many")])).toBe(false);
  expect(await read()).toEqual(saved);
});

it("carries over over-cap legacy IDs but grants no new slot on downgrade", async () => {
  const existing = [project, row("projects", "two", 1)];
  await db.exec("RESET ROLE");
  await db.query("INSERT INTO public.workspaces VALUES ($1,$2)", [
    owner,
    JSON.stringify({ projects: existing.map((p) => p.data) }),
  ]);
  await db.exec("SET ROLE authenticated");
  await expect(backfill([draft, row("projects", "replacement")])).rejects.toThrow(
    "Project limit reached (1)",
  );
  expect(await read()).toBeNull();
  expect(await backfill(existing)).toBe(true);
  expect(await read()).toMatchObject({ entities: existing });
});

it("rolls back inserts and marker together on an invalid row, then permits a clean bootstrap", async () => {
  await expect(backfill([draft, { ...project, ord: "bad" }])).rejects.toMatchObject({
    code: "22P02",
  });
  expect(await read()).toBeNull();
  expect(await backfill([])).toBe(true);
  expect(await read()).toMatchObject({ entities: [], meta: { rev: 0 } });
});

it("keeps caller permissions and rejects a different or missing authenticated user", async () => {
  const acl = (
    await db.query(`SELECT
    has_function_privilege('anon',oid,'EXECUTE') AS anon,
    has_function_privilege('authenticated',oid,'EXECUTE') AS member,
    has_function_privilege('service_role',oid,'EXECUTE') AS service
    FROM pg_proc WHERE proname='backfill_workspace_entities'`)
  ).rows;
  expect(acl).toEqual([{ anon: false, member: true, service: true }]);
  await expect(backfill([project], other)).rejects.toMatchObject({ code: "42501" });
  await db.exec("RESET request.uid");
  await expect(backfill([project])).rejects.toMatchObject({ code: "42501" });
  await db.exec("RESET ROLE; SET ROLE service_role");
  expect(await backfill([], other)).toBe(true);
  expect(await backfill([project])).toBe(true);
});

it("aborts a partial backfill if a writer outside the claim lock creates the marker", async () => {
  // Simulate the insert between the marker check and the final commit.
  await db.exec(`RESET ROLE;
    CREATE FUNCTION public.inject_marker() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN INSERT INTO public.workspace_meta(user_id) VALUES(NEW.user_id); RETURN NEW; END; $$;
    CREATE TRIGGER inject_marker AFTER INSERT ON public.workspace_entities
      FOR EACH ROW EXECUTE FUNCTION public.inject_marker();
    SET ROLE authenticated;`);
  try {
    await expect(backfill([draft])).rejects.toMatchObject({
      code: "40001",
      message: "workspace_conflict",
    });
    expect(await read()).toBeNull();
  } finally {
    await db.exec(`RESET ROLE; DROP TRIGGER inject_marker ON public.workspace_entities;
      DROP FUNCTION public.inject_marker(); SET ROLE authenticated;`);
  }
  expect(await backfill([])).toBe(true);
  expect(await read()).toMatchObject({ entities: [] });
});
