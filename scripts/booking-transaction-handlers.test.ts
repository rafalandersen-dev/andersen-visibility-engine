import { withPublicationEvidence } from "@/lib/publication-evidence.server";
// Exercise the actual handlers, workspace reader, checklist, approval and
// Supabase client. Simulate the authenticated context and transport only.
// There is no route to a shared database, CMS, paid model or external URL.
import { beforeAll, afterAll, beforeEach, afterEach, it, expect, vi } from "vitest";
import { bookingTransactionDb } from "./booking-transaction-db";
import { savedAssetKey, confirmedSlot } from "@/lib/schedule-snapshot";
import { publicationVersion } from "@/lib/publication-version";
import { buildActiveInternalPaths } from "@/lib/publish-targets";
import { readWorkspaceRow } from "@/lib/workspace.server";
import { armSchedulerPublication } from "@/lib/scheduler-approval.server";
import { scheduleApprovedPublication } from "@/lib/schedule-approval.server";
import { instantKey } from "@/lib/schedule-instant";
import type { ContentAsset, Project, ScheduledPublish } from "@/lib/types";
import * as handlers from "@/lib/schedule.functions";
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
      handler: (fn: (args: unknown) => unknown) => (arg: { data: unknown; context: unknown }) =>
        fn({ context: arg.context, data: parse(arg.data) }),
    };
    return f;
  },
}));
vi.mock("@/integrations/supabase/client.server", () => ({
  get supabaseAdmin() {
    return lab.client;
  },
}));
let lab: Awaited<ReturnType<typeof bookingTransactionDb>>;
const slot = "2099-12-01T10:00:00.123456Z",
  offset = "2099-12-01T15:45:00.123456+05:45";
const scope = { projectId: "p", assetId: "a" };
const site = {
  id: "p",
  name: "Synthetic",
  businessName: "Fixture",
  websiteUrl: "https://site.invalid",
  connectorType: "wordpress",
  publishMode: "manualLive",
  autoScheduler: { enabled: true, mode: "auto_publish" },
} as unknown as Project;
const draft = {
  id: "a",
  projectId: "p",
  status: "Approved",
  title: "Studio opening information",
  slug: "studio",
  markdown: "See [the opening schedule](/hours) for available times.",
} as ContentAsset;
const sibling = {
  ...draft,
  id: "b",
  slug: "hours",
  status: "Exported",
  liveUrl: "https://site.invalid/hours",
  livePublishStatus: "published",
} as ContentAsset;
const post = "commit_publication_booking_v1";
const names = () => lab.calls.map((c) => c.name);
const writes = () => lab.calls.filter((c) => c.name === post);
beforeAll(async () => {
  lab = await bookingTransactionDb();
}, 30000);
afterAll(async () => {
  await lab?.close();
});
beforeEach(() => {
  vi.stubEnv("MILO_BOOKING_MODE", "atomic-v1");
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("No external transport")));
});
afterEach(() => {
  try {
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  }
});
async function fresh(asset = draft, project = site, approved = true) {
  const { db, owner } = lab;
  await db.exec(
    "TRUNCATE workspace_entities,workspace_meta,scheduled_publishes,auto_scheduler_leases CASCADE",
  );
  await db.query("INSERT INTO workspace_meta(user_id,rev) VALUES($1,7)", [owner]);
  await db.query(
    "INSERT INTO workspace_entities(user_id,collection,entity_id,data) VALUES ($1,'projects','p',$2),($1,'content','a',$3),($1,'content','b',$4)",
    [owner, JSON.stringify(project), JSON.stringify(asset), JSON.stringify(sibling)],
  );
  const hash = (
    await publicationVersion(asset, project, buildActiveInternalPaths(project, [asset, sibling]))
  ).hash;
  if (approved)
    await db.query("SELECT set_publication_approval($1,'p','a',7,$2,true)", [owner, hash]);
  lab.calls.length = 0;
  return hash;
}
type Inspected =
  | { inFlight: true }
  | {
      inFlight: false;
      booking: { queueId: string; publishAt: string; status: string; expectedRev: number };
    };
async function asOwner<T>(name: keyof typeof handlers, data: unknown) {
  const handler = handlers[name] as unknown as (arg: {
    data: unknown;
    context: { userId: string };
  }) => Promise<T>;
  return handler({ data, context: { userId: lab.owner } });
}
const arm = async (asset = draft, rev = 7, at = slot) =>
  asOwner<ScheduledPublish>("scheduleContentPublishFn", {
    ...scope,
    expectedAsset: await savedAssetKey(asset),
    expectedRev: rev,
    publishAt: at,
  });
