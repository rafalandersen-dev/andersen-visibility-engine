/**
 * Isolated regression proof. Real approval, scheduling, claim, evidence and dispatch code.
 * The only connector is a spy. No account, external database, secrets or network are used.
 */
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { publicationVersion } from "./publication-version";
import { setPublicationApproval } from "./publication-approval.server";
import { scheduleApprovedPublication } from "./schedule-approval.server";
import {
  armSchedulerPublication,
  writeSchedulerPublicationMirror,
} from "./scheduler-approval.server";
import {
  publishAssetServerSide,
  writeScheduleMirror,
  recordScheduledPublishFailure,
} from "./publish.server";
import { runScheduledPublishes } from "./publish-cron.server";
import type { ContentAsset, Project } from "./types";

const h = vi.hoisted(() => ({
  rpc: vi.fn(),
  read: vi.fn(),
  send: vi.fn(),
  beforeAdmission: vi.fn(),
  from: vi.fn(),
  mutate: vi.fn(),
  checkSources: vi.fn(),
  beforeWrite: vi.fn(),
  afterWrite: vi.fn(),
}));
vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: { rpc: h.rpc, from: h.from },
}));
vi.mock("./workspace.server", () => ({
  readWorkspaceRow: h.read,
  mutateWorkspace: h.mutate,
}));
vi.mock("./source-publication.server", () => ({ assertAssetSourcesCurrent: h.checkSources }));
vi.mock("./publish-secret.server", () => ({
  resolveWordPressAppPassword: async () => "synthetic",
}));
vi.mock("./wordpress.functions", () => ({ publishWordPressLiveDirect: h.send }));
vi.mock("./shopify.functions", () => ({}));
vi.mock("./publish.functions", () => ({}));

const owner = "10000000-0000-4000-8000-000000000001";
const target = { ownerId: owner, projectId: "p", assetId: "a" };
const publishAt = "2099-09-15T07:00:00Z";
const sql = (name: string) => readFileSync("supabase/migrations/" + name + ".sql", "utf8");
const stage = readFileSync("scripts/scheduled-version/stage.sql", "utf8");
const rollback = readFileSync("scripts/scheduled-version/rollback.sql", "utf8");
let db: PGlite;
let usingTransition = false;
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
  const queue = sql("20260719120000_scheduled_publishes");
  await db.exec(
    queue.slice(queue.indexOf("-- 1. The queue."), queue.indexOf("-- 3. Cron shared secret")),
  );
  for (const migration of [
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
    await db.exec(sql(migration));
  // Simulate the worker's direct queue access only in this disposable database.
  // Hosted permissions and the PostgREST schema cache are separate release checks.
  await db.exec(`
    GRANT SELECT, UPDATE ON scheduled_publishes TO service_role;
    CREATE POLICY test_queue_worker ON scheduled_publishes TO service_role
      USING (true) WITH CHECK (true);`);
  await db.exec(stage);
  await db.exec("CREATE TEMP TABLE milo_scheduled_cleanup_rehearsal (dummy boolean)");
  await db.exec(readFileSync("scripts/scheduled-cleanup/stage.sql", "utf8"));
}, 30000);
afterAll(async () => {
  await db?.close();
});
beforeEach(async () => {
  await db.exec(
    "RESET ROLE; TRUNCATE workspace_entities,scheduled_publishes,auto_scheduler_leases CASCADE; UPDATE workspace_meta SET rev=1;",
  );
  h.beforeAdmission.mockReset();
  h.checkSources.mockReset().mockResolvedValue(undefined);
  h.beforeWrite.mockReset();
  h.afterWrite.mockReset();
  h.read.mockImplementation(async () => {
    const { rows } = await db.query<{ collection: string; data: unknown }>(
      "SELECT collection,data FROM workspace_entities WHERE user_id=$1",
      [owner],
    );
    const rev = (
      await db.query<{ rev: number }>("SELECT rev::int FROM workspace_meta WHERE user_id=$1", [
        owner,
      ])
    ).rows[0].rev;
    return { rev, data: Object.fromEntries(rows.map((row) => [row.collection, [row.data]])) };
  });
  h.mutate.mockReset().mockImplementation(async (id, apply) => {
    expect(id).toBe(owner);
    const change = apply((await h.read()).data);
    await db.transaction(async (tx) => {
      await tx.query(
        "UPDATE workspace_entities SET data=$1 WHERE collection='content' AND entity_id='a'",
        [change.data.content[0]],
      );
      await tx.exec("UPDATE workspace_meta SET rev=rev+1");
    });
    return change.result;
  });
  h.from.mockImplementation((table: string) => {
    expect(table).toBe("scheduled_publishes");
    return {
      update: (patch: Record<string, unknown>) => ({
        match: (fields: Record<string, string>) => ({
          select: async (columns: string) => {
            expect(columns).toBe("id,status");
            expect(fields).toMatchObject({
              status: "publishing",
              user_id: owner,
              project_id: "p",
              asset_id: "a",
            });
            const keys = Object.keys(patch);
            const allowed = [
              "status",
              "retry_after",
              "published_at",
              "updated_at",
              "last_error",
              "attempts",
              "preflight_attempts",
              "preflight_started_at",
            ];
            if (!keys.every((key) => allowed.includes(key))) throw Error("unexpected queue patch");
            const updates = keys.map((key, i) => key + "=$" + (i + 8)).join(",");
            await h.beforeWrite();
            const acknowledgement = await db.transaction(async (tx) => {
              await tx.exec("SET LOCAL ROLE service_role");
              const result = await tx.query(
                "UPDATE scheduled_publishes SET " +
                  updates +
                  " WHERE id=$1 AND status=$2 AND claimed_at=$3 AND user_id=$4 AND project_id=$5 AND asset_id=$6 AND publish_at=$7 RETURNING id,status",
                [
                  fields.id,
                  fields.status,
                  fields.claimed_at,
                  fields.user_id,
                  fields.project_id,
                  fields.asset_id,
                  fields.publish_at,
                  ...Object.values(patch),
                ],
              );
              return { error: null, data: result.rows };
            });
            await h.afterWrite();
            return acknowledgement;
          },
        }),
      }),
    };
  });
  h.rpc.mockImplementation((name: string, args: Record<string, unknown>) => {
    if (name === "record_cron_heartbeat") return { data: true, error: null };
    if (
      name === "claim_bound_scheduled_publishes" ||
      name === "reap_identified_scheduled_publishes_v2"
    ) {
      return db.transaction(async (tx) => {
        await tx.exec("SET LOCAL ROLE service_role");
        // Project the timestamp as PostgreSQL JSON, preserving sub-millisecond precision.
        const result =
          name === "claim_bound_scheduled_publishes"
            ? await tx.query<{ row: unknown }>(
                // The previous isolated version-only fixture has the same row
                // shape. Only transition cases exercise the new SQL endpoint.
                usingTransition
                  ? "SELECT claim_bound_scheduled_publishes($1,$2) AS row"
                  : "SELECT to_jsonb(c) AS row FROM claim_scheduled_publishes($1,$2) c",
                [args.batch_size, args.max_attempts],
              )
            : await tx.query<{ row: unknown }>(
                "SELECT to_jsonb(c) AS row FROM reap_identified_scheduled_publishes_v2() c",
              );
        return { data: result.rows.map((item) => item.row), error: null };
      });
    }
    const params = Object.keys(args);
    if (!/^[a-z_]+$/.test(name) || !params.every((p) => /^p_[a-z_]+$/.test(p)))
      throw Error("unexpected RPC");
    const result = (async () => {
      if (name === "begin_publication_evidence") await h.beforeAdmission();
      return db.transaction(async (tx) => {
        await tx.exec("SET LOCAL ROLE service_role");
        const named = params.map((key, i) => key + "=>$" + (i + 1)).join(",");
        return (await tx.query("SELECT " + name + "(" + named + ") AS data", Object.values(args)))
          .rows[0];
      });
    })();
    return Object.assign(result, { abortSignal: () => result });
  });
  h.send.mockReset().mockResolvedValue({
    success: true,
    postId: 77,
    postType: "post",
    liveUrl: "https://site.example/first",
  });
});

