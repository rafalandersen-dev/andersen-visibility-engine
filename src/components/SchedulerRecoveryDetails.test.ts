import { afterEach, beforeEach, it, expect, vi } from "vitest";
import { act, createElement, type ReactNode, type MouseEventHandler } from "react";
import type { Root } from "react-dom/client";
import { DOMImplementation } from "@xmldom/xmldom";
import { SchedulerRecoveryDetails } from "./SchedulerRecoveryDetails";

const ownerId = "00000000-0000-4000-8000-000000000001";
const other = "00000000-0000-4000-8000-000000000002";
const projectId = "sample";
const asset = { id: "draft-1", title: "Synthetic scheduled story", plannedAt: null };
const report = {
  ownerId,
  projectId,
  state: "review_required",
  checkedAt: "2030-01-03T10:00:00Z",
  startedAt: "2030-01-03T09:00:00Z",
  plannedPeriod: "2030-02",
  timeZone: "UTC",
  workspaceRevision: 7,
  counts: {
    saved: 1,
    pending: 0,
    publishing: 0,
    published: 0,
    failed: 0,
    cancelled: 0,
    review_required: 1,
  },
  assets: [asset],
};
type Options = { queryKey: unknown[]; enabled?: boolean; queryFn: () => Promise<unknown> };
const h = vi.hoisted(() => ({
  options: null as Options | null,
  query: {} as Record<string, unknown>,
  read: vi.fn(),
  refresh: vi.fn(),
  select: vi.fn(),
  auth: { id: "", sessionId: "", loading: false, current: true, expires: 0 },
  store: {
    userId: "",
    hydrated: true,
    hydrationFailed: false,
    activeProjectId: "other",
    projects: [] as { id: string }[],
    content: [] as { id: string; projectId: string }[],
  },
}));
vi.mock("@tanstack/react-query", () => ({
  useQuery: (options: Options) => {
    h.options = options;
    return { ...h.query, refetch: h.refresh };
  },
}));
vi.mock("@/lib/operational-notifications.functions", () => ({ getSchedulerRecoveryFn: h.read }));
vi.mock("@/lib/auth", () => ({
  useAuth: () => ({
    user: { id: h.auth.id },
    session: { user: { id: h.auth.sessionId }, expires_at: h.auth.expires },
    loading: h.auth.loading,
    isCurrentSession: () => h.auth.current,
  }),
}));
vi.mock("@/lib/store", () => ({
  getState: () => h.store,
  useStore: (read: (s: typeof h.store) => unknown) => read(h.store),
  setActiveProject: h.select,
}));
vi.mock("@/i18n", () => ({
  useT: () => (key: string, args?: unknown) => key + (args ? JSON.stringify(args) : ""),
  useAppLanguage: () => "en",
}));
vi.mock("@tanstack/react-router", () => ({
  Link: ({
    to,
    search,
    onClick,
    children,
  }: {
    to: string;
    search: { id: string };
    onClick: MouseEventHandler;
    children: ReactNode;
  }) => createElement("a", { href: to + "?id=" + search.id, onClick }, children),
}));

