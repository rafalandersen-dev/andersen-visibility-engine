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
  filter: undefined as string | undefined,
  mounted: false,
  firstState: false,
  firstEffect: false,
  lastQ: undefined as string | undefined,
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
      activeProjectId: "p",
      hydrated: true,
      userId: "owner",
      content: [],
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
vi.mock("@/lib/auth", () => ({ useAuth: () => ({ user: { id: "owner" } }) }));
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
      if (!h.mounted) h.filter = initial as string | undefined;
      return [
        h.filter,
        (value: string | undefined) => {
          h.filter = value;
        },
      ];
    },
    useEffect(effect: () => void, deps: unknown[]) {
      if (!h.firstEffect) return;
      h.firstEffect = false;
      if (!h.mounted || deps[0] !== h.lastQ) h.effect = effect;
      h.lastQ = deps[0] as string | undefined;
    },
  };
});
function render() {
  const pass = () => {
    h.firstState = h.firstEffect = true;
    h.controls = {} as Controls;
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
  h.lastQ = undefined;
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
  it("typing directly on Plan never writes the filter to the URL", () => {
    visit({ view: "list" }).onQuery("Yellow");
    expect(h.navigate).not.toHaveBeenCalled();
    render().onView("calendar");
    expect(follow().query).toBe("Yellow");
    expect(h.search.q).toBeUndefined();
  });
});
