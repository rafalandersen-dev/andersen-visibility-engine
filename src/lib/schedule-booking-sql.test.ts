import { assertPublishingBooking, assertManualQueueClear } from "./publication-queue-guard.server";
import { scheduledUpdateIntent, updateRefusal } from "./scheduled-published-updates";
import { confirmedSlot, savedAssetKey } from "./schedule-snapshot";
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { WorkspaceData, WorkspaceWriteDeps } from "./workspace.server";
import type { ContentAsset } from "./types";
import {
  cancelConfirmedBooking,
  checkPriorBooking,
  inspectCancellation,
  mirrorConfirmedBooking,
  mirrorAutomaticBooking,
} from "./schedule-booking.server";

const h = vi.hoisted(() => ({
  read: vi.fn<WorkspaceWriteDeps["read"]>(),
  update: vi.fn<WorkspaceWriteDeps["update"]>(),
  request: vi.fn<typeof fetch>(),
}));
vi.mock("./workspace.server", async (original) => ({
  ...(await original<typeof import("./workspace.server")>()),
  readWorkspaceRow: h.read,
  updateWorkspaceRow: h.update,
}));
vi.mock("@/integrations/supabase/client.server", async () => {
  const { createClient } = await import("@supabase/supabase-js");
  return {
    supabaseAdmin: createClient("https://queue.invalid", "synthetic", {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      global: { fetch: h.request },
    }),
  };
});

const owner = "10000000-0000-4000-8000-000000000001";
const originalId = "10000000-0000-4000-8000-000000000002";
const newerId = "10000000-0000-4000-8000-000000000003";
const publishAt = "2099-12-01T10:00:00.123456Z";
const offsetTime = "2099-12-01T15:45:00.123456+05:45";
const scope = { projectId: "project_1", assetId: "article +%,&=中文" };
const original = { ...scope, queueId: originalId, publishAt };
const fields = "id,user_id,project_id,asset_id,publish_at,status";
let db: PGlite;
let checkClaim: boolean;
let data: WorkspaceData;
let rev: number;
const article = () => (data.content as ContentAsset[])[0];
const patchCount = () => h.request.mock.calls.filter(([, init]) => init?.method === "PATCH").length;
let beforePatchReply: (() => Promise<void>) | undefined;
let routerErrors: unknown[];

