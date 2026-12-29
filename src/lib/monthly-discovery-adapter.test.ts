/**
 * Isolated regression QA. The proposed SQL is a test fixture only. No network or hosted credentials.
 * The application Supabase client, scheduler and workspace adapter are real.
 * Local fetch maps the allowlisted PostgREST operations into disposable PGlite.
 */
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mutateWorkspace, readWorkspaceRow } from "./workspace.server";
import { runMonthlyAutoScheduler } from "./auto-scheduler.server";

const ai = vi.hoisted(() => ({ discover: vi.fn(), request: vi.fn(), draft: vi.fn() }));
vi.mock("./ai.functions", () => ({
  generateOpportunitiesCore: ai.discover,
  generateContentCore: ai.draft,
}));
vi.mock("./ai-usage.server", async (original) => ({
  ...(await original<typeof import("./ai-usage.server")>()),
  remainingAiUsage: async () => 1,
}));
vi.mock("./sitemap.functions", () => ({ fetchSitemapInventoryCore: async () => null }));

const owner = "00000000-0000-4000-8000-000000000001";
const origin = "https://synthetic.invalid";
const key = "sb_secret_offline_fixture_only";
const period = "2026-12";
const marker = "monthlyDiscoveryExhaustedFor";
const project = {
  id: "p1",
  name: "Studio",
  websiteUrl: "",
  primaryContentLanguage: "en",
  publishMode: "manualLive",
  connectorType: "wordpress",
  autoScheduler: { enabled: true, mode: "auto_publish" },
};
const busy = {
  id: "busy",
  projectId: "p1",
  title: "Choosing a studio",
  language: "English",
  primarySource: "services_products",
  status: "in_review",
};
const proposal = "scripts/qa/monthly-discovery-proposal.sql";
const db = new PGlite("memory://");
const events: string[] = [];
const faults: string[] = [];
let fault:
  "none" | "stale" | "unavailable" | "later" | "lost-ack" | "transient-read" | "wrong-project" =
  "none";
let readsAfterWrite = 0;
let ack = 0;
type DbRow = { collection: string; entity_id: string; data: Record<string, unknown> };
type Bundle = { meta: { rev: number }; entities: DbRow[] };
const scalar = async <T>(text: string, params: unknown[] = []) =>
  (await db.query<{ r: T }>(text, params)).rows[0].r;
const rawBundle = () => scalar<Bundle>("SELECT public.read_workspace_bundle($1) r", [owner]);
const currentMarker = async () =>
  (await rawBundle()).entities.find((e) => e.collection === "projects" && e.entity_id === "p1")
    ?.data[marker];
const lease = () =>
  scalar<string>(
    "SELECT status AS r FROM auto_scheduler_leases WHERE user_id=$1 AND project_id='p1'",
    [owner],
  );
const batch = (items: unknown[], rev: number) =>
  scalar<number>(
    "SELECT public.apply_workspace_entity_batch($1,$2,'[]'::jsonb,'{}'::jsonb,$3)::int r",
    [owner, JSON.stringify(items), rev],
  );
const item = (
  data: (typeof project & { monthlyDiscoveryExhaustedFor?: string }) | typeof busy,
  collection = "projects",
) => ({
  collection,
  entity_id: data.id,
  data,
  ord: 0,
});
const claims = (role?: string) =>
  scalar("SELECT set_config('request.jwt.claims',$1,false) AS r", [
    JSON.stringify(role ? { role } : {}),
  ]);
