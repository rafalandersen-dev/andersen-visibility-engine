import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { beforeAll, beforeEach, afterAll, describe, it, expect } from "vitest";
import { capturePublicationSnapshot } from "./publication-evidence";
import type { ContentAsset, Project } from "./types";

let db: PGlite;
const user = "00000000-0000-4000-8000-000000000001";
const other = "00000000-0000-4000-8000-000000000002";
const id = "00000000-0000-4000-8000-000000000003";
const next = "00000000-0000-4000-8000-000000000004";
const page = "https://example.com/blog/one";
const asset = {
  id: "a",
  projectId: "p",
  slug: "one",
  title: "One",
  markdown: "Approved text",
  status: "Approved",
} as ContentAsset;
const project = {
  id: "p",
  name: "Site",
  publishMode: "manualLive",
  connectorType: "custom",
  websiteUrl: "https://example.com",
  publishEndpoint: "https://example.com/draft",
  livePublishEndpoint: "https://example.com/live",
  wordpress: { siteUrl: "https://example.com", defaultPostType: "post" },
  shopify: { shopDomain: "site.myshopify.com", defaultBlogId: "gid://shopify/Blog/7" },
} as Project;
const saved = (a = asset, p = project) => capturePublicationSnapshot(a, p, []);
type Snapshot = Awaited<ReturnType<typeof saved>>;
const migration = (name: string) => readFileSync("supabase/migrations/" + name, "utf8");
const store = async (a = asset, p = project, u = user) => {
  await db.query(
    "INSERT INTO workspace_entities VALUES ($1,'projects',$2,$3),($1,'content',$4,$5) ON CONFLICT (user_id,collection,entity_id) DO UPDATE SET data=excluded.data",
    [u, p.id, p, a.id, a],
  );
  return saved(a, p);
};
const approve = async (s: Snapshot, u = user) => {
  // A review and reapproval can share a millisecond in PGlite. Wait for a
  // strictly newer database timestamp while exercising the real approval RPC.
  const baseline = (await db.query<{ stamp: string }>("SELECT clock_timestamp()::text AS stamp"))
    .rows[0].stamp;
  const deadline = Date.now() + 2000;
  while (
    !(
      await db.query<{ advanced: boolean }>(
        "SELECT clock_timestamp()>$1::timestamptz AS advanced",
        [baseline],
      )
    ).rows[0].advanced
  ) {
    if (Date.now() >= deadline) throw Error("PGlite clock did not advance");
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  return db.query("SELECT set_publication_approval($1,$2,$3,1,$4,true)", [
    u,
    s.projectId,
    s.assetId,
    s.version.hash,
  ]);
};
const begin = async (s: Snapshot, attempt = id, u = user) =>
  (
    await db.query<{ ok: boolean }>("SELECT begin_publication_evidence($1,$2,$3,$4,$5,$6) AS ok", [
      u,
      s.projectId,
      s.assetId,
      attempt,
      s.version.hash,
      s,
    ])
  ).rows[0].ok;
const finish = (outcome: string, attempt = id, externalId = "external-1") =>
  db.query("SELECT finish_publication_evidence($1,'p',$2,$3,$4)", [
    user,
    attempt,
    outcome,
    {
      liveUrl: outcome === "published" ? page : "",
      externalId: outcome === "published" ? externalId : "",
      publishedAt: outcome === "published" ? "2026-12-28T12:00:00Z" : null,
      verification: "connector_response_only",
    },
  ]);
const review = async (
  s: Snapshot,
  options: {
    actor?: string;
    attempt?: string;
    owner?: string;
    project?: string;
    version?: string;
    rev?: number;
    prior?: string;
    decision?: string;
    checks?: object;
    current?: Snapshot;
    when?: string;
  } = {},
) => {
  const decision = options.decision ?? "verified_absent";
  const checks = {
    connectorHistoryChecked: true,
    originalTargetChecked: true,
    destinationChecked: true,
    requestsDrained: true,
    versionChecked: true,
    workspaceBinding: (options.current ?? s).destination.binding,
    savedBodyHash: createHash("sha256")
      .update(s.destination.connector === "custom" ? s.markdown : s.html)
      .digest("hex"),
    destinationResult: decision === "verified_live" ? "body_matches" : "no_effect",
    ...options.checks,
  };
  return db.query(
    "SELECT review_publication_send($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,coalesce($11::timestamptz,clock_timestamp()),$12)",
    [
      options.owner ?? user,
      options.actor ?? user,
      options.project ?? s.projectId,
      s.assetId,
      options.attempt ?? id,
      options.version ?? s.version.hash,
      options.rev ?? 1,
      options.prior ?? "unknown",
      decision,
      randomUUID(),
      options.when ?? null,
      checks,
    ],
  );
};

beforeAll(async () => {
  db = new PGlite();
  await db.exec(`CREATE ROLE anon;CREATE ROLE authenticated;CREATE ROLE service_role;
  CREATE SCHEMA auth;CREATE TABLE auth.users(id uuid PRIMARY KEY);
  CREATE TABLE workspace_meta(user_id uuid PRIMARY KEY, rev bigint DEFAULT 1);
  CREATE TABLE workspace_entities(user_id uuid,collection text,entity_id text,data jsonb DEFAULT '{}'::jsonb,PRIMARY KEY(user_id,collection,entity_id));
  CREATE TABLE weekly_preparation_stages(user_id uuid,project_id text,publish_at timestamptz,stage text,output_id uuid,request_id uuid,input_hash text,state text);`);
  await db.query("INSERT INTO auth.users VALUES($1),($2)", [user, other]);
  await db.query("INSERT INTO workspace_meta(user_id) VALUES($1),($2)", [user, other]);
  // Use the real queue and reaper without pg_cron, extensions, vault or external calls.
  const queue = migration("20260719120000_scheduled_publishes.sql");
  await db.exec(
    queue.slice(queue.indexOf("-- 1. The queue."), queue.indexOf("-- 3. Cron shared secret")),
  );
  for (const name of [
    "20260909200000_project_knowledge.sql",
    "20260910170000_publication_approval.sql",
    "20260910200000_publication_evidence.sql",
    "20261228160000_publication_send_holds.sql",
  ])
    await db.exec(migration(name));
}, 30000);
beforeEach(async () => {
  await db.exec(
    "RESET ROLE;TRUNCATE workspace_entities,scheduled_publishes CASCADE;UPDATE workspace_meta SET rev=1;",
  );
});
afterAll(async () => {
  await db?.close();
});

describe("durable live send admission", () => {
  it("admits one fresh UUID, blocks overlapping sends and still allows other projects and owners", async () => {
    const s = await store();
    const foreign = await store(asset, project, other);
    const separate = await store({ ...asset, id: "b", projectId: "q" }, { ...project, id: "q" });
    await approve(s);
    await approve(foreign, other);
    await approve(separate);
    await db.exec("SET ROLE service_role");
    // PGlite serializes statements. The production lock and primary key remain the concurrency boundary.
    expect((await Promise.all([begin(s), begin(s, next)])).sort()).toEqual([false, true]);
    expect(await begin(foreign, id, other)).toBe(true);
    expect(await begin(separate, id)).toBe(true);
    await db.exec("RESET ROLE");
    expect((await db.query("select * from publication_send_holds")).rows).toHaveLength(3);
  });
  it("keeps the existing approval and one-attempt contracts", async () => {
    const s = await store();
    await expect(begin(s)).rejects.toThrow("not_approved");
    await approve(s);
    await expect(begin({ ...s, version: { ...s.version, hash: "b".repeat(64) } })).rejects.toThrow(
      "not_approved",
    );
    expect(await begin({ ...s, slug: "other" })).toBe(false);
    expect(await begin({ ...s, destination: { ...s.destination, connector: "shopify" } })).toBe(
      false,
    );
    expect(await begin(s)).toBe(true);
    await expect(begin(s)).rejects.toThrow("attempt_exists");
    await finish("rejected");
    expect(await begin(s, next)).toBe(true);
    await finish("rejected");
    expect(await begin(s, randomUUID())).toBe(false);
  });
  it("blocks an unresolved send across version changes and workspace replacements", async () => {
    const s = await store();
    await approve(s);
    await begin(s);
    await finish("unknown");
    const changed = await store({ ...asset, title: "Edited" });
    await approve(changed);
    expect(await begin(changed, next)).toBe(false);
    await db.exec("delete from workspace_entities where collection='content'");
    await store();
    await approve(s);
    expect(await begin(s, next)).toBe(false);
  });
  it.each([
    ["wordpress", "32", { wordpressPostId: 32 }, { wordpressPostId: 33 }],
    [
      "shopify",
      "9",
      { shopifyArticleGid: "gid://shopify/Article/9" },
      { shopifyArticleGid: "gid://shopify/Article/8" },
    ],
    [
      "shopify",
      "gid://shopify/Article/9",
      { shopifyArticleGid: "gid://shopify/Article/9" },
      { shopifyArticleGid: "gid://shopify/Article/8" },
    ],
    ["custom", "a1", { publishExternalId: "a1" }, { publishExternalId: "a2" }],
    ["custom", "", { liveUrl: page }, { liveUrl: "https://example.com/another" }],
  ] as const)(
    "waits for the matching %s object after success (%s)",
    async (connectorType, externalId, right, wrong) => {
      const dest = { ...project, connectorType };
      const s = await store(asset, dest);
      await approve(s);
      expect(await begin(s)).toBe(true);
      await finish("published", id, externalId);
      expect(await begin(s, next)).toBe(false); // success but no workspace record
      const state = { ...asset, livePublishStatus: "published" as const, liveUrl: page };
      const bad = await store({ ...state, ...wrong }, dest);
      await approve(bad);
      expect(await begin(bad, next)).toBe(false);
      const good = await store({ ...state, ...right }, dest);
      await approve(s);
      expect(await begin(s, next)).toBe(false); // stale pre-attachment call
      const moved = await store(
        { ...state, ...right },
        {
          ...dest,
          wordpress: { siteUrl: "https://other.invalid" },
          shopify: { shopDomain: "other.myshopify.com" },
          livePublishEndpoint: "https://other.invalid/live",
        },
      );
      await approve(moved);
      expect(await begin(moved, next)).toBe(false);
      await store({ ...state, ...right }, dest);
      await approve(good);
      expect(await begin(good, next)).toBe(true);
    },
  );
});

describe("human recovery and immutable review", () => {
  it("allows an exact saved update after a rejected edit without permitting a fresh CREATE", async () => {
    const dest = { ...project, connectorType: "wordpress" as const };
    const s = await store(asset, dest);
    await approve(s);
    await begin(s);
    await finish("published", id, "45");
    const attached = {
      ...asset,
      livePublishStatus: "published" as const,
      wordpressPostId: 45,
      liveUrl: page,
    };
    const live = await store(attached, dest);
    await approve(live);
    expect(await begin(live, next)).toBe(true);
    await finish("rejected", next);
    const missing = await store(
      { ...attached, wordpressPostId: undefined, livePublishStatus: "failed" },
      dest,
    );
    await approve(missing);
    expect(await begin(missing, randomUUID())).toBe(false);
    const retry = await store({ ...attached, livePublishStatus: "failed" }, dest);
    await approve(retry);
    expect(await begin(retry, randomUUID())).toBe(true);
  });
  it("blocks confirmation against a changed provider even if the CMS ID matches", async () => {
    const dest = { ...project, connectorType: "wordpress" as const };
    const s = await store(asset, dest);
    await approve(s);
    await begin(s);
    await finish("unknown");
    const object = {
      ...asset,
      livePublishStatus: "failed" as const,
      wordpressPostId: 45,
      liveUrl: page,
    };
    const moved = await store(object, { ...dest, wordpress: { siteUrl: "https://other.invalid" } });
    await expect(review(s, { decision: "verified_live", current: moved })).rejects.toThrow(
      "identity_unconfirmed",
    );
    const restored = await store(object, dest);
    await review(s, { decision: "verified_live", current: restored });
    await approve(restored);
    expect(await begin(restored, next)).toBe(true);
  });
  it("does not retarget a custom receipt lacking an external ID by changing its slug", async () => {
    const s = await store();
    await approve(s);
    await begin(s);
    await finish("published", id, "");
    const changed = await store({
      ...asset,
      livePublishStatus: "published",
      liveUrl: page,
      slug: "other",
    });
    await approve(changed);
    expect(await begin(changed, next)).toBe(false);
  });

  it("refuses an approval stamped at exactly the review time", async () => {
    const s = await store();
    await approve(s);
    await begin(s);
    await finish("unknown");
    await review(s);
    await db.exec(
      "UPDATE publication_approvals SET updated_at=(SELECT recorded_at FROM publication_send_reviews)",
    );
    expect(await begin(s, next)).toBe(false);
    await approve(s);
    expect(await begin(s, next)).toBe(true);
  });

  it("allows a reviewed no-effect attempt only after a new exact approval", async () => {
    const s = await store();
    await approve(s);
    await begin(s);
    await finish("unknown");
    await db.exec("SET ROLE service_role");
    await review(s);
    expect(await begin(s, next)).toBe(false);
    await expect(review(s)).rejects.toThrow("duplicate key");
    await approve(s);
    expect(await begin(s, next)).toBe(true);
    await db.exec("RESET ROLE");
    expect(
      (await db.query("SELECT prior_outcome,decision FROM publication_send_reviews")).rows,
    ).toEqual([{ prior_outcome: "unknown", decision: "verified_absent" }]);
    expect(
      (await db.query("SELECT outcome FROM publication_evidence WHERE id=$1", [id])).rows,
    ).toEqual([{ outcome: "unknown" }]);
    expect((await db.query("SELECT attempt_id FROM publication_send_holds")).rows).toEqual([
      { attempt_id: next },
    ]);
  });
  it("requires a repaired live identity before accepting verified delivery", async () => {
    const dest = { ...project, connectorType: "wordpress" as const };
    const s = await store(asset, dest);
    await approve(s);
    await begin(s);
    await finish("unknown");
    await expect(review(s, { decision: "verified_live" })).rejects.toThrow("identity_unconfirmed");
    const repaired = await store(
      { ...asset, livePublishStatus: "published", liveUrl: page, wordpressPostId: 23 },
      dest,
    );
    await expect(review(s, { decision: "verified_live" })).rejects.toThrow(
      "invalid_publication_verification",
    );
    await review(s, { decision: "verified_live", current: repaired });
    await approve(repaired);
    expect(await begin(repaired, next)).toBe(true);
    await finish("rejected", next);
    await store(asset, dest);
    await approve(s);
    expect(await begin(s, randomUUID())).toBe(false);
  });
  it("leaves a reaped send held and refuses a late finish after review", async () => {
    const s = await store();
    await approve(s);
    await begin(s);
    await expect(review(s, { prior: "started" })).rejects.toThrow("in_flight");
    await db.exec("UPDATE publication_evidence SET started_at=now()-interval '30 minutes'");
    await db.query(
      "INSERT INTO scheduled_publishes (user_id,project_id,asset_id,publish_at,claimed_at,status) VALUES ($1,'p','a',now(),now()-interval '30 minutes','publishing')",
      [user],
    );
    await expect(review(s, { prior: "started" })).rejects.toThrow("in_flight");
    const reaped = await db.query("SELECT * FROM reap_stale_scheduled_publishes()");
    expect(reaped.rows).toHaveLength(1);
    expect(await begin(s, next)).toBe(false);
    await review(s, { prior: "started" });
    await approve(s);
    expect(await begin(s, next)).toBe(true);
    await expect(finish("published")).rejects.toThrow("publication_outcome_reviewed");
    expect(await begin(s, randomUUID())).toBe(false);
  });
  it("keeps all historical unresolved attempts reviewable without rewriting snapshots", async () => {
    const s = await store();
    await approve(s);
    const legacy = {
      ...s,
      destination: { connector: "custom", websiteUrl: "https://example.com/", type: "blogPost" },
    };
    for (const attempt of [id, next])
      await db.query(
        "INSERT INTO publication_evidence(user_id,project_id,asset_id,id,version_hash,snapshot,outcome,finished_at) VALUES($1,'p','a',$2,$3,$4,'unknown',now())",
        [user, attempt, s.version.hash, legacy],
      );
    expect(await begin(s, randomUUID())).toBe(false);
    await review(s);
    await approve(s);
    expect(await begin(s, randomUUID())).toBe(false);
    await review(s, { attempt: next });
    await approve(s);
    expect(await begin(s, randomUUID())).toBe(true);
    const frozen = (
      await db.query("SELECT read_publication_snapshot($1,'p',$2) AS snapshot", [user, id])
    ).rows[0];
    expect(frozen).toEqual({ snapshot: JSON.parse(JSON.stringify(legacy)) });
  });
  it.each([
    ["wordpress", "45", { wordpressPostId: 45 }],
    ["shopify", "45", { shopifyArticleGid: "gid://shopify/Article/45" }],
    ["shopify", "gid://shopify/Article/45", { shopifyArticleGid: "gid://shopify/Article/45" }],
  ] as const)(
    "requires owner review when the legacy %s receipt cannot identify the original CMS (%s)",
    async (connectorType, externalId, key) => {
      const dest = { ...project, connectorType };
      const original = await saved(asset, dest);
      const legacy = {
        ...original,
        destination: {
          connector: connectorType,
          websiteUrl: "https://example.com/",
          type: "blogPost",
        },
      };
      const live = { ...asset, ...key, livePublishStatus: "published" as const, liveUrl: page };
      const moved = {
        ...dest,
        wordpress: { siteUrl: "https://another.invalid" },
        shopify: { ...dest.shopify, shopDomain: "another.myshopify.com" },
      };
      const changed = await store(live, moved);
      await db.query(
        "INSERT INTO publication_evidence(user_id,project_id,asset_id,id,version_hash,snapshot,outcome,outcome_data,finished_at) VALUES($1,'p','a',$2,$3,$4,'published',$5,now())",
        [user, id, original.version.hash, legacy, { liveUrl: page, externalId }],
      );
      await approve(changed);
      expect(await begin(changed, next)).toBe(false);
      const restored = await store(live, dest);
      await approve(restored);
      expect(await begin(restored, next)).toBe(false);
      await review(original, { prior: "published", decision: "verified_live", current: restored });
      expect(await begin(restored, next)).toBe(false);
      await approve(restored);
      expect(await begin(restored, next)).toBe(true);
      await finish("rejected", next);
      await store(live, moved);
      await approve(changed);
      expect(await begin(changed, randomUUID())).toBe(false);
    },
  );

  it.each(["wordpress", "shopify"] as const)(
    "prevents a %s update becoming a create without historical evidence",
    async (connectorType) => {
      const dest = { ...project, connectorType };
      const keyed = {
        ...asset,
        ...(connectorType === "wordpress"
          ? { wordpressPostId: 45 }
          : { shopifyArticleGid: "gid://shopify/Article/45" }),
      };
      const previous = await store(keyed, dest);
      await approve(previous);
      await store(asset, dest);
      expect(await begin(previous)).toBe(false);
      for (const stale of [
        { livePublishStatus: "published" as const },
        { livePublishStatus: "failed" as const },
        { liveUrl: page },
        { republishTargetUrl: page },
        { publishedDraftUrl: page },
        { publishExternalId: "45" },
        { shopifyArticleId: "45" },
        { publishStatus: "sent" as const },
        {
          scheduledPublishedUpdate: {
            queueId: "q",
            versionHash: previous.version.hash,
            identity: "45",
          },
        },
      ]) {
        const lost = await store({ ...asset, ...stale }, dest);
        await approve(lost);
        expect(await begin(lost)).toBe(false);
      }
      expect((await db.query("SELECT * FROM publication_evidence")).rows).toHaveLength(0);
      const restored = await store(
        { ...keyed, livePublishStatus: "published", liveUrl: page },
        dest,
      );
      await approve(restored);
      expect(await begin(restored)).toBe(true);
    },
  );

  it("accepts a legacy successful custom receipt only when the original website and page match", async () => {
    const s = await store({ ...asset, livePublishStatus: "published", liveUrl: page });
    await approve(s);
    const legacy = {
      ...s,
      destination: { connector: "custom", websiteUrl: "https://example.com/", type: "blogPost" },
    };
    await db.query(
      "INSERT INTO publication_evidence(user_id,project_id,asset_id,id,version_hash,snapshot,outcome,outcome_data,finished_at) VALUES($1,'p','a',$2,$3,$4,'published',$5,now())",
      [user, id, s.version.hash, legacy, { liveUrl: page }],
    );
    expect(await begin(s, next)).toBe(true);
  });
  it("refuses stale or incomplete review evidence and prevents direct writes", async () => {
    const s = await store();
    await approve(s);
    await begin(s);
    await finish("unknown");
    for (const bad of [
      { actor: other },
      { project: "q" },
      { attempt: next },
      { version: "c".repeat(64) },
      { rev: 3 },
      { prior: "published" },
      { when: "2000-01-01T00:00:00Z" },
      { when: "2099-01-01T00:00:00Z" },
      { checks: { requestsDrained: false } },
      { checks: { extra: "private details" } },
      { checks: { versionChecked: null } },
      { checks: { savedBodyHash: "invalid" } },
    ])
      await expect(review(s, bad)).rejects.toThrow();
    for (const role of ["anon", "authenticated", "service_role"]) {
      await db.exec("SET ROLE " + role);
      for (const table of ["publication_send_holds", "publication_send_reviews"]) {
        await expect(db.query("SELECT * FROM " + table)).rejects.toThrow("permission denied");
        await expect(db.query("DELETE FROM " + table)).rejects.toThrow("permission denied");
        await expect(db.query("UPDATE " + table + " SET asset_id='x'")).rejects.toThrow(
          "permission denied",
        );
      }
      if (role !== "service_role") await expect(review(s)).rejects.toThrow("permission denied");
      await db.exec("RESET ROLE");
    }
    expect(await begin(s, next)).toBe(false);
  });
});

describe("owner-reviewed first publication after a failed click without evidence", () => {
  const failedAt = "2020-01-01T10:00:00.000Z";
  const failed = {
    ...asset,
    livePublishStatus: "failed" as const,
    livePublishedAt: failedAt,
    livePublishError: "synthetic error",
  };
  const wp = { ...project, connectorType: "wordpress" as const };
  const attest = (
    s: Snapshot,
    options: {
      owner?: string;
      actor?: string;
      project?: string;
      asset?: string;
      stamp?: string;
      rev?: number;
      proof?: object;
      checkedAt?: string;
      reviewId?: string;
    } = {},
  ) =>
    db.query(
      "SELECT review_publication_absence($1,$2,$3,$4,$5,$6,$7,$8,coalesce($9::timestamptz,clock_timestamp()),$10)",
      [
        options.owner ?? user,
        options.actor ?? user,
        options.project ?? s.projectId,
        options.asset ?? s.assetId,
        s.version.hash,
        options.rev ?? 1,
        options.stamp ?? failedAt,
        options.reviewId ?? randomUUID(),
        options.checkedAt ?? null,
        {
          connectorHistoryChecked: true,
          originalTargetChecked: true,
          requestsDrained: true,
          versionChecked: true,
          workspaceBinding: s.destination.binding,
          destinationResult: "no_draft_or_live_object",
          ...options.proof,
        },
      ],
    );

  it.each(["wordpress", "shopify"] as const)(
    "requires verified absence and a fresh approval for one %s first send",
    async (connectorType) => {
      const s = await store(failed, { ...project, connectorType });
      await approve(s);
      expect(await begin(s)).toBe(false);
      await db.exec("SET ROLE service_role");
      await attest(s);
      await expect(begin(s)).rejects.toThrow("not_approved");
      await db.exec("RESET ROLE");
      expect(
        (
          await db.query(
            "SELECT data->>'livePublishedAt' AS stamp FROM workspace_entities WHERE collection='content'",
          )
        ).rows,
      ).toEqual([{ stamp: failedAt }]);
      expect((await db.query("SELECT * FROM scheduled_publishes")).rows).toHaveLength(0);
      expect((await db.query("SELECT * FROM publication_evidence")).rows).toHaveLength(0);
      // Team review must not refresh an existing owner grant across the hold.
      expect((await db.query("SELECT approved FROM publication_approvals")).rows).toEqual([
        { approved: false },
      ]);
      await approve(s);
      await db.exec(
        "UPDATE publication_approvals SET updated_at=(SELECT recorded_at FROM publication_absence_reviews)",
      );
      expect(await begin(s)).toBe(false);
      await approve(s);
      expect(await begin(s)).toBe(true);
      expect(await begin(s, next)).toBe(false);
      await finish("unknown");
      await approve(s);
      await expect(attest(s)).rejects.toThrow("absence_unavailable");
      expect(await begin(s, next)).toBe(false);
    },
  );

  it("supports a new failed attempt marker without creating a live timestamp", async () => {
    const newer = { ...failed, livePublishedAt: undefined, livePublishAttemptedAt: failedAt };
    const s = await store(newer, wp);
    await attest(s);
    await approve(s);
    expect(await begin(s)).toBe(true);
    expect(
      (
        await db.query(
          "SELECT data ? 'livePublishedAt' AS stamped FROM workspace_entities WHERE collection='content'",
        )
      ).rows,
    ).toEqual([{ stamped: false }]);
  });

  it("rejects a stale failure, changed endpoint, changed version, queue or other connector identity", async () => {
    const s = await store(failed, wp);
    await attest(s);
    await approve(s);
    for (const changed of [
      { ...failed, livePublishedAt: "2020-01-01T10:00:01.000Z" },
      { ...failed, livePublishAttemptedAt: "2020-01-01T10:00:01.000Z" },
      { ...failed, livePublishError: "another error" },
      { ...failed, title: "Edited" },
      { ...failed, shopifyArticleGid: "gid://shopify/Article/8" },
      { ...failed, scheduledPublishAt: "2030-01-01T00:00:00Z" },
      asset,
    ]) {
      const changedSnapshot = await store(changed, wp);
      await approve(changedSnapshot);
      expect(await begin(changedSnapshot)).toBe(false);
    }
    const moved = await store(failed, { ...wp, wordpress: { siteUrl: "https://another.invalid" } });
    await approve(moved);
    expect(await begin(moved)).toBe(false);
    await store(failed, wp);
    await approve(s);
    await db.query(
      "INSERT INTO scheduled_publishes(user_id,project_id,asset_id,publish_at,status) VALUES($1,'p','a',now(),'pending')",
      [user],
    );
    expect(await begin(s)).toBe(false);
    await expect(attest(s)).rejects.toThrow("absence_unavailable");
    await db.exec("UPDATE scheduled_publishes SET status='publishing'");
    expect(await begin(s)).toBe(false);
    await expect(attest(s)).rejects.toThrow("absence_unavailable");
  });

  it("does not bypass surviving publication markers or receipts in another project", async () => {
    for (const hint of [
      { publishStatus: "sent" as const },
      { liveUrl: page },
      { republishTargetUrl: page },
      { publishedDraftUrl: page },
      { publishExternalId: "12" },
      { wordpressPostId: 12 },
      { shopifyArticleGid: "gid://shopify/Article/12" },
      { shopifyArticleId: "12" },
      { shopifyHandle: "one" },
      { shopifyBlogGid: "gid://shopify/Blog/1" },
      { livePublishStatus: "published" as const },
      { livePublishedAt: undefined },
    ])
      await expect(attest(await store({ ...failed, ...hint }, wp))).rejects.toThrow(
        "absence_unavailable",
      );
    const previous = await store({ ...asset, projectId: "q" }, { ...project, id: "q" });
    await approve(previous);
    await begin(previous);
    await expect(attest(await store(failed, wp))).rejects.toThrow("absence_unavailable");
  });

  it("requires the exact owner review and limits access to the trusted RPC", async () => {
    const s = await store(failed, wp);
    for (const options of [
      { actor: other },
      { actor: other, owner: other },
      { asset: "wrong" },
      { project: "q" },
      { rev: 99 },
      { stamp: "2020-01-01T10:00:00.001Z" },
      { checkedAt: "2000-01-01T00:00:00Z" },
      { proof: { originalTargetChecked: false } },
      { proof: { workspaceBinding: {} } },
      { proof: { requestsDrained: false } },
      { proof: { destinationResult: "unknown" } },
      { proof: { private: "never retain text" } },
    ])
      await expect(attest(s, options)).rejects.toThrow();
    for (const role of ["anon", "authenticated", "service_role"]) {
      await db.exec("SET ROLE " + role);
      if (role !== "service_role") await expect(attest(s)).rejects.toThrow("permission denied");
      else await attest(s);
      for (const sql of [
        "SELECT * FROM publication_absence_reviews",
        "DELETE FROM publication_absence_reviews",
        "UPDATE publication_absence_reviews SET asset_id='x'",
      ])
        await expect(db.query(sql)).rejects.toThrow("permission denied");
      await db.exec("RESET ROLE");
    }
    const rows = (await db.query("SELECT * FROM publication_absence_reviews")).rows;
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain("synthetic error");
  });

  it("does not accept a later delegated approval in place of the owner's review", async () => {
    const s = await store(failed, wp);
    await attest(s);
    await approve(s);
    await db.exec("ALTER TABLE publication_approvals ADD COLUMN delegate_actor_id uuid");
    try {
      await db.query("UPDATE publication_approvals SET delegate_actor_id=$1", [other]);
      expect(await begin(s)).toBe(false);
    } finally {
      await db.exec("ALTER TABLE publication_approvals DROP COLUMN delegate_actor_id");
    }
  });
});
