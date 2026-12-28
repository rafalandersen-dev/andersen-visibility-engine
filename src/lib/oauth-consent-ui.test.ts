import { createElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// Capture the effect cleanup and actual button handlers in a synthetic render.
// No browser session, connector or OAuth endpoint participates.
const h = vi.hoisted(() => ({
  req: "request",
  owner: "first",
  calls: new Map<string, () => Promise<void>>(),
  effect: null as null | (() => () => void),
  index: 0,
  shown: true,
  read: vi.fn(),
  approve: vi.fn(),
  deny: vi.fn(),
  assign: vi.fn(),
}));
vi.mock("react", async (original) => {
  const actual = await original<typeof import("react")>();
  return {
    ...actual,
    useEffect: (run: () => () => void) => {
      h.effect = run;
    },
    useState: (initial: unknown) => {
      const index = h.index++;
      const reviewed = { ok: true, clientName: "Example", reviewVersion: "v1", scopes: [] };
      return actual.useState(h.shown && index < 2 ? (index ? false : reviewed) : initial);
    },
  };
});
vi.mock("@tanstack/react-router", () => ({
  Link: "a",
  createFileRoute: () => (options: unknown) => ({ options, useSearch: () => ({ req: h.req }) }),
}));
vi.mock("@/lib/auth", () => ({
  useAuth: () => ({ user: h.owner ? { id: h.owner, email: h.owner + "@example.test" } : null }),
}));
vi.mock("@/i18n", () => ({ useT: () => (key: string) => key }));
vi.mock("@/components/AppShell", () => ({ AppShell: "div" }));
vi.mock("@/components/ClaudeConnectorCard", () => ({ ClaudeConnectorCard: "aside" }));
vi.mock("@/components/ui/button", () => ({
  Button: ({ children, onClick }: { children: ReactNode; onClick: () => Promise<void> }) => {
    const label = Array.isArray(children) ? children.at(-1) : children;
    h.calls.set(String(label), onClick);
    return createElement("button", {}, children);
  },
}));
vi.mock("@/lib/oauth.functions", () => ({
  getConsentRequestFn: h.read,
  approveOAuthConsentFn: h.approve,
  denyOAuthConsentFn: h.deny,
  getConnectedAppsFn: vi.fn(),
  revokeConnectedAppFn: vi.fn(),
}));
import { Route } from "@/routes/_authenticated/app.connect";
import { ConnectedAppsSection } from "@/components/ConnectedAppsSection";
const page = () => (Route.options.component as () => ReactElement | null)();
beforeEach(() => {
  vi.resetAllMocks();
  Object.assign(h, { req: "request", owner: "first", index: 0, effect: null, shown: true });
  h.calls.clear();
  h.read.mockResolvedValue({ ok: true });
  vi.stubGlobal("window", { location: { assign: h.assign } });
});
afterEach(() => vi.unstubAllGlobals());
it("isolates reviews by request and owner, and the revocation panel by owner", () => {
  const first = page()!.key;
  const panel = ConnectedAppsSection()!.key;
  h.req = "another";
  expect(page()!.key).not.toBe(first);
  h.req = "request";
  h.owner = "second";
  expect(page()!.key).not.toBe(first);
  expect(ConnectedAppsSection()!.key).not.toBe(panel);
  h.owner = "";
  expect(page()).toBeNull();
  expect(ConnectedAppsSection()).toBeNull();
});
it("offers no consent action before the current request has loaded", () => {
  h.shown = false;
  expect(renderToStaticMarkup(page())).toContain("connect.loading");
  expect(h.calls.size).toBe(0);
});
it.each(["allow", "cancel"])(
  "blocks double submit and discards late %s redirects",
  async (action) => {
    let finish!: (v: unknown) => void;
    const api = action === "allow" ? h.approve : h.deny;
    api.mockImplementation(
      () =>
        new Promise((r) => {
          finish = r;
        }),
    );
    expect(renderToStaticMarkup(page())).toContain("first@example.test");
    const cleanup = h.effect!();
    const data = { req: h.req, expectedOwnerId: h.owner };
    expect(h.read).toHaveBeenCalledWith({ data });
    const result = h.calls.get("connect." + action)!();
    await h.calls.get(action === "allow" ? "connect.cancel" : "connect.allow")!();
    expect(api).toHaveBeenCalledWith({ data: { ...data, reviewVersion: "v1" } });
    expect(h.approve.mock.calls.length + h.deny.mock.calls.length).toBe(1);
    cleanup();
    finish({ ok: true, redirectUrl: "https://client.example/late" });
    await result;
    expect(h.assign).not.toHaveBeenCalled();
  },
);
it("redirects once on current consent", async () => {
  h.approve.mockResolvedValue({ ok: true, redirectUrl: "https://client.example/current" });
  renderToStaticMarkup(page());
  const cleanup = h.effect!();
  await h.calls.get("connect.allow")!();
  expect(h.assign).toHaveBeenCalledWith("https://client.example/current");
  expect(h.assign).toHaveBeenCalledTimes(1);
  cleanup();
});
