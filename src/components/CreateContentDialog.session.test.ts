import { act, createElement, useState, type ReactNode } from "react";
import type { Root } from "react-dom/client";
import { DOMImplementation } from "@xmldom/xmldom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { editorScreenCopy } from "@/i18n/editor-screen";
import { CreateContentDialog } from "./CreateContentDialog";

const h = vi.hoisted(() => ({
  generate: vi.fn(),
  blank: vi.fn(),
  navigate: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
  current: true,
  revision: 0,
  epoch: 1,
}));
vi.mock("@/lib/mock-ai", () => ({
  generateContentForOpportunity: h.generate,
  createBlankDraftForOpportunity: h.blank,
}));
const user = { id: "00000000-0000-4000-8000-000000000001" };
const originalSession = { user, expires_at: Math.floor(Date.now() / 1000) + 3600 };
let session = originalSession;
const projectId = "00000000-0000-4000-8000-000000000002";
const otherProject = "00000000-0000-4000-8000-000000000003";
const state = {
  hydrated: true,
  userId: user.id,
  activeProjectId: projectId,
  projects: [{ id: projectId }, { id: otherProject }],
  opportunities: [
    { id: "a", projectId, title: "Synthetic article", contentType: "Blog Article", language: "en" },
    { id: "b", projectId, title: "Synthetic FAQ", contentType: "FAQ Page", language: "en" },
  ],
};
function draft(id: string, opportunityId = "a", assetType = "article") {
  return { id, opportunityId, assetType, projectId };
}
vi.mock("@/lib/auth", () => ({
  useAuth: () => {
    // Role updates publish a new predicate. Only an auth event retires the old predicate.
    const revision = h.revision;
    return {
      user,
      session,
      loading: false,
      isCurrentSession: () => h.current && revision === h.revision,
    };
  },
}));
vi.mock("@/lib/store", () => ({
  getState: () => state,
  useStore: (select: (s: typeof state) => unknown) => select(state),
  getWorkspaceSaveContext: () => ({ userId: state.userId, hydrated: true, epoch: h.epoch }),
}));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => h.navigate }));
vi.mock("sonner", () => ({ toast: { success: h.success, error: h.error } }));
vi.mock("@/i18n", () => ({
  useAppLanguage: () => "en",
  useT:
    () =>
    (key: string, values: Record<string, string> = {}) =>
      (editorScreenCopy.en[key] ?? key).replace(/\{(\w+)\}/g, (_, name) => values[name] ?? ""),
}));