async function prepare(
  engine: "manual" | "monthly" | "weekly",
  edit: "unchanged" | "changed" | "reapproved",
  live = false,
  manualReview = false,
) {
  const project = {
    id: "p",
    name: "Site",
    publishMode: "manualLive",
    connectorType: "wordpress",
    websiteUrl: "https://site.example",
    wordpress: {
      siteUrl: "https://site.example",
      username: "fixture",
      applicationPasswordSet: true,
      defaultPostType: "post",
    },
    autoScheduler: {
      enabled: manualReview || engine !== "manual",
      mode: engine === "manual" ? "approve_first" : "auto_publish",
    },
  } as Project;
  const asset = {
    id: "a",
    projectId: "p",
    slug: "first",
    title: "First",
    markdown: "Original text",
    ...(live
      ? {
          livePublishStatus: "published",
          liveUrl: "https://site.example/first",
          wordpressPostId: 77,
          publishPlatform: "wordpress",
        }
      : {}),
    status: "Approved",
    ...(engine !== "manual" ? { autoSchedulerPlannedAt: publishAt } : {}),
  } as ContentAsset;
  await db.query(
    "INSERT INTO workspace_entities VALUES ($1,'projects','p',$2),($1,'content','a',$3)",
    [owner, project, asset],
  );
  const v1 = await publicationVersion(asset, project);
  let automaticId: string | undefined;
  let originalMirror: ContentAsset | undefined;
  if (engine === "manual") {
    await setPublicationApproval(target, { expectedVersion: v1, approved: true });
    const queued = await scheduleApprovedPublication(owner, "p", "a", publishAt);
    expect(Boolean(queued.updateIntent)).toBe(live);
  } else {
    if (engine === "weekly")
      await db.query("SELECT set_project_scheduler_control($1,'p',0,'weekly',$2)", [
        owner,
        { preparationWeekday: 5, preparationTime: "16:00", reviewLeadHours: 48 },
      ]);
    const token = (
      await db.query<{ lease: string }>("SELECT claim_auto_scheduler_lease($1,'p',$2) AS lease", [
        owner,
        engine === "weekly" ? "week:2099-09-14" : "2099-09",
      ])
    ).rows[0].lease;
    if (usingTransition) {
      automaticId = await armSchedulerPublication(owner, asset, project, [asset], token, publishAt);
      await writeSchedulerPublicationMirror(owner, project.id, asset, publishAt, automaticId);
      originalMirror = (await h.read()).data.content[0];
      expect(originalMirror).toMatchObject({
        scheduledPublishAt: publishAt,
        scheduledPublishQueueId: automaticId,
        scheduledPublishStatus: "pending",
      });
      h.mutate.mockClear();
    } else {
      // The pre-activation database only has the legacy boolean endpoint.
      // Simulate that older caller explicitly. Never infer a returned ID.
      const legacy = await h.rpc("arm_scheduler_publication", {
        p_user: owner,
        p_project: project.id,
        p_asset: asset.id,
        p_expected: (await h.read()).rev,
        p_hash: v1.hash,
        p_publish: publishAt,
        p_token: token,
      });
      expect(legacy.data).toBe(true);
    }
  }
  const queued = (
    await db.query<{ id: string }>("SELECT id FROM scheduled_publishes WHERE status='pending'")
  ).rows[0];
  if (engine !== "manual" && usingTransition) expect(automaticId).toBe(queued.id);
  const saved = {
    ...(originalMirror ?? {
      ...asset,
      scheduledPublishAt: publishAt,
      scheduledPublishQueueId: engine === "manual" ? queued.id : undefined,
      scheduledPublishStatus: "pending" as const,
    }),
    markdown: edit === "unchanged" ? asset.markdown : "Replacement text",
  };
  await db.query("UPDATE workspace_entities SET data=$1 WHERE collection='content'", [saved]);
  await db.exec("UPDATE workspace_meta SET rev=rev+1");
  const v2 = await publicationVersion(saved, project);
  expect(v1.hash === v2.hash).toBe(edit === "unchanged");
  if (edit === "reapproved")
    await setPublicationApproval(target, { expectedVersion: v2, approved: true });
  return { queued, v1, v2 };
}

type Claim = {
  claimed_at: string;
  approved_dispatch: { isUpdate: boolean };
  id: string;
  approved_version_hash: string | null;
  publish_at: Date;
};
async function claim(at = publishAt) {
  // Advance PGlite’s JS clock only. The actual slot and all approval dates stay intact.
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse(at) + 60000);
  try {
    const { rows } = await db.query<Claim>(
      "SELECT id,approved_version_hash,approved_dispatch,publish_at,to_jsonb(c)->>'claimed_at' AS claimed_at FROM claim_scheduled_publishes(1,3) c",
    );
    expect(rows).toHaveLength(1);
    expect(+rows[0].publish_at).toBe(Date.parse(at));
    return rows[0];
  } finally {
    clock.mockRestore();
  }
}
const fire = (row: Claim) =>
  publishAssetServerSide(owner, "a", {
    queueId: row.id,
    claimedAt: row.claimed_at,
    projectId: "p",
    approvedVersionHash: row.approved_version_hash,
    approvedUpdate: row.approved_dispatch?.isUpdate ?? null,
  });
const receipt = async () =>
  (
    await db.query(
      "SELECT snapshot->>'scheduledQueueId' AS id,version_hash,outcome FROM publication_evidence",
    )
  ).rows;
const hold = { permanent: true, publicationHold: true };

