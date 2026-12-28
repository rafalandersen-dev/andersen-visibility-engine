import { afterEach, describe, expect, it, vi } from "vitest";
import { linkedAssetFor } from "./pipeline";
import { todayFocus } from "./today-focus";
import type { ContentAsset, Opportunity } from "./types";

const opportunity = (over: Partial<Opportunity> = {}) =>
  ({
    id: "o1",
    projectId: "p1",
    title: "Service page",
    status: "prioritized",
    ...over,
  }) as Opportunity;
const asset = (over: Partial<ContentAsset> = {}) =>
  ({
    id: "a1",
    projectId: "p1",
    opportunityId: "o1",
    title: "Service page",
    markdown: "Draft",
    status: "Approved",
    ...over,
  }) as ContentAsset;
const armed = {
  scheduledPublishAt: "2026-10-25T09:00:00Z",
  scheduledPublishStatus: "pending" as const,
};
afterEach(() => vi.useRealTimers());

describe("Today selects real next work without mutating it", () => {
  it("shows approved unqueued work as ready, never armed or published", () => {
    const a = asset();
    const before = structuredClone(a);
    expect(todayFocus([opportunity()], [a])).toMatchObject({ asset: { id: "a1" }, stage: "ready" });
    expect(a).toEqual(before);
  });
  it("prioritizes failed publication over ready and review work", () => {
    const a = asset({ id: "failed", opportunityId: undefined, livePublishStatus: "failed" });
    expect(todayFocus([opportunity()], [asset(), a])?.asset?.id).toBe("failed");
  });
  it("keeps review-required scheduling truthful", () => {
    expect(
      todayFocus([opportunity()], [asset({ ...armed, scheduledPublishStatus: "review_required" })])
        ?.stage,
    ).toBe("in_review");
  });
  it("shows scheduled work before unfinished drafts and chooses its earliest queue time", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-23T12:00:00Z"));
    const result = todayFocus(
      [opportunity()],
      [
        asset({ status: "Draft" }),
        asset({
          ...armed,
          id: "later",
          opportunityId: undefined,
          scheduledPublishAt: "2026-10-26T09:00:00Z",
        }),
        asset({ ...armed, id: "first", opportunityId: undefined }),
      ],
    );
    expect(result).toMatchObject({ asset: { id: "first" }, stage: "armed" });
  });
  it("flags a pending asset with an invalid time instead of announcing a schedule", () => {
    const malformed = asset({ ...armed, scheduledPublishAt: "invalid" });
    expect(todayFocus([opportunity()], [malformed])).toMatchObject({
      stage: "needs_fixing",
      asset: malformed,
    });
  });
  it("selects the earliest actual publication time across offset formats and keeps scheduled updates live", () => {
    const first = asset({ ...armed, scheduledPublishAt: "2099-12-28T10:00:00+04:00" });
    const later = asset({ ...armed, id: "later", scheduledPublishAt: "2099-12-28T07:00:00Z" });
    const update = {
      ...first,
      livePublishStatus: "published" as const,
      scheduledPublishedUpdate: { queueId: "q", versionHash: "v", identity: "i" },
    };
    expect(linkedAssetFor(opportunity(), [later, first])).toBe(first);
    expect(linkedAssetFor(opportunity(), [later, update])).toBe(update);
    expect(
      linkedAssetFor(opportunity(), [asset({ ...armed, scheduledPublishAt: "invalid" }), later]),
    ).toBe(later);
    expect(todayFocus([opportunity()], [later, first])).toMatchObject({
      stage: "armed",
      asset: first,
    });
    expect(todayFocus([opportunity()], [later, update])).toMatchObject({
      stage: "live",
      asset: update,
    });
    expect(todayFocus([opportunity({ status: "archived" })], [update])).toMatchObject({
      stage: "live",
      asset: update,
    });
    expect(todayFocus([opportunity({ deletedAt: "2026-10-22" })], [update])).toMatchObject({
      stage: "live",
      asset: update,
    });
    expect(todayFocus([], [update, asset({ id: "draft", status: "Draft" })])).toMatchObject({
      stage: "live",
      asset: update,
    });
    expect(
      todayFocus([], [update, asset({ id: "error", scheduledPublishStatus: "failed" })]),
    ).toMatchObject({ stage: "needs_fixing", asset: { id: "error" } });
    expect(
      todayFocus([], [update, asset({ id: "held", scheduledPublishStatus: "review_required" })]),
    ).toMatchObject({ stage: "in_review", asset: { id: "held" } });
  });
  it("never hides an armed article behind a newer inert draft or an archived opportunity", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-23T12:00:00Z"));
    expect(
      todayFocus(
        [opportunity()],
        [asset({ ...armed }), asset({ id: "new", status: "Draft", updatedAt: "2026-10-23" })],
      )?.asset?.id,
    ).toBe("a1");
    expect(todayFocus([opportunity({ status: "archived" })], [asset({ ...armed })])?.stage).toBe(
      "armed",
    );
  });
  it("does not resurrect archived or deleted inert drafts", () => {
    expect(todayFocus([opportunity({ status: "archived" })], [asset()])).toBeUndefined();
    expect(todayFocus([opportunity({ deletedAt: "2026-10-22" })], [asset()])).toBeUndefined();
  });
  it("keeps delivery visible for parked, archived and deleted opportunities", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-23T12:00:00Z"));
    for (const hidden of [
      opportunity({ archivedAt: "2026-10-22" }),
      opportunity({ status: "Discarded" as Opportunity["status"] }),
      opportunity({ status: "archived" }),
      opportunity({ deletedAt: "2026-10-22" }),
    ]) {
      expect(todayFocus([hidden], [asset({ ...armed })])?.stage).toBe("armed");
      expect(
        todayFocus([hidden], [asset({ ...armed, scheduledPublishAt: "2026-10-22T09:00:00Z" })])
          ?.stage,
      ).toBe("needs_fixing");
      expect(todayFocus([hidden], [asset({ scheduledPublishStatus: "failed" })])?.stage).toBe(
        "needs_fixing",
      );
      expect(
        todayFocus([hidden], [asset({ scheduledPublishStatus: "review_required" })])?.stage,
      ).toBe("in_review");
    }
  });
  it("shows standalone drafts, while live and missing-live drafts are not pending tasks", () => {
    expect(todayFocus([], [asset({ opportunityId: undefined, status: "Draft" })])?.stage).toBe(
      "writing",
    );
    expect(
      todayFocus([opportunity({ canonicalUrl: "https://example.invalid/live" })], []),
    ).toBeUndefined();
    expect(todayFocus([], [asset({ liveUrl: "https://example.invalid/live" })])).toBeUndefined();
  });
  it("opens an opportunity when work has no draft, and has an honest empty state", () => {
    expect(todayFocus([opportunity()], [])).toMatchObject({ item: { id: "o1" }, stage: "queued" });
    expect(todayFocus([], [])).toBeUndefined();
  });
});