// Keep the real dialog's action handlers and controls. Render portal contents inline.
type Shell = { children: ReactNode };
vi.mock("@/components/ui/dialog", () => {
  const shell = ({ children }: Shell) => children;
  return {
    Dialog: ({ children, open }: Shell & { open: boolean }) => (open ? children : null),
    DialogContent: shell,
    DialogHeader: shell,
    DialogTitle: shell,
    DialogDescription: shell,
    DialogFooter: shell,
  };
});
vi.mock("@/components/ui/select", async () => {
  const { createContext, useContext } = await import("react");
  type Select = { onValueChange: (value: string) => void; disabled: boolean };
  const Context = createContext<Select | null>(null);
  return {
    Select: ({ children, ...value }: Shell & Select) =>
      createElement(Context.Provider, { value }, children),
    SelectTrigger: () => null,
    SelectValue: () => null,
    SelectContent: ({ children }: Shell) => children,
    SelectItem: ({ children, value }: Shell & { value: string }) => {
      const { disabled, onValueChange } = useContext(Context)!;
      return createElement("button", { disabled, onClick: () => onValueChange(value) }, children);
    },
  };
});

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
    activeElement: body,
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
        listener: (event: Event) => void,
        options?: boolean | AddEventListenerOptions,
      ) => {
        const capture = typeof options === "boolean" ? options : options?.capture;
        if (node === container && type === "click" && !capture) dispatchClick = listener;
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
  vi.resetAllMocks();
  h.current = true;
  h.revision = 0;
  session = originalSession;
  h.epoch = 1;
  state.userId = user.id;
  state.activeProjectId = projectId;
  h.generate.mockImplementation(async (opp, type) => draft("saved", opp, type));
  h.blank.mockImplementation(async (opp, type) => draft("empty", opp, type));
  h.navigate.mockResolvedValue(undefined);
  offlineDom();
  vi.stubGlobal(
    "fetch",
    vi.fn(() => {
      throw Error("Offline only");
    }),
  );
  const { createRoot } = await import("react-dom/client");
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  expect(fetch).not.toHaveBeenCalled();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
function Host({ id }: { id: string }) {
  const [open, onOpenChange] = useState(true);
  return createElement(CreateContentDialog, { opportunityId: id, open, onOpenChange });
}
async function mount(id = "a") {
  await act(async () => root.render(createElement(Host, { id })));
}
function alert() {
  return Array.from(container.getElementsByTagName("*")).find(
    (node) => node.getAttribute("role") === "alert",
  )?.textContent;
}
function button(name: string) {
  const buttons = Array.from(container.getElementsByTagName("button"));
  const match = buttons.filter((node) => node.textContent === name);
  expect(match, buttons.map((node) => node.textContent).join(" / ")).toHaveLength(1);
  return match[0];
}
async function activate(name: string, count = 1) {
  const target = button(name);
  expect(target.hasAttribute("disabled")).toBe(false);
  await act(async () => {
    // Both events can arrive before React commits the disabled state.
    for (let i = 0; i < count; i++) {
      const event = new Event("click", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "target", { value: target });
      dispatchClick(event);
    }
  });
}
function deferGeneration(producer = h.generate) {
  let finish!: (value: ReturnType<typeof draft>) => void;
  producer.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  return finish;
}
const article = "Generate: Full article";
const faq = "Generate: FAQ section";
const blank = "Start blank draft";
const recent = "Check recent generations";

function signInAgain(extendExpiry = false) {
  h.revision++;
  if (extendExpiry) session = { ...session, expires_at: session.expires_at + 3600 };
}

function expectRecentRecovery() {
  expect(alert()).toMatch(/new AI request.*allowance/i);
  expect(button(recent).hasAttribute("disabled")).toBe(false);
  expect(container.textContent).not.toContain("Open created draft");
  expect(h.success).not.toHaveBeenCalled();
}

it.each(["same", "extended"])(
  "releases the busy dialog when the same owner signs in with %s expiry",
  async (expiry) => {
    const finish = deferGeneration();
    await mount();
    await activate(article);
    signInAgain(expiry === "extended");
    await mount();
    // The retired request might never settle. Recovery must already be available.
    expectRecentRecovery();
    expect(button(blank).hasAttribute("disabled")).toBe(false);
    await act(async () => finish(draft("retired")));
    expectRecentRecovery();
    expect(h.navigate).not.toHaveBeenCalled();
    await activate(recent);
    expect(h.navigate.mock.calls).toEqual([
      [{ to: "/app/generations", search: { project: projectId } }],
    ]);
    expect(h.generate).toHaveBeenCalledTimes(1);
    expect(h.blank).not.toHaveBeenCalled();
  },
);

it("ignores an old generation resolved between a new sign-in and the React commit", async () => {
  const finish = deferGeneration();
  await mount();
  await activate(article);
  signInAgain();
  await act(async () => finish(draft("retired")));
  await mount();
  expectRecentRecovery();
  expect(h.navigate).not.toHaveBeenCalled();
  expect(h.generate).toHaveBeenCalledTimes(1);
});

it("keeps a retired blank draft separate from AI recovery and opens only a new manual draft", async () => {
  const finish = deferGeneration(h.blank);
  await mount();
  await activate(blank);
  signInAgain();
  await mount();
  expect(alert()).toMatch(/blank draft/i);
  expect(container.textContent).not.toContain(recent);
  await act(async () => finish(draft("retired")));
  expect(h.navigate).not.toHaveBeenCalled();
  expect(h.success).not.toHaveBeenCalled();
  await activate(blank);
  expect(h.navigate.mock.calls).toEqual([[{ to: "/app/editor", search: { id: "empty" } }]]);
  expect(h.generate).not.toHaveBeenCalled();
  expect(h.blank).toHaveBeenCalledTimes(2);
});

it.each([article, blank])(
  "drops the old editor ID after a new sign-in following %s",
  async (action) => {
    h.navigate.mockRejectedValueOnce(Error("Editor unavailable"));
    await mount();
    await activate(action);
    button("Open created draft");
    signInAgain();
    await mount();
    expect(container.textContent).not.toContain("Open created draft");
    expect(h.navigate).toHaveBeenCalledTimes(1);
    expect(h.success).not.toHaveBeenCalled();
    if (action === article) {
      expectRecentRecovery();
      await activate(recent);
      expect(h.navigate).toHaveBeenLastCalledWith({
        to: "/app/generations",
        search: { project: projectId },
      });
    } else {
      expect(alert()).toMatch(/blank draft/i);
      expect(container.textContent).not.toContain(recent);
    }
    expect(h.generate).toHaveBeenCalledTimes(action === article ? 1 : 0);
    expect(h.blank).toHaveBeenCalledTimes(action === blank ? 1 : 0);
  },
);

it.each(["editor", "recent"])(
  "ignores a late %s navigation completion after re-authentication",
  async (target) => {
    let finish!: () => void;
    h.navigate.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    if (target === "recent") h.generate.mockRejectedValueOnce(Error("Result unknown"));
    await mount();
    await activate(article);
    if (target === "recent") await activate(recent);
    expect(h.navigate).toHaveBeenCalledTimes(1);
    signInAgain();
    await mount();
    await act(async () => finish());
    expectRecentRecovery();
    await activate(recent);
    expect(h.navigate).toHaveBeenCalledTimes(2);
    expect(h.navigate).toHaveBeenLastCalledWith({
      to: "/app/generations",
      search: { project: projectId },
    });
    expect(h.generate).toHaveBeenCalledTimes(1);
  },
);

it("keeps a live generation across a role update that publishes another valid predicate", async () => {
  const finish = deferGeneration();
  await mount();
  await activate(article);
  await mount();
  expect(button(blank).hasAttribute("disabled")).toBe(true);
  expect(alert()).toBeUndefined();
  await act(async () => finish(draft("current")));
  expect(h.navigate.mock.calls).toEqual([[{ to: "/app/editor", search: { id: "current" } }]]);
  expect(h.success).toHaveBeenCalledTimes(1);
  expect(h.generate).toHaveBeenCalledTimes(1);
});

it("keeps a failed blank draft separate from paid generation", async () => {
  h.blank.mockRejectedValueOnce(Error("Blank draft failed"));
  await mount();
  await activate(blank);
  expect(alert()).toMatch(/blank draft/i);
  button(article);
  expect(container.textContent).not.toContain(recent);
  expect(container.textContent).not.toContain("Retry:");
  await activate(blank);
  expect(h.blank.mock.calls).toEqual([
    ["a", "article"],
    ["a", "article"],
  ]);
  expect(h.generate).not.toHaveBeenCalled();
  expect(h.navigate).toHaveBeenCalledWith({ to: "/app/editor", search: { id: "empty" } });
});

it.each(["type", "opportunity"])("retires the failed action when changing %s", async (change) => {
  h.generate.mockRejectedValueOnce(Error("Generation failed"));
  await mount();
  await activate(article);
  expect(alert()).toBeTruthy();
  if (change === "type") await activate("FAQ section");
  else await mount("b");
  expect(alert()).toBeUndefined();
  expect(container.textContent).not.toContain(recent);
  expect(h.generate.mock.calls).toEqual([["a", "article"]]);
  await activate(faq);
  expect(h.generate.mock.calls).toEqual([
    ["a", "article"],
    [change === "type" ? "a" : "b", "faq"],
  ]);
  expect(h.navigate).toHaveBeenCalledWith({ to: "/app/editor", search: { id: "saved" } });
});

it("requires a fresh explicit Generate action for the selected type after an ambiguous failure", async () => {
  h.generate.mockRejectedValueOnce(Error("Response lost after submission"));
  await mount();
  await activate("FAQ section");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  await activate(faq);
  expect(alert()).toMatch(/new AI request.*allowance/i);
  await mount();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(30_000);
  });
  expect(h.generate.mock.calls).toEqual([["a", "faq"]]);
  expect(h.navigate).not.toHaveBeenCalled();
  expect(container.textContent).not.toContain("Retry:");
  await activate(faq);
  expect(h.generate.mock.calls).toEqual([
    ["a", "faq"],
    ["a", "faq"],
  ]);
  expect(h.navigate).toHaveBeenCalledWith({ to: "/app/editor", search: { id: "saved" } });
});