async function current() {
  const row = await readWorkspaceRow(lab.owner);
  const content = row!.data.content as ContentAsset[];
  return { rev: row!.rev, content, asset: content.find((a) => a.id === "a")! };
}
async function inspect() {
  const { rev, asset } = await current();
  const result = await asOwner<Inspected>("inspectScheduledCancellationFn", {
    ...scope,
    expectedRev: rev,
    queueId: asset.scheduledPublishQueueId,
    publishAt: asset.scheduledPublishAt,
    status: asset.scheduledPublishStatus,
  });
  if (result.inFlight) throw Error("unexpected claim");
  return result.booking;
}
const cancel = (data: unknown) => asOwner("cancelScheduledPublishFn", data);
async function queue() {
  return (
    await lab.db.query<{ id: string; status: string }>(
      "SELECT id,status FROM scheduled_publishes ORDER BY created_at,id",
    )
  ).rows;
}
it("saves the booking and article together, replaces exactly the prior row and returns a usable editor ticket", async () => {
  const hash = await fresh();
  const first = await arm();
  const saved = await current();
  expect(first).toMatchObject({ assetId: "a", projectId: "p", status: "pending", attempts: 0 });
  expect(first).not.toHaveProperty("user_id");
  expect(first).not.toHaveProperty("rev");
  expect(instantKey(first.createdAt)).not.toBeNull();
  expect(instantKey(first.publishAt)).toBe(instantKey(slot));
  expect(saved.rev).toBe(8);
  expect(confirmedSlot(saved.content, draft, first)).toBe(true);
  expect(names()).toEqual([
    "read_workspace_bundle",
    "read_publication_approval",
    "read_publication_reviewed_images",
    "activeRow",
    post,
    "read_workspace_bundle",
  ]);
  expect(writes()[0].args).toMatchObject({
    action: "manual",
    version_hash: hash,
    prior_id: null,
    expected: 7,
    owner_id: lab.owner,
  });
  const stale = await inspect();
  const second = await arm(saved.asset, 8, offset);
  const updated = await current();
  expect(confirmedSlot(updated.content, draft, second)).toBe(true);
  expect(updated.rev).toBe(9);
  expect(first.id).not.toBe(second.id);
  expect(writes()[1].args).toMatchObject({
    prior_id: first.id,
    prior_state: "pending",
    expected: 8,
  });
  await expect(cancel(stale)).rejects.toThrow("schedule_changed");
  expect(writes()).toHaveLength(2);
  expect(await cancel(await inspect())).toEqual({ cancelled: true });
  expect(writes()).toHaveLength(3);
  expect(writes()[2].args).toMatchObject({
    action: "cancel",
    prior_id: second.id,
    requested: null,
    version_hash: null,
    expected: 9,
  });
  expect(await current()).toMatchObject({ rev: 10, asset: draft });
  expect((await current()).asset.scheduledPublishAt).toBeUndefined();
  expect((await queue()).map((r) => r.status)).toEqual(["cancelled", "cancelled"]);
});
it("can cancel with queue reads but no direct queue update grant", async () => {
  await fresh();
  expect(
    (
      await lab.db.query(
        "SELECT has_table_privilege('service_role','scheduled_publishes','UPDATE') AS allowed",
      )
    ).rows,
  ).toEqual([{ allowed: false }]);
  await arm();
  const input = await inspect();
  expect(await cancel(input)).toEqual({ cancelled: true });
  expect((await current()).rev).toBe(9);
  expect(writes()).toHaveLength(2);
});
it("rejects a stale replacement and refuses incomplete owner preconditions", async () => {
  await fresh();
  await expect(scheduleApprovedPublication(lab.owner, "p", "a", slot)).rejects.toThrow(
    "schedule_changed",
  );
  await arm();
  await expect(arm()).rejects.toThrow("schedule_changed");
  await expect(arm(draft, 8)).rejects.toThrow("schedule_changed");
  expect(writes()).toHaveLength(1);
  expect(await queue()).toHaveLength(1);
});
it("keeps a claim that wins after inspection in flight without cancelling it", async () => {
  await fresh();
  const first = await arm();
  const input = await inspect();
  await lab.db.exec(
    "UPDATE scheduled_publishes SET status='publishing',claimed_at=clock_timestamp(),attempts=1",
  );
  expect(await cancel(input)).toEqual({ cancelled: false, reason: "in_flight" });
  expect(writes()).toHaveLength(1);
  expect(await queue()).toEqual([{ id: first.id, status: "publishing" }]);
});