it.each(["manual", "monthly", "weekly"] as const)(
  "preserves an unchanged %s slot and records its queue ID",
  async (engine) => {
    const { queued, v1 } = await prepare(engine, "unchanged");
    const row = await claim();
    expect(row).toMatchObject({ id: queued.id, approved_version_hash: v1.hash });
    await fire(row);
    expect(h.send).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ contentMarkdown: "Original text" }),
    );
    expect(await receipt()).toEqual([
      { id: queued.id, version_hash: v1.hash, outcome: "published" },
    ]);
  },
);
it("refuses a changed first send without new approval", async () => {
  await prepare("manual", "changed");
  await expect(fire(await claim())).rejects.toMatchObject(hold);
  expect(h.send).not.toHaveBeenCalled();
});
it.each(["manual", "monthly", "weekly"] as const)(
  "refuses a replacement approval from the original %s slot",
  async (engine) => {
    const { queued, v1, v2 } = await prepare(engine, "reapproved");
    const row = await claim();
    expect(row).toMatchObject({ id: queued.id, approved_version_hash: v1.hash });
    await expect(fire(row)).rejects.toMatchObject(hold);
    // Even a new grant's hash substituted into the application claim fails at SQL admission.
    await expect(fire({ ...row, approved_version_hash: v2.hash })).rejects.toMatchObject(hold);
    expect(h.send).not.toHaveBeenCalled();
    expect(await receipt()).toEqual([]);
  },
);
async function runDue(delayMs = 60000) {
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse(publishAt) + delayMs);
  try {
    return await runScheduledPublishes(1);
  } finally {
    clock.mockRestore();
  }
}
it("acknowledges a retry only after saving it, then fires the next claim exactly once", async () => {
  const { queued } = await prepare("manual", "unchanged");
  h.checkSources.mockRejectedValueOnce(new Error("transient source read"));
  expect(await runDue()).toMatchObject({ claimed: 1, retrying: 1, recordingFailed: 0 });
  expect(h.send).not.toHaveBeenCalled();
  expect(await receipt()).toEqual([]);
  expect((await db.query("SELECT id,status,attempts FROM scheduled_publishes")).rows).toEqual([
    { id: queued.id, status: "pending", attempts: 1 },
  ]);
  expect((await h.read()).data.content[0]).toMatchObject({
    scheduledPublishStatus: "pending",
    scheduledPublishAt: publishAt,
    scheduledPublishError: "transient source read",
  });
  expect(await runDue(120000)).toMatchObject({ claimed: 1, published: 1, recordingFailed: 0 });
  expect((await db.query("SELECT id,status,attempts FROM scheduled_publishes")).rows).toEqual([
    { id: queued.id, status: "published", attempts: 2 },
  ]);
  expect(h.send).toHaveBeenCalledOnce();
  expect(await receipt()).toHaveLength(1);
});

it("respects the database review hold when an approval disappears during a retry", async () => {
  await prepare("manual", "unchanged");
  h.checkSources.mockRejectedValueOnce(new Error("transient source read"));
  h.beforeWrite.mockImplementationOnce(async () => {
    await db.exec("UPDATE publication_approvals SET approved=false");
  });
  expect(await runDue()).toMatchObject({ claimed: 1, retrying: 0, failed: 1, recordingFailed: 0 });
  expect((await db.query("SELECT status FROM scheduled_publishes")).rows).toEqual([
    { status: "review_required" },
  ]);
  expect((await h.read()).data.content[0]).toMatchObject({
    scheduledPublishStatus: "review_required",
    scheduledPublishError: "publication_approval_required",
  });
  expect(h.send).not.toHaveBeenCalled();
  expect(h.mutate).not.toHaveBeenCalled();
  expect(await receipt()).toEqual([]);
});

it.each(["reaped", "different timestamp"] as const)(
  "leaves a %s claim and its workspace alone on a late failure",
  async (reason) => {
    await prepare("manual", "unchanged");
    const original = await h.read();
    h.checkSources.mockRejectedValueOnce(new Error("transient source read"));
    h.beforeWrite.mockImplementationOnce(async () => {
      if (reason === "reaped") {
        await db.exec("SELECT * FROM reap_stale_scheduled_publishes(interval '-1 second')");
      } else {
        await db.exec(
          "UPDATE scheduled_publishes SET claimed_at=claimed_at+interval '1 microsecond'",
        );
      }
    });
    expect(await runDue()).toMatchObject({
      claimed: 1,
      retrying: 0,
      failed: 0,
      recordingFailed: 1,
    });
    expect(h.beforeWrite).toHaveBeenCalledOnce();
    expect((await db.query("SELECT status FROM scheduled_publishes")).rows).toEqual([
      { status: reason === "reaped" ? "failed" : "publishing" },
    ]);
    expect(await h.read()).toEqual(original);
    expect(h.send).not.toHaveBeenCalled();
    expect(h.mutate).not.toHaveBeenCalled();
    expect(await receipt()).toEqual([]);
  },
);
const fireBooked = (row: Claim) =>
  publishAssetServerSide(owner, "a", {
    actor: { actorId: owner, initiator: "scheduler" },
    projectId: "p",
    queueId: row.id,
    claimedAt: row.claimed_at,
    approvedVersionHash: row.approved_version_hash,
    approvedUpdate: row.approved_dispatch.isUpdate,
    scheduledBooking: { queueId: row.id, publishAt: row.publish_at.toISOString() },
  });
