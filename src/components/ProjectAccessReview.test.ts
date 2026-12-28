import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { projectAccessReviewCopy as copy } from "@/i18n/project-access-review";
import { ProjectAccessReview, type ProjectAccessReviewProps } from "./ProjectAccessReview";

// Exercise actual decision handlers and their lifecycle without a browser session or OAuth calls.
const h = vi.hoisted(() => ({
  effect: null as null | (() => () => void),
  phases: [] as string[],
  actions: new Map<string, () => Promise<void>>(),
}));
vi.mock("react", async (original) => {
  const react = await original<typeof import("react")>();
  return {
    ...react,
    useLayoutEffect: (run: () => () => void) => {
      h.effect = run;
    },
    useState: (initial: unknown) => {
      const state = react.useState(initial);
      return initial === "ready" ? [state[0], (phase: string) => h.phases.push(phase)] : state;
    },
  };
});
vi.mock("./ui/button", async (original) => {
  const { Button } = await original<typeof import("./ui/button")>();
  return {
    Button: (props: ComponentProps<typeof Button>) => {
      h.actions.set(String(props.children), props.onClick as unknown as () => Promise<void>);
      return createElement(Button, props);
    },
  };
});

const now = Date.parse("2026-12-28T12:00:00Z");
const id = (n: number) => "aaaa0000-0000-4000-8000-" + String(n).padStart(12, "0");
const candidate = {
  handle: id(2),
  projectId: "garden-1",
  name: "Milo Garden",
  clientId: "milo_client_demo",
  scope: "milo.projects.read milo.content.read milo.authority.read offline_access",
  expiresAt: "2026-12-28T14:00:00+01:00",
  reviewUntil: "2026-12-28T12:10:00Z",
};
const onDecision = vi.fn<ProjectAccessReviewProps["onDecision"]>();
const props: ProjectAccessReviewProps = {
  candidate,
  expectedOwnerId: id(1),
  currentUserId: id(1),
  email: "owner@example.com",
  req: id(3),
  reviewVersion: "c".repeat(64),
  clientName: "Example App",
  locale: "en",
  onDecision,
};
const page = (changes: Partial<ProjectAccessReviewProps> = {}) =>
  ProjectAccessReview({ ...props, ...changes });
const render = (changes: Partial<ProjectAccessReviewProps> = {}) =>
  renderToStaticMarkup(page(changes));
const click = (action: "allow" | "cancel") => h.actions.get(copy.en[action])!();
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  h.actions.clear();
  h.phases.length = 0;
  h.effect = null;
  onDecision.mockReset().mockImplementation(async (receipt) => receipt);
});
afterEach(() => vi.useRealTimers());

