// Server-render the production shell and Today with synthetic workspace data.
// Keep the real focus, stage, expiry, scheduled risk, translation and launch logic.
import { createElement, type ComponentType, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { translate } from "@/i18n/translate";
import { AppShell } from "@/components/AppShell";
import { Route as ActionsRoute } from "@/routes/_authenticated/app.actions";
import { Route } from "@/routes/_authenticated/app.today";

const fixture = vi.hoisted(() => ({
  location: { pathname: "/app/today", hash: "", search: {} as Record<string, string> },
  locale: "en" as "en" | "pl" | "sv" | "da",
  owner: false,
  state: {} as Record<string, unknown>,
}));
vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: unknown) => ({
    options,
    useSearch: () => fixture.location.search,
  }),
  useRouterState: ({ select }: { select: (data: unknown) => unknown }) => select(fixture),
  useNavigate: () => vi.fn(),
  Link: ({
    to,
    search,
    hash,
    children,
    className,
    ...rest
  }: {
    to: string;
    search?: Record<string, string>;
    hash?: string;
    children?: ReactNode;
    className?: string;
    "data-section-active"?: boolean;
    "data-selected"?: boolean;
  }) => {
    const query = new URLSearchParams(search).toString();
    const href = to + (query ? "?" + query : "") + (hash ? "#" + hash : "");
    return createElement(
      "a",
      {
        href,
        className,
        "data-selected": rest["data-selected"],
        "data-section-active": rest["data-section-active"],
      },
      children,
    );
  },
}));
vi.mock("@/lib/pending-actions.functions", () => ({ resolvePendingActionFn: vi.fn() }));
vi.mock("@/lib/auth", () => ({
  useAuth: () => ({
    user: { id: "session", email: "owner@example.invalid" },
    session: { user: { id: "session" } },
    loading: false,
    isOwner: fixture.owner,
    signOut: vi.fn(),
  }),
}));
vi.mock("@/lib/store", () => ({
  useStore: (read: (s: unknown) => unknown) => read(fixture.state),
  useWorkspaceSaveStatus: () => ({ kind: "saved" }),
  getWorkspaceSaveStatus: vi.fn(),
  getWorkspaceSaveContext: vi.fn(),
  saveWorkspaceNow: vi.fn(),
  setActiveProject: vi.fn(),
}));
vi.mock("@/lib/producer-session", () => ({
  usePendingProducerWork: () => ({ unretained: 0 }),
  useSessionAuthPending: () => false,
  acquireClosingLease: vi.fn(),
  isSessionAuthPending: vi.fn(),
  getPendingProducerWork: vi.fn(),
}));
vi.mock("@/components/PublicAuditHandoff", () => ({ SavedAuditActions: () => null }));
vi.mock("@/i18n", async () => {
  const { translate } = await import("@/i18n/translate");
  return {
    useAppLanguage: () => fixture.locale,
    useT: () => (key: string, args?: Record<string, string | number>) =>
      translate(fixture.locale, key, args),
    getUiLocaleOverride: () => null,
    setUiLocaleOverride: vi.fn(),
    translate,
  };
});
const today = () => renderToStaticMarkup(createElement(Route.options.component as ComponentType));
const shell = (props: Partial<Parameters<typeof AppShell>[0]> = {}) =>
  renderToStaticMarkup(createElement(AppShell, { title: "Example", children: "Screen", ...props }));
const draft = {
  id: "draft01",
  projectId: "a",
  title: "Add a service link",
  markdown: "Example",
  language: "English",
  status: "Draft",
  updatedAt: "2026-12-24T11:00:00Z",
};
const project = {
  id: "a",
  name: "North Studio",
  businessName: "North Studio",
  primaryLanguage: "English",
  websiteUrl: "https://studio.example",
};
beforeEach(() => {
  fixture.location = { pathname: "/app/today", hash: "", search: {} };
  fixture.owner = false;
  fixture.locale = "en";
  fixture.state = {
    projects: [project],
    activeProjectId: "a",
    hydrated: true,
    userId: "session",
    content: [],
    pendingActions: [],
    opportunities: [],
    discoverySuggestions: [],
    services: [],
    audits: [],
    authorityOpportunities: [],
  };
});

