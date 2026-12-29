import { describe, it, expect } from "vitest";
import { canOpenSavedWork, relevantSchedule } from "./saved-work";
import type { ContentAsset } from "./types";
import { scheduleReview } from "@/i18n/schedule-review";
const saved = {
  id: "draft",
  projectId: "site",
  livePublishStatus: "published",
  scheduledPublishedUpdate: { queueId: "current", identity: "example", versionHash: "fixture" },
} as ContentAsset;
const row = {
  id: "current",
  asset_id: "draft",
  status: "review_required",
  publish_at: "2030-01-03T11:00:00Z",
};
const state = {
  userId: "owner",
  hydrated: true,
  hydrationFailed: false,
  projects: [{ id: "site" }],
  content: [saved],
};
describe("read-only recovery navigation", () => {
  it.each([
    [undefined, undefined, true],
    [undefined, "current", false],
    ["draft", undefined, true],
    ["draft", "current", true],
    ["draft", "previous", false],
    ["draft", "", false],
    ["other", "current", false],
    [" ", "current", false],
  ] as const)("checks saved asset %j and queue %j", (id, queue, expected) => {
    expect(canOpenSavedWork(state, "owner", "site", id, queue)).toBe(expected);
  });
  it.each([undefined, "current", "newer"])(
    "honours the correct queue after a failed edit %s",
    (queueId) => {
      const asset = {
        ...saved,
        livePublishStatus: "failed" as const,
        liveUrl: "https://site.invalid/post",
      };
      expect(
        canOpenSavedWork({ ...state, content: [asset] }, "owner", "site", "draft", queueId),
      ).toBe(queueId !== "newer");
    },
  );
  it.each(["", " ", "foreign"])("rejects foreign or blank owner and project values %j", (value) => {
    expect(canOpenSavedWork(state, value, "site")).toBe(false);
    expect(canOpenSavedWork(state, "owner", value)).toBe(false);
  });
  it("held updates remain visible independently of the planning horizon", () => {
    const horizon = Date.parse(row.publish_at) - 1;
    expect(relevantSchedule(saved, row, horizon)).toBe(true);
    expect(relevantSchedule(saved, { ...row, status: "pending" }, horizon)).toBe(false);
    expect(relevantSchedule(saved, { ...row, id: "old" }, horizon)).toBe(false);
    expect(relevantSchedule(saved, { ...row, status: "pending", publish_at: "bad" }, horizon)).toBe(
      false,
    );
  });
  it.each(["en", "sv", "pl", "da"] as const)(
    "supplies visible holds, time and counts without exposing history in %s",
    (lang) => {
      const copy = scheduleReview[lang];
      expect(copy.original("13:45")).toContain("13:45");
      expect(copy.heldCount(17)).toContain("17");
      expect(copy.verify.length).toBeGreaterThan(60);
      expect(copy.inspect.length).toBeGreaterThan(5);
      expect(copy.held).not.toEqual(copy.empty);
    },
  );
});
