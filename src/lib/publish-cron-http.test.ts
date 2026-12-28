import { createClient } from "@supabase/supabase-js";
import { beforeEach, expect, it, vi } from "vitest";
import { runScheduledPublishes } from "./publish-cron.server";

// Use the installed PostgREST builder against an in-memory transport. Nothing
// leaves the process. This tests the client-side contract, not hosted grants.
const f = vi.hoisted(() => ({
  request: vi.fn<typeof fetch>(),
  publish: vi.fn(),
  failure: vi.fn(),
  admin: { current: null as unknown },
}));
vi.mock("@/integrations/supabase/client.server", () => ({
  get supabaseAdmin() {
    return f.admin.current;
  },
}));
vi.mock("./publish.server", () => ({
  publishAssetServerSide: f.publish,
  recordScheduledPublishFailure: f.failure,
  isPermanentPublishError: () => true,
}));
const at = "2026-12-28T22:17:12.123456+01:00";
const due = "2026-12-28T20:01:02.500102+00:00";
const row = {
  id: "10000000-0000-4000-8000-000000000001",
  user_id: "10000000-0000-4000-8000-000000000002",
  project_id: "project-å.Ö",
  asset_id: "article +%,&=中文",
  status: "publishing",
  claimed_at: at,
  publish_at: due,
  attempts: 1,
  approved_version_hash: "a".repeat(64),
  approved_dispatch: { isUpdate: false },
};
const expired = {
  ...row,
  id: "10000000-0000-4000-8000-000000000003",
  last_error: "check the destination",
};
const error = (status: number) =>
  Response.json(
    { message: "unavailable", code: status === 404 ? "PGRST202" : "42501" },
    { status },
  );
const noReply = () => new Response(null, { status: 204 });
const wire = (i: number) => {
  const [url, options] = f.request.mock.calls[i];
  const u = new URL(String(url));
  return {
    method: options?.method,
    path: u.pathname,
    body: JSON.parse(String(options?.body)),
    params: u.searchParams,
    prefer: new Headers(options?.headers).get("prefer"),
  };
};
beforeEach(() => {
  vi.resetAllMocks();
  f.admin.current = createClient("https://isolated.example.invalid", "local-fixture", {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { fetch: f.request },
  });
  f.publish.mockResolvedValue({ platform: "mock", publishedAt: at });
  f.request.mockImplementation(async () => error(403));
});
it("sends a single conditional update with both precise timestamps and every identity field", async () => {
  f.request
    .mockResolvedValueOnce(Response.json([expired]))
    .mockResolvedValueOnce(Response.json([row]))
    .mockResolvedValueOnce(Response.json([{ id: row.id, status: "published" }]))
    .mockResolvedValueOnce(Response.json(true));
  expect(await runScheduledPublishes(90)).toMatchObject({
    published: 1,
    reaped: 1,
    recordingFailed: 0,
    heartbeatRecorded: true,
  });
  expect(f.request).toHaveBeenCalledTimes(4);
  expect(wire(0)).toMatchObject({
    method: "POST",
    path: "/rest/v1/rpc/reap_identified_scheduled_publishes_v2",
    body: {},
  });
  expect(wire(1)).toMatchObject({
    method: "POST",
    path: "/rest/v1/rpc/claim_bound_scheduled_publishes",
    body: { batch_size: 20, max_attempts: 3 },
  });
  expect(wire(2)).toMatchObject({
    method: "PATCH",
    path: "/rest/v1/scheduled_publishes",
    body: { status: "published" },
    prefer: "return=representation",
  });
  expect([...wire(2).params]).toHaveLength(8);
  expect(Object.fromEntries(wire(2).params)).toEqual({
    id: "eq." + row.id,
    user_id: "eq." + row.user_id,
    project_id: "eq." + row.project_id,
    asset_id: "eq." + row.asset_id,
    status: "eq.publishing",
    claimed_at: "eq." + at,
    publish_at: "eq." + due,
    select: "id,status",
  });
  expect(wire(3)).toMatchObject({
    method: "POST",
    path: "/rest/v1/rpc/record_cron_heartbeat",
    body: { summary: { published: 1, recordingFailed: 0 } },
  });
  expect(f.publish).toHaveBeenCalledExactlyOnceWith(
    row.user_id,
    row.asset_id,
    expect.objectContaining({
      claimedAt: at,
      scheduledBooking: { queueId: row.id, publishAt: due },
    }),
  );
  expect(f.failure).toHaveBeenCalledExactlyOnceWith(
    expired.user_id,
    expired.asset_id,
    expired.last_error,
    true,
    false,
    expired.project_id,
    { queueId: expired.id, publishAt: due },
  );
});
it.each([
  ["missing endpoint", () => error(404)],
  ["permission denied", () => error(403)],
  ["empty response", noReply],
] as const)("blocks a claim when cleanup is unavailable (%s)", async (_label, respond) => {
  f.request.mockResolvedValueOnce(respond());
  await expect(runScheduledPublishes()).rejects.toThrow("scheduled_cleanup_unconfirmed");
  expect(f.request).toHaveBeenCalledTimes(1);
  expect(f.publish).not.toHaveBeenCalled();
});
it.each([
  ["empty response", noReply],
  ["object", () => Response.json({})],
  ["missing endpoint", () => error(404)],
] as const)(
  "does not report a healthy heartbeat for an unconfirmed claim (%s)",
  async (_label, respond) => {
    f.request.mockResolvedValueOnce(Response.json([])).mockResolvedValueOnce(respond());
    await expect(runScheduledPublishes()).rejects.toThrow("claim_failed");
    expect(f.request).toHaveBeenCalledTimes(2);
    expect(f.publish).not.toHaveBeenCalled();
  },
);
it.each([
  ["no affected row", () => Response.json([])],
  ["no representation", noReply],
  ["permission denied", () => error(403)],
  ["different row", () => Response.json([{ id: expired.id, status: "published" }])],
] as const)("reports lost acknowledgement without resending (%s)", async (_label, respond) => {
  f.request
    .mockResolvedValueOnce(Response.json([]))
    .mockResolvedValueOnce(Response.json([row]))
    .mockResolvedValueOnce(respond())
    .mockResolvedValueOnce(Response.json(true));
  expect(await runScheduledPublishes()).toMatchObject({
    published: 0,
    retrying: 0,
    recordingFailed: 1,
    heartbeatRecorded: true,
  });
  expect(f.request).toHaveBeenCalledTimes(4);
  expect(wire(3).body.summary.recordingFailed).toBe(1);
  expect(f.publish).toHaveBeenCalledOnce();
  expect(f.failure).not.toHaveBeenCalled();
});