describe("Workspace integration", () => {
  it.each(["en", "pl", "sv", "da"] as const)("renders real translated controls in %s", (locale) => {
    fixture.locale = locale;
    fixture.state.content = [draft];
    const html = today();
    for (const key of [
      "workspace.approvals",
      "workspace.results",
      "workspace.ask",
      "workspace.schedule",
      "workspace.updated",
      "workspace.overview",
    ]) {
      expect(translate(locale, key)).not.toBe(key);
      expect(html).toContain(translate(locale, key));
    }
    expect(html).not.toContain(translate(locale, "today.allDone"));
    expect(html).toContain('href="/app/editor?id=draft01"');
    expect(html).not.toContain('class="workspace-queue"');
  });
  it("keeps all four mobile destinations with an explicit schedule and no duplicate Today tasks", () => {
    fixture.state.opportunities = [
      { id: "one", projectId: "a", title: "One useful decision", status: "prioritized" },
    ];
    const html = today();
    const tabs = html.match(/<nav class="workspace-tabs[^>]*>(.*?)<\/nav>/s)?.[1] ?? "";
    expect([...tabs.matchAll(/href="([^"]+)"/g)].map((hit) => hit[1])).toEqual([
      "/app/today",
      "/app/plan?view=calendar",
      "/app/editor",
      "/app/analytics",
    ]);
    expect(html.match(/One useful decision/g)).toHaveLength(1);
    expect(html).toContain("/app/plan?selected=one");
  });
  it("prioritizes failed delivery and keeps a queued article in the schedule", () => {
    fixture.state.content = [
      draft,
      { ...draft, id: "failed", livePublishStatus: "failed", title: "Retry this article" },
      {
        ...draft,
        id: "scheduled",
        status: "Approved",
        title: "Ready for next week",
        scheduledPublishAt: "2099-12-28T09:00:00Z",
        scheduledPublishStatus: "pending",
      },
    ];
    const html = today();
    expect(html.match(/class="milo-cockpit-hero".*?<\/section>/s)?.[0]).toContain(
      "editor?id=failed",
    );
    expect(html.match(/class="milo-next-row group".*?<\/a>/s)?.[0]).toContain(
      "Ready for next week",
    );
  });
  it("withholds the published count while the workspace belongs to another session", () => {
    fixture.state.content = [{ ...draft, livePublishStatus: "published" }];
    fixture.state.userId = "outgoing-owner";
    expect(today()).toContain('data-today-published="unavailable"');
  });
  const liveUpdate = {
    ...draft,
    status: "Approved",
    title: "Refresh the service page",
    livePublishStatus: "published",
    scheduledPublishAt: "2099-12-28T09:00:00Z",
    scheduledPublishStatus: "pending",
    scheduledPublishedUpdate: { queueId: "q", versionHash: "v", identity: "i" },
  };
  it.each(["en", "pl", "sv", "da"] as const)(
    "identifies a scheduled live update in %s without duplicating it or implying a first publication",
    (locale) => {
      fixture.locale = locale;
      fixture.state.content = [
        liveUpdate,
        { ...liveUpdate, id: "foreign", projectId: "b", title: "Other project" },
      ];
      const html = today();
      const hero = html.match(/class="milo-cockpit-hero".*?<\/section>/s)?.[0] ?? "";
      expect(hero).toContain(translate(locale, "flow.update"));
      expect(hero).toContain(translate(locale, "pipeline.stage.live"));
      expect(hero).toContain(translate(locale, "workspace.deviceTime"));
      expect(hero).toContain(translate(locale, "flow.reviewSlot"));
      expect(hero).not.toContain(translate(locale, "pipeline.action.viewImpact"));
      expect(hero).not.toContain(translate(locale, "today.next"));
      expect(html).toContain("view=calendar&amp;scheduleAsset=draft01");
      expect(html).toContain("editor?id=draft01&amp;panel=publish");
      expect(html).not.toContain('class="milo-next-row group"');
      expect(html).not.toContain(translate(locale, "today.emptyTitle"));
      expect(html).not.toContain("Other project");
      expect(html).toContain(
        '<strong class="text-foreground">1</strong>' + translate(locale, "today.scheduled"),
      );
      expect(html).toContain(
        '<strong class="text-foreground">1</strong>' + translate(locale, "today.published"),
      );
    },
  );
  it("keeps live updates distinct in the remaining calendar when a failed send takes priority", () => {
    fixture.state.content = [
      { ...draft, id: "failed", title: "Check this failure", livePublishStatus: "failed" },
      {
        ...draft,
        id: "launch",
        title: "Publish first article",
        scheduledPublishStatus: "pending",
        scheduledPublishAt: "2099-12-28T08:30:00-03:00",
      },
      liveUpdate,
    ];
    const html = today();
    expect(html.match(/class="milo-cockpit-hero".*?<\/section>/s)?.[0]).toContain(
      "editor?id=failed",
    );
    const rows = html.match(/class="milo-next-row group".*?<\/a>/gs) ?? [];
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain(liveUpdate.title);
    expect(rows[0]).toContain(translate("en", "flow.update"));
    expect(rows[0]).toContain(translate("en", "pipeline.stage.live"));
    expect(rows[1]).toContain("Publish first article");
    expect(rows[1]).toContain(translate("en", "pipeline.stage.armed"));
    expect(rows[1]).not.toContain(translate("en", "flow.update"));
  });
  it("keeps a blocked update visible as requiring attention", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-25T10:00:00Z"));
      fixture.state.content = [{ ...liveUpdate, scheduledPublishAt: "2026-12-28T08:00:00Z" }];
      const hero = today().match(/class="milo-cockpit-hero".*?<\/section>/s)?.[0] ?? "";
      expect(hero).toContain(translate("en", "today.attention"));
      expect(hero).toContain(translate("en", "flow.update"));
      expect(hero).not.toContain(translate("en", "flow.next"));
    } finally {
      vi.useRealTimers();
    }
  });
  it("opens rescheduling for the exact version, with the time basis identified", () => {
    fixture.state.content = [
      {
        ...draft,
        status: "Approved",
        scheduledPublishAt: "2099-12-28T09:00:00Z",
        scheduledPublishStatus: "pending",
      },
    ];
    const html = today();
    expect(html).toContain("view=calendar&amp;scheduleAsset=draft01");
    expect(html).toContain(translate("en", "workspace.deviceTime"));
  });
  it("keeps a blocked release visible without presenting it as ready to publish", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-25T10:00:00Z"));
      fixture.state.content = [
        {
          ...draft,
          status: "Approved",
          scheduledPublishAt: "2026-12-28T08:00:00Z",
          scheduledPublishStatus: "pending",
        },
      ];
      const html = today();
      expect(html).toContain(translate("en", "today.attention"));
      expect(html).not.toContain(translate("en", "today.next"));
      expect(html).toContain("view=calendar&amp;scheduleAsset=draft01");
    } finally {
      vi.useRealTimers();
    }
  });
  it("displays only effective pending items for the active project and links to the scoped inbox", () => {
    const pending = { projectId: "a", status: "pending" };
    fixture.state.pendingActions = [
      pending,
      { ...pending, expiresAt: "2000-01-01T10:00:00Z" },
      { ...pending, projectId: "b" },
    ];
    fixture.state.content = [{ ...draft, projectId: "b", title: "Private alternative" }];
    const html = today();
    expect(html).toContain("/app/actions?scope=active");
    expect(html).toContain("<strong>(1)</strong>");
    expect(html).not.toContain(translate("en", "today.emptyTitle"));
    expect(html).not.toContain("Private alternative");
  });
  it("leaves discovery and setup reachable without presenting an empty queue as a success", () => {
    fixture.state.discoverySuggestions = [{ projectId: "a", status: "suggested" }];
    expect(today()).toContain("/app/plan?view=discover");
    fixture.state.projects = [];
    expect(today()).toContain("/app/setup?new=true");
  });
  it("keeps owner tools restricted and permits secondary routes for ordinary projects", () => {
    fixture.location.pathname = "/app/analytics";
    expect(shell()).toContain('href="/app/backlinks"');
    expect(shell()).not.toContain('href="/app/beta-validation"');
    fixture.owner = true;
    expect(shell()).toContain('href="/app/beta-validation"');
  });
  it("never adds primary or owner-workspace shortcuts to a shared project", () => {
    const html = shell({
      sharedProject: { ownerId: "other", projectId: "shared" },
      projectContextName: "Shared studio",
      projectPicker: createElement("span", {}, "Shared studio"),
    });
    expect(html).toContain("/app?owner=other&amp;project=shared");
    expect(html).not.toContain("North Studio");
    expect(html).not.toContain("workspace-tabs");
    for (const path of ["editor", "today", "plan", "actions", "analytics", "setup"])
      expect(html).not.toContain('href="/app/' + path);
  });

  it("uses the current hash for the activity selector", () => {
    fixture.location.hash = "activity";
    const html = today();
    expect(html).toContain('href="/app/today#activity" data-selected="true"');
    expect(html).not.toContain('href="/app/today#overview" data-selected="true"');
  });
  it("suppresses contextual shortcuts while a custom project is unresolved", () => {
    fixture.location.search = { project: "missing" };
    const html = shell({
      projectContextName: "Unavailable",
      projectPicker: createElement("span", {}, "Unavailable"),
    });
    expect(html).not.toContain('class="workspace-ask"');
    expect(html).not.toContain('href="/app/actions?scope=active"');
    expect(html).not.toContain("North Studio");
  });
  it("keeps the active inbox scoped and supports explicit return to the full inbox", () => {
    fixture.location.pathname = "/app/actions";
    fixture.location.search = { scope: "active" };
    const a = {
      id: "propose",
      projectId: "a",
      title: "Studio edit",
      status: "pending",
      type: "opportunity_update_proposal",
      riskLevel: "low",
      payload: { updates: {} },
      createdAt: draft.updatedAt,
    };
    fixture.state.projects = [project, { ...project, id: "b", name: "B studio" }];
    fixture.state.pendingActions = [
      a,
      { ...a, id: "other", projectId: "b", title: "Other edit" },
      { ...a, id: "old", expiresAt: "2001-01-01", title: "Expired edit" },
    ];
    const inbox = () =>
      renderToStaticMarkup(createElement(ActionsRoute.options.component as ComponentType));
    expect(inbox()).toContain("Studio edit");
    expect(inbox()).not.toContain("Other edit");
    expect(inbox()).not.toContain("Expired edit");
    expect(inbox()).toContain('href="/app/actions"');
    fixture.state.activeProjectId = "b";
    expect(inbox()).not.toContain("Studio edit");
    expect(inbox()).toContain("Other edit");
    fixture.location.search = {};
    expect(inbox()).toContain("Expired edit");
    expect(inbox()).toContain("Studio edit");
    expect(inbox()).toContain("Other edit");
  });
});
