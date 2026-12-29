import { describe, expect, it } from "vitest";
import {
  cancelledSlot,
  classifyReceipt,
  currentReport,
  type Control,
} from "./weekly-control-review";

const week = "2030-10-21";
const weekly: Control = {
  revision: 3,
  engine: "weekly",
  preparation: { preparationWeekday: 5, preparationTime: "16:00", reviewLeadHours: 48 },
};
const paused: Control = { ...weekly, engine: "paused" };
const report = (control: Control) => ({
  weekStart: week,
  period: "week:" + week,
  control,
  stages: [],
});

describe("receipts for preparation settings", () => {
  const transitions = [
    { action: "pause", initial: weekly, edit: paused },
    { action: "resume", initial: paused, edit: weekly },
  ];
  it.each(transitions)(
    "separates a verified $action from a lost reply and a competing save",
    ({ edit }) => {
      const saved = { ...edit, revision: edit.revision + 1 };
      expect(classifyReceipt(edit, saved, undefined)).toBe("unknown");
      expect(classifyReceipt(edit, null, report(saved))).toBe("unconfirmed");
      expect(classifyReceipt(edit, saved, report({ ...saved }))).toBe("verified");
      const newer = { ...saved, revision: saved.revision + 1 };
      expect(classifyReceipt(edit, saved, report(newer))).toBe("conflict");
      expect(classifyReceipt(edit, newer, report(newer))).toBe("conflict");
    },
  );
  it.each(transitions)(
    "does not claim settings changed when a refused $action left the original revision",
    ({ initial, edit }) => {
      // An active lease can prevent the server from accepting the change.
      const result = classifyReceipt(edit, null, report(initial));
      expect(["unknown", "unchanged"]).toContain(result);
    },
  );
});

const selected = {
  requestId: "00000000-0000-4000-8000-000000000001",
  publishAt: "2030-10-27T02:30:00.123456+02:00",
  state: "retained",
};
const sibling = {
  requestId: "00000000-0000-4000-8000-000000000002",
  publishAt: "2030-10-27T00:30:00.123456Z",
  state: "unknown",
};
const cancelled = { ...selected, state: "cancelled", publishAt: sibling.publishAt };
const stopped = { ...sibling, state: "cancelled" };
const extra = { ...sibling, requestId: "00000000-0000-4000-8000-000000000003" };

describe("fresh preparation reports", () => {
  const data = { ...report(weekly), stages: [selected, sibling] };
  const read = {
    isSuccess: true,
    isError: false,
    isFetching: false,
    isPlaceholderData: false,
    fetchStatus: "idle",
    data,
  };
  it("uses a completed refresh for the selected week", () => {
    expect(currentReport(read, week)).toEqual(data);
  });
  it.each([
    { isSuccess: false, isError: true },
    { isFetching: true, fetchStatus: "fetching" },
    { fetchStatus: "paused" },
    { isPlaceholderData: true },
    { data: { ...data, weekStart: "2030-10-28" } },
    { data: { ...data, period: "week:2030-10-28" } },
    { data: { ...data, stages: [selected, cancelled] } },
  ])("withholds a cached or inconsistent report (#%#)", (change) => {
    expect(currentReport({ ...read, ...change }, week)).toBeUndefined();
  });
});

describe("whole-slot preparation cancellation", () => {
  const before = [selected, sibling];
  it("counts all stages at the same instant across offsets and any row order", () => {
    expect(cancelledSlot(before, selected, [stopped, cancelled])).toBe(true);
    expect(cancelledSlot(before, selected, [cancelled, sibling])).toBe(false);
    expect(cancelledSlot(before, selected, [cancelled])).toBe(false);
    expect(cancelledSlot(before, selected, [stopped])).toBe(false);
  });
  it("includes a new stage at that instant in the final check", () => {
    expect(cancelledSlot(before, selected, [cancelled, stopped, extra])).toBe(false);
    expect(
      cancelledSlot(before, selected, [cancelled, stopped, { ...extra, state: "cancelled" }]),
    ).toBe(true);
  });
  it("distinguishes the repeated Stockholm wall time and adjacent database microseconds", () => {
    const repeat = { ...extra, publishAt: "2030-10-27T02:30:00.123456+01:00" };
    const adjacent = { ...extra, publishAt: "2030-10-27T00:30:00.123457Z" };
    for (const other of [repeat, adjacent]) {
      expect(cancelledSlot([...before, other], selected, [cancelled, other, stopped])).toBe(true);
      expect(
        cancelledSlot(before, selected, [cancelled, { ...stopped, publishAt: other.publishAt }]),
      ).toBe(false);
    }
  });
  it("accepts equivalent omitted or padded fractions", () => {
    const whole = { ...selected, publishAt: "2030-10-27T00:30:00Z" };
    const padded = { ...cancelled, publishAt: "2030-10-27T02:30:00.000000+02:00" };
    expect(cancelledSlot([whole], whole, [padded])).toBe(true);
  });
  it("does not infer success from absent, duplicated or invalid requests", () => {
    expect(cancelledSlot(before, selected, [])).toBe(false);
    expect(cancelledSlot([sibling], selected, [cancelled, stopped])).toBe(false);
    expect(cancelledSlot([...before, selected], selected, [cancelled, stopped])).toBe(false);
    expect(cancelledSlot(before, selected, [cancelled, stopped, cancelled])).toBe(false);
    expect(cancelledSlot(before, selected, [cancelled, { ...stopped, publishAt: "invalid" }])).toBe(
      false,
    );
  });
});
