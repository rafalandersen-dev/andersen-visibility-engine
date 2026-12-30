import { beforeEach, describe, expect, it, vi } from "vitest";
const mocked = vi.hoisted(() => ({
  rpc: vi.fn(),
  update: vi.fn(),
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
const bookedAt = "2026-09-10T09:00:00+00:00";
const currentClaim = { status: "publishing", publish_at: bookedAt, claimed_at: bookedAt };
const claim = {
  id: "row",
  ...currentClaim,
  user_id: "owner",
  project_id: "p",
  asset_id: "a",
  attempts: 1,
};
const acknowledged = (id: string, status: string) => ({ data: [{ id, status }], error: null });

beforeEach(() => {
  vi.resetAllMocks();
  // Each concurrent update owns its own predicate, including its original
  // attempt number even when the patch refunds a preflight attempt.
  mocked.update.mockImplementation(({ status }) => {
    const filters: Record<string, unknown> = {};
    return {
      eq(key: string, value: unknown) {
        filters[key] = value;
        return this;
      },
      select(columns: string) {
        return mocked.select(columns, filters, status);
      },
    };
  });
  mocked.select.mockImplementation(async (_columns, filters, status) =>
    acknowledged(filters.id, status),
  );
  mocked.failure.mockResolvedValue(undefined);
  mocked.rpc.mockImplementation(async (name) => ({
    data: name === "claim_scheduled_publishes" ? [claim] : [],
    error: null,
  }));
});
describe("scheduled publication refresh budget", () => {
  it("starts all twenty due rows before awaiting slow source checks, and records every outcome", async () => {
    const rows = Array.from({ length: 20 }, (_, i) => ({
      id: `row${i}`,
      ...currentClaim,
      user_id: `owner${i}`,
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
    expect(mocked.select).toHaveBeenCalledTimes(20);
    for (const row of rows)
      expect(mocked.select).toHaveBeenCalledWith("id,status", row, "published");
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
    expect(mocked.select).toHaveBeenCalledExactlyOnceWith("id,status", claim, "review_required");
  });
  it("bounds caller requests and does not let one failed row prevent other publications", async () => {
    mocked.rpc.mockImplementation(async (name) => ({
      data:
        name === "claim_scheduled_publishes"
          ? [
              {
                id: "held",
                ...currentClaim,
                user_id: "owner",
                project_id: "p",
                asset_id: "held",
                attempts: 1,
              },
              {
                id: "ready",
                ...currentClaim,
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
    expect(mocked.rpc).toHaveBeenCalledWith("claim_scheduled_publishes", {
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
      { queueId: "row", publishAt: bookedAt },
      expect.objectContaining({ recordedAt: expect.any(String) }),
    );
    expect(mocked.update).toHaveBeenCalledWith(expect.objectContaining({ status: "failed" }));
    expect(mocked.select).toHaveBeenCalledExactlyOnceWith("id,status", claim, "failed");
    expect(mocked.rpc.mock.calls.at(-1)?.[0]).toBe("record_cron_heartbeat");
  });
});

it("defers preflight failures with a separate retry budget and preserves connector attempts", async () => {
  mocked.rpc.mockImplementation(async (name) => ({
    data:
      name === "claim_scheduled_publishes"
        ? [
            {
              id: "row",
              ...currentClaim,
              user_id: "owner",
              project_id: "p",
              asset_id: "a",
              attempts: 3,
            },
          ]
        : [],
    error: null,
  }));
  const error = new PublishPreflightCapacityError();
  mocked.publish.mockRejectedValue(error);
  expect(await runScheduledPublishes()).toMatchObject({ retrying: 1, failed: 0 });
  expect(mocked.select).toHaveBeenCalledExactlyOnceWith(
    "id,status",
    { ...claim, attempts: 3 },
    "pending",
  );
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
    { queueId: "row", publishAt: bookedAt },
    expect.objectContaining({ recordedAt: expect.any(String) }),
  );
});

it("passes the claimed queue row id so only that row can authorise a live update", async () => {
  mocked.publish.mockResolvedValue({ publishedAt: "2026-09-12T12:00:00Z", platform: "wordpress" });
  await runScheduledPublishes();
  expect(mocked.publish).toHaveBeenCalledExactlyOnceWith("owner", "a", {
    actor: { actorId: "owner", initiator: "scheduler" },
    projectId: "p",
    queueId: "row",
    publishAt: bookedAt,
    claimedAt: bookedAt,
    failureTarget: {},
  });
});

it.each(["attempts", "age"])("parks unavailable preflight after its %s limit", async (limit) => {
  mocked.rpc.mockImplementation(async (name) => ({
    data:
      name === "claim_scheduled_publishes"
        ? [
            {
              id: "row",
              ...currentClaim,
              user_id: "owner",
              project_id: "p",
              asset_id: "a",
              attempts: 1,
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
              id: "row",
              ...currentClaim,
              user_id: "owner",
              project_id: "p",
              asset_id: "a",
              attempts: 1,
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

it.each([
  undefined,
  { data: null, error: null },
  { data: [], error: null },
  { data: Array(2).fill({ id: "row", status: "published" }), error: null },
  acknowledged("other", "published"),
  acknowledged("row", "failed"),
  acknowledged("row", "review_required"),
  { data: [{ id: "row" }], error: null },
  { data: [null], error: null },
  { data: [{}], error: null },
  { data: { id: "row", status: "published" }, error: null },
  { data: [{ id: "row", status: "published" }] },
  { data: [{ id: "row", status: "published" }], error: { message: "refused" } },
])(
  "withholds credit after an unconfirmed update response %# without retrying a send",
  async (reply) => {
    mocked.publish.mockResolvedValue({ publishedAt: bookedAt, platform: "wordpress" });
    mocked.select.mockResolvedValueOnce(reply);
    expect(await runScheduledPublishes()).toMatchObject({
      claimed: 1,
      published: 0,
      failed: 0,
      retrying: 0,
      recordingFailed: 1,
      heartbeatRecorded: true,
    });
    expect(mocked.select).toHaveBeenCalledExactlyOnceWith("id,status", claim, "published");
    expect(mocked.publish).toHaveBeenCalledOnce();
    expect(mocked.failure).not.toHaveBeenCalled();
    expect(mocked.update).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ status: "published" }),
    );
  },
);

it.each([undefined, null, 0, -1, 1.5, "1", NaN, Infinity])(
  "refuses an invalid claim attempt (%s) before dispatch",
  async (attempts) => {
    const row: Record<string, unknown> = { ...claim, attempts };
    if (attempts === undefined) delete row.attempts;
    mocked.rpc.mockImplementation(async (name) => ({
      data: name === "claim_scheduled_publishes" ? [row] : [],
      error: null,
    }));
    expect(await runScheduledPublishes()).toMatchObject({
      claimed: 1,
      published: 0,
      failed: 0,
      retrying: 0,
      recordingFailed: 1,
      heartbeatRecorded: true,
    });
    expect(mocked.publish).not.toHaveBeenCalled();
    expect(mocked.failure).not.toHaveBeenCalled();
    expect(mocked.update).not.toHaveBeenCalled();
  },
);

it("reports an approval hold when the database parks a requested retry", async () => {
  mocked.publish.mockRejectedValueOnce(new PublishPreflightCapacityError());
  mocked.select.mockResolvedValueOnce(acknowledged(claim.id, "review_required"));
  expect(await runScheduledPublishes()).toMatchObject({
    claimed: 1,
    published: 0,
    failed: 1,
    retrying: 0,
    recordingFailed: 0,
    heartbeatRecorded: true,
  });
  expect(mocked.failure).not.toHaveBeenCalled();
  expect(mocked.select).toHaveBeenCalledExactlyOnceWith("id,status", claim, "pending");
  expect(mocked.publish).toHaveBeenCalledOnce();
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
    let resolve!: (value: ReturnType<typeof acknowledged>) => void;
    let reject!: (error: Error) => void;
    mocked.rpc.mockImplementation(async (name) => ({
      data:
        name === "claim_scheduled_publishes"
          ? [
              {
                id: "slow",
                ...currentClaim,
                user_id: "owner",
                project_id: "p",
                asset_id: "a",
                attempts: 1,
              },
              {
                id: "ready",
                ...currentClaim,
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
    mocked.select.mockImplementation((_columns, { id }) =>
      id === "slow"
        ? new Promise((yes, no) => {
            resolve = yes;
            reject = no;
          })
        : Promise.resolve(acknowledged(id, "published")),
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
      if (outcome === "late success") resolve(acknowledged("slow", "published"));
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

it("counts an unbound interrupted claim without sending or rewriting a queue row", async () => {
  mocked.rpc.mockImplementation(async (name) => ({
    data:
      name === "reap_stale_scheduled_publishes"
        ? [{ user_id: "owner", asset_id: "a", last_error: "interrupted" }]
        : [],
    error: null,
  }));
  const summary = await runScheduledPublishes();
  expect(summary).toMatchObject({
    reaped: 1,
    recordingFailed: 1,
    claimed: 0,
    retrying: 0,
    published: 0,
    failed: 0,
  });
  expect(mocked.failure).not.toHaveBeenCalled();
  expect(mocked.publish).not.toHaveBeenCalled();
  expect(mocked.update).not.toHaveBeenCalled();
  expect(mocked.rpc).toHaveBeenCalledWith(
    "record_cron_heartbeat",
    expect.objectContaining({
      summary: expect.objectContaining({ reaped: 1, recordingFailed: 1 }),
    }),
  );
});

it.each([true, false])(
  "counts a lost failure note once even when the queue write also fails (queue saved %s)",
  async (saved) => {
    mocked.publish.mockRejectedValueOnce(new Error("connector refused"));
    mocked.failure.mockRejectedValueOnce(new Error("identity unconfirmed"));
    if (!saved) mocked.select.mockRejectedValueOnce(new Error("queue unavailable"));
    const summary = await runScheduledPublishes();
    expect(summary).toMatchObject({
      published: 0,
      claimed: 1,
      failed: saved ? 1 : 0,
      retrying: 0,
      recordingFailed: 1,
    });
    expect(mocked.publish).toHaveBeenCalledOnce();
    expect(mocked.failure).toHaveBeenCalledTimes(saved ? 1 : 0);
    expect(mocked.update).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ status: "failed" }),
    );
    expect(mocked.rpc).toHaveBeenCalledWith(
      "record_cron_heartbeat",
      expect.objectContaining({ summary: expect.objectContaining({ recordingFailed: 1 }) }),
    );
  },
);

it.each([
  { data: null, error: null },
  { data: {}, error: null },
  { data: [], error: { message: "unconfirmed" } },
  { data: [] },
])("stops before claiming articles after unconfirmed cleanup %#", async (response) => {
  mocked.rpc.mockResolvedValueOnce(response);
  await expect(runScheduledPublishes()).rejects.toThrow("scheduled_cleanup_unconfirmed");
  expect(mocked.rpc).toHaveBeenCalledExactlyOnceWith("reap_stale_scheduled_publishes");
  expect(mocked.failure).not.toHaveBeenCalled();
  expect(mocked.publish).not.toHaveBeenCalled();
  expect(mocked.update).not.toHaveBeenCalled();
});

it("leaves parked work untouched while processing a separate confirmed claim", async () => {
  mocked.rpc.mockResolvedValueOnce({
    data: [
      { user_id: "x", asset_id: "older", last_error: "interrupted" },
      { user_id: "y", asset_id: "other", last_error: "interrupted" },
    ],
    error: null,
  });
  mocked.publish.mockResolvedValueOnce({ publishedAt: bookedAt, platform: "wordpress" });
  expect(await runScheduledPublishes()).toMatchObject({
    claimed: 1,
    reaped: 2,
    recordingFailed: 2,
    published: 1,
    retrying: 0,
  });
  expect(mocked.failure).not.toHaveBeenCalled();
  expect(mocked.publish).toHaveBeenCalledExactlyOnceWith(
    "owner",
    "a",
    expect.objectContaining({ queueId: "row", projectId: "p" }),
  );
  expect(mocked.select).toHaveBeenCalledExactlyOnceWith("id,status", claim, "published");
});

it.each([true, false])(
  "parks only an unmatched claim and leaves the workspace alone (saved %s)",
  async (saved) => {
    mocked.publish.mockRejectedValueOnce(
      Object.assign(new Error("booking changed"), { permanent: true, bookingUnconfirmed: true }),
    );
    if (!saved) mocked.select.mockRejectedValueOnce(new Error("queue unavailable"));
    expect(await runScheduledPublishes()).toMatchObject({
      failed: saved ? 1 : 0,
      recordingFailed: 1,
      published: 0,
      retrying: 0,
    });
    expect(mocked.update).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ status: "failed", retry_after: null }),
    );
    expect(mocked.select).toHaveBeenCalledExactlyOnceWith("id,status", claim, "failed");
    expect(mocked.failure).not.toHaveBeenCalled();
    expect(mocked.publish).toHaveBeenCalledOnce();
  },
);

it.each(["pending", "failed", "review_required", "published", "cancelled", "unknown", undefined])(
  "ignores a non-publishing row (%s) without editing its booking",
  async (status) => {
    const row = {
      ...currentClaim,
      user_id: "owner",
      project_id: "p",
      asset_id: "a",
      id: "row",
      status,
      attempts: 1,
    };
    mocked.rpc.mockImplementation(async (name) => ({
      data: name === "claim_scheduled_publishes" ? [row] : [],
      error: null,
    }));
    expect(await runScheduledPublishes()).toMatchObject({
      published: 0,
      recordingFailed: 1,
      retrying: 0,
    });
    expect(mocked.publish).not.toHaveBeenCalled();
    expect(mocked.failure).not.toHaveBeenCalled();
    expect(mocked.update).not.toHaveBeenCalled();
  },
);
it.each(["id", "asset", "time", "missing claim", "early claim"] as const)(
  "isolates a contradictory %s without suppressing a healthy claim",
  async (key) => {
    const row = {
      ...currentClaim,
      user_id: "owner",
      project_id: "p",
      asset_id: "a",
      id: "row",
      attempts: 1,
    };
    const ready = { ...row, user_id: "other", project_id: "z", asset_id: "b", id: "ready" };
    const bad =
      key === "id" || key === "asset"
        ? [
            row,
            {
              ...row,
              id: key === "id" ? "ROW" : "other",
              asset_id: key === "asset" ? "a" : "another",
            },
          ]
        : [
            {
              ...row,
              claimed_at:
                key === "time"
                  ? "invalid"
                  : key === "missing claim"
                    ? undefined
                    : "2026-09-10T08:59:59.999999Z",
            },
          ];
    mocked.rpc.mockImplementation(async (name) => ({
      data: name === "claim_scheduled_publishes" ? [...bad, ready] : [],
      error: null,
    }));
    mocked.publish.mockResolvedValueOnce({ publishedAt: bookedAt, platform: "wordpress" });
    expect(await runScheduledPublishes()).toMatchObject({
      published: 1,
      recordingFailed: bad.length,
      retrying: 0,
    });
    expect(mocked.publish).toHaveBeenCalledExactlyOnceWith(
      "other",
      "b",
      expect.objectContaining({ queueId: "ready", claimedAt: bookedAt }),
    );
    expect(mocked.failure).not.toHaveBeenCalled();
    expect(mocked.select).toHaveBeenCalledExactlyOnceWith("id,status", ready, "published");
  },
);

it.each([
  { data: null, error: null },
  { data: [] },
  { data: [{}, {}], error: null },
  { data: [], error: { message: "unavailable" } },
])("does not retry or report a clean run after an unconfirmed claim %#", async (reply) => {
  mocked.rpc.mockImplementation(async (name) =>
    name === "claim_scheduled_publishes" ? reply : { data: [], error: null },
  );
  await expect(runScheduledPublishes(1)).rejects.toThrow("claim_failed");
  expect(mocked.rpc).toHaveBeenCalledTimes(2);
  expect(mocked.publish).not.toHaveBeenCalled();
  expect(mocked.failure).not.toHaveBeenCalled();
  expect(mocked.update).not.toHaveBeenCalled();
});
