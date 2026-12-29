import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, createElement, type ButtonHTMLAttributes } from "react";
import type { Root } from "react-dom/client";
import { DOMImplementation } from "@xmldom/xmldom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { observationImportHash, type PublicationEvidence } from "@/lib/publication-evidence";
import type { GscImport } from "@/lib/types";
import { PublicationEvidencePanel } from "./PublicationEvidencePanel";

type Project = { id: string; gscLite: { imports: GscImport[] } };
type State = { userId: string; hydrated: boolean; activeProjectId: string; projects: Project[] };
type ButtonAction = { disabled: boolean; click: () => void | Promise<void> };
const h = vi.hoisted(() => ({
  list: vi.fn(),
  snapshot: vi.fn(),
  link: vi.fn(),
  current: true,
  epoch: 1,
  revision: 1,
  loading: false,
  session: { user: { id: "", is_anonymous: false }, expires_at: 0 },
  state: { userId: "", hydrated: false, activeProjectId: "", projects: [] } as State,
  confirmed: null as Project | null,
  buttons: new Map<string, ButtonAction>(),
}));
vi.mock("@/lib/publication-evidence.functions", () => ({
  readPublicationEvidenceFn: h.list,
  readPublicationSnapshotFn: h.snapshot,
  linkPublicationObservationFn: h.link,
}));
vi.mock("@/i18n", () => ({ useAppLanguage: () => "en", useT: () => (key: string) => key }));
vi.mock("@/lib/auth", () => {
  const isCurrentSession = () => h.current;
  return {
    useAuth: () => ({
      user: h.session.user,
      session: h.session,
      loading: h.loading,
      isCurrentSession,
    }),
  };
});
vi.mock("@/lib/store", () => ({
  getWorkspaceSaveContext: () => ({
    epoch: h.epoch,
    hydrated: h.state.hydrated,
    userId: h.state.userId,
  }),
  getActiveProjectRevision: () => h.revision,
  getState: () => h.state,
  useStore: (select: (state: State) => unknown) => select(h.state),
  getConfirmedSetup: (userId: string, projectId: string) =>
    userId === h.state.userId && h.confirmed?.id === projectId
      ? { project: h.confirmed, services: [], unchanged: h.state.projects[0] === h.confirmed }
      : null,
}));
vi.mock("@/components/ui/button", () => ({
  Button: ({ children, onClick, disabled }: ButtonHTMLAttributes<HTMLButtonElement>) => {
    if (onClick)
      h.buttons.set(String(children), {
        disabled: !!disabled,
        click: onClick as unknown as ButtonAction["click"],
      });
    return createElement("button", { disabled }, children);
  },
}));

