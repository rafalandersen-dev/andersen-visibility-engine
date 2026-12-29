import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
const m = vi.hoisted(() => ({
  workspace: vi.fn(),
  approval: vi.fn(),
  control: vi.fn(),
  weekly: vi.fn(),
  query: vi.fn(),
  eq: vi.fn(),
  statuses: vi.fn(),
  select: vi.fn(),
}));
vi.mock("./workspace.server", () => ({ readWorkspaceRow: m.workspace }));
vi.mock("./publication-approval.server", () => ({ readPublicationApproval: m.approval }));
vi.mock("./weekly-preparation.server", () => ({
  readSchedulerControl: m.control,
  readWeeklyPreparation: m.weekly,
}));
vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: {
    from: (table: string) => {
      if (table !== "scheduled_publishes") throw new Error("unexpected_table");
      const q = {
        select: (...args: unknown[]) => {
          m.select(...args);
          return q;
        },
        in: (...args: unknown[]) => {
          m.statuses(...args);
          return q;
        },
        eq: (...args: unknown[]) => {
          m.eq(...args);
          return q;
        },
        order: () => q,
        limit: m.query,
      };
      return q;
    },
  },
}));
import { readWorkAwareness } from "./work-awareness.server";
import { liveIdentity } from "./scheduled-published-updates";
import type { ContentAsset } from "./types";
const owner = "00000000-0000-4000-8000-000000000001";
const now = new Date("2026-09-10T12:00:00Z");
const asset = { id: "a", projectId: "p", title: "Saved draft", status: "Approved" };
const row = () => ({
  rev: 1,
  data: {
    projects: [{ id: "p", autoScheduler: { enabled: true, timeZone: "UTC" } }],
    content: [asset],
  },
});
const qrow = (status = "review_required", day = "01") => ({
  id: "00000000-0000-4000-8000-000000000002",
  user_id: owner,
  project_id: "p",
  asset_id: "a",
  publish_at: `2026-09-${day}T12:00:00Z`,
  status,
});
beforeEach(() => {
  vi.clearAllMocks();
  m.workspace.mockResolvedValue(row());
  m.approval.mockResolvedValue({ approved: false });
  m.control.mockResolvedValue({ engine: "monthly" });
  m.query.mockResolvedValue({ data: [qrow()], count: 1, error: null });
  m.weekly.mockImplementation(async (_scope, week) => ({
    period: `week:${week}`,
    summary: null,
    readiness: [],
    stages: [],
  }));
});
describe("private live awareness", () => {
  it.each(["monthly", "paused", "weekly"])(
    "rejects an invalid saved zone for %s instead of returning a crashing report",
    async (engine) => {
      const saved = row();
      saved.data.projects[0].autoScheduler.timeZone = "Invalid/Zone";
      m.workspace.mockResolvedValue(saved);
      m.control.mockResolvedValue({ engine });
      await expect(readWorkAwareness(owner, { projectId: "p", page: 0 }, now)).rejects.toThrow();
      expect(m.approval).not.toHaveBeenCalled();
    },
  );
  it("rejects an invalid zone even when scheduling is disabled", async () => {
    const saved = row();
    saved.data.projects[0].autoScheduler = { enabled: false, timeZone: "Invalid/Zone" };
    m.workspace.mockResolvedValue(saved);
    await expect(readWorkAwareness(owner, { projectId: "p", page: 0 }, now)).rejects.toThrow();
  });

  it("filters terminal history before the cap and requests an exact relevant count", async () => {
    await readWorkAwareness(owner, { projectId: "p", page: 0 }, now);
    expect(m.statuses).toHaveBeenCalledWith("status", ["pending", "review_required"]);
    expect(m.select).toHaveBeenCalledWith("id,user_id,project_id,asset_id,publish_at,status", {
      count: "exact",
    });
  });
  it.each([1001, 2, null])(
    "rejects incomplete relevant data with exact count %s",
    async (count) => {
      m.query.mockResolvedValueOnce({ data: [qrow()], count, error: null });
      await expect(readWorkAwareness(owner, { projectId: "p", page: 0 }, now)).rejects.toThrow(
        "awareness_unavailable",
      );
      expect(m.approval).not.toHaveBeenCalled();
    },
  );

  it("includes old review holds despite browser Approved and reads exact saved approval", async () => {
    const result = await readWorkAwareness(owner, { projectId: "p", page: 0 }, now);
    expect(result.approvals).toMatchObject([{ assetId: "a", state: "approval", late: true }]);
    expect(m.eq).toHaveBeenCalledWith("user_id", owner);
    expect(m.eq).toHaveBeenCalledWith("project_id", "p");
    const [scope, deps] = m.approval.mock.calls[0];
    expect(scope).toEqual({ ownerId: owner, projectId: "p", assetId: "a" });
    expect(await deps.read()).toEqual(row());
  });
  it("keeps a genuinely approved hold as resume, then clears it after queue transition", async () => {
    m.approval.mockResolvedValue({ approved: true });
    expect(
      (await readWorkAwareness(owner, { projectId: "p", page: 0 }, now)).approvals[0].state,
    ).toBe("resume");
    m.query.mockResolvedValue({ data: [qrow("pending")], count: 1, error: null });
    expect((await readWorkAwareness(owner, { projectId: "p", page: 0 }, now)).approvals).toEqual(
      [],
    );
  });
  it.each(["cancelled", "published", "publishing", "failed"])(
    "does not turn %s into an approval demand",
    async (status) => {
      m.query.mockResolvedValue({ data: [qrow(status)], count: 1, error: null });
      expect((await readWorkAwareness(owner, { projectId: "p", page: 0 }, now)).approvals).toEqual(
        [],
      );
      expect(m.approval).not.toHaveBeenCalled();
    },
  );
  it("does not demand early approval for distant pending work", async () => {
    m.query.mockResolvedValue({ data: [qrow("pending", "25")], count: 1, error: null });
    expect((await readWorkAwareness(owner, { projectId: "p", page: 0 }, now)).approvals).toEqual(
      [],
    );
  });
  it("denies foreign project before reading queue or approval", async () => {
    await expect(readWorkAwareness(owner, { projectId: "other", page: 0 }, now)).rejects.toThrow();
    expect(m.query).not.toHaveBeenCalled();
    expect(m.approval).not.toHaveBeenCalled();
  });
  it("rejects incomplete queue and unavailable approvals rather than inventing empty state", async () => {
    m.query.mockResolvedValueOnce({
      data: Array.from({ length: 1001 }, () => qrow()),
      error: null,
    });
    await expect(readWorkAwareness(owner, { projectId: "p", page: 0 }, now)).rejects.toThrow();
    m.approval.mockRejectedValueOnce(new Error("unavailable"));
    await expect(readWorkAwareness(owner, { projectId: "p", page: 0 }, now)).rejects.toThrow();
  });
  it("rejects a workspace edit during the read", async () => {
    m.workspace.mockResolvedValueOnce(row()).mockResolvedValueOnce({ ...row(), rev: 2 });
    await expect(readWorkAwareness(owner, { projectId: "p", page: 0 }, now)).rejects.toThrow(
      "awareness_changed",
    );
  });
  it("separates intentional pause from holds and does not fetch active weekly work", async () => {
    m.control.mockResolvedValue({ engine: "paused" });
    const result = await readWorkAwareness(owner, { projectId: "p", page: 0 }, now);
    expect(result.engine).toBe("paused");
    expect(result.approvals).toHaveLength(1);
    expect(m.weekly).not.toHaveBeenCalled();
  });
  it("reads current and next local week, preserving cancellations and dated historical summary", async () => {
    m.control.mockResolvedValue({ engine: "weekly" });
    const result = await readWorkAwareness(owner, { projectId: "p", page: 0 }, now);
    expect(result.weeks.map((w) => w.period)).toEqual(["week:2026-09-07", "week:2026-09-14"]);
    expect(m.weekly).toHaveBeenCalledWith({ ownerId: owner, projectId: "p" }, "2026-09-07", now);
  });
  it("bounds approval work per page and does not repeat queue identities", async () => {
    m.query.mockResolvedValue({
      count: 51,
      data: Array.from({ length: 51 }, (_, i) => ({
        ...qrow(),
        id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
      })),
      error: null,
    });
    const first = await readWorkAwareness(owner, { projectId: "p", page: 0 }, now);
    const second = await readWorkAwareness(owner, { projectId: "p", page: 1 }, now);
    expect(first.pages).toBe(2);
    expect(first.approvals).toHaveLength(50);
    expect(second.approvals).toHaveLength(1);
    expect(new Set([...first.approvals, ...second.approvals].map((a) => a.id)).size).toBe(51);
  });
  it("has an authenticated entry and no email or notification write path", () => {
    const handler = readFileSync(new URL("./work-awareness.functions.ts", import.meta.url), "utf8");
    const server = readFileSync(new URL("./work-awareness.server.ts", import.meta.url), "utf8");
    expect(handler).toContain(".middleware([requireSupabaseAuth])");
    expect(handler).toContain("context.userId as string");
    expect(server).not.toMatch(
      /sync_operational_notifications|queue_operational_email_digest|begin_operational_email_delivery|\.insert\(|\.update\(/,
    );
  });
});

describe("held updates of a live article", () => {
  const held = { ...qrow(), publish_at: "2026-09-01T12:00:00.123456Z" };
  const other = "00000000-0000-4000-8000-000000000003";
  const hash = "a".repeat(64);
  const live = {
    ...asset,
    livePublishStatus: "published",
    liveUrl: "https://example.invalid/private-path",
    scheduledPublishQueueId: held.id,
    scheduledPublishAt: "2026-09-01T14:00:00.123456+02:00",
    scheduledPublishStatus: "review_required",
    scheduledPublishError: "private diagnostic",
  } as ContentAsset;
  const intent = { queueId: held.id, versionHash: hash, identity: liveIdentity(live) };
  const update = { ...live, scheduledPublishedUpdate: intent };
  const inspect = async (
    changes: Partial<ContentAsset> = {},
    rows = [held],
    others: unknown[] = [],
  ) => {
    const saved = row();
    m.workspace.mockResolvedValue({
      ...saved,
      data: { ...saved.data, content: [{ ...update, ...changes }, ...others] },
    });
    m.query.mockResolvedValue({ data: rows, count: rows.length, error: null });
    return (await readWorkAwareness(owner, { projectId: "p", page: 0 }, now)).approvals;
  };
  it.each([true, false])("shows the saved approval state only (approved=%s)", async (approved) => {
    m.approval.mockResolvedValue({ approved, version: { hash } });
    const result = await inspect();
    expect(result).toEqual([
      {
        id: held.id,
        assetId: asset.id,
        title: asset.title,
        publishAt: held.publish_at,
        state: approved ? "resume" : "approval",
        late: true,
      },
    ]);
    expect(JSON.stringify(result)).not.toContain("private");
    expect(m.approval).toHaveBeenCalledExactlyOnceWith(
      { ownerId: owner, projectId: "p", assetId: asset.id },
      { read: expect.any(Function) },
    );
  });
  it("recognizes the legacy intent ID after an unsuccessful edit and revoked approval", async () => {
    m.approval.mockResolvedValue({ approved: false, version: { hash: "b".repeat(64) } });
    expect(
      await inspect({ scheduledPublishQueueId: undefined, livePublishStatus: "failed" }),
    ).toMatchObject([{ id: held.id, state: "approval" }]);
  });
  it("leaves other holds visible when a newer approved edit differs from this booking", async () => {
    m.approval.mockResolvedValue({ approved: true, version: { hash: "b".repeat(64) } });
    const next = { ...held, id: other, asset_id: "b" };
    expect(await inspect({}, [held, next], [{ ...asset, id: "b" }])).toMatchObject([
      { id: other, assetId: "b" },
    ]);
  });
  it("does not attribute an update to an ambiguous project", async () => {
    const saved = row();
    saved.data.projects.push({ ...saved.data.projects[0] });
    m.workspace.mockResolvedValue({ ...saved, data: { ...saved.data, content: [update] } });
    m.query.mockResolvedValue({ data: [held], count: 1, error: null });
    expect((await readWorkAwareness(owner, { projectId: "p", page: 0 }, now)).approvals).toEqual(
      [],
    );
    expect(m.approval).not.toHaveBeenCalled();
  });
  it("drops unbound, contradictory or superseded live updates before looking up approval", async () => {
    const variants: Partial<ContentAsset>[] = [
      { projectId: "other" },
      { scheduledPublishStatus: "pending" },
      { scheduledPublishStatus: "failed" },
      { scheduledPublishAt: undefined },
      { scheduledPublishAt: "2026-09-01T12:00:00.123457Z" },
      { scheduledPublishQueueId: other },
      { scheduledPublishedUpdate: undefined },
      { scheduledPublishedUpdate: { ...intent, versionHash: "invalid" } },
      { scheduledPublishedUpdate: { ...intent, queueId: other } },
      { scheduledPublishedUpdate: { ...intent, identity: "old destination" } },
      { scheduledUpdateFailure: { queueId: held.id, publishAt: held.publish_at } },
    ];
    for (const changes of variants) expect(await inspect(changes)).toEqual([]);
    for (const rows of [
      [{ ...held, project_id: "other" }],
      [{ ...held, user_id: other }],
      [{ ...held, asset_id: "b" }],
      [{ ...held, id: other }],
      [held, { ...held, id: other }],
      [held, { ...held, id: other, status: "pending" }],
    ])
      expect(await inspect({}, rows)).toEqual([]);
    expect(await inspect({}, [held], [{ ...update }])).toEqual([]);
    expect(m.approval).not.toHaveBeenCalled();
  });
  it.each(["pending", "failed", "cancelled", "publishing", "published"])(
    "never presents %s as an update hold",
    async (status) => {
      expect(await inspect({}, [{ ...held, status }])).toEqual([]);
      expect(m.approval).not.toHaveBeenCalled();
    },
  );
});
