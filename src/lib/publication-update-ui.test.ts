import { createElement, type ComponentType, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PublicationUpdateNotice } from "@/components/PublicationUpdateNotice";
import { publicationUpdateCopy } from "@/i18n/publication-update";
import { translate } from "@/i18n/translate";
import { Route } from "@/routes/_authenticated/app.notifications";
import { isUpdateNotice, needsUpdateReminder } from "./publication-update-ui";
import type { ContentAsset, OnboardingLanguage } from "./types";

const h = vi.hoisted(() => ({
  locale: "en" as OnboardingLanguage,
  userId: "owner",
  fresh: true,
  content: [] as ContentAsset[],
  items: [] as unknown[],
  write: vi.fn(),
}));
vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: unknown) => ({ options }),
  Link: ({
    to,
    search,
    children,
  }: {
    to: string;
    search: Record<string, string>;
    children: ReactNode;
  }) => createElement("a", { href: to + "?" + new URLSearchParams(search) }, children),
}));
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({}),
  useMutation: () => ({ mutate: h.write }),
  useQuery: () => ({ isSuccess: true, data: { fresh: h.fresh, items: h.items } }),
}));
vi.mock("@/lib/auth", () => ({ useAuth: () => ({ user: { id: "owner" } }) }));
vi.mock("@/lib/operational-notifications.functions", () => ({
  getOperationalNotificationsFn: vi.fn(),
  readOperationalNotificationFn: h.write,
}));
vi.mock("@/lib/store", () => ({
  useStore: (select: (s: unknown) => unknown) =>
    select({ projects: [{ id: "project" }], userId: h.userId, hydrated: true, content: h.content }),
  setActiveProject: h.write,
}));
vi.mock("@/components/AppShell", () => ({
  AppShell: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@/components/WorkAwareness", () => ({ WorkAwareness: () => null }));
vi.mock("@/components/OperationalEmailSettings", () => ({ OperationalEmailSettings: () => null }));
vi.mock("@/components/PublicationFailureDetails", () => ({
  PublicationFailureDetails: () => null,
}));
vi.mock("@/i18n", () => ({
  useAppLanguage: () => h.locale,
  useT: () => (key: string) => translate(h.locale, key),
}));

const queueId = "00000000-0000-4000-8000-0000000000aa";
const publishAt = "2026-12-22T13:00:00.123456+01:00";
const notice = {
  id: "event",
  active: true,
  kind: "publication_failed" as const,
  project_id: "project",
  target_id: "article",
  target_title: "Example",
  due_at: "2026-12-22T12:00:00.123456Z",
  detail: { queueId, timeZone: "UTC" },
};
const article = {
  projectId: "project",
  id: "article",
  status: "Approved",
  livePublishStatus: "published",
  scheduledPublishStatus: "failed",
  scheduledUpdateFailure: { queueId, publishAt },
} as ContentAsset;
const interrupted: ContentAsset = {
  ...article,
  scheduledPublishStatus: "pending",
  scheduledUpdateFailure: undefined,
  scheduledPublishAt: publishAt,
  scheduledPublishedUpdate: { queueId, versionHash: "0".repeat(64), identity: "private identity" },
};
const render = () => renderToStaticMarkup(createElement(Route.options.component as ComponentType));
beforeEach(() => {
  h.locale = "en";
  h.userId = "owner";
  h.fresh = true;
  h.content = [article];
  h.items = [notice];
  h.write.mockClear();
});

describe("publication failure handoff", () => {
  it.each(["en", "pl", "sv", "da"] as const)(
    "shows the same caution in the inbox and editor in %s",
    (locale) => {
      h.locale = locale;
      const copy = publicationUpdateCopy[locale];
      const html = render();
      const reminder = renderToStaticMarkup(createElement(PublicationUpdateNotice, { locale }));
      for (const text of Object.values(copy)) expect(text.trim()).not.toBe("");
      for (const output of [html, reminder]) {
        expect(output).toContain(copy.title);
        expect(output).toContain(copy.reminder);
        expect(output).not.toContain(queueId);
      }
      expect(reminder).toContain('role="status"');
      expect(reminder).not.toMatch(/<button|<a /);
      expect(html).toContain('href="/app/editor?id=article&amp;panel=publish"');
      expect(html).not.toContain(copy.failure);
      h.fresh = false;
      const fallback = render();
      expect(fallback).toContain(copy.failure);
      expect(fallback).not.toContain(copy.reminder);
      expect(h.write).not.toHaveBeenCalled();
    },
  );
  it("preserves approval navigation and ignores a queue id on unrelated work", () => {
    h.items = [{ ...notice, kind: "approval_due" }];
    const html = render();
    expect(html).toContain('href="/app/editor?id=article"');
    expect(html).not.toContain(publicationUpdateCopy.en.reminder);
    expect(html).not.toContain(publicationUpdateCopy.en.failure);
  });
  it("uses cautious generic copy when the latest scan, owner or article cannot be confirmed", () => {
    h.fresh = false;
    expect(render()).toContain(publicationUpdateCopy.en.failure);
    h.fresh = true;
    h.userId = "other";
    expect(render()).not.toContain(publicationUpdateCopy.en.reminder);
    h.userId = "owner";
    h.content = [];
    expect(render()).toContain(publicationUpdateCopy.en.failure);
  });
  it("recognizes an interrupted write and rejects stale, ambiguous and unrelated references", () => {
    h.content = [interrupted];
    const html = render();
    expect(html).toContain(publicationUpdateCopy.en.reminder);
    expect(html).not.toContain("private identity");
    for (const items of [
      [],
      [article, article],
      [{ ...article, projectId: "other" }],
      [{ ...article, id: "other" }],
    ])
      expect(isUpdateNotice(notice, items)).toBe(false);
    for (const patch of [
      { active: false },
      { due_at: null },
      { due_at: "2026-12-22T12:00:00.123457Z" },
      { detail: { timeZone: "UTC" } },
      { detail: { timeZone: "UTC", queueId: queueId.replace(/aa$/, "bb") } },
    ])
      expect(isUpdateNotice({ ...notice, ...patch }, [article])).toBe(false);
  });
  it("uses the current article, never the incoming link, to decide whether to warn", () => {
    expect(needsUpdateReminder(article)).toBe(true);
    expect(needsUpdateReminder(interrupted)).toBe(true);
    expect(needsUpdateReminder({ ...interrupted, scheduledPublishStatus: "review_required" })).toBe(
      true,
    );
    expect(needsUpdateReminder({ ...article, livePublishStatus: undefined })).toBe(false);
    expect(needsUpdateReminder({ ...interrupted, scheduledPublishedUpdate: undefined })).toBe(
      false,
    );
    for (const status of [undefined, "published", "cancelled"] as const)
      expect(needsUpdateReminder({ ...article, scheduledPublishStatus: status })).toBe(false);
  });
});
