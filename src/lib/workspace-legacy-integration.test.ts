import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ rpc: vi.fn(), legacy: vi.fn(), network: vi.fn() }));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    rpc: h.rpc,
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: h.legacy }) }) }),
  },
}));
vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: {
    rpc: (fn: string, args: Record<string, unknown>) => h.rpc(fn, args, "service_role"),
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: h.legacy }) }) }),
  },
}));
vi.mock("./entitlements.functions", () => ({
  getMyEntitlementFn: async () => ({ entitlement: { planId: "freePreview" } }),
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));
import { readWorkspaceRow } from "./workspace.server";
import {
  getState,
  resetStore,
  hydrateForUser,
  updateProject,
  saveWorkspaceNow,
  getWorkspaceSaveStatus,
} from "./store";
import {
  splitWorkspaceDoc,
  assembleWorkspaceDoc,
  type WorkspaceBundle,
} from "./workspace-entities";
const owner = "00000000-0000-4000-8000-000000000033";
const active = {
  id: "p",
  name: "Original",
  autoScheduler: {
    enabled: true,
    mode: "auto_publish",
    weekdays: [2],
    publishTime: "09:00",
    timeZone: "Europe/Stockholm",
  },
};
const paused = { ...active, autoScheduler: { ...active.autoScheduler, enabled: false } };
const draft = { id: "d", projectId: "p", markdown: "example" };
const original = { projects: [active], activeProjectId: "p", content: [draft] };
const read = "read_workspace_bundle",
  backfill = "backfill_workspace_entities",
  write = "apply_workspace_entity_batch";
const ok = (data: unknown) => ({ data, error: null });
const migration = (name: string) => readFileSync("supabase/migrations/" + name + ".sql", "utf8");
let db: PGlite;
beforeAll(async () => {
  db = new PGlite();
  await db.exec(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
 CREATE SCHEMA auth; CREATE TABLE auth.users(id uuid PRIMARY KEY);
 INSERT INTO auth.users VALUES ('${owner}');
 CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
 SELECT (nullif(current_setting('request.jwt.claims',true),'')::jsonb->>'sub')::uuid $$;
 CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$
 SELECT nullif(current_setting('request.jwt.claims',true),'')::jsonb->>'role' $$;
 GRANT USAGE ON SCHEMA public,auth TO anon,authenticated,service_role;
 CREATE FUNCTION public.has_role(uuid,text) RETURNS boolean LANGUAGE sql AS $$ SELECT FALSE $$;
 CREATE FUNCTION public.active_plan_id(uuid) RETURNS text LANGUAGE sql AS $$ SELECT 'freePreview'::text $$;
 CREATE TABLE public.workspaces(user_id uuid PRIMARY KEY, data jsonb);`);
  for (const name of [
    "20260719160000_ai_usage",
    "20260726120000_workspace_entities",
    "20260907110000_ai_usage_fail_closed",
    "20260907230000_preserve_mcp_project_receipts",
    "20260907233000_workspace_trigger_privileges",
    "20260909140000_preserve_mcp_image_receipts",
    "20260909150000_generation_usage_receipts",
    "20260909160000_generation_result_recovery",
    "20261114130000_renewal_capacity_limits",
    "20261229124000_guard_monthly_discovery_exhausted_marker",
  ])
    await db.exec(migration(name));
  await db.exec(readFileSync("scripts/qa/workspace-backfill-once-proposal.sql", "utf8"));
}, 30000);
const json = JSON.stringify;
type Role = "authenticated" | "service_role";
async function call(fn: string, params: unknown[], role: Role = "authenticated") {
  if (![read, backfill, write].includes(fn)) throw Error("unexpected rpc");
  const claims = role === "authenticated" ? { role, sub: owner } : { role };
  return db.transaction(async (tx) => {
    await tx.query("select set_config('request.jwt.claims',$1,true)", [json(claims)]);
    await tx.exec(
      role === "authenticated" ? "SET LOCAL ROLE authenticated" : "SET LOCAL ROLE service_role",
    );
    const roleCheck = await tx.query(
      "select current_user as actor, auth.uid()::text as uid, auth.role() as claim",
    );
    expect(roleCheck.rows).toEqual([
      { actor: role, uid: role === "authenticated" ? owner : null, claim: role },
    ]);
    const q = await tx.query<{ result: unknown }>(
      "SELECT public." + fn + "(" + params.map((_, i) => "$" + (i + 1)).join(",") + ") AS result",
      params,
    );
    return q.rows[0].result;
  });
}
let afterAdopt: (() => Promise<void>) | undefined;
let beforeAdopt: (() => Promise<void>) | undefined;
const fresh = async () => assembleWorkspaceDoc((await call(read, [owner])) as WorkspaceBundle);
async function seed(data: Record<string, unknown>) {
  await db.query("INSERT INTO workspaces VALUES ($1,$2)", [owner, json(data)]);
  h.legacy.mockResolvedValue(ok({ data: structuredClone(data), rev: 9 }));
}
beforeEach(async () => {
  resetStore();
  vi.stubGlobal("window", { localStorage: { getItem: () => null } });
  vi.stubGlobal("fetch", h.network.mockReset().mockRejectedValue(Error("Network forbidden")));
  await db.exec("RESET ROLE;TRUNCATE workspace_meta, workspace_entities, workspaces");
  beforeAdopt = undefined;
  afterAdopt = undefined;
  h.rpc
    .mockReset()
    .mockImplementation(
      async (fn: string, a: Record<string, unknown>, role: Role = "authenticated") => {
        expect(a.p_user_id).toBe(owner);
        if (fn === backfill && beforeAdopt) await beforeAdopt();
        const params =
          fn === read
            ? [owner]
            : fn === backfill
              ? [owner, json(a.p_entities), json(a.p_meta)]
              : [owner, json(a.p_upserts), json(a.p_deletes), json(a.p_meta), a.p_expected_rev];
        try {
          const value = await call(fn, params, role);
          if (fn === backfill && afterAdopt) await afterAdopt();
          return ok(value);
        } catch (e) {
          const err = e as Error & { code: string };
          return { data: null, error: { message: err.message, code: err.code } };
        }
      },
    );
});
afterEach(() => {
  resetStore();
  vi.unstubAllGlobals();
  expect(h.network).not.toHaveBeenCalled();
});
afterAll(async () => {
  await db.close();
});
const initial = splitWorkspaceDoc(original);
async function winAndDelete() {
  expect(await call(backfill, [owner, json(initial.entities), json(initial.meta)])).toBe(true);
  expect(await call(write, [owner, "[]", json(initial.entities), "{}", 0])).toBe(1);
  expect((await fresh()).projects).toEqual([]);
}
it.each(["client", "worker"])(
  "losing %s import must not restore a deleted project or draft",
  async (kind) => {
    await seed(original);
    beforeAdopt = winAndDelete;
    if (kind === "client") await hydrateForUser(owner);
    else
      expect(await readWorkspaceRow(owner)).toMatchObject({
        rev: 1,
        data: { projects: [], content: [] },
      });
    const after = await fresh();
    if (kind === "client")
      expect(getState()).toMatchObject({ hydrated: true, projects: [], content: [], rev: 1 });
    expect(after.projects).toEqual([]);
    expect(after.content).toEqual([]);
  },
);
async function withPreexistingPause() {
  await seed(original);
  await db.query(
    "INSERT INTO workspace_entities (user_id,collection,entity_id,ord,data) VALUES ($1,'projects','p',0,$2)",
    [owner, json(paused)],
  );
  expect(await call(read, [owner])).toBeNull();
}
it("does not undo a preexisting project pause when a true legacy import is followed by a rename", async () => {
  await withPreexistingPause();
  await hydrateForUser(owner);
  expect((await fresh()).projects).toEqual([paused]);
  expect(getState().hydrated).toBe(true);
  updateProject("p", { name: "Renamed" });
  await saveWorkspaceNow().catch(() => undefined);
  expect((await fresh()).projects).toMatchObject([{ autoScheduler: { enabled: false } }]);
});
it("a true legacy import does not tell a worker a paused project is active", async () => {
  await withPreexistingPause();
  const row = await readWorkspaceRow(owner);
  expect((await fresh()).projects).toEqual([paused]);
  expect(row?.data.projects).toEqual([paused]);
});
it("above-cap legacy accounts keep all projects and may edit an existing one", async () => {
  const second = { ...paused, id: "other" };
  await seed({ ...original, projects: [paused, second] });
  await hydrateForUser(owner);
  expect(getState().projects).toEqual([paused, second]);
  updateProject("p", { name: "Renamed" });
  await saveWorkspaceNow();
  expect(getWorkspaceSaveStatus().kind).toBe("saved");
  expect((await fresh()).projects).toEqual([{ ...paused, name: "Renamed" }, second]);
});
it("a normal concurrent pause survives a stale rename", async () => {
  await seed(original);
  await hydrateForUser(owner);
  const updated = splitWorkspaceDoc({ projects: [paused] });
  expect(await call(write, [owner, json(updated.entities), "[]", "{}", 0])).toBe(1);
  updateProject("p", { name: "Rename" });
  await expect(saveWorkspaceNow()).rejects.toBeTruthy();
  expect((await fresh()).projects).toEqual([paused]);
  expect(getWorkspaceSaveStatus().kind).toBe("conflict");
});
it("service role may set the monthly marker and a browser cannot replace it", async () => {
  await seed(original);
  const marker = { ...paused, monthlyDiscoveryExhaustedFor: "2027-01" };
  const serviceRows = splitWorkspaceDoc({ projects: [marker] });
  expect(
    await call(backfill, [owner, json(serviceRows.entities), json(initial.meta)], "service_role"),
  ).toBe(true);
  expect((await fresh()).projects).toEqual([marker]);
  const replacement = splitWorkspaceDoc({
    projects: [{ ...marker, monthlyDiscoveryExhaustedFor: "2027-02", name: "New name" }],
  });
  expect(await call(write, [owner, json(replacement.entities), "[]", "{}", 0])).toBe(1);
  expect((await fresh()).projects).toEqual([{ ...marker, name: "New name" }]);
});
it("browser hydration reflects the marker stripped by the monthly trigger", async () => {
  await seed({ ...original, projects: [{ ...active, monthlyDiscoveryExhaustedFor: "2027-01" }] });
  await hydrateForUser(owner);
  expect((await fresh()).projects).toEqual([active]);
  expect(getState().projects).toEqual([active]);
});
it.each(["client", "worker"])(
  "after a pause during a successful %s import response, read the paused row",
  async (kind) => {
    await seed(original);
    afterAdopt = async () => {
      const rows = splitWorkspaceDoc({ projects: [paused] });
      expect(await call(write, [owner, json(rows.entities), "[]", "{}", 0])).toBe(1);
    };
    if (kind === "client") {
      await hydrateForUser(owner);
      expect(getState()).toMatchObject({ projects: [paused], rev: 1 });
    } else
      expect(await readWorkspaceRow(owner)).toMatchObject({ data: { projects: [paused] }, rev: 1 });
  },
);
