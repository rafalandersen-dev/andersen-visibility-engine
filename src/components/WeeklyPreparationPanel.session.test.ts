import { afterEach, beforeEach, it, expect, vi } from "vitest";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { DOMImplementation } from "@xmldom/xmldom";

import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";
import { weeklyReview } from "@/i18n/weekly-review";
import type { Project } from "@/lib/types";
import { WeeklyPreparationPanel } from "./WeeklyPreparationPanel";

const h = vi.hoisted(() => ({
  read: vi.fn(),
  save: vi.fn(),
  cancel: vi.fn(),
  changed: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
  warning: vi.fn(),
  info: vi.fn(),
  authId: "",
  userId: "",
  activeProjectId: "",
  projects: [] as Project[],
  hydrated: true,
  hydrationFailed: false,
  epoch: 1,
  revision: 0,
  session: 0,
  expires: 0,
}));
vi.mock("@/lib/weekly-preparation.functions", () => ({
  readWeeklyPreparationFn: h.read,
  setSchedulerControlFn: h.save,
  cancelWeeklySlotFn: h.cancel,
}));
vi.mock("sonner", () => ({
  toast: { success: h.success, error: h.error, warning: h.warning, info: h.info },
}));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: string }) => createElement("a", null, children),
}));
vi.mock("@/lib/auth", () => ({
  useAuth: () => {
    const user = { id: h.authId };
    const session = h.session;
    return {
      user,
      session: { user, expires_at: h.expires },
      loading: false,
      isCurrentSession: () => session === h.session,
    };
  },
}));
vi.mock("@/lib/store", () => ({
  useStore: (read: (s: typeof h) => unknown) => read(h),
  getState: () => h,
  getWorkspaceSaveContext: () => ({ userId: h.userId, hydrated: h.hydrated, epoch: h.epoch }),
  getActiveProjectRevision: () => h.revision,
}));
vi.mock("@/i18n", () => ({ useT: () => (key: string) => key, useAppLanguage: () => "en" }));

const id = (n: number) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");

const ownerId = id(1),
  projectId = "test-project";
const project = {
  id: projectId,
  autoScheduler: {
    enabled: true,
    timeZone: "UTC",
    weekdays: [1],
    publishTime: "09:00",
    mode: "approve_first",
  },
} as Project;
const weekStart = "2030-01-07";
const current = {
  revision: 2,
  engine: "weekly",
  preparation: { preparationWeekday: 5, preparationTime: "16:00", reviewLeadHours: 48 },
};
const paused = { ...current, revision: 3, engine: "paused" };
const stage = {
  stage: "content",
  state: "retained",
  requestId: id(2),
  outputId: id(3),
  publishAt: weekStart + "T09:00:00Z",
  deliveredAt: null,
  outputChanged: false,
  asset: null,
};
const title = "Synthetic weekly article";
function report(control = current, stages = [stage]) {
  const slot = {
    slotId: projectId + ":" + stage.publishAt,
    publishAt: stage.publishAt,
    localDate: weekStart,
  };
  return {
    period: "week:" + weekStart,
    weekStart,
    enabled: true,
    timeZone: "UTC",
    control,
    stages,
    prepareAt: "2030-01-04T16:00:00Z",
    due: false,
    slots: [slot],
    reserved: [slot],
    missing: [],
    issues: [],
    readiness: [{ ...slot, title, assetId: stage.outputId, state: "drafted" }],
    summary: null,
    specialistEvidence: { audit: null, advice: null },
  };
}
function delayed<T>() {
  let finish!: (v: T) => void;
  const promise = new Promise<T>((resolve) => {
    finish = resolve;
  });
  return { promise, finish };
}
let root: Root;
let container: HTMLElement;
let client: QueryClient;
const dispatch: Record<string, (event: Event) => void> = {};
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
          (type === "click" || type === "change") &&
          !(typeof options === "boolean" ? options : options?.capture)
        )
          dispatch[type] = listener;
      },
      removeEventListener: () => {},
      remove: () => node.parentNode?.removeChild(node),
    });
    if (name === "select")
      Object.defineProperty(node, "options", { get: () => node.getElementsByTagName("option") });
    if (name === "option")
      Object.defineProperty(node, "value", { get: () => node.getAttribute("value") ?? "" });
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
  vi.setSystemTime(new Date("2030-01-01T00:00:00Z"));
  Object.assign(h, {
    authId: ownerId,
    userId: ownerId,
    activeProjectId: projectId,
    projects: [project],
    hydrated: true,
    hydrationFailed: false,
    epoch: 1,
    revision: 0,
    session: 0,
    expires: Date.now() / 1000 + 60,
  });
  vi.resetAllMocks();
  h.read.mockResolvedValue(report());
  h.save.mockResolvedValue(paused);
  h.cancel.mockResolvedValue(undefined);
  offlineDom();
  vi.stubGlobal(
    "fetch",
    vi.fn(() => {
      throw Error("Offline only");
    }),
  );
  client = new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
  });
  root = (await import("react-dom/client")).createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  client.clear();
  onlineManager.setOnline(true);
  expect(fetch).not.toHaveBeenCalled();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

