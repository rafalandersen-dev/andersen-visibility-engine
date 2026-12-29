// Real PostgreSQL migrations and service-role dispatch functions in memory.
// Overlap is modeled by committing one admission before a second request arrives.
// PGlite has a single session and cannot prove multi-session lock contention.
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import type { ContentAsset, Project } from "./types";
import { capturePublicationSnapshot } from "./publication-evidence";

let db: PGlite;
const owner = "10000000-0000-4000-8000-000000000001";
const other = "20000000-0000-4000-8000-000000000002";
const project = {
  id: "p",
  name: "Synthetic",
  connectorType: "wordpress",
  wordpress: { siteUrl: "https://site.invalid", defaultPostType: "post" },
  shopify: { shopDomain: "site.myshopify.com", defaultBlogId: "gid://shopify/Blog/7" },
  publishMode: "manualLive",
  websiteUrl: "https://site.invalid",
  publishEndpoint: "https://site.invalid/draft",
  livePublishEndpoint: "https://site.invalid/live",
} as Project;
const asset = {
  id: "a",
  projectId: "p",
  slug: "one",
  title: "One",
  markdown: "Approved body",
  status: "Approved",
} as ContentAsset;
const sql = (name: string) => readFileSync("supabase/migrations/" + name + ".sql", "utf8");
function section(file: string, start: string, stop: string) {
  const body = sql(file),
    a = body.indexOf(start),
    b = body.indexOf(stop, a);
  if (a < 0 || b <= a) throw Error("Migration boundaries changed");
  return body.slice(a, b);
}
beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
    CREATE SCHEMA auth; CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT NULL::uuid $$;
    CREATE TABLE auth.identities(user_id uuid,identity_data jsonb);
    CREATE TABLE auth.users(id uuid PRIMARY KEY,email text,email_confirmed_at timestamptz,deleted_at timestamptz,banned_until timestamptz,raw_user_meta_data jsonb DEFAULT '{}');
    CREATE TABLE public.ai_generation_results(receipt_id uuid PRIMARY KEY,user_id uuid,payload jsonb);
    CREATE TABLE public.workspace_meta(user_id uuid PRIMARY KEY,rev bigint DEFAULT 1);
    CREATE TABLE public.workspace_entities(user_id uuid,collection text,entity_id text,data jsonb DEFAULT '{}'::jsonb,updated_at timestamptz DEFAULT now(), PRIMARY KEY(user_id,collection,entity_id));
    CREATE TABLE public.weekly_preparation_stages(user_id uuid,project_id text,publish_at timestamptz,stage text,output_id uuid,request_id uuid,input_hash text,state text);
  `);
  await db.query("INSERT INTO auth.users(id) VALUES($1),($2)", [owner, other]);
  await db.query("INSERT INTO workspace_meta(user_id) VALUES($1),($2)", [owner, other]);
  // Synthetic queue only. Exclude extension, cron and secret setup.
  await db.exec(
    section("20260719120000_scheduled_publishes", "-- 1. The queue.", "-- 2. Atomic claim"),
  );
  await db.exec(
    section(
      "20260910180000_weekly_executor",
      "ALTER TABLE public.scheduled_publishes DROP CONSTRAINT",
      "-- Also cover writes",
    ),
  );
  const weekly = "20260910180000_weekly_executor";
  await db.exec(
    section(weekly, "CREATE FUNCTION public.schedule_approved_publication", "-- Rollout preserves"),
  );
  await db.exec(sql("20260911105000_scheduled_publish_fairness"));
  await db.exec(
    section(
      weekly,
      "CREATE TRIGGER hold_unapproved_scheduled_publish",
      "UPDATE public.scheduled_publishes SET status='review_required'",
    ),
  );
  for (const file of [
    "20260907150000_operational_notifications",
    "20260907170000_operational_email_outbox",
    "20260909200000_project_knowledge",
    "20260910100000_source_refresh",
    "20260910170000_publication_approval",
    "20260910200000_publication_evidence",
    "20260911000000_output_knowledge_integrity",
    "20260911010000_output_knowledge_reviews",
    "20260911020000_project_team_reads",
    "20260911030000_project_team_membership",
    "20260911040000_project_team_comments",
    "20260911050000_project_team_edits",
    "20260911060000_project_team_approval_policy",
    "20261228160000_publication_send_holds",
  ])
    await db.exec(sql(file));
  await db.exec(readFileSync("scripts/qa/standalone-draft-reservations-proposal.sql", "utf8"));
}, 30000);
afterAll(async () => {
  await db?.close();
});

async function select(statement: string, values: unknown[]) {
  return db.transaction(async (tx) => {
    await tx.exec("SET LOCAL ROLE service_role");
    return (await tx.query<Record<string, unknown>>(statement, values)).rows;
  });
}
async function store(user: string, p = project, item = asset, rev = 1) {
  await db.query(
    `INSERT INTO workspace_entities(user_id,collection,entity_id,data)
    VALUES ($1,'projects',$2,$3),($1,'content',$4,$5)
    ON CONFLICT(user_id,collection,entity_id) DO UPDATE SET data=excluded.data`,
    [user, p.id, p, item.id, item],
  );
  await db.query("UPDATE workspace_meta SET rev=$2 WHERE user_id=$1", [user, rev]);
  const snapshot = await capturePublicationSnapshot(item, p, []);
  await select("SELECT set_publication_approval($1,$2,$3,$5,$4,true)", [
    user,
    p.id,
    item.id,
    snapshot.version.hash,
    rev,
  ]);
  return snapshot;
}
beforeEach(async () => {
  await db.exec(
    "TRUNCATE workspace_entities,scheduled_publishes,retired_publication_assets,standalone_draft_attempts,standalone_draft_reviews CASCADE; UPDATE workspace_meta SET rev=1;",
  );
});
async function schedule(status: string, user = owner, p = "p", a = "a") {
  await db.query(
    "INSERT INTO scheduled_publishes (user_id,project_id,asset_id,publish_at,status) VALUES ($1,$2,$3,now(),$4)",
    [user, p, a, status],
  );
}

type Snapshot = Awaited<ReturnType<typeof store>>;
async function live(s: Snapshot, id: string = randomUUID(), user = owner) {
  const [result] = await select(
    "SELECT begin_publication_evidence($1,$2,$3,$4,$5,$6) AS admitted",
    [user, s.projectId, s.assetId, id, s.version.hash, s],
  );
  return result.admitted;
}
async function liveOutcome(id: string, outcome: string, externalId = "") {
  const published = outcome === "published";
  const [result] = await select("SELECT finish_publication_evidence($1,'p',$2,$3,$4) AS ok", [
    owner,
    id,
    outcome,
    {
      liveUrl: published ? "https://site.invalid/blog/one" : "",
      publishedAt: published ? "2026-12-28T12:00:00Z" : null,
      externalId: published ? "71" : externalId,
      verification: "connector_response_only",
    },
  ]);
  expect(result.ok).toBe(true);
}
const id = "30000000-0000-4000-8000-000000000003";
const stamp = "2026-12-29T02:00:00Z";
const shop = { ...project, connectorType: "shopify" } as Project;
const custom = { ...project, connectorType: "custom" } as Project;
const cms = [
  {
    connector: "wordpress",
    site: project,
    receipt: "71",
    saved: { wordpressPostId: 71, publishExternalId: "71" },
    wrong: { wordpressPostId: 72, publishExternalId: "72" },
    different: {
      ...project,
      wordpress: { ...project.wordpress, siteUrl: "https://other.invalid" },
    } as Project,
  },
  {
    connector: "shopify",
    site: shop,
    receipt: "gid://shopify/Article/71",
    saved: {
      shopifyStatus: "draft",
      shopifyArticleGid: "gid://shopify/Article/71",
      shopifyArticleId: "71",
      publishExternalId: "71",
    },
    wrong: {
      shopifyArticleGid: "gid://shopify/Article/72",
      shopifyArticleId: "72",
      publishExternalId: "72",
    },
    different: {
      ...shop,
      shopify: { ...shop.shopify, defaultBlogId: "gid://shopify/Blog/8" },
    } as Project,
  },
] as const;
const savedWp: ContentAsset = {
  ...asset,
  publishStatus: "sent",
  publishPlatform: "wordpress",
  lastPublishedAt: stamp,
  ...cms[0].saved,
};

type Scope = { user?: string; project?: string; asset?: string; id?: string; hash?: string };
function args(s: Snapshot, o: Scope) {
  return [
    o.user ?? owner,
    o.project ?? s.projectId,
    o.asset ?? s.assetId,
    o.id ?? id,
    o.hash ?? s.version.hash,
  ];
}
async function reserve(
  s: Snapshot,
  o: Scope & { rev?: number; connector?: string; binding?: object } = {},
) {
  const [row] = await select("SELECT reserve_standalone_draft($1,$2,$3,$4,$5,$6,$7,$8) AS ok", [
    ...args(s, o),
    o.rev ?? 1,
    o.connector ?? s.destination.connector,
    o.binding ?? s.destination.binding,
  ]);
  return row.ok;
}
async function finish(
  s: Snapshot,
  external: string | null = "71",
  outcome = "accepted",
  o: Scope = {},
) {
  const [row] = await select("SELECT finish_standalone_draft($1,$2,$3,$4,$5,$6,$7) AS ok", [
    ...args(s, o),
    outcome,
    external,
  ]);
  return row.ok;
}
async function count(
  table:
    | "standalone_draft_reviews"
    | "standalone_draft_attempts"
    | "publication_evidence"
    | "publication_send_holds"
    | "scheduled_publishes",
) {
  return (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM " + table)).rows[0].n;
}
async function held(s: Snapshot) {
  await expect(live(s)).rejects.toThrow("standalone_draft_held");
  expect(await count("publication_evidence")).toBe(0);
  expect(await count("publication_send_holds")).toBe(0);
}
async function admit(p = project) {
  const s = await store(owner, p);
  expect(await reserve(s)).toBe(true);
  return s;
}

it("exposes only the three service RPCs and denies direct table access", async () => {
  const rows = await db.query<{ name: string; rls: boolean; any_grant: boolean }>(`
 SELECT relname AS name,relrowsecurity AS rls,
 bool_or(has_table_privilege(who,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')) AS any_grant
 FROM pg_class c CROSS JOIN unnest(ARRAY['anon','authenticated','service_role']) who
 WHERE c.relnamespace='public'::regnamespace AND relname IN ('standalone_draft_attempts','standalone_draft_reviews','retired_publication_assets') GROUP BY 1,2`);
  expect(rows.rows).toHaveLength(3);
  for (const row of rows.rows) expect(row).toMatchObject({ rls: true, any_grant: false });
  const rpc = await db.query<{
    name: string;
    secured: boolean;
    anon: boolean;
    browser: boolean;
    service: boolean;
  }>(`
 SELECT proname AS name,prosecdef AS secured,has_function_privilege('anon',oid,'EXECUTE') AS anon,
 has_function_privilege('authenticated',oid,'EXECUTE') AS browser,has_function_privilege('service_role',oid,'EXECUTE') AS service
 FROM pg_proc WHERE pronamespace='public'::regnamespace AND proname LIKE '%standalone_draft%'`);
  expect(
    rpc.rows
      .filter((r) => r.service)
      .map((r) => r.name)
      .sort(),
  ).toEqual(["finish_standalone_draft", "reserve_standalone_draft", "review_standalone_draft"]);
  for (const row of rpc.rows) expect(row).toMatchObject({ anon: false, browser: false });
  for (const row of rpc.rows.filter((r) => r.service)) expect(row.secured).toBe(true);
});
it.each(["draftOnly", "manualLive", "autoPublishApproved"] as const)(
  "supports draft delivery in %s",
  async (mode) => {
    await admit({ ...project, publishMode: mode });
  },
);
it("rejects stale versions, wrong IDs, target, state, connector, and withdrawn approvals without reserving", async () => {
  const s = await store(owner);
  for (const bad of [
    { hash: "f".repeat(64) },
    { asset: "b" },
    { connector: "shopify" },
    { rev: 2 },
    { binding: {} },
    { binding: { ...s.destination.binding, targetHash: "0".repeat(64) } },
    { binding: { ...s.destination.binding, stateHash: "a".repeat(64) } },
  ])
    expect(await reserve(s, bad)).toBe(false);
  await select("SELECT set_publication_approval($1,'p','a',1,$2,false)", [owner, s.version.hash]);
  expect(await reserve(s)).toBe(false);
  expect(await count("standalone_draft_attempts")).toBe(0);
});
it.each([
  { status: "Rejected" },
  { liveUrl: "https://site.invalid/live/one" },
  { livePublishStatus: "failed" },
  { publishStatus: "failed" },
  { publishStatus: "sent" },
  { wordpressPostId: 71 },
  { shopifyArticleGid: "gid://shopify/Article/71" },
  { publishExternalId: "orphan" },
  { scheduledPublishStatus: "pending" },
] as Partial<ContentAsset>[])("rejects unsafe workspace state %j", async (patch) => {
  const s = await store(owner, project, { ...asset, ...patch });
  expect(await reserve(s)).toBe(false);
});
it.each(["pending", "publishing", "published", "review_required", "failed"])(
  "blocks on a %s row with no workspace marker",
  async (status) => {
    // Preexisting rows can outlive their workspace markers. Install those first
    // so the original queue review trigger has no workspace mirror to patch.
    if (status !== "pending") await schedule(status);
    const s = await store(owner);
    if (status === "pending") await enqueue(s);
    expect(await reserve(s)).toBe(false);
    expect(await count("standalone_draft_attempts")).toBe(0);
  },
);
it("ignores cancelled rows and keeps other users, projects and assets independent", async () => {
  const primary = await store(owner);
  const foreign = await store(other);
  const separate = await store(
    owner,
    { ...project, id: "q" },
    { ...asset, id: "b", projectId: "q" },
  );
  await schedule("cancelled");
  await schedule("failed", other);
  await schedule("published", owner, "q", "z");
  expect(await reserve(primary)).toBe(true);
  expect(await reserve(foreign, { id: randomUUID(), user: other })).toBe(false);
  expect(await live(foreign, randomUUID(), other)).toBe(true);
  expect(await reserve(separate, { id: randomUUID() })).toBe(true);
});
it.each(["started", "published", "unknown", "rejected"])(
  "honors %s live evidence before draft dispatch",
  async (outcome) => {
    const s = await store(owner);
    const attempt = randomUUID();
    expect(await live(s, attempt)).toBe(true);
    if (outcome !== "started") await liveOutcome(attempt, outcome);
    expect(await reserve(s)).toBe(outcome === "rejected");
  },
);
it("does not mistake an inconsistent rejection for a clean refusal", async () => {
  const s = await store(owner);
  const attempt = randomUUID();
  expect(await live(s, attempt)).toBe(true);
  await liveOutcome(attempt, "rejected", "71");
  expect(await reserve(s)).toBe(false);
});
it("keeps a lost response reserved across requests and blocks live dispatch atomically", async () => {
  const s = await admit();
  expect(await reserve(s)).toBe(false);
  expect(await reserve(s, { id: randomUUID() })).toBe(false);
  await held(s);
  await db.exec(
    "UPDATE standalone_draft_attempts SET started_at=clock_timestamp()-interval '30 days'",
  );
  expect(await reserve(s, { id: randomUUID() })).toBe(false);
  await held(s);
});
it("binds completion to the exact attempt, preserves the first outcome, and accepts identical replay", async () => {
  const s = await admit();
  for (const wrong of [
    { user: other },
    { asset: "b" },
    { project: "q" },
    { id: randomUUID() },
    { hash: "f".repeat(64) },
  ])
    expect(await finish(s, "71", "accepted", wrong)).toBe(false);
  for (const invalid of ["", null, "0", "-2", "71.2", " 71", "gid://shopify/Article/71"])
    expect(await finish(s, invalid)).toBe(false);
  expect(await finish(s, "71", "unknown")).toBe(false);
  expect(await finish(s, null, "failed")).toBe(false);
  await held(s);
  expect(await finish(s)).toBe(true);
  expect(await finish(s)).toBe(true);
  expect(await finish(s, "72")).toBe(false);
  expect(await finish(s, null, "unknown")).toBe(false);
  expect(await count("standalone_draft_attempts")).toBe(1);
});
it("holds uncertain outcomes even after a delayed success or a fresh approval", async () => {
  const s = await admit();
  expect(await finish(s, null, "unknown")).toBe(true);
  expect(await finish(s, null, "unknown")).toBe(true);
  expect(await finish(s)).toBe(false);
  expect(await reserve(s, { id: randomUUID() })).toBe(false);
  await held(await store(owner, project, savedWp, 2));
});
it.each(cms)(
  "allows live only after a matching $connector draft receipt is saved at the original target",
  async ({ site, connector, receipt, saved, wrong, different }) => {
    const s = await admit(site);
    expect(await finish(s, receipt)).toBe(true);
    await held(s);
    const correct: ContentAsset = {
      ...asset,
      publishStatus: "sent",
      publishPlatform: connector,
      lastPublishedAt: stamp,
      ...saved,
    };
    await held(await store(owner, site, correct, 1));
    await held(await store(owner, site, { ...correct, ...wrong }, 2));
    await held(await store(owner, different, correct, 3));
    await held(await store(owner, site, { ...correct, publishStatus: "notSent" }, 4));
    await held(await store(owner, site, { ...correct, publishPlatform: "custom" }, 5));
    await held(await store(owner, site, { ...correct, lastPublishedAt: undefined }, 6));
    const good = await store(owner, site, correct, 7);
    expect(await reserve(good, { rev: 7, id: randomUUID() })).toBe(false);
    expect(await live(good)).toBe(true);
  },
);
it.each(["post-71", ""])(
  "allows custom restaging only after a matching receipt (%j)",
  async (external) => {
    const s = await admit(custom);
    expect(await finish(s, external)).toBe(true);
    await held(s);
    const accepted: ContentAsset = {
      ...asset,
      publishPlatform: "custom",
      publishStatus: "sent",
      lastPublishedAt: stamp,
      publishedDraftUrl: "https://site.invalid/draft/71",
      publishExternalId: external || undefined,
    };
    const different = await store(
      owner,
      { ...custom, publishEndpoint: "https://other.invalid/draft" },
      accepted,
      2,
    );
    await held(different);
    expect(await reserve(different, { rev: 2, id: randomUUID() })).toBe(false);
    const missing = await store(
      owner,
      custom,
      { ...accepted, publishExternalId: undefined, publishedDraftUrl: undefined },
      3,
    );
    await held(missing);
    const next = await store(owner, custom, accepted, 4);
    const nextId = randomUUID();
    expect(await reserve(next, { rev: 4, id: nextId })).toBe(true);
    await held(next);
    expect(await finish(next, external, "accepted", { id: nextId })).toBe(true);
    await held(await store(owner, custom, accepted, 5));
    const current = await store(
      owner,
      custom,
      { ...accepted, lastPublishedAt: "2026-12-29T02:30:00Z" },
      6,
    );
    expect(await live(current)).toBe(true);
  },
);
async function age() {
  await db.exec(
    `UPDATE standalone_draft_attempts SET started_at=started_at-interval '1 hour',finished_at=finished_at-interval '1 hour'`,
  );
}
type Review = {
  actor?: string;
  rev?: number;
  state?: string;
  decision?: string;
  when?: string;
  checks?: object;
  current?: Snapshot;
  hash?: string;
  attempt?: string;
};
async function review(s: Snapshot, o: Review = {}) {
  const decision = o.decision ?? "verified_absent";
  const [result] = await select(
    `SELECT review_standalone_draft($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,
 coalesce($11::timestamptz,clock_timestamp()),$12) AS ok`,
    [
      owner,
      o.actor ?? owner,
      s.projectId,
      s.assetId,
      o.attempt ?? id,
      o.hash ?? s.version.hash,
      o.rev ?? 1,
      o.state ?? "reserved",
      decision,
      randomUUID(),
      o.when ?? null,
      {
        connectorHistoryChecked: true,
        destinationChecked: true,
        requestsDrained: true,
        originalTargetChecked: true,
        versionChecked: true,
        workspaceBinding: (o.current ?? s).destination.binding,
        destinationResult: decision === "verified_absent" ? "no_effect" : "draft_matches",
        ...o.checks,
      },
    ],
  );
  return result.ok;
}
async function reapprove(s: Snapshot, rev: number) {
  // PGlite can reuse the preceding timestamp at millisecond resolution.
  await new Promise((resolve) => setTimeout(resolve, 5));
  await select("SELECT set_publication_approval($1,$2,$3,$4,$5,true)", [
    owner,
    s.projectId,
    s.assetId,
    rev,
    s.version.hash,
  ]);
}
it("rejects premature, stale, unverified or mismatched absence reviews", async () => {
  const s = await admit();
  expect(await review(s)).toBe(false);
  await age();
  for (const bad of [
    { actor: other },
    { rev: 2 },
    { hash: "f".repeat(64) },
    { state: "unknown" },
    { decision: "verified_draft" },
    { attempt: randomUUID() },
    { when: "2001-01-01T12:00:00Z" },
    { when: "2100-01-01T12:00:00Z" },
    { checks: { requestsDrained: false } },
    { checks: { workspaceBinding: {} } },
    { checks: { destinationResult: "draft_matches" } },
    { checks: { extra: "unexpected" } },
  ]) {
    expect(await review(s, bad)).toBe(false);
  }
  await expect(enqueue(s)).rejects.toThrow("standalone_draft_held");
  await schedule("failed");
  expect(await review(s)).toBe(false);
  expect(await count("standalone_draft_reviews")).toBe(0);
  await held(s);
});
it("keeps an aged reservation held until an owner attests absence and approves again", async () => {
  const s = await admit();
  await age();
  expect(await review(s)).toBe(true);
  expect(await review(s)).toBe(false);
  expect(await finish(s)).toBe(false);
  expect(await count("standalone_draft_reviews")).toBe(1);
  expect(await count("scheduled_publishes")).toBe(0);
  expect(await reserve(s, { id: randomUUID() })).toBe(false);
  await held(s);
  await reapprove(s, 1);
  expect(await reserve(s)).toBe(false);
  expect(await reserve(s, { id: randomUUID() })).toBe(true);
});
it("holds a verified unknown draft until the owner approves its precise saved binding", async () => {
  const s = await admit();
  expect(await finish(s, null, "unknown")).toBe(true);
  await age();
  const current = await store(owner, project, savedWp, 2);
  const options = { state: "unknown", rev: 2, current, decision: "verified_draft" };
  expect(await review(s, { ...options, decision: "verified_absent" })).toBe(false);
  expect(await review(s, { ...options, current: s })).toBe(false);
  expect(await review(s, options)).toBe(true);
  expect(await review(s, options)).toBe(false);
  await held(current);
  await held(
    await store(owner, project, { ...savedWp, wordpressPostId: 72, publishExternalId: "72" }, 3),
  );
  await held(await store(owner, cms[0].different, savedWp, 4));
  const matched = await store(owner, project, savedWp, 5);
  await reapprove(matched, 5);
  expect(await live(matched)).toBe(true);
});
it("does not let an absence review erase an accepted connector receipt", async () => {
  const s = await admit();
  expect(await finish(s)).toBe(true);
  await age();
  expect(await review(s, { state: "accepted" })).toBe(false);
  await held(s);
});
it("continues to allow a correctly bound update once a draft has gone live", async () => {
  const s = await admit();
  expect(await finish(s)).toBe(true);
  const saved = await store(owner, project, savedWp, 2);
  const attempt = randomUUID();
  expect(await live(saved, attempt)).toBe(true);
  await liveOutcome(attempt, "published");
  const edited: ContentAsset = {
    ...savedWp,
    markdown: "New approved body",
    livePublishStatus: "published",
    livePublishedAt: stamp,
    liveUrl: "https://site.invalid/blog/one",
  };
  const current = await store(owner, project, edited, 3);
  expect(await live(current)).toBe(true);
  expect(await count("publication_evidence")).toBe(2);
});
it("waits after an uncertain completion even when its original reservation was old", async () => {
  const s = await admit();
  await age();
  expect(await finish(s, null, "unknown")).toBe(true);
  expect(await review(s, { state: "unknown" })).toBe(false);
  expect(await count("standalone_draft_reviews")).toBe(0);
  await held(s);
});
it("never stores the custom endpoint, opaque receipt, or editorial content in the reservation", async () => {
  const s = await admit(custom);
  const external = "opaque-fixture-object";
  expect(await finish(s, external)).toBe(true);
  const row = (
    await db.query<{ data: Record<string, unknown> }>(
      "SELECT to_jsonb(a) AS data FROM standalone_draft_attempts a",
    )
  ).rows[0].data;
  expect(row).toMatchObject({
    state: "accepted",
    target_hash: s.destination.binding.targetHash,
    receipt_hash: expect.stringMatching(/^[0-9a-f]{64}$/),
  });
  for (const value of [external, "site.invalid", asset.markdown])
    expect(JSON.stringify(row)).not.toContain(value);
});
it("refuses to attest an id-less custom draft after an ambiguous outcome", async () => {
  const s = await admit(custom);
  expect(await finish(s, null, "unknown")).toBe(true);
  await age();
  const current = await store(
    owner,
    custom,
    {
      ...asset,
      publishPlatform: "custom",
      publishStatus: "sent",
      lastPublishedAt: stamp,
      publishedDraftUrl: "https://site.invalid/draft/71",
    },
    2,
  );
  expect(await review(s, { state: "unknown", rev: 2, current, decision: "verified_draft" })).toBe(
    false,
  );
  await held(current);
});
it("keeps the hold if receipt persistence fails after the delivery", async () => {
  const s = await admit();
  await expect(
    db.transaction(async (tx) => {
      await tx.exec("SET LOCAL ROLE service_role");
      const result = await tx.query<{ ok: boolean }>(
        "SELECT finish_standalone_draft($1,$2,$3,$4,$5,'accepted','71') AS ok",
        args(s, {}),
      );
      expect(result.rows[0].ok).toBe(true);
      throw Error("fixture_rollback");
    }),
  ).rejects.toThrow("fixture_rollback");
  expect(await reserve(s, { id: randomUUID() })).toBe(false);
  await held(s);
  // Record the original response without dispatching again.
  expect(await finish(s)).toBe(true);
  expect(await live(await store(owner, project, savedWp, 2))).toBe(true);
});
it("preserves the owner's hold if a project is removed and the asset moves", async () => {
  const s = await admit();
  expect(await finish(s, null, "unknown")).toBe(true);
  await db.query(
    "DELETE FROM workspace_entities WHERE user_id=$1 AND collection='projects' AND entity_id='p'",
    [owner],
  );
  const moved = await store(owner, { ...project, id: "q" }, { ...asset, projectId: "q" }, 2);
  expect(await reserve(moved, { id: randomUUID(), rev: 2 })).toBe(false);
  await held(moved);
});
it("keeps a custom restage bound to its previous external ID", async () => {
  const s = await store(owner, custom, {
    ...asset,
    publishStatus: "sent",
    publishPlatform: "custom",
    publishExternalId: "old",
    lastPublishedAt: stamp,
  });
  expect(await reserve(s)).toBe(true);
  expect(await finish(s, "new")).toBe(false);
  expect(await finish(s, "")).toBe(false);
  await held(s);
  expect(await finish(s, "old")).toBe(true);
});
it("holds incomplete rejection history even when the earlier RPC accepted the object", async () => {
  const s = await store(owner);
  const attempt = randomUUID();
  expect(await live(s, attempt)).toBe(true);
  const [result] = await select(
    "SELECT finish_publication_evidence($1,'p',$2,'rejected','{}'::jsonb) AS ok",
    [owner, attempt],
  );
  expect(result.ok).toBe(true);
  expect(await reserve(s)).toBe(false);
});

// Use the real revision-locked scheduler. A raw insert without its transaction-local
// approval is converted to review_required by the existing approval trigger.
async function enqueue(s: Snapshot, rev = 1, user = owner) {
  const [result] = await select(
    "SELECT schedule_approved_publication($1,$2,$3,$4,$5,clock_timestamp()+interval '1 hour') AS job",
    [user, s.projectId, s.assetId, rev, s.version.hash],
  );
  return result.job as { id: string; status: string };
}
async function claim() {
  await db.exec(
    "UPDATE scheduled_publishes SET publish_at=clock_timestamp()-interval '1 minute' WHERE status='pending'",
  );
  return select("SELECT asset_id,status,attempts FROM claim_scheduled_publishes()", []);
}
it("blocks new pending and publishing writes until the draft is saved at the right destination", async () => {
  const s = await admit();
  await expect(enqueue(s)).rejects.toThrow("standalone_draft_held");
  await expect(schedule("publishing")).rejects.toThrow("standalone_draft_held");
  expect(await finish(s)).toBe(true);
  await expect(enqueue(s)).rejects.toThrow("standalone_draft_held");
  const otherSite = await store(owner, cms[0].different, savedWp, 2);
  await expect(enqueue(otherSite, 2)).rejects.toThrow("standalone_draft_held");
  expect(await count("scheduled_publishes")).toBe(0);
  const saved = await store(owner, project, savedWp, 3);
  expect(await enqueue(saved, 3)).toMatchObject({ status: "pending" });
  expect(await claim()).toEqual([{ asset_id: "a", status: "publishing", attempts: 1 }]);
});
it("preserves cancellations while blocking attempts to reactivate a held row", async () => {
  const s = await admit();
  expect(await finish(s, null, "unknown")).toBe(true);
  await schedule("cancelled");
  const original = (await db.query<{ id: string }>("SELECT id FROM scheduled_publishes")).rows[0]
    .id;
  await expect(
    db.query("UPDATE scheduled_publishes SET status='publishing' WHERE id=$1", [original]),
  ).rejects.toThrow("standalone_draft_held");
  await expect(
    db.transaction(async (tx) => {
      await tx.query("SELECT set_config('milo.approved_queue_id',$1,true)", [original]);
      await tx.query("UPDATE scheduled_publishes SET status='pending' WHERE id=$1", [original]);
    }),
  ).rejects.toThrow("standalone_draft_held");
  expect((await db.query("SELECT id,status FROM scheduled_publishes")).rows).toEqual([
    { id: original, status: "cancelled" },
  ]);
});
it("rejects reassignment onto a held asset even without a status change", async () => {
  await admit();
  const separate = await store(owner, project, { ...asset, id: "b" });
  const queued = await enqueue(separate);
  await expect(
    db.query("UPDATE scheduled_publishes SET asset_id='a' WHERE id=$1", [queued.id]),
  ).rejects.toThrow("standalone_draft_held");
  expect(await claim()).toEqual([{ asset_id: "b", status: "publishing", attempts: 1 }]);
  await expect(
    db.query("UPDATE scheduled_publishes SET asset_id='a' WHERE id=$1", [queued.id]),
  ).rejects.toThrow("standalone_draft_held");
  await db.query("UPDATE scheduled_publishes SET status='cancelled',asset_id='a' WHERE id=$1", [
    queued.id,
  ]);
  expect((await db.query("SELECT asset_id,status FROM scheduled_publishes")).rows).toEqual([
    { asset_id: "a", status: "cancelled" },
  ]);
});
it("does not interfere with other owners or queues without a workspace", async () => {
  await admit();
  const otherSnapshot = await store(other);
  const queued = await enqueue(otherSnapshot, 1, other);
  await expect(
    db.query("UPDATE scheduled_publishes SET user_id=$1 WHERE id=$2", [owner, queued.id]),
  ).rejects.toThrow("standalone_draft_held");
  expect(await claim()).toEqual([{ asset_id: "a", status: "publishing", attempts: 1 }]);
  await schedule("publishing", randomUUID(), "other", "z");
  expect(await count("scheduled_publishes")).toBe(2);
});
it("rolls back a legacy unapproved booking and its review-required workspace edits", async () => {
  const s = await admit();
  // Without a transaction-local queue grant the original trigger would hold
  // the row and mark the content review_required. Neither write may survive.
  await expect(schedule("pending")).rejects.toThrow("standalone_draft_held");
  expect(await count("scheduled_publishes")).toBe(0);
  const current = await db.query(
    "SELECT m.rev::int AS rev, e.data FROM workspace_entities e JOIN workspace_meta m USING(user_id) WHERE e.user_id=$1 AND e.collection='content' AND e.entity_id='a'",
    [owner],
  );
  expect(current.rows).toEqual([{ rev: 1, data: asset }]);
  await held(s);
});
it("allows an existing claim after changes but refuses evidence against a mismatched draft", async () => {
  const s = await admit();
  expect(await finish(s)).toBe(true);
  const saved = await store(owner, project, savedWp, 2);
  expect(await enqueue(saved, 2)).toMatchObject({ status: "pending" });
  const edited = await store(
    owner,
    project,
    { ...savedWp, wordpressPostId: 72, publishExternalId: "72" },
    3,
  );
  expect(await claim()).toEqual([{ asset_id: "a", status: "publishing", attempts: 1 }]);
  await held(edited);
});

async function removeProject(user = owner) {
  await db.query(
    "DELETE FROM workspace_entities WHERE user_id=$1 AND collection='projects' AND entity_id='p'",
    [user],
  );
}
it.each(["started", "unknown", "published", "rejected-with-id"])(
  "does not forget %s live sends when a project is removed and restored",
  async (outcome) => {
    const original = await store(owner);
    const attempt = randomUUID();
    expect(await live(original, attempt)).toBe(true);
    if (outcome === "rejected-with-id") await liveOutcome(attempt, "rejected", "71");
    else if (outcome !== "started") await liveOutcome(attempt, outcome);
    await removeProject();
    expect(await count("publication_evidence")).toBe(0);
    const markers = await db.query("SELECT * FROM public.retired_publication_assets");
    expect(markers.rows).toEqual([
      { user_id: owner, asset_hash: expect.stringMatching(/^[0-9a-f]{64}$/) },
    ]);
    const restored = await store(owner);
    expect(await reserve(restored)).toBe(false);
    await held(restored);
    await expect(enqueue(restored)).rejects.toThrow("standalone_draft_held");
    const differentOwner = await store(other);
    expect(await reserve(differentOwner, { user: other })).toBe(true);
    const newArticle = await store(owner, project, { ...asset, id: "fresh" });
    expect(await reserve(newArticle)).toBe(true);
  },
);
it("does not unnecessarily retire an article after a confirmed empty rejection", async () => {
  const s = await store(owner);
  const attempt = randomUUID();
  expect(await live(s, attempt)).toBe(true);
  await liveOutcome(attempt, "rejected");
  await removeProject();
  expect((await db.query("SELECT * FROM retired_publication_assets")).rows).toHaveLength(0);
  expect(await reserve(await store(owner))).toBe(true);
});
it("a rolled back project removal neither erases live evidence nor retires the article", async () => {
  const s = await store(owner);
  expect(await live(s)).toBe(true);
  await db.exec("BEGIN");
  try {
    await removeProject();
    expect((await db.query("SELECT * FROM retired_publication_assets")).rows).toHaveLength(1);
  } finally {
    await db.exec("ROLLBACK");
  }
  expect((await db.query("SELECT * FROM retired_publication_assets")).rows).toHaveLength(0);
  expect(await count("publication_evidence")).toBe(1);
  expect(await reserve(s)).toBe(false);
});
it("removes private reservations and restoration markers with their account", async () => {
  const u = randomUUID();
  await db.query("INSERT INTO auth.users(id) VALUES ($1)", [u]);
  await db.query("INSERT INTO workspace_meta(user_id) VALUES ($1)", [u]);
  const s = await store(u);
  expect(await live(s, randomUUID(), u)).toBe(true);
  await removeProject(u);
  const a = await store(u, project, { ...asset, id: "other" });
  expect(await reserve(a, { user: u })).toBe(true);
  expect((await db.query("SELECT * FROM retired_publication_assets")).rows).toHaveLength(1);
  await db.query("DELETE FROM auth.users WHERE id=$1", [u]);
  expect((await db.query("SELECT * FROM retired_publication_assets")).rows).toHaveLength(0);
  expect(await count("standalone_draft_attempts")).toBe(0);
});
it.each(["7", "90071992547409931234"])(
  "binds Setup blog %s to its exact Shopify GID without altering stored approval inputs",
  async (blog) => {
    const site = { ...shop, shopify: { ...shop.shopify, defaultBlogId: blog } } as Project;
    const s = await admit(site);
    expect(await finish(s, cms[1].receipt)).toBe(true);
    const posted: ContentAsset = {
      ...asset,
      ...cms[1].saved,
      publishStatus: "sent",
      publishPlatform: "shopify",
      lastPublishedAt: stamp,
      shopifyBlogId: blog,
      shopifyBlogGid: "gid://shopify/Blog/" + blog,
    };
    const wrong = await store(
      owner,
      site,
      { ...posted, shopifyBlogGid: "gid://shopify/Blog/" + blog + "1" },
      2,
    );
    await held(wrong);
    const current = await store(owner, site, posted, 3);
    expect(current.destination.binding.targetHash).not.toBe(s.destination.binding.targetHash);
    expect(await live(current)).toBe(true);
  },
);