it("recovers a lost response even when the first visit to recent results fails", async () => {
  h.generate.mockRejectedValueOnce(Error("Synthetic transport detail"));
  h.navigate.mockRejectedValueOnce(Error("Synthetic navigation failure"));
  const route = { to: "/app/generations", search: { project: projectId } };
  await mount();
  await activate(article);
  expect(container.textContent).not.toContain("Synthetic transport detail");
  await activate(recent);
  expect(h.navigate.mock.calls).toEqual([[route]]);
  expect(alert()).toMatch(/allowance/i);
  expect(container.textContent).not.toContain("Synthetic navigation failure");
  await activate(recent);
  expect(h.navigate.mock.calls).toEqual([[route], [route]]);
  expect(alert()).toBeUndefined();
  expect(h.success).not.toHaveBeenCalled();
  expect(h.generate.mock.calls).toEqual([["a", "article"]]);
  expect(h.blank).not.toHaveBeenCalled();
});

it.each([article, blank])("retries navigation only after saving via %s", async (action) => {
  h.navigate
    .mockRejectedValueOnce(Error("Navigation failed"))
    .mockRejectedValueOnce(Error("Navigation still unavailable"));
  await mount();
  await activate(action);
  const route = { to: "/app/editor", search: { id: action === article ? "saved" : "empty" } };
  expect(h.navigate.mock.calls).toEqual([[route]]);
  expect(h.success).not.toHaveBeenCalled();
  expect(container.textContent).not.toContain("Retry:");
  await activate("Open created draft");
  expect(h.navigate.mock.calls).toEqual([[route], [route]]);
  expect(h.success).not.toHaveBeenCalled();
  expect(container.textContent).not.toContain(article);
  expect(container.textContent).not.toContain(blank);
  expect(button("FAQ section").hasAttribute("disabled")).toBe(true);
  await activate("Open created draft");
  expect(h.navigate.mock.calls).toEqual([[route], [route], [route]]);
  expect(h.success).toHaveBeenCalledTimes(1);
  expect(h.generate).toHaveBeenCalledTimes(action === article ? 1 : 0);
  expect(h.blank).toHaveBeenCalledTimes(action === blank ? 1 : 0);
});