const owner = "00000000-0000-4000-8000-000000000001";
const other = "00000000-0000-4000-8000-000000000002";
const projectId = "sample-project";
const page = "https://example.com/article";
const item: PublicationEvidence = {
  id: "00000000-0000-4000-8000-000000000010",
  assetId: "sample-asset",
  versionHash: "a".repeat(64),
  title: "Test publication",
  startedAt: "2026-08-15T11:59:00Z",
  finishedAt: "2026-08-15T12:01:00Z",
  outcome: "published",
  outcomeData: {
    liveUrl: page,
    externalId: "sample",
    publishedAt: "2026-08-15T12:00:00Z",
    verification: "connector_response_only",
  },
  action: null,
  stages: [],
  otherPublicationAttemptsAt: [],
  knowledgeCount: 0,
  sourceCount: 0,
  observations: [],
};
function saved(clicks = 2): GscImport {
  return {
    id: "sample-import",
    integrityVersion: 2,
    source: "api",
    selectedSiteUrl: "sc-domain:example.com",
    importedAt: "2026-09-01T00:00:00Z",
    importType: "pages",
    dateRange: { start: "2026-08-16", end: "2026-08-22" },
    rows: [{ type: "page", page, clicks, impressions: 50, ctr: clicks * 2, position: 7 }],
    summary: {
      totalClicks: clicks,
      totalImpressions: 50,
      averageCtr: clicks * 2,
      averagePosition: 7,
      rowCount: 1,
    },
  };
}
function updateImports(imports: GscImport[], confirmed = true) {
  const project = { id: projectId, gscLite: { imports } };
  h.state = { ...h.state, projects: [project] };
  if (confirmed) h.confirmed = project;
}
function login(id: string) {
  h.session = {
    user: { id, is_anonymous: false },
    expires_at: Math.floor(Date.now() / 1000) + 3600,
  };
  h.epoch++;
  h.state = { userId: id, hydrated: true, activeProjectId: projectId, projects: [] };
  updateImports([saved()]);
}
let root: Root;
let container: HTMLElement;
let client: QueryClient;
let dispatchChange: (event: Event) => void;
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
          type === "change" &&
          !(typeof options === "boolean" ? options : options?.capture)
        )
          dispatchChange = listener;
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
  h.current = true;
  h.loading = false;
  h.buttons.clear();
  h.list.mockReset().mockResolvedValue({ items: [item], total: 1, complete: true });
  h.snapshot.mockReset().mockResolvedValue({ markdown: "Synthetic approved text" });
  h.link.mockReset().mockResolvedValue({ ok: true });
  login(owner);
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
  const { createRoot } = await import("react-dom/client");
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  client.clear();
  expect(fetch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});
