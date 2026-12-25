import { afterEach, describe, expect, it, vi } from "vitest";
import type { ContentAsset } from "./types";
import { calendarDate, calendarKey, isOnCalendar, scheduleTime } from "./workspace-schedule";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("local calendar days", () => {
  it("keeps a month-end Sunday at local noon and rolls into Monday only on advance", () => {
    const sunday = calendarDate("2027-01-31")!;
    expect(sunday.getDay()).toBe(0);
    expect(sunday.getHours()).toBe(12);
    expect(calendarKey(sunday)).toBe("2027-01-31");
    sunday.setDate(sunday.getDate() + 1);
    expect(calendarKey(sunday)).toBe("2027-02-01");
  });

  it("uses the device day near midnight and accepts a leap day", () => {
    vi.stubEnv("TZ", "Europe/Stockholm");
    expect(calendarKey(new Date("2028-02-28T23:30:00Z"))).toBe("2028-02-29");
    expect(calendarDate("2028-02-29")).toEqual(new Date(2028, 1, 29, 12));
  });

  it.each([
    undefined,
    "",
    "2027-1-01",
    "2027-02-29",
    "2027-04-31",
    "2027-01-31T12:00",
    "0000-01-01",
  ])("rejects a missing, malformed or impossible day %s", (value) =>
    expect(calendarDate(value)).toBeUndefined(),
  );
});

describe("scheduling a local time", () => {
  it("accepts exactly five minutes but refuses a slot that expires during a save", () => {
    const instant = new Date(2027, 0, 31, 9);
    const now = instant.getTime() - 300_000;
    expect(scheduleTime("2027-01-31T09:00", now)).toEqual({ instant, error: null });
    expect(scheduleTime("2027-01-31T09:00", now + 1)).toEqual({ instant: null, error: "soon" });
    expect(scheduleTime("2027-01-30T09:00", now)).toEqual({ instant: null, error: "soon" });
  });

  it.each(["", "2027-01-31", "2027-02-29T10:30", "2027-01-31T09:00Z", "2027-01-31T24:00"])(
    "rejects malformed or impossible wall time %s",
    (value) => expect(scheduleTime(value, 0)).toEqual({ instant: null, error: "invalid" }),
  );

  it("rejects Stockholm's spring gap and resolves the first minute after it", () => {
    vi.stubEnv("TZ", "Europe/Stockholm");
    expect(scheduleTime("2027-03-28T02:30", 0)).toEqual({ instant: null, error: "invalid" });
    expect(scheduleTime("2027-03-28T03:00", 0).instant?.toISOString()).toBe(
      "2027-03-28T01:00:00.000Z",
    );
  });

  it("rejects only the repeated interval when Stockholm clocks go back", () => {
    vi.stubEnv("TZ", "Europe/Stockholm");
    expect(scheduleTime("2027-10-31T01:59", 0).instant?.toISOString()).toBe(
      "2027-10-30T23:59:00.000Z",
    );
    for (const time of ["02:00", "02:30", "02:59"]) {
      expect(scheduleTime(`2027-10-31T${time}`, 0)).toEqual({ instant: null, error: "ambiguous" });
    }
    expect(scheduleTime("2027-10-31T03:00", 0).instant?.toISOString()).toBe(
      "2027-10-31T02:00:00.000Z",
    );
  });

  it("uses the actual offset change for half-hour rollbacks", () => {
    vi.stubEnv("TZ", "Australia/Lord_Howe");
    expect(scheduleTime("2027-04-04T01:29", 0).error).toBeNull();
    expect(scheduleTime("2027-04-04T01:30", 0).error).toBe("ambiguous");
    expect(scheduleTime("2027-04-04T02:00", 0).error).toBeNull();
  });
});

describe("calendar publication membership", () => {
  it("includes pending launches and bound live updates, excluding stale or failed ones", () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.parse("2027-01-31T08:00Z"));
    const launch = {
      status: "Approved",
      scheduledPublishAt: "2027-01-31T09:00Z",
      scheduledPublishStatus: "pending",
    } as ContentAsset;
    const live = { ...launch, livePublishStatus: "published" as const };
    const update = {
      ...live,
      scheduledPublishedUpdate: { queueId: "q", versionHash: "v", identity: "i" },
    };
    expect(isOnCalendar(launch)).toBe(true);
    expect(isOnCalendar(live)).toBe(false);
    expect(isOnCalendar(update)).toBe(true);
    for (const asset of [launch, update]) {
      expect(isOnCalendar({ ...asset, scheduledPublishStatus: "failed" })).toBe(false);
      expect(isOnCalendar({ ...asset, scheduledPublishAt: "2027-01-31T07:44Z" })).toBe(false);
    }
  });
});
