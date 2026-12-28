import { beforeEach, expect, it, vi } from "vitest";
import { inspectBookingStatus } from "./booking-status.server";
import { inspectBookingStatusFn } from "./booking-status.functions";
import { bookingStatusSchema, type BookingStatusInput } from "./booking-status";
import { publicationVersion } from "./publication-version";
import { buildActiveInternalPaths } from "./publish-targets";
import { savedAssetKey } from "./schedule-snapshot";
import { scheduledUpdateIntent } from "./scheduled-published-updates";
import type { ContentAsset, Project } from "./types";

const h = vi.hoisted(() => ({
  auth: Symbol("auth"),
  registration: vi.fn(),
  request: vi.fn<typeof fetch>(),
}));
vi.mock("@/integrations/supabase/auth-middleware", () => ({ requireSupabaseAuth: h.auth }));
vi.mock("@tanstack/react-start", () => ({
  createServerFn: (options: unknown) => ({
    middleware: (middleware: unknown[]) => {
      h.registration(options, middleware);
      return {
        inputValidator: (parse: (v: unknown) => unknown) => ({
          handler:
            (handler: (args: unknown) => unknown) => (args: { data: unknown; context: unknown }) =>
              handler({ ...args, data: parse(args.data) }),
        }),
      };
    },
  }),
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
const id = "10000000-0000-4000-8000-000000000002";
const newer = "10000000-0000-4000-8000-000000000003";
const publishAt = "2099-12-01T10:00:00.123456Z";
const offset = "2099-12-01T15:45:00.123456+05:45";
const different = "2099-12-01T10:00:00.123457Z";
const previous = { id, publishAt };
const scope = { assetId: "article +%,&=中文", projectId: "site" };
const project = { id: scope.projectId, websiteUrl: "https://site.invalid" } as Project;
const article = {
  id: scope.assetId,
  projectId: project.id,
  title: "Saved",
  markdown: "Body",
} as ContentAsset;
const mirror = {
  ...article,
  scheduledPublishAt: publishAt,
  scheduledPublishQueueId: id,
  scheduledPublishStatus: "pending",
} as ContentAsset;
const row = {
  id,
  user_id: owner,
  asset_id: article.id,
  project_id: project.id,
  publish_at: offset,
  status: "pending",
};
const cancelled = { ...row, status: "cancelled" };
const target = { collection: "content", entity_id: article.id, data: article };
const site = { collection: "projects", entity_id: project.id, data: project };
const bundle = (...entities: unknown[]) => ({ meta: { rev: 7 }, entities });
const input = async (item = article): Promise<BookingStatusInput> => ({
  ...scope,
  rev: 7,
  savedAssetKey: await savedAssetKey(item),
});
const call = async (data: unknown) =>
  (inspectBookingStatusFn as unknown as (v: unknown) => Promise<unknown>)({
    data,
    context: { userId: owner },
  });
const reply = (rows: unknown[], count = rows.length) =>
  Response.json(rows, {
    headers: { "Content-Range": (rows.length ? "0-" + (rows.length - 1) : "*") + "/" + count },
  });
function saved(item: ContentAsset) {
  h.request.mockResolvedValueOnce(Response.json(bundle(site, { ...target, data: item })));
}
async function check(item: ContentAsset, rows: unknown[], prior?: BookingStatusInput["previous"]) {
  saved(item);
  h.request.mockResolvedValueOnce(reply(rows));
  return inspectBookingStatus(owner, { ...(await input(item)), previous: prior });
}
beforeEach(() => {
  h.request.mockReset();
  h.request.mockRejectedValue(Error("Unexpected request"));
});

it("uses the authenticated owner, one read-only bundle and one scoped SELECT including any replacement", async () => {
  expect(h.registration).toHaveBeenCalledExactlyOnceWith({ method: "POST" }, [h.auth]);
  saved(mirror);
  h.request.mockResolvedValueOnce(reply([cancelled, { ...row, id: newer }]));
  await expect(call({ ...(await input(mirror)), previous })).resolves.toEqual({
    active: { id: newer, publishAt: offset, status: "pending" },
    previous: "cancelled",
    mirror: "conflict",
  });
  expect(h.request).toHaveBeenCalledTimes(2);
  const [[rpc, body], [query, options]] = h.request.mock.calls;
  expect(new URL(String(rpc)).pathname).toBe("/rest/v1/rpc/read_workspace_bundle");
  expect(JSON.parse(String(body?.body))).toEqual({ p_user_id: owner });
  expect(options?.method).toBe("GET");
  const url = new URL(String(query));
  expect(url.pathname).toBe("/rest/v1/scheduled_publishes");
  expect(new Headers(options?.headers).get("prefer")).toContain("count=exact");
  expect(Object.fromEntries(url.searchParams)).toEqual({
    select: "id,user_id,project_id,asset_id,publish_at,status",
    user_id: "eq." + owner,
    project_id: "eq." + project.id,
    asset_id: "eq." + article.id,
    or: "(status.in.(pending,publishing,review_required),id.eq." + id + ")",
    limit: "2",
  });
});

it("shows a committed booking with lost acknowledgement without manufacturing a mirror or prior identity", async () => {
  expect(await check(article, [row])).toEqual({
    active: { id, publishAt: offset, status: "pending" },
    mirror: "missing",
    previous: "unknown",
  });
  const params = new URL(String(h.request.mock.calls[1][0])).searchParams;
  expect(params.get("status")).toBe("in.(pending,publishing,review_required)");
  expect(params.has("or")).toBe(false);
});
it.each(["pending", "publishing", "review_required"] as const)(
  "matches %s by exact instant and status and distinguishes legacy",
  async (status) => {
    const item = { ...mirror, scheduledPublishStatus: status };
    const rows = [{ ...row, status }];
    expect(await check(item, rows, previous)).toEqual({
      active: { id, publishAt: offset, status },
      mirror: "matched",
      previous: "other",
    });
    expect((await check({ ...item, scheduledPublishQueueId: undefined }, rows)).mirror).toBe(
      "legacy",
    );
  },
);

it("only confirms an exact cancellation, even when the stale mirror is still armed", async () => {
  expect(await check(mirror, [cancelled], previous)).toEqual({
    active: null,
    previous: "cancelled",
    mirror: "conflict",
  });
  expect(await check(article, [cancelled], previous)).toEqual({
    active: null,
    previous: "cancelled",
    mirror: "empty",
  });
  expect((await check(article, [cancelled], { id, publishAt: different })).previous).toBe(
    "unknown",
  );
  expect((await check(article, [{ ...row, status: "published" }], previous)).previous).toBe(
    "other",
  );
  expect((await check(article, [], previous)).previous).toBe("unknown");
  expect(await check({ ...mirror, scheduledPublishQueueId: undefined }, [])).toEqual({
    active: null,
    previous: "unknown",
    mirror: "conflict",
  });
});

it.each(["failed", "published", "cancelled"] as const)(
  "does not mistake past %s results or source holds for a booking",
  async (scheduledPublishStatus) => {
    const item = {
      ...article,
      scheduledPublishStatus,
      sourceHeldPublishAt: publishAt,
      scheduledPublishError: "past failure",
    };
    expect(await check(item, [])).toEqual({ active: null, previous: "unknown", mirror: "empty" });
    expect((await check({ ...item, scheduledPublishQueueId: id }, [])).mirror).toBe("conflict");
    expect((await check({ ...item, scheduledPublishAt: publishAt }, [])).mirror).toBe("conflict");
    expect((await check(item, [row])).mirror).toBe("conflict");
  },
);

it.each([
  { scheduledPublishAt: different },
  { scheduledPublishAt: "invalid" },
  { scheduledPublishAt: undefined },
  { scheduledPublishQueueId: newer },
  { scheduledPublishStatus: "review_required" },
  { scheduledPublishedUpdate: { queueId: id, versionHash: "old", identity: "wrong" } },
] as const)("flags stale or partial mirrors %j", async (mismatch) => {
  expect((await check({ ...mirror, ...mismatch }, [row])).mirror).toBe("conflict");
});

it("an already-live update requires the original row, version and destination, including when only the nested ID is saved", async () => {
  const live = {
    ...mirror,
    livePublishStatus: "published" as const,
    liveUrl: "https://site.invalid/article",
  };
  const version = await publicationVersion(
    live,
    project,
    buildActiveInternalPaths(project, [live]),
  );
  const intent = scheduledUpdateIntent(live, id, version.hash)!;
  const item = { ...live, scheduledPublishedUpdate: intent };
  expect((await check(item, [row])).mirror).toBe("matched");
  expect((await check({ ...item, scheduledPublishQueueId: undefined }, [row])).mirror).toBe(
    "matched",
  );
  expect((await check(live, [row])).mirror).toBe("conflict");
  for (const change of [{ queueId: newer }, { identity: "foreign" }, { versionHash: "old" }]) {
    expect(
      (await check({ ...live, scheduledPublishedUpdate: { ...intent, ...change } }, [row])).mirror,
    ).toBe("conflict");
  }
  expect((await check({ ...item, markdown: "changed" }, [row])).mirror).toBe("conflict");
  expect((await check({ ...article, scheduledPublishedUpdate: intent }, [])).mirror).toBe(
    "conflict",
  );
});

it("rejects client-supplied owners, invalid IDs, times, revisions or keys before reaching storage", async () => {
  for (const patch of [
    { owner },
    { assetId: " " },
    { rev: -1 },
    { rev: 1.5 },
    { savedAssetKey: "bad" },
    { previous: { id, publishAt: "2099-02-29T10:00:00Z" } },
    { previous: { id: id + ",status.eq.failed", publishAt } },
  ]) {
    await expect(call({ ...(await input()), ...patch })).rejects.toThrow("booking_unconfirmed");
  }
  expect(h.request).not.toHaveBeenCalled();
});
it("strictly validates returned fields and rejects impossible mirror/queue combinations", () => {
  const empty = { active: null, previous: "unknown", mirror: "empty" };
  for (const bad of [
    { ...empty, userId: owner },
    { ...empty, mirror: "matched" },
    { ...empty, active: { id, publishAt, status: "pending" } },
    { ...empty, mirror: "missing", active: { id, publishAt, status: "cancelled" } },
    { ...empty, mirror: "matched", active: { id, publishAt, status: "pending", userId: owner } },
  ]) {
    expect(bookingStatusSchema.safeParse(bad).success).toBe(false);
  }
});
it.each([
  null,
  { ...bundle(site, target), meta: { rev: 8 } },
  bundle(target),
  bundle(site),
  bundle(site, site, target),
  bundle(site, { ...target, entity_id: "other" }),
  bundle(site, target, { ...target, entity_id: "other" }),
  bundle(site, { ...target, data: { ...article, projectId: "other" } }),
  bundle(site, { ...target, data: { ...article, title: "changed" } }),
])("does not touch the queue on stale, ambiguous or missing workspace %#", async (workspace) => {
  h.request.mockResolvedValueOnce(Response.json(workspace));
  await expect(inspectBookingStatus(owner, await input())).rejects.toThrow("booking_unconfirmed");
  expect(h.request).toHaveBeenCalledTimes(1);
});

it.each([
  () => reply([row, row]),
  () => reply([row, { ...row, id: newer }]),
  () => reply([{ ...row, status: "unknown" }]),
  () => reply([{ ...row, user_id: newer }]),
  () => reply([{ ...row, project_id: "other" }]),
  () => reply([{ ...row, asset_id: "other" }]),
  () => reply([{ ...row, id: "bad" }]),
  () => reply([{ ...row, publish_at: "not a date" }]),
  () => reply([{ ...cancelled, id: newer }]),
  () => reply([cancelled], 2),
  () => Response.json([]),
  () => Response.json({ message: "private fault" }, { status: 503 }),
])("rejects ambiguous, partial or failed queue reads without retrying %#", async (response) => {
  saved(article);
  h.request.mockResolvedValueOnce(response());
  await expect(inspectBookingStatus(owner, { ...(await input()), previous })).rejects.toThrow(
    /^booking_unconfirmed$/,
  );
  expect(h.request).toHaveBeenCalledTimes(2);
});
