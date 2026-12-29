import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, createElement, useLayoutEffect } from "react";
import type { Root } from "react-dom/client";
import { DOMImplementation } from "@xmldom/xmldom";
import { useAuditAllowance, auditState } from "@/lib/use-audit-allowance";
import { AuditAllowanceNotice } from "./AuditAllowance";

type Session = { user: { id: string; is_anonymous?: boolean }; expires_at: number };
type Workspace = { userId: string; hydrated: boolean; epoch: number };
const h = vi.hoisted(() => ({
  read: vi.fn(),
  current: true,
  loading: false,
  user: null as Session["user"] | null,
  session: null as Session | null,
  workspace: { userId: "", hydrated: false, epoch: 0 } as Workspace,
}));
vi.mock("@/lib/audit-allowance.functions", () => ({ getAuditAllowanceFn: h.read }));
vi.mock("@/i18n", () => ({ useAppLanguage: () => "en" }));
vi.mock("@/lib/store", () => ({
  getWorkspaceSaveContext: () => ({ ...h.workspace }),
  useStore: (select: (state: Workspace) => unknown) => select(h.workspace),
}));
vi.mock("@/lib/auth", () => {
  const isCurrentSession = () => h.current;
  return {
    useAuth: () => ({ user: h.user, session: h.session, loading: h.loading, isCurrentSession }),
  };
});
const owner = "00000000-0000-4000-8000-000000000001";
const other = "00000000-0000-4000-8000-000000000002";
const start = Date.parse("2030-12-01T00:00:00Z");
const january = Date.parse("2031-01-01T00:00:00Z");
const expiry = Date.parse("2031-02-01T00:00:00Z") / 1000;
const available = {
  status: "verified",
  usagePeriod: "2030-12",
  cap: 11,
  used: 4,
  remaining: 7,
  enforced: true,
};
const exhausted = { ...available, used: 11, remaining: 0 };
type Deferred = {
  signal: AbortSignal;
  resolve: (data: unknown) => void;
  reject: (error: Error) => void;
};
let requests: Deferred[];
let root: Root;
let container: HTMLElement;
let view: ReturnType<typeof useAuditAllowance>;
function Probe({ running }: { running: boolean }) {
  const value = useAuditAllowance(true, running);
  useLayoutEffect(() => {
    view = value;
  });
  return createElement(AuditAllowanceNotice, { snapshot: value.snapshot, refresh: value.refresh });
}
function login(id = owner) {
  h.user = { id };
  h.session = { user: h.user, expires_at: expiry };
  h.workspace = { userId: id, hydrated: true, epoch: h.workspace.epoch + 1 };
}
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
      addEventListener: () => {},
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
  vi.setSystemTime(start);
  offlineDom();
  vi.stubGlobal(
    "fetch",
    vi.fn(() => {
      throw Error("Offline only");
    }),
  );
  h.current = true;
  h.loading = false;
  login();
  requests = [];
  // Deliberately allow an aborted request to settle, modelling a late response.
  h.read.mockReset().mockImplementation(
    ({ signal }: { signal: AbortSignal }) =>
      new Promise((resolve, reject) => {
        requests.push({ signal, resolve, reject });
      }),
  );
  const { createRoot } = await import("react-dom/client");
  root = createRoot(container);
});
afterEach(async () => {
  if (root) await act(async () => root.unmount());
  expect(fetch).not.toHaveBeenCalled();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function render(running = false) {
  await act(async () => root.render(createElement(Probe, { running })));
}
async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}
async function settle(index = 0, value: unknown = available) {
  await act(async () => {
    requests[index].resolve(value);
  });
}
function noBalance() {
  expect(view.snapshot.status).not.toBe("verified");
  expect(container.textContent).not.toContain("of 11 left");
  expect(view.disabled).toBe(true);
}
function expectState(state: ReturnType<typeof auditState>, disabled: boolean) {
  expect(auditState(view.snapshot)).toBe(state);
  expect(view.disabled).toBe(disabled);
}

it.each([
  "loading",
  "signed out",
  "anonymous",
  "no session",
  "user mismatch",
  "workspace mismatch",
  "unhydrated",
  "expired",
  "retired",
])("does not fetch or enable the action while %s", async (mode) => {
  switch (mode) {
    case "loading":
      h.loading = true;
      break;
    case "anonymous":
      h.user!.is_anonymous = true;
      break;
    case "signed out":
      h.user = null;
      break;
    case "no session":
      h.session = null;
      break;
    case "user mismatch":
      h.user = { id: other };
      break;
    case "workspace mismatch":
      h.workspace.userId = other;
      break;
    case "unhydrated":
      h.workspace.hydrated = false;
      break;
    case "expired":
      h.session!.expires_at = start / 1000;
      break;
    case "retired":
      h.current = false;
      break;
  }
  await render();
  noBalance();
  expect(h.read).not.toHaveBeenCalled();
});
it("begins with no session and loads only after workspace hydration matches sign-in", async () => {
  h.session = null;
  h.user = null;
  await render();
  noBalance();
  login();
  h.workspace.hydrated = false;
  await render();
  noBalance();
  expect(h.read).not.toHaveBeenCalled();
  h.workspace.hydrated = true;
  await render();
  expect(h.read).toHaveBeenCalledTimes(1);
  expect(h.read.mock.calls[0][0].data).toEqual({ expectedUserId: owner });
  expectState("checking", true);
  await settle();
  expectState("available", false);
  expect(container.textContent).toContain("7 of 11 left");
});
it("disables an enforced exhausted balance but allows the same advisory balance", async () => {
  await render();
  await settle(0, exhausted);
  expectState("exhausted", true);
  await act(async () => view.refresh());
  noBalance();
  await settle(1, { ...exhausted, enforced: false });
  expectState("advisory", false);
  expect(container.textContent).toContain("0 of 11 left");
  expect(h.read).toHaveBeenCalledTimes(2);
});
it("keeps an unavailable hint distinct from a denial and permits a manual refresh after failure", async () => {
  await render();
  await act(async () => {
    requests[0].reject(new Error("synthetic transport issue"));
  });
  expectState("unavailable", false);
  expect(container.textContent).not.toContain("synthetic transport issue");
  expect(h.read).toHaveBeenCalledTimes(1);
  await act(async () => view.refresh());
  expectState("checking", true);
  await settle(1);
  expectState("available", false);
  expect(h.read).toHaveBeenCalledTimes(2);
});
it("times out without retrying and rejects a late available balance after a manual refresh", async () => {
  await render();
  await advance(12000);
  expect(requests[0].signal.aborted).toBe(true);
  expectState("unavailable", false);
  expect(h.read).toHaveBeenCalledTimes(1);
  await act(async () => view.refresh());
  await settle(1, exhausted);
  await settle(0);
  expectState("exhausted", true);
  expect(h.read).toHaveBeenCalledTimes(2);
});
it("rechecks after an attempt without showing the previous allowance during the run", async () => {
  await render();
  await settle();
  await render(true);
  noBalance();
  expectState("running", true);
  expect(h.read).toHaveBeenCalledTimes(1);
  await render();
  expectState("checking", true);
  await settle(1, exhausted);
  expectState("exhausted", true);
});
it("ignores focus while hidden and rechecks the count on returning to the tab", async () => {
  await render();
  await settle();
  Object.assign(document, { hidden: true });
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
  });
  expect(h.read).toHaveBeenCalledTimes(1);
  Object.assign(document, { hidden: false });
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  noBalance();
  expect(h.read).toHaveBeenCalledTimes(2);
  await settle(1, exhausted);
  expectState("exhausted", true);
});
it("drops a prior owner's pending read even with the new owner's request already resolved", async () => {
  await render();
  login(other);
  await render();
  noBalance();
  expect(requests[0].signal.aborted).toBe(true);
  expect(h.read.mock.calls[1][0].data).toEqual({ expectedUserId: other });
  await settle(1, exhausted);
  await settle(0);
  expectState("exhausted", true);
  expect(container.textContent).not.toContain("7 of 11 left");
});
it("retires a visible balance and a pending read across same-user epoch changes", async () => {
  await render();
  await settle();
  h.workspace.epoch++;
  await render();
  noBalance();
  expect(h.read).toHaveBeenCalledTimes(2);
  h.workspace.epoch++;
  await render();
  expect(requests[1].signal.aborted).toBe(true);
  await settle(1);
  noBalance();
  await settle(2, exhausted);
  expectState("exhausted", true);
});
it("ignores a late response when the auth observer retires the session before a render", async () => {
  await render();
  h.current = false;
  await settle();
  noBalance();
  expect(h.read).toHaveBeenCalledTimes(1);
});
it("removes a confirmed balance at the session deadline without a focus event", async () => {
  h.session!.expires_at = start / 1000 + 5;
  await render();
  await settle();
  expectState("available", false);
  await advance(5000);
  noBalance();
  expect(h.read).toHaveBeenCalledTimes(1);
});
it("does not expose a late result when the session expires mid-read", async () => {
  h.session!.expires_at = start / 1000 + 3;
  await render();
  await advance(3000);
  await settle();
  noBalance();
  expect(h.read).toHaveBeenCalledTimes(1);
});
it("rechecks once at January 1 UTC after a full December beyond the browser timeout range", async () => {
  await render();
  await settle(0, exhausted);
  await advance(2_147_483_647);
  expectState("exhausted", true);
  await advance(january - Date.now() - 1);
  expect(h.read).toHaveBeenCalledTimes(1);
  expectState("exhausted", true);
  await advance(1);
  expect(h.read).toHaveBeenCalledTimes(2);
  expectState("checking", true);
  await settle(1, { ...available, usagePeriod: "2031-01" });
  expectState("available", false);
});
it("cancels the December read at the new year and ignores any later answer to it", async () => {
  vi.setSystemTime(january - 1000);
  await render();
  await advance(1000);
  expect(requests[0].signal.aborted).toBe(true);
  await settle(0);
  noBalance();
  await settle(1, { ...available, usagePeriod: "2031-01" });
  expectState("available", false);
});
