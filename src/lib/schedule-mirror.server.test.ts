import { beforeEach, expect, it, vi } from "vitest";
import type { ContentAsset, ScheduledPublish } from "./types";

// Run the authenticated handler, admission parser and editor mirror writes
// against a synthetic returned booking. No connector or database is used.
const h = vi.hoisted(() => ({ rpc: vi.fn(), data: {} as Record<string, unknown> }));
vi.mock("@tanstack/react-start", () => ({
  createServerFn: () => {
    const chain = {
      middleware: () => chain,
      inputValidator: () => chain,
      handler: (fn: unknown) => fn,
    };
    return chain;
  },
}));
vi.mock("@/integrations/supabase/auth-middleware", () => ({ requireSupabaseAuth: {} }));
vi.mock("@/integrations/supabase/client.server", () => ({ supabaseAdmin: { rpc: h.rpc } }));
vi.mock("./publication-approval.server", () => ({ assertPublicationApproved: async () => {} }));
vi.mock("./checklist", () => ({ publishBlockers: () => [] }));
vi.mock("./publish.functions", () => ({}));
vi.mock("./wordpress.functions", () => ({}));
vi.mock("./shopify.functions", () => ({}));
vi.mock("./workspace.server", () => ({
  readWorkspaceRow: async () => ({ rev: 1, data: structuredClone(h.data) }),
  mutateWorkspace: async (
    _user: string,
    mutate: (data: Record<string, unknown>) => { data: Record<string, unknown> },
  ) => {
    h.data = mutate(structuredClone(h.data)).data;
  },
}));

import { scheduleContentPublishFn } from "./schedule.functions";
import {
  clearScheduleMirror,
  recordScheduledPublishFailure,
  writeScheduleMirror,
} from "./publish.server";

const userId = "00000000-0000-4000-8000-000000000001";
const first = "00000000-0000-4000-8000-000000000002";
const next = "00000000-0000-4000-8000-000000000003";
const at = "2099-11-17T08:00:00.000Z";
const asset = () => (h.data.content as ContentAsset[])[0];
const schedule = scheduleContentPublishFn as unknown as (input: {
  data: Record<string, string>;
  context: { userId: string };
}) => Promise<ScheduledPublish>;
async function book(id: string) {
  h.rpc.mockResolvedValueOnce({
    error: null,
    data: {
      id,
      project_id: "p",
      asset_id: "a",
      publish_at: "2099-11-17T09:00:00+01:00",
      status: "pending",
      attempts: 0,
      created_at: "2099-11-10T12:00:00Z",
    },
  });
  const result = await schedule({
    data: { assetId: "a", publishAt: at, scheduledPublishQueueId: "ignored" },
    context: { userId },
  });
  return { queueId: result.id, publishAt: result.publishAt };
}
const fail = (booking: { queueId: string; publishAt: string }, terminal: boolean) =>
  recordScheduledPublishFailure(userId, "a", "Synthetic", terminal, true, "p", booking);
beforeEach(() => {
  vi.resetAllMocks();
  h.data = {
    projects: [{ id: "p", websiteUrl: "https://example.com", publishMode: "manualLive" }],
    content: [{ id: "a", projectId: "p", title: "Test", markdown: "Text", status: "Approved" }],
  };
});

it.each([true, false])(
  "ignores an old first-send failure after replacing the same instant (terminal=%s)",
  async (terminal) => {
    const old = await book(first);
    await book(next);
    const before = structuredClone(h.data);
    await fail(old, terminal);
    expect(h.data).toEqual(before);
    expect(asset().scheduledPublishQueueId).toBe(next);
    expect(asset().scheduledPublishedUpdate).toBeUndefined();
  },
);

it("keeps the ID on retry, checks the time too, then clears it on a terminal failure", async () => {
  const booking = await book(first);
  expect(asset()).toMatchObject({ scheduledPublishQueueId: first, scheduledPublishAt: at });
  await fail({ ...booking, publishAt: "2099-11-17T08:01:00Z" }, true);
  expect(asset().scheduledPublishError).toBeUndefined();
  await fail(booking, false);
  expect(asset()).toMatchObject({
    scheduledPublishQueueId: first,
    scheduledPublishError: "Synthetic",
  });
  await fail(booking, true);
  expect(asset()).toMatchObject({ scheduledPublishStatus: "failed", sourceHeldPublishAt: at });
  expect(asset().scheduledPublishQueueId).toBeUndefined();
});

it("checks both IDs when an update has an explicit queue ID, then clears both on cancellation", async () => {
  Object.assign(asset(), { livePublishStatus: "published", liveUrl: "https://example.com/a" });
  const booking = await book(first);
  expect(asset()).toMatchObject({
    scheduledPublishQueueId: first,
    scheduledPublishedUpdate: { queueId: first },
  });
  asset().scheduledPublishQueueId = next;
  const before = structuredClone(h.data);
  await fail(booking, true);
  await fail({ ...booking, queueId: next }, true);
  expect(h.data).toEqual(before);
  await clearScheduleMirror(userId, "a");
  expect(asset().scheduledPublishQueueId).toBeUndefined();
  expect(asset().scheduledPublishedUpdate).toBeUndefined();
});

it("a time-only rebooking clears old identities and still records a matching failure", async () => {
  Object.assign(asset(), { livePublishStatus: "published", liveUrl: "https://example.com/a" });
  await book(first);
  await writeScheduleMirror(userId, "a", at);
  expect(asset().scheduledPublishQueueId).toBeUndefined();
  expect(asset().scheduledPublishedUpdate).toBeUndefined();
  await fail({ queueId: next, publishAt: at }, true);
  expect(asset().scheduledPublishStatus).toBe("failed");
});