it.each([
  { reason: "missing draft", response: null },
  { reason: "other project", response: { ...draft("saved"), projectId: otherProject } },
  { reason: "other opportunity", response: draft("saved", "b") },
  { reason: "wrong asset type", response: draft("saved", "a", "faq") },
  { reason: "missing ID", response: { ...draft("saved"), id: undefined } },
  { reason: "invalid ID", response: { ...draft("saved"), id: 17 } },
  { reason: "empty ID", response: draft("  ") },
])("never opens an unconfirmed AI response ($reason)", async ({ response }) => {
  h.generate.mockResolvedValueOnce(response);
  await mount();
  await activate(article);
  expect(h.navigate).not.toHaveBeenCalled();
  expect(h.success).not.toHaveBeenCalled();
  expect(h.generate).toHaveBeenCalledTimes(1);
  expect(alert()).toContain(recent);
  button(article);
});

it("keeps an unconfirmed blank result separate from AI recovery", async () => {
  h.blank.mockResolvedValueOnce(draft("empty", "b"));
  await mount();
  await activate(blank);
  expect(h.navigate).not.toHaveBeenCalled();
  expect(h.success).not.toHaveBeenCalled();
  expect(h.generate).not.toHaveBeenCalled();
  expect(alert()).toMatch(/blank draft/i);
  expect(container.textContent).not.toContain(recent);
});

it.each(["project", "account"])(
  "blocks an already rendered action after switching %s",
  async (scope) => {
    await mount();
    if (scope === "project") state.activeProjectId = otherProject;
    else state.userId = "00000000-0000-4000-8000-000000000004";
    await activate(article);
    expect(h.generate).not.toHaveBeenCalled();
    expect(h.navigate).not.toHaveBeenCalled();
    await mount();
    expect(container.textContent).not.toContain(article);
  },
);

it.each(["session", "workspace", "project", "account", "opportunity"])(
  "does not open a late result after changing %s",
  async (scope) => {
    const finish = deferGeneration();
    await mount();
    await activate(article);
    if (scope === "session") h.current = false;
    if (scope === "workspace") h.epoch++;
    if (scope === "project") state.activeProjectId = otherProject;
    if (scope === "account") state.userId = "00000000-0000-4000-8000-000000000004";
    if (scope === "opportunity") await mount("b");
    await act(async () => finish(draft("previous")));
    expect(h.navigate).not.toHaveBeenCalled();
    expect(h.success).not.toHaveBeenCalled();
    expect(h.generate).toHaveBeenCalledTimes(1);
    if (scope === "opportunity") button(faq);
  },
);

it("admits a single generation on rapid double activation", async () => {
  const finish = deferGeneration();
  await mount();
  await activate(article, 2);
  expect(button(blank).hasAttribute("disabled")).toBe(true);
  await act(async () => finish(draft("saved")));
  expect(h.generate.mock.calls).toEqual([["a", "article"]]);
  expect(h.navigate).toHaveBeenCalledTimes(1);
});
