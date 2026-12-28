import { beforeEach, expect, it, vi } from "vitest";
import { deleteSavedArticle } from "./editor-delete.server";
import { savedAssetKey } from "./schedule-snapshot";
import type { ContentAsset } from "./types";

const h = vi.hoisted(() => ({ active: vi.fn(), execute: vi.fn() }));
vi.mock("./schedule-booking.server", () => ({ activeRow: h.active }));
vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: {
    rpc: (name: string, args: unknown) => ({
      abortSignal: () => ({ retry: (enabled: boolean) => h.execute(name, args, enabled) }),
    }),
  },
}));

const owner = "10000000-0000-4000-8000-000000000001";
const asset = {
  id: "article",
  projectId: "site",
  title: "Saved",
  markdown: "Original",
} as ContentAsset;
const scope = { assetId: asset.id, projectId: asset.projectId };
const project = { collection: "projects", entity_id: "site", data: { id: "site" } };
const target = { collection: "content", entity_id: asset.id, data: asset };
const other = { collection: "content", entity_id: "other", data: { ...asset, id: "other" } };
const read = "read_workspace_bundle",
  write = "apply_workspace_entity_batch";
const ok = (data: unknown) => ({ data, error: null });
const bundle = (rev: number, ...entities: unknown[]) => ok({ meta: { rev }, entities });
const before = bundle(7, project, target, other);
const after = bundle(8, project, other);
const input = async (item = asset) => ({
  ...scope,
  expectedRev: 7,
  expectedAsset: await savedAssetKey(item),
});
const writes = () => h.execute.mock.calls.filter(([name]) => name === write);
beforeEach(() => {
  vi.resetAllMocks();
  h.active.mockResolvedValue(undefined);
});

it.each([
  {},
  { scheduledPublishStatus: "failed", sourceHeldPublishAt: "2099-12-01T10:00:00Z" },
] as const)(
  "deletes exactly one unscheduled article and verifies its absence (%j)",
  async (extra) => {
    const saved = { ...asset, ...extra };
    h.execute
      .mockResolvedValueOnce(bundle(7, project, { ...target, data: saved }, other))
      .mockResolvedValueOnce(ok(8))
      .mockResolvedValueOnce(after);
    expect(await deleteSavedArticle(owner, await input(saved))).toEqual({ deleted: true, rev: 8 });
    expect(h.active).toHaveBeenCalledExactlyOnceWith(owner, scope);
    expect(h.execute.mock.calls).toEqual([
      [read, { p_user_id: owner }, false],
      [
        write,
        {
          p_user_id: owner,
          p_expected_rev: 7,
          p_upserts: [],
          p_meta: {},
          p_deletes: [{ collection: "content", entity_id: asset.id }],
        },
        false,
      ],
      [read, { p_user_id: owner }, false],
    ]);
  },
);

it.each([
  ["new revision", bundle(8, project, target)],
  ["different draft", bundle(7, project, { ...target, data: { ...asset, markdown: "Changed" } })],
  [
    "different project",
    bundle(7, project, { ...target, data: { ...asset, projectId: "elsewhere" } }),
  ],
  ["missing article", bundle(7, project, other)],
  ["missing project", bundle(7, target)],
  ["ambiguous project", bundle(7, project, project, target)],
  ["different storage ID", bundle(7, project, { ...target, entity_id: "foreign" })],
  ["duplicate asset ID", bundle(7, project, target, { ...target, entity_id: "foreign" })],
] as const)("rejects %s before touching the queue or deleting", async (_label, snapshot) => {
  h.execute.mockResolvedValueOnce(snapshot);
  await expect(deleteSavedArticle(owner, await input())).rejects.toThrow("schedule_changed");
  expect(h.active).not.toHaveBeenCalled();
  expect(writes()).toHaveLength(0);
});

it.each([
  { scheduledPublishAt: "2099-12-01T10:00:00Z" },
  { scheduledPublishQueueId: "queue" },
  { scheduledPublishedUpdate: { queueId: "queue", versionHash: "hash", identity: "destination" } },
  { scheduledPublishStatus: "pending" },
  { scheduledPublishStatus: "publishing" },
  { scheduledPublishStatus: "review_required" },
] as const)("retains any active mirror, including partial ones (%j)", async (fields) => {
  const item = { ...asset, ...fields };
  h.execute.mockResolvedValueOnce(bundle(7, project, { ...target, data: item }));
  await expect(deleteSavedArticle(owner, await input(item))).rejects.toThrow("schedule_active");
  expect(writes()).toHaveLength(0);
});