it.each(["manual", "replace", "cancel", "automatic"] as const)(
  "leaves %s unconfirmed after a lost response and never retries or writes the article again",
  async (mode) => {
    const auto = mode === "automatic";
    const asset = auto ? { ...draft, autoSchedulerPlannedAt: slot } : draft;
    await fresh(asset, site, !auto);
    let attempt: () => Promise<unknown> = () => arm();
    if (mode === "replace" || mode === "cancel") {
      await arm();
      const saved = await current();
      const confirmation = await inspect();
      attempt =
        mode === "cancel" ? () => cancel(confirmation) : () => arm(saved.asset, saved.rev, offset);
    }
    if (auto) {
      const lease = await leaseForTest();
      attempt = () =>
        armSchedulerPublication(lab.owner, asset, site, [asset, sibling], lease, slot);
    }
    const before = writes().length;
    lab.loseNextReceipt();
    await expect(attempt()).rejects.toThrow("schedule_unconfirmed");
    expect(writes()).toHaveLength(before + 1);
    expect(names().at(-1)).toBe(post);
    const saved = await current();
    const active = (await queue()).filter((q) => q.status === "pending");
    expect(saved.rev).toBe(8 + before);
    expect(active).toHaveLength(mode === "cancel" ? 0 : 1);
    expect(saved.asset.scheduledPublishQueueId).toBe(active[0]?.id);
  },
);
async function leaseForTest() {
  return (
    await lab.db.query<{ token: string }>(
      "SELECT claim_auto_scheduler_lease($1,'p','2099-12') AS token",
      [lab.owner],
    )
  ).rows[0].token;
}
it("admits a fresh automatic draft with the relevant project links and queue ticket in one revision", async () => {
  const asset = { ...draft, autoSchedulerPlannedAt: slot };
  const hash = await fresh(asset, site, false);
  const lease = await leaseForTest();
  expect(
    await armSchedulerPublication(lab.owner, asset, site, [asset, sibling], lease, offset),
  ).toBe("atomic");
  expect(names()).toEqual(["read_workspace_bundle", post]);
  expect(writes()[0].args).toMatchObject({
    expected: 7,
    lease,
    action: "automatic",
    version_hash: hash,
    prior_id: null,
  });
  const saved = await current();
  expect(saved.rev).toBe(8);
  expect(saved.asset.scheduledPublishQueueId).toBe((await queue())[0].id);
  expect((await lab.db.query("SELECT approved FROM publication_approvals")).rows).toEqual([
    { approved: true },
  ]);
});
it("refuses an expired lease without persisting an approval or partial booking", async () => {
  const asset = { ...draft, autoSchedulerPlannedAt: slot };
  await fresh(asset, site, false);
  const lease = await leaseForTest();
  await lab.db.exec("UPDATE auto_scheduler_leases SET lease_until=now()-interval '1 second'");
  await expect(
    armSchedulerPublication(lab.owner, asset, site, [asset, sibling], lease, slot),
  ).rejects.toThrow("schedule_changed");
  expect(writes()).toHaveLength(1);
  expect((await current()).rev).toBe(7);
  expect(await queue()).toEqual([]);
  expect((await lab.db.query("SELECT approved FROM publication_approvals")).rows).toEqual([]);
});
it("checks actual publication approval and editorial blockers before admitting a booking", async () => {
  await fresh(draft, site, false);
  await expect(arm()).rejects.toThrow("publication_approval_required");
  expect(writes()).toEqual([]);
  const broken = { ...draft, markdown: "See [this page](/missing)." };
  await fresh(broken);
  await expect(arm(broken)).rejects.toThrow("publication checks");
  expect(writes()).toEqual([]);
  expect((await current()).rev).toBe(7);
});
it("refuses a booking if the selected service method is missing instead of falling back", async () => {
  await fresh();
  await lab.db.exec(
    "REVOKE EXECUTE ON FUNCTION public.commit_publication_booking_v1(text,uuid,text,text,bigint,jsonb,uuid,timestamptz,text,timestamptz,text,text,uuid) FROM service_role",
  );
  try {
    await expect(arm()).rejects.toThrow("schedule_unconfirmed");
    expect(writes()).toHaveLength(1);
    expect(names().at(-1)).toBe(post);
    expect(await queue()).toEqual([]);
    expect((await current()).rev).toBe(7);
  } finally {
    await lab.db.exec(
      "GRANT EXECUTE ON FUNCTION public.commit_publication_booking_v1(text,uuid,text,text,bigint,jsonb,uuid,timestamptz,text,timestamptz,text,text,uuid) TO service_role",
    );
  }
});
it("requires the actual server ticket even when the previous workspace has only the booking time", async () => {
  await fresh();
  const first = await arm();
  await lab.db.exec(
    "UPDATE workspace_entities SET data=data-'scheduledPublishQueueId' WHERE collection='content' AND entity_id='a'",
  );
  const saved = await current();
  const renewed = await arm(saved.asset, saved.rev, offset);
  expect(writes()[1].args.prior_id).toBe(first.id);
  expect(renewed.id).not.toBe(first.id);
  expect((await current()).asset.scheduledPublishQueueId).toBe(renewed.id);
});
it("rejects a claim that differs by one microsecond and admits the real claim only once", async () => {
  await fresh();
  const booked = await arm();
  const due = "2000-12-01T10:00:00.123456Z",
    claim = "2000-12-01T10:01:00.123456Z";
  await lab.db.query(
    "UPDATE scheduled_publishes SET publish_at=$1,status='publishing',claimed_at=$2,attempts=1 WHERE id=$3",
    [due, claim, booked.id],
  );
  await lab.db.query(
    "UPDATE workspace_entities SET data=data||jsonb_build_object('scheduledPublishAt',$1::text) WHERE collection='content' AND entity_id='a'",
    [due],
  );
  const { content, asset } = await current();
  const send = vi.fn(async () => ({
    success: true,
    liveUrl: "https://site.invalid/studio",
    externalId: "abc",
  }));
  const attempt = {
    ownerId: lab.owner,
    project: site,
    asset,
    paths: buildActiveInternalPaths(site, content),
    actor: { actorId: lab.owner, initiator: "scheduler" as const },
    publish: send,
    outcome: (r: Awaited<ReturnType<typeof send>>) => r,
  };
  const proof = { queueId: booked.id, publishAt: due, claimedAt: claim };
  await expect(
    withPublicationEvidence({
      ...attempt,
      actor: { actorId: lab.owner, initiator: "interactive" },
    }),
  ).rejects.toMatchObject({ publicationHold: true });
  await expect(
    withPublicationEvidence(attempt, { ...proof, claimedAt: claim.replace("456Z", "457Z") }),
  ).rejects.toMatchObject({ publicationHold: true });
  expect(send).not.toHaveBeenCalled();
  await expect(withPublicationEvidence(attempt, proof)).resolves.toMatchObject({ success: true });
  await expect(withPublicationEvidence(attempt, proof)).rejects.toMatchObject({
    publicationHold: true,
  });
  expect(send).toHaveBeenCalledOnce();
  expect((await lab.db.query("SELECT outcome FROM publication_evidence")).rows).toEqual([
    { outcome: "published" },
  ]);
  expect(names().filter((n) => n === "begin_claimed_publication_v1")).toHaveLength(3);
  expect(names().filter((n) => n === "begin_publication_evidence")).toHaveLength(1);
});

