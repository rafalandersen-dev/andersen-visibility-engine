import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, type FunctionComponent, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { translate } from "@/i18n/translate";
import { authStorageNoticeCopy } from "@/i18n/auth-screen";

// Render real public/authenticated layouts with the real generated lazy client
// and preview storage selection. Capture effects in Node, without a DOM renderer.
const h = vi.hoisted(() => ({
  effects: [] as (() => void | (() => void))[],
  slots: [] as unknown[],
  next: 0,
  createClient: vi.fn(),
  getSession: vi.fn(),
  unsubscribe: vi.fn(),
  readRole: vi.fn(),
  navigate: vi.fn(),
  hydrate: vi.fn(),
  reset: vi.fn(),
  search: {} as Record<string, string>,
}));
vi.mock("react", async (load) => ({
  ...(await load<typeof import("react")>()),
  useState(initial: unknown) {
    const index = h.next++;
    if (!(index in h.slots)) h.slots[index] = typeof initial === "function" ? initial() : initial;
    return [h.slots[index], (next: unknown) => (h.slots[index] = next)];
  },
  useEffect: (effect: () => void) => void h.effects.push(effect),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@supabase/supabase-js", () => ({ createClient: h.createClient }));
vi.mock("@/integrations/lovable", () => ({ lovable: {} }));
vi.mock("@/lib/auth-email.functions", () => ({
  signupWithBrandedEmailFn: vi.fn(),
  requestPasswordResetWithBrandedEmailFn: vi.fn(),
}));
vi.mock("@/lib/store", () => ({
  useStore: (select: (state: unknown) => unknown) =>
    select({ projects: [], userId: "stale", hydrated: true }),
  resetStore: h.reset,
  hydrateForUser: h.hydrate,
}));
vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: unknown) => ({ options, useSearch: () => h.search }),
  useNavigate: () => h.navigate,
  useRouterState: ({ select }: { select: (s: unknown) => unknown }) =>
    select({ location: { pathname: "/app", searchStr: "?tab=overview" } }),
  Outlet: () => "PRIVATE WORKSPACE",
  Link: ({ to, children }: { to: string; children: ReactNode }) =>
    createElement("a", { href: to }, children),
}));
function blockStorage() {
  vi.stubGlobal("localStorage", undefined);
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    get() {
      throw new DOMException("Synthetic privacy setting", "SecurityError");
    },
  });
}
beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  h.slots = [];
  h.search = {};
  h.effects = [];
  vi.stubEnv("VITE_SUPABASE_URL", "https://fixture.invalid");
  vi.stubEnv("VITE_SUPABASE_PUBLISHABLE_KEY", "fixture");
  vi.stubEnv("VITE_MILO_VISUAL_QA", "false");
  vi.stubGlobal("window", globalThis);
  vi.stubGlobal("location", { hostname: "fixture.invalid" });
  vi.stubGlobal("document", { referrer: "", title: "" });
  h.getSession.mockResolvedValue({ data: { session: null } });
  h.createClient.mockReturnValue({
    auth: {
      getSession: h.getSession,
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe: h.unsubscribe } } }),
    },
    from: h.readRole,
  });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});