// Exercise React's delegated events and the real QueryClient, including
// refetch's default resolved error result with previous data still cached.
async function update(run: () => void) {
  await act(async () => run());
  await act(async () => {
    await vi.advanceTimersByTimeAsync(5);
  });
}
function render() {
  return update(() =>
    root.render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(WeeklyPreparationPanel, { project, onControlChange: h.changed }),
      ),
    ),
  );
}
function button(key: string) {
  return Array.from(container.getElementsByTagName("button")).find((el) =>
    el.textContent?.includes("weekly." + key),
  );
}
function interact(target: Element, type: "change" | "click", count = 1) {
  return update(() => {
    for (let i = 0; i < count; i++) {
      const e = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(e, "target", { value: target });
      dispatch[type](e);
    }
  });
}
function click(action: string, count = 1) {
  const el = button(action);
  expect(el, action).toBeDefined();
  expect(el!.hasAttribute("disabled"), action).toBe(false);
  return interact(el!, "click", count);
}
async function edit() {
  await render();
  const select = Array.from(container.getElementsByTagName("select")).find((s) =>
    s.textContent?.includes("weekly.engine.paused"),
  );
  expect(select).toBeDefined();
  select!.value = "paused";
  await interact(select!, "change");
  expect(button("save")!.hasAttribute("disabled")).toBe(false);
}
const saved = () =>
  h.success.mock.calls.length > 0 || container.textContent?.includes("weekly.saved");
function unavailable() {
  expect(container.textContent).not.toContain(title);
  expect(!button("cancelSlot") || button("cancelSlot")!.hasAttribute("disabled")).toBe(true);
  expect(!button("save") || button("save")!.hasAttribute("disabled")).toBe(true);
}

