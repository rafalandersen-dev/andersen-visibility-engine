import { savedAssetKey } from "./schedule-snapshot";
import { beforeEach, describe, expect, it, vi } from "vitest";
const h = vi.hoisted(() => ({ read: vi.fn(), approved: vi.fn(), blockers: vi.fn(), rpc: vi.fn(), prior: vi.fn() }));
vi.mock("./schedule-booking.server", () => ({ checkPriorBooking: h.prior }));
vi.mock("./workspace.server", () => ({ readWorkspaceRow: h.read }));
vi.mock("./publication-approval.server", () => ({ assertPublicationApproved: h.approved }));
vi.mock("./checklist", () => ({ publishBlockers: h.blockers }));
vi.mock("@/integrations/supabase/client.server", () => ({ supabaseAdmin: { rpc: h.rpc } }));
import { scheduleApprovedPublication } from "./schedule-approval.server";
const owner = "00000000-0000-4000-8000-000000000001";
const publishAt = "2099-09-17T07:00:00Z";
async function schedule(when = publishAt) {
  const snapshot = await h.read(owner);
  return scheduleApprovedPublication(
    owner, "p", "a", when, snapshot.rev, await savedAssetKey(snapshot.data.content[0]),
  );
}
const booking = {
  id: "00000000-0000-4000-8000-000000000002",
  user_id: owner,
  project_id: "p",
  asset_id: "a",
  publish_at: publishAt,
  status: "pending",
  attempts: 0,
  created_at: "2026-09-10T12:00:00.123456+00:00",
  claimed_at: null,
  published_at: null,
  last_error: null,
};
beforeEach(() => {
  vi.resetAllMocks();
  h.read.mockResolvedValue({
    rev: 7,
    data: {
      projects: [{ id: "p", websiteUrl: "https://example.com", publishMode: "manualLive" }],
      content: [
        {
          id: "a",
          projectId: "p",
          title: "Reviewed title",
          markdown: "Reviewed text",
          status: "Approved",
        },
      ],
    },
  });
  h.approved.mockResolvedValue(undefined);
  h.blockers.mockReturnValue([]);
  h.rpc.mockResolvedValue({ data: booking, error: null });
});
describe("manual schedule exact-version admission", () => {
  it.each(["draftOnly", undefined])("does not arm a schedule with mode %s", async (publishMode) => {
    const row = await h.read();
    row.data.projects[0].publishMode = publishMode;
    h.read.mockResolvedValue(row);
    await expect(schedule()).rejects.toThrow("live publishing");
    expect(h.rpc).not.toHaveBeenCalled();
  });
  it("refuses status-only approval before any queue mutation", async () => {
    h.approved.mockRejectedValue(new Error("publication_approval_required"));
    await expect(schedule()).rejects.toThrow("publication_approval_required");
    expect(h.rpc).not.toHaveBeenCalled();
  });
  it("refuses current publication blockers before replacing the old schedule", async () => {
    h.blockers.mockReturnValue([{ id: "featured" }]);
    await expect(schedule()).rejects.toThrow("publication checks");
    expect(h.rpc).not.toHaveBeenCalled();
  });
  it("stops a stale editor before checking approval or replacing a booking", async () => {
    await expect(scheduleApprovedPublication(owner, "p", "a", publishAt, 6, "a".repeat(64))).rejects.toThrow(
      "schedule_changed",
    );
    expect(h.read).toHaveBeenCalledExactlyOnceWith(owner);
    expect(h.approved).not.toHaveBeenCalled();
    expect(h.rpc).not.toHaveBeenCalled();
  });
  it("uses the exact saved revision and one atomic queue replacement RPC", async () => {
    expect(await schedule()).toMatchObject({
      status: "pending",
      publish_at: publishAt,
    });
    expect(h.prior).toHaveBeenCalledExactlyOnceWith(owner, expect.objectContaining({ id: "a" }));
    expect(h.rpc).toHaveBeenCalledExactlyOnceWith(
      "schedule_approved_publication",
      expect.objectContaining({
        p_user: owner,
        p_project: "p",
        p_asset: "a",
        p_expected: 7,
        p_hash: expect.stringMatching(/^[a-f0-9]{64}$/),
        p_publish: publishAt,
      }),
    );
  });
  it.each([
    [publishAt, "2099-09-17T09:00:00.000000+02:00"],
    ["2099-09-17T00:30:00.1234Z", "2099-09-16T21:00:00.123400-03:30"],
    ["2099-09-17T12:45:00.123456+05:45", "2099-09-17T07:00:00.123456Z"],
  ])("accepts the same instant for %s returned as %s", async (requested, returned) => {
    h.rpc.mockResolvedValue({ error: null, data: { ...booking, publish_at: returned } });
    const row = await schedule(requested);
    expect(row).toMatchObject({ id: booking.id, publish_at: returned, attempts: 0 });
    expect(row).not.toHaveProperty("user_id");
    expect(h.rpc).toHaveBeenCalledOnce();
  });

  it.each([
    "2099-09-17T07:00:00",
    "2099-02-29T07:00:00Z",
    "2099-09-17T07:00:00+00:99",
    "2099-09-17T07:00:00.1234567Z",
    "invalid",
  ])("rejects an invalid requested date before replacement (%s)", async (requested) => {
    await expect(schedule(requested)).rejects.toThrow();
    expect(h.rpc).not.toHaveBeenCalled();
  });

  it.each([
    { id: "not-an-id" },
    { id: "00000000-0000-0000-0000-000000000000" },
    { user_id: undefined },
    { user_id: "00000000-0000-4000-8000-000000000003" },
    { project_id: "other-project" },
    { asset_id: "other-article" },
    { publish_at: "2099-09-17T07:00:00.000001Z" },
    { publish_at: "2099-09-17T07:00:00+01:00" },
    { publish_at: "2099-09-17T07:00:00" },
    { publish_at: "2099-09-17T07:00:00.0000001Z" },
    { publish_at: "2099-09-17T07:00:00+00:99" },
    { created_at: "2099-02-29T07:00:00Z" },
    { created_at: "2099-09-17T07:00:00+25:00" },
    { attempts: 1 },
    { attempts: "0" },
    { status: "publishing" },
    { claimed_at: publishAt },
    { published_at: publishAt },
    { last_error: "stale failure" },
  ])("refuses an inconsistent returned booking %j without retry", async (over) => {
    h.rpc.mockResolvedValue({ data: { ...booking, ...over }, error: null });
    await expect(schedule()).rejects.toThrow("schedule_unconfirmed");
    expect(h.rpc).toHaveBeenCalledOnce();
  });

  it.each([
    null,
    { data: booking },
    { data: booking, error: { message: "provider detail" } },
    { data: null, error: null },
    { data: [booking], error: null },
    { data: [booking, booking], error: null },
  ])("never infers success from an ambiguous RPC response %#", async (result) => {
    h.rpc.mockResolvedValue(result);
    await expect(schedule()).rejects.toThrow("schedule_unconfirmed");
    expect(h.rpc).toHaveBeenCalledOnce();
  });

  it("keeps a lost acknowledgement uncertain and sends no second booking", async () => {
    h.rpc.mockRejectedValue(new Error("provider detail"));
    await expect(schedule()).rejects.toThrow("schedule_unconfirmed");
    expect(h.rpc).toHaveBeenCalledOnce();
  });
  it("binds an update intent to the new queue row only for an already-live article", async () => {
    expect((await schedule()).updateIntent).toBeUndefined();
    const row = await h.read();
    row.data.content[0] = { ...row.data.content[0], livePublishStatus: "published", liveUrl: "u" };
    h.read.mockResolvedValue(row);
    const { updateIntent } = await schedule();
    expect(updateIntent).toMatchObject({
      queueId: "00000000-0000-4000-8000-000000000002",
      versionHash: h.rpc.mock.calls.at(-1)![1].p_hash,
    });
  });
  describe("live article update target", () => {
    const seedLive = async (connectorType: string | undefined, over: Record<string, unknown>) => {
      const row = await h.read();
      row.data.projects[0] = { ...row.data.projects[0], connectorType };
      row.data.content[0] = {
        ...row.data.content[0],
        livePublishStatus: "published",
        liveUrl: "https://example.com/a",
        ...over,
      };
      h.read.mockResolvedValue(row);
    };
    it.each([
      ["wordpress", { publishExternalId: "77" }, "WordPress post"],
      ["shopify", { publishExternalId: "gid-less" }, "Shopify article"],
      ["wordpress", { liveUrl: undefined, wordpressPostId: undefined }, "second copy"],
    ])(
      "refuses a %s update without its existing id before any queue mutation",
      async (c, over, msg) => {
        await seedLive(c, over);
        await expect(schedule()).rejects.toThrow(msg);
        expect(h.rpc).not.toHaveBeenCalled();
      },
    );
    it.each([
      ["wordpress", { wordpressPostId: 77 }],
      ["shopify", { shopifyArticleGid: "gid://shopify/Article/9" }],
      [undefined, {}], // custom endpoint upserts by assetId/slug
    ])("arms a %s update that carries its existing identity", async (c, over) => {
      await seedLive(c, over);
      expect((await schedule()).updateIntent).toMatchObject({ queueId: expect.any(String) });
    });
  });
  it("does not retry after a race or uncertain queue response", async () => {
    h.rpc.mockResolvedValue({ data: null, error: "workspace_changed" });
    await expect(schedule()).rejects.toThrow("schedule_unconfirmed");
    expect(h.rpc).toHaveBeenCalledTimes(1);
  });
});

