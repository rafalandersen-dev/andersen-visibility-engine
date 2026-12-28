import { beforeEach, describe, expect, it, vi } from "vitest";
const mocked = vi.hoisted(() => ({
  rpc: vi.fn(),
  update: vi.fn(),
  match: vi.fn(),
  select: vi.fn(),
  publish: vi.fn(),
  failure: vi.fn(),
}));
vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: { rpc: mocked.rpc, from: () => ({ update: mocked.update }) },
}));
vi.mock("./publish.server", () => ({
  publishAssetServerSide: mocked.publish,
  recordScheduledPublishFailure: mocked.failure,
  isPermanentPublishError: (e: { preflightCapacity?: boolean }) => !e.preflightCapacity,
}));
import { PublishPreflightCapacityError } from "./publish-outcome";
import { runScheduledPublishes } from "./publish-cron.server";
const claim = {
  status: "publishing",
  claimed_at: "2026-09-10T10:00:00.123456Z",
};
const slot = { ...claim, publish_at: "2026-09-10T09:59:00Z" };
const row = { ...slot, id: "row", user_id: "owner", project_id: "p", asset_id: "a", attempts: 1 };
beforeEach(() => {
  vi.resetAllMocks();
  mocked.update.mockImplementation((patch) => ({
    match: (fields: Record<string, string>) => {
      mocked.match(fields);
      return { select: (columns: string) => mocked.select(columns, fields, patch) };
    },
  }));
  mocked.select.mockImplementation(async (_columns, fields, patch) => ({
    data: [{ id: fields.id, status: patch.status }],
    error: null,
  }));
  mocked.failure.mockResolvedValue(undefined);
  mocked.rpc.mockImplementation(async (name) => ({
    data:
      name === "claim_bound_scheduled_publishes"
        ? [
            {
              ...row,
              approved_version_hash: "a".repeat(64),
              approved_dispatch: { isUpdate: false },
            },
          ]
        : [],
    error: null,
  }));
});
describe("scheduled publication refresh budget", () => {
  it("starts all twenty due rows before awaiting slow source checks, and records every outcome", async () => {
    const rows = Array.from({ length: 20 }, (_, i) => ({
      ...slot,
      id: `row${i}`,
      user_id: `owner${i}`,
      project_id: "p",
      asset_id: `a${i}`,
      attempts: 1,
    }));
    mocked.rpc.mockImplementation(async (name) => ({
      data: name === "claim_bound_scheduled_publishes" ? rows : [],
      error: null,
    }));
    let release!: () => void;
    const stalled = new Promise<void>((resolve) => {
      release = resolve;
    });
    mocked.publish.mockImplementation(async () => {
      await stalled;
      return { publishedAt: "2026-09-10T10:00:00Z", platform: "wordpress" };
    });
    const run = runScheduledPublishes(20);
    await vi.waitFor(() => expect(mocked.publish).toHaveBeenCalledTimes(20));
    expect(mocked.update).not.toHaveBeenCalled();
    expect(mocked.rpc).toHaveBeenCalledWith("claim_bound_scheduled_publishes", {
      batch_size: 20,
      max_attempts: 3,
    });
    release();
    expect(await run).toMatchObject({ claimed: 20, published: 20 });
    expect(mocked.update).toHaveBeenCalledTimes(20);
    expect(mocked.rpc.mock.calls.at(-1)?.[0]).toBe("record_cron_heartbeat");
  });
  it("parks a refused send for review without clearing the queued date or update intent", async () => {
    mocked.publish.mockRejectedValue(
      Object.assign(new Error("Earlier send needs review"), {
        permanent: true,
        publicationHold: true,
      }),
    );
    expect(await runScheduledPublishes()).toMatchObject({ published: 0, failed: 1, retrying: 0 });
    expect(mocked.failure).not.toHaveBeenCalled();
    expect(mocked.update).toHaveBeenCalledOnce();
    expect(mocked.update).toHaveBeenCalledWith(
      expect.objectContaining({ status: "review_required", retry_after: null }),
    );
    expect(mocked.match).toHaveBeenCalledWith({
      ...slot,
      id: "row",
      user_id: "owner",
      project_id: "p",
      asset_id: "a",
    });
  });
  it("does not claim a review hold when its old claim was already reaped", async () => {
    mocked.publish.mockRejectedValue(
      Object.assign(new Error("lost"), { permanent: true, publicationHold: true }),
    );
    mocked.select.mockResolvedValue({ data: [], error: null });
    expect(await runScheduledPublishes()).toMatchObject({
      published: 0,
      failed: 0,
      recordingFailed: 1,
    });
    expect(mocked.failure).not.toHaveBeenCalled();
  });
  it("retires a manually published first send without reporting a new publication", async () => {
    mocked.publish.mockResolvedValue({
      alreadyLive: true,
      liveUrl: "https://site.example/article",
    });
    expect(await runScheduledPublishes()).toMatchObject({
      published: 0,
      alreadyLive: 1,
      recordingFailed: 0,
    });
    expect(mocked.update).toHaveBeenCalledWith(expect.objectContaining({ status: "cancelled" }));
    expect(mocked.update.mock.calls[0][0]).not.toHaveProperty("published_at");
  });
  it("bounds caller requests and does not let one failed row prevent other publications", async () => {
    mocked.rpc.mockImplementation(async (name) => ({
      data:
        name === "claim_bound_scheduled_publishes"
          ? [
              {
                ...slot,
                id: "held",
                user_id: "owner",
                project_id: "p",
                asset_id: "held",
                attempts: 1,
              },
              {
                ...slot,
                id: "ready",
                user_id: "other",
                project_id: "p",
                asset_id: "ready",
                attempts: 1,
              },
            ]
          : [],
      error: null,
    }));
    mocked.publish.mockImplementation(async (_owner, asset) => {
      if (asset === "held")
        throw Object.assign(new Error("Source facts need review"), { sourceHold: true });
      return { publishedAt: "2026-09-10T10:00:00Z", platform: "wordpress" };
    });
    expect(await runScheduledPublishes(1000)).toMatchObject({
      claimed: 2,
      published: 1,
      failed: 1,
    });
    expect(mocked.rpc).toHaveBeenCalledWith("claim_bound_scheduled_publishes", {
      batch_size: 20,
      max_attempts: 3,
    });
    expect(mocked.update).toHaveBeenCalledTimes(2);
  });
  it("records a source deadline hold before completing the request heartbeat", async () => {
    mocked.publish.mockRejectedValue(
      Object.assign(new Error("Source facts need review"), { sourceHold: true }),
    );
    expect(await runScheduledPublishes()).toMatchObject({ claimed: 1, failed: 1, retrying: 0 });
    expect(mocked.failure).toHaveBeenCalledExactlyOnceWith(
      "owner",
      "a",
      "Source facts need review",
      true,
      true,
      "p",
      { queueId: row.id, publishAt: row.publish_at },
    );
    expect(mocked.update).toHaveBeenCalledWith(expect.objectContaining({ status: "failed" }));
    expect(mocked.rpc.mock.calls.at(-1)?.[0]).toBe("record_cron_heartbeat");
  });
});

