import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, createElement, StrictMode } from "react";
import type { Root } from "react-dom/client";
import { DOMImplementation } from "@xmldom/xmldom";
import type { McpStatus, McpTokenMeta } from "@/lib/mcp.functions";
import { ClaudeConnectorCard } from "./ClaudeConnectorCard";

type User = { id: string; is_anonymous?: boolean };
type Session = { user: User; expires_at: number };
const h = vi.hoisted(() => ({
  read: vi.fn(),
  create: vi.fn(),
  revoke: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
  current: true,
  loading: false,
  user: null as User | null,
  session: null as Session | null,
  isCurrentSession: (): boolean => false,
}));
vi.mock("@/lib/mcp.functions", () => ({
  getMcpStatusFn: h.read,
  createMcpTokenFn: h.create,
  revokeMcpTokenFn: h.revoke,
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
vi.mock("@/components/ConnectedAppsSection", () => ({ ConnectedAppsSection: () => null }));
vi.mock("sonner", () => ({ toast: { success: h.success, error: h.error } }));

const owner = "00000000-0000-4000-8000-000000000001";
const other = "00000000-0000-4000-8000-000000000002";
const row: McpTokenMeta = {
  id: "00000000-0000-4000-8000-000000000010",
  label: "Synthetic desktop",
  createdAt: "2026-03-01T10:00:00Z",
  lastUsedAt: null,
};
const alternate = { ...row, id: "00000000-0000-4000-8000-000000000011", label: "Other device" };
const issued = { id: row.id, token: "SYNTHETIC_NON_SECRET_VALUE" };
const status = (...tokens: McpTokenMeta[]): McpStatus => ({
  endpoint: "https://milogrowth.com/api/mcp",
  toolNames: ["synthetic_tool"],
  tokens,
  oauthEnabled: true,
});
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
  h.read.mockReset().mockResolvedValue(status());
  h.create.mockReset().mockResolvedValue(issued);
  h.revoke.mockReset().mockResolvedValue({ success: true });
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
  const card = createElement(ClaudeConnectorCard);
  await act(async () => root.render(strict ? createElement(StrictMode, null, card) : card));
}
function button(name: "generate" | "revoke" | "refresh") {
  return Array.from(container.getElementsByTagName("button")).find((b) =>
    name === "refresh"
      ? b.hasAttribute("data-mcp-refresh")
      : b.getAttribute("aria-label") === "claude." + name ||
        b.textContent?.includes("claude." + name),
  );
}
async function click(name: "generate" | "revoke" | "refresh") {
  const target = button(name);
  expect(target, name).toBeDefined();
  expect(target!.hasAttribute("disabled")).toBe(false);
  const event = new Event("click", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "target", { value: target });
  await act(async () => {
    dispatchClick(event);
  });
}
function noReveal() {
  expect(container.textContent).not.toContain(issued.token);
  expect(container.textContent).not.toContain("claude.tokenOnce");
}
function noSuccess() {
  expect(h.success).not.toHaveBeenCalled();
  expect(container.textContent).not.toContain("claude.revoked");
}
it.each(["loading", "signed out", "no session", "mismatch", "expired", "retired", "anonymous"])(
  "never reads account data when authentication is unavailable (%s)",
  async (mode) => {
    if (mode === "loading") h.loading = true;
    if (mode === "signed out") h.user = null;
    if (mode === "no session") h.session = null;
    if (mode === "mismatch") h.user = { id: other };
    if (mode === "expired") h.session!.expires_at = 1;
    if (mode === "retired") h.current = false;
    if (mode === "anonymous") h.user!.is_anonymous = true;
    await mount();
    expect(h.read).not.toHaveBeenCalled();
    expect(h.create).not.toHaveBeenCalled();
    expect(h.revoke).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain("claude.noTokens");
    noReveal();
  },
);
it("distinguishes loading from an authenticated empty list", async () => {
  const pending = deferred<McpStatus>();
  h.read.mockReturnValueOnce(pending.promise);
  await mount();
  expect(h.read).toHaveBeenCalledTimes(1);
  expect(h.read.mock.calls[0][0].data).toEqual({ expectedOwnerId: owner });
  expect(container.textContent).not.toContain("claude.noTokens");
  await act(async () => {
    pending.resolve(status());
  });
  expect(container.textContent).toContain("claude.noTokens");
  expect(h.create).not.toHaveBeenCalled();
  expect(h.revoke).not.toHaveBeenCalled();
});
it("a failed read is not an empty list and an explicit retry can show confirmed tokens", async () => {
  h.read
    .mockRejectedValueOnce(Error("private synthetic detail"))
    .mockResolvedValueOnce(status(row));
  await mount();
  expect(container.textContent).not.toContain("private synthetic detail");
  expect(container.textContent).not.toContain("claude.noTokens");
  expect(container.textContent).not.toContain("claude.oauthEnabledStatus");
  await click("refresh");
  expect(h.read).toHaveBeenCalledTimes(2);
  expect(h.read.mock.calls[1][0].data).toEqual({ expectedOwnerId: owner });
  expect(container.textContent).toContain(row.label);
  expect(container.textContent).not.toContain("claude.noTokens");
});
it("confirms removal only after the new list omits the exact row", async () => {
  const refreshed = deferred<McpStatus>();
  h.read.mockResolvedValueOnce(status(row)).mockReturnValueOnce(refreshed.promise);
  await mount();
  await click("revoke");
  expect(h.revoke).toHaveBeenCalledTimes(1);
  expect(h.revoke.mock.calls[0][0].data).toEqual({ expectedOwnerId: owner, id: row.id });
  noSuccess();
  await act(async () => {
    refreshed.resolve(status(alternate));
  });
  expect(container.textContent).not.toContain(row.label);
  expect(container.textContent).toContain(alternate.label);
  expect(h.success).toHaveBeenCalledWith("claude.revoked");
});
it.each(["rejected", "false", "still present", "failed refresh"])(
  "does not claim revocation after %s",
  async (mode) => {
    h.read.mockResolvedValueOnce(status(row));
    if (mode === "rejected") h.revoke.mockRejectedValueOnce(Error("private synthetic detail"));
    if (mode === "false") h.revoke.mockResolvedValueOnce({ success: false });
    if (mode === "still present") h.read.mockResolvedValueOnce(status(row));
    if (mode === "failed refresh") h.read.mockRejectedValueOnce(Error("private synthetic detail"));
    await mount();
    await click("revoke");
    expect(h.revoke).toHaveBeenCalledTimes(1);
    expect(container.textContent).not.toContain("private synthetic detail");
    noSuccess();
    if (mode === "still present") expect(container.textContent).toContain(row.label);
    if (mode === "failed refresh") expect(container.textContent).not.toContain("claude.noTokens");
  },
);
it("reveals a newly issued value only after an exact reread and clears it when revocation begins", async () => {
  const refreshed = deferred<McpStatus>();
  const revoked = deferred<{ success: boolean }>();
  h.read.mockResolvedValueOnce(status()).mockReturnValueOnce(refreshed.promise);
  h.revoke.mockReturnValueOnce(revoked.promise);
  await mount();
  await click("generate");
  expect(h.create).toHaveBeenCalledTimes(1);
  expect(h.create.mock.calls[0][0].data.expectedOwnerId).toBe(owner);
  expect(h.read).toHaveBeenCalledTimes(2);
  noReveal();
  await act(async () => {
    refreshed.resolve(status(row));
  });
  expect(container.textContent).toContain(issued.token);
  const config = Array.from(container.getElementsByTagName("div")).find((el) =>
    el.hasAttribute("data-mcp-json"),
  );
  expect(config?.textContent).toContain("${MILO_MCP_TOKEN}");
  expect(config?.textContent).not.toContain(issued.token);
  await click("revoke");
  noReveal();
  noSuccess();
  await act(async () => {
    revoked.resolve({ success: true });
  });
  noReveal();
  expect(h.success).toHaveBeenCalledWith("claude.revoked");
});
it.each(["missing", "different id", "failed read"])(
  "conceals the issued value when the confirmation is %s",
  async (mode) => {
    h.read.mockResolvedValueOnce(status());
    if (mode === "failed read") h.read.mockRejectedValueOnce(Error("private synthetic detail"));
    else
      h.read.mockResolvedValueOnce(
        mode === "missing" ? status() : status({ ...alternate, label: row.label }),
      );
    await mount();
    await click("generate");
    expect(h.create).toHaveBeenCalledTimes(1);
    expect(h.read).toHaveBeenCalledTimes(2);
    noReveal();
    expect(container.textContent).not.toContain("private synthetic detail");
  },
);
it("does not restore a displayed value across owner A to B to A", async () => {
  h.read
    .mockResolvedValueOnce(status())
    .mockResolvedValueOnce(status(row))
    .mockResolvedValueOnce(status(alternate))
    .mockResolvedValueOnce(status(row));
  await mount();
  await click("generate");
  expect(container.textContent).toContain(issued.token);
  login(other);
  await mount();
  noReveal();
  expect(container.textContent).not.toContain(row.label);
  expect(container.textContent).toContain(alternate.label);
  login();
  await mount();
  noReveal();
  expect(container.textContent).toContain(row.label);
  expect(h.read.mock.calls.map(([r]) => r.data.expectedOwnerId)).toEqual([
    owner,
    owner,
    other,
    owner,
  ]);
});
it("ignores a late account list after switching away and back to the same owner", async () => {
  const stale = deferred<McpStatus>();
  h.read
    .mockReturnValueOnce(stale.promise)
    .mockResolvedValueOnce(status(alternate))
    .mockResolvedValueOnce(status());
  await mount();
  login(other);
  await mount();
  login();
  await mount();
  await act(async () => {
    stale.resolve(status(row));
  });
  expect(container.textContent).not.toContain(row.label);
  expect(container.textContent).not.toContain(alternate.label);
  expect(container.textContent).toContain("claude.noTokens");
});
it("discards confirmation received after invisible session retirement", async () => {
  const refreshed = deferred<McpStatus>();
  h.read.mockResolvedValueOnce(status()).mockReturnValueOnce(refreshed.promise);
  await mount();
  await click("generate");
  h.current = false;
  await act(async () => {
    refreshed.resolve(status(row));
  });
  noReveal();
  expect(container.textContent).not.toContain(row.label);
});
it("does not show an old pending create after a login switch", async () => {
  const created = deferred<typeof issued>();
  h.create.mockReturnValueOnce(created.promise);
  h.read.mockResolvedValueOnce(status()).mockResolvedValueOnce(status(alternate));
  await mount();
  await click("generate");
  login(other);
  await mount();
  await act(async () => {
    created.resolve(issued);
  });
  noReveal();
  expect(container.textContent).toContain(alternate.label);
  expect(h.read).toHaveBeenCalledTimes(2);
});
it("does not report success for a pending revoke after an owner switch", async () => {
  const removed = deferred<{ success: boolean }>();
  h.read.mockResolvedValueOnce(status(row)).mockResolvedValueOnce(status(alternate));
  h.revoke.mockReturnValueOnce(removed.promise);
  await mount();
  await click("revoke");
  login(other);
  await mount();
  await act(async () => {
    removed.resolve({ success: true });
  });
  noSuccess();
  expect(container.textContent).toContain(alternate.label);
  expect(h.read).toHaveBeenCalledTimes(2);
});
it("can read and generate exactly once per click under Strict Mode", async () => {
  h.read.mockResolvedValue(status());
  await mount(true);
  expect(container.textContent).toContain("claude.noTokens");
  h.read.mockResolvedValue(status(row));
  await click("generate");
  expect(h.create).toHaveBeenCalledTimes(1);
  expect(container.textContent).toContain(issued.token);
});
it.each(["visible", "creating"])(
  "clears the %s issuance at expiry without needing a new user event",
  async (mode) => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(new Date("2031-02-07T08:00:00Z"));
    h.session!.expires_at = Date.now() / 1000 + 5;
    const pending = deferred<typeof issued>();
    if (mode === "creating") h.create.mockReturnValueOnce(pending.promise);
    h.read.mockResolvedValueOnce(status()).mockResolvedValueOnce(status(row));
    await mount();
    await click("generate");
    if (mode === "visible") expect(container.textContent).toContain(issued.token);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    noReveal();
    if (mode === "creating") {
      await act(async () => {
        pending.resolve(issued);
      });
      noReveal();
      expect(h.read).toHaveBeenCalledTimes(1);
    }
    expect(container.textContent).not.toContain(row.label);
  },
);

it("keeps a second create disabled until the single display is dismissed", async () => {
  h.read.mockResolvedValueOnce(status()).mockResolvedValueOnce(status(row));
  await mount();
  await click("generate");
  expect(button("generate")?.hasAttribute("disabled")).toBe(true);
  expect(h.create).toHaveBeenCalledTimes(1);
});
it("withholds the panel for an invalid expiry", async () => {
  h.session!.expires_at = NaN;
  await mount();
  expect(h.read).not.toHaveBeenCalled();
  noReveal();
});
it("clears a value on a batched login to the same user with the same expiry", async () => {
  h.read
    .mockResolvedValueOnce(status())
    .mockResolvedValueOnce(status(row))
    .mockResolvedValueOnce(status(alternate));
  await mount();
  await click("generate");
  expect(container.textContent).toContain(issued.token);
  const expiry = h.session!.expires_at;
  login();
  h.session!.expires_at = expiry;
  await mount();
  noReveal();
  expect(container.textContent).toContain(alternate.label);
});