let root: Root;
let container: HTMLElement;
let dispatchClick: (e: Event) => void;
function offlineDom() {
  const target = new EventTarget();
  const doc = new DOMImplementation().createDocument("http://www.w3.org/1999/xhtml", "html", null);
  const win = Object.assign(new EventTarget(), { document: doc, HTMLIFrameElement: class {} });
  const body = doc.createElement("body");
  doc.documentElement.appendChild(body);
  Object.assign(doc, {
    defaultView: win,
    body,
    hidden: false,
    activeElement: body,
    dispatchEvent: target.dispatchEvent.bind(target),
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
  });
  const create = doc.createElement.bind(doc);
  doc.createElement = ((name: string) => {
    const node = create(name);
    Object.assign(node, {
      style: {},
      addEventListener: (
        type: string,
        listener: (e: Event) => void,
        options?: boolean | AddEventListenerOptions,
      ) => {
        if (
          node === container &&
          type === "click" &&
          !(typeof options === "boolean" ? options : options?.capture)
        )
          dispatchClick = listener;
      },
      removeEventListener: () => {},
      remove: () => node.parentNode?.removeChild(node),
    });
    return node;
  }) as Document["createElement"];
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", win);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = doc.createElement("main");
  body.appendChild(container);
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(new Date(report.checkedAt));
  h.options = null;
  h.query = {
    isSuccess: true,
    isError: false,
    isFetching: false,
    isPending: false,
    isPlaceholderData: false,
    isPaused: false,
    fetchStatus: "idle",
    data: report,
  };
  h.auth = {
    id: ownerId,
    sessionId: ownerId,
    expires: Date.now() / 1000 + 60,
    current: true,
    loading: false,
  };
  h.store = {
    userId: ownerId,
    hydrated: true,
    hydrationFailed: false,
    activeProjectId: "other",
    projects: [{ id: projectId }, { id: "other" }],
    content: [{ id: asset.id, projectId }],
  };
  h.select.mockReset();
  h.refresh.mockReset().mockResolvedValue(undefined);
  h.read.mockReset().mockResolvedValue(report);
  offlineDom();
  vi.stubGlobal(
    "fetch",
    vi.fn(() => {
      throw Error("Offline only");
    }),
  );
  root = (await import("react-dom/client")).createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  expect(fetch).not.toHaveBeenCalled();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
async function render(project = projectId) {
  await act(async () =>
    root.render(createElement(SchedulerRecoveryDetails, { projectId: project })),
  );
}
async function click(target: Element) {
  const event = new Event("click", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "target", { value: target });
  await act(async () => dispatchClick(event));
  return event;
}
function action(name: string) {
  return Array.from(container.getElementsByTagName("button")).find((el) =>
    el.textContent?.includes(
      name === "recoveryInspect" ? "Inspect latest project records" : "notifications." + name,
    ),
  )!;
}
const links = () => Array.from(container.getElementsByTagName("a"));
async function open() {
  await render();
  await click(action("recoveryInspect"));
}
function hidden() {
  for (const value of [
    "notifications.recoveryCounts",
    "notifications.recoverySnapshot",
    "Schedules on hold · 1",
    report.plannedPeriod,
    asset.title,
  ])
    expect(container.textContent).not.toContain(value);
  expect(links()).toHaveLength(0);
}
it("loads only on inspection, scopes the query and opens a verified asset from another owned project", async () => {
  await render();
  hidden();
  expect(h.options?.enabled ?? false).toBe(false);
  await click(action("recoveryInspect"));
  expect(h.options?.enabled ?? true).toBe(true);
  expect(h.options?.queryKey).toEqual(["scheduler-recovery", ownerId, projectId, h.auth.expires]);
  await h.options!.queryFn();
  expect(h.read).toHaveBeenCalledExactlyOnceWith({ data: { projectId } });
  expect(container.textContent).toContain("notifications.recoveryState.review_required");
  expect(container.textContent).toContain(report.plannedPeriod);
  expect(container.textContent).toContain('"saved":1');
  expect(container.textContent).toContain("Schedules on hold · 1");
  expect(links()).toHaveLength(1);
  expect(links()[0].getAttribute("href")).toBe("/app/editor?id=" + asset.id);
  expect(links()[0].textContent).toBe(asset.title);
  expect((await click(links()[0])).defaultPrevented).toBe(false);
  expect(h.select).toHaveBeenCalledExactlyOnceWith(projectId);
});
it.each([
  { isError: true, isSuccess: false },
  { isPlaceholderData: true },
  { isFetching: true, fetchStatus: "fetching" },
  { isPaused: true, fetchStatus: "paused" },
  { isPending: true, isSuccess: false },
  { isSuccess: false },
])("hides retained data during an unavailable inspection %j", async (flags) => {
  await open();
  expect(links()).toHaveLength(1);
  Object.assign(h.query, flags);
  await render();
  hidden();
});
it("recovers from a failed refresh with a fresh empty state and no prior links", async () => {
  await open();
  Object.assign(h.query, { isError: true, isSuccess: false });
  await render();
  hidden();
  expect(container.textContent).toContain("notifications.recoveryReadError");
  await click(action("refresh"));
  expect(h.refresh).toHaveBeenCalledTimes(1);
  Object.assign(h.query, {
    isSuccess: true,
    isError: false,
    data: { ownerId, projectId, state: "absent", checkedAt: report.checkedAt },
  });
  await render();
  expect(container.textContent).toContain("notifications.recoveryState.absent");
  expect(container.textContent).not.toContain("notifications.recoveryCounts");
  expect(links()).toHaveLength(0);
  expect(h.select).not.toHaveBeenCalled();
});
it.each([
  { ownerId: other },
  { projectId: "other" },
  { ownerId: undefined },
  { projectId: undefined },
])("rejects an idle success with wrong or missing provenance %# %j", async (scope) => {
  h.query.data = { ...report, ...scope };
  await open();
  hidden();
});
it.each(["owner", "project", "expiry", "session mismatch", "retired", "loading"])(
  "hides the old inspection on %s change",
  async (mode) => {
    await open();
    if (mode === "owner") {
      h.auth.id = other;
      h.auth.sessionId = other;
      h.store.userId = other;
    }
    if (mode === "session mismatch") h.auth.sessionId = other;
    if (mode === "retired") h.auth.current = false;
    if (mode === "loading") h.auth.loading = true;
    if (mode === "expiry") h.auth.expires += 60;
    await render(mode === "project" ? "other" : projectId);
    hidden();
  },
);
it.each([
  "account",
  "unhydrated",
  "failed hydration",
  "retired session",
  "duplicate project",
  "duplicate asset",
  "moved asset",
])("rechecks the destination at click time (%s)", async (mode) => {
  await open();
  const link = links()[0];
  if (mode === "account") h.store.userId = other;
  if (mode === "unhydrated") h.store.hydrated = false;
  if (mode === "failed hydration") h.store.hydrationFailed = true;
  if (mode === "retired session") h.auth.current = false;
  if (mode === "duplicate project") h.store.projects.push({ id: projectId });
  if (mode === "duplicate asset") h.store.content.push({ id: asset.id, projectId });
  if (mode === "moved asset") h.store.content[0].projectId = "other";
  expect((await click(link)).defaultPrevented).toBe(true);
  expect(h.select).not.toHaveBeenCalled();
});

it("removes the report and links on expiry without an input event", async () => {
  await open();
  expect(links()).toHaveLength(1);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(60000);
  });
  hidden();
  expect(h.select).not.toHaveBeenCalled();
});
