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
vi.mock("./publish.server", async () => ({
  publishAssetServerSide: mocked.publish,
  recordScheduledPublishFailure: mocked.failure,
  isPermanentPublishError: (await import("./publish-outcome")).isPermanentPublishError,
}));
import {
  PublishPreflightCapacityError,
  PublishTransportError,
  PublishNotPossibleError,
} from "./publish-outcome";
import { runScheduledPublishes } from "./publish-cron.server";
const uid = (n: number) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const owner = uid(1);
const claim = {
  status: "publishing",
  claimed_at: "2026-09-10T10:00:00.123456Z",
};
const slot = { ...claim, publish_at: "2026-09-10T09:59:00Z" };
const row = { ...slot, id: uid(2), user_id: owner, project_id: "p", asset_id: "a", attempts: 1 };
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
    data: name === "claim_scheduled_publishes" ? [row] : [],
    error: null,
  }));
});
describe("scheduled publication refresh budget", () => {
  it("starts all twenty due rows before awaiting slow source checks, and records every outcome", async () => {
    const rows = Array.from({ length: 20 }, (_, i) => ({
      ...slot,
      id: uid(100 + i),
      user_id: uid(200 + i),
      project_id: "p",
      asset_id: `a${i}`,
      attempts: 1,
    }));
    mocked.rpc.mockImplementation(async (name) => ({
      data: name === "claim_scheduled_publishes" ? rows : [],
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
    expect(mocked.rpc).toHaveBeenCalledWith("claim_scheduled_publishes", {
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
      id: row.id,
      user_id: owner,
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
  it("bounds caller requests and does not let one failed row prevent other publications", async () => {
    mocked.rpc.mockImplementation(async (name) => ({
      data:
        name === "claim_scheduled_publishes"
          ? [
              {
                ...slot,
                id: uid(4),
                user_id: owner,
                project_id: "p",
                asset_id: "held",
                attempts: 1,
              },
              {
                ...slot,
                id: uid(5),
                user_id: uid(3),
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
        throw Object.assign(new PublishNotPossibleError("Source facts need review"), {
          sourceHold: true,
        });
      return { publishedAt: "2026-09-10T10:00:00Z", platform: "wordpress" };
    });
    expect(await runScheduledPublishes(1000)).toMatchObject({
      claimed: 2,
      published: 1,
      failed: 1,
    });
    expect(mocked.rpc).toHaveBeenCalledWith("claim_scheduled_publishes", {
      batch_size: 20,
      max_attempts: 3,
    });
    expect(mocked.update).toHaveBeenCalledTimes(2);
  });
  it("records a source deadline hold before completing the request heartbeat", async () => {
    mocked.publish.mockRejectedValue(
      Object.assign(new PublishNotPossibleError("Source facts need review"), { sourceHold: true }),
    );
    expect(await runScheduledPublishes()).toMatchObject({ claimed: 1, failed: 1, retrying: 0 });
    expect(mocked.failure).toHaveBeenCalledExactlyOnceWith(
      owner,
      "a",
      "Source facts need review",
      true,
      true,
      "p",
      { queueId: row.id, publishAt: row.publish_at, delivery: expect.any(Object) },
    );
    expect(mocked.update).toHaveBeenCalledWith(expect.objectContaining({ status: "failed" }));
    expect(mocked.rpc.mock.calls.at(-1)?.[0]).toBe("record_cron_heartbeat");
  });
});

it("defers preflight failures with a separate retry budget and preserves connector attempts", async () => {
  mocked.rpc.mockImplementation(async (name) => ({
    data: name === "claim_scheduled_publishes" ? [{ ...row, attempts: 3 }] : [],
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
    owner,
    "a",
    error.message,
    false,
    false,
    "p",
    { queueId: row.id, publishAt: row.publish_at, delivery: expect.any(Object) },
  );
});

it("passes the original queue, slot and exact claim timestamp to the scheduled publisher", async () => {
  mocked.publish.mockResolvedValue({ publishedAt: "2026-09-12T12:00:00Z", platform: "wordpress" });
  await runScheduledPublishes();
  expect(mocked.publish).toHaveBeenCalledExactlyOnceWith(owner, "a", {
    actor: { actorId: owner, initiator: "scheduler" },
    projectId: "p",
    queueId: row.id,
    publishAt: row.publish_at,
    claimedAt: row.claimed_at,
    delivery: expect.any(Object),
  });
});

it.each(["attempts", "age"])("parks unavailable preflight after its %s limit", async (limit) => {
  mocked.rpc.mockImplementation(async (name) => ({
    data:
      name === "claim_scheduled_publishes"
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
      name === "claim_scheduled_publishes"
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
        ? Object.assign(new PublishNotPossibleError("Source facts need review"), {
            sourceHold: true,
          })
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
        name === "claim_scheduled_publishes"
          ? [
              {
                ...slot,
                id: uid(6),
                user_id: owner,
                project_id: "p",
                asset_id: "a",
                attempts: 1,
              },
              {
                ...slot,
                id: uid(5),
                user_id: uid(3),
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
      id === uid(6)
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
    { id: "wrong" },
    { user_id: "wrong" },
    { asset_id: "" },
    { project_id: " " },
    { publish_at: "2026-09-10T10:00:00.123457Z" },
    { publish_at: "2026-09-10T10:00:01Z" },
    { claimed_at: "2026-09-10T10:00:00.1234567Z" },
    { preflight_attempts: 13 },
    { preflight_attempts: -1 },
    { preflight_started_at: "yesterday" },
    { user_id: null },
    { project_id: undefined },
    { asset_id: " " },
    { attempts: 0 },
    { attempts: "1" },
    { attempts: 1.5 },
    { attempts: 4 },
  ])("rejects malformed or inactive RPC rows %o before dispatch", async (change) => {
    mocked.rpc.mockImplementation(async (name) => ({
      data: name === "claim_scheduled_publishes" ? [{ ...row, ...change }] : [],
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

  it.each(["published", "pending", "failed", "review_required"])(
    "keeps a stale %s outcome out of the newer claim",
    async (status) => {
      if (status === "published")
        mocked.publish.mockResolvedValue({ publishedAt: "2026-09-10T10:10:00Z" });
      else if (status === "pending")
        mocked.publish.mockRejectedValue(new PublishPreflightCapacityError());
      else
        mocked.publish.mockRejectedValue(
          Object.assign(new PublishNotPossibleError("refused"), {
            publicationHold: status === "review_required",
          }),
        );
      mocked.select.mockResolvedValue({ data: [], error: null });
      expect(await runScheduledPublishes()).toMatchObject({
        claimed: 1,
        recordingFailed: 1,
        published: 0,
        failed: 0,
        retrying: 0,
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
    { data: [{ id: row.id }] },
    { data: [{ id: row.id, status: "published" }] },
    {
      data: [
        { id: row.id, status: "pending" },
        { id: row.id, status: "pending" },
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
      data: [{ id: row.id, status: "review_required" }],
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

it.each([null, {}, "missing"])(
  "does not report a healthy empty queue for an unconfirmed claim response %j",
  async (response) => {
    mocked.rpc.mockImplementation(async (name) => ({
      data: name === "claim_scheduled_publishes" ? response : [],
      error: null,
    }));
    await expect(runScheduledPublishes()).rejects.toThrow("claim_failed");
    expect(mocked.rpc).toHaveBeenCalledTimes(2);
    expect(mocked.publish).not.toHaveBeenCalled();
    expect(mocked.update).not.toHaveBeenCalled();
  },
);

const independent = { ...row, id: uid(8), user_id: uid(9), asset_id: "independent" };
const published = { publishedAt: "2026-09-10T10:01:00Z", platform: "wordpress" };
function reply(name: string, result: unknown) {
  const original = mocked.rpc.getMockImplementation()!;
  mocked.rpc.mockImplementation((fn, ...args) =>
    fn === name ? Promise.resolve(result) : original(fn, ...args),
  );
}
function claims(data: unknown) {
  reply("claim_scheduled_publishes", { data, error: null });
}

describe("claim proof and capacity", () => {
  it.each(
    [
      [{ ...row }],
      [{ ...row, asset_id: "different", user_id: uid(4) }],
      [{ ...row, status: "pending", asset_id: "different" }],
      [{ ...row, id: uid(4) }],
      [
        { ...row, id: uid(4), asset_id: "b" },
        { ...row, id: uid(5), asset_id: "c" },
      ],
    ].map((others) => ({ others })),
  )("skips every ambiguous claim but allows an independent owner %o", async ({ others }) => {
    claims([row, independent, ...others]);
    mocked.publish.mockResolvedValue(published);
    expect(await runScheduledPublishes()).toMatchObject({
      claimed: 2 + others.length,
      published: 1,
      recordingFailed: 1 + others.length,
    });
    expect(mocked.publish).toHaveBeenCalledExactlyOnceWith(
      independent.user_id,
      independent.asset_id,
      expect.objectContaining({ queueId: independent.id }),
    );
    expect(mocked.update).toHaveBeenCalledOnce();
    expect(mocked.failure).not.toHaveBeenCalled();
  });
  it.each([1, 20])("rejects oversized replies before any send for batch %i", async (requested) => {
    claims(
      Array.from({ length: requested + 1 }, (_, i) => ({
        ...row,
        id: uid(200 + i),
        user_id: uid(500 + i),
        asset_id: "a" + i,
      })),
    );
    await expect(runScheduledPublishes(requested)).rejects.toThrow("claim_failed");
    expect(mocked.publish).not.toHaveBeenCalled();
    expect(mocked.update).not.toHaveBeenCalled();
    expect(mocked.failure).not.toHaveBeenCalled();
  });
  it("keeps the original offset and six-digit claim precision through the guarded patch", async () => {
    const exact = {
      ...row,
      publish_at: "2026-09-10T12:00:00.123455+02:00",
      claimed_at: "2026-09-10T10:00:00.123456+00:00",
    };
    claims([exact]);
    mocked.publish.mockResolvedValue(published);
    expect(await runScheduledPublishes()).toMatchObject({ published: 1 });
    expect(mocked.match).toHaveBeenCalledExactlyOnceWith({
      id: exact.id,
      user_id: owner,
      asset_id: exact.asset_id,
      project_id: exact.project_id,
      status: "publishing",
      claimed_at: exact.claimed_at,
      publish_at: exact.publish_at,
    });
  });
  it.each([false, undefined, { message: "ambiguous" }])(
    "requires an explicit null error for a claim %j",
    async (error) => {
      reply("claim_scheduled_publishes", { data: [row], error });
      await expect(runScheduledPublishes()).rejects.toThrow("claim_failed");
      expect(mocked.update).not.toHaveBeenCalled();
      expect(mocked.publish).not.toHaveBeenCalled();
    },
  );
  it.each([false, undefined, { message: "ambiguous" }])(
    "requires an explicit null error for an otherwise valid PATCH %j",
    async (error) => {
      mocked.publish.mockRejectedValue(new PublishNotPossibleError("Cannot send"));
      mocked.select.mockResolvedValue({ data: [{ id: row.id, status: "failed" }], error });
      expect(await runScheduledPublishes()).toMatchObject({ failed: 0, recordingFailed: 1 });
      expect(mocked.failure).not.toHaveBeenCalled();
    },
  );
});

describe("legacy cleanup has no booking identity", () => {
  const parked = { user_id: owner, asset_id: "a", last_error: "Interrupted" };
  it("counts parked rows for reconciliation without clearing a newer booking, even for the same asset", async () => {
    reply("reap_stale_scheduled_publishes", {
      data: [parked, { ...parked, asset_id: "old" }],
      error: null,
    });
    mocked.publish.mockResolvedValue(published);
    expect(await runScheduledPublishes()).toMatchObject({
      reaped: 2,
      recordingFailed: 2,
      published: 1,
      claimed: 1,
    });
    expect(mocked.failure).not.toHaveBeenCalled();
    expect(mocked.update).toHaveBeenCalledOnce();
    expect(mocked.rpc).toHaveBeenLastCalledWith(
      "record_cron_heartbeat",
      expect.objectContaining({
        summary: expect.objectContaining({ recordingFailed: 2, reaped: 2 }),
      }),
    );
  });
  it.each([
    { data: null, error: null },
    { data: [parked] },
    { data: [parked], error: { message: "unavailable" } },
  ])("holds the batch if cleanup itself is unconfirmed %o", async (response) => {
    reply("reap_stale_scheduled_publishes", response);
    await expect(runScheduledPublishes()).rejects.toThrow("scheduled_cleanup_unconfirmed");
    expect(mocked.rpc).toHaveBeenCalledExactlyOnceWith("reap_stale_scheduled_publishes");
    expect(mocked.failure).not.toHaveBeenCalled();
    expect(mocked.publish).not.toHaveBeenCalled();
  });
});

describe("editor settlement follows a confirmed queue write", () => {
  it("allows two independent claims for one owner and retains the retry budget until its last proven rejection", async () => {
    claims([row, { ...row, id: uid(4), asset_id: "b", attempts: 3 }]);
    mocked.publish.mockRejectedValue(new PublishTransportError("No article created", true, 422));
    expect(await runScheduledPublishes()).toMatchObject({
      claimed: 2,
      retrying: 1,
      failed: 1,
      published: 0,
      recordingFailed: 0,
    });
    expect(mocked.publish).toHaveBeenCalledTimes(2);
    expect(mocked.failure).toHaveBeenCalledTimes(2);
    for (const [index, entry] of mocked.publish.mock.calls.entries()) {
      const asset = entry[1],
        delivery = entry[2].delivery;
      expect(mocked.failure).toHaveBeenCalledWith(
        owner,
        asset,
        "No article created",
        asset === "b",
        false,
        "p",
        {
          queueId: entry[2].queueId,
          publishAt: slot.publish_at,
          delivery,
        },
      );
      const patch = mocked.select.mock.calls.find(([, fields]) => fields.asset_id === asset)?.[2];
      expect(patch.status).toBe(asset === "b" ? "failed" : "pending");
      expect(patch).not.toHaveProperty("attempts");
      expect(patch).not.toHaveProperty("preflight_attempts");
      expect(mocked.failure.mock.calls.find(([, id]) => id === asset)?.[6].delivery).toBe(delivery);
      expect(delivery).not.toBe(mocked.publish.mock.calls[1 - index][2].delivery);
    }
  });
  it("parks a transport failure with an unknown outcome on the first attempt", async () => {
    mocked.publish.mockRejectedValue(new PublishTransportError("Delivery unknown", false));
    expect(await runScheduledPublishes()).toMatchObject({
      failed: 1,
      retrying: 0,
      recordingFailed: 0,
    });
    expect(mocked.update).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ status: "failed", retry_after: null }),
    );
    expect(mocked.publish).toHaveBeenCalledOnce();
  });

  it.each([true, false])(
    "tracks a rejected editor write and keeps other sends independent (terminal=%s)",
    async (terminal) => {
      claims([row, independent]);
      mocked.publish
        .mockRejectedValueOnce(
          terminal ? new PublishNotPossibleError("No send") : new PublishPreflightCapacityError(),
        )
        .mockResolvedValueOnce(published);
      mocked.failure.mockRejectedValueOnce(new Error("Revision conflict"));
      expect(await runScheduledPublishes()).toMatchObject({
        claimed: 2,
        recordingFailed: 1,
        published: 1,
        failed: terminal ? 1 : 0,
        retrying: terminal ? 0 : 1,
      });
      expect(mocked.failure).toHaveBeenCalledOnce();
      expect(mocked.publish).toHaveBeenCalledTimes(2);
      expect(mocked.select.mock.invocationCallOrder[0]).toBeLessThan(
        mocked.failure.mock.invocationCallOrder[0],
      );
      const original = mocked.publish.mock.calls[0][2].delivery;
      expect(original).toBeDefined();
      expect(mocked.failure.mock.calls[0][6].delivery).toBe(original);
      expect(mocked.publish.mock.calls[1][2].delivery).not.toBe(original);
      expect(mocked.rpc).toHaveBeenLastCalledWith(
        "record_cron_heartbeat",
        expect.objectContaining({ summary: expect.objectContaining({ recordingFailed: 1 }) }),
      );
    },
  );
  it("does not mutate the editor while a failure result is unacknowledged, even after a timeout", async () => {
    vi.useFakeTimers();
    try {
      let late!: () => void;
      mocked.publish.mockRejectedValue(new PublishNotPossibleError("Rejected"));
      mocked.select.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            late = () => resolve({ data: [{ id: row.id, status: "failed" }], error: null });
          }),
      );
      const run = runScheduledPublishes();
      await vi.advanceTimersByTimeAsync(9999);
      expect(mocked.select).toHaveBeenCalledOnce();
      expect(mocked.failure).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(await run).toMatchObject({ recordingFailed: 1, failed: 0 });
      late();
      await vi.advanceTimersByTimeAsync(0);
      expect(mocked.failure).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
