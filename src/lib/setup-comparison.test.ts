import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stageSetupComparison, takeSetupComparison } from "./setup-comparison";
import { Route } from "@/routes/_authenticated/app.competitors";

const h = vi.hoisted(() => ({
  owner: "owner",
  session: "owner",
  epoch: 3,
  store: {
    hydrated: true,
    userId: "owner",
    activeProjectId: "p",
    projects: [{ id: "p" }, { id: "q" }],
    competitorAnalyses: [] as unknown[],
  },
  listeners: new Set<() => void>(),
  cells: [] as unknown[],
  index: 0,
  effects: [] as Array<() => void>,
  run: vi.fn(),
  storage: vi.fn(),
}));

vi.mock("./store", () => ({
  getState: () => h.store,
  getWorkspaceSaveContext: () => ({
    userId: h.store.userId,
    hydrated: h.store.hydrated,
    epoch: h.epoch,
  }),
  subscribeWorkspaceSaveStatus: (fn: () => void) => {
    h.listeners.add(fn);
    return () => h.listeners.delete(fn);
  },
  useStore: (select: (s: typeof h.store) => unknown) => select(h.store),
}));
vi.mock("./auth", () => ({
  useAuth: () => ({ loading: false, user: { id: h.owner }, session: { user: { id: h.session } } }),
}));
vi.mock("./mock-ai", () => ({ runCompetitorGap: h.run }));
vi.mock("@/i18n", () => ({ useT: () => (key: string) => key }));
vi.mock("@/components/AppShell", () => ({ AppShell: "main" }));
vi.mock("@/components/ui/button", () => ({ Button: "button" }));
vi.mock("@/components/ui/input", () => ({ Input: "input" }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: unknown) => ({ options }),
  useNavigate: () => vi.fn(),
  Link: "a",
}));

// The actual route's committed mount and controls, with in-memory hook cells.
// Effects are deferred until after rendering and repeated to catch double consumption.
vi.mock("react", async (load) => ({
  ...(await load<typeof import("react")>()),
  useMemo: (compute: () => unknown) => compute(),
  useLayoutEffect: (fn: () => void) => h.effects.push(fn),
  useState: (initial: unknown) => {
    const i = h.index++;
    if (!(i in h.cells)) h.cells[i] = typeof initial === "function" ? initial() : initial;
    return [
      h.cells[i],
      (value: unknown) => {
        h.cells[i] = typeof value === "function" ? value(h.cells[i]) : value;
      },
    ];
  },
}));

