import { afterEach, beforeEach, it, expect, vi } from "vitest";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { DOMImplementation } from "@xmldom/xmldom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { CitationBusinessFactSummary as Version } from "@/lib/citation-business-fact";
import { correctionDraftFrom } from "@/lib/citation-business-fact-ui";
import { CitationBusinessFactsPanel } from "./CitationBusinessFactsPanel";

const h = vi.hoisted(() => ({
  read: vi.fn(),
  save: vi.fn(),
  remove: vi.fn(),
  userId: "",
  activeProjectId: "",
  projects: [] as { id: string }[],
  hydrated: true,
  epoch: 1,
  revision: 0,
  session: 0,
  expires: 0,
}));
vi.mock("@/lib/citation-business-fact.functions", () => ({
  readCitationBusinessFactsFn: h.read,
  saveCitationBusinessFactFn: h.save,
  removeCitationBusinessFactFn: h.remove,
}));
vi.mock("@/lib/auth", () => ({
  useAuth: () => {
    const user = { id: h.userId };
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
const scope = { expectedOwnerId: ownerId, projectId };
const from = "2025-01-01T10:00:00.123001Z";
const head: Version = {
  id: id(3),
  version: 1,
  supersedesId: null,
  predecessorDeleted: false,
  createdAt: from,
  record: {
    factId: id(2),
    kind: "hours",
    value: "Example hours A",
    validFrom: from,
    validUntil: null,
    confirmedBy: ownerId,
    confirmedAt: from,
  },
};
const saved: Version = {
  ...head,
  id: id(4),
  version: 2,
  supersedesId: head.id,
  record: { ...head.record, value: "Example hours B", confirmedAt: "2026-02-01T10:00:00Z" },
};
const draft = { ...correctionDraftFrom(head), value: saved.record.value, validFrom: from };
const rows = (...facts: Version[]) => ({ facts });
function delayedRead() {
  let resolve!: (data: ReturnType<typeof rows>) => void;
  h.read.mockReturnValueOnce(
    new Promise<ReturnType<typeof rows>>((ok) => {
      resolve = ok;
    }),
  );
  return resolve;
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
          (type === "click" || type === "submit") &&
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
    userId: ownerId,
    activeProjectId: projectId,
    projects: [{ id: projectId }, { id: "other" }],
    hydrated: true,
    epoch: 1,
    revision: 0,
    session: 0,
    expires: Date.now() / 1000 + 60,
  });
  h.read.mockReset().mockResolvedValue(rows(head));
  h.save.mockReset().mockResolvedValue(saved);
  h.remove.mockReset().mockResolvedValue(true);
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
  expect(fetch).not.toHaveBeenCalled();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function find(name: string) {
  return Array.from(container.getElementsByTagName("*")).find((e) =>
    e.hasAttribute("data-" + name),
  );
}
const notice = () => find("fact-notice")?.getAttribute("data-fact-notice");
// Flush the actual QueryClient's observer notifications after each DOM event.
async function update(run: () => void) {
  await act(async () => run());
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2);
  });
}
function render(edit = false) {
  return update(() =>
    root.render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(CitationBusinessFactsPanel, {
          ownerId,
          projectId,
          initialDraft: edit ? draft : undefined,
        }),
      ),
    ),
  );
}
function click(action: string, count = 1) {
  const button = find(action);
  expect(button, action).toBeDefined();
  expect(button!.hasAttribute("disabled"), action).toBe(false);
  const type = action === "preview" ? "submit" : "click";
  const target = type === "submit" ? container.getElementsByTagName("form")[0] : button;
  return update(() => {
    for (let i = 0; i < count; i++) {
      const e = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(e, "target", { value: target });
      dispatch[type](e);
    }
  });
}
async function preview() {
  await render(true);
  await click("preview");
  expect(find("comparison")?.textContent).toContain(head.record.value);
  expect(find("comparison")?.textContent).toContain(saved.record.value);
  expect(find("confirm")).toBeDefined();
  expect(h.save).not.toHaveBeenCalled();
}