it.each(["matching", "legacy", "replaced", "missing", "parked"] as const)(
  "applies a connector success only to a still-matching first booking (%s)",
  async (kind) => {
    const { queued, v1 } = await prepare("manual", "unchanged");
    if (kind !== "legacy")
      await db.query(
        "UPDATE workspace_entities SET data=data||$1::jsonb WHERE collection='content'",
        [{ scheduledPublishQueueId: queued.id }],
      );
    const row = await claim();
    let before: unknown, after: unknown;
    h.mutate.mockImplementationOnce(async (_user, apply) => {
      const { data } = await h.read();
      const asset = data.content[0];
      if (kind === "replaced") asset.scheduledPublishQueueId = crypto.randomUUID();
      if (kind === "missing") delete asset.scheduledPublishQueueId;
      if (kind === "parked") asset.scheduledPublishStatus = "review_required";
      before = structuredClone(data);
      const change = apply(data);
      after = change.data;
      return change.result;
    });
    await expect(fireBooked(row)).resolves.toMatchObject({ platform: "wordpress" });
    expect(h.send).toHaveBeenCalledOnce();
    expect(await receipt()).toEqual([
      { id: queued.id, version_hash: v1.hash, outcome: "published" },
    ]);
    if (kind === "matching" || kind === "legacy")
      expect(after).toMatchObject({
        content: [
          {
            livePublishStatus: "published",
            wordpressPostId: 77,
            scheduledPublishAt: undefined,
            scheduledPublishQueueId: undefined,
          },
        ],
      });
    else expect(after).toEqual(before);
  },
);
// A worker can wake up after the queue was parked and another runner
// wrote the replacement mirror. Exercise the admission and settlement sides.
it.each([
  ["before admission", false],
  ["during send", false],
  ["during send", true],
  ["on revision retry", false],
  ["on revision retry", true],
] as const)("preserves the replacement slot when reaped %s (update=%s)", async (timing, live) => {
  await withBoundBookings(async () => {
    const { v1 } = await prepare("manual", "unchanged", live);
    const old = await rebook(publishAt);
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse(publishAt) + 60_000);
    let row: Claim;
    try {
      const claim = await h.rpc("claim_bound_scheduled_publishes", {
        batch_size: 1,
        max_attempts: 3,
      });
      expect(claim.data).toMatchObject([{ id: old.id, status: "publishing" }]);
      row = { ...claim.data[0], publish_at: new Date(claim.data[0].publish_at) };
    } finally {
      clock.mockRestore();
    }
    let nextId = "";
    let replacement: unknown;
    const move = async () => {
      const later = vi.spyOn(Date, "now").mockReturnValue(Date.parse(row.claimed_at) + 17 * 60_000);
      try {
        const cleaned = await h.rpc("reap_identified_scheduled_publishes_v2", {});
        expect(cleaned.data).toMatchObject([{ id: old.id, claimed_at: row.claimed_at }]);
      } finally {
        later.mockRestore();
      }
      const next = await scheduleApprovedPublication(owner, "p", "a", movedDate);
      nextId = next.id;
      // Model a second worker, outside the first worker's local write serializer.
      await db.query(
        "UPDATE workspace_entities SET data=data||$1::jsonb WHERE collection='content' AND entity_id='a'",
        [
          {
            scheduledPublishQueueId: next.id,
            scheduledPublishedUpdate: next.updateIntent,
            scheduledPublishAt: movedDate,
            scheduledPublishStatus: "pending",
            scheduledPublishError: "Replacement only",
          },
        ],
      );
      await db.exec("UPDATE workspace_meta SET rev=rev+1");
      replacement = await h.read();
    };
    if (timing === "before admission") h.beforeAdmission.mockImplementationOnce(move);
    if (timing === "during send")
      h.send.mockImplementationOnce(async () => {
        await move();
        return {
          success: true,
          postId: 77,
          postType: "post",
          liveUrl: "https://site.example/first",
        };
      });
    const { runWorkspaceMutation } =
      await vi.importActual<typeof import("./workspace.server")>("./workspace.server");
    let attempts = 0;
    let lastMutation: unknown;
    h.mutate.mockImplementationOnce((user, apply) =>
      runWorkspaceMutation(user, apply, {
        read: h.read,
        async update(_user, data, rev) {
          attempts++;
          if (timing === "on revision retry" && attempts === 1) {
            expect((data.content as ContentAsset[])[0].scheduledPublishAt).toBeUndefined();
            await move();
            return null;
          }
          lastMutation = data;
          return rev;
        },
      }),
    );
    const firing = fireBooked(row);
    if (timing === "before admission") {
      await expect(firing).rejects.toMatchObject(hold);
      expect(h.send).not.toHaveBeenCalled();
      expect(await receipt()).toEqual([]);
      expect(attempts).toBe(0);
    } else {
      await expect(firing).resolves.toMatchObject({ platform: "wordpress" });
      expect(h.send).toHaveBeenCalledOnce();
      expect(await receipt()).toEqual([
        { id: old.id, version_hash: v1.hash, outcome: "published" },
      ]);
      expect(attempts).toBe(timing === "on revision retry" ? 2 : 1);
      expect(lastMutation).toEqual((await h.read()).data);
    }
    expect(nextId).not.toBe("");
    expect(nextId).not.toBe(old.id);
    expect(await h.read()).toEqual(replacement);
    expect(
      (
        await db.query(
          "SELECT id,status FROM scheduled_publishes WHERE status <> 'cancelled' ORDER BY publish_at",
        )
      ).rows,
    ).toEqual([
      { id: old.id, status: "failed" },
      { id: nextId, status: "pending" },
    ]);
    if (!live && timing !== "before admission") {
      // A confirmed first send still prevents a second CREATE when its
      // workspace settlement was superseded.
      expect(await runAt(movedDate)).toMatchObject({
        claimed: 1,
        failed: 1,
        published: 0,
        retrying: 0,
      });
      expect(h.send).toHaveBeenCalledOnce();
      expect(await receipt()).toHaveLength(1);
    }
  });
});
it("parks a dead worker through the real reaper and never dispatches that article", async () => {
  await prepare("manual", "unchanged");
  await claim();
  await db.exec("UPDATE scheduled_publishes SET claimed_at=claimed_at-interval '17 minutes'");
  expect(await runDue()).toMatchObject({ claimed: 0, reaped: 1, retrying: 0, recordingFailed: 0 });
  expect(h.send).not.toHaveBeenCalled();
  expect(h.mutate).toHaveBeenCalledOnce();
  expect((await h.read()).data.content[0].scheduledPublishStatus).toBe("failed");
  expect(await receipt()).toEqual([]);
});
it("the actual runner parks a changed grant for review without losing the booked slot or replacement text", async () => {
  const { queued, v1 } = await prepare("manual", "reapproved");
  expect(await runDue()).toMatchObject({
    claimed: 1,
    failed: 1,
    published: 0,
    retrying: 0,
    recordingFailed: 0,
  });
  expect(h.send).not.toHaveBeenCalled();
  expect(await receipt()).toEqual([]);
  const rows = (await db.query<{ publish_at: Date }>("SELECT * FROM scheduled_publishes")).rows;
  expect(rows).toMatchObject([
    { id: queued.id, status: "review_required", approved_version_hash: v1.hash },
  ]);
  expect(+rows[0].publish_at).toBe(Date.parse(publishAt));
  expect((await h.read()).data.content[0]).toMatchObject({
    scheduledPublishStatus: "review_required",
    markdown: "Replacement text",
  });
});
it.each(["body edit", "unrelated write"])(
  "rechecks the dispatch revision under lock after a %s",
  async (change) => {
    await prepare("manual", "unchanged");
    const row = await claim();
    h.beforeAdmission.mockImplementationOnce(async () => {
      await db.transaction(async (tx) => {
        await tx.exec("UPDATE workspace_meta SET rev=rev+1");
        if (change === "body edit")
          await tx.exec(
            "UPDATE workspace_entities SET data=data||jsonb_build_object('markdown','New body') WHERE collection='content'",
          );
      });
    });
    await expect(fire(row)).rejects.toMatchObject(hold);
    expect(h.beforeAdmission).toHaveBeenCalledOnce();
    expect(h.send).not.toHaveBeenCalled();
    expect(await receipt()).toEqual([]);
    expect((await db.query("SELECT approved FROM publication_approvals")).rows).toEqual([
      { approved: true },
    ]);
    expect((await db.query("SELECT * FROM publication_send_holds")).rows).toEqual([]);
  },
);
it("keeps a booked live update for review if the separate mirror write is lost", async () => {
  await prepare("manual", "unchanged", true);
  const row = await claim();
  expect(row.approved_dispatch.isUpdate).toBe(true);
  await expect(fire(row)).rejects.toMatchObject(hold);
  expect(h.send).not.toHaveBeenCalled();
  expect(await receipt()).toEqual([]);
});
it("rejects a changed live status at admission even with a matching client mirror", async () => {
  await prepare("manual", "unchanged", true);
  const later = "2099-09-16T08:00:00Z";
  const booking = await scheduleApprovedPublication(owner, "p", "a", later);
  await db.query("UPDATE workspace_entities SET data=data||$1::jsonb WHERE collection='content'", [
    { livePublishStatus: "failed", scheduledPublishedUpdate: booking.updateIntent },
  ]);
  await db.exec("UPDATE workspace_meta SET rev=rev+1");
  await expect(fire(await claim(later))).rejects.toMatchObject(hold);
  expect(h.beforeAdmission).toHaveBeenCalledOnce();
  expect(h.send).not.toHaveBeenCalled();
  expect(await receipt()).toEqual([]);
});
it("accepts a trusted existing live update with an exact matching mirror", async () => {
  await prepare("manual", "unchanged", true);
  const later = "2099-09-16T08:00:00Z";
  const booking = await scheduleApprovedPublication(owner, "p", "a", later);
  await db.query("UPDATE workspace_entities SET data=data||$1::jsonb WHERE collection='content'", [
    { scheduledPublishAt: later, scheduledPublishedUpdate: booking.updateIntent },
  ]);
  await db.exec("UPDATE workspace_meta SET rev=rev+1");
  await fire(await claim(later));
  expect(h.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ postId: 77 }));
});
it("does not treat a repeated approval of the same version as an edit", async () => {
  const { v1 } = await prepare("manual", "unchanged");
  await setPublicationApproval(target, { expectedVersion: v1, approved: true });
  await fire(await claim());
  expect(h.send).toHaveBeenCalledOnce();
});
it("admits a deliberate reschedule under a new ID and approval", async () => {
  const { queued, v1, v2 } = await prepare("manual", "reapproved");
  const later = "2099-09-16T08:00:00Z";
  const fresh = await scheduleApprovedPublication(owner, "p", "a", later);
  expect(fresh.id).not.toBe(queued.id);
  expect(
    (
      await db.query(
        "SELECT id,status,approved_version_hash FROM scheduled_publishes ORDER BY publish_at",
      )
    ).rows,
  ).toEqual([
    { id: queued.id, status: "cancelled", approved_version_hash: v1.hash },
    { id: fresh.id, status: "pending", approved_version_hash: v2.hash },
  ]);
  const row = await claim(later);
  await expect(fire({ ...row, id: queued.id })).rejects.toMatchObject(hold);
  expect(await receipt()).toEqual([]);
  await fire(row);
  expect(h.send).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ contentMarkdown: "Replacement text" }),
  );
  expect(await receipt()).toEqual([{ id: fresh.id, version_hash: v2.hash, outcome: "published" }]);
});
it("never guesses missing bindings, and the same row can survive a proven retry", async () => {
  const { queued, v1 } = await prepare("manual", "unchanged");
  const row = await claim();
  await expect(fire({ ...row, approved_version_hash: null })).rejects.toMatchObject(hold);
  await expect(fire({ ...row, approved_version_hash: "invalid" })).rejects.toMatchObject(hold);
  await expect(fire({ ...row, id: crypto.randomUUID() })).rejects.toMatchObject(hold);
  await expect(fire({ ...row, id: "invalid" })).rejects.toMatchObject(hold);
  expect(h.send).not.toHaveBeenCalled();
  expect(await receipt()).toEqual([]);
  await db.exec("UPDATE scheduled_publishes SET status='pending' WHERE status='publishing'");
  const retry = await claim();
  expect(retry).toMatchObject({ id: queued.id, approved_version_hash: v1.hash });
  await fire(retry);
  expect(h.send).toHaveBeenCalledOnce();
});
it("protects the row identity, original slot and digest, and rolls back an aborted replacement", async () => {
  const { queued, v1 } = await prepare("manual", "unchanged");
  for (const change of [
    "id=gen_random_uuid()",
    "user_id=gen_random_uuid()",
    "project_id='other'",
    "asset_id='other'",
    "publish_at=now()",
    "approved_version_hash=NULL",
    "approved_dispatch=NULL",
  ]) {
    await expect(db.exec("UPDATE scheduled_publishes SET " + change)).rejects.toThrow(
      "scheduled_version_immutable",
    );
  }
  await expect(
    db.transaction(async (tx) => {
      await tx.query(
        "SELECT schedule_approved_publication($1,'p','a',2,$2,'2099-09-16T08:00:00Z')",
        [owner, v1.hash],
      );
      throw Error("rollback test");
    }),
  ).rejects.toThrow("rollback test");
  expect(
    (await db.query("SELECT id,status,approved_version_hash FROM scheduled_publishes")).rows,
  ).toEqual([{ id: queued.id, status: "pending", approved_version_hash: v1.hash }]);
});
async function refusesWhileActive(script: string) {
  await expect(db.exec(script)).rejects.toThrow("scheduled_version_drain_active_queue");
  await db.exec("ROLLBACK");
}
it("refuses rollback while pending or in flight, then keeps terminal rows and immutable evidence", async () => {
  const { queued, v1 } = await prepare("manual", "unchanged");
  await refusesWhileActive(rollback);
  const row = await claim();
  await refusesWhileActive(rollback);
  await fire(row);
  await db.exec("UPDATE scheduled_publishes SET status='published'");
  await db.exec(rollback);
  expect(await receipt()).toEqual([{ id: queued.id, version_hash: v1.hash, outcome: "published" }]);
  expect((await db.query("SELECT id,status FROM scheduled_publishes")).rows).toEqual([
    { id: queued.id, status: "published" },
  ]);
  await db.exec(stage);
});
it("preserves existing manual bookings, refuses activation during claims and never backfills old holds", async () => {
  await db.exec(rollback);
  const { queued } = await prepare("manual", "unchanged");
  await refusesWhileActive(stage);
  expect((await db.query("SELECT id,status FROM scheduled_publishes")).rows).toEqual([
    { id: queued.id, status: "pending" },
  ]);
  await db.exec("UPDATE scheduled_publishes SET status='publishing'");
  await refusesWhileActive(stage);
  await db.exec("UPDATE scheduled_publishes SET status='review_required'");
  await db.exec(stage);
  expect(
    (await db.query("SELECT id,status,approved_version_hash FROM scheduled_publishes")).rows,
  ).toEqual([{ id: queued.id, status: "review_required", approved_version_hash: null }]);
  const fresh = await scheduleApprovedPublication(owner, "p", "a", publishAt);
  expect(fresh.id).not.toBe(queued.id);
  await fire(await claim());
  expect(h.send).toHaveBeenCalledOnce();
});

