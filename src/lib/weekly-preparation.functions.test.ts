import { beforeEach, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  auth: Symbol("auth"),
  middleware: [] as unknown[][],
  read: vi.fn(),
  write: vi.fn(),
  report: vi.fn(),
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
vi.mock("./weekly-preparation.server", () => ({
  readSchedulerControl: h.read,
  setSchedulerControl: h.write,
  readWeeklyPreparation: h.report,
}));
vi.mock("./weekly-stage.server", () => ({ cancelWeeklySlot: h.cancel }));
import {
  cancelWeeklySlotFn,
  readSchedulerControlFn,
  readWeeklyPreparationFn,
  setSchedulerControlFn,
} from "./weekly-preparation.functions";

const ownerId = "00000000-0000-4000-8000-000000000001";
const otherId = "00000000-0000-4000-8000-000000000002";
const requestId = "00000000-0000-4000-8000-000000000003";
const projectId = "synthetic-project";
const scope = { projectId, ownerId };
const request = { projectId, expectedOwnerId: ownerId };
const weekStart = "2030-01-07";
const preparation = { preparationWeekday: 5, preparationTime: "16:00", reviewLeadHours: 48 };
const control = { revision: 3, engine: "weekly", preparation };
const update = { expectedRevision: 3, engine: "paused", preparation };
const receipt = { revision: 4, engine: "paused", preparation };
const report = { weekStart, period: "week:" + weekStart, control, readiness: [], stages: [] };
const call = async (fn: unknown, data: unknown, userId = ownerId) =>
  (fn as (args: unknown) => Promise<unknown>)({ context: { userId }, data });
const readWeek = () => call(readWeeklyPreparationFn, { ...request, weekStart });

beforeEach(() => {
  vi.resetAllMocks();
  h.read.mockResolvedValue({ ...control, preparation: { ...preparation } });
  h.write.mockResolvedValue(receipt);
  h.report.mockResolvedValue(report);
  h.cancel.mockResolvedValue(undefined);
});

it("registers authentication on all four scheduling operations", () => {
  expect(h.middleware).toEqual([[h.auth], [h.auth], [h.auth], [h.auth]]);
});
it.each([
  { action: "read controls", fn: readSchedulerControlFn, fields: {} },
  { action: "save controls", fn: setSchedulerControlFn, fields: update },
  { action: "read a week", fn: readWeeklyPreparationFn, fields: { weekStart } },
  { action: "cancel a slot", fn: cancelWeeklySlotFn, fields: { requestId } },
])(
  "rejects a switched, missing or invalid owner before attempting to $action",
  async ({ fn, fields }) => {
    const data = { ...request, ...fields };
    await expect(call(fn, data, otherId)).rejects.toThrow();
    await expect(call(fn, { projectId, ...fields })).rejects.toThrow();
    await expect(call(fn, { ...data, expectedOwnerId: "invalid" }, "invalid")).rejects.toThrow();
    await expect(call(fn, { ...data, ownerId: otherId })).rejects.toThrow();
    for (const service of [h.read, h.write, h.report, h.cancel])
      expect(service).not.toHaveBeenCalled();
  },
);
it("forwards the authenticated scope and only the validated control fields", async () => {
  await expect(call(readSchedulerControlFn, request)).resolves.toEqual(control);
  expect(h.read).toHaveBeenCalledExactlyOnceWith(scope);
  await expect(call(setSchedulerControlFn, { ...request, ...update })).resolves.toEqual(receipt);
  expect(h.write).toHaveBeenCalledExactlyOnceWith(scope, update);
});
it("cancels the requested slot once under the authenticated scope", async () => {
  await expect(call(cancelWeeklySlotFn, { ...request, requestId })).resolves.toBeUndefined();
  expect(h.cancel).toHaveBeenCalledExactlyOnceWith(scope, requestId);
});
it("checks control again only after the weekly report resolves and returns the complete report", async () => {
  h.report.mockImplementationOnce(async () => {
    await Promise.resolve();
    expect(h.read).not.toHaveBeenCalled();
    return report;
  });
  await expect(readWeek()).resolves.toEqual(report);
  expect(h.report).toHaveBeenCalledExactlyOnceWith(scope, weekStart);
  expect(h.read).toHaveBeenCalledExactlyOnceWith(scope);
});
it.each([{ weekStart: "2030-01-14" }, { period: "week:2030-01-14" }])(
  "rejects a different weekly identity %o",
  async (change) => {
    h.report.mockResolvedValue({ ...report, ...change });
    await expect(readWeek()).rejects.toThrow();
    expect(h.report).toHaveBeenCalledExactlyOnceWith(scope, weekStart);
  },
);
it.each([
  { revision: 4 },
  { engine: "paused" },
  { preparation: { ...preparation, preparationWeekday: 4 } },
  { preparation: { ...preparation, preparationTime: "16:30" } },
  { preparation: { ...preparation, reviewLeadHours: 72 } },
])("rejects a report when the final control read differs by %o", async (change) => {
  h.read.mockResolvedValue({ ...control, ...change });
  await expect(readWeek()).rejects.toThrow();
  expect(h.report).toHaveBeenCalledExactlyOnceWith(scope, weekStart);
  expect(h.read).toHaveBeenCalledExactlyOnceWith(scope);
});
it("withholds the report when the final control read fails", async () => {
  h.read.mockRejectedValue(Error("synthetic read failure"));
  await expect(readWeek()).rejects.toThrow();
  expect(h.report).toHaveBeenCalledExactlyOnceWith(scope, weekStart);
  expect(h.read).toHaveBeenCalledExactlyOnceWith(scope);
});