async function render() {
  await act(async () =>
    root.render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(PublicationEvidencePanel, { projectId }),
      ),
    ),
  );
}
async function waitFor(condition: () => boolean) {
  for (let i = 0; i < 100 && !condition(); i++)
    await act(async () => {
      await new Promise((r) => setTimeout(r, 5));
    });
  expect(condition()).toBe(true);
}
function getSelect() {
  return container.getElementsByTagName("select")[0] as HTMLSelectElement;
}
async function mount() {
  await render();
  await waitFor(() => !!getSelect());
}
function button(key: string) {
  const result = h.buttons.get("proof." + key);
  expect(result).toBeDefined();
  return result!;
}
async function choose() {
  const select = getSelect();
  const options = Array.from(select.getElementsByTagName("option")).filter((o) => !!o.value);
  expect(options).toHaveLength(1);
  // Dispatch a native change through the root's delegated React listener.
  select.value = options[0].value;
  const event = new Event("change", { bubbles: true });
  Object.defineProperty(event, "target", { value: select });
  await act(async () => {
    dispatchChange(event);
  });
  await waitFor(() => !button("link").disabled);
}
async function click(action: ButtonAction) {
  expect(action.disabled).toBe(false);
  await act(async () => {
    action.click();
  });
}
it.each([false, true])(
  "links only the confirmed import by identity and exact digest, keys reordered = %s",
  async (reordered) => {
    await mount();
    expect(h.list.mock.calls[0][0].data).toEqual({ expectedOwnerId: owner, projectId, page: 0 });
    expect(button("link").disabled).toBe(true);
    await choose();
    if (reordered) {
      const { id, dateRange, ...rest } = saved();
      updateImports([{ ...rest, dateRange: { end: dateRange!.end, start: dateRange!.start }, id }]);
      await render();
    }
    expect(h.link).not.toHaveBeenCalled();
    await click(button("link"));
    await waitFor(() => h.link.mock.calls.length === 1);
    expect(h.link.mock.calls[0][0].data).toEqual({
      expectedOwnerId: owner,
      projectId,
      id: item.id,
      importId: saved().id,
      expectedImportHash: await observationImportHash(saved()),
    });
  },
);
it("requires a fresh choice when the same saved import ID gets new metrics", async () => {
  await mount();
  await choose();
  updateImports([saved(9)]);
  await render();
  expect(button("link").disabled).toBe(true);
  expect(h.link).not.toHaveBeenCalled();
  await choose();
  await click(button("link"));
  await waitFor(() => h.link.mock.calls.length === 1);
  expect(h.link.mock.calls[0][0].data.expectedImportHash).toBe(
    await observationImportHash(saved(9)),
  );
});
it("does not offer or link two saved imports with the same ID", async () => {
  updateImports([saved(), saved(3)]);
  await mount();
  expect(button("link").disabled).toBe(true);
  expect(
    Array.from(getSelect().getElementsByTagName("option")).filter((o) => !!o.value),
  ).toHaveLength(0);
  expect(h.link).not.toHaveBeenCalled();
});
it("refuses an optimistic local edit when the saved copy still has the previous metrics", async () => {
  updateImports([saved(9)], false);
  await mount();
  await choose();
  await act(async () => {
    await button("link").click();
  });
  expect(h.link).not.toHaveBeenCalled();
  expect(container.textContent).toContain("proof.actionFailed");
});
it.each(["saved copy", "local edit", "duplicate", "epoch", "project revision", "session"])(
  "revalidates the %s before sending a link after hashing",
  async (mode) => {
    await mount();
    await choose();
    await act(async () => {
      const pending = button("link").click();
      // The digest yields to the event loop. Replace just one dependency before dispatch.
      if (mode === "saved copy") h.confirmed = { id: projectId, gscLite: { imports: [saved(9)] } };
      if (mode === "local edit") updateImports([saved(9)], false);
      if (mode === "duplicate") updateImports([saved(), saved()]);
      if (mode === "epoch") h.epoch++;
      if (mode === "project revision") h.revision += 2;
      if (mode === "session") h.current = false;
      await pending;
    });
    expect(h.link).not.toHaveBeenCalled();
    expect(h.list).toHaveBeenCalledTimes(1);
  },
);
it.each(["revoked", "expired", "not hydrated", "owner mismatch", "wrong project", "anonymous"])(
  "does not read evidence or offer controls when %s",
  async (mode) => {
    if (mode === "revoked") h.current = false;
    if (mode === "expired") h.session.expires_at = 1;
    if (mode === "not hydrated") h.state.hydrated = false;
    if (mode === "owner mismatch") h.state.userId = other;
    if (mode === "wrong project") h.state.activeProjectId = "unrelated";
    if (mode === "anonymous") h.session.user.is_anonymous = true;
    await render();
    expect(h.list).not.toHaveBeenCalled();
    expect(h.snapshot).not.toHaveBeenCalled();
    expect(h.link).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain("proof.title");
  },
);
it.each(["owner", "epoch", "project revision", "revoked", "expired", "unhydrated"])(
  "discards a late saved snapshot after the %s changed",
  async (mode) => {
    let resolve!: (data: unknown) => void;
    h.snapshot.mockImplementation(
      () =>
        new Promise((r) => {
          resolve = r;
        }),
    );
    await mount();
    await click(button("snapshot"));
    expect(h.snapshot.mock.calls[0][0].data).toEqual({
      expectedOwnerId: owner,
      projectId,
      id: item.id,
    });
    if (mode === "owner") login(other);
    if (mode === "epoch") h.epoch++;
    if (mode === "project revision") h.revision += 2;
    if (mode === "revoked") h.current = false;
    if (mode === "expired") h.session.expires_at = 1;
    if (mode === "unhydrated") h.state.hydrated = false;
    if (mode !== "revoked") await render();
    await act(async () => {
      resolve({ markdown: "Old session text" });
    });
    expect(container.textContent).not.toContain("Old session text");
    expect(h.link).not.toHaveBeenCalled();
  },
);
it("shows a requested snapshot while the original owner session is still valid", async () => {
  await mount();
  expect(h.snapshot).not.toHaveBeenCalled();
  await click(button("snapshot"));
  await waitFor(() => !!container.textContent?.includes("Synthetic approved text"));
});
