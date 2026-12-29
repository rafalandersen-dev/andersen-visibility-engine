import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runScheduledPublishes } from "./publish-cron.server";

const io = vi.hoisted(() => ({ rpc: vi.fn(), from: vi.fn(), publish: vi.fn(), failure: vi.fn() }));
vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: { rpc: io.rpc, from: io.from },
}));
vi.mock("./publish.server", () => ({
  publishAssetServerSide: io.publish,
  recordScheduledPublishFailure: io.failure,
  isPermanentPublishError: () => true,
}));

const initial = {
  user_id: "00000000-0000-4000-8000-000000000001",
  id: "00000000-0000-4000-8000-000000000002",
  project_id: "studio",
  asset_id: "article",
  status: "publishing",
  publish_at: "2026-11-17T08:00:00Z",
  claimed_at: "2026-11-17T08:01:00Z",
  attempts: 1,
};
let stored: Record<string, unknown> = { ...initial };
const confirmation = {
  publishedAt: "2026-11-17T08:15:00Z",
  platform: "wordpress",
  liveUrl: "https://site.invalid/page",
};
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(Error("Network forbidden")));
  stored = { ...initial };
  io.rpc.mockImplementation(async (name: string) => {
    if (name === "reap_stale_scheduled_publishes") return { data: [], error: null };
    if (name === "claim_scheduled_publishes")
      return { data: [structuredClone(initial)], error: null };
    if (name === "record_cron_heartbeat") return { data: true, error: null };
    throw Error("Unexpected RPC");
  });
  // Apply the actual builder filters. An UPDATE matching no rows still has null error.
  io.from.mockImplementation((table: string) => {
    if (table !== "scheduled_publishes") throw Error("Unexpected table");
    return {
      update: (patch: Record<string, unknown>) => {
        const filters: [string, unknown][] = [];
        let returning = false;
        const builder = {
          eq: (name: string, value: unknown) => {
            filters.push([name, value]);
            return builder;
          },
          select: () => {
            returning = true;
            return builder;
          },
          then: (done: (result: unknown) => unknown) => {
            const matches = filters.every(([name, value]) => stored[name] === value);
            if (matches) Object.assign(stored, patch);
            return done({
              error: null,
              data: returning ? (matches ? [{ id: stored.id, status: stored.status }] : []) : null,
              count: matches ? 1 : 0,
            });
          },
        };
        return builder;
      },
    };
  });
});
afterEach(() => {
  try {
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});
it.each([
  ["same ID with changed attempts", { attempts: 2 }],
  ["same ID with replacement time", { publish_at: "2026-11-18T08:00:00Z" }],
  ["same ID pending again", { status: "pending", claimed_at: null }],
  ["same ID with a newer claim", { claimed_at: "2026-11-17T08:30:00Z", attempts: 2 }],
  ["same ID after a stale claim was parked", { status: "failed", last_error: "Outcome unknown" }],
  ["same ID with a different asset", { asset_id: "other" }],
  ["same ID on a different project", { project_id: "other" }],
  ["same ID for a different account", { user_id: "00000000-0000-4000-8000-000000000003" }],
  ["missing original row and a new queue ID", { id: "00000000-0000-4000-8000-000000000004" }],
] as const)("late success cannot complete a different queue state (%s)", async (_, change) => {
  io.publish.mockImplementationOnce(async () => {
    Object.assign(stored, change);
    return confirmation;
  });
  const summary = await runScheduledPublishes(1);
  expect(io.publish).toHaveBeenCalledOnce();
  expect(io.failure).not.toHaveBeenCalled();
  expect.soft(stored).toEqual({ ...initial, ...change });
  expect(summary).toMatchObject({
    published: 0,
    recordingFailed: 1,
    retrying: 0,
    failed: 0,
    heartbeatRecorded: true,
  });
});
it("completes the actual claimed queue row once", async () => {
  io.publish.mockResolvedValue(confirmation);
  const summary = await runScheduledPublishes(1);
  expect(io.publish).toHaveBeenCalledOnce();
  expect(io.failure).not.toHaveBeenCalled();
  expect(stored).toMatchObject({
    ...initial,
    status: "published",
    published_at: confirmation.publishedAt,
  });
  expect(summary).toMatchObject({ published: 1, recordingFailed: 0, retrying: 0, failed: 0 });
});