// Exercise both isolated SQL layers through the same scheduler, immutable
// evidence helper and fake connector. Do not copy mode from an asset mirror.
it.each([
  ["manual", "manual", false],
  ["manual", "review", false],
  ["monthly", "autopilot", false],
  ["weekly", "autopilot", false],
  ["monthly", "autopilot", true],
  ["weekly", "autopilot", true],
] as const)(
  "books through %s in %s with temporary withdrawal %s",
  async (engine, savedPreparation, withdraw) => {
    const origin = (name: string) =>
      readFileSync("scripts/scheduled-origin/" + name + ".sql", "utf8");
    await db.exec("TRUNCATE project_scheduler_control CASCADE");
    await db.exec(origin("stage"));
    try {
      const { queued } = await prepare(engine, "unchanged", false, savedPreparation === "review");
      // Current mode and original admission are separate facts. Retain the
      // withdrawal even if the owner turns automation on again before dispatch.
      if (withdraw || engine === "manual") {
        await db.exec(`UPDATE workspace_entities SET data=jsonb_set(data,'{autoScheduler}', '{"enabled":true,"mode":"approve_first"}') WHERE collection='projects';
     UPDATE workspace_entities SET data=jsonb_set(data,'{autoScheduler}', '{"enabled":true,"mode":"auto_publish"}') WHERE collection='projects';
     UPDATE workspace_meta SET rev=rev+2`);
      }
      expect(await runDue()).toMatchObject({
        claimed: 1,
        failed: withdraw ? 1 : 0,
        published: withdraw ? 0 : 1,
        recordingFailed: 0,
      });
      expect((await db.query("SELECT id,status FROM scheduled_publishes")).rows).toEqual([
        { id: queued.id, status: withdraw ? "review_required" : "published" },
      ]);
      if (withdraw) {
        expect(h.mutate).not.toHaveBeenCalled();
        expect(h.send).not.toHaveBeenCalled();
        expect(await receipt()).toEqual([]);
        expect(
          (await db.query("SELECT count(*)::int AS n FROM publication_send_holds")).rows,
        ).toEqual([{ n: 0 }]);
      } else {
        expect(h.mutate).toHaveBeenCalledOnce();
        expect((await h.read()).data.content[0].livePublishStatus).toBe("published");
        expect(h.send).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ contentMarkdown: "Original text" }),
        );
        expect(
          (
            await db.query(
              "SELECT snapshot->'scheduledOrigin' AS facts,snapshot->>'scheduledQueueId' AS id,outcome FROM publication_evidence",
            )
          ).rows,
        ).toEqual([
          {
            id: queued.id,
            outcome: "published",
            facts: {
              admission:
                engine === "manual" ? "schedule_approved_publication" : "arm_scheduler_publication",
              savedPreparation,
            },
          },
        ]);
      }
    } finally {
      // Discard test bookings only. A real queue must drain before rollback.
      await db.exec("TRUNCATE scheduled_publishes CASCADE");
      await db.exec(origin("rollback"));
    }
  },
);