const first = "https://one.example/menu";
const second = "www.two.example";
const known = "https://saved.example";
const stage = (values = [first, second]) => stageSetupComparison("owner", "p", 3, values);
const take = () => takeSetupComparison("owner", "p", 3);
const notify = () => h.listeners.forEach((fn) => fn());

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      throw new Error("unexpected transport");
    }),
  );
  vi.stubGlobal("localStorage", { setItem: h.storage });
  vi.stubGlobal("sessionStorage", { setItem: h.storage });
  h.owner = h.session = "owner";
  h.epoch = 3;
  h.store = {
    userId: "owner",
    hydrated: true,
    activeProjectId: "p",
    projects: [{ id: "p" }, { id: "q" }],
    competitorAnalyses: [
      {
        projectId: "p",
        competitorUrls: [known, "https://other.example"],
        summary: "Previously saved",
        gaps: [],
        topGaps: [],
        competitorSnapshots: [],
        convertedGapIds: [],
      },
    ],
  };
});
afterEach(() => {
  window.dispatchEvent(new Event("pagehide"));
  expect(h.listeners.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
  expect(fetch).not.toHaveBeenCalled();
  expect(h.storage).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("one-use setup comparison", () => {
  it("uses an isolated, trimmed, three-field copy and never combines it with prior links", () => {
    const values = ["  " + first + "  ", "", second, "https://not-in-form.example"];
    stage(values);
    values[0] = "https://changed.example";
    expect(take()).toEqual([first, "", second]);
    expect(take()).toBeUndefined();
    expect(h.listeners.size).toBe(0);
  });
  it("omits invalid inputs and clears earlier drafts when nothing qualifies", () => {
    stage([first, "https://user:secret@one.example", "http://127.0.0.1"]);
    expect(take()).toEqual([first, "", ""]);
    stage();
    stage(["https://", " ", "not a hostname"]);
    expect(take()).toBeUndefined();
    expect(h.listeners.size).toBe(0);
  });
  it("allows cancel on navigation failure without a stale callback clearing a replacement", () => {
    const prior = stage();
    stage([second]);
    prior();
    expect(take()).toEqual([second, "", ""]);
    stage()();
    expect(take()).toBeUndefined();
  });
  it("expires on page leave, timer completion and elapsed time with suspended timers", () => {
    stage();
    window.dispatchEvent(new Event("pagehide"));
    expect(take()).toBeUndefined();
    stage();
    vi.advanceTimersByTime(30000);
    expect(h.listeners.size).toBe(0);
    stage();
    vi.setSystemTime(Date.now() + 30001);
    expect(take()).toBeUndefined();
  });
  it("rejects a stale writer and destroys pending links on a mismatched read", () => {
    for (const [owner, project, epoch] of [
      ["other", "p", 3],
      ["owner", "q", 3],
      ["owner", "p", 4],
    ] as const) {
      stageSetupComparison(owner, project, epoch, [first]);
      expect(take()).toBeUndefined();
      stage();
      expect(takeSetupComparison(owner, project, epoch)).toBeUndefined();
      expect(take()).toBeUndefined();
    }
  });
  it("drops pending links even if a project or identity returns before navigation completes", () => {
    for (const change of [
      { userId: "other" },
      { hydrated: false },
      { activeProjectId: "q" },
      { projects: [] },
      { projects: [{ id: "p" }, { id: "p" }] },
    ]) {
      stage();
      const prev = h.store;
      h.store = { ...prev, ...change };
      notify();
      h.store = prev;
      notify();
      expect(take()).toBeUndefined();
    }
    stage();
    h.epoch++;
    notify();
    expect(h.listeners.size).toBe(0);
    expect(take()).toBeUndefined();
  });
  it("never stages in the server process", () => {
    vi.stubGlobal("window", undefined);
    try {
      stage();
      expect(take()).toBeUndefined();
    } finally {
      vi.stubGlobal("window", new EventTarget());
    }
  });
});

type Props = {
  children?: ReactNode;
  value?: string;
  onClick?: () => Promise<void>;
  "data-comparison-input"?: number;
  "data-comparison-run"?: string;
};
function nodes(tree: ReactNode): Props[] {
  return Children.toArray(tree).flatMap((el) =>
    isValidElement<Props>(el) ? [el.props, ...nodes(el.props.children)] : [],
  );
}
function page() {
  return (Route.options.component as () => ReactElement)();
}
function mount() {
  const shell = page();
  if (typeof shell.type !== "function") throw Error("Expected scoped comparison");
  h.cells = [];
  const render = () => {
    h.index = 0;
    h.effects = [];
    return nodes((shell.type as (props: unknown) => ReactElement)(shell.props));
  };
  render();
  for (const fn of h.effects) {
    fn();
    fn();
  }
  const elements = render();
  return {
    key: shell.key,
    values: elements.filter((p) => p["data-comparison-input"] !== undefined).map((p) => p.value),
    run: elements.find((p) => p["data-comparison-run"] !== undefined)?.onClick,
  };
}

describe("manual comparison screen", () => {
  it("prefills only the committed form, keeps saved results and requires a separate run click", async () => {
    const saved = structuredClone(h.store.competitorAnalyses);
    stage([first]);
    const form = mount();
    expect(form.values).toEqual([first, "", ""]);
    expect(h.run).not.toHaveBeenCalled();
    expect(h.store.competitorAnalyses).toEqual(saved);
    await form.run!();
    expect(h.run).toHaveBeenCalledExactlyOnceWith("p", [first]);
    expect(mount().values).toEqual([known, "https://other.example", ""]);
  });
  it("resets on project, owner and hydration epoch changes and blocks retired controls", async () => {
    stage();
    const original = mount();
    h.store.activeProjectId = "q";
    const next = mount();
    expect(next.key).not.toBe(original.key);
    expect(next.values).toEqual(["", "", ""]);
    await original.run!();
    expect(h.run).not.toHaveBeenCalled();
    h.store.activeProjectId = "p";
    h.epoch++;
    expect(page().key).not.toBe(original.key);
    h.owner = "other";
    expect(typeof page().type).toBe("string");
    h.store.userId = "other";
    h.store.competitorAnalyses = [];
    expect(typeof page().type).toBe("string");
    h.session = "other";
    const other = mount();
    expect(other.key).not.toBe(original.key);
    expect(other.values).toEqual(["", "", ""]);
    await original.run!();
    expect(h.run).not.toHaveBeenCalled();
  });
});