it("defers preflight failures with a separate retry budget and preserves connector attempts", async () => {
  mocked.rpc.mockImplementation(async (name) => ({
    data: name === "claim_bound_scheduled_publishes" ? [{ ...row, attempts: 3 }] : [],
    error: null,
  }));
  const error = new PublishPreflightCapacityError();
  mocked.publish.mockRejectedValue(error);
  expect(await runScheduledPublishes()).toMatchObject({ retrying: 1, failed: 0 });
  expect(mocked.update).toHaveBeenCalledExactlyOnceWith({
    status: "pending",
    updated_at: expect.any(String),
    last_error: error.message,
    attempts: 2,
    preflight_attempts: 1,
    preflight_started_at: expect.any(String),
    retry_after: expect.any(String),
  });
  expect(mocked.failure).toHaveBeenCalledExactlyOnceWith(
    "owner",
    "a",
    error.message,
    false,
    false,
    "p",
    { queueId: row.id, publishAt: row.publish_at },
  );
});

it("passes the claimed queue row id so only that row can authorise a live update", async () => {
  mocked.publish.mockResolvedValue({ publishedAt: "2026-09-12T12:00:00Z", platform: "wordpress" });
  await runScheduledPublishes();
  expect(mocked.publish).toHaveBeenCalledExactlyOnceWith("owner", "a", {
    actor: { actorId: "owner", initiator: "scheduler" },
    projectId: "p",
    queueId: "row",
    claimedAt: claim.claimed_at,
    scheduledBooking: { queueId: row.id, publishAt: row.publish_at },
    approvedVersionHash: "a".repeat(64),
    approvedUpdate: false,
  });
});

