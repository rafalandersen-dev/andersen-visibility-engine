import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  refreshOperationalNotifications,
  listOperationalNotifications,
  runOperationalNotificationSweep,
  notificationRowSchema,
} from "./operational-notifications.server";
const mocks = vi.hoisted(() => ({
  workspace: vi.fn(),
  rpc: vi.fn(),
  query: vi.fn(),
  eq: vi.fn(),
  signal: vi.fn(),
  retry: vi.fn(),
}));
vi.mock("./workspace.server", () => ({ readWorkspaceRow: mocks.workspace }));
vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: {
    rpc: mocks.rpc,
    from(table: string) {
      const q = {
        select: vi.fn().mockReturnThis(),
        eq: vi.fn((...args: unknown[]) => {
          mocks.eq(table, ...args);
          return q;
        }),
        order: vi.fn().mockReturnThis(),
        limit: vi.fn().mockReturnThis(),
        abortSignal(signal: AbortSignal) {
          mocks.signal(table, signal);
          return q;
        },
        retry(enabled: boolean) {
          mocks.retry(table, enabled);
          return q;
        },
        then(resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) {
          return mocks.query(table).then(resolve, reject);
        },
      };
      return q;
    },
  },
}));
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("OPERATIONAL_EMAIL_ENABLED", "false");
  mocks.workspace.mockResolvedValue({
    rev: 7,
    data: { projects: [], content: [], opportunities: [] },
  });
  mocks.query.mockResolvedValue({ data: [], error: null, count: 0 });
  mocks.rpc.mockImplementation(async (name) => ({
    data: name === "read_workspace_scheduler_controls" ? [] : true,
    error: null,
  }));
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
describe("server notification snapshot boundary", () => {
  it("finishes healthy accounts while a stalled account times out without late sync", async () => {
    const first = "00000000-0000-4000-8000-000000000001";
    const second = "00000000-0000-4000-8000-000000000002";
    let complete!: (value: unknown) => void;
    mocks.workspace.mockImplementation((user) =>
      user === first
        ? new Promise((resolve) => {
            complete = resolve;
          })
        : Promise.resolve({ rev: 7, data: { projects: [], content: [], opportunities: [] } }),
    );
    mocks.rpc.mockImplementation(async (name) => ({
      data:
        name === "operational_notification_scan_targets"
          ? [{ user_id: first }, { user_id: second }]
          : true,
      error: null,
    }));
    vi.useFakeTimers();
    const sweep = runOperationalNotificationSweep();
    await vi.waitFor(() =>
      expect(mocks.rpc).toHaveBeenCalledWith(
        "sync_operational_notifications",
        expect.objectContaining({ p_user: second }),
      ),
    );
    await vi.advanceTimersByTimeAsync(10000);
    expect(await sweep).toEqual({ scanned: 1, failed: 1, stale: 0 });
    complete({ rev: 7, data: { projects: [], content: [], opportunities: [] } });
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.rpc).not.toHaveBeenCalledWith(
      "sync_operational_notifications",
      expect.objectContaining({ p_user: first }),
    );
  });

  it.each(["scheduled_publishes", "auto_scheduler_leases"])(
    "preserves alerts when %s completeness is unverified",
    async (tableName) => {
      for (const count of [undefined, null, 1, 1001]) {
        mocks.rpc.mockClear();
        mocks.query.mockImplementation(async (table) => ({
          data: [],
          error: null,
          count: table === tableName ? count : 0,
        }));
        await expect(refreshOperationalNotifications("owner")).rejects.toThrow(
          tableName === "scheduled_publishes"
            ? "notification_queue_unavailable"
            : "notification_scheduler_unavailable",
        );
        expect(mocks.rpc).not.toHaveBeenCalledWith(
          "sync_operational_notifications",
          expect.anything(),
        );
        expect(mocks.rpc).not.toHaveBeenCalledWith(
          "queue_operational_email_digest",
          expect.anything(),
        );
      }
    },
  );

  it("does not render absent capacity evidence as zero", () => {
    const row = {
      id: "00000000-0000-4000-8000-000000000001",
      project_id: "p",
      kind: "generation_capacity_low",
      target_id: "p",
      target_title: "Project",
      due_at: null,
      active: true,
      read_at: null,
      created_at: "2026-09-07",
      detail: { timeZone: "UTC" },
    };
    expect(notificationRowSchema.safeParse(row).success).toBe(false);
    const detail = {
      ...row.detail,
      missing: 3,
      total: 5,
      remaining: 1,
      usagePeriod: "2026-09",
      plannedPeriod: "2026-10",
    };
    expect(notificationRowSchema.safeParse({ ...row, detail }).success).toBe(true);
    expect(
      notificationRowSchema.safeParse({ ...row, kind: "generation_capacity_unavailable", detail })
        .success,
    ).toBe(false);
    expect(
      notificationRowSchema.safeParse({ ...row, detail: { ...detail, total: 2 } }).success,
    ).toBe(false);
  });
  it.each(["error", "verified"])(
    "keeps other operational events available with an allowance result of %s",
    async (result) => {
      mocks.workspace.mockResolvedValue({
        rev: 7,
        data: {
          projects: [
            {
              id: "p",
              name: "Project",
              businessName: "Business",
              autoScheduler: {
                enabled: true,
                weekdays: [2],
                publishTime: "09:00",
                timeZone: "UTC",
              },
            },
          ],
          content: [],
          opportunities: [],
        },
      });
      mocks.query.mockImplementation(async (table) =>
        table === "ai_usage"
          ? result === "error"
            ? { data: null, error: {} }
            : { data: [{ used: 1000 }], error: null }
          : { data: [], error: null, count: 0 },
      );
      expect(await refreshOperationalNotifications("owner", new Date("2026-09-07T10:00:00Z"))).toBe(
        true,
      );
      const events = mocks.rpc.mock.calls.find(
        (call) => call[0] === "sync_operational_notifications",
      )![1].p_events;
      expect(events.map((event: { kind: string }) => event.kind).sort()).toEqual([
        "cadence_gap",
        result === "error" ? "generation_capacity_unavailable" : "generation_capacity_low",
      ]);
    },
  );
  it.each(["entitlements", "user_roles", "ai_usage"])(
    "keeps publication alerts and queues one digest when %s stalls past month end",
    async (stalled) => {
      vi.useFakeTimers();
      const start = new Date("2026-09-30T23:59:55.000Z");
      vi.setSystemTime(start);
      const owner = "00000000-0000-4000-8000-000000000001";
      vi.stubEnv("OPERATIONAL_EMAIL_ENABLED", "true");
      vi.stubEnv("OPERATIONAL_EMAIL_ALLOWED_USER_IDS", owner);
      mocks.workspace.mockResolvedValue({
        rev: 7,
        data: {
          projects: [
            {
              id: "p",
              name: "Project",
              businessName: "Business",
              autoScheduler: {
                enabled: true,
                weekdays: [2],
                publishTime: "09:00",
                timeZone: "UTC",
              },
            },
          ],
          content: [
            {
              id: "a",
              title: "Article",
              projectId: "p",
              status: "Approved",
              updatedAt: "2026-09-01T10:00:00Z",
            },
          ],
        },
      });
      const failed = {
        id: "00000000-0000-4000-8000-000000000002",
        project_id: "p",
        asset_id: "a",
        publish_at: "2026-09-04T09:00:00Z",
        status: "failed",
        attempts: 3,
        created_at: "2026-09-01T09:00:00Z",
      };
      const empty = { data: [], error: null, count: 0 };
      let finish!: (value: typeof empty) => void;
      const late = new Promise<typeof empty>((resolve) => {
        finish = resolve;
      });
      mocks.query.mockImplementation(async (table) => {
        if (table === stalled) return late;
        if (table === "scheduled_publishes") return { data: [failed], error: null, count: 1 };
        return empty;
      });
      const syncs = () =>
        mocks.rpc.mock.calls.filter(([name]) => name === "sync_operational_notifications");
      const queues = () =>
        mocks.rpc.mock.calls.filter(([name]) => name === "queue_operational_email_digest");
      const refresh = refreshOperationalNotifications(owner, start);
      await vi.waitFor(() => expect(mocks.query).toHaveBeenCalledWith(stalled));
      expect(syncs()).toHaveLength(0);
      expect(queues()).toHaveLength(0);
      expect(mocks.signal).toHaveBeenCalledTimes(3);
      expect(mocks.retry).toHaveBeenCalledWith(stalled, false);
      await vi.advanceTimersByTimeAsync(10000);
      expect(await refresh).toBe(true);
      expect(mocks.signal.mock.calls.every(([, signal]) => signal.aborted)).toBe(true);
      expect(syncs()).toHaveLength(1);
      const events = syncs()[0][1].p_events;
      expect(events.map((event: { kind: string }) => event.kind).sort()).toEqual([
        "cadence_gap",
        "generation_capacity_unavailable",
        "publication_failed",
      ]);
      const warning = events.find(
        (event: { kind: string }) => event.kind === "generation_capacity_unavailable",
      );
      expect(warning.detail).toMatchObject({ usagePeriod: "2026-09", plannedPeriod: "2026-10" });
      expect(warning.detail).not.toHaveProperty("remaining");
      expect(queues()).toEqual([["queue_operational_email_digest", { p_user: owner }]]);
      finish(empty);
      await vi.advanceTimersByTimeAsync(0);
      expect(syncs()).toHaveLength(1);
      expect(queues()).toHaveLength(1);
    },
  );
  it.each(["weekly", "paused"])(
    "excludes %s projects from monthly capacity alerts",
    async (engine) => {
      mocks.workspace.mockResolvedValue({
        rev: 7,
        data: {
          projects: [
            {
              id: "p",
              name: "Project",
              businessName: "Business",
              autoScheduler: { enabled: true, timeZone: "UTC" },
            },
          ],
          content: [],
          opportunities: [],
        },
      });
      mocks.rpc.mockImplementation(async (name) => ({
        data:
          name === "read_workspace_scheduler_controls"
            ? [{ projectId: "p", engine }]
            : // CW: weekly/paused projects now also read their saved weekly stages.
              name === "read_weekly_preparation_stages"
              ? []
              : true,
        error: null,
      }));
      await refreshOperationalNotifications(
        // A real account id: weekly/paused projects now read their saved stages by uuid scope.
        "00000000-0000-4000-8000-0000000000a1",
        new Date("2026-09-07T10:00:00Z"),
      );
      const events = mocks.rpc.mock.calls.find(
        (call) => call[0] === "sync_operational_notifications",
      )![1].p_events;
      expect(
        events.some((event: { kind: string }) => event.kind.startsWith("generation_capacity")),
      ).toBe(false);
      if (engine === "paused")
        expect(events.some((event: { kind: string }) => event.kind === "cadence_gap")).toBe(false);
      expect(mocks.query).not.toHaveBeenCalledWith("ai_usage");
    },
  );
  it("preserves the inbox when coordinator state cannot be verified", async () => {
    mocks.workspace.mockResolvedValue({
      rev: 7,
      data: {
        projects: [
          { id: "p", name: "Project", businessName: "Business", autoScheduler: { enabled: true } },
        ],
        content: [],
        opportunities: [],
      },
    });
    mocks.rpc.mockResolvedValue({ data: null, error: {} });
    await expect(refreshOperationalNotifications("owner")).rejects.toThrow(
      "notification_scheduler_control_unavailable",
    );
    expect(mocks.rpc).not.toHaveBeenCalledWith("sync_operational_notifications", expect.anything());
  });
  it("scopes recovery reads to the verified owner without selecting ownership tokens", async () => {
    await refreshOperationalNotifications("owner");
    expect(mocks.eq).toHaveBeenCalledWith("auto_scheduler_leases", "user_id", "owner");
  });
  it.each([
    { data: null, error: { message: "private" } },
    { data: [{ project_id: "p" }], error: null },
    { data: Array(1001).fill({}), error: null },
  ])("preserves the inbox when recovery state is unavailable or malformed", async (response) => {
    mocks.query.mockImplementation(async (table) =>
      table === "auto_scheduler_leases" ? response : { data: [], error: null, count: 0 },
    );
    await expect(refreshOperationalNotifications("owner")).rejects.toThrow();
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
  it("queues email only after a fresh scan and explicit activation", async () => {
    vi.stubEnv("OPERATIONAL_EMAIL_ENABLED", "true");
    await refreshOperationalNotifications("owner");
    expect(mocks.rpc).toHaveBeenLastCalledWith("queue_operational_email_digest", {
      p_user: "owner",
    });
    mocks.rpc.mockClear().mockResolvedValueOnce({ data: false, error: null });
    await refreshOperationalNotifications("owner");
    expect(mocks.rpc).toHaveBeenCalledTimes(1);
  });
  it("does not queue a digest for an account outside OPERATIONAL_EMAIL_ALLOWED_USER_IDS", async () => {
    vi.stubEnv("OPERATIONAL_EMAIL_ENABLED", "true");
    vi.stubEnv("OPERATIONAL_EMAIL_ALLOWED_USER_IDS", "00000000-0000-4000-8000-0000000000aa");
    expect(await refreshOperationalNotifications("owner")).toBe(true);
    expect(mocks.rpc).not.toHaveBeenCalledWith("queue_operational_email_digest", expect.anything());
  });
  it("keeps the inbox available when email queueing fails", async () => {
    vi.stubEnv("OPERATIONAL_EMAIL_ENABLED", "true");
    mocks.rpc
      .mockResolvedValueOnce({ data: true, error: null })
      .mockResolvedValueOnce({ data: null, error: { message: "private" } });
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await refreshOperationalNotifications("owner")).toBe(true);
    expect(log).toHaveBeenCalledWith("Operational digest could not be queued");
  });
  it("scopes queue reads and synchronization to the verified workspace owner", async () => {
    expect(await refreshOperationalNotifications("owner", new Date("2026-09-07T10:00:00Z"))).toBe(
      true,
    );
    expect(mocks.eq).toHaveBeenCalledWith("scheduled_publishes", "user_id", "owner");
    expect(mocks.rpc).toHaveBeenCalledWith("sync_operational_notifications", {
      p_user: "owner",
      p_workspace_rev: 7,
      p_scanned_at: "2026-09-07T10:00:00.000Z",
      p_events: [],
    });
  });
  it("does not clear notifications when a source read is unavailable", async () => {
    mocks.workspace.mockRejectedValue(new Error("unavailable"));
    await expect(refreshOperationalNotifications("owner")).rejects.toThrow();
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
  it("does not clear notifications when the queue read fails", async () => {
    mocks.query.mockResolvedValue({ data: null, error: { message: "private" } });
    await expect(refreshOperationalNotifications("owner")).rejects.toThrow(
      "notification_queue_unavailable",
    );
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
  it("refuses a truncated queue snapshot", async () => {
    mocks.query.mockResolvedValue({ data: Array(1001).fill({}), error: null });
    await expect(refreshOperationalNotifications("owner")).rejects.toThrow(
      "notification_queue_unavailable",
    );
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
  it("preserves old inbox state when the source revision has moved", async () => {
    mocks.rpc.mockResolvedValue({ data: false, error: null });
    expect(await refreshOperationalNotifications("owner")).toBe(false);
  });
  it("scopes inbox reads and refuses malformed stored events", async () => {
    mocks.query.mockResolvedValue({ data: [{ id: "bad" }], error: null });
    await expect(listOperationalNotifications("owner")).rejects.toThrow();
    expect(mocks.eq).toHaveBeenCalledWith("operational_notifications", "user_id", "owner");
  });
  it("continues past one failing account and only reports counts", async () => {
    mocks.rpc
      .mockResolvedValueOnce({
        data: [
          { user_id: "00000000-0000-4000-8000-000000000041" },
          { user_id: "00000000-0000-4000-8000-000000000042" },
        ],
        error: null,
      })
      .mockResolvedValue({ data: true, error: null });
    mocks.workspace.mockRejectedValueOnce(new Error("private data"));
    expect(await runOperationalNotificationSweep()).toEqual({ scanned: 1, failed: 1, stale: 0 });
  });
});

it("syncs a failed update once, preserves its queue reference and clears it after recovery", async () => {
  const user = "00000000-0000-4000-8000-000000000001";
  const id = "00000000-0000-4000-8000-0000000000aa";
  const now = new Date("2026-09-05T12:00:00Z");
  const when = "2026-09-04T09:00:00Z";
  const row = {
    id,
    asset_id: "a",
    project_id: "p",
    publish_at: when,
    status: "failed",
    attempts: 1,
    created_at: "2026-09-01T08:00:00Z",
    last_error: "private connector body",
  };
  const item = {
    id: "a",
    projectId: "p",
    title: "Example article",
    status: "Approved",
    livePublishStatus: "published",
    liveUrl: "https://site.invalid/a",
    updatedAt: when,
  };
  const project = { id: "p", name: "Example", businessName: "Example" };
  const snapshot = (rev: number, more = {}) => ({
    rev,
    data: { projects: [project], content: [{ ...item, ...more }], opportunities: [] },
  });
  mocks.workspace.mockResolvedValue(
    snapshot(9, {
      scheduledPublishStatus: "failed",
      scheduledUpdateFailure: { queueId: id, publishAt: when },
      scheduledPublishError: "private diagnostic",
    }),
  );
  mocks.query.mockImplementation(async (name) =>
    name === "scheduled_publishes"
      ? { data: [row], count: 1, error: null }
      : { data: [], count: 0, error: null },
  );
  vi.stubEnv("OPERATIONAL_EMAIL_ENABLED", "true");
  vi.stubEnv("OPERATIONAL_EMAIL_ALLOWED_USER_IDS", user);
  expect(await refreshOperationalNotifications(user, now)).toBe(true);
  const sync = mocks.rpc.mock.calls.find(
    ([name]) => name === "sync_operational_notifications",
  )?.[1];
  expect(sync).toMatchObject({
    p_user: user,
    p_workspace_rev: 9,
    p_events: [{ kind: "publication_failed", targetId: "a", detail: { queueId: id } }],
  });
  expect(JSON.stringify(sync)).not.toContain("private");
  expect(mocks.rpc).toHaveBeenLastCalledWith("queue_operational_email_digest", { p_user: user });
  mocks.workspace.mockResolvedValue(snapshot(10));
  mocks.rpc.mockClear();
  expect(await refreshOperationalNotifications(user, new Date(now.getTime() + 60000))).toBe(true);
  expect(mocks.rpc).toHaveBeenCalledWith(
    "sync_operational_notifications",
    expect.objectContaining({ p_workspace_rev: 10, p_events: [] }),
  );
});

it.each(["asset", "project", "queue"] as const)(
  "preserves the inbox instead of syncing an ambiguous %s identity",
  async (repeated) => {
    const project = { id: "p", name: "Project", businessName: "Business" };
    const asset = {
      id: "a",
      projectId: "p",
      title: "Original",
      updatedAt: "2026-12-01T12:00:00Z",
      status: "Approved",
      livePublishStatus: "published",
    };
    mocks.workspace.mockResolvedValue({
      rev: 7,
      data: {
        projects: repeated === "project" ? [project, { ...project, name: "Duplicate" }] : [project],
        content: repeated === "asset" ? [asset, { ...asset, title: "Conflicting" }] : [asset],
      },
    });
    const row = {
      id: "00000000-0000-4000-8000-0000000000aa",
      project_id: "p",
      asset_id: "a",
      status: "failed",
      attempts: 1,
      publish_at: "2026-12-25T11:00:00Z",
      created_at: "2026-12-24T11:00:00Z",
    };
    mocks.query.mockImplementation(async (table) =>
      table === "scheduled_publishes" && repeated === "queue"
        ? { data: [row, row], count: 2, error: null }
        : { data: [], count: 0, error: null },
    );
    await expect(refreshOperationalNotifications("owner")).rejects.toThrow(
      "notification_identity_ambiguous",
    );
    expect(
      mocks.rpc.mock.calls.some(([name]) =>
        ["sync_operational_notifications", "queue_operational_email_digest"].includes(name),
      ),
    ).toBe(false);
  },
);