const transitionSql = (name: string) =>
  readFileSync("scripts/scheduled-transition/" + name + ".sql", "utf8");
it.each([
  ["manual", "manual", "publish"],
  ["manual", "review", "publish"],
  ["monthly", "autopilot", "publish"],
  ["weekly", "autopilot", "publish"],
  ["weekly", "autopilot", "withdraw"],
  ["monthly", "autopilot", "withdraw"],
  ["monthly", "autopilot", "reapprove"],
  ["manual", "manual", "stale"],
  ["manual", "manual", "retry"],
  ["manual", "manual", "staleRevision"],
] as const)(
  "uses the bound claim endpoint for %s / %s / %s",
  async (engine, savedPreparation, action) => {
    await db.exec(rollback);
    await db.exec(transitionSql("capture"));
    try {
      // Older bookings are handled separately. These are genuine post-capture admissions.
      const { queued, v1 } = await prepare(
        engine,
        action === "reapprove" ? "reapproved" : "unchanged",
        false,
        savedPreparation === "review",
      );
      await db.exec(transitionSql("activate"));
      usingTransition = true;
      if (action === "withdraw")
        await db.exec(`UPDATE workspace_entities SET data=jsonb_set(data,'{autoScheduler}', '{"enabled":true,"mode":"approve_first"}') WHERE collection='projects';
     UPDATE workspace_entities SET data=jsonb_set(data,'{autoScheduler}', '{"enabled":true,"mode":"auto_publish"}') WHERE collection='projects';
     UPDATE workspace_meta SET rev=rev+2`);
      if (action === "stale")
        h.beforeAdmission.mockImplementationOnce(async () => {
          // A second worker has obtained a new claim for this same queue ID.
          await db.exec(
            "UPDATE scheduled_publishes SET status='pending'; UPDATE scheduled_publishes SET status='publishing',attempts=attempts+1,claimed_at=claimed_at+interval '1 microsecond'",
          );
        });
      if (action === "staleRevision")
        h.beforeAdmission.mockImplementationOnce(async () => {
          await db.exec("UPDATE workspace_meta SET rev=rev+1");
        });
      if (action === "retry") {
        h.checkSources.mockRejectedValueOnce(new Error("temporary read"));
        expect(await runDue()).toMatchObject({ retrying: 1, recordingFailed: 0 });
        expect(await receipt()).toEqual([]);
      }
      const result = await runDue(150000);
      const completed = action === "publish" || action === "retry";
      expect(result).toMatchObject({
        claimed: 1,
        published: completed ? 1 : 0,
        recordingFailed: action === "stale" ? 1 : 0,
        failed: completed || action === "stale" ? 0 : 1,
      });
      expect((await db.query("SELECT id,status FROM scheduled_publishes")).rows).toEqual([
        {
          id: queued.id,
          status: completed ? "published" : action === "stale" ? "publishing" : "review_required",
        },
      ]);
      if (completed) {
        expect(h.send).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ contentMarkdown: "Original text" }),
        );
        expect(
          (
            await db.query(`SELECT e.snapshot->'scheduledOrigin' AS facts,e.version_hash AS hash,
       (e.snapshot->>'scheduledClaimedAt')::timestamptz=q.claimed_at AS exact
       FROM publication_evidence e JOIN scheduled_publishes q ON q.id=(e.snapshot->>'scheduledQueueId')::uuid`)
          ).rows,
        ).toEqual([
          {
            facts: {
              admission:
                engine === "manual" ? "schedule_approved_publication" : "arm_scheduler_publication",
              savedPreparation,
            },
            hash: v1.hash,
            exact: true,
          },
        ]);
        expect((await h.read()).data.content[0].livePublishStatus).toBe("published");
      } else {
        expect(h.send).not.toHaveBeenCalled();
        expect(await receipt()).toEqual([]);
        expect(h.mutate).not.toHaveBeenCalled();
      }
    } finally {
      usingTransition = false;
      // This is a throwaway PGlite database. No real schedules exist.
      await db.exec("TRUNCATE scheduled_publishes CASCADE");
      await db.exec(transitionSql("rollback"));
      await db.exec(stage);
    }
  },
);

