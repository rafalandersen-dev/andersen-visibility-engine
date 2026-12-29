import { describe, expect, it, vi } from "vitest";
import type { ContentAsset, Opportunity, Project, ScheduledPublish } from "./types";
import { operationalNotifications } from "./operational-notifications";
import { notifications } from "@/i18n/notifications";
vi.mock("./calendar-schedule", () => ({
  publishReadiness: (asset: ContentAsset) => ({ ready: asset.status === "Approved" }),
}));
const project = {
  id: "p",
  name: "Project",
  businessName: "Business",
  publishMode: "manualLive",
  autoScheduler: {
    enabled: true,
    weekdays: [2, 4],
    publishTime: "09:00",
    timeZone: "Europe/Stockholm",
    mode: "approve_first",
  },
} as Project;
const now = new Date("2026-09-04T10:00:00Z");
const asset = {
  id: "a",
  projectId: "p",
  title: "Article",
  status: "In Review",
  updatedAt: "2026-09-01T10:00:00Z",
} as ContentAsset;
const opportunity = {
  id: "o",
  projectId: "p",
  title: "Task",
  status: "scheduled",
  dueAt: "2026-09-04",
  currentContentAssetId: "a",
} as Opportunity;
const scheduled = {
  id: "q",
  projectId: "p",
  assetId: "a",
  publishAt: "2026-09-04T13:00:00Z",
  status: "pending",
  attempts: 0,
  createdAt: "2026-09-01T00:00:00Z",
} as ScheduledPublish;
const scan = (args: Partial<Parameters<typeof operationalNotifications>[0]> = {}) =>
  operationalNotifications({
    projects: [project],
    assets: [],
    opportunities: [],
    scheduled: [],
    now,
    ...args,
  });