const sql = (name: string) => readFileSync("supabase/migrations/" + name + ".sql", "utf8");
beforeAll(async () => {
  await db.exec(`
    CREATE ROLE anon;CREATE ROLE authenticated;CREATE ROLE service_role BYPASSRLS;
    CREATE SCHEMA auth; CREATE TABLE auth.users(id uuid PRIMARY KEY,deleted_at timestamptz,banned_until timestamptz);
    INSERT INTO auth.users VALUES ('${owner}');
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
      SELECT (nullif(current_setting('request.jwt.claims',true),'')::jsonb->>'sub')::uuid $$;
    CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$
      SELECT nullif(current_setting('request.jwt.claims',true),'')::jsonb->>'role' $$;
    GRANT USAGE ON SCHEMA public,auth TO anon,authenticated,service_role;
    CREATE FUNCTION public.has_role(uuid,text) RETURNS boolean LANGUAGE sql AS $$ SELECT false $$;
    CREATE SCHEMA cron;CREATE TABLE cron.job(jobid bigserial PRIMARY KEY,jobname text UNIQUE,schedule text,command text,active boolean DEFAULT true);
    CREATE FUNCTION cron.schedule(p_name text,p_schedule text,p_command text) RETURNS bigint LANGUAGE plpgsql AS $$ DECLARE id bigint; BEGIN INSERT INTO cron.job(jobname,schedule,command) VALUES(p_name,p_schedule,p_command) RETURNING jobid INTO id; RETURN id; END; $$;
    CREATE FUNCTION cron.alter_job(job_id bigint,active boolean) RETURNS void LANGUAGE sql AS $$ UPDATE cron.job SET active=$2 WHERE jobid=$1; $$;
    INSERT INTO cron.job(jobname,schedule,command) VALUES('monthly-auto-scheduler','0 6 25 * *','fixture');
  `);
  const queue = sql("20260719120000_scheduled_publishes");
  await db.exec(
    queue.slice(queue.indexOf("-- 1. The queue."), queue.indexOf("-- 3. Cron shared secret")),
  );
  for (const name of [
    "20260719160000_ai_usage",
    "20260726120000_workspace_entities",
    "20260907110000_ai_usage_fail_closed",
    "20260907140000_ai_expense_reservations",
    "20260907190000_auto_scheduler_leases",
    "20260907230000_preserve_mcp_project_receipts",
    "20260907233000_workspace_trigger_privileges",
    "20260908210000_restricted_ai_expense_permits",
    "20260909140000_preserve_mcp_image_receipts",
    "20260909150000_generation_usage_receipts",
    "20260909160000_generation_result_recovery",
    "20260909200000_project_knowledge",
    "20260910150000_weekly_preparation",
    "20260910170000_publication_approval",
    "20260910180000_weekly_executor",
    "20260919120000_ai_expense_default_budgets",
    "20260919130000_manual_free_ai_budgets",
    "20261028170000_bounded_weekly_test_windows",
  ]) {
    try {
      await db.exec(sql(name));
    } catch (error) {
      throw Error(name + ": " + (error as Error).message);
    }
  }
  await db.exec(readFileSync(proposal, "utf8"));
}, 30000);
afterAll(async () => {
  await db.close();
});
const response = (value: unknown, status = 200, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json", ...extra },
  });
