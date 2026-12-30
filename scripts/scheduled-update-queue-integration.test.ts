// Isolated application check. Real PostgreSQL functions, fake provider and workspace.
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { vi, describe, it, expect, beforeAll, beforeEach, afterEach, afterAll } from "vitest";
import type { ContentAsset, Project, ScheduledPublish } from "@/lib/types";
const h = vi.hoisted(() => ({
  db: { rpc: vi.fn(), from: vi.fn() },
  wp: vi.fn(),
  approval: vi.fn(),
  source: vi.fn(),
  read: vi.fn(),
  mutate: vi.fn(),
  net: vi.fn(),
}));
vi.mock("@/integrations/supabase/client.server", () => ({ supabaseAdmin: h.db }));
vi.mock("@/lib/workspace.server", () => ({ readWorkspaceRow: h.read, mutateWorkspace: h.mutate }));
vi.mock("@/lib/wordpress.functions", () => ({ publishWordPressLiveDirect: h.wp }));
vi.mock("@/lib/publish-secret.server", () => ({
  resolveWordPressAppPassword: async () => "fixture-only",
}));
vi.mock("@/lib/publish-targets", async (original) => ({
  ...(await original<typeof import("@/lib/publish-targets")>()),
  wpPublishArgs: (asset: ContentAsset) => ({ postId: asset.wordpressPostId }),
  isWordPress: () => true,
  isShopify: () => false,
  buildActiveInternalPaths: () => [],
}));
vi.mock("@/lib/checklist", () => ({ publishBlockers: () => [] }));
vi.mock("@/lib/publication-approval.server", () => ({ assertPublicationApproved: h.approval }));
vi.mock("@/lib/source-publication.server", () => ({ assertAssetSourcesCurrent: h.source }));
vi.mock("@/lib/publication-version", async (original) => ({
  ...(await original<typeof import("@/lib/publication-version")>()),
  publicationVersion: async () => ({ hash: "a".repeat(64) }),
}));
vi.mock("@/lib/publication-evidence.server", () => ({
  withPublicationEvidence: ({ publish }: { publish: () => unknown }) => publish(),
}));
import { PublishPreflightCapacityError } from "@/lib/publish-outcome";
import { runScheduledPublishes } from "@/lib/publish-cron.server";
import { scheduledUpdateIntent } from "@/lib/scheduled-published-updates";
import { operationalNotifications } from "@/lib/operational-notifications";
const owner = "10000000-0000-4000-8000-000000000001";
const queue = "20000000-0000-4000-8000-000000000001";
const other = "30000000-0000-4000-8000-000000000001";
const when = "2025-09-04T08:00:00.123456Z";
const site = {
  id: "p",
  businessName: "Fixture",
  name: "Fixture",
  connectorType: "wordpress",
  publishMode: "manualLive",
  websiteUrl: "https://example.invalid",
  autoScheduler: { enabled: true, mode: "auto_publish" },
} as Project;
const base = {
  id: "a",
  projectId: "p",
  title: "Fixture",
  slug: "article",
  markdown: "Synthetic article.",
  status: "Approved",
  scheduledPublishStatus: "pending",
  scheduledPublishAt: when,
} as ContentAsset;
function update(id = queue): ContentAsset {
  const item = {
    ...base,
    wordpressPostId: 77,
    publishPlatform: "wordpress",
    liveUrl: "https://example.invalid/a",
    livePublishStatus: "published",
    livePublishedAt: "2025-05-01T00:00:00Z",
  } as ContentAsset;
  return { ...item, scheduledPublishedUpdate: scheduledUpdateIntent(item, id, "a".repeat(64)) };
}
let db: PGlite;
let asset: ContentAsset;
const sql = (name: string) => readFileSync("supabase/migrations/" + name + ".sql", "utf8");
const between = (s: string, start: string, end: string) => {
  const a = s.indexOf(start),
    b = s.indexOf(end, a);
  if (a < 0 || b <= a) throw Error("SQL section changed");
  return s.slice(a, b);
};
beforeAll(async () => {
  db = new PGlite();
  const initial = sql("20260719120000_scheduled_publishes");
  const weekly = sql("20260910180000_weekly_executor");
  const fairness = sql("20260911105000_scheduled_publish_fairness");
  await db.exec(
    `
 CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
 CREATE TABLE public.publication_approvals(user_id uuid,project_id text,asset_id text,approved boolean);
 CREATE TABLE public.workspace_entities(user_id uuid,collection text,entity_id text,data jsonb);
 CREATE TABLE public.workspace_meta(user_id uuid,rev bigint);
 ` +
      between(
        initial,
        "CREATE TABLE IF NOT EXISTS public.scheduled_publishes",
        "-- 2. Atomic claim",
      ) +
      between(
        initial,
        "CREATE OR REPLACE FUNCTION public.reap_stale_scheduled_publishes",
        "-- 3. Cron",
      ) +
      between(
        weekly,
        "ALTER TABLE public.scheduled_publishes DROP CONSTRAINT",
        "-- Also cover writes",
      ) +
      fairness +
      between(
        weekly,
        "CREATE TRIGGER hold_unapproved_scheduled_publish",
        "UPDATE public.scheduled_publishes SET status='review_required'",
      ),
  );
}, 30000);
afterAll(async () => {
  await db.close();
});
async function queueItem() {
  const reply = await db.query<{ item: ScheduledPublish }>(
    `SELECT jsonb_build_object('id',id,'assetId',asset_id,'projectId',project_id,'status',status,'attempts',attempts,'publishAt',publish_at,'createdAt',created_at) item FROM scheduled_publishes`,
  );
  return reply.rows[0].item;
}
async function alerts() {
  return operationalNotifications({
    assets: [asset],
    projects: [site],
    scheduled: [await queueItem()],
    opportunities: [],
    now: new Date(),
  }).filter((e) => e.kind === "publication_failed");
}
beforeEach(async () => {
  vi.resetAllMocks();
  h.net.mockImplementation(() => {
    throw Error("offline only");
  });
  vi.stubGlobal("fetch", h.net);
  asset = update();
  await db.exec(
    "TRUNCATE scheduled_publishes,publication_approvals,workspace_entities,workspace_meta;",
  );
  await db.transaction(async (tx) => {
    await tx.query("INSERT INTO publication_approvals VALUES ($1,'p','a',true)", [owner]);
    await tx.query("SELECT set_config('milo.approved_queue_id',$1,true)", [queue]);
    await tx.query(
      "INSERT INTO scheduled_publishes(id,user_id,project_id,asset_id,publish_at) VALUES($1,$2,'p','a',$3)",
      [queue, owner, when],
    );
  });
  expect((await queueItem()).status).toBe("pending");
  h.read.mockImplementation(async (user: string) => {
    expect(user).toBe(owner);
    return {
      rev: 1,
      data: structuredClone({ content: [asset], projects: [site], opportunities: [] }),
    };
  });
  h.mutate.mockImplementation(
    async (
      user: string,
      change: (input: unknown) => { data: { content: ContentAsset[] }; result: unknown },
    ) => {
      expect(user).toBe(owner);
      const out = change(
        structuredClone({ content: [asset], projects: [site], opportunities: [] }),
      );
      asset = out.data.content[0];
      return out.result;
    },
  );
  h.db.rpc.mockImplementation(
    async (name: string, params?: { batch_size: number; max_attempts: number }) => {
      if (name === "record_cron_heartbeat") return { data: true, error: null };
      const reply =
        name === "reap_stale_scheduled_publishes"
          ? await db.query<{ item: unknown }>(
              "SELECT to_jsonb(q) item FROM reap_stale_scheduled_publishes() q",
            )
          : name === "claim_scheduled_publishes"
            ? await db.query<{ item: unknown }>(
                "SELECT to_jsonb(q) item FROM claim_scheduled_publishes($1,$2) q",
                [params!.batch_size, params!.max_attempts],
              )
            : null;
      if (!reply) throw Error("unexpected rpc");
      return { data: reply.rows.map((r) => r.item), error: null };
    },
  );
  h.db.from.mockImplementation((table: string) => ({
    update: (patch: Record<string, unknown>) => {
      const filters = new Map<string, string | number>();
      const keys = [
        "id",
        "user_id",
        "project_id",
        "asset_id",
        "publish_at",
        "status",
        "claimed_at",
        "attempts",
      ];
      const writable = [
        "status",
        "published_at",
        "last_error",
        "updated_at",
        "retry_after",
        "attempts",
        "preflight_attempts",
        "preflight_started_at",
      ];
      return {
        eq(key: string, value: string | number) {
          if (!keys.includes(key) || filters.has(key)) throw Error("unexpected queue filter");
          filters.set(key, value);
          return this;
        },
        async select(columns: string) {
          if (
            table !== "scheduled_publishes" ||
            columns !== "id,status" ||
            filters.size !== keys.length ||
            filters.get("id") !== queue ||
            filters.get("user_id") !== owner ||
            filters.get("status") !== "publishing"
          )
            throw Error("out-of-scope write");
          const cols = Object.keys(patch);
          if (cols.some((k) => !writable.includes(k))) throw Error("unexpected queue patch");
          // Bind exact claim strings from PostgreSQL, including all six
          // fractional digits. Return only rows that actually matched.
          const assignments = cols.map((k, i) => k + "=$" + (i + 1));
          const predicates = keys.map((k, i) => k + "=$" + (cols.length + i + 1));
          const result = await db.query(
            "UPDATE scheduled_publishes SET " +
              assignments.join(",") +
              " WHERE " +
              predicates.join(" AND ") +
              " RETURNING id,status",
            [...cols.map((k) => patch[k]), ...keys.map((k) => filters.get(k))],
          );
          return { data: result.rows, error: null };
        },
      };
    },
  }));
  h.wp.mockResolvedValue({
    success: true,
    liveUrl: "https://example.invalid/a",
    postId: 77,
    postType: "post",
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  expect(h.net).not.toHaveBeenCalled();
});
it("keeps SQL microseconds through claim, terminal failure and inbox, without a repeat attempt", async () => {
  h.wp.mockResolvedValueOnce({ success: false, error: "private fixture", retryable: false });
  expect(await runScheduledPublishes()).toMatchObject({ claimed: 1, failed: 1, retrying: 0 });
  expect((await queueItem()).status).toBe("failed");
  expect(asset.scheduledUpdateFailure?.queueId).toBe(queue);
  expect(await alerts()).toHaveLength(1);
  expect(JSON.stringify(await alerts())).not.toContain("private fixture");
  expect(await runScheduledPublishes()).toMatchObject({ claimed: 0 });
  expect(h.wp).toHaveBeenCalledOnce();
});
it("keeps the alert when the workspace write fails", async () => {
  h.mutate.mockRejectedValueOnce(Error("lost workspace write"));
  h.wp.mockResolvedValueOnce({ success: false, error: "private fixture", retryable: false });
  expect(await runScheduledPublishes()).toMatchObject({
    claimed: 1,
    failed: 1,
    recordingFailed: 1,
  });
  expect(await alerts()).toHaveLength(1);
  expect(asset).toEqual(update());
  expect(h.wp).toHaveBeenCalledOnce();
});
it.each(["update", "replacement", "first"] as const)(
  "parks an interrupted %s without guessing a workspace write",
  async (kind) => {
    asset = kind === "first" ? base : kind === "replacement" ? update(other) : update();
    await db.exec(
      "UPDATE scheduled_publishes SET status='publishing',claimed_at=now()-interval '16 minutes',attempts=1",
    );
    expect(await runScheduledPublishes()).toMatchObject({
      claimed: 0,
      reaped: 1,
      recordingFailed: 1,
    });
    expect((await queueItem()).status).toBe("failed");
    expect(await alerts()).toHaveLength(kind === "replacement" ? 0 : 1);
    expect(h.mutate).not.toHaveBeenCalled();
    expect(h.wp).not.toHaveBeenCalled();
  },
);
it.each(["replaced", "moved", "held", "spent"] as const)(
  "does not credit a %s update as a publication",
  async (state) => {
    if (state === "replaced") asset = update(other);
    if (state === "moved") asset.scheduledPublishAt = "2025-09-04T08:00:00.123457Z";
    if (state === "held") asset.scheduledPublishStatus = "review_required";
    if (state === "spent") {
      asset.scheduledPublishedUpdate = undefined;
      asset.scheduledPublishAt = undefined;
      asset.scheduledPublishStatus = undefined;
    }
    const before = structuredClone(asset);
    expect(await runScheduledPublishes()).toMatchObject({
      failed: 1,
      published: 0,
      recordingFailed: 1,
    });
    expect(asset).toEqual(before);
    expect(await alerts()).toHaveLength(0);
    expect((await queueItem()).status).toBe("failed");
    expect(h.wp).not.toHaveBeenCalled();
    expect(h.mutate).not.toHaveBeenCalled();
  },
);
it.each(["first", "update", "automatic"] as const)(
  "completes a current %s claim only once",
  async (kind) => {
    if (kind === "first") asset = { ...base };
    if (kind === "automatic")
      asset = {
        ...base,
        scheduledPublishAt: undefined,
        scheduledPublishStatus: undefined,
        autoSchedulerPlannedAt: when,
      };
    expect(await runScheduledPublishes()).toMatchObject({ published: 1, failed: 0 });
    expect((await queueItem()).status).toBe("published");
    expect(asset.livePublishStatus).toBe("published");
    expect(await runScheduledPublishes()).toMatchObject({ claimed: 0 });
    expect(h.approval).toHaveBeenCalledOnce();
    expect(h.source).toHaveBeenCalledOnce();
    expect(h.wp).toHaveBeenCalledOnce();
    expect(await alerts()).toHaveLength(0);
  },
);

it("respects the approval hold trigger without moving the requested date or sending", async () => {
  await db.query("INSERT INTO workspace_entities VALUES ($1,'content','a',$2::jsonb)", [
    owner,
    JSON.stringify(asset),
  ]);
  await db.query("INSERT INTO workspace_meta VALUES ($1,1)", [owner]);
  h.approval.mockRejectedValueOnce(new Error("publication_approval_required"));
  expect(await runScheduledPublishes()).toMatchObject({ published: 0, failed: 1, retrying: 0 });
  expect((await queueItem()).status).toBe("review_required");
  const held = await db.query<{ held: boolean }>(
    "SELECT data->>'scheduledPublishStatus'='review_required' AND (data->>'scheduledPublishAt')::timestamptz=$1 AS held FROM workspace_entities",
    [when],
  );
  expect(held.rows).toEqual([{ held: true }]);
  expect(await runScheduledPublishes()).toMatchObject({ claimed: 0 });
  expect(h.wp).not.toHaveBeenCalled();
  expect(h.mutate).not.toHaveBeenCalled();
});
it.each([true, false])(
  "preserves a later booking during a late connector response (success %s)",
  async (success) => {
    h.wp.mockImplementationOnce(async () => {
      asset = update(other);
      return success
        ? { success, liveUrl: "https://example.invalid/a", postId: 77 }
        : { success, error: "fixture", retryable: false };
    });
    expect(await runScheduledPublishes()).toMatchObject({
      published: success ? 1 : 0,
      failed: success ? 0 : 1,
      retrying: 0,
    });
    expect(asset).toEqual(update(other));
    expect((await queueItem()).status).toBe(success ? "published" : "failed");
    expect(await alerts()).toHaveLength(0);
    expect(await runScheduledPublishes()).toMatchObject({ claimed: 0 });
    expect(h.wp).toHaveBeenCalledOnce();
  },
);
it("reports the actual hold when approval is withdrawn during a preflight retry", async () => {
  h.source.mockImplementationOnce(async () => {
    await db.exec("UPDATE publication_approvals SET approved=false");
    throw new PublishPreflightCapacityError();
  });
  expect(await runScheduledPublishes()).toMatchObject({
    claimed: 1,
    published: 0,
    failed: 1,
    retrying: 0,
    recordingFailed: 0,
  });
  expect((await queueItem()).status).toBe("review_required");
  expect(await runScheduledPublishes()).toMatchObject({ claimed: 0 });
  expect(h.wp).not.toHaveBeenCalled();
});

it("does not overwrite a genuinely reaped claim on a late connector success", async () => {
  let reaped: unknown[] = [];
  h.wp.mockImplementationOnce(async () => {
    await db.exec("UPDATE scheduled_publishes SET claimed_at=now()-interval '16 minutes'");
    reaped = (await db.query("SELECT user_id,asset_id FROM reap_stale_scheduled_publishes()")).rows;
    return { success: true, liveUrl: "https://example.invalid/a", postId: 77 };
  });
  const result = await runScheduledPublishes();
  expect(reaped).toEqual([{ user_id: owner, asset_id: "a" }]);
  expect(result).toMatchObject({
    claimed: 1,
    published: 0,
    failed: 0,
    retrying: 0,
    recordingFailed: 1,
    heartbeatRecorded: true,
  });
  expect((await queueItem()).status).toBe("failed");
  expect(await runScheduledPublishes()).toMatchObject({ claimed: 0 });
  expect(h.wp).toHaveBeenCalledOnce();
});

it.each(["claimed_at", "publish_at", "attempts"] as const)(
  "does not credit a changed %s on a still-publishing queue row",
  async (field) => {
    h.wp.mockImplementationOnce(async () => {
      await db.exec(
        field === "attempts"
          ? "UPDATE scheduled_publishes SET attempts=attempts+1"
          : "UPDATE scheduled_publishes SET " + field + "=" + field + "+interval '1 microsecond'",
      );
      return { success: true, liveUrl: "https://example.invalid/a", postId: 77 };
    });
    expect(await runScheduledPublishes()).toMatchObject({
      published: 0,
      failed: 0,
      retrying: 0,
      recordingFailed: 1,
    });
    expect((await queueItem()).status).toBe("publishing");
    expect(h.wp).toHaveBeenCalledOnce();
  },
);

it("ignores a future queue row even after the owner opens the inbox", async () => {
  await db.exec("UPDATE scheduled_publishes SET publish_at=now()+interval '1 day'");
  expect(await runScheduledPublishes()).toMatchObject({ claimed: 0, published: 0, retrying: 0 });
  expect((await queueItem()).status).toBe("pending");
  expect(await alerts()).toHaveLength(0);
  expect(h.wp).not.toHaveBeenCalled();
  expect(h.mutate).not.toHaveBeenCalled();
});

it("uses the queue outcome time for the matching note", async () => {
  h.wp.mockResolvedValueOnce({ success: false, error: "Fixture", retryable: false });
  expect(await runScheduledPublishes()).toMatchObject({ failed: 1, recordingFailed: 0 });
  const q = await db.query<{ at: Date }>("SELECT updated_at AS at FROM scheduled_publishes");
  expect(new Date(q.rows[0].at).toISOString()).toBe(asset.updatedAt);
});
it("does not copy an old refusal to a reaped claim", async () => {
  h.wp.mockImplementationOnce(async () => {
    await db.exec("UPDATE scheduled_publishes SET claimed_at=now()-interval '16 minutes'");
    await db.query("SELECT user_id,asset_id FROM reap_stale_scheduled_publishes()");
    return { success: false, error: "Fixture", retryable: false };
  });
  expect(await runScheduledPublishes()).toMatchObject({
    failed: 0,
    published: 0,
    recordingFailed: 1,
    retrying: 0,
  });
  expect(asset).toEqual(update());
  expect(h.mutate).not.toHaveBeenCalled();
  expect(h.wp).toHaveBeenCalledOnce();
});

describe("first publication when a cancelled booking used the same instant", () => {
  // A cancellation from the previous booking may have a later recorded
  // timestamp. The active claim and the saved article must agree either way.
  for (const timing of ["earlier", "later"] as const) {
    it.each(["legacy", "bound", "stale", "different instant"] as const)(
      "uses the active claim only (cancel time " + timing + ", saved reference %s)",
      async (kind) => {
        await db.query(
          `INSERT INTO scheduled_publishes
            (id,user_id,project_id,asset_id,publish_at,status,created_at,updated_at)
            SELECT $1,user_id,project_id,asset_id,publish_at,'cancelled',
              created_at-interval '2 hours',created_at + $2::interval
            FROM scheduled_publishes WHERE id=$3`,
          [other, timing === "earlier" ? "-2 minutes" : "75 milliseconds", queue],
        );
        asset = {
          ...base,
          scheduledPublishAt: kind === "different instant"
            ? "2025-09-04T10:00:00.123457+02:00"
            : "2025-09-04T10:00:00.123456+02:00",
          ...(kind === "legacy" ? {} : { scheduledPublishQueueId: kind === "stale" ? other : queue }),
        };
        const before = structuredClone(asset);
        const allowed = kind === "legacy" || kind === "bound";
        expect(await runScheduledPublishes()).toMatchObject({
          claimed: 1,
          published: allowed ? 1 : 0,
          retrying: 0,
          recordingFailed: allowed ? 0 : 1,
        });
        expect(await runScheduledPublishes()).toMatchObject({ claimed: 0 });
        const rows = await db.query(
          "SELECT id::text AS id, status, attempts FROM scheduled_publishes ORDER BY id",
        );
        expect(rows.rows).toEqual([
          { id: queue, status: allowed ? "published" : "failed", attempts: 1 },
          { id: other, status: "cancelled", attempts: 0 },
        ]);
        if (!allowed) {
          expect(asset).toEqual(before);
          expect(h.mutate).not.toHaveBeenCalled();
        } else {
          expect(asset.livePublishStatus).toBe("published");
          expect(asset.scheduledPublishAt).toBeUndefined();
        }
        expect(h.approval).toHaveBeenCalledTimes(allowed ? 1 : 0);
        expect(h.source).toHaveBeenCalledTimes(allowed ? 1 : 0);
        expect(h.wp).toHaveBeenCalledTimes(allowed ? 1 : 0);
      },
    );
  }
});
