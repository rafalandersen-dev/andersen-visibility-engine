import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ContentAsset } from "@/lib/types";
import { CalendarView } from "./WorkspaceCalendar";

vi.mock("@/i18n", () => ({
  useAppLanguage: () => "en-US",
  useT: () => (key: string, args?: { count: number }) => (args ? `${key}(${args.count})` : key),
}));
vi.mock("@/components/SampleBadge", () => ({ SampleBadge: () => null }));

type Props = ComponentProps<typeof CalendarView>;
type Task = Props["opportunities"][number];
const sunday = "2027-01-31";
const task = (patch: Partial<Task> = {}) =>
  ({ id: "task", title: "Plan the guide", pipeline: "planned", dueAt: sunday, ...patch }) as Task;
const slot = (patch: Partial<ContentAsset> = {}) =>
  ({
    id: "launch",
    title: "Publish the guide",
    scheduledPublishAt: new Date(2027, 0, 31, 9).toISOString(),
    scheduledPublishStatus: "pending",
    ...patch,
  }) as ContentAsset;

function render(props: Partial<Props> = {}) {
  return renderToStaticMarkup(
    createElement(CalendarView, {
      opportunities: [],
      goLives: [],
      held: [],
      scale: "week",
      riskOpportunityIds: new Set<string>(),
      riskAssetIds: new Set<string>(),
      onDate: vi.fn(),
      onSelect: vi.fn(),
      onPrimaryAction: vi.fn(),
      onOpenAsset: vi.fn(),
      onDrop: vi.fn(),
      onReschedule: vi.fn(),
      onTarget: vi.fn(),
      ...props,
    }),
  );
}

describe("Workspace calendar", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2027, 0, 31, 8));
  });
  afterEach(() => vi.useRealTimers());

  it("keeps the current Sunday selected in the week ending on the last day of January", () => {
    const html = render({ goLives: [slot()] });
    expect(html.match(/flow\.items\(/g)).toHaveLength(7);
    expect(html).toContain("Monday, January 25, 2027");
    expect(html).toMatch(/Sunday, January 31, 2027, flow\.items\(1\)"[^>]*aria-pressed="true"/);
    expect(html).toContain('aria-current="date"');
    expect(html).not.toContain("Monday, February 1");
    expect(html).toContain("Publish the guide");
  });

  it("shows a Monday-first month grid and keeps the selected day's agenda", () => {
    const html = render({ scale: "month", opportunities: [task()] });
    expect(html).toContain('data-scale="month"');
    expect(html.match(/flow\.items\(/g)).toHaveLength(35);
    expect(html).toContain("Monday, December 28, 2026");
    expect(html).toContain("Sunday, January 31, 2027");
    expect(html).toContain("Plan the guide");
  });

  it("renders a single empty day with the next actual publication and undated tasks", () => {
    const html = render({
      scale: "day",
      day: "2027-01-30",
      opportunities: [task({ dueAt: undefined })],
      goLives: [
        slot({ title: "Later", scheduledPublishAt: new Date(2027, 1, 1, 7).toISOString() }),
        slot(),
      ],
    });
    expect(html.match(/flow\.items\(/g)).toHaveLength(1);
    expect(html).toContain("Saturday, January 30, 2027, flow.items(0)");
    expect(html).toContain("flow.noItems");
    expect(html).toContain("flow.next");
    expect(html).toContain("Publish the guide");
    expect(html).not.toContain("Later");
    expect(html).toContain("plan.unscheduled");
    expect(html).toContain("Plan the guide");
    expect(html).not.toContain("today.changeDate");
  });

  it("offers planning for a target without promising a go-live or reviving sent or live work", () => {
    const html = render({
      opportunities: [
        task(),
        task({ id: "old", pipeline: "sent" }),
        task({ id: "live", pipeline: "live" }),
      ],
      riskOpportunityIds: new Set(["task"]),
    });
    expect(html).toContain("Sunday, January 31, 2027, flow.items(1)");
    expect(html).toContain("plan.target");
    expect(html).toContain("calsched.badge.notReady");
    expect(html).toContain("flow.planTime");
    expect(html).not.toContain("flow.scheduled");
    expect(html).not.toContain("today.changeDate");
    expect(html).not.toContain("<time");
  });

  it("shows each launch and live update with its own review and change-date controls in time order", () => {
    const update = slot({
      id: "update",
      title: "Update the live page",
      livePublishStatus: "published",
      scheduledPublishedUpdate: { queueId: "q", versionHash: "v", identity: "i" },
      scheduledPublishAt: new Date(2027, 0, 31, 15, 30).toISOString(),
    });
    const html = render({ goLives: [update, slot()], riskAssetIds: new Set(["launch"]) });
    const rows = html.match(/<article\b.*?<\/article>/gs) ?? [];
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain("flow.scheduled");
    expect(rows[0]).toContain("09:00");
    expect(rows[0]).toContain("calsched.badge.willFail");
    expect(rows[1]).toContain("flow.update");
    expect(rows[1]).toContain("15:30");
    expect(rows[1]).not.toContain("calsched.badge.willFail");
    for (const row of rows) {
      expect(row).toContain("flow.reviewSlot");
      expect(row).toContain(">today.changeDate</button>");
    }
  });

  it("replaces a held item's target with a single review action and no rescheduling", () => {
    const html = render({
      opportunities: [task({ pipeline: "in_review" })],
      held: [slot({ scheduledPublishStatus: "review_required", sourceOpportunityId: "task" })],
    });
    expect(html).toContain("Sunday, January 31, 2027, flow.items(1)");
    expect(html).toContain("flow.held");
    expect(html).toContain("flow.review");
    expect(html).toContain('draggable="false"');
    expect(html).not.toContain("plan.target");
    expect(html).not.toContain("flow.scheduled");
    expect(html).not.toContain("flow.reviewSlot");
    expect(html).not.toContain("today.changeDate");
  });
  it("counts a held draft linked only from the task once", () => {
    const html = render({
      held: [slot({ scheduledPublishStatus: "review_required" })],
      opportunities: [task({ currentContentAssetId: "launch" })],
    });
    expect(html).toContain("flow.held");
    expect(html).not.toContain("plan.target");
  });
});