it.each(["pending", "publishing", "review_required"])(
  "retains a %s queue row with no mirror",
  async (status) => {
    h.execute.mockResolvedValueOnce(before);
    h.active.mockResolvedValue({ status });
    await expect(deleteSavedArticle(owner, await input())).rejects.toThrow("schedule_active");
    expect(writes()).toHaveLength(0);
  },
);

it.each([ok(null), { data: before.data }, ok({ meta: { rev: 7 }, entities: null })])(
  "requires a complete original read (%j)",
  async (reply) => {
    h.execute.mockResolvedValueOnce(reply);
    await expect(deleteSavedArticle(owner, await input())).rejects.toThrow("delete_unconfirmed");
    expect(h.active).not.toHaveBeenCalled();
    expect(writes()).toHaveLength(0);
  },
);

it("refuses an unavailable booking read", async () => {
  h.execute.mockResolvedValueOnce(before);
  h.active.mockRejectedValue(new Error("queue transport"));
  await expect(deleteSavedArticle(owner, await input())).rejects.toThrow("delete_unconfirmed");
  expect(writes()).toHaveLength(0);
});

it("does not retry after losing the revision race", async () => {
  h.execute
    .mockResolvedValueOnce(before)
    .mockResolvedValueOnce({ data: null, error: { code: "40001" } });
  await expect(deleteSavedArticle(owner, await input())).rejects.toThrow("schedule_changed");
  expect(writes()).toHaveLength(1);
});

it.each([ok(7), ok(9), ok("8"), ok(null), { data: 8 }, { data: 8, error: { code: "XX000" } }])(
  "an ambiguous write is never repeated (%j)",
  async (reply) => {
    h.execute.mockResolvedValueOnce(before).mockResolvedValueOnce(reply);
    await expect(deleteSavedArticle(owner, await input())).rejects.toThrow("delete_unconfirmed");
    expect(writes()).toHaveLength(1);
    expect(h.execute).toHaveBeenCalledTimes(2);
  },
);

it("does not retry when SQL may have committed but the reply is lost", async () => {
  h.execute.mockResolvedValueOnce(before).mockRejectedValueOnce(new Error("lost"));
  await expect(deleteSavedArticle(owner, await input())).rejects.toThrow("delete_unconfirmed");
  expect(writes()).toHaveLength(1);
});

it.each([
  bundle(8, project, target),
  bundle(8, project),
  bundle(7, project, other),
  bundle(9, project, other),
  ok(null),
  { data: after.data },
])("does not confirm a stale, incomplete or contradictory readback (%j)", async (response) => {
  h.execute
    .mockResolvedValueOnce(before)
    .mockResolvedValueOnce(ok(8))
    .mockResolvedValueOnce(response);
  await expect(deleteSavedArticle(owner, await input())).rejects.toThrow("delete_unconfirmed");
  expect(writes()).toHaveLength(1);
});

it("serializes concurrent deletes so the other call reads the new revision first", async () => {
  h.execute.mockResolvedValueOnce(before).mockResolvedValueOnce(ok(8)).mockResolvedValue(after);
  const request = await input();
  const first = deleteSavedArticle(owner, request);
  const later = deleteSavedArticle(owner, request);
  await expect(first).resolves.toEqual({ deleted: true, rev: 8 });
  await expect(later).rejects.toThrow("schedule_changed");
  expect(writes()).toHaveLength(1);
});

it.each([
  [400, "publication_in_flight"],
  [503, "delete_unconfirmed"],
] as const)(
  "keeps a held send separate from a changed revision for HTTP %s",
  async (status, message) => {
    h.execute.mockResolvedValueOnce(before).mockResolvedValueOnce({
      data: null,
      error: { code: "40001", message: "publication_in_flight" },
      status,
    });
    await expect(deleteSavedArticle(owner, await input())).rejects.toThrow(message);
    expect(writes()).toHaveLength(1);
  },
);