it.each(["duplicate", "inactive", "missing", "wrong owner", "expired", "unhydrated"])(
  "withholds private reads when %s",
  async (mode) => {
    if (mode === "duplicate") h.projects.push({ id: projectId });
    if (mode === "inactive") h.activeProjectId = "other";
    if (mode === "missing") h.projects = [];
    if (mode === "wrong owner") h.userId = id(9);
    if (mode === "expired") h.expires = Date.now() / 1000;
    if (mode === "unhydrated") h.hydrated = false;
    await render();
    expect(h.read).not.toHaveBeenCalled();
    expect(!!find("facts")).toBe(false);
  },
);
it("discards a response containing another owner’s fact", async () => {
  h.read.mockResolvedValueOnce(rows({ ...head, record: { ...head.record, confirmedBy: id(9) } }));
  await render();
  expect(container.textContent).not.toContain(head.record.value);
  expect(!!find("request-removal")).toBe(false);
  expect(h.read).toHaveBeenCalledTimes(1);
});
it("retires the panel at expiry without an input event", async () => {
  await render();
  expect(h.read).toHaveBeenCalledExactlyOnceWith({ data: scope });
  await click("request-removal");
  expect(find("removal")).toBeDefined();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(60000);
  });
  expect(container.textContent).toBe("");
  expect(h.remove).not.toHaveBeenCalled();
});
function retire(mode: string) {
  // Project A → B → A before React renders. The store increments on each selection.
  if (mode === "project") h.revision += 2;
  else if (mode === "epoch") h.epoch++;
  else h.session++;
}
it.each(["session", "project", "epoch"])(
  "ignores late facts after a %s round trip",
  async (mode) => {
    const finish = delayedRead();
    await render();
    retire(mode);
    h.read.mockResolvedValue(rows());
    await render();
    await update(() => finish(rows(head)));
    expect(container.textContent).not.toContain(head.record.value);
    expect(!!find("request-removal")).toBe(false);
    expect(container.textContent).toContain("citationAuthoring.facts.empty");
  },
);
it.each(["session", "project", "epoch", "replaced row"])(
  "never removes after the preflight loses its %s",
  async (mode) => {
    await render();
    await click("request-removal");
    const finish = delayedRead();
    await click("confirm-removal");
    expect(h.read).toHaveBeenCalledTimes(2);
    if (mode !== "replaced row") retire(mode);
    await update(() => finish(rows(mode === "replaced row" ? { ...head, id: id(99) } : head)));
    await render();
    expect(h.remove).not.toHaveBeenCalled();
    expect(notice()).not.toBe("removed");
  },
);
it("keeps the typed correction but retires the confirmation on token refresh", async () => {
  await preview();
  h.session++;
  h.expires += 60;
  await render();
  expect(!!find("confirm")).toBe(false);
  expect((find("value") as HTMLInputElement).value).toBe(draft.value);
  await click("preview");
  expect(find("confirm")).toBeDefined();
  expect(h.save).not.toHaveBeenCalled();
});
it.each(["saved", "observed", "unconfirmed"])(
  "requires an exact receipt and latest version, outcome %s",
  async (outcome) => {
    await preview();
    if (outcome === "observed") h.save.mockRejectedValueOnce(Error("missing receipt"));
    const finish = delayedRead();
    await click("confirm", 2);
    expect(h.save).toHaveBeenCalledExactlyOnceWith({
      data: {
        ...scope,
        expectedVersion: 1,
        expectedHeadId: head.id,
        fact: expect.objectContaining({
          factId: head.record.factId,
          confirmedBy: ownerId,
          value: draft.value,
          validFrom: from,
        }),
      },
    });
    expect(notice()).toBeUndefined();
    await update(() => finish(outcome === "unconfirmed" ? rows(head) : rows(saved, head)));
    expect(notice()).toBe(outcome);
    expect(h.save).toHaveBeenCalledTimes(1);
  },
);
it.each([
  { absent: true, receipt: true },
  { absent: false, receipt: true },
  { absent: true, receipt: false },
])("reports removal only with receipt and verified absence %j", async ({ absent, receipt }) => {
  if (!receipt) h.remove.mockRejectedValueOnce(Error("missing receipt"));
  await render();
  await click("request-removal");
  h.read.mockResolvedValueOnce(rows(head)).mockResolvedValueOnce(absent ? rows() : rows(head));
  await click("confirm-removal", 2);
  expect(h.remove).toHaveBeenCalledExactlyOnceWith({ data: { ...scope, id: head.id } });
  expect(notice()).toBe(absent && receipt ? "removed" : "unconfirmed");
});
it.each([
  { action: "save", initialPending: false },
  { action: "remove", initialPending: false },
  { action: "remove", initialPending: true },
])(
  "refreshes the renewed editor and finding author without reusing an earlier success %j",
  async ({ action, initialPending }) => {
    const mutate = action === "save" ? h.save : h.remove;
    let commit!: () => void;
    mutate.mockReturnValueOnce(
      new Promise<Version | boolean>((resolve) => {
        commit = () => resolve(action === "save" ? saved : true);
      }),
    );
    if (action === "save") {
      await preview();
      await click("confirm");
    } else {
      await render();
      await click("request-removal");
      await click("confirm-removal");
    }
    expect(mutate).toHaveBeenCalledTimes(1);
    const before = h.read.mock.calls.length;
    const finishFirstRead = initialPending ? delayedRead() : null;
    h.session++;
    h.expires += 60;
    await render();
    expect(h.read.mock.calls.length).toBeGreaterThan(before);
    expect(container.textContent).toContain(
      initialPending ? "citationAuthoring.common.loading" : head.record.value,
    );

    // Keep an independent author cache with the last acknowledged state.
    const author = ["citation-business-facts", ownerId, projectId, h.epoch];
    const other = ["citation-business-facts", ownerId, "other", h.epoch];
    client.setQueryData(author, rows(head));
    client.setQueryData(other, rows());
    const loaded = h.read.mock.calls.length;
    h.read.mockResolvedValue(action === "save" ? rows(saved, head) : rows());
    await update(commit);
    expect(h.read.mock.calls.length).toBeGreaterThan(loaded);
    expect(client.getQueryState(author)?.isInvalidated).toBe(true);
    expect(client.getQueryState(other)?.isInvalidated).toBe(false);
    expect(container.textContent).not.toContain(head.record.value);
    expect(container.textContent).toContain(
      action === "save" ? saved.record.value : "citationAuthoring.facts.empty",
    );
    if (finishFirstRead) {
      // The cancelled first response arrives after the post-write read.
      await update(() => finishFirstRead(rows(head)));
      expect(container.textContent).not.toContain(head.record.value);
      expect(container.textContent).toContain("citationAuthoring.facts.empty");
      expect(!!find("request-removal")).toBe(false);
    }
    expect(notice()).toBeUndefined();
    expect(mutate).toHaveBeenCalledTimes(1);
  },
);
it("rechecks a receipt after the first verification failed without saving twice", async () => {
  await preview();
  h.read.mockRejectedValueOnce(Error("read interrupted"));
  await click("confirm");
  expect(notice()).toBe("unconfirmed");
  expect(!!find("confirm")).toBe(false);
  h.read.mockResolvedValueOnce(rows(saved, head));
  await click("refresh");
  expect(notice()).toBe("saved");
  expect(container.textContent).toContain(saved.record.value);
  expect(h.save).toHaveBeenCalledTimes(1);
});
