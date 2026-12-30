import { beforeEach, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  auth: Symbol("auth"),
  middleware: [] as unknown[][],
  read: vi.fn(),
  write: vi.fn(),
  remove: vi.fn(),
  cancel: vi.fn(),
}));
vi.mock("@/integrations/supabase/auth-middleware", () => ({ requireSupabaseAuth: h.auth }));
vi.mock("@tanstack/react-start", () => ({
  createServerFn: () => {
    let parse = (data: unknown) => data;
    const builder = {
      middleware: (items: unknown[]) => {
        h.middleware.push(items);
        return builder;
      },
      inputValidator: (fn: typeof parse) => {
        parse = fn;
        return builder;
      },
      handler: (fn: (args: unknown) => unknown) => (args: { context: unknown; data: unknown }) =>
        fn({ ...args, data: parse(args.data) }),
    };
    return builder;
  },
}));

vi.mock("./schedule-booking.server", () => ({
  inspectCancellation: h.read,
  cancelConfirmedBooking: h.cancel,
  mirrorConfirmedBooking: h.write,
}));
vi.mock("./editor-delete.server", () => ({ deleteSavedArticle: h.remove }));
import {
  inspectScheduledCancellationFn,
  cancelScheduledPublishFn,
  deleteSavedArticleFn,
} from "./schedule.functions";

const owner = "10000000-0000-4000-8000-000000000001";
const other = "10000000-0000-4000-8000-000000000002";
const snapshot = {
  expectedOwnerId: owner,
  projectId: "p",
  assetId: "a",
  expectedRev: 7,
  status: "pending",
  publishAt: "2099-12-01T10:00:00.123456Z",
};
const confirmed = { ...snapshot, queueId: "10000000-0000-4000-8000-000000000003" };
const removal = { ...snapshot, expectedAsset: "a".repeat(64) };
const call = async (fn: unknown, data: unknown, userId = owner) =>
  (fn as (args: unknown) => Promise<unknown>)({ context: { userId }, data });

beforeEach(() => {
  vi.clearAllMocks();
});
it("requires authentication on all schedule handlers", () => {
  expect(h.middleware).toHaveLength(5);
  for (const chain of h.middleware) expect(chain).toEqual([h.auth]);
});
it("resolves an older time-only slot before cancellation, then pins the exact reference", async () => {
  h.read.mockResolvedValueOnce({ inFlight: false, booking: confirmed });
  h.cancel.mockResolvedValueOnce({ cancelled: true });
  await expect(call(inspectScheduledCancellationFn, snapshot)).resolves.toEqual({
    inFlight: false, booking: confirmed,
  });
  expect(h.read).toHaveBeenCalledExactlyOnceWith(owner, snapshot);
  expect(h.cancel).not.toHaveBeenCalled();
  await expect(call(cancelScheduledPublishFn, confirmed)).resolves.toEqual({ cancelled: true });
  expect(h.cancel).toHaveBeenCalledExactlyOnceWith(owner, confirmed);
  expect(h.write).not.toHaveBeenCalled();
});
it.each([
  { assetId: "a" },
  snapshot,
  { ...confirmed, expectedOwnerId: undefined },
  { ...confirmed, expectedRev: -1 },
  { ...confirmed, status: "publishing" },
  { ...confirmed, publishAt: "2099-12-01T10:00:00.1234567Z" },
])("rejects incomplete or ineligible cancellation input %#", async (input) => {
  await expect(call(cancelScheduledPublishFn, input)).rejects.toThrow();
  expect(h.cancel).not.toHaveBeenCalled();
  expect(h.read).not.toHaveBeenCalled();
});
it("stops a switched session before inspection, cancellation or deletion", async () => {
  await expect(call(inspectScheduledCancellationFn, snapshot, other)).rejects.toThrow("schedule_changed");
  await expect(call(cancelScheduledPublishFn, confirmed, other)).rejects.toThrow("schedule_changed");
  await expect(call(deleteSavedArticleFn, removal, other)).rejects.toThrow("schedule_changed");
  expect(h.read).not.toHaveBeenCalled();
  expect(h.cancel).not.toHaveBeenCalled();
  expect(h.remove).not.toHaveBeenCalled();
});
it("does not submit a second operation after an unknown cancellation", async () => {
  h.cancel.mockRejectedValueOnce(new Error("network"));
  await expect(call(cancelScheduledPublishFn, confirmed)).rejects.toThrow("network");
  expect(h.cancel).toHaveBeenCalledTimes(1);
  expect(h.remove).not.toHaveBeenCalled();
});