it("announces a pause only after its exact receipt and a matching current report", async () => {
  await edit();
  const after = delayed<ReturnType<typeof report>>();
  h.save.mockImplementationOnce(async () => {
    h.read.mockReturnValue(after.promise);
    return paused;
  });
  await click("save");
  expect(saved()).toBe(false);
  await update(() => after.finish(report(paused)));
  expect(saved()).toBe(true);
  expect(h.save).toHaveBeenCalledExactlyOnceWith({
    data: expect.objectContaining({
      projectId,
      expectedRevision: current.revision,
      engine: paused.engine,
      preparation: paused.preparation,
    }),
  });
});
it("sends a single write when the owner clicks twice before React commits", async () => {
  await edit();
  const pending = delayed<typeof paused>();
  h.save.mockReturnValue(pending.promise);
  await click("save", 2);
  h.read.mockResolvedValue(report(paused));
  await update(() => pending.finish(paused));
  expect(h.save).toHaveBeenCalledTimes(1);
});
it("withholds old records and retries only the read when the write succeeded but the check failed", async () => {
  await edit();
  h.save.mockImplementation(async () => {
    h.read.mockRejectedValue(Error("synthetic transport detail"));
    return paused;
  });
  await click("save");
  expect(saved()).toBe(false);
  unavailable();
  expect(container.textContent).not.toContain("synthetic transport detail");
  h.read.mockResolvedValue(report(paused));
  await click("refresh");
  expect(container.textContent).toContain(title);
  expect(h.save).toHaveBeenCalledTimes(1);
});
it.each([
  { reason: "newer revision", control: { ...paused, revision: 4 } },
  { reason: "different coordinator", control: { ...paused, engine: "monthly" } },
  {
    reason: "different review time",
    control: { ...paused, preparation: { ...paused.preparation, reviewLeadHours: 72 } },
  },
])("does not confirm the requested pause after a read with $reason", async ({ control }) => {
  await edit();
  h.save.mockImplementation(async () => {
    h.read.mockResolvedValue(report(control));
    return paused;
  });
  await click("save");
  expect(h.save).toHaveBeenCalledTimes(1);
  expect(saved()).toBe(false);
});
it("keeps a missed write acknowledgment uncertain even if the submitted values are visible", async () => {
  await edit();
  h.save.mockImplementation(async () => {
    h.read.mockResolvedValue(report(paused));
    throw Error("synthetic lost reply");
  });
  await click("save");
  expect(saved()).toBe(false);
  await click("refresh");
  expect(h.save).toHaveBeenCalledTimes(1);
});
it("does not submit an earlier edit over a newer revision found in the background", async () => {
  await edit();
  h.read.mockResolvedValue(report({ ...current, revision: current.revision + 1 }));
  await update(() => {
    void client.invalidateQueries();
  });
  const action = button("save");
  if (action && !action.hasAttribute("disabled")) await click("save");
  expect(h.save).not.toHaveBeenCalled();
});
it("checks project selection again at dispatch even before React rerenders", async () => {
  await edit();
  h.revision += 2;
  await click("save");
  expect(h.save).not.toHaveBeenCalled();
});
it.each(["session", "project", "epoch"])(
  "drops a late save response after the %s changed",
  async (mode) => {
    await edit();
    const pending = delayed<typeof paused>();
    h.save.mockReturnValue(pending.promise);
    await click("save");
    expect(h.save).toHaveBeenCalledTimes(1);
    if (mode === "session") h.session++;
    if (mode === "project") h.revision += 2;
    if (mode === "epoch") h.epoch++;
    h.read.mockResolvedValue(report(paused));
    await update(() => pending.finish(paused));
    expect(saved()).toBe(false);
    expect(h.changed).not.toHaveBeenCalled();
  },
);
it("recovers after a new session event for the same owner and expiry during a save", async () => {
  await edit();
  const pending = delayed<typeof paused>();
  h.save.mockReturnValue(pending.promise);
  await click("save");
  h.session++;
  await render();
  h.read.mockResolvedValue(report(paused));
  await update(() => pending.finish(paused));
  expect(saved()).toBe(false);
  expect(h.changed).not.toHaveBeenCalled();
  const previousReads = h.read.mock.calls.length;
  await click("refresh");
  expect(h.read.mock.calls.length).toBeGreaterThan(previousReads);
  expect(container.textContent).toContain(title);
  expect(saved()).toBe(false);
  expect(h.save).toHaveBeenCalledTimes(1);
});
it("retires the panel at expiry and ignores a late read without replaying a write", async () => {
  await edit();
  const after = delayed<ReturnType<typeof report>>();
  h.save.mockImplementationOnce(async () => {
    h.read.mockReturnValue(after.promise);
    return paused;
  });
  await click("save");
  expect(h.read).toHaveBeenCalledTimes(2);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(60_000);
  });
  unavailable();
  await update(() => after.finish(report(paused)));
  unavailable();
  expect(saved()).toBe(false);
  expect(h.changed).not.toHaveBeenCalled();
  expect(h.save).toHaveBeenCalledTimes(1);
  expect(h.cancel).not.toHaveBeenCalled();
});
it.each(["inactive", "duplicate", "unhydrated", "expired", "mismatched"])(
  "withholds report reads when scope is %s",
  async (mode) => {
    if (mode === "mismatched") h.authId = id(4);
    if (mode === "inactive") h.activeProjectId = "other";
    if (mode === "duplicate") h.projects.push({ ...project });
    if (mode === "unhydrated") h.hydrated = false;
    if (mode === "expired") h.expires = Date.now() / 1000;
    await render();
    expect(h.read).not.toHaveBeenCalled();
    unavailable();
  },
);
it.each(["error", "paused"])(
  "retires stale actions after a cached query enters %s",
  async (mode) => {
    await render();
    expect(container.textContent).toContain(title);
    if (mode === "paused") onlineManager.setOnline(false);
    else h.read.mockRejectedValue(Error("unavailable"));
    await update(() => {
      void client.invalidateQueries();
    });
    unavailable();
    expect(h.save).not.toHaveBeenCalled();
    expect(h.cancel).not.toHaveBeenCalled();
  },
);
it("does not leave an actionable old cancellation after the verification read fails", async () => {
  await render();
  h.cancel.mockImplementation(async () => {
    h.read.mockRejectedValue(Error("unavailable"));
  });
  await click("cancelSlot");
  expect(h.cancel).toHaveBeenCalledExactlyOnceWith({
    data: expect.objectContaining({ projectId, requestId: stage.requestId }),
  });
  unavailable();
  h.read.mockResolvedValue(report(current, [{ ...stage, state: "cancelled" }]));
  await click("refresh");
  expect(button("cancelSlot")).toBeUndefined();
  expect(h.cancel).toHaveBeenCalledTimes(1);
});
it("allows resuming from the latest state after a refused cancellation without replay", async () => {
  await render();
  const after = delayed<ReturnType<typeof report>>();
  const adopt = () =>
    Array.from(container.getElementsByTagName("button")).find(
      (el) => el.textContent?.trim() === weeklyReview.en.check,
    );
  h.cancel.mockImplementationOnce(async () => {
    h.read.mockReturnValue(after.promise);
    throw Error("synthetic busy worker");
  });
  await click("cancelSlot", 2);
  expect(adopt()).toBeUndefined();
  await update(() => after.finish(report()));
  expect(button("next")?.hasAttribute("disabled")).toBe(true);
  expect(adopt()).toBeDefined();
  await interact(adopt()!, "click");
  expect(button("next")?.hasAttribute("disabled")).toBe(false);
  expect(button("cancelSlot")?.hasAttribute("disabled")).toBe(false);
  expect(h.cancel).toHaveBeenCalledTimes(1);
  expect(h.save).not.toHaveBeenCalled();
  expect(h.success).not.toHaveBeenCalled();
});