// Exercise the actual replacement RPC, mirror and v2 worker in one disposable database.
async function withBoundBookings(check: () => Promise<void>) {
  await db.exec(rollback);
  await db.exec("TRUNCATE project_scheduler_control CASCADE");
  await db.exec(transitionSql("capture"));
  try {
    await db.exec(transitionSql("activate"));
    usingTransition = true;
    await check();
  } finally {
    usingTransition = false;
    // Discard synthetic objects including deliberately unresolved receipts.
    await db.exec("TRUNCATE workspace_entities,scheduled_publishes CASCADE");
    await db.exec(transitionSql("rollback"));
    await db.exec(stage);
  }
}
async function rebook(at: string) {
  const next = await scheduleApprovedPublication(owner, "p", "a", at);
  await writeScheduleMirror(owner, "a", at, next.updateIntent, next.id);
  return next;
}
const movedTime = "2099-09-15T08:00:00Z";
const movedDate = "2099-09-16T07:00:00Z";
const both = "2099-09-16T08:00:00Z";
const runAt = (at: string) => runDue(Date.parse(at) - Date.parse(publishAt) + 60_000);

it.each([
  ["manual", movedTime],
  ["monthly", movedDate],
  ["weekly", both],
] as const)(
  "replaces a %s booking at %s only after the new version is approved",
  async (engine, at) => {
    await withBoundBookings(async () => {
      const { queued, v1, v2 } = await prepare(engine, "changed");
      await expect(rebook(at)).rejects.toThrow("publication_approval_required");
      expect((await db.query("SELECT id,status FROM scheduled_publishes")).rows).toEqual([
        { id: queued.id, status: "pending" },
      ]);
      await setPublicationApproval(target, { expectedVersion: v2, approved: true });
      const next = await rebook(at);
      expect(next.id).not.toBe(queued.id);
      // Pause automatic preparation after the owner has deliberately taken over.
      await db.exec(`UPDATE workspace_entities SET data=jsonb_set(data,'{autoScheduler}', '{"enabled":false}') WHERE collection='projects';
      UPDATE workspace_meta SET rev=rev+1`);
      expect(
        (
          await db.query(`SELECT q.id,q.status,b.version_hash,b.source,b.saved_mode,b.publish_at=q.publish_at AS matched
      FROM scheduled_publishes q JOIN slot_transition.binding b ON q.id=b.queue_id ORDER BY q.publish_at`)
        ).rows,
      ).toEqual([
        {
          id: queued.id,
          status: "cancelled",
          version_hash: v1.hash,
          source:
            engine === "manual" ? "schedule_approved_publication" : "arm_scheduler_publication",
          saved_mode: engine === "manual" ? "manual" : "autopilot",
          matched: true,
        },
        {
          id: next.id,
          status: "pending",
          version_hash: v2.hash,
          source: "schedule_approved_publication",
          saved_mode: engine === "manual" ? "manual" : "autopilot",
          matched: true,
        },
      ]);
      expect(await runDue()).toMatchObject({ claimed: 0 });
      expect(await runAt(at)).toMatchObject({ claimed: 1, published: 1, recordingFailed: 0 });
      expect(h.send).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ contentMarkdown: "Replacement text" }),
      );
      expect(await receipt()).toEqual([
        { id: next.id, version_hash: v2.hash, outcome: "published" },
      ]);
    });
  },
);

it.each(["reapproved edit", "live permission revoked"] as const)(
  "holds the replacement booking on %s after the move",
  async (action) => {
    await withBoundBookings(async () => {
      const { queued } = await prepare("monthly", "unchanged");
      const replacement = await rebook(movedDate);
      if (action === "reapproved edit") {
        await db.exec(
          `UPDATE workspace_entities SET data=data||'{"markdown":"Later body"}' WHERE collection='content'; UPDATE workspace_meta SET rev=rev+1`,
        );
        const { data } = await h.read();
        await setPublicationApproval(target, {
          expectedVersion: await publicationVersion(data.content[0], data.projects[0]),
          approved: true,
        });
      } else {
        await db.exec(
          `UPDATE workspace_entities SET data=data||'{"publishMode":"draftOnly"}' WHERE collection='projects'; UPDATE workspace_meta SET rev=rev+1`,
        );
      }
      expect(await runAt(movedDate)).toMatchObject({
        claimed: 1,
        published: 0,
        failed: 1,
        recordingFailed: 0,
      });
      expect(
        (await db.query("SELECT id,status FROM scheduled_publishes ORDER BY publish_at")).rows,
      ).toEqual([
        { id: queued.id, status: "cancelled" },
        { id: replacement.id, status: "review_required" },
      ]);
      expect(h.send).not.toHaveBeenCalled();
      expect(await receipt()).toEqual([]);
    });
  },
);

it.each([false, true])(
  "keeps a new booking after an unconfirmed WordPress response and a delayed failure write (update=%s)",
  async (live) => {
    await withBoundBookings(async () => {
      const { v1 } = await prepare("manual", "unchanged", live);
      const old = await rebook(movedTime);
      const { publishWordPressLiveDirect } =
        await vi.importActual<typeof import("./wordpress.functions")>("./wordpress.functions");
      const reply = vi.fn(async (_url: string) =>
        Response.json({
          status: live ? "publish" : "draft",
          id: 78,
          link: "https://site.example/other",
        }),
      );
      vi.stubGlobal("fetch", reply);
      h.send.mockImplementationOnce(publishWordPressLiveDirect);
      let next: Awaited<ReturnType<typeof rebook>> | undefined;
      h.afterWrite.mockImplementationOnce(async () => {
        // The old queue row is terminal. Simulate a new accepted owner booking
        // before its separate workspace failure write reads the current asset.
        next = await rebook(both);
      });
      try {
        expect(await runAt(movedTime)).toMatchObject({
          claimed: 1,
          failed: 1,
          published: 0,
          retrying: 0,
        });
        expect(reply).toHaveBeenCalledOnce();
        expect(reply.mock.calls[0][0]).toMatch(live ? /posts\/77$/ : /posts$/);
      } finally {
        vi.unstubAllGlobals();
      }
      expect(await receipt()).toEqual([{ id: old.id, version_hash: v1.hash, outcome: "unknown" }]);
      expect(next).toBeDefined();
      expect(
        (await db.query("SELECT id,status FROM scheduled_publishes WHERE status='pending'")).rows,
      ).toEqual([{ id: next!.id, status: "pending" }]);
      const current = (await h.read()).data.content[0];
      expect(current).toMatchObject({
        scheduledPublishAt: both,
        scheduledPublishStatus: "pending",
      });
      expect(current.wordpressPostId).toBe(live ? 77 : undefined);
      expect(current.scheduledPublishedUpdate).toEqual(next!.updateIntent);
      expect(current.scheduledPublishError).toBeUndefined();
      expect(await runAt(both)).toMatchObject({ claimed: 1, failed: 1, published: 0, retrying: 0 });
      expect(h.send).toHaveBeenCalledOnce();
      expect(await receipt()).toHaveLength(1);
    });
  },
);