describe("server operational alert conditions", () => {
  it("binds each failure to its queue row even when rescheduling preserved cancelled history", () => {
    const failures = scan({
      assets: [asset],
      scheduled: [
        { ...scheduled, id: "old", status: "cancelled" },
        { ...scheduled, id: "failed-once", status: "failed" },
        { ...scheduled, id: "failed-again", status: "failed", publishAt: "2026-09-05T13:00:00Z" },
      ],
    }).filter((e) => e.kind === "publication_failed");
    expect(failures).toHaveLength(2);
    expect(failures.map((e) => e.detail.queueId)).toEqual(["failed-once", "failed-again"]);
    expect(failures[0].key).not.toBe(failures[1].key);
  });
  it("reports expired ownership once across the active-to-unknown transition", () => {
    const lease = {
      projectId: "p",
      plannedPeriod: "2026-10",
      status: "active" as const,
      acquiredAt: "2026-09-04T09:00:00Z",
      leaseUntil: "2026-09-04T09:15:00Z",
    };
    const expired = scan({ schedulerLeases: [lease] }).find((e) => e.kind === "scheduler_recovery");
    const unknown = scan({ schedulerLeases: [{ ...lease, status: "unknown" }] }).find(
      (e) => e.kind === "scheduler_recovery",
    );
    expect(expired).toMatchObject({ projectId: "p", targetId: "p", title: "Business · 2026-10" });
    expect(expired?.key).toBe(unknown?.key);
    expect(
      scan({ schedulerLeases: [{ ...lease, status: "released" }] }).some(
        (e) => e.kind === "scheduler_recovery",
      ),
    ).toBe(false);
  });
  it("does not warn during a healthy run or for another project", () => {
    const lease = {
      projectId: "p",
      plannedPeriod: "2026-10",
      status: "active" as const,
      acquiredAt: now.toISOString(),
      leaseUntil: "2026-09-04T10:15:00Z",
    };
    expect(
      scan({ schedulerLeases: [lease, { ...lease, projectId: "other", status: "unknown" }] }).some(
        (e) => e.kind === "scheduler_recovery",
      ),
    ).toBe(false);
  });
  it("keeps recovery visible when the project schedule is later disabled", () => {
    expect(
      scan({
        projects: [{ ...project, autoScheduler: { ...project.autoScheduler!, enabled: false } }],
        schedulerLeases: [
          {
            projectId: "p",
            plannedPeriod: "2026-10",
            status: "unknown",
            acquiredAt: "2026-09-04T09:00:00Z",
            leaseUntil: "2026-09-04T09:15:00Z",
          },
        ],
      }).map((e) => e.kind),
    ).toEqual(["scheduler_recovery"]);
  });
  it("only marks the current unapproved version near its actual queued deadline", () => {
    const found = scan({ assets: [asset], scheduled: [scheduled] });
    expect(found.filter((e) => e.kind === "approval_due")).toHaveLength(1);
    expect(
      scan({ assets: [{ ...asset, status: "Approved" }], scheduled: [scheduled] }).some(
        (e) => e.kind === "approval_due",
      ),
    ).toBe(false);
    const changed = scan({
      assets: [{ ...asset, updatedAt: "2026-09-04T11:00:00Z" }],
      scheduled: [scheduled],
    });
    expect(found[0].key).not.toBe(changed[0].key);
  });
  it("does not treat a date-only manual deadline as overdue at the start of its local day", () => {
    expect(
      scan({ assets: [asset], opportunities: [opportunity] }).some(
        (e) => e.kind === "manual_overdue",
      ),
    ).toBe(false);
    expect(
      scan({
        assets: [asset],
        opportunities: [opportunity],
        now: new Date("2026-09-05T00:00:00Z"),
      }).some((e) => e.kind === "manual_overdue"),
    ).toBe(true);
  });
  it("removes overdue alerts when a task is moved or archived, including legacy discarded tasks", () => {
    for (const changed of [
      { ...opportunity, dueAt: "2026-10-01" },
      { ...opportunity, status: "Discarded" as const },
      { ...opportunity, archivedAt: now.toISOString() },
    ]) {
      expect(
        scan({
          assets: [asset],
          opportunities: [changed],
          now: new Date("2026-09-06T10:00:00Z"),
        }).some((e) => e.kind === "manual_overdue"),
      ).toBe(false);
    }
  });
  it("keeps a held publication out of manual reminders until the queue is cleared", () => {
    const held = {
      projects: [{ ...project, autoScheduler: undefined }],
      now: new Date("2026-09-06T10:00:00Z"),
      assets: [{ ...asset, scheduledPublishStatus: "review_required" as const }],
      opportunities: [opportunity],
    };
    expect(scan({ ...held, scheduled: [{ ...scheduled, status: "review_required" }] })).toEqual([]);
    expect(scan({ ...held, scheduled: [{ ...scheduled, status: "cancelled" }] })).toMatchObject([
      { kind: "manual_overdue", targetId: opportunity.id },
    ]);
  });
  it.each([
    { opportunityId: opportunity.id },
    { sourceOpportunityId: opportunity.id },
    { opportunityId: opportunity.id, sourceOpportunityId: "old" },
  ])("recognizes a held publication through %o without a current asset pointer", (link) => {
    const events = scan({
      projects: [{ ...project, autoScheduler: undefined }],
      now: new Date("2026-09-06T10:00:00Z"),
      assets: [{ ...asset, ...link }],
      opportunities: [{ ...opportunity, currentContentAssetId: undefined }],
      scheduled: [{ ...scheduled, status: "review_required" }],
    });
    expect(events).toEqual([]);
  });
  describe("manual deadlines across multiple linked drafts", () => {
    const current = { ...asset, id: "replacement", opportunityId: opportunity.id };
    const original = { ...asset, opportunityId: opportunity.id, status: "Approved" as const };
    const overdue = { ...opportunity, currentContentAssetId: current.id };
    const slot = { ...scheduled, publishAt: "2026-09-09T10:00:00Z" };
    const pending = {
      projects: [{ ...project, autoScheduler: undefined }],
      now: new Date("2026-09-06T10:00:00Z"),
      opportunities: [overdue],
      assets: [current, original],
      scheduled: [slot],
    };
    const manual = (change: Parameters<typeof scan>[0]) =>
      scan({ ...pending, ...change }).filter((e) => e.kind === "manual_overdue");
    it.each(["pending", "publishing", "review_required"] as const)(
      "avoids a second task when a different draft is %s",
      (status) => {
        expect(manual({ scheduled: [{ ...slot, status }] })).toEqual([]);
        expect(
          manual({
            opportunities: [{ ...overdue, currentContentAssetId: undefined }],
            assets: [
              current,
              { ...original, opportunityId: undefined, sourceOpportunityId: opportunity.id },
            ],
            scheduled: [{ ...slot, status }],
          }),
        ).toEqual([]);
      },
    );
    it.each(["cancelled", "failed", "published"] as const)(
      "does not hide current work because a previous draft was %s",
      (status) => {
        expect(manual({ scheduled: [{ ...slot, status }] })).toMatchObject([
          { targetId: opportunity.id },
        ]);
      },
    );
    it("ignores an unrelated task, a missing draft and cross-project references", () => {
      for (const change of [
        {
          assets: [
            current,
            { ...original, opportunityId: "other", sourceOpportunityId: opportunity.id },
          ],
        },
        { assets: [current] },
        { assets: [current, { ...original, projectId: "elsewhere" }] },
        { scheduled: [{ ...slot, projectId: "elsewhere" }] },
      ])
        expect(manual(change)).toMatchObject([{ targetId: opportunity.id }]);
    });
    it("keeps a legitimate approval request for the replacement", () => {
      const events = scan({ ...pending, now });
      expect(events).toMatchObject([{ kind: "approval_due", targetId: current.id }]);
    });
  });
  it("keeps the same failure incident key across CMS retries", () => {
    const first = scan({
      assets: [asset],
      scheduled: [{ ...scheduled, status: "failed", attempts: 1 }],
    });
    const retry = scan({
      assets: [asset],
      scheduled: [{ ...scheduled, status: "failed", attempts: 5 }],
    });
    expect(first.filter((e) => e.kind === "publication_failed")).toHaveLength(1);
    expect(first.find((e) => e.kind === "publication_failed")?.key).toBe(
      retry.find((e) => e.kind === "publication_failed")?.key,
    );
  });
  it("reports a failed queue separately without including raw supplier errors", () => {
    const events = scan({
      assets: [asset],
      opportunities: [{ ...opportunity, dueAt: "2026-09-01" }],
      scheduled: [{ ...scheduled, status: "failed", lastError: "private provider payload" }],
    });
    expect(events.filter((e) => e.kind === "publication_failed")).toHaveLength(1);
    expect(events.some((e) => e.kind === "manual_overdue")).toBe(false);
    expect(JSON.stringify(events)).not.toContain("private provider payload");
  });
  it("does not warn for an already published asset", () => {
    expect(
      scan({
        assets: [{ ...asset, livePublishStatus: "published" }],
        scheduled: [{ ...scheduled, status: "failed" }],
      }).some((e) => e.kind === "publication_failed"),
    ).toBe(false);
  });
  it("does not invent cadence for paused or unconfigured scheduling", () => {
    expect(scan({ projects: [{ ...project, autoScheduler: undefined }] })).toEqual([]);
    expect(
      scan({
        projects: [{ ...project, autoScheduler: { ...project.autoScheduler!, enabled: false } }],
      }),
    ).toEqual([]);
  });
  it("counts actual next-week slots, not any arbitrary future article or client queue mirror", () => {
    const events = scan({
      assets: [
        {
          ...asset,
          status: "Approved",
          scheduledPublishAt: "2026-09-08T07:00:00Z",
          scheduledPublishStatus: "pending",
        },
      ],
      scheduled: [{ ...scheduled, publishAt: "2026-09-08T07:00:00Z", status: "published" }],
    });
    expect(events.find((e) => e.kind === "cadence_gap")?.detail).toMatchObject({
      missing: 1,
      total: 2,
    });
    expect(
      scan({
        assets: [
          {
            ...asset,
            scheduledPublishAt: "2026-09-08T07:00:00Z",
            scheduledPublishStatus: "pending",
          },
        ],
      }).find((e) => e.kind === "cadence_gap")?.detail,
    ).toMatchObject({ missing: 2, total: 2 });
  });
  it("reports each project's first uncovered slot across a year boundary", () => {
    const args = {
      projects: [project, { ...project, id: "other" }],
      now: new Date("2026-12-24T11:00:00Z"),
      scheduled: [
        { ...scheduled, status: "published" as const, publishAt: "2026-12-29T08:00:00Z" },
      ],
    };
    const gaps = scan(args).filter((e) => e.kind === "cadence_gap");
    expect(gaps.map((e) => [e.projectId, e.dueAt, e.detail.missing])).toEqual([
      ["p", "2026-12-31T08:00:00.000Z", 1],
      ["other", "2026-12-29T08:00:00.000Z", 2],
    ]);
    const empty = scan({ ...args, scheduled: [] }).filter((e) => e.kind === "cadence_gap");
    expect(gaps.map((e) => e.key)).toEqual(empty.map((e) => e.key));
  });

  it.each(["00", "01"])("counts a booking in either repeated minute (%s UTC)", (hour) => {
    const events = scan({
      projects: [
        {
          ...project,
          autoScheduler: { ...project.autoScheduler!, weekdays: [7], publishTime: "02:30" },
        },
      ],
      now: new Date("2026-10-16T10:00:00Z"),
      scheduled: [{ ...scheduled, status: "published", publishAt: `2026-10-25T${hour}:30:41Z` }],
    });
    expect(events.filter((e) => e.kind === "cadence_gap")).toEqual([]);
  });

  it("does not count unapproved content as a covered pending slot", () => {
    const events = scan({
      assets: [asset],
      scheduled: [{ ...scheduled, publishAt: "2026-09-08T07:00:00Z" }],
    });
    expect(events.find((e) => e.kind === "cadence_gap")?.detail.missing).toBe(2);
  });
  it("handles a next week spanning two months without counting either month twice", () => {
    const events = scan({ now: new Date("2026-08-28T10:00:00Z") });
    expect(events.find((e) => e.kind === "cadence_gap")?.detail).toMatchObject({
      missing: 2,
      total: 2,
    });
  });
  it("does not let another project's queue cover this project's cadence", () => {
    const events = scan({
      scheduled: [
        {
          ...scheduled,
          projectId: "other",
          publishAt: "2026-09-08T07:00:00Z",
          status: "published",
        },
      ],
    });
    expect(events[0].detail.missing).toBe(2);
  });
  it("fails a corrupt time zone instead of inventing UTC dates", () => {
    expect(() =>
      scan({
        projects: [
          { ...project, autoScheduler: { ...project.autoScheduler!, timeZone: "not-a-zone" } },
        ],
      }),
    ).toThrow();
  });
  it("rejects an impossible date instead of silently moving it into another month", () => {
    expect(() => scan({ opportunities: [{ ...opportunity, dueAt: "2026-02-30" }] })).toThrow(
      "invalid_notification_deadline",
    );
  });
  it("keeps notification copy complete in every currently supported UI locale", () => {
    for (const locale of ["pl", "sv", "da"] as const)
      expect(Object.keys(notifications[locale]).sort()).toEqual(
        Object.keys(notifications.en).sort(),
      );
  });
});

