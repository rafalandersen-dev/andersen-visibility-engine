import { describe, expect, it, vi } from "vitest";
import { bookingControls, bookingState } from "./useBookingCheck";
import { bookingStatusSchema, type BookingStatus } from "@/lib/booking-status";
import type { ContentAsset } from "@/lib/types";
import { bookingCopy } from "@/i18n/booking-check";

vi.mock("@/lib/store", () => ({}));
vi.mock("@/lib/booking-status.functions", () => ({}));

const id = "00000000-0000-4000-8000-000000000001";
const replaced = "00000000-0000-4000-8000-000000000002";
const at = "2099-12-01T10:00:00.123456Z";
const row = { id, publishAt: at, status: "pending" as const };
const slot = {
  scheduledPublishAt: "2099-12-01T11:00:00.123456+01:00",
  scheduledPublishQueueId: id,
  scheduledPublishStatus: "pending",
} as ContentAsset;
const blocked = { manual: false, schedule: false, cancel: false };
const booked = { manual: false, schedule: true, cancel: true };
const read: BookingStatus = { active: row, mirror: "matched", previous: "unknown" };

describe("Queue observation in Publish", () => {
  it.each(["checking", "unknown", "unsaved"] as const)("holds all sends when %s", (state) => {
    expect(bookingControls(state, slot)).toEqual(blocked);
  });
  it("allows manual sends only after finding no active booking and no stale mirror", () => {
    const empty: BookingStatus = { active: null, mirror: "empty", previous: "unknown" };
    expect(bookingControls(empty, {} as ContentAsset)).toEqual({
      manual: true,
      schedule: true,
      cancel: false,
    });
    expect(bookingState(empty)).toBe("empty");
    expect(bookingState({ ...empty, previous: "other" })).toBe("empty");
    const stale: BookingStatus = { ...empty, mirror: "conflict", previous: "cancelled" };
    expect(bookingState(stale)).toBe("cancelled");
    expect(bookingControls(stale, slot)).toEqual(blocked);
  });
  it("displays the replacement instead of reporting only a cancellation", () => {
    const result: BookingStatus = {
      ...read,
      active: { ...row, id: replaced },
      previous: "cancelled",
      mirror: "conflict",
    };
    expect(bookingState(result)).toBe("conflict");
    expect(bookingControls(result, slot)).toEqual(blocked);
  });
  it("retains intentional cancellation of a matching slot after its live version changed", () => {
    expect(bookingControls({ ...read, mirror: "conflict" }, slot)).toEqual({
      ...blocked,
      cancel: true,
    });
    expect(bookingControls(read, slot)).toEqual(booked);
  });
  it("retains cancellation of a held legacy slot even without approval", () => {
    expect(
      bookingControls(
        { ...read, mirror: "legacy", active: { ...row, status: "review_required" } },
        { ...slot, scheduledPublishQueueId: undefined, scheduledPublishStatus: "review_required" },
      ),
    ).toEqual(booked);
  });
  it.each([
    { scheduledPublishAt: "2099-12-01T10:00:00.123457Z" },
    { scheduledPublishQueueId: replaced },
    { scheduledPublishedUpdate: { queueId: replaced } },
    { scheduledPublishStatus: "review_required" },
    { scheduledPublishAt: undefined },
  ])("holds a changed slot %o", (patch) => {
    expect(bookingControls(read, { ...slot, ...patch } as ContentAsset)).toEqual(blocked);
  });
  it.each(["missing", "conflict"] as const)("protects an orphan with %s editor state", (mirror) => {
    expect(bookingControls({ ...read, mirror }, {} as ContentAsset)).toEqual(blocked);
  });
  it("cannot cancel a publication in progress", () => {
    expect(bookingControls({ ...read, active: { ...row, status: "publishing" } }, slot)).toEqual(
      blocked,
    );
  });
  it("rejects contradictory and incomplete responses", () => {
    for (const result of [
      { ...read, active: null },
      { ...read, mirror: "empty" },
      { active: null },
      { ...read, content: "private" },
    ]) {
      expect(bookingStatusSchema.safeParse(result).success).toBe(false);
    }
  });
  it.each(Object.keys(bookingCopy) as (keyof typeof bookingCopy)[])(
    "every check and hold has a %s label",
    (lang) => {
      for (const [key, value] of Object.entries(bookingCopy[lang])) {
        expect(value.trim()).toBeTruthy();
        if (lang !== "en")
          expect(value).not.toBe(bookingCopy.en[key as keyof typeof bookingCopy.en]);
      }
    },
  );
});
