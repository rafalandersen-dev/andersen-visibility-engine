import { describe, expect, it } from "vitest";
import { forecastBalance, forecastDemand, type ForecastInput } from "./schedule-forecast";
import type { AutoSchedulerConfig } from "./auto-scheduler";
import { monthlySchedulerDrafts } from "./scheduler-capacity";

const friday: AutoSchedulerConfig = {
  enabled: true,
  weekdays: [5],
  publishTime: "09:00",
  timeZone: "Europe/Stockholm",
  mode: "auto_publish",
};
const tuesday: AutoSchedulerConfig = { ...friday, weekdays: [2], mode: "approve_first" };
const input: ForecastInput = {
  now: new Date("2026-12-31T23:59:59Z"),
  projectId: "current",
  proposed: friday,
  projects: [{ id: "current", autoScheduler: { ...tuesday, enabled: false } }],
  assets: [],
  scheduled: [],
  controls: [],
};
const january = ["01", "08", "15", "22", "29"].map((day) => "2027-01-" + day + "T08:00:00Z");
describe("monthly schedule forecast", () => {
  it("replaces a disabled cadence before Save and counts all eligible projects exactly once across New Year", () => {
    const preview: ForecastInput = {
      ...input,
      projects: [
        ...input.projects,
        { id: "second", autoScheduler: tuesday },
        { id: "weekly", autoScheduler: friday },
        { id: "paused", autoScheduler: friday },
        { id: "disabled", autoScheduler: { ...friday, enabled: false } },
        { id: "no-schedule" },
      ],
      controls: [
        { projectId: "second", engine: "monthly" },
        { projectId: "paused", engine: "paused" },
        { projectId: "weekly", engine: "weekly" },
      ],
      scheduled: [
        { projectId: "current", status: "pending", publishAt: january[0] },
        { projectId: "current", status: "publishing", publishAt: january[1] },
        { projectId: "second", status: "review_required", publishAt: "2027-01-05T09:00:00+01:00" },
        { projectId: "current", status: "failed", publishAt: january[3] },
        { projectId: "current", status: "cancelled", publishAt: january[4] },
        { projectId: "paused", status: "pending", publishAt: january[4] },
      ],
      assets: [
        {
          projectId: "current",
          autoScheduledFor: "2027-01",
          autoSchedulerPlannedAt: january[0],
          scheduledPublishAt: january[0],
        },
        { projectId: "current", autoScheduledFor: "2027-01" },
        {
          projectId: "current",
          autoScheduledFor: "week:2027-01-18",
          autoSchedulerPlannedAt: january[3],
        },
        { projectId: "second", autoScheduledFor: "2026-12" },
      ],
    };
    const before = structuredClone(preview);
    // Five Fridays less two bookings, a weekly draft and one legacy monthly
    // draft. Four Tuesdays less one booking. A mirrored draft counts once.
    expect(forecastDemand(preview)).toEqual({
      plannedPeriod: "2027-01",
      projectMissing: 1,
      totalMissing: 4,
    });
    expect(preview).toEqual(before);
  });
  it("filters mixed workspace drafts before monthly slot matching, preserving only month-specific legacy counts", () => {
    const weekly = {
      projectId: "current",
      autoScheduledFor: "week:2026-12-28",
      autoSchedulerPlannedAt: january[0],
    };
    const legacy = { projectId: "current", autoScheduledFor: "2027-01" };
    const content = [
      weekly,
      legacy,
      { ...weekly, projectId: "another" },
      { ...legacy, projectId: "another" },
      { ...legacy, autoScheduledFor: "2026-12" },
      { ...weekly, autoSchedulerPlannedAt: undefined },
      { ...weekly, autoSchedulerPlannedAt: "2027-01-01T08:00:00" },
      { ...weekly, autoSchedulerPlannedAt: "invalid" },
      { ...weekly, autoScheduledFor: "week:2026-12-32" },
    ];
    expect(monthlySchedulerDrafts(content, "current", "2027-01")).toEqual([weekly, legacy]);
  });
  it("reserves only the weekly draft’s actual slot after switching to monthly across New Year", () => {
    const weekly = {
      projectId: "current",
      autoScheduledFor: "week:2026-12-28",
      autoSchedulerPlannedAt: "2026-12-31T22:00:00-10:00", // Jan 1, 09:00 in Stockholm
    };
    const preview: ForecastInput = {
      ...input,
      projects: [...input.projects, { id: "other", autoScheduler: friday }],
      controls: [{ projectId: "current", engine: "monthly" }],
      assets: [
        weekly,
        { ...weekly, autoSchedulerPlannedAt: january[0] },
        { projectId: "current", autoScheduledFor: "week:2027-01-04" },
        { projectId: "current", autoScheduledFor: "2026-12" },
      ],
    };
    expect(forecastDemand(preview)).toEqual({
      plannedPeriod: "2027-01",
      projectMissing: 4,
      totalMissing: 9,
    });
    expect(
      forecastDemand({
        ...preview,
        scheduled: [{ projectId: "current", status: "pending", publishAt: january[0] }],
      }),
    ).toMatchObject({ projectMissing: 4, totalMissing: 9 });
    expect(
      forecastDemand({ ...preview, proposed: { ...friday, publishTime: "09:01" } }),
    ).toMatchObject({ projectMissing: 5, totalMissing: 10 });
  });
  it("uses the changed cadence instead of adding it to a saved one", () => {
    const projects = [{ id: "current", autoScheduler: tuesday }];
    expect(forecastDemand({ ...input, projects })?.totalMissing).toBe(5);
    expect(forecastDemand({ ...input, projects, proposed: tuesday })?.totalMissing).toBe(4);
  });
  it("distinguishes a completely covered project from an ineligible project", () => {
    const assets = january.map((autoSchedulerPlannedAt) => ({
      projectId: "current",
      autoScheduledFor: "2027-01",
      autoSchedulerPlannedAt,
    }));
    expect(forecastDemand({ ...input, assets })).toEqual({
      plannedPeriod: "2027-01",
      projectMissing: 0,
      totalMissing: 0,
    });
    expect(
      forecastDemand({
        ...input,
        assets,
        projects: [...input.projects, { id: "second", autoScheduler: tuesday }],
      }),
    ).toMatchObject({ projectMissing: 0, totalMissing: 4 });
  });
  it.each(["weekly", "paused"] as const)(
    "returns no monthly projection for a %s target",
    (engine) => {
      expect(forecastDemand({ ...input, controls: [{ projectId: "current", engine }] })).toBeNull();
    },
  );
  it("honors either instant of a repeated local minute", () => {
    const autumn = {
      ...input,
      now: new Date("2026-09-11T00:00:00Z"),
      proposed: { ...friday, weekdays: [7], publishTime: "02:30" },
    };
    for (const hour of ["00", "01"]) {
      expect(
        forecastDemand({
          ...autumn,
          scheduled: [
            {
              projectId: "current",
              status: "review_required",
              publishAt: "2026-10-25T" + hour + ":30:58Z",
            },
          ],
        }),
      ).toEqual({ plannedPeriod: "2026-10", projectMissing: 3, totalMissing: 3 });
    }
  });
  it.each([
    { enabled: false },
    { weekdays: [] },
    { weekdays: [2, 2] },
    { weekdays: [0] },
    { weekdays: [1.5] },
    { publishTime: "24:00" },
    { timeZone: "" },
    { timeZone: "not/a-zone" },
    { timeZone: "+02:00" },
    { timeZone: " Europe/Stockholm " },
  ])("rejects unavailable or malformed proposals %j", (patch) => {
    expect(forecastDemand({ ...input, proposed: { ...friday, ...patch } })).toBeNull();
  });
  it("does not default bad controls or guess an account total when a monthly project is invalid", () => {
    const control = { projectId: "current", engine: "monthly" } as const;
    expect(forecastDemand({ ...input, controls: [control, control] })).toBeNull();
    expect(
      forecastDemand({ ...input, controls: undefined } as unknown as ForecastInput),
    ).toBeNull();
    expect(
      forecastDemand({ ...input, projects: [...input.projects, ...input.projects] }),
    ).toBeNull();
    expect(forecastDemand({ ...input, projectId: "absent" })).toBeNull();
    expect(forecastDemand({ ...input, now: new Date(NaN) })).toBeNull();
    expect(
      forecastDemand({
        ...input,
        scheduled: [{ projectId: "current", status: "pending", publishAt: "unconfirmed" }],
      }),
    ).toBeNull();
    const projects = [
      ...input.projects,
      { id: "other", autoScheduler: { ...tuesday, timeZone: "bad zone" } },
    ];
    expect(forecastDemand({ ...input, projects })).toBeNull();
    expect(
      forecastDemand({ ...input, projects, controls: [{ projectId: "other", engine: "paused" }] })
        ?.totalMissing,
    ).toBe(5);
  });
});
describe("account allowance after estimated work", () => {
  it("keeps enough, exact, exhausted and unlimited balances distinct", () => {
    expect(forecastBalance(5, 8)).toEqual({
      status: "verified",
      remaining: 8,
      shortfall: 0,
      after: 3,
    });
    expect(forecastBalance(5, 5)).toEqual({
      status: "verified",
      remaining: 5,
      shortfall: 0,
      after: 0,
    });
    expect(forecastBalance(5, 3)).toEqual({
      status: "verified",
      remaining: 3,
      shortfall: 2,
      after: 0,
    });
    expect(forecastBalance(5, 0)).toEqual({
      status: "verified",
      remaining: 0,
      shortfall: 5,
      after: 0,
    });
    expect(forecastBalance(0, 0)).toEqual({
      status: "verified",
      remaining: 0,
      shortfall: 0,
      after: 0,
    });
    expect(forecastBalance(5, -1)).toEqual({ status: "unlimited" });
  });
  it("never turns an unknown balance or invalid demand into a zero or unlimited allowance", () => {
    for (const n of [undefined, null, -2, NaN, Infinity, 0.5, Number.MAX_SAFE_INTEGER + 1])
      expect(forecastBalance(5, n)).toEqual({ status: "unknown" });
    for (const n of [-1, NaN, Infinity, 0.5, Number.MAX_SAFE_INTEGER + 1])
      expect(forecastBalance(n, -1)).toEqual({ status: "unknown" });
  });
});
