import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { DOMImplementation } from "@xmldom/xmldom";
import type { KnowledgeRecord, KnowledgeSource } from "@/lib/project-knowledge";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, beforeEach, expect, it, vi } from "vitest";
const h = vi.hoisted(() => ({
  mounted: false,
  read: vi.fn(),
  history: vi.fn(),
  restore: vi.fn(),
  forget: vi.fn(),
  review: vi.fn(),
  changed: vi.fn(),
  stateIndex: 0,
  loading: false,
  failed: false,
  affected: false,
}));
vi.mock("react", async (original) => {
  const actual = await original<typeof import("react")>();
  return {
    ...actual,
    useState: (initial: unknown) => {
      const index = h.mounted ? -1 : h.stateIndex++;
      const overrides: Record<number, unknown> = {
        0: {
          checked: 1,
          affected: h.affected
            ? [{ assetId: "draft", title: "Saved draft", issues: [], knowledgeIssueCount: 1 }]
            : [],
          reviewHistory: [{ assetId: "history", title: "Previous review" }],
          remaining: 0,
        },
        4: h.loading,
        5: h.failed,
      };
      return actual.useState(index in overrides ? overrides[index] : initial);
    },
  };
});
vi.mock("@/i18n", () => ({ useT: () => (key: string) => key, useAppLanguage: () => "en" }));
const workspace = vi.hoisted(() => ({
  userId: "11111111-1111-4111-8111-111111111111",
  epoch: 1,
  selection: 0,
  session: 1,
  expires: Math.floor(Date.now() / 1000) + 3600,
  hydrated: true,
  projects: [{ id: "p" }],
  activeProjectId: "p",
}));
vi.mock("@/lib/auth", () => ({
  useAuth: () => {
    const session = workspace.session;
    return {
      user: { id: workspace.userId },
      session: { user: { id: workspace.userId }, expires_at: workspace.expires },
      loading: false,
      isCurrentSession: () => session === workspace.session,
    };
  },
}));
vi.mock("@/lib/store", () => ({
  useStore: (pick: (value: typeof workspace) => unknown) => pick(workspace),
  getState: () => workspace,
  getWorkspaceSaveContext: () => ({
    userId: workspace.userId,
    epoch: workspace.epoch,
    hydrated: workspace.hydrated,
  }),
  getActiveProjectRevision: () => workspace.selection,
  saveWorkspaceNow: vi.fn(),
}));
vi.mock("@tanstack/react-start", () => ({ createClientOnlyFn: (fn: unknown) => fn }));
vi.mock("@/lib/project-knowledge.functions", () => ({
  readProjectKnowledgeFn: h.read,
  knowledgeHistoryFn: h.history,
  revertProjectKnowledgeFn: h.restore,
  reviewProjectKnowledgeFn: h.review,
  forgetProjectKnowledgeFn: h.forget,
}));
vi.mock("@/lib/source-refresh.functions", () => ({
  readSourceRefreshFn: vi.fn(async () => []),
  readSourceImpactFn: vi.fn(async () => null),
  configureShopifyCatalogFn: vi.fn(),
}));
vi.mock("./SourceRefreshPanel", () => ({ SourceRefreshPanel: () => null }));
vi.mock("./KnowledgeOutputInspection", () => ({
  KnowledgeOutputInspection: () => createElement("span", null, "review-controls"),
}));
import { ProjectKnowledgePanel } from "./ProjectKnowledgePanel";
beforeEach(() => {
  h.stateIndex = 0;
});
it.each([
  { loading: false, failed: false, visible: true },
  { loading: true, failed: false, visible: false },
  { loading: false, failed: true, visible: false },
])("requires a successful current load for source impact: %j", ({ loading, failed, visible }) => {
  for (const affected of [false, true]) {
    Object.assign(h, { stateIndex: 0, loading, failed, affected });
    const html = renderToStaticMarkup(
      createElement(ProjectKnowledgePanel, {
        projectId: "p",
        ownerId: "11111111-1111-4111-8111-111111111111",
      }),
    );
    expect(html.includes("refresh.affected")).toBe(visible);
    expect(html.includes("review-controls")).toBe(visible);
    expect(html.includes("refresh.noImpact")).toBe(visible && !affected);
    if (loading) expect(html).toContain("knowledge.ui.loading");
    if (failed) expect(html).toContain("knowledge.ui.failed");
  }
});