it.each(["attempts", "age"])("parks unavailable preflight after its %s limit", async (limit) => {
  mocked.rpc.mockImplementation(async (name) => ({
    data:
      name === "claim_bound_scheduled_publishes"
        ? [
            {
              ...row,
              preflight_attempts: limit === "attempts" ? 11 : 1,
              preflight_started_at: new Date(
                Date.now() - (limit === "age" ? 25 : 1) * 3600000,
              ).toISOString(),
            },
          ]
        : [],
    error: null,
  }));
  mocked.publish.mockRejectedValue(new PublishPreflightCapacityError());
  expect(await runScheduledPublishes()).toMatchObject({ failed: 1, retrying: 0 });
  expect(mocked.update).toHaveBeenCalledWith(
    expect.objectContaining({ status: "failed", retry_after: null }),
  );
});
it("backs off repeated preflight failures without changing the requested publication date", async () => {
  mocked.rpc.mockImplementation(async (name) => ({
    data:
      name === "claim_bound_scheduled_publishes"
        ? [
            {
              ...row,
              preflight_attempts: 5,
            },
          ]
        : [],
    error: null,
  }));
  mocked.publish.mockRejectedValue(new PublishPreflightCapacityError());
  const before = Date.now();
  await runScheduledPublishes();
  const patch = mocked.update.mock.calls[0][0];
  expect(Date.parse(patch.retry_after) - before).toBeGreaterThanOrEqual(32 * 60000);
  expect(patch).not.toHaveProperty("publish_at");
});

it.each(["returned error", "rejection"])(
  "does not reinterpret a published result after queue %s",
  async (failure) => {
    mocked.publish.mockResolvedValue({
      publishedAt: "2026-09-12T12:00:00Z",
      platform: "wordpress",
    });
    if (failure === "returned error")
      mocked.select.mockResolvedValue({ error: { message: "unavailable" } });
    else mocked.select.mockRejectedValue(new Error("unavailable"));
    expect(await runScheduledPublishes()).toMatchObject({
      claimed: 1,
      published: 0,
      failed: 0,
      retrying: 0,
      recordingFailed: 1,
    });
    expect(mocked.publish).toHaveBeenCalledOnce();
    expect(mocked.failure).not.toHaveBeenCalled();
    expect(mocked.update).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ status: "published" }),
    );
    expect(mocked.rpc).toHaveBeenLastCalledWith(
      "record_cron_heartbeat",
      expect.objectContaining({ summary: expect.objectContaining({ recordingFailed: 1 }) }),
    );
  },
);

it.each(["source hold", "preflight retry"])(
  "reports an unrecorded %s without claiming a saved queue outcome",
  async (outcome) => {
    mocked.publish.mockRejectedValue(
      outcome === "source hold"
        ? Object.assign(new Error("Source facts need review"), { sourceHold: true })
        : new PublishPreflightCapacityError(),
    );
    mocked.select.mockRejectedValue(new Error("unavailable"));
    expect(await runScheduledPublishes()).toMatchObject({
      published: 0,
      failed: 0,
      retrying: 0,
      recordingFailed: 1,
    });
    expect(mocked.failure).not.toHaveBeenCalled();
    expect(mocked.update).toHaveBeenCalledOnce();
    expect(mocked.rpc.mock.calls.at(-1)?.[0]).toBe("record_cron_heartbeat");
  },
);

