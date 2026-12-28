import { Children, createElement, isValidElement, type ComponentType, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { defaultParseSearch, defaultStringifySearch } from "@tanstack/react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Route } from "@/routes/_authenticated/app.plan";

// Exercise PlanPage's actual handlers and filtering, with a synthetic store and
// the router's real search codec. No DOM, services, scheduling or persistence.
type Search = Record<string, string | undefined>;
type Nav = { to: string; search: Search; replace?: boolean; resetScroll?: boolean };
type Controls = {
  query: string;
  opportunities: { id: string }[];
  onQuery: (value: string) => void;
  onView: (view: string) => void;
  onSelect: (id: string) => void;
  onClose: () => void;
  onChangeDate: (id: string) => void;
  onOpenEditor: (id: string) => void;
  onOpenPlan: () => void;
  onDate: (date: Date, scale: string) => void;
};
const h = vi.hoisted(() => ({
  search: {} as Search,
  navigate: vi.fn<(options: Nav) => void>(),
  controls: {} as Controls,
  filter: undefined as unknown,
  project: "p",
  owner: "owner",
  hydrated: true,
  asset: undefined as Record<string, unknown> | undefined,
  drawer: undefined as ReactNode,
  mounted: false,
  firstState: false,
  firstEffect: false,
  lastInputs: undefined as unknown[] | undefined,
  effect: undefined as (() => void) | undefined,
}));
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  createFileRoute: () => (options: unknown) => ({ options, useSearch: () => h.search }),
  useNavigate: () => h.navigate,
}));
vi.mock("@/lib/store", () => ({
  useStore: (select: (store: unknown) => unknown) =>
    select({
      projects: [{ id: "p", name: "Synthetic" }],
      activeProjectId: h.project,
      hydrated: h.hydrated,
      userId: h.owner,
      content: h.asset ? [h.asset] : [],
      discoverySuggestions: [],
      opportunities: ["Blue & green", "Yellow", "Elsewhere"].map((title, i) => ({
        title,
        id: String(i),
        status: "prioritized",
        priority: "High",
        projectId: i === 2 ? "other" : "p",
      })),
    }),
  hasSampleData: () => false,
}));
vi.mock("@/lib/auth", () => ({ useAuth: () => ({ user: { id: h.owner } }) }));
vi.mock("@/hooks/useScheduleRefresh", () => ({ useScheduleRefresh: () => ({ stale: false }) }));
vi.mock("@/lib/schedule.functions", () => ({ scheduleContentPublishFn: vi.fn() }));
vi.mock("@/lib/mock-ai", () => ({}));
vi.mock("@/components/CreateContentDialog", () => ({ CreateContentDialog: () => null }));
vi.mock("@/components/TechnicalEvidencePanel", () => ({ TechnicalEvidencePanel: () => null }));
vi.mock("@/components/PublicAuditHandoff", () => ({ AuditFirstActionCard: () => null }));
vi.mock("@/components/AppShell", () => ({
  AppShell: ({ children }: { children: ReactNode }) => {
    const visit = (child: ReactNode) => {
      if (!isValidElement<Record<string, unknown>>(child)) return;
      if (
        child.props.onQuery ||
        child.props.onSelect ||
        child.props.onOpenPlan ||
        child.props.onCreateContent
      ) {
        Object.assign(h.controls, child.props);
        if (child.props.onCreateContent) h.drawer = child;
      }
      Children.forEach(child.props.children as ReactNode, visit);
    };
    Children.forEach(children, visit);
    return null;
  },
}));
// The shell stops at the child controls. Carry only the route's first state
// (the text filter) and its effect between otherwise independent SSR passes.
vi.mock("react", async (original) => {
  const real = await original<typeof import("react")>();
  return {
    ...real,
    useState(initial?: unknown) {
      if (!h.firstState) return real.useState(initial);
      h.firstState = false;
      if (!h.mounted) h.filter = initial;
      return [
        h.filter,
        (value: unknown) => {
          h.filter = value;
        },
      ];
    },
    useEffect(effect: () => void, deps: unknown[]) {
      if (!h.firstEffect) return;
      h.firstEffect = false;
      if (!h.mounted || deps.some((v, i) => v !== h.lastInputs?.[i])) h.effect = effect;
      h.lastInputs = deps;
    },
  };
});
function render() {
  const pass = () => {
    h.firstState = h.firstEffect = true;
    h.controls = {} as Controls;
    h.drawer = undefined;
    renderToStaticMarkup(createElement(Route.options.component as ComponentType));
    h.mounted = true;
  };
  pass();
  if (h.effect) {
    h.effect();
    h.effect = undefined;
    pass();
  }
  return h.controls;
}
function visit(search: Search) {
  const schema = Route.options.validateSearch as { parse: (raw: unknown) => Search };
  h.search = schema.parse(defaultParseSearch(defaultStringifySearch(search)));
  return render();
}
function follow() {
  const [navigation] = h.navigate.mock.lastCall!;
  expect(navigation.to).toBe("/app/plan");
  return visit(navigation.search);
}
beforeEach(() => {
  h.mounted = false;
  h.lastInputs = undefined;
  h.project = "p";
  h.owner = "owner";
  h.hydrated = true;
  h.asset = undefined;
  h.effect = undefined;
  h.navigate.mockClear();
});
const q = "Blue & green";
const initial = { view: "list", q, scale: "month", day: "2027-01-03" };
const ids = (controls: Controls) => controls.opportunities.map((o) => o.id);