describe("single-project read review", () => {
  it.each(["en", "pl", "sv", "da"] as const)(
    "shows only the reviewed fields and separate deadlines in %s",
    (locale) => {
      const t = copy[locale];
      const html = render({ locale });
      for (const text of [
        t.title,
        t.limit,
        t.project,
        t.projectId,
        t.account,
        t.app,
        t.clientId,
        t.reads,
        t.records,
        t.restricted,
        t.offline_access,
        t.expires,
        t.deadline,
        t.cancel,
        t.allow,
        candidate.name,
        candidate.projectId,
        candidate.clientId,
        props.email!,
        props.clientName!,
        candidate.expiresAt,
        candidate.reviewUntil,
        "UTC",
        "milo.projects.read",
        "milo.content.read",
        "milo.authority.read",
        t["milo.projects.read"],
        t["milo.content.read"],
        t["milo.authority.read"],
      ])
        expect(html).toContain(text);
      expect(html).toContain('lang="' + locale + '"');
      expect(html).toContain("aria-labelledby=");
      expect(html).toContain('role="status"');
      expect(html).toContain("overflow-wrap:anywhere");
      expect(html.match(/type="button"/g)).toHaveLength(2);
      expect(html.match(/min-h-11/g)).toHaveLength(2);
      for (const value of [
        props.expectedOwnerId,
        candidate.handle,
        props.req,
        props.reviewVersion,
        "href=",
        "<form",
        t.online,
      ])
        expect(html).not.toContain(value);
    },
  );
  it("isolates untrusted names, including long labels, and shows only requested permissions", () => {
    const long = "A".repeat(200);
    const html = render({
      candidate: { ...candidate, name: long, scope: "milo.projects.read" },
      clientName: "<img src=x>",
    });
    expect(html).toContain("<bdi>" + long + "</bdi>");
    expect(html).toContain("&lt;img src=x&gt;");
    expect(html).not.toContain("<img");
    expect(html).toContain(copy.en.online);
    expect(html).not.toContain(copy.en.offline_access);
    expect(html).not.toContain("milo.content.read");
    expect(html).not.toContain("milo.authority.read");
  });
  it("accepts reordered permissions without granting extras", () => {
    const html = render({
      candidate: { ...candidate, scope: "offline_access milo.authority.read milo.projects.read" },
    });
    expect(html).toContain(copy.en.offline_access);
    expect(html).toContain("milo.authority.read");
    expect(html).not.toContain("milo.content.read");
  });
  it.each([
    "",
    "milo.content.read",
    "offline_access",
    "milo.projects.read milo.projects.read",
    "milo.projects.read milo.content.write",
    "milo.projects.read milo.authority.read milo.insights.read",
    "milo.projects.read milo.actions.propose",
    "milo.projects.read *",
    "milo.projects.read  offline_access",
    "milo.projects.read\toffline_access",
    " milo.projects.read",
    "milo.projects.read offline_access offline_access",
  ])("rejects incomplete or unauthorized permissions %j", (scope) => {
    expect(render({ candidate: { ...candidate, scope } })).toContain(copy.en.invalid);
    expect(h.actions.size).toBe(0);
  });
  it("hides private information and offers no actions for a stale identity or malformed request", () => {
    const overrides: Partial<ProjectAccessReviewProps>[] = [
      { currentUserId: null },
      { currentUserId: id(9) },
      { expectedOwnerId: "broken" },
      { req: "bad" },
      { candidate: null },
      { clientName: "  " },
      { email: "missing" },
      { reviewVersion: "old" },
      { onDecision: undefined },
      { locale: "xx" as "en" },
      { clientName: "spoof\u202eapp" },
      ...[
        { name: "" },
        { name: "Spoof\nClient" },
        { clientId: "bad client" },
        { projectId: "??" },
        { handle: "bad" },
        { reviewUntil: "invalid" },
        { expiresAt: "unlimited" },
        { reviewUntil: "2026-12-28T12:10:01Z" },
        { expiresAt: "2026-12-28T12:09:59Z" },
        { expiresAt: "2026-12-29T12:00:01Z" },
        { redirectUri: "https://example.com" },
      ].map((change) => ({ candidate: { ...candidate, ...change } })),
    ];
    for (const change of overrides) {
      const html = render(change);
      expect(html).toContain('role="alert"');
      expect(html).not.toContain(candidate.name);
      expect(html).not.toContain(props.email);
      expect(html).not.toContain("<button");
    }
    expect(h.actions.size).toBe(0);
  });
  it.each(["allow", "cancel"] as const)(
    "hands off only one %s decision, with no silent retry",
    async (action) => {
      render();
      const cleanup = h.effect!();
      await Promise.all([
        click(action),
        click(action),
        click(action === "allow" ? "cancel" : "allow"),
      ]);
      await click(action);
      expect(onDecision).toHaveBeenCalledTimes(1);
      expect(onDecision).toHaveBeenCalledWith(
        {
          decision: action,
          req: props.req,
          expectedOwnerId: props.expectedOwnerId,
          reviewVersion: props.reviewVersion,
          handle: candidate.handle,
        },
        expect.any(AbortSignal),
      );
      expect(h.phases).toEqual(["busy", action === "allow" ? "allowed" : "cancelled"]);
      cleanup();
    },
  );
  it("resets the review for any account, request, identity, deadline or permission change", () => {
    const initial = page().key;
    for (const change of [
      { expectedOwnerId: id(8), currentUserId: id(8) },
      { req: id(4) },
      { email: "another@example.com" },
      { reviewVersion: "d".repeat(64) },
      { clientName: "Changed" },
      ...[
        { name: "Other" },
        { clientId: "other" },
        { handle: id(7) },
        { projectId: "other" },
        { scope: "milo.projects.read" },
        { reviewUntil: "2026-12-28T12:04:00Z" },
        { expiresAt: "2026-12-28T12:59:00Z" },
      ].map((c) => ({ candidate: { ...candidate, ...c } })),
    ])
      expect(page(change).key).not.toBe(initial);
  });
  it("discards stale handlers and late responses on unmount", async () => {
    let finish!: () => void;
    onDecision.mockImplementation(
      () =>
        new Promise<null>((resolve) => {
          finish = () => resolve(null);
        }),
    );
    render();
    const cleanup = h.effect!();
    const pending = click("allow");
    cleanup();
    expect(onDecision.mock.calls[0][1].aborted).toBe(true);
    await click("cancel");
    finish();
    await pending;
    expect(h.phases).toEqual(["busy"]);
    expect(onDecision).toHaveBeenCalledTimes(1);
  });
  it("denies at the exact deadline even before a delayed timeout runs", async () => {
    render();
    const cleanup = h.effect!();
    vi.setSystemTime(now + 600_000);
    await click("allow");
    expect(onDecision).not.toHaveBeenCalled();
    expect(h.phases).toEqual(["expired"]);
    expect(render()).toContain(copy.en.expired);
    cleanup();
  });
  it("aborts pending work when the review expires", async () => {
    let finish!: () => void;
    onDecision.mockImplementation(
      () =>
        new Promise<null>((resolve) => {
          finish = () => resolve(null);
        }),
    );
    render();
    const cleanup = h.effect!();
    const pending = click("cancel");
    vi.advanceTimersByTime(600_000);
    expect(onDecision.mock.calls[0][1].aborted).toBe(true);
    finish();
    await pending;
    expect(h.phases).toEqual(["busy", "expired"]);
    cleanup();
  });
  it.each(["missing", "account", "action", "request", "version", "handle"])(
    "rejects a %s receipt mismatch",
    async (kind) => {
      onDecision.mockImplementation(async (payload) => {
        if (kind === "missing") return null;
        if (kind === "account") return { ...payload, expectedOwnerId: id(42) };
        if (kind === "action") return { ...payload, decision: "cancel" };
        if (kind === "request") return { ...payload, req: id(43) };
        if (kind === "version") return { ...payload, reviewVersion: "d".repeat(64) };
        return { ...payload, handle: id(44) };
      });
      render();
      const cleanup = h.effect!();
      await click("allow");
      expect(h.phases).toEqual(["busy", "error"]);
      cleanup();
    },
  );
  it("keeps a failed callback terminal and suppresses raw errors", async () => {
    onDecision.mockRejectedValue(new Error("synthetic private detail"));
    render();
    const cleanup = h.effect!();
    await click("allow");
    await click("cancel");
    expect(onDecision).toHaveBeenCalledTimes(1);
    expect(h.phases).toEqual(["busy", "error"]);
    cleanup();
  });
});