// Only these two Supabase request shapes are supported. SQL identifiers are
// fixed here, never supplied by the request. PostgreSQL serializes its own
// timestamps so neither the transport nor the fixture truncates microseconds.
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
  const selected = checkClaim && init?.method === "GET" ? fields + ",claimed_at" : fields;
  expect(p.get("select")).toBe(selected);
  let rows;
  if (init?.method === "GET") {
    expect([...p]).toHaveLength(6);
    expect(p.get("status")).toBe("in.(pending,review_required,publishing)");
    expect(p.get("limit")).toBe("2");
    rows = (
      await db.query<{ row: unknown }>(
        `SELECT to_jsonb(q) AS row FROM (
          SELECT ${selected} FROM scheduled_publishes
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
    await beforePatchReply?.();
  }
  return Response.json(rows.map((r) => r.row));
};

beforeAll(async () => {
  db = new PGlite();
  // Only the queue schema and its active-booking index, no jobs or connectors.
  const sql = (name: string) => readFileSync("supabase/migrations/" + name + ".sql", "utf8");
  const queue = sql("20260719120000_scheduled_publishes");
  const weekly = sql("20260910180000_weekly_executor");
  await db.exec("CREATE ROLE anon; CREATE ROLE authenticated; SET TIME ZONE 'Asia/Kathmandu'");
  await db.exec(
    queue.slice(queue.indexOf("-- 1. The queue."), queue.indexOf("-- 2. Atomic claim.")),
  );
  await db.exec(
    weekly.slice(
      weekly.indexOf("ALTER TABLE public.scheduled_publishes DROP CONSTRAINT"),
      weekly.indexOf("-- Also cover writes from the old application"),
    ),
  );
}, 30000);
afterAll(async () => {
  await db?.close();
});
beforeEach(async () => {
  await db.exec("TRUNCATE scheduled_publishes");
  rev = 7;
  checkClaim = false;
  data = { content: [{ id: scope.assetId, projectId: scope.projectId, title: "Original" }] };
  beforePatchReply = undefined;
  routerErrors = [];
  vi.resetAllMocks();
  h.request.mockImplementation(async (...args) => {
    try {
      return await route(...args);
    } catch (error) {
      // Supabase converts transport exceptions into data errors. Even tests
      // expecting a refusal must fail if the router did not execute its SQL.
      routerErrors.push(error);
      throw error;
    }
  });
  h.read.mockImplementation(async (user) => {
    expect(user).toBe(owner);
    return { data: structuredClone(data), rev };
  });
  h.update.mockImplementation(async (user, next, expected) => {
    expect(user).toBe(owner);
    if (expected !== rev) return null;
    data = next;
    return ++rev;
  });
});
afterEach(() => {
  expect(routerErrors).toEqual([]);
});

const insert = (id: string, at: string, status: string) =>
  db.query(
    "INSERT INTO scheduled_publishes(id,user_id,project_id,asset_id,publish_at,status) VALUES($1,$2,$3,$4,$5,$6)",
    [id, owner, scope.projectId, scope.assetId, at, status],
  );
const queue = async () =>
  (await db.query("SELECT id,status FROM scheduled_publishes ORDER BY id")).rows;
async function replacement(at = publishAt) {
  await db.query("UPDATE scheduled_publishes SET status='cancelled' WHERE id=$1", [originalId]);
  await insert(newerId, at, "pending");
}
const replaced = [
  { id: originalId, status: "cancelled" },
  { id: newerId, status: "pending" },
];

async function inspect(status: "pending" | "review_required" = "pending", legacy = false) {
  await insert(originalId, publishAt, status);
  const identity = legacy ? {} : { queueId: originalId };
  Object.assign(article(), {
    scheduledPublishAt: publishAt,
    scheduledPublishStatus: status,
    ...(legacy ? {} : { scheduledPublishQueueId: originalId }),
  });
  const result = await inspectCancellation(owner, {
    ...scope,
    ...identity,
    publishAt,
    status,
    expectedRev: rev,
  });
  if (result.inFlight) throw Error("unexpected claim");
  expect(result.booking).toMatchObject({ queueId: originalId, publishAt: offsetTime, status });
  return result.booking;
}

it.each(["pending", "review_required"] as const)(
  "cancels the confirmed %s row at the exact offset instant",
  async (status) => {
    const booking = await inspect(status);
    expect(await cancelConfirmedBooking(owner, booking)).toEqual({ cancelled: true });
    expect(await queue()).toEqual([{ id: originalId, status: "cancelled" }]);
    expect(article().scheduledPublishAt).toBeUndefined();
    expect(article().scheduledPublishQueueId).toBeUndefined();
    expect(article().scheduledPublishStatus).toBeUndefined();
    expect(patchCount()).toBe(1);
  },
);

it.each([publishAt, "2099-12-02T10:00:00.123456Z"])(
  "pins a legacy confirmation even when a replacement uses %s",
  async (at) => {
    const booking = await inspect("pending", true);
    await replacement(at);
    await expect(cancelConfirmedBooking(owner, booking)).rejects.toThrow("schedule_changed");
    expect(await queue()).toEqual(replaced);
    expect(h.update).not.toHaveBeenCalled();
    expect(patchCount()).toBe(1);
  },
);

it("does not round away one microsecond in the cancellation predicate", async () => {
  const booking = await inspect();
  await db.exec("UPDATE scheduled_publishes SET publish_at=publish_at+interval '1 microsecond'");
  await expect(inspectCancellation(owner, booking)).rejects.toThrow("schedule_changed");
  await expect(cancelConfirmedBooking(owner, booking)).rejects.toThrow("schedule_changed");
  expect(await queue()).toEqual([{ id: originalId, status: "pending" }]);
  expect(h.update).not.toHaveBeenCalled();
  expect(patchCount()).toBe(1);
});

it("reports an intervening claim instead of clearing a publishing row", async () => {
  const booking = await inspect();
  await db.exec("UPDATE scheduled_publishes SET status='publishing'");
  expect(await cancelConfirmedBooking(owner, booking)).toEqual({
    cancelled: false,
    reason: "in_flight",
  });
  expect(h.update).not.toHaveBeenCalled();
  expect(patchCount()).toBe(1);
});

it("leaves a replacement intact when it arrives before the cancellation response", async () => {
  const booking = await inspect();
  beforePatchReply = () => replacement();
  await expect(cancelConfirmedBooking(owner, booking)).rejects.toThrow("schedule_changed");
  expect(await queue()).toEqual(replaced);
  expect(h.update).not.toHaveBeenCalled();
  expect(patchCount()).toBe(1);
});

it.each(["schedule", "cancel"])(
  "rechecks SQL on a %s editor retry before the replacement has its mirror",
  async (action) => {
    const booking = await inspect();
    h.update.mockImplementationOnce(async () => {
      // Another edit wins the revision race. Only the queue knows about the new
      // booking yet, so checking the stale article alone cannot protect it.
      article().title = "New edit";
      rev++;
      await replacement();
      return null;
    });
    await expect(
      action === "cancel"
        ? cancelConfirmedBooking(owner, booking)
        : mirrorConfirmedBooking(owner, booking),
    ).rejects.toThrow("schedule_changed");
    expect(await queue()).toEqual(replaced);
    expect(article().title).toBe("New edit");
    expect(h.update).toHaveBeenCalledOnce();
    expect(patchCount()).toBe(action === "cancel" ? 1 : 0);
  },
);

it("retries the workspace edit when the confirmed legacy cancellation is still current", async () => {
  const booking = await inspect("pending", true);
  h.update.mockImplementationOnce(async () => {
    article().title = "New edit";
    rev++;
    return null;
  });
  expect(await cancelConfirmedBooking(owner, booking)).toEqual({ cancelled: true });
  expect(article().title).toBe("New edit");
  expect(article().scheduledPublishAt).toBeUndefined();
  expect(h.update).toHaveBeenCalledTimes(2);
  expect(patchCount()).toBe(1);
});

it("does not cancel a booking newly placed on review hold", async () => {
  const booking = await inspect();
  await db.exec("UPDATE scheduled_publishes SET status='review_required'");
  await expect(cancelConfirmedBooking(owner, booking)).rejects.toThrow("schedule_changed");
  expect(await queue()).toEqual([{ id: originalId, status: "review_required" }]);
  expect(h.update).not.toHaveBeenCalled();
  expect(patchCount()).toBe(1);
});

it("accepts a current booking after an unrelated edit without dropping the new title", async () => {
  await insert(originalId, publishAt, "pending");
  h.update.mockImplementationOnce(async () => {
    article().title = "New edit";
    rev++;
    return null;
  });
  await mirrorConfirmedBooking(owner, original);
  expect(article()).toMatchObject({
    scheduledPublishAt: publishAt,
    scheduledPublishQueueId: originalId,
    scheduledPublishStatus: "pending",
    title: "New edit",
  });
  expect(h.update).toHaveBeenCalledTimes(2);
  expect(patchCount()).toBe(0);
});

it("withholds a late success if a new booking wins while the editor reply is in flight", async () => {
  await insert(originalId, publishAt, "pending");
  h.update.mockImplementationOnce(async (_user, next) => {
    data = next;
    const committed = ++rev;
    await replacement();
    article().scheduledPublishQueueId = newerId;
    rev++;
    return committed;
  });
  await expect(mirrorConfirmedBooking(owner, original)).rejects.toThrow("schedule_changed");
  expect(article().scheduledPublishQueueId).toBe(newerId);
  expect(await queue()).toEqual(replaced);
  expect(h.update).toHaveBeenCalledOnce();
  expect(patchCount()).toBe(0);
});

const queued = {
  id: originalId,
  user_id: owner,
  asset_id: scope.assetId,
  project_id: scope.projectId,
  publish_at: publishAt,
  status: "pending",
};
const cancelled = { ...queued, status: "cancelled" };
const reply = (body: unknown, code = 200) =>
  new Response(JSON.stringify(body), {
    status: code,
    headers: { "content-type": "application/json" },
  });

it.each([
  ["database unavailable", 503, { message: "unavailable" }],
  ["missing rows", 200, null],
  ["ambiguous claim", 200, [queued, queued]],
  ["different owner", 200, [{ ...queued, user_id: newerId }]],
  ["different project", 200, [{ ...queued, project_id: "other" }]],
  ["invalid status", 200, [{ ...queued, status: "cancelled" }]],
  ["empty queue", 200, []],
  ["malformed row", 200, [{}]],
] as const)("never reports a missing cancellation as success on %s", async (_, code, body) => {
  const booking = await inspect();
  h.request.mockClear().mockResolvedValueOnce(reply([])).mockResolvedValueOnce(reply(body, code));
  await expect(cancelConfirmedBooking(owner, booking)).rejects.toThrow("schedule_changed");
  expect(h.request).toHaveBeenCalledTimes(2);
  expect(patchCount()).toBe(1);
  expect(h.update).not.toHaveBeenCalled();
  expect(article().scheduledPublishQueueId).toBe(originalId);
});

it.each([
  ["empty proof", null],
  ["multiple proofs", [cancelled, cancelled]],
  ["wrong queue id", [{ ...cancelled, id: newerId }]],
  ["wrong owner", [{ ...cancelled, user_id: newerId }]],
  ["wrong project", [{ ...cancelled, project_id: "elsewhere" }]],
  ["wrong asset", [{ ...cancelled, asset_id: "other" }]],
  ["wrong instant", [{ ...cancelled, publish_at: publishAt.replace("456", "457") }]],
  ["wrong state", [queued]],
] as const)("withholds confirmation if PATCH returns %s", async (_, body) => {
  const booking = await inspect();
  h.request.mockClear().mockResolvedValueOnce(reply(body));
  await expect(cancelConfirmedBooking(owner, booking)).rejects.toThrow("schedule_changed");
  expect(h.request).toHaveBeenCalledOnce();
  expect(h.update).not.toHaveBeenCalled();
});
it("never resubmits after a lost cancellation response", async () => {
  const booking = await inspect();
  // Interrupt only after the actual SQL runs. The router otherwise treats
  // thrown errors as test harness failures, so intercept outside its wrapper.
  h.request.mockClear().mockImplementationOnce(async (...args) => {
    await route(...args);
    throw new Error("reply lost");
  });
  await expect(cancelConfirmedBooking(owner, booking)).rejects.toThrow("schedule_changed");
  expect(await queue()).toEqual([{ id: originalId, status: "cancelled" }]);
  expect(patchCount()).toBe(1);
  expect(h.update).not.toHaveBeenCalled();
});
it.each(["rev", "project", "asset", "identity", "duplicate"] as const)(
  "withholds cancellation before PATCH on changed %s",
  async (change) => {
    const booking = await inspect();
    if (change === "rev") rev++;
    if (change === "project") article().projectId = "other";
    if (change === "asset") article().id = "other";
    if (change === "identity") article().scheduledPublishQueueId = newerId;
    if (change === "duplicate") (data.content as ContentAsset[]).push({ ...article() });
    await expect(cancelConfirmedBooking(owner, booking)).rejects.toThrow("schedule_changed");
    expect(patchCount()).toBe(0);
    expect(h.update).not.toHaveBeenCalled();
  },
);
it("links a fresh automatic draft to the current pending queue id for display", async () => {
  await insert(originalId, publishAt, "pending");
  Object.assign(article(), {
    autoSchedulerPlannedAt: publishAt,
    livePublishStatus: "notPublished",
  });
  await mirrorAutomaticBooking(owner, scope, publishAt);
  expect(article()).toMatchObject({
    scheduledPublishQueueId: originalId,
    scheduledPublishAt: offsetTime,
    scheduledPublishStatus: "pending",
  });
  expect(h.update).toHaveBeenCalledOnce();
});
it.each([
  { scheduledPublishQueueId: newerId },
  { scheduledPublishStatus: "failed" },
  { scheduledPublishAt: offsetTime },
  { sourceHeldPublishAt: offsetTime },
  { liveUrl: "https://site.invalid/live" },
  { livePublishStatus: "published" },
  { scheduledPublishedUpdate: { queueId: newerId } },
  { autoSchedulerPlannedAt: publishAt.replace("456", "457") },
])("refuses a delayed automatic mirror on an existing owner decision %j", async (change) => {
  await insert(originalId, publishAt, "pending");
  Object.assign(article(), { autoSchedulerPlannedAt: publishAt }, change);
  await expect(mirrorAutomaticBooking(owner, scope, publishAt)).rejects.toThrow("schedule_changed");
  expect(h.update).not.toHaveBeenCalled();
});
it("does not turn a replacement into an automatic booking on a revision retry", async () => {
  await insert(originalId, publishAt, "pending");
  article().autoSchedulerPlannedAt = publishAt;
  h.update.mockImplementationOnce(async () => {
    await replacement();
    rev++;
    return null;
  });
  await expect(mirrorAutomaticBooking(owner, scope, publishAt)).rejects.toThrow("schedule_changed");
  expect(await queue()).toEqual(replaced);
  expect(h.update).toHaveBeenCalledOnce();
  expect(article().scheduledPublishAt).toBeUndefined();
});

it("checks the database when a tab believes there is no previous booking", async () => {
  await checkPriorBooking(owner, article());
  await insert(originalId, publishAt, "pending");
  await expect(checkPriorBooking(owner, article())).rejects.toThrow("schedule_changed");
  expect(patchCount()).toBe(0);
});
it.each(["pending", "review_required"] as const)(
  "checks the previous %s identity even at the same time",
  async (status) => {
    await inspect(status);
    await checkPriorBooking(owner, article());
    await replacement();
    await expect(checkPriorBooking(owner, article())).rejects.toThrow("schedule_changed");
    expect(patchCount()).toBe(0);
  },
);

it("checks the saved article independently of the workspace revision", async () => {
  const originalKey = await savedAssetKey(article());
  expect(
    await savedAssetKey({
      title: "Original",
      id: scope.assetId,
      projectId: scope.projectId,
    } as ContentAsset),
  ).toBe(originalKey);
  article().scheduledPublishQueueId = originalId;
  const bookedKey = await savedAssetKey(article());
  expect(bookedKey).not.toBe(originalKey);
  article().scheduledPublishQueueId = newerId;
  expect(await savedAssetKey(article())).not.toBe(bookedKey);
});
const response = {
  ...scope,
  id: originalId,
  status: "pending" as const,
  attempts: 0,
  publishAt,
  createdAt: publishAt,
};
it("confirms only the exact pending editor booking or a verified clear", async () => {
  expect(confirmedSlot([article()], article(), null)).toBe(true);
  expect(confirmedSlot([article()], article(), response)).toBe(false);
  await inspect();
  expect(confirmedSlot([article()], article(), { ...response, publishAt: offsetTime })).toBe(true);
  expect(confirmedSlot([article()], article(), null)).toBe(false);
  expect(confirmedSlot([article()], article(), { ...response, id: newerId })).toBe(false);
  expect(
    confirmedSlot([article()], article(), {
      ...response,
      publishAt: publishAt.replace("456", "457"),
    }),
  ).toBe(false);
  expect(confirmedSlot([article()], article(), { ...response, projectId: "unrelated" })).toBe(
    false,
  );
  expect(confirmedSlot([article()], article(), { ...response, assetId: "unrelated" })).toBe(false);
  expect(confirmedSlot([article(), article()], article(), response)).toBe(false);
  expect(confirmedSlot([], article(), null)).toBe(false);
  article().scheduledPublishStatus = "review_required";
  expect(confirmedSlot([article()], article(), response)).toBe(false);
});

it("compares the real PostgreSQL claim in microseconds and leaves manual reads unchanged", async () => {
  const booking = { ...original, claimedAt: "2099-12-01T10:00:01.654321Z" };
  await assertManualQueueClear(owner, scope);
  await insert(originalId, publishAt, "publishing");
  await expect(assertManualQueueClear(owner, scope)).rejects.toThrow("schedule_unconfirmed");
  checkClaim = true;
  await expect(assertPublishingBooking(owner, scope, booking)).rejects.toMatchObject({
    publicationHold: true,
  });
  await db.query("UPDATE scheduled_publishes SET claimed_at=$1 WHERE id=$2", [
    booking.claimedAt,
    originalId,
  ]);
  await assertPublishingBooking(owner, scope, booking);
  await db.query(
    "UPDATE scheduled_publishes SET claimed_at=claimed_at+interval '1 microsecond' WHERE id=$1",
    [originalId],
  );
  await expect(assertPublishingBooking(owner, scope, booking)).rejects.toMatchObject({
    permanent: true,
    publicationHold: true,
  });
  expect(patchCount()).toBe(0);
  expect(h.update).not.toHaveBeenCalled();
});

it.each([true, false])("permits one cancellation result when submitted twice, legacy=%s", async (legacy) => {
  const snapshot = await inspect("pending", legacy);
  const responses = await Promise.allSettled([
    cancelConfirmedBooking(owner, snapshot),
    cancelConfirmedBooking(owner, snapshot),
  ]);
  expect(responses.filter((r) => r.status === "fulfilled")).toEqual([
    { status: "fulfilled", value: { cancelled: true } },
  ]);
  const denied = responses.find((r) => r.status === "rejected");
  expect(denied?.status === "rejected" && denied.reason.message).toBe("schedule_changed");
  expect(await queue()).toEqual([{ id: originalId, status: "cancelled" }]);
  expect(article().scheduledPublishAt).toBeUndefined();
  expect(h.update).toHaveBeenCalledOnce();
});

it.each([true, false])("never clears a saved replacement while a cancellation reply is late, legacy=%s", async (legacy) => {
  const snapshot = await inspect("pending", legacy);
  beforePatchReply = async () => {
    await replacement();
    rev++;
    Object.assign(article(), {
      scheduledPublishQueueId: newerId,
      scheduledPublishAt: publishAt,
      scheduledPublishStatus: "pending",
    });
  };
  await expect(cancelConfirmedBooking(owner, snapshot)).rejects.toThrow("schedule_changed");
  expect(await queue()).toEqual(replaced);
  expect(article().scheduledPublishQueueId).toBe(newerId);
  expect(article().scheduledPublishStatus).toBe("pending");
  expect(h.update).not.toHaveBeenCalled();
  expect(patchCount()).toBe(1);
});

function failedEdit() {
  const marker = { queueId: originalId, publishAt };
  Object.assign(article(), {
    wordpressPostId: 77,
    liveUrl: "https://example.invalid/a",
    livePublishStatus: "published",
    scheduledPublishStatus: "failed",
    scheduledPublishError: "Previous edit failed",
    scheduledUpdateFailure: marker,
  });
  return marker;
}

it("supersedes a failed update only with a confirmed new booking at the same time", async () => {
  const failure = failedEdit();
  await insert(originalId, publishAt, "failed");
  await insert(newerId, publishAt, "pending");
  const hash = "a".repeat(64);
  const intent = scheduledUpdateIntent(article(), newerId, hash)!;
  await mirrorConfirmedBooking(owner, { ...original, queueId: newerId }, intent);
  expect(article().scheduledUpdateFailure).toBeUndefined();
  expect(article().scheduledPublishError).toBeUndefined();
  expect(article().scheduledPublishQueueId).toBe(newerId);
  expect(article().scheduledPublishStatus).toBe("pending");
  expect(article().scheduledPublishedUpdate).toEqual(intent);
  expect(updateRefusal(article(), intent, hash)).toBeNull();
  expect(article().wordpressPostId).toBe(77);
  expect(await queue()).toEqual([
    { id: failure.queueId, status: "failed" },
    { id: newerId, status: "pending" },
  ]);
  expect(patchCount()).toBe(0);
});

it("keeps the previous failure when the requested replacement is no longer pending", async () => {
  const failure = failedEdit();
  await insert(originalId, publishAt, "failed");
  await insert(newerId, publishAt, "review_required");
  const intent = scheduledUpdateIntent(article(), newerId, "a".repeat(64));
  await expect(mirrorConfirmedBooking(owner, { ...original, queueId: newerId }, intent))
    .rejects.toThrow("schedule_changed");
  expect(article().scheduledUpdateFailure).toEqual(failure);
  expect(article().scheduledPublishError).toBe("Previous edit failed");
  expect(h.update).not.toHaveBeenCalled();
  expect(patchCount()).toBe(0);
});

it("never treats an unresolved failed edit as a fresh automatic draft", async () => {
  const marker = { queueId: originalId, publishAt };
  Object.assign(article(), { autoSchedulerPlannedAt: publishAt, scheduledUpdateFailure: marker });
  await insert(newerId, publishAt, "pending");
  await expect(mirrorAutomaticBooking(owner, scope, publishAt)).rejects.toThrow("schedule_changed");
  expect(article().scheduledUpdateFailure).toEqual(marker);
  expect(h.update).not.toHaveBeenCalled();
  expect(patchCount()).toBe(0);
});
