// End-to-end handler rehearsal against PGlite. The TanStack wrapper, session
// and editorial checks are synthetic. Version approval and workspace writes
// use the real RPC definitions. The fetch adapter accepts only the expected
// PostgREST shapes. It cannot certify hosted grants or HTTP behavior.
import type { ContentAsset, Project, ScheduledPublish } from "@/lib/types";
import { beforeAll, afterAll, it, expect, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { savedAssetKey, confirmedSlot } from "@/lib/schedule-snapshot";
import { publicationVersion } from "@/lib/publication-version";
import { buildActiveInternalPaths } from "@/lib/publish-targets";
import { readWorkspaceRow } from "@/lib/workspace.server";
import * as handlers from "@/lib/schedule.functions";
const h = vi.hoisted(() => ({ request: vi.fn<typeof fetch>() }));
vi.mock("@/integrations/supabase/auth-middleware", () => ({ requireSupabaseAuth: {} }));
vi.mock("@tanstack/react-start", () => ({
  createServerFn: () => {
    let parse = (v: unknown) => v;
    const f = {
      middleware: () => f,
      inputValidator(fn: typeof parse) {
        parse = fn;
        return f;
      },
      handler:
        (fn: (a: { data: unknown; context: unknown }) => unknown) =>
        (arg: { context: unknown; data: unknown }) =>
          fn({ context: arg.context, data: parse(arg.data) }),
    };
    return f;
  },
}));
vi.mock("@/lib/checklist", () => ({ publishBlockers: () => [] }));
vi.mock("@/integrations/supabase/client.server", async () => {
  const { createClient } = await import("@supabase/supabase-js");
  return {
    supabaseAdmin: createClient("https://queue.invalid", "fixture", {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      global: { fetch: h.request },
    }),
  };
});
const owner = "10000000-0000-4000-8000-000000000001";
const project = {
  id: "p",
  websiteUrl: "https://site.invalid",
  publishMode: "manualLive",
} as Project;
const asset = {
  id: "a",
  projectId: "p",
  title: "Synthetic",
  markdown: "Local test",
  status: "Approved",
} as ContentAsset;
const scope = { assetId: asset.id, projectId: project.id };
const db = new PGlite();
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
const fields = "id,user_id,project_id,asset_id,publish_at,status";
const argTypes: Record<string, Record<string, string>> = {
  read_workspace_bundle: { p_user_id: "uuid" },
  apply_workspace_entity_batch: {
    p_user_id: "uuid",
    p_upserts: "jsonb",
    p_deletes: "jsonb",
    p_meta: "jsonb",
    p_expected_rev: "bigint",
  },
  read_publication_reviewed_images: {
    p_user: "uuid",
    p_project: "text",
    p_asset: "text",
    p_hash: "text",
  },
  read_publication_approval: { p_user: "uuid", p_project: "text", p_asset: "text", p_hash: "text" },
  schedule_approved_publication: {
    p_user: "uuid",
    p_project: "text",
    p_asset: "text",
    p_hash: "text",
    p_expected: "bigint",
    p_publish: "timestamptz",
  },
};
const calls: string[] = [];
const faults: string[] = [];
let lose: string | undefined;
const request: typeof fetch = async (input, init) => {
  const url = new URL(String(input));
  expect(url.origin).toBe("https://queue.invalid");
  if (url.pathname.startsWith("/rest/v1/rpc/")) {
    const name = url.pathname.split("/").pop()!;
    expect(init?.method).toBe("POST");
    expect(Object.hasOwn(argTypes, name)).toBe(true);
    const args = JSON.parse(String(init?.body));
    const types = argTypes[name],
      keys = Object.keys(types);
    expect(Object.keys(args).sort()).toEqual([...keys].sort());
    expect(args.p_user_id ?? args.p_user).toBe(owner);
    const spec = keys.map((k, i) => k + "=>$" + (i + 1) + "::" + types[k]).join(",");
    const vals = keys.map((k) => (types[k] === "jsonb" ? JSON.stringify(args[k]) : args[k]));
    calls.push(name);
    const result = await db.query<{ v: unknown }>(
      "select to_jsonb(public." + name + "(" + spec + ")) as v",
      vals,
    );
    if (lose === name) {
      lose = undefined;
      return new Response(null, { status: 504 });
    }
    return Response.json(result.rows[0].v);
  }
  calls.push(String(init?.method));
  return route(input, init);
};
const route: typeof fetch = async (input, init) => {
  const url = new URL(String(input));
  expect(url.pathname).toBe("/rest/v1/scheduled_publishes");
  const p = url.searchParams;
  const eq = (name: string) => {
    const value = p.get(name);
    if (!value?.startsWith("eq.")) throw Error("Missing equality on " + name);
    return value.slice(3);
  };
  const shared = [eq("user_id"), eq("project_id"), eq("asset_id")];
  expect(p.get("select")).toBe(fields);
  let rows;
  if (init?.method === "GET") {
    expect([...p]).toHaveLength(6);
    expect(p.get("status")).toBe("in.(pending,review_required,publishing)");
    expect(p.get("limit")).toBe("2");
    rows = (
      await db.query<{ row: unknown }>(
        `SELECT to_jsonb(q) AS row FROM (
          SELECT ${fields} FROM scheduled_publishes
          WHERE user_id=$1 AND project_id=$2 AND asset_id=$3
          AND status IN ($4,$5,$6) LIMIT $7
        ) q`,
        [...shared, ...p.get("status")!.slice(4, -1).split(","), p.get("limit")],
      )
    ).rows;
  } else {
    expect(init?.method).toBe("PATCH");
    expect([...p]).toHaveLength(7);
    expect(new Headers(init?.headers).get("prefer")).toContain("return=representation");
    const body = JSON.parse(String(init?.body));
    expect(body).toEqual({ status: "cancelled", updated_at: expect.any(String) });
    rows = (
      await db.query<{ row: unknown }>(
        `WITH changed AS (
          UPDATE scheduled_publishes SET status=$7,updated_at=$8
          WHERE user_id=$1 AND project_id=$2 AND asset_id=$3
          AND id=$4 AND publish_at=$5 AND status=$6 RETURNING ${fields}
        ) SELECT to_jsonb(changed) AS row FROM changed`,
        [...shared, eq("id"), eq("publish_at"), eq("status"), body.status, body.updated_at],
      )
    ).rows;
  }
  return Response.json(rows.map((r) => r.row));
};

type Outcomes = {
  scheduleContentPublishFn: ScheduledPublish;
  inspectScheduledCancellationFn: { inFlight: boolean; booking?: unknown };
  cancelScheduledPublishFn: { cancelled: boolean };
  deleteSavedArticleFn: { deleted: boolean };
};
type Args = { data: unknown; context: { userId: string } };
const asOwner = async <K extends keyof Outcomes>(name: K, data: unknown): Promise<Outcomes[K]> => {
  const run = handlers[name] as unknown as (args: Args) => Promise<Outcomes[K]>;
  return run({ data, context: { userId: owner } });
};
const article = async () => {
  const row = (await readWorkspaceRow(owner))!;
  const content = row.data.content as ContentAsset[];
  return { rev: row.rev, content, a: content[0] };
};
const at = "2099-12-01T10:00:00.123456Z";
async function arm(a = asset, requested = at, rev = 7) {
  return asOwner("scheduleContentPublishFn", {
    ...scope,
    expectedAsset: await savedAssetKey(a),
    expectedRev: rev,
    publishAt: requested,
  });
}
async function inspect(a: ContentAsset, rev: number) {
  return asOwner("inspectScheduledCancellationFn", {
    ...scope,
    queueId: a.scheduledPublishQueueId,
    publishAt: a.scheduledPublishAt,
    expectedRev: rev,
    status: a.scheduledPublishStatus,
  });
}
async function remove(a: ContentAsset, rev: number) {
  return asOwner("deleteSavedArticleFn", {
    ...scope,
    expectedAsset: await savedAssetKey(a),
    expectedRev: rev,
  });
}
const hash = async () =>
  (await publicationVersion(asset, project, buildActiveInternalPaths(project, [asset]))).hash;
async function fresh() {
  await db.exec(
    "RESET ROLE;TRUNCATE workspace_entities,workspace_meta,scheduled_publishes,publication_approvals CASCADE;",
  );
  await db.query("insert into workspace_meta(user_id,rev) values($1,7)", [owner]);
  await db.query(
    "insert into workspace_entities(user_id,collection,entity_id,data) values($1,'projects','p',$2),($1,'content','a',$3)",
    [owner, JSON.stringify(project), JSON.stringify(asset)],
  );
  await db.query("select set_publication_approval($1,'p','a',7,$2,true)", [owner, await hash()]);
  await db.exec("SET ROLE service_role");
  calls.length = 0;
  faults.length = 0;
  lose = undefined;
}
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
  h.request.mockImplementation(async (...args) => {
    try {
      return await request(...args);
    } catch (error) {
      const e = error as { code?: string; message: string };
      faults.push(e.code ?? e.message);
      return Response.json({ code: e.code, message: e.message }, { status: 400 });
    }
  });
}, 30000);
afterAll(async () => {
  await db.close();
});
it("denies missing direct access even when the owner RPCs work", async () => {
  await fresh();
  expect((await article()).rev).toBe(7);
  await expect(arm()).rejects.toThrow("schedule_changed");
  expect(calls).not.toContain("schedule_approved_publication");
  expect(faults).toEqual(["42501"]);
});
it("read-only access admits a booking but cannot acknowledge cancellation", async () => {
  await db.exec("RESET ROLE;GRANT SELECT ON public.scheduled_publishes TO service_role");
  await fresh();
  const b = await arm();
  const r = await article();
  expect(confirmedSlot(r.content, asset, b)).toBe(true);
  const check = await inspect(r.a, r.rev);
  await expect(asOwner("cancelScheduledPublishFn", check.booking)).rejects.toThrow(
    "schedule_changed",
  );
  expect(faults).toEqual(["42501"]);
  expect((await article()).a).toEqual(r.a);
});
it("books, replaces, blocks stale intent, cancels and then deletes with conditional writes", async () => {
  await db.exec("RESET ROLE;GRANT UPDATE ON public.scheduled_publishes TO service_role");
  await fresh();
  const b = await arm();
  const first = await article();
  expect(first.rev).toBe(8);
  expect(confirmedSlot(first.content, asset, b)).toBe(true);
  await expect(remove(first.a, first.rev)).rejects.toThrow("schedule_active");
  const check = await inspect(first.a, first.rev);
  const b2 = await arm(first.a, "2099-12-01T15:45:00.123456+05:45", first.rev);
  expect(b2.id).not.toBe(b.id);
  const second = await article();
  expect(confirmedSlot(second.content, asset, b)).toBe(false);
  expect(confirmedSlot(second.content, asset, b2)).toBe(true);
  await expect(asOwner("cancelScheduledPublishFn", check.booking)).rejects.toThrow(
    "schedule_changed",
  );
  await expect(arm(first.a, at, second.rev)).rejects.toThrow("schedule_changed");
  expect(calls.filter((n) => n === "schedule_approved_publication")).toHaveLength(2);
  expect(calls).not.toContain("PATCH");
  const freshCheck = await inspect(second.a, second.rev);
  expect(await asOwner("cancelScheduledPublishFn", freshCheck.booking)).toEqual({
    cancelled: true,
  });
  const cleared = await article();
  expect(confirmedSlot(cleared.content, asset, null)).toBe(true);
  await expect(remove(first.a, cleared.rev)).rejects.toThrow("schedule_changed");
  expect(await remove(cleared.a, cleared.rev)).toEqual({ deleted: true });
  expect((await article()).content).toEqual([]);
  expect(faults).toEqual([]);
  expect(calls.filter((n) => n === "PATCH")).toHaveLength(1);
});
it("never resubmits an admitted booking after a lost response", async () => {
  await fresh();
  lose = "schedule_approved_publication";
  await expect(arm()).rejects.toThrow("schedule_unconfirmed");
  expect((await article()).a.scheduledPublishAt).toBeUndefined();
  await expect(arm()).rejects.toThrow("schedule_changed");
  await expect(remove(asset, 7)).rejects.toThrow("schedule_active");
  expect(calls.filter((n) => n === "schedule_approved_publication")).toHaveLength(1);
  expect(faults).toEqual([]);
});