it.each(["late success", "late rejection"])(
  "bounds a stalled queue write while preserving healthy rows and %s",
  async (outcome) => {
    vi.useFakeTimers();
    let resolve!: (value: { error: null }) => void;
    let reject!: (error: Error) => void;
    mocked.rpc.mockImplementation(async (name) => ({
      data:
        name === "claim_bound_scheduled_publishes"
          ? [
              {
                ...slot,
                id: "slow",
                user_id: "owner",
                project_id: "p",
                asset_id: "a",
                attempts: 1,
              },
              {
                ...slot,
                id: "ready",
                user_id: "other",
                project_id: "p",
                asset_id: "b",
                attempts: 1,
              },
            ]
          : [],
      error: null,
    }));
    mocked.publish.mockResolvedValue({
      publishedAt: "2026-09-12T12:00:00Z",
      platform: "wordpress",
    });
    mocked.select.mockImplementation((_column, { id }, { status }) =>
      id === "slow"
        ? new Promise((yes, no) => {
            resolve = yes;
            reject = no;
          })
        : Promise.resolve({ data: [{ id, status }], error: null }),
    );
    try {
      const run = runScheduledPublishes();
      await vi.advanceTimersByTimeAsync(9_999);
      expect(mocked.publish).toHaveBeenCalledTimes(2);
      expect(mocked.update).toHaveBeenCalledTimes(2);
      expect(mocked.rpc.mock.calls.some(([name]) => name === "record_cron_heartbeat")).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const summary = await run;
      expect(summary).toMatchObject({
        claimed: 2,
        published: 1,
        recordingFailed: 1,
        retrying: 0,
        failed: 0,
      });
      expect(mocked.rpc.mock.calls.at(-1)?.[0]).toBe("record_cron_heartbeat");
      if (outcome === "late success") resolve({ error: null });
      else reject(new Error("late failure"));
      await vi.advanceTimersByTimeAsync(0);
      expect(summary).toMatchObject({ published: 1, recordingFailed: 1 });
      expect(mocked.failure).not.toHaveBeenCalled();
      expect(mocked.publish).toHaveBeenCalledTimes(2);
      expect(mocked.update).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  },
);

it.each(["acknowledged", "returned error", "rejected", "missing response"])(
  "reports %s heartbeat without changing publication outcome",
  async (outcome) => {
    mocked.publish.mockResolvedValue({
      publishedAt: "2026-09-12T12:00:00Z",
      platform: "wordpress",
    });
    const original = mocked.rpc.getMockImplementation()!;
    mocked.rpc.mockImplementation(async (name, ...args) => {
      if (name !== "record_cron_heartbeat") return original(name, ...args);
      if (outcome === "rejected") throw new Error("unavailable");
      if (outcome === "missing response") return undefined;
      return {
        data: null,
        error: outcome === "returned error" ? { message: "unavailable" } : null,
      };
    });
    expect(await runScheduledPublishes()).toMatchObject({
      published: 1,
      recordingFailed: 0,
      heartbeatRecorded: outcome === "acknowledged",
    });
    expect(mocked.publish).toHaveBeenCalledOnce();
    expect(mocked.update).toHaveBeenCalledOnce();
    expect(mocked.failure).not.toHaveBeenCalled();
  },
);

it("returns completed batch results when heartbeat acknowledgement stalls", async () => {
  vi.useFakeTimers();
  let finish!: (value: { data: null; error: null }) => void;
  const original = mocked.rpc.getMockImplementation()!;
  mocked.rpc.mockImplementation((name, ...args) =>
    name === "record_cron_heartbeat"
      ? new Promise((resolve) => {
          finish = resolve;
        })
      : original(name, ...args),
  );
  mocked.publish.mockResolvedValue({ publishedAt: "2026-09-12T12:00:00Z", platform: "wordpress" });
  try {
    const pending = runScheduledPublishes();
    await vi.advanceTimersByTimeAsync(10_000);
    const result = await pending;
    expect(result).toMatchObject({ published: 1, heartbeatRecorded: false });
    finish({ data: null, error: null });
    await vi.advanceTimersByTimeAsync(0);
    expect(result.heartbeatRecorded).toBe(false);
    expect(mocked.publish).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

describe("exact scheduled claim outcomes", () => {
  it.each([
    { publish_at: undefined },
    { publish_at: "invalid" },
    { claimed_at: null },
    { claimed_at: undefined },
    { claimed_at: "invalid" },
    { claimed_at: "2026-11-30" },
    { status: "pending" },
    { status: undefined },
    { id: "" },
    { user_id: null },
    { project_id: undefined },
    { asset_id: " " },
    { attempts: 0 },
    { attempts: 4 },
  ])("rejects malformed or inactive RPC rows %o before dispatch", async (change) => {
    mocked.rpc.mockImplementation(async (name) => ({
      data: name === "claim_bound_scheduled_publishes" ? [{ ...row, ...change }] : [],
      error: null,
    }));
    expect(await runScheduledPublishes()).toMatchObject({
      claimed: 1,
      recordingFailed: 1,
      published: 0,
      failed: 0,
      retrying: 0,
    });
    expect(mocked.publish).not.toHaveBeenCalled();
    expect(mocked.update).not.toHaveBeenCalled();
    expect(mocked.failure).not.toHaveBeenCalled();
  });

  it.each(["published", "cancelled", "pending", "failed", "review_required"])(
    "keeps a stale %s outcome out of the newer claim",
    async (status) => {
      if (status === "published")
        mocked.publish.mockResolvedValue({ publishedAt: "2026-09-10T10:10:00Z" });
      else if (status === "cancelled") mocked.publish.mockResolvedValue({ alreadyLive: true });
      else if (status === "pending")
        mocked.publish.mockRejectedValue(new PublishPreflightCapacityError());
      else
        mocked.publish.mockRejectedValue(
          Object.assign(new Error("refused"), { publicationHold: status === "review_required" }),
        );
      mocked.select.mockResolvedValue({ data: [], error: null });
      expect(await runScheduledPublishes()).toMatchObject({
        claimed: 1,
        recordingFailed: 1,
        published: 0,
        failed: 0,
        retrying: 0,
        alreadyLive: 0,
      });
      expect(mocked.match).toHaveBeenCalledExactlyOnceWith({
        ...slot,
        id: row.id,
        user_id: row.user_id,
        project_id: row.project_id,
        asset_id: row.asset_id,
      });
      expect(mocked.select).toHaveBeenCalledExactlyOnceWith(
        "id,status",
        expect.anything(),
        expect.objectContaining({ status }),
      );
      expect(mocked.publish).toHaveBeenCalledOnce();
      expect(mocked.failure).not.toHaveBeenCalled();
    },
  );
  it.each([
    { data: null },
    { data: [{ id: "other", status: "pending" }] },
    { data: [{ id: "row" }] },
    { data: [{ id: "row", status: "published" }] },
    {
      data: [
        { id: "row", status: "pending" },
        { id: "row", status: "pending" },
      ],
    },
  ])("does not accept an invalid queue acknowledgement %o", async ({ data }) => {
    mocked.publish.mockRejectedValue(new PublishPreflightCapacityError());
    mocked.select.mockResolvedValue({ data, error: null });
    expect(await runScheduledPublishes()).toMatchObject({
      recordingFailed: 1,
      retrying: 0,
      failed: 0,
    });
    expect(mocked.failure).not.toHaveBeenCalled();
  });
  it("counts a retry converted to review without overwriting the trigger's workspace hold", async () => {
    mocked.publish.mockRejectedValue(new PublishPreflightCapacityError());
    mocked.select.mockResolvedValue({
      data: [{ id: "row", status: "review_required" }],
      error: null,
    });
    expect(await runScheduledPublishes()).toMatchObject({
      recordingFailed: 0,
      retrying: 0,
      failed: 1,
    });
    expect(mocked.failure).not.toHaveBeenCalled();
  });
});

describe("interrupted booking notifications", () => {
  const old = {
    id: "00000000-0000-4000-8000-000000000033",
    user_id: "00000000-0000-4000-8000-000000000044",
    project_id: "project",
    asset_id: "post",
    publish_at: "2026-10-25T02:10:30.000001+02:00",
    claimed_at: "2026-10-25T02:10:32.000099+02:00",
    last_error: "Publishing was interrupted",
  };
  function clean(data: unknown, error: unknown = null) {
    mocked.rpc.mockImplementation(async (name) => {
      if (name === "reap_identified_scheduled_publishes_v2") return { data, error };
      if (name === "claim_bound_scheduled_publishes" || name === "record_cron_heartbeat")
        return { data: [], error: null };
      throw Error("unexpected cleanup fallback");
    });
  }
  it.each([null, {}, "unavailable"])(
    "refuses an unconfirmed cleanup reply %j before claiming jobs",
    async (data) => {
      clean(data);
      await expect(runScheduledPublishes()).rejects.toThrow("scheduled_cleanup_unconfirmed");
      expect(mocked.rpc).toHaveBeenCalledExactlyOnceWith("reap_identified_scheduled_publishes_v2");
      expect(mocked.failure).not.toHaveBeenCalled();
    },
  );
  it("does not consume rows returned with an error", async () => {
    clean([old], { message: "unconfirmed" });
    await expect(runScheduledPublishes()).rejects.toThrow("scheduled_cleanup_unconfirmed");
    expect(mocked.failure).not.toHaveBeenCalled();
    expect(mocked.publish).not.toHaveBeenCalled();
  });
  it.each([
    { user_id: old.user_id, asset_id: old.asset_id, last_error: old.last_error },
    { ...old, asset_id: " " },
    { ...old, project_id: "" },
    { ...old, user_id: "invalid" },
    { ...old, id: null },
    { ...old, publish_at: "invalid" },
    { ...old, claimed_at: undefined },
    { ...old, last_error: "" },
  ])("quarantines an incomplete response while reporting a valid independent row", async (bad) => {
    clean([bad, old]);
    expect(await runScheduledPublishes()).toMatchObject({
      reaped: 1,
      recordingFailed: 1,
      claimed: 0,
    });
    expect(mocked.failure).toHaveBeenCalledExactlyOnceWith(
      old.user_id,
      old.asset_id,
      old.last_error,
      true,
      false,
      old.project_id,
      { queueId: old.id, publishAt: old.publish_at },
    );
    expect(mocked.publish).not.toHaveBeenCalled();
  });
  it("keeps a failed editor notification separate from a send and continues the batch", async () => {
    clean([old, { ...old, id: "00000000-0000-4000-8000-000000000055", asset_id: "other" }]);
    mocked.failure.mockRejectedValueOnce(new Error("workspace conflict"));
    expect(await runScheduledPublishes()).toMatchObject({
      reaped: 2,
      recordingFailed: 1,
      published: 0,
      retrying: 0,
    });
    expect(mocked.failure).toHaveBeenCalledTimes(2);
    expect(mocked.update).not.toHaveBeenCalled();
    expect(mocked.publish).not.toHaveBeenCalled();
    expect(mocked.rpc).toHaveBeenLastCalledWith(
      "record_cron_heartbeat",
      expect.objectContaining({ summary: expect.objectContaining({ recordingFailed: 1 }) }),
    );
  });
});

it.each([null, {}, "missing"])(
  "does not report a healthy empty queue for an unconfirmed claim response %j",
  async (response) => {
    mocked.rpc.mockImplementation(async (name) => ({
      data: name === "claim_bound_scheduled_publishes" ? response : [],
      error: null,
    }));
    await expect(runScheduledPublishes()).rejects.toThrow("claim_failed");
    expect(mocked.rpc).toHaveBeenCalledTimes(2);
    expect(mocked.publish).not.toHaveBeenCalled();
    expect(mocked.update).not.toHaveBeenCalled();
  },
);
