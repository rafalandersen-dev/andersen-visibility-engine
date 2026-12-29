import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, createElement, StrictMode, type ReactNode, type ButtonHTMLAttributes } from "react";
import type { Root } from "react-dom/client";
import { DOMImplementation } from "@xmldom/xmldom";
import type { ConnectedAppView } from "@/lib/oauth.functions";
import { ConnectedAppsSection } from "./ConnectedAppsSection";

type User = { id: string; is_anonymous?: boolean };
type Session = { user: User; expires_at: number };
const h = vi.hoisted(() => ({
  read: vi.fn(),
  revoke: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
  current: true,
  loading: false,
  user: null as User | null,
  session: null as Session | null,
  isCurrentSession: (): boolean => false,
}));
vi.mock("@/lib/oauth.functions", () => ({
  getConnectedAppsFn: h.read,
  revokeConnectedAppFn: h.revoke,
}));
vi.mock("@/i18n", () => {
  const translate = (key: string) => key;
  return { useAppLanguage: () => "en", useT: () => translate };
});
vi.mock("@/lib/auth", () => ({
  useAuth: () => ({
    user: h.user,
    session: h.session,
    loading: h.loading,
    isCurrentSession: h.isCurrentSession,
  }),
}));
// Render the dialog controls inline. The real confirmation handler is the
// only path from this test to the mocked revocation transport.
vi.mock("@/components/ui/alert-dialog", () => {
  const shell = ({ children }: { children: ReactNode }) => children;
  return {
    AlertDialog: shell,
    AlertDialogTrigger: shell,
    AlertDialogContent: shell,
    AlertDialogTitle: shell,
    AlertDialogDescription: shell,
    AlertDialogHeader: shell,
    AlertDialogFooter: shell,
    AlertDialogCancel: shell,
    AlertDialogAction: ({ children, onClick, disabled }: ButtonHTMLAttributes<HTMLButtonElement>) =>
      createElement(
        "button",
        { type: "button", "data-confirm-app": "", onClick, disabled },
        children,
      ),
  };
});
vi.mock("sonner", () => ({ toast: { success: h.success, error: h.error } }));

const owner = "00000000-0000-4000-8000-000000000001";
const other = "00000000-0000-4000-8000-000000000002";