const props = { ownerId: "11111111-1111-4111-8111-111111111111", projectId: "p" };
const source: KnowledgeSource = {
  ...props,
  id: "00000000-0000-4000-8000-000000000003",
  revision: 1,
  kind: "owner",
  label: "Synthetic owner guidance",
  fingerprint: "a".repeat(64),
  observedAt: "2025-01-01T10:00:00Z",
  status: "active",
};
const older: KnowledgeRecord = {
  ...props,
  id: "00000000-0000-4000-8000-000000000004",
  revision: 1,
  sourceId: source.id,
  sourceRevision: 1,
  key: "fact.guidance",
  category: "fact",
  appliesTo: "both",
  value: "Earlier example",
  locator: "Example 1",
  status: "accepted",
  updatedAt: "2025-01-02T10:00:00Z",
  reviewedAt: "2025-01-02T10:00:00Z",
};
const current: KnowledgeRecord = {
  ...older,
  revision: 23,
  value: "Current example",
  locator: "Example 23",
  status: "disputed",
  updatedAt: "2025-02-01T10:00:00Z",
};
const knowledge = { sources: [source], records: [current] };
const scope = { expectedOwnerId: props.ownerId, projectId: props.projectId };
function pending<T>() {
  let resolve!: (value: T) => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}
let root: Root;
let container: HTMLElement;
let dispatchClick: (event: Event) => void;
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
      focus: () => {},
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