it("keeps a previous uncertain manual publication separate from a stale revision", async () => {
  await fresh();
  const { content, asset } = await current();
  const send = vi.fn(async () => {
    throw new TypeError("synthetic delivery interrupted");
  });
  await expect(
    withPublicationEvidence({
      ownerId: lab.owner,
      project: site,
      asset,
      paths: buildActiveInternalPaths(site, content),
      actor: { actorId: lab.owner, initiator: "interactive" },
      publish: send,
      outcome: () => ({ success: false }),
    }),
  ).rejects.toThrow();
  expect(send).toHaveBeenCalledOnce();
  expect((await lab.db.query("SELECT outcome FROM publication_evidence")).rows).toEqual([
    { outcome: "unknown" },
  ]);
  await expect(arm()).rejects.toThrow("publication_in_flight");
  expect(writes()).toHaveLength(1);
  expect((await current()).rev).toBe(7);
  expect(await queue()).toEqual([]);
  expect(
    (await lab.db.query("SELECT count(*)::int AS n FROM publication_send_holds")).rows,
  ).toEqual([{ n: 1 }]);
});

it("retires the failed update reference when booking a new update on the same live article", async () => {
  const previous = { queueId: "00000000-0000-4000-8000-000000000022", publishAt: slot };
  const failed: ContentAsset = {
    ...draft,
    livePublishStatus: "published",
    wordpressPostId: 77,
    liveUrl: "https://site.invalid/studio",
    scheduledPublishStatus: "failed",
    scheduledUpdateFailure: previous,
    scheduledPublishError: "old",
  };
  await fresh(failed);
  const first = await arm(failed);
  const saved = await current();
  expect(first.id).not.toBe(previous.queueId);
  expect(saved.asset.scheduledUpdateFailure).toBeUndefined();
  expect(saved.asset.scheduledPublishError).toBeUndefined();
  expect(saved.asset.scheduledPublishedUpdate?.queueId).toBe(first.id);
  expect(await cancel(await inspect())).toEqual({ cancelled: true });
  const closed = await current();
  expect(closed.asset.scheduledUpdateFailure).toBeUndefined();
  expect(closed.asset.liveUrl).toBe(failed.liveUrl);
  expect((await queue()).map((r) => r.status)).toEqual(["cancelled"]);
});
