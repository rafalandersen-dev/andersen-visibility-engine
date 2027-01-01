import { articleActions } from "@/i18n/today-publications";
import { describe, expect, it } from "vitest";
import { premium } from "@/i18n/premium";
import { translate } from "@/i18n/translate";
import { growthWork } from "./growth-work";
import { todayPublications } from "./today-publications";
import type { ContentAsset, Opportunity } from "./types";

const owner = "test-owner";
const workspace = {
  userId: owner,
  hydrated: true,
  activeProjectId: "p",
  projects: [{ id: "p" }, { id: "other" }],
};
const live = {
  id: "live-1",
  projectId: "p",
  title: "Published page",
  livePublishStatus: "published",
  opportunityId: "o1",
} as ContentAsset;
const draft = {
  id: "draft",
  title: "A different draft",
  projectId: "p",
  status: "Draft",
} as ContentAsset;
const task = {
  id: "o1",
  projectId: "p",
  title: "Original task",
  status: "approved",
  canonicalUrl: "https://example.invalid/page",
} as Opportunity;

function publications(content: ContentAsset[], opportunities: Opportunity[] = []) {
  const work = growthWork(
    opportunities.filter((o) => o.projectId === "p" && !o.deletedAt),
    content.filter((a) => a.projectId === "p"),
  );
  const result = todayPublications(owner, { ...workspace, content, opportunities }, "p", work.rows);
  expect(result).toHaveLength(work.published);
  return result;
}

describe("Today published navigation", () => {
  it("never opens the first draft or counts an approval as a publication", () => {
    expect(publications([draft, { ...draft, id: "approved", status: "Approved" }])).toEqual([]);
    expect(publications([draft, live], [task])).toEqual([
      { kind: "editor", id: live.id, title: live.title },
    ]);
  });

  it("routes a missing draft to its Plan task, excluding archived and deleted tasks", () => {
    expect(publications([draft], [task])).toEqual([
      { kind: "plan", id: task.id, title: task.title },
    ]);
    expect(
      publications(
        [],
        [
          { ...task, status: "archived" },
          { ...task, id: "removed", deletedAt: "2026-12-01T00:00:00Z" },
        ],
      ),
    ).toEqual([]);
  });

  it("includes every live article and remaining Plan task once within the active project", () => {
    const second = {
      ...live,
      id: "live_2",
      livePublishStatus: undefined,
      liveUrl: task.canonicalUrl,
    };
    const third = {
      ...task,
      id: "o3",
      publishedAt: "2026-12-01T00:00:00Z",
      canonicalUrl: undefined,
    };
    expect(
      publications(
        [draft, live, second, { ...live, id: "foreign", projectId: "other" }],
        [task, third, { ...task, id: "foreign", projectId: "other" }],
      ),
    ).toEqual([
      { kind: "editor", id: live.id, title: live.title },
      { kind: "editor", id: second.id, title: second.title },
      { kind: "plan", id: third.id, title: third.title },
    ]);
  });

  it("keeps ambiguous records visible without linking either copy or a colliding draft", () => {
    const unavailable = { kind: "unavailable", title: live.title };
    expect(publications([live, live, live])).toEqual([unavailable, unavailable, unavailable]);
    expect(publications([live, { ...draft, id: live.id }])).toEqual([unavailable]);
    expect(publications([live, { ...draft, id: live.id, projectId: "other" }])).toEqual([
      unavailable,
    ]);
    expect(publications([], [task, { ...task, projectId: "other" }])).toEqual([
      { kind: "unavailable", title: task.title },
    ]);
    expect(publications([], [task, task])).toEqual(
      Array(2).fill({ kind: "unavailable", title: task.title }),
    );
  });

  it("rejects absent, malformed and oversized IDs in either destination", () => {
    for (const id of [
      undefined,
      null,
      3,
      "",
      " ",
      "p?x",
      "p/x",
      "x".repeat(65),
    ] as unknown as string[]) {
      expect(publications([{ ...live, id }])).toEqual([{ kind: "unavailable", title: live.title }]);
      expect(publications([], [{ ...task, id }])).toEqual([
        { kind: "unavailable", title: task.title },
      ]);
    }
  });

  it("withholds titles and counts until actor and project are unambiguous", () => {
    const state = { ...workspace, content: [live], opportunities: [] };
    expect(todayPublications(undefined, state, "p", [])).toBeUndefined();
    expect(todayPublications("other-owner", state, "p", [])).toBeUndefined();
    for (const change of [
      { hydrated: false },
      { userId: null },
      { activeProjectId: "other" },
      { projects: [] },
      { projects: [{ id: "p" }, { id: "p" }] },
    ])
      expect(todayPublications(owner, { ...state, ...change }, "p", [])).toBeUndefined();
  });

  it.each(["en", "pl", "sv", "da"] as const)(
    "uses the published action labels in %s without fallback",
    (locale) => {
      expect(translate(locale, "today.published")).toBe(premium[locale]["today.published"]);
      for (const key of ["editor", "plan", "unavailable", "untitled"] as const) {
        expect(articleActions[locale][key]).toMatch(/\S/);
        if (locale !== "en") expect(articleActions[locale][key]).not.toBe(articleActions.en[key]);
      }
    },
  );
});