async function renderPanel() {
  await act(async () =>
    root.render(createElement(ProjectKnowledgePanel, { ...props, onKnowledgeChange: h.changed })),
  );
}
function buttons(action: string) {
  return Array.from(container.getElementsByTagName("button")).filter((node) =>
    action.startsWith("data-")
      ? node.hasAttribute(action)
      : node.textContent?.trim() === "knowledge.ui." + action,
  );
}
function button(action: string) {
  const found = buttons(action);
  expect(found, action).toHaveLength(1);
  return found[0];
}
function press(target: Element) {
  expect(target.hasAttribute("disabled")).toBe(false);
  const event = new Event("click", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "target", { value: target });
  dispatchClick(event);
}
async function click(action: string) {
  await act(async () => press(button(action)));
}
const scopeChanges = ["session", "epoch", "project round trip", "duplicate"] as const;
function changeScope(mode: (typeof scopeChanges)[number]) {
  if (mode === "session") workspace.session++;
  if (mode === "epoch") workspace.epoch++;
  // The selection revision observes both transitions even in one React batch.
  if (mode === "project round trip") workspace.selection += 2;
  if (mode === "duplicate") workspace.projects.push({ id: "p" });
}
const preview = "data-knowledge-restore-preview";
const confirmRestore = "data-knowledge-confirm";
async function openPreview() {
  await renderPanel();
  await click("data-knowledge-history");
  await click(preview);
  expect(button(confirmRestore).hasAttribute("disabled")).toBe(false);
}
describe("mounted knowledge history", () => {
  beforeEach(async () => {
    h.mounted = true;
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(new Date("2030-01-01T00:00:00Z"));
    Object.assign(workspace, {
      epoch: 1,
      selection: 0,
      session: 1,
      expires: Date.now() / 1000 + 60,
      projects: [{ id: "p" }, { id: "q" }],
      activeProjectId: "p",
      userId: props.ownerId,
      hydrated: true,
    });
    h.read.mockReset().mockResolvedValue(knowledge);
    h.history.mockReset().mockResolvedValue([older]);
    h.restore.mockReset();
    h.forget.mockReset();
    h.review.mockReset();
    h.changed.mockReset();
    offlineDom();
    vi.stubGlobal(
      "fetch",
      vi.fn(() => {
        throw Error("offline only");
      }),
    );
    const { createRoot } = await import("react-dom/client");
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    h.mounted = false;
    vi.useRealTimers();
    expect(fetch).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
  it("binds the exact preview to the account, appends once and reads it back", async () => {
    await openPreview();
    expect(h.read).toHaveBeenCalledTimes(2);
    expect(h.read).toHaveBeenLastCalledWith({ data: scope });
    expect(h.history).toHaveBeenLastCalledWith({
      data: { ...scope, kind: "record", id: current.id, before: 2 },
    });
    expect(h.restore).not.toHaveBeenCalled();
    const field = Array.from(container.getElementsByTagName("div")).find(
      (e) => e.getAttribute("data-knowledge-field") === "value",
    )!;
    expect(field.textContent?.indexOf(current.value)).toBeGreaterThanOrEqual(0);
    expect(field.textContent?.indexOf(older.value)).toBeGreaterThan(
      field.textContent!.indexOf(current.value),
    );
    const saved = {
      ...older,
      revision: 24,
      updatedAt: new Date().toISOString(),
      reviewedAt: new Date().toISOString(),
    };
    const sent = pending<void>();
    h.restore.mockImplementationOnce(async () => {
      h.read.mockResolvedValueOnce({ sources: [source], records: [saved] });
      sent.resolve();
      return saved;
    });
    const target = button(confirmRestore);
    await act(async () => {
      press(target);
      press(target);
      await sent.promise;
    });
    expect(h.restore).toHaveBeenCalledExactlyOnceWith({
      data: {
        ...scope,
        id: current.id,
        expectedRevision: 23,
        restoreRevision: 1,
        expectedReviewHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      },
    });
    expect(h.read).toHaveBeenCalledTimes(4);
    expect(h.changed).toHaveBeenCalledTimes(1);
    expect(buttons(confirmRestore)).toHaveLength(0);
    expect(container.textContent).toContain(older.value);
    expect(container.textContent).not.toContain(current.value);
  });
  it.each(["review", "forget", "forgetSource"])(
    "keeps a pending %s action separate from restoration",
    async (action) => {
      await renderPanel();
      await click("data-knowledge-history");
      await click(action);
      expect(button(preview).hasAttribute("disabled")).toBe(true);
      await click("cancel");
      await click(preview);
      expect(button(action).hasAttribute("disabled")).toBe(true);
      await click("data-knowledge-cancel");
      expect(buttons(confirmRestore)).toHaveLength(0);
      expect(buttons("permanent")).toHaveLength(0);
      expect(buttons("accept")).toHaveLength(0);
      expect(h.forget).not.toHaveBeenCalled();
      expect(h.review).not.toHaveBeenCalled();
      expect(h.restore).not.toHaveBeenCalled();
    },
  );
  it("withholds even the initial read for a duplicate project", async () => {
    workspace.projects.push({ id: "p" });
    await renderPanel();
    expect(h.read).not.toHaveBeenCalled();
    expect(container.textContent).toBe("");
  });
  it.each(scopeChanges)("retires open confirmation on same-owner %s", async (mode) => {
    await openPreview();
    changeScope(mode);
    await renderPanel();
    expect(buttons(confirmRestore)).toHaveLength(0);
    expect(container.textContent).not.toContain(older.value);
    if (mode === "duplicate") expect(container.textContent).not.toContain(current.value);
    else expect(button("data-knowledge-history").hasAttribute("disabled")).toBe(false);
    expect(h.restore).not.toHaveBeenCalled();
  });
  it.each(scopeChanges)(
    "stops a delayed confirmation before sending when the scope changes (%s)",
    async (mode) => {
      await openPreview();
      const delay = pending<typeof knowledge>();
      h.read.mockReturnValueOnce(delay.promise);
      await click(confirmRestore);
      expect(h.read).toHaveBeenCalledTimes(3);
      changeScope(mode);
      await act(async () => {
        delay.resolve(knowledge);
      });
      await renderPanel();
      expect(buttons(confirmRestore)).toHaveLength(0);
      expect(h.restore).not.toHaveBeenCalled();
      expect(h.changed).not.toHaveBeenCalled();
    },
  );
  it("clears every confirmation at expiry with no account event", async () => {
    await openPreview();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60000);
    });
    expect(container.textContent).toBe("");
    expect(h.restore).not.toHaveBeenCalled();
  });
  it("retires an irreversible deletion on session renewal even for the same owner and expiry", async () => {
    await renderPanel();
    await click("forget");
    expect(button("permanent").hasAttribute("disabled")).toBe(false);
    workspace.session++;
    await renderPanel();
    expect(buttons("permanent")).toHaveLength(0);
    expect(h.forget).not.toHaveBeenCalled();
  });

  it.each(["data-knowledge-history", "sourceHistory"])(
    "does not disable a newly refreshed session on a retired %s error",
    async (action) => {
      await renderPanel();
      const stale = pending<never>();
      h.history.mockReturnValueOnce(stale.promise);
      await click(action);
      expect(h.history).toHaveBeenCalledTimes(1);
      workspace.session++;
      await renderPanel();
      expect(h.read).toHaveBeenCalledTimes(2);
      await act(async () => {
        stale.reject(Error("retired"));
      });
      expect(container.textContent).not.toContain("knowledge.ui.failed");
      expect(button(action).hasAttribute("disabled")).toBe(false);
      expect(h.restore).not.toHaveBeenCalled();
    },
  );
  it("keeps a saved onboarding project readable without enabling restore for an inactive project", async () => {
    workspace.activeProjectId = "q";
    await renderPanel();
    expect(h.read).toHaveBeenCalledExactlyOnceWith({ data: scope });
    expect(container.textContent).toContain(current.value);
    const history = buttons("data-knowledge-history")[0];
    if (history && !history.hasAttribute("disabled")) await click("data-knowledge-history");
    expect(container.textContent).not.toContain("knowledge.ui.failed");
    expect(buttons(preview).every((b) => b.hasAttribute("disabled"))).toBe(true);
    expect(buttons(confirmRestore)).toHaveLength(0);
    expect(h.restore).not.toHaveBeenCalled();
  });
});