const fail = (message: string) => {
  faults.push(message);
  throw Error(message);
};
async function adapter(input: RequestInfo | URL, init?: RequestInit) {
  const request = new Request(input, init);
  const url = new URL(request.url);
  if (
    url.origin !== origin ||
    request.headers.get("apikey") !== key ||
    request.headers.has("authorization")
  )
    return fail("Unexpected endpoint or synthetic key handling");
  const path = url.pathname;
  if (path === "/rest/v1/workspace_meta") return response([{ user_id: owner }]);
  if (path === "/rest/v1/workspaces") return response([]);
  if (path === "/rest/v1/scheduled_publishes") return response([], 200, { "Content-Range": "*/0" });
  if (!path.startsWith("/rest/v1/rpc/")) return fail("Unsupported synthetic query " + path);
  const name = path.split("/").at(-1);
  const a = await request.json();
  if (name === "record_cron_heartbeat") return response(null);
  if ((a.p_user_id ?? a.p_user) !== owner) return fail("Unexpected owner");
  try {
    if (name === "read_workspace_bundle") {
      events.push("read");
      const b = await rawBundle();
      if (ack > 0) {
        readsAfterWrite++;
        if (fault === "unavailable" || (fault === "transient-read" && readsAfterWrite === 1))
          return response({ code: "42501", message: "Synthetic read unavailable" }, 403);
        if (fault === "stale") b.meta.rev = ack - 1;
        if (fault === "wrong-project") {
          const p = b.entities.find((e) => e.collection === "projects")!;
          p.data.id = "other";
          p.entity_id = "other";
        }
      }
      return response(b);
    }
    if (name === "apply_workspace_entity_batch") {
      events.push("write");
      ack = await scalar<number>(
        "SELECT public.apply_workspace_entity_batch($1,$2,$3,$4,$5)::integer r",
        [
          a.p_user_id,
          JSON.stringify(a.p_upserts),
          JSON.stringify(a.p_deletes),
          JSON.stringify(a.p_meta),
          a.p_expected_rev,
        ],
      );
      if (fault === "later") await batch([item({ ...project, [marker]: "2027-01" })], ack);
      if (fault === "lost-ack") {
        fault = "none";
        return response({ code: "fixture", message: "response lost after commit" }, 400);
      }
      return response(ack);
    }
    if (a.p_project !== "p1") return fail("Unexpected project");
    if (name === "read_project_scheduler_control")
      return response(
        await scalar("SELECT public.read_project_scheduler_control($1,$2) r", [owner, a.p_project]),
      );
    if (name === "claim_auto_scheduler_lease") {
      events.push("claim");
      return response(
        await scalar("SELECT public.claim_auto_scheduler_lease($1,$2,$3) r", [
          owner,
          a.p_project,
          a.p_period,
        ]),
      );
    }
    if (name === "check_auto_scheduler_lease" || name === "release_auto_scheduler_lease") {
      events.push(name.startsWith("check") ? "check" : "release");
      return response(
        await scalar("SELECT public." + name + "($1,$2,$3) r", [owner, a.p_project, a.p_token]),
      );
    }
    return fail("Unexpected RPC: " + name);
  } catch (e) {
    const error = e as { code?: string; message: string };
    return response({ message: error.message, code: error.code }, 400);
  }
}
beforeEach(async () => {
  ai.discover.mockReset();
  ai.request.mockReset();
  ai.draft.mockReset();
  ai.discover.mockImplementation(async (_owner, _inputs, { beforeDispatch }) => {
    await beforeDispatch();
    ai.request();
    return { opportunities: [{ title: busy.title, language: "English" }] };
  });
  events.length = 0;
  faults.length = 0;
  fault = "none";
  ack = 0;
  readsAfterWrite = 0;
  vi.stubEnv("SUPABASE_URL", origin);
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", key);
  vi.stubEnv("RESEND_API_KEY", "");
  vi.stubGlobal("fetch", adapter);
  await db.exec(`RESET ROLE;TRUNCATE workspace_entities,workspace_meta CASCADE;
    INSERT INTO workspace_meta(user_id,active_project_id) VALUES('${owner}','p1');
    SET ROLE service_role;`);
  await claims("service_role");
  expect(await batch([item(project), item(busy, "opportunities")], 0)).toBe(1);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  expect(faults).toEqual([]);
  expect(ai.draft).not.toHaveBeenCalled();
});
async function tick(at = "2026-11-25T06:00:00Z") {
  const result = await runMonthlyAutoScheduler(new Date(at));
  expect(result.projects).toHaveLength(1);
  return result.projects[0];
}
function readbackBeforeRelease() {
  const write = events.lastIndexOf("write");
  const release = events.indexOf("release");
  expect(write).toBeGreaterThanOrEqual(0);
  expect(release).toBeGreaterThan(write);
  expect(events.slice(write + 1, release), "fresh read before releasing the lease").toContain(
    "read",
  );
}
describe("workspace adapter controls", () => {
  it("exposes success and a higher revision even when SQL discarded the marker", async () => {
    await claims();
    const result = await mutateWorkspace(owner, (data) => ({
      data: { ...data, projects: [{ ...project, [marker]: period }] },
      result: true,
    }));
    expect(result).toEqual({ result: true, rev: 2 });
    const row = await readWorkspaceRow(owner);
    expect(row?.rev).toBe(2);
    expect(row?.data.projects).toEqual([project]);
    expect(await currentMarker()).toBeUndefined();
  });
  it("obtains the later persisted marker and its revision independently of the write acknowledgement", async () => {
    fault = "later";
    const saved = await mutateWorkspace(owner, (data) => ({
      data: { ...data, projects: [{ ...project, [marker]: period }] },
      result: true,
    }));
    expect(saved).toEqual({ result: true, rev: 2 });
    const confirmed = await readWorkspaceRow(owner);
    expect(confirmed?.rev).toBe(3);
    expect(confirmed?.data.projects).toEqual([{ ...project, [marker]: "2027-01" }]);
    expect(events).toEqual(["read", "write", "read"]);
  });
  it("writes the exact period with a service claim and honors the same planning month", async () => {
    const first = await tick();
    expect(first.error).toBeUndefined();
    expect(await currentMarker()).toBe(period);
    expect(await lease()).toBe("released");
    await tick("2026-11-25T06:05:00Z");
    expect(ai.request).toHaveBeenCalledOnce();
  });
  it("does not regress a pre-existing marker for a later planning period", async () => {
    await batch([item({ ...project, [marker]: "2027-01" })], 1);
    expect((await tick()).error).toBeUndefined();
    expect(await currentMarker()).toBe("2027-01");
    expect(ai.request).not.toHaveBeenCalled();
    expect(events).not.toContain("write");
  });
  it("follows a lost commit reply with a read and does not repeat the paid operation", async () => {
    fault = "lost-ack";
    expect((await tick()).error).toBeUndefined();
    expect(await currentMarker()).toBe(period);
    readbackBeforeRelease();
    expect(events.filter((e) => e === "write")).toHaveLength(1);
    expect(ai.request).toHaveBeenCalledOnce();
  });
});