describe("Plan search handoff", () => {
  it.each(["list", "board", "calendar"])(
    "keeps the incoming filter when opening and closing an item in %s",
    (view) => {
      const first = visit({ ...initial, view });
      expect(ids(first)).toEqual(["0"]);
      first.onSelect("0");
      const drawer = follow();
      expect(drawer.query).toBe(q);
      expect(ids(drawer)).toEqual(["0"]);
      expect(h.search).toMatchObject({ ...initial, view, selected: "0" });
      drawer.onClose();
      const closed = follow();
      expect(closed.query).toBe(q);
      expect(h.search.selected).toBeUndefined();
      expect(ids(closed)).toEqual(["0"]);
    },
  );
  it("preserves the handoff through every Plan view without carrying transient actions", () => {
    let controls = visit({
      ...initial,
      selected: "0",
      copyFix: "areaMissing",
      scheduleAsset: "old",
    });
    for (const view of ["board", "calendar", "discover", "list"]) {
      if (view === "list") controls.onOpenPlan();
      else controls.onView(view);
      controls = follow();
      expect(h.search).toEqual({ ...initial, view });
      if (view !== "discover") expect(controls.query).toBe(q);
    }
  });
  it("keeps an explicit filter when opening the schedule and moving its day, never sending it to the editor", () => {
    const drawer = visit({ ...initial, selected: "0" });
    drawer.onOpenEditor("asset");
    expect(h.navigate.mock.lastCall![0]).toEqual({ to: "/app/editor", search: { id: "asset" } });
    drawer.onChangeDate("asset");
    const calendar = follow();
    expect(h.search).toEqual({ view: "calendar", q, scheduleAsset: "asset" });
    calendar.onDate(new Date(2027, 0, 7), "week");
    expect(follow().query).toBe(q);
    expect(h.search).toEqual({ view: "calendar", q, day: "2027-01-07", scale: "week" });
  });
  it("keeps a private edit in the input across selection, closing, and view switches, removing the old URL term once", () => {
    visit(initial).onQuery("Yellow");
    expect(h.navigate.mock.lastCall![0]).toMatchObject({ replace: true, resetScroll: false });
    const filtered = follow();
    expect(h.search.q).toBeUndefined();
    expect(ids(filtered)).toEqual(["1"]);
    filtered.onSelect("1");
    follow().onClose();
    follow().onView("board");
    expect(follow().query).toBe("Yellow");
    expect(JSON.stringify(h.navigate.mock.calls)).not.toContain("Yellow");
    expect(visit({ view: "list", q: "Blue" }).query).toBe("Blue");
  });
  it("clearing the input never restores a stale URL filter on navigation or reload", () => {
    visit(initial).onQuery("");
    const cleared = follow();
    expect(h.search.q).toBeUndefined();
    expect(ids(cleared)).toEqual(["0", "1"]);
    cleared.onView("board");
    expect(follow().query).toBe("");
    h.mounted = false;
    expect(visit(h.search).query).toBe("");
  });
  it.each(["owner", "project"] as const)("clears a private filter when the %s changes", (field) => {
    visit({ view: "list" }).onQuery("Yellow");
    expect(render().query).toBe("Yellow");
    h[field] = "other";
    expect(render().query).toBe("");
    h[field] = field === "project" ? "p" : "owner";
    expect(render().query).toBe("");
    expect(h.navigate).not.toHaveBeenCalled();
  });
  it("retains a deep link during hydration but drops it on a project switch", () => {
    h.hydrated = false;
    visit(initial);
    h.hydrated = true;
    expect(render().query).toBe(q);
    h.project = "other";
    expect(render().query).toBe("");
    expect(h.navigate.mock.lastCall![0]).toMatchObject({ replace: true, resetScroll: false });
    expect(ids(follow())).toEqual(["2"]);
    expect(h.search.q).toBeUndefined();
  });
  it("does not reopen the previous task while the router is still replacing a selection", () => {
    visit({ ...initial, selected: "0" });
    expect(h.drawer).toBeDefined();
    h.owner = "second";
    expect(render().query).toBe("");
    expect(h.drawer).toBeUndefined();
    // Keep serving the old route for another render, including an edit.
    render().onQuery("Blue");
    expect(render().query).toBe("Blue");
    expect(h.drawer).toBeUndefined();
    expect(h.navigate).toHaveBeenCalledTimes(1);
    expect(follow().query).toBe("Blue");
    expect(h.drawer).toBeUndefined();
    visit({ ...initial, selected: "0" });
    expect(h.drawer).toBeDefined();
  });
  it("offers review and change date for a scheduled update, and never for a plain live page", () => {
    h.asset = {
      id: "asset",
      opportunityId: "0",
      projectId: "p",
      title: q,
      markdown: "Draft",
      status: "Approved",
      livePublishStatus: "published",
      scheduledPublishAt: "2099-12-28T07:00:00Z",
      scheduledPublishStatus: "pending",
      scheduledPublishedUpdate: { queueId: "q", versionHash: "v", identity: "i" },
    };
    const controls = visit({ ...initial, selected: "0" });
    expect(h.drawer).toBeDefined();
    const update = renderToStaticMarkup(h.drawer);
    expect(update).toMatch(/Review schedule|flow.reviewSlot/);
    expect(update).toMatch(/Change date|today.changeDate/);
    controls.onOpenEditor("asset");
    expect(h.navigate.mock.lastCall![0]).toEqual({
      to: "/app/editor",
      search: { id: "asset", panel: "publish" },
    });
    controls.onChangeDate("asset");
    expect(h.navigate.mock.lastCall![0].search).toEqual({
      view: "calendar",
      scheduleAsset: "asset",
      q,
    });
    h.asset.scheduledPublishedUpdate = undefined;
    render();
    const plain = renderToStaticMarkup(h.drawer);
    expect(plain).not.toMatch(/Review schedule|flow.reviewSlot|Change date|today.changeDate/);
    expect(plain).toMatch(/View impact|planScreen.action.impact/);
  });
  it("typing directly on Plan never writes the filter to the URL", () => {
    visit({ view: "list" }).onQuery("Yellow");
    expect(h.navigate).not.toHaveBeenCalled();
    render().onView("calendar");
    expect(follow().query).toBe("Yellow");
    expect(h.search.q).toBeUndefined();
  });
});