async function mount(Page?: FunctionComponent) {
  const { AuthProvider, useAuth } = await import("./auth");
  function PublicPage() {
    const { loading, user, session, isOwner, roleLoaded, storageBlocked } = useAuth();
    return createElement(
      "main",
      null,
      "Public page",
      JSON.stringify([loading, user, session, isOwner, roleLoaded, storageBlocked]),
    );
  }
  const render = () => {
    h.next = 0;
    h.effects = [];
    return renderToStaticMarkup(
      createElement(AuthProvider, { children: createElement(Page ?? PublicPage) }),
    );
  };
  const initial = render();
  // Child effects commit before AuthProvider subscribes.
  const dispose = [...h.effects.slice(1), h.effects[0]].map((effect) => effect());
  await Promise.resolve();
  const result = render();
  dispose.forEach((cleanup) => cleanup?.());
  return { initial, result };
}
describe("browser auth startup", () => {
  it("keeps a public page mounted without session, roles or any client when storage is denied", async () => {
    blockStorage();
    const { initial, result } = await mount();
    expect(initial).toContain("Public page[true,null,null,false,false,null]");
    expect(result).toContain("Public page[false,null,null,false,false,true]");
    expect(h.createClient).not.toHaveBeenCalled();
    expect(h.getSession).not.toHaveBeenCalled();
    expect(h.readRole).not.toHaveBeenCalled();
  });
  it("keeps the existing signed-in observer and unsubscribes when storage works", async () => {
    vi.stubGlobal("localStorage", {});
    h.getSession.mockResolvedValue({ data: { session: { user: { id: "synthetic" } } } });
    const { result } = await mount();
    expect(result).toContain("synthetic");
    expect(h.getSession).toHaveBeenCalledOnce();
    expect(h.unsubscribe).toHaveBeenCalledOnce();
  });
  it("preserves a working preview broker even when local storage is denied", async () => {
    blockStorage();
    vi.stubGlobal("location", {
      hostname: "id-preview--00000000-0000-4000-8000-000000000001.lovable.app",
      ancestorOrigins: ["https://lovable.dev"],
    });
    vi.stubGlobal("parent", {});
    expect((await mount()).result).toContain("Public page[false,null,null,false,true,null]");
    expect(h.unsubscribe).toHaveBeenCalledOnce();
  });
  it.each([new Error("configuration"), new DOMException("unrelated", "SecurityError")])(
    "does not suppress unrelated client initialization failures (%s)",
    async (error) => {
      vi.stubGlobal("localStorage", {});
      h.createClient.mockImplementationOnce(() => {
        throw error;
      });
      await expect(mount()).rejects.toBe(error);
    },
  );
  it("does not hide errors raised after the real client is available", async () => {
    vi.stubGlobal("localStorage", {});
    const error = new DOMException("subscription failed", "SecurityError");
    h.createClient.mockReturnValueOnce({
      auth: {
        onAuthStateChange() {
          throw error;
        },
      },
    });
    await expect(mount()).rejects.toBe(error);
  });
  // Server-rendered controls must never promise an action before an anonymous
  // session is confirmed. Do not rely on styling or aria-disabled alone.
  const entries = [
    { mode: "register", inputs: 3, actions: 4, selects: 2 },
    { mode: "login", inputs: 2, actions: 5, selects: 1 },
    { mode: "reset", inputs: 1, actions: 2, selects: 2 },
  ];
  function checkControls(html: string, counts: (typeof entries)[number], locked: boolean) {
    for (const [tag, n] of [
      ["input", counts.inputs],
      ["button", counts.actions],
      ["select", counts.selects],
    ] as const) {
      const tags = html.match(new RegExp("<" + tag + "\\b[^>]*>", "g")) ?? [];
      expect(tags, tag).toHaveLength(n);
      for (const entry of tags) expect(/\sdisabled(?:=|\s|>)/.test(entry), tag).toBe(locked);
    }
    expect(html).toContain('href="/"');
    expect(html).toContain('type="submit"');
  }
  it.each(entries)("unlocks $mode only after anonymous startup", async (entry) => {
    vi.stubGlobal("localStorage", {});
    h.search = { mode: entry.mode, plan: "starter", market: "se" };
    const { Route } = await import("@/routes/auth");
    const { initial, result } = await mount(Route.options.component as FunctionComponent);
    checkControls(initial, entry, true);
    checkControls(result, entry, false);
    expect(h.navigate).not.toHaveBeenCalled();
  });
  it.each(entries)("locks $mode while the session check is pending", async (entry) => {
    vi.stubGlobal("localStorage", {});
    h.getSession.mockReturnValueOnce(new Promise(() => {}));
    h.search = { mode: entry.mode };
    const { Route } = await import("@/routes/auth");
    const { result } = await mount(Route.options.component as FunctionComponent);
    checkControls(result, entry, true);
    expect(h.navigate).not.toHaveBeenCalled();
  });
  it.each(entries)("keeps $mode locked for a returning session", async (entry) => {
    vi.stubGlobal("localStorage", {});
    h.getSession.mockResolvedValueOnce({ data: { session: { user: { id: "synthetic" } } } });
    h.search = { mode: entry.mode };
    const { Route } = await import("@/routes/auth");
    const { result } = await mount(Route.options.component as FunctionComponent);
    checkControls(result, entry, true);
    expect(h.unsubscribe).toHaveBeenCalledOnce();
  });
  it.each(["login", "register", "reset", "reset-password"])(
    "shows recovery guidance instead of accepting credentials on %s",
    async (mode) => {
      blockStorage();
      h.search = { mode };
      const route =
        mode === "reset-password"
          ? await import("@/routes/reset-password")
          : await import("@/routes/auth");
      const { result } = await mount(route.Route.options.component as FunctionComponent);
      expect(result).toContain('role="alert"');
      expect(result).toContain(authStorageNoticeCopy.en.message);
      expect(result).toContain(authStorageNoticeCopy.en.reload);
      expect(result).not.toMatch(/<form|<input/);
      expect(h.createClient).not.toHaveBeenCalled();
    },
  );
  it.each([
    ["signup", "register"],
    ["register", "register"],
    ["login", "login"],
    ["reset", "reset"],
  ] as const)(
    "accepts the %s link without losing its scanner reference",
    async (mode, canonical) => {
      vi.stubGlobal("localStorage", {});
      const { Route } = await import("@/routes/auth");
      const parser = Route.options.validateSearch as unknown as {
        parse: (value: unknown) => { mode?: string; source?: string; redirect?: string };
      };
      const redirect = "/app/onboarding?audit=" + "a".repeat(32);
      const parsed = parser.parse({ mode, source: "free-audit", redirect });
      expect(parsed).toEqual({ mode: canonical, source: "free-audit", redirect });
      expect(() => parser.parse({ mode: "unknown" })).toThrow();
      if (mode === "signup") {
        h.search = parsed;
        const { result } = await mount(Route.options.component as FunctionComponent);
        expect(result).toContain("<form");
        expect(result).toContain("Create your account");
      }
    },
  );
  it.each(["login", "reset-password"])("leaves working %s forms available", async (mode) => {
    vi.stubGlobal("localStorage", {});
    h.search = { mode };
    if (mode === "reset-password")
      h.getSession.mockResolvedValue({ data: { session: { user: { id: "synthetic" } } } });
    const route =
      mode === "reset-password"
        ? await import("@/routes/reset-password")
        : await import("@/routes/auth");
    const { result } = await mount(route.Route.options.component as FunctionComponent);
    expect(result).toContain("<form");
    expect(result).toContain('type="password"');
    expect(result).not.toContain(authStorageNoticeCopy.en.message);
    expect(h.unsubscribe).toHaveBeenCalledTimes(mode === "reset-password" ? 2 : 1);
  });
  it.each(["en", "pl", "sv", "da"] as const)(
    "shows localized recovery guidance in %s without reading storage",
    async (language) => {
      blockStorage();
      const { AuthStorageNotice } = await import("@/components/AuthStorageNotice");
      const result = renderToStaticMarkup(
        createElement(AuthStorageNotice, {
          language,
          chooseLanguage: vi.fn(),
          headingKey: "authScreen.signIn",
          t: (key: string) => translate(language, key),
        }),
      );
      expect(result).toContain(translate(language, "authScreen.signIn"));
      expect(result).toContain(authStorageNoticeCopy[language].message);
      expect(result).toContain(authStorageNoticeCopy[language].reload);
      if (language !== "en") expect(result).not.toContain(authStorageNoticeCopy.en.message);
    },
  );
  it("resets stale workspace state and redirects without hydration or any private output", async () => {
    blockStorage();
    const { Route } = await import("@/routes/_authenticated/route");
    const { initial, result } = await mount(Route.options.component as FunctionComponent);
    expect(initial + result).not.toContain("PRIVATE WORKSPACE");
    h.effects.slice(1).forEach((effect) => effect());
    expect(h.reset).toHaveBeenCalledOnce();
    expect(h.hydrate).not.toHaveBeenCalled();
    expect(h.navigate).toHaveBeenCalledExactlyOnceWith({
      to: "/auth",
      search: { redirect: "/app?tab=overview" },
      replace: true,
    });
  });
});
