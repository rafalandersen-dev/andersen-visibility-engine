import { expect, vi, it, beforeEach } from "vitest";
const f = vi.hoisted(() => ({
  verify: vi.fn(),
  read: vi.fn(),
  header: vi.fn(),
  middleware: vi.fn(),
}));
vi.mock("@/integrations/supabase/auth-middleware", () => ({ requireSupabaseAuth: f.verify }));
vi.mock("@tanstack/react-start/server", () => ({ setResponseHeader: f.header }));
vi.mock("./schedule-forecast.server", () => ({ readScheduleForecast: f.read }));
vi.mock("@tanstack/react-start", () => ({
  createServerFn: (opts: unknown) => ({
    middleware: (layers: unknown[]) => {
      f.middleware(opts, layers);
      return {
        inputValidator: (parse: (i: unknown) => unknown) => ({
          handler:
            (run: (args: unknown) => unknown) =>
            async ({ data, context }: { data: unknown; context: unknown }) =>
              run({ data: parse(data), context }),
        }),
      };
    },
  }),
}));
import { previewScheduleFn } from "./schedule-forecast.functions";
const call = previewScheduleFn as unknown as (v: unknown) => Promise<unknown>;
const owner = "00000000-0000-4000-8000-000000000001";
const input = {
  expectedUserId: owner,
  projectId: "garden",
  weekdays: [1],
  timeZone: "Europe/Stockholm",
  publishTime: "09:00",
};
const context = { userId: owner, claims: { sub: owner, is_anonymous: false } };
beforeEach(() => {
  f.read.mockReset();
  f.header.mockReset();
});
it("uses the verified session and prevents response caching", async () => {
  expect(f.middleware).toHaveBeenCalledWith({ method: "POST" }, [f.verify]);
  f.read.mockResolvedValue({ status: "paused" });
  expect(await call({ data: input, context })).toEqual({ status: "paused" });
  expect(f.header).toHaveBeenCalledWith("Cache-Control", "private, no-store");
  expect(f.read).toHaveBeenCalledExactlyOnceWith(owner, input);
});
it.each([
  { ...context, claims: { ...context.claims, sub: "else" } },
  { ...context, userId: "else" },
  { ...context, claims: { ...context.claims, is_anonymous: true } },
])("rejects a changed or anonymous session %#", async (altered) => {
  expect(await call({ context: altered, data: input })).toEqual({ status: "unavailable" });
  expect(f.read).not.toHaveBeenCalled();
});
it.each(["remaining", "budget", "userId", "mode", "summaryEmail", "projects"])(
  "rejects a submitted %s",
  async (key) => {
    await expect(call({ context, data: { ...input, [key]: "ignored" } })).rejects.toThrow();
    expect(f.read).not.toHaveBeenCalled();
  },
);

it.each(["Unknown/Invalid", "+02:00", " UTC ", ""])(
  "checks zone %j before any workspace read",
  async (timeZone) => {
    await expect(call({ context, data: { ...input, timeZone } })).rejects.toThrow();
    expect(f.read).not.toHaveBeenCalled();
  },
);