// A dead worker made a claim. The owner submits a new booking after the
// database parks it but before the separate workspace notification arrives.
async function abandonedClaim(live: boolean) {
  const { queued } = await prepare("manual", "unchanged", live);
  const old = live ? await rebook(publishAt) : queued;
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse(publishAt) + 60_000);
  try {
    const result = await h.rpc("claim_bound_scheduled_publishes", {
      batch_size: 1,
      max_attempts: 3,
    });
    expect(result.data).toMatchObject([{ id: old.id, status: "publishing" }]);
    return old.id;
  } finally {
    clock.mockRestore();
  }
}

it.each([
  ["first publication", false, true],
  ["live update", true, true],
  ["unchanged live update", true, false],
  ["unchanged first publication", false, false],
] as const)(
  "runs the identified cleanup through the worker for %s",
  async (_kind, live, replaced) => {
    await withBoundBookings(async () => {
      const old = await abandonedClaim(live);
      // The worker obtained its claim one minute after the original due time.
      expect(await runDue(16 * 60_000)).toMatchObject({ reaped: 0, claimed: 0 });
      const original = h.rpc.getMockImplementation()!;
      let next: Awaited<ReturnType<typeof rebook>> | undefined;
      let returned: Record<string, string>[] = [];
      let called = "";
      h.rpc.mockImplementationOnce(async (...args) => {
        called = args[0];
        const result = await original(...args);
        returned = result.data;
        if (replaced) next = await rebook(movedDate);
        return result;
      });
      expect(await runDue(17 * 60_000)).toMatchObject({
        reaped: 1,
        claimed: 0,
        retrying: 0,
        recordingFailed: 0,
      });
      expect(called).toBe("reap_identified_scheduled_publishes_v2");
      expect(returned).toEqual([
        {
          id: old,
          user_id: owner,
          project_id: "p",
          asset_id: "a",
          publish_at: expect.any(String),
          claimed_at: expect.any(String),
          last_error: expect.stringMatching(/interrupted/),
        },
      ]);
      expect(Date.parse(returned[0].publish_at)).toBe(Date.parse(publishAt));
      expect(Date.parse(returned[0].claimed_at)).toBe(Date.parse(publishAt) + 60_000);
      expect(await runDue(18 * 60_000)).toMatchObject({ reaped: 0, claimed: 0 });
      const asset = (await h.read()).data.content[0];
      const rows = (
        await db.query(
          "SELECT id,status FROM scheduled_publishes WHERE status <> 'cancelled' ORDER BY publish_at",
        )
      ).rows;
      if (replaced) {
        expect(next).toBeDefined();
        expect(rows).toEqual([
          { id: old, status: "failed" },
          { id: next!.id, status: "pending" },
        ]);
        expect(asset).toMatchObject({
          scheduledPublishAt: movedDate,
          scheduledPublishStatus: "pending",
          scheduledPublishQueueId: next!.id,
        });
        expect(asset.scheduledPublishedUpdate).toEqual(next!.updateIntent);
        expect(asset.scheduledPublishError).toBeUndefined();
      } else {
        expect(rows).toEqual([{ id: old, status: "failed" }]);
        expect(asset).toMatchObject({
          scheduledPublishStatus: "failed",
          scheduledPublishError: returned[0].last_error,
        });
        if (live) expect(asset.wordpressPostId).toBe(77);
        expect(asset.scheduledPublishedUpdate).toBeUndefined();
        expect(asset.scheduledPublishQueueId).toBeUndefined();
        expect(asset.scheduledPublishAt).toBeUndefined();
      }
      expect(h.send).not.toHaveBeenCalled();
      expect(await receipt()).toEqual([]);
    });
  },
);

it.each(["monthly", "weekly"] as const)(
  "protects a %s booking when the owner takes over the same instant",
  async (engine) => {
    await withBoundBookings(async () => {
      const { queued, v1 } = await prepare(engine, "unchanged");
      expect((await h.read()).data.content[0].scheduledPublishQueueId).toBe(queued.id);
      const next = await rebook(publishAt);
      expect(next.id).not.toBe(queued.id);
      await recordScheduledPublishFailure(owner, "a", "obsolete", true, false, "p", {
        queueId: queued.id,
        publishAt,
      });
      const saved = (await h.read()).data.content[0];
      expect(saved).toMatchObject({
        scheduledPublishQueueId: next.id,
        scheduledPublishAt: publishAt,
        scheduledPublishStatus: "pending",
      });
      expect(saved.scheduledPublishError).toBeUndefined();
      expect(
        (await db.query("SELECT id,status FROM scheduled_publishes ORDER BY status")).rows,
      ).toEqual([
        { id: queued.id, status: "cancelled" },
        { id: next.id, status: "pending" },
      ]);
      expect(await runDue()).toMatchObject({ claimed: 1, published: 1, recordingFailed: 0 });
      expect(h.send).toHaveBeenCalledOnce();
      expect(await receipt()).toEqual([
        { id: next.id, version_hash: v1.hash, outcome: "published" },
      ]);
      expect((await h.read()).data.content[0].scheduledPublishQueueId).toBeUndefined();
    });
  },
);
it.each(["monthly", "weekly"] as const)(
  "keeps the original %s booking identity through the worker and receipt",
  async (engine) => {
    await withBoundBookings(async () => {
      const { queued, v1 } = await prepare(engine, "unchanged");
      expect((await h.read()).data.content[0].scheduledPublishQueueId).toBe(queued.id);
      expect(await runDue()).toMatchObject({ claimed: 1, published: 1, recordingFailed: 0 });
      expect(await runDue(150000)).toMatchObject({ claimed: 0 });
      expect(h.send).toHaveBeenCalledOnce();
      expect(await receipt()).toEqual([
        { id: queued.id, version_hash: v1.hash, outcome: "published" },
      ]);
      const published = (await h.read()).data.content[0];
      expect(published.livePublishStatus).toBe("published");
      expect(published.scheduledPublishQueueId).toBeUndefined();
    });
  },
);