const clientId = "00000000-0000-4000-8000-000000000011";
const name = "Synthetic shared app";
function app(
  status: ConnectedAppView["status"] = "active",
  activeTokenCount = 1,
  renewableTokenCount = 1,
): ConnectedAppView {
  return {
    clientId,
    clientName: name,
    status,
    scopes: [{ scope: "projects.read", label: "Read example projects" }],
    grantedAt: "2026-02-01T10:00:00Z",
    activeTokenCount,
    renewableTokenCount,
    latestTokenCreatedAt: "2026-02-01T10:00:00Z",
    latestTokenExpiresAt: activeTokenCount ? "2031-02-01T10:00:00Z" : null,
    latestRefreshExpiresAt: renewableTokenCount ? "2031-03-01T10:00:00Z" : null,
    latestTokenLastUsedAt: null,
  };
}
const another = {
  ...app(),
  clientId: "00000000-0000-4000-8000-000000000012",
  clientName: "Other app",
};
const revoked = app("revoked", 0, 0);
const list = (...apps: ConnectedAppView[]) => ({ apps });
function deferred<T>() {
  let resolve!: (data: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}
function login(id = owner) {
  h.user = { id };
  h.session = { user: h.user, expires_at: Math.floor(Date.now() / 1000) + 3600 };
  const started = h.session;
  h.isCurrentSession = () => h.current && h.session === started;
}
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
  h.current = true;
  h.loading = false;
  login();
  h.read.mockReset().mockResolvedValue(list(app()));
  h.revoke.mockReset().mockResolvedValue({ ok: true });
  h.success.mockReset();
  h.error.mockReset();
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
async function mount(strict = false) {
  const card = createElement(ConnectedAppsSection);
  await act(async () => root.render(strict ? createElement(StrictMode, null, card) : card));
}

function marked(attribute: string, scope: Element = container) {
  return Array.from(scope.getElementsByTagName("*")).filter((e) => e.hasAttribute(attribute));
}
function warnings() {
  return marked("role")
    .filter((el) => el.getAttribute("role") === "alert")
    .map((el) => el.textContent)
    .join(" ");
}
async function click(attribute = "data-confirm-app", client?: string) {
  const scope = client
    ? Array.from(container.getElementsByTagName("li")).find((el) =>
        el.textContent?.includes(client),
      )
    : container;
  expect(scope).toBeDefined();
  const buttons = marked(attribute, scope);
  expect(buttons).toHaveLength(1);
  const target = buttons[0];
  expect(target.hasAttribute("disabled")).toBe(false);
  const event = new Event("click", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "target", { value: target });
  await act(async () => {
    dispatchClick(event);
  });
}
it.each(["loading", "anonymous", "expired", "mismatch", "retired"])(
  "withholds the list and actions when the session is %s",
  async (mode) => {
    if (mode === "loading") h.loading = true;
    if (mode === "anonymous") h.user!.is_anonymous = true;
    if (mode === "expired") h.session!.expires_at = 1;
    if (mode === "mismatch") h.user = { id: other };
    if (mode === "retired") h.current = false;
    await mount();
    expect(h.read).not.toHaveBeenCalled();
    expect(marked("data-confirm-app")).toHaveLength(0);
    expect(h.revoke).not.toHaveBeenCalled();
  },
);
it("retries an unavailable list without revoking anything", async () => {
  h.read.mockRejectedValueOnce(Error("private fixture detail"));
  await mount();
  expect(container.textContent).not.toContain("private fixture detail");
  expect(marked("data-confirm-app")).toHaveLength(0);
  await click("data-app-refresh");
  expect(h.read.mock.calls.map(([r]) => r.data)).toEqual([
    { expectedOwnerId: owner },
    { expectedOwnerId: owner },
  ]);
  expect(container.textContent).toContain(name);
  expect(h.revoke).not.toHaveBeenCalled();
});
it("marks renewable-only access as revocable without claiming a live access token", async () => {
  h.read.mockResolvedValue(list(app("active", 0, 1)));
  await mount(true);
  expect(container.textContent).toContain(name);
  expect(marked("data-renewable-only")).toHaveLength(1);
  expect(marked("data-confirm-app")).toHaveLength(1);
  expect(h.revoke).not.toHaveBeenCalled();
});
it("waits for the matching revoked grant with zero live and renewable tokens before confirming", async () => {
  const refreshed = deferred<ReturnType<typeof list>>();
  h.read.mockResolvedValueOnce(list(app())).mockReturnValueOnce(refreshed.promise);
  await mount();
  expect(marked("data-renewable-only")).toHaveLength(0);
  expect(h.revoke).not.toHaveBeenCalled();
  await click();
  expect(h.revoke).toHaveBeenCalledTimes(1);
  expect(h.revoke.mock.calls[0][0].data).toEqual({ expectedOwnerId: owner, clientId });
  expect(h.read).toHaveBeenCalledTimes(2);
  expect(h.read.mock.calls[1][0].data).toEqual({ expectedOwnerId: owner });
  expect(h.success).not.toHaveBeenCalled();
  await act(async () => {
    refreshed.resolve(list(another, revoked));
  });
  expect(h.success).toHaveBeenCalledExactlyOnceWith("claude.apps.revoked");
  expect(container.textContent).toContain(another.clientName);
  expect(container.textContent).toContain("claude.apps.status.revoked");
});
it.each([
  ["active", list(app())],
  ["renewable only", list(app("active", 0, 1))],
  ["expired", list(app("expired", 0, 0))],
  ["missing", list()],
  ["another revoked app", list({ ...revoked, clientId: another.clientId })],
  ["revoked with a live token", list(app("revoked", 1, 0))],
  ["revoked with a renewable token", list(app("revoked", 0, 1))],
] as const)("never reports success for a refreshed result showing %s", async (_, result) => {
  h.read.mockResolvedValueOnce(list(app())).mockResolvedValueOnce(result);
  await mount();
  await click();
  expect(h.revoke).toHaveBeenCalledTimes(1);
  expect(h.read).toHaveBeenCalledTimes(2);
  expect(h.success).not.toHaveBeenCalled();
});
it.each(["false", "rejected"])(
  "a %s revocation result cannot be turned into a successful notification",
  async (mode) => {
    h.read.mockResolvedValueOnce(list(app())).mockResolvedValueOnce(list(revoked));
    if (mode === "false") h.revoke.mockResolvedValueOnce({ ok: false });
    else h.revoke.mockRejectedValueOnce(Error("private fixture detail"));
    await mount();
    await click();
    expect(h.revoke).toHaveBeenCalledTimes(1);
    expect(h.success).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain("private fixture detail");
  },
);
it("hides stale grants after a confirmation read fails, then retries only the list", async () => {
  h.read
    .mockResolvedValueOnce(list(app()))
    .mockRejectedValueOnce(Error("private fixture detail"))
    .mockResolvedValueOnce(list(another));
  await mount();
  expect(container.textContent).toContain(name);
  await click();
  expect(h.success).not.toHaveBeenCalled();
  expect(container.textContent).not.toContain(name);
  expect(container.textContent).not.toContain("private fixture detail");
  expect(marked("data-confirm-app")).toHaveLength(0);
  await click("data-app-refresh");
  expect(container.textContent).toContain(another.clientName);
  expect(h.read).toHaveBeenCalledTimes(3);
  expect(h.revoke).toHaveBeenCalledTimes(1);
  expect(h.success).not.toHaveBeenCalled();
});
it("ignores an earlier read across an owner switch and return", async () => {
  const old = deferred<ReturnType<typeof list>>();
  h.read
    .mockReturnValueOnce(old.promise)
    .mockResolvedValueOnce(list(another))
    .mockResolvedValueOnce(list());
  await mount();
  login(other);
  await mount();
  expect(container.textContent).toContain(another.clientName);
  login();
  await mount();
  await act(async () => {
    old.resolve(list(app()));
  });
  expect(container.textContent).not.toContain(name);
  expect(container.textContent).not.toContain(another.clientName);
  expect(h.read.mock.calls.map(([r]) => r.data.expectedOwnerId)).toEqual([owner, other, owner]);
});
it("does not refresh or report a pending removal on the replacement owner's behalf", async () => {
  const response = deferred<{ ok: boolean }>();
  h.read.mockResolvedValueOnce(list(app())).mockResolvedValueOnce(list(another));
  h.revoke.mockReturnValueOnce(response.promise);
  await mount();
  await click();
  login(other);
  await mount();
  await act(async () => {
    response.resolve({ ok: true });
  });
  expect(h.read).toHaveBeenCalledTimes(2);
  expect(h.success).not.toHaveBeenCalled();
  expect(container.textContent).not.toContain(name);
  expect(container.textContent).toContain(another.clientName);
});
it("rejects a late confirmation after the current session is retired", async () => {
  const refreshed = deferred<ReturnType<typeof list>>();
  h.read.mockResolvedValueOnce(list(app())).mockReturnValueOnce(refreshed.promise);
  await mount();
  await click();
  h.current = false;
  await act(async () => {
    refreshed.resolve(list(revoked));
  });
  expect(h.success).not.toHaveBeenCalled();
  expect(container.textContent).not.toContain("claude.apps.status.revoked");
});
it("clears an acknowledged warning only when a later read confirms that same disconnected client", async () => {
  h.read
    .mockResolvedValueOnce(list(app()))
    .mockRejectedValueOnce(Error("confirmation unavailable"))
    .mockResolvedValueOnce(list({ ...revoked, clientId: another.clientId }))
    .mockResolvedValueOnce(list(app("active", 0, 1)))
    .mockResolvedValueOnce(list(revoked));
  await mount();
  await click();
  expect(warnings()).toContain(clientId);
  await click("data-app-refresh");
  expect(warnings()).toContain(clientId);
  await click("data-app-refresh");
  expect(warnings()).toContain(clientId);
  await click("data-app-refresh");
  expect(warnings()).toBe("");
  expect(marked("data-confirm-app")).toHaveLength(0);
  expect(h.read).toHaveBeenCalledTimes(5);
  expect(h.revoke).toHaveBeenCalledTimes(1);
  expect(h.success).not.toHaveBeenCalled();
});
it.each(["rejected", "false"])(
  "keeps an unresolved warning for a %s mutation even if a later read shows no active credentials",
  async (mode) => {
    h.read.mockResolvedValueOnce(list(app())).mockResolvedValueOnce(list(revoked));
    if (mode === "rejected") h.revoke.mockRejectedValueOnce(Error("no receipt"));
    else h.revoke.mockResolvedValueOnce({ ok: false });
    await mount();
    await click();
    await click("data-app-refresh");
    expect(warnings()).toContain(clientId);
    expect(marked("data-confirm-app")).toHaveLength(1);
    expect(container.textContent).not.toContain("claude.apps.status.revoked");
    expect(h.revoke).toHaveBeenCalledTimes(1);
    expect(h.success).not.toHaveBeenCalled();
  },
);
it("tracks two unresolved grants independently and clears only the one with a verified receipt", async () => {
  const removedOther = { ...revoked, clientId: another.clientId, clientName: another.clientName };
  h.read
    .mockResolvedValueOnce(list(app(), another))
    .mockResolvedValueOnce(list(revoked, another))
    .mockRejectedValueOnce(Error("confirmation unavailable"))
    .mockResolvedValueOnce(list(removedOther, revoked));
  h.revoke.mockRejectedValueOnce(Error("missing receipt")).mockResolvedValueOnce({ ok: true });
  await mount();
  await click("data-confirm-app", clientId);
  await click("data-app-refresh");
  expect(warnings()).toContain(clientId);
  expect(warnings()).not.toContain(another.clientId);
  await click("data-confirm-app", another.clientId);
  expect(warnings()).toContain(clientId);
  expect(warnings()).toContain(another.clientId);
  await click("data-app-refresh");
  expect(warnings()).toContain(clientId);
  expect(warnings()).not.toContain(another.clientId);
  expect(marked("data-confirm-app")).toHaveLength(1);
  expect(h.revoke.mock.calls.map(([r]) => r.data.clientId)).toEqual([clientId, another.clientId]);
  expect(h.success).not.toHaveBeenCalled();
});
it("keeps the first warning when a second app is revoked successfully", async () => {
  h.read
    .mockResolvedValueOnce(list(app(), another))
    .mockResolvedValueOnce(list(revoked, another))
    .mockResolvedValueOnce(
      list(revoked, { ...revoked, clientId: another.clientId, clientName: another.clientName }),
    );
  h.revoke.mockRejectedValueOnce(Error("missing receipt"));
  await mount();
  await click("data-confirm-app", clientId);
  await click("data-app-refresh");
  await click("data-confirm-app", another.clientId);
  expect(warnings()).toContain(clientId);
  expect(warnings()).not.toContain(another.clientId);
  expect(h.success).toHaveBeenCalledExactlyOnceWith("claude.apps.revoked");
  expect(h.revoke.mock.calls.map(([r]) => r.data.clientId)).toEqual([clientId, another.clientId]);
});
it("removes account details and confirmation controls at the exact session expiry without a user event", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(new Date("2030-07-01T10:00:00Z"));
  h.session!.expires_at = Date.now() / 1000 + 5;
  await mount();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(4999);
  });
  expect(container.textContent).toContain(name);
  expect(marked("data-confirm-app")).toHaveLength(1);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1);
  });
  expect(container.textContent).not.toContain(name);
  expect(container.textContent).not.toContain(clientId);
  expect(marked("data-confirm-app")).toHaveLength(0);
  expect(h.read).toHaveBeenCalledTimes(1);
  expect(h.revoke).not.toHaveBeenCalled();
});