describe("failed updates to a previously published article", () => {
  const queueId = "00000000-0000-4000-8000-0000000000aa";
  const olderId = "00000000-0000-4000-8000-0000000000bb";
  const failed = {
    ...scheduled,
    id: queueId,
    publishAt: "2026-09-04T08:00:00.123456Z",
    status: "failed" as const,
    attempts: 3,
    lastError: "private supplier body",
  };
  const old = { ...failed, id: olderId, createdAt: "2026-08-31T12:00:00Z" };
  const live = {
    ...asset,
    livePublishStatus: "published" as const,
    liveUrl: "https://site.invalid/a",
    livePublishedAt: "2026-07-01T10:00:00Z",
  };
  const ref = { queueId, publishAt: "2026-09-04T10:00:00.123456+02:00" };
  const terminal = {
    ...live,
    scheduledPublishStatus: "failed" as const,
    scheduledUpdateFailure: ref,
    scheduledPublishError: "private update details",
  };
  const interrupted = {
    ...live,
    scheduledPublishStatus: "pending" as const,
    scheduledPublishAt: ref.publishAt,
    scheduledPublishQueueId: queueId,
    scheduledPublishedUpdate: {
      queueId,
      versionHash: "a".repeat(64),
      identity: "private bound identity",
    },
  };
  const failures = (item: ContentAsset, rows: ScheduledPublish[] = [old, failed]) =>
    scan({ assets: [item], scheduled: rows }).filter((e) => e.kind === "publication_failed");
  it.each([terminal, interrupted])(
    "reports only the confirmed failed update after a terminal or interrupted write %#",
    (item) => {
      const events = failures(item);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        targetId: asset.id,
        projectId: project.id,
        dueAt: failed.publishAt,
        detail: { queueId },
      });
      expect(JSON.stringify(events)).not.toContain("private");
      expect(failures(item, [failed, old])).toEqual(events);
    },
  );
  it("keeps the incident key stable when the worker finishes writing to the editor", () => {
    const before = failures(interrupted);
    expect(before).toHaveLength(1);
    expect(failures(terminal)).toEqual(before);
  });
  it("still recognizes a legacy pending update carrying only its own exact row ID", () => {
    expect(failures({ ...interrupted, scheduledPublishQueueId: undefined })).toHaveLength(1);
  });
  it("keeps the current update distinct from an older failure at the identical instant", () => {
    expect(
      failures({ ...terminal, livePublishStatus: "failed" }).map((e) => e.detail.queueId),
    ).toEqual([queueId]);
  });
  it.each([terminal, interrupted])(
    "does not revive a prior alert when a replacement is active or has since closed %#",
    (item) => {
      for (const status of [
        "pending",
        "publishing",
        "review_required",
        "cancelled",
        "published",
        "failed",
      ] as const) {
        const replacement = { ...old, status, createdAt: "2026-09-01T00:00:00.000001Z" };
        expect(failures(item, [failed, replacement])).toEqual([]);
      }
      expect(failures(item, [failed, { ...old, status: "pending" }])).toEqual([]);
    },
  );
  it.each([terminal, interrupted])(
    "requires one exact failed booking in the project at full timestamp precision %#",
    (item) => {
      for (const changes of [
        { projectId: "elsewhere" },
        { assetId: "b" },
        { id: olderId },
        { publishAt: "2026-09-04T08:00:00.123457Z" },
        { publishAt: "invalid" },
      ]) {
        expect(failures(item, [{ ...failed, ...changes }])).toEqual([]);
      }
      for (const status of [
        "pending",
        "publishing",
        "review_required",
        "cancelled",
        "published",
      ] as const) {
        expect(failures(item, [{ ...failed, status }])).toEqual([]);
      }
      expect(failures(item, [])).toEqual([]);
    },
  );
  it.each([terminal, interrupted])(
    "does not guess the order of two records created in the same microsecond %#",
    (item) => {
      expect(
        failures(item, [
          failed,
          { ...old, status: "cancelled", createdAt: "2026-09-01T02:00:00.000000+02:00" },
        ]),
      ).toEqual([]);
      expect(
        failures(item, [failed, { ...old, status: "published", createdAt: failed.createdAt }]),
      ).toEqual([]);
    },
  );
  it("rejects a contradictory armed intent plus a parked reference", () => {
    expect(failures({ ...interrupted, scheduledUpdateFailure: ref })).toEqual([]);
  });
  it("suppresses cleared, stale, unbound, contradictory and malformed article references", () => {
    const variants = [
      live,
      { ...live, scheduledPublishStatus: "failed" },
      { ...terminal, scheduledUpdateFailure: undefined },
      { ...terminal, scheduledUpdateFailure: { ...ref, publishAt: "invalid" } },
      { ...terminal, scheduledUpdateFailure: { ...ref, queueId: olderId } },
      { ...terminal, scheduledPublishStatus: "pending" },
      { ...terminal, scheduledPublishAt: ref.publishAt },
      { ...terminal, scheduledPublishQueueId: queueId },
      { ...terminal, scheduledPublishedUpdate: interrupted.scheduledPublishedUpdate },
      { ...interrupted, scheduledPublishedUpdate: undefined },
      { ...interrupted, scheduledPublishQueueId: olderId },
      { ...interrupted, scheduledPublishStatus: "review_required" },
      { ...interrupted, scheduledPublishAt: "2026-09-04T08:00:00.123455Z" },
    ];
    for (const v of variants) expect(failures(v as ContentAsset, [failed])).toEqual([]);
  });
});