describe("scheduler recovery requirements", () => {
  it("does not repeat a paid search after a successful batch silently omitted the marker", async () => {
    await claims();
    const first = await tick();
    const held = await lease();
    const saved = await currentMarker();
    await tick("2026-11-25T06:05:00Z");
    expect({ issued: ai.request.mock.calls.length, held, saved, error: first.error }).toEqual({
      issued: 1,
      held: "active",
      saved: undefined,
      error: "scheduler_discovery_marker_unconfirmed",
    });
  });
  it("confirms the saved marker after a successful write before release", async () => {
    expect((await tick()).error).toBeUndefined();
    expect(await currentMarker()).toBe(period);
    readbackBeforeRelease();
  });
  it("accepts a later valid marker on a newer revision without overwriting it", async () => {
    fault = "later";
    expect((await tick()).error).toBeUndefined();
    expect(await currentMarker()).toBe("2027-01");
    expect(events.filter((e) => e === "write")).toHaveLength(1);
    readbackBeforeRelease();
  });
  it("recovers a temporary missing confirmation using a fresh read without a second write", async () => {
    fault = "transient-read";
    expect((await tick()).error).toBeUndefined();
    expect(await currentMarker()).toBe(period);
    expect(readsAfterWrite).toBeGreaterThanOrEqual(2);
    expect(events.filter((e) => e === "write")).toHaveLength(1);
    expect(ai.request).toHaveBeenCalledOnce();
  });
  it.each(["stale", "wrong-project", "unavailable"] as const)(
    "holds when readback is %s",
    async (mode) => {
      fault = mode;
      const result = await tick();
      expect({
        error: result.error,
        lease: await lease(),
        requests: ai.request.mock.calls.length,
      }).toEqual({
        error: "scheduler_discovery_marker_unconfirmed",
        lease: "active",
        requests: 1,
      });
      expect(events).not.toContain("release");
    },
  );
});