it("refuses a stale article after an unrelated save returned the latest revision", async () => {
  const row = await h.read();
  const before = await savedAssetKey(row.data.content[0]);
  Object.assign(row.data.content[0], {
    scheduledPublishAt: publishAt,
    scheduledPublishQueueId: booking.id,
    scheduledPublishStatus: "pending",
  });
  row.rev++;
  h.read.mockResolvedValue(row);
  await expect(
    scheduleApprovedPublication(owner, "p", "a", publishAt, row.rev, before),
  ).rejects.toThrow("schedule_changed");
  expect(h.approved).not.toHaveBeenCalled();
  expect(h.rpc).not.toHaveBeenCalled();
});

it("leaves a replacement alone when the saved slot and queue disagree", async () => {
  h.prior.mockRejectedValueOnce(new Error("schedule_changed"));
  await expect(schedule()).rejects.toThrow("schedule_changed");
  expect(h.prior).toHaveBeenCalledOnce();
  expect(h.rpc).not.toHaveBeenCalled();
});

it("refuses duplicate article identifiers even across projects", async () => {
  const row = await h.read(owner);
  row.data.content.push({ ...row.data.content[0], projectId: "other" });
  await expect(schedule()).rejects.toThrow("schedule_changed");
  expect(h.approved).not.toHaveBeenCalled();
  expect(h.prior).not.toHaveBeenCalled();
  expect(h.rpc).not.toHaveBeenCalled();
});
