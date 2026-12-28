import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { projectAccessManagerCopy as copy } from "@/i18n/project-access-manager";
import { projectAccessReviewCopy as labels } from "@/i18n/project-access-review";
import { projectRecordReviewCopy as records } from "@/i18n/project-record-review";
import type {
  ProjectConnection,
  ProjectConnectionsPage,
  ProjectManagementDecision,
  ProjectTicket,
  ProjectTicketsPage,
} from "@/lib/project-management.server";
import {
  ProjectAccessManager,
  type ProjectAccessManagerProps as Props,
} from "./ProjectAccessManager";

// The repository's Node renderer has no DOM. Exercise the real event handlers
// with explicit renders, carrying hook values only across the same owner key.
type Action = () => Promise<void> | void;
const h = vi.hoisted(() => ({
  slots: [] as unknown[],
  index: 0,
  buttons: [] as { text: string; action: Action }[],
  key: null as string | null,
  effect: null as null | { run: () => () => void; view: unknown },
  view: null as unknown,
  cleanup: null as null | (() => void),
}));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useLayoutEffect: (run: () => () => void, [view]: unknown[]) => {
    h.effect = { run, view };
  },
  useState: (initial: unknown) => {
    const index = h.index++;
    return [(h.slots[index] ??= initial), (value: unknown) => (h.slots[index] = value)];
  },
  useRef: (initial: unknown) => (h.slots[h.index++] ??= { current: initial }),
}));
vi.mock("./ui/button", async (original) => {
  const { Button } = await original<typeof import("./ui/button")>();
  return {
    Button: (props: ComponentProps<typeof Button>) => {
      h.buttons.push({ text: String(props.children), action: props.onClick as Action });
      return createElement(Button, props);
    },
  };
});

const id = (n: number) => "a0000000-0000-4000-8000-" + String(n).padStart(12, "0");
const owner = id(1);
const grant = (n: number): ProjectConnection => ({
  grantId: id(n),
  projectId: "garden",
  name: "Garden",
  clientId: "sample_app",
  clientName: "Example",
  grantUntil: "2020-05-01T10:00:00Z",
  scope: "milo.projects.read milo.content.read",
});
const ticket = (n: number): ProjectTicket => ({
  ticket: id(n),
  key: "post-" + n,
  approved: n % 2 === 0,
  collection: "content",
  decideUntil: "2020-05-01T09:00:00Z",
});
const grants: ProjectConnectionsPage = {
  expectedOwnerId: owner,
  after: null,
  next: null,
  connections: [grant(2), grant(3)],
};
const items: ProjectTicketsPage = {
  expectedOwnerId: owner,
  after: null,
  next: null,
  grantId: id(3),
  tickets: [ticket(10), ticket(11)],
};
const onConnections = vi.fn<Props["onConnections"]>();
const onTickets = vi.fn<Props["onTickets"]>();
const onDecision = vi.fn<Props["onDecision"]>();
const props: Props = {
  currentUserId: owner,
  expectedOwnerId: owner,
  email: "owner@example.test",
  locale: "en",
  onConnections,
  onTickets,
  onDecision,
};
const t = copy.en;
function reset() {
  h.cleanup?.();
  h.slots = [];
  h.cleanup = null;
  h.key = null;
  h.view = null;
}
function render(overrides: Partial<Props> = {}) {
  const element = ProjectAccessManager({ ...props, ...overrides });
  if (element.key !== h.key) reset();
  h.key = element.key;
  h.index = 0;
  h.buttons = [];
  const html = renderToStaticMarkup(element);
  if (h.key && h.effect && h.view !== h.effect.view) {
    h.cleanup?.();
    h.view = h.effect.view;
    h.cleanup = h.effect.run();
  }
  return html;
}
const button = (text: string, n = 0) => h.buttons.filter((b) => b.text === text)[n].action;
async function click(text: string, n = 0) {
  await button(text, n)();
  return render();
}
async function inspect() {
  render();
  await click(t.load);
  return click(t.inspect, 1);
}
beforeEach(() => {
  onConnections.mockReset().mockResolvedValue(grants);
  onTickets.mockReset().mockResolvedValue(items);
  onDecision.mockReset().mockImplementation(async (cmd) => cmd);
});
afterEach(reset);

describe("owner connection manager", () => {
  it.each(["en", "pl", "sv", "da"] as const)(
    "shows saved decisions and expired grants without implying current access in %s",
    async (locale) => {
      const l = copy[locale];
      const start = render({ locale });
      expect(start).toContain(l.title);
      expect(start).toContain('lang="' + locale + '"');
      expect(start).not.toContain(owner);
      expect(onConnections).not.toHaveBeenCalled();
      await button(l.load)();
      const page = render({ locale });
      expect(page).toContain(l.note);
      expect(page).toContain(grant(2).grantUntil);
      expect(page).toContain(id(3));
      await button(l.inspect, 1)();
      const body = render({ locale });
      for (const text of [
        l.approved,
        l.pending,
        l.revoke,
        l.withdraw,
        records[locale].withdraw,
        "post-10",
        "post-11",
        id(3),
      ])
        expect(body).toContain(text);
      expect(body).not.toContain(id(2));
      expect(body).not.toContain(owner);
      expect(onTickets).toHaveBeenCalledWith(
        { expectedOwnerId: owner, grantId: id(3), after: null, limit: 5 },
        expect.any(AbortSignal),
      );
    },
  );
  it("drops user data for mismatched identity and resets even when just the email changes", async () => {
    await inspect();
    const key = h.key;
    for (const patch of [
      { currentUserId: id(4) },
      { email: null },
      { email: "invalid" },
      { currentUserId: null },
      { onDecision: undefined },
    ]) {
      const html = render(patch);
      expect(html).toContain('role="alert"');
      expect(html).not.toContain(props.email);
      expect(html).not.toContain(id(3));
      expect(h.buttons).toHaveLength(0);
    }
    expect(render({ email: "second@example.test" })).not.toContain("post-10");
    expect(h.key).not.toBe(key);
  });
  it("keeps pages separate and rejects callbacks from older pages", async () => {
    const first = [2, 3, 4, 5, 6].map(grant);
    onConnections
      .mockResolvedValueOnce({ ...grants, connections: first, next: id(6) })
      .mockResolvedValueOnce({ ...grants, after: id(6), connections: [grant(7)] });
    render();
    await click(t.load);
    const stale = button(t.inspect);
    const next = await click(t.next);
    expect(onConnections).toHaveBeenLastCalledWith(
      { expectedOwnerId: owner, after: id(6), limit: 5 },
      expect.any(AbortSignal),
    );
    expect(next).toContain(id(7));
    expect(next).not.toContain(id(2));
    await stale();
    expect(onTickets).not.toHaveBeenCalled();
    await click(t.first);
    onTickets
      .mockResolvedValueOnce({ ...items, tickets: [10, 11, 12, 13, 14].map(ticket), next: id(14) })
      .mockResolvedValueOnce({ ...items, after: id(14), tickets: [ticket(15)] });
    await click(t.inspect, 1);
    const old = button(t.withdraw);
    const later = await click(t.next);
    expect(later).toContain("post-15");
    expect(later).not.toContain("post-10");
    expect(onTickets).toHaveBeenLastCalledWith(
      { expectedOwnerId: owner, after: id(14), limit: 5, grantId: id(3) },
      expect.any(AbortSignal),
    );
    await old();
    expect(render()).not.toContain(t.confirmWithdraw);
    expect(await click(t.back)).toContain(id(2));
  });
  it.each(["pending", "approved", "grant"] as const)(
    "confirms only the exact %s target once",
    async (kind) => {
      await inspect();
      const revoke = kind === "grant";
      const html = await click(
        revoke ? t.revoke : kind === "approved" ? records.en.withdraw : t.withdraw,
      );
      expect(html).toContain(id(3));
      expect(html).toContain(revoke ? t.all : kind === "approved" ? t.one : t.pendingPrompt);
      expect(onDecision).not.toHaveBeenCalled();
      const confirm = button(revoke ? t.confirmRevoke : t.confirmWithdraw);
      await Promise.all([confirm(), confirm()]);
      const expected = { expectedOwnerId: owner, grantId: id(3) };
      expect(onDecision).toHaveBeenCalledTimes(1);
      expect(onDecision).toHaveBeenCalledWith(
        revoke
          ? { ...expected, action: "revoke" }
          : { ...expected, action: "withdraw", ticket: id(kind === "approved" ? 10 : 11) },
        expect.any(AbortSignal),
      );
      const done = render();
      expect(done).toContain(revoke ? t.revoked : t.withdrew);
      expect(done).not.toContain(id(3));
      expect(done).not.toContain("post-10");
      await confirm();
      expect(onDecision).toHaveBeenCalledTimes(1);
    },
  );
  it("cancels without sending and retires the prior confirmation", async () => {
    await inspect();
    await click(t.revoke);
    const stale = button(t.confirmRevoke);
    await click(labels.en.cancel);
    await click(t.withdraw);
    await stale();
    expect(onDecision).not.toHaveBeenCalled();
    expect(render()).toContain(t.pendingPrompt);
  });
  it.each(["owner", "grant", "ticket", "action", "extra", "missing", "failed"])(
    "reports no success on a %s receipt mismatch",
    async (kind) => {
      await inspect();
      await click(t.withdraw);
      onDecision.mockImplementation(async (cmd) => {
        if (kind === "failed") throw Error("PRIVATE");
        if (kind === "missing") return null;
        if (kind === "owner") return { ...cmd, expectedOwnerId: id(8) };
        if (kind === "grant") return { ...cmd, grantId: id(8) };
        if (kind === "action")
          return { action: "revoke", expectedOwnerId: owner, grantId: cmd.grantId };
        if (kind === "extra") return { ...cmd, token: "PRIVATE" };
        return { ...cmd, ticket: id(8) };
      });
      const body = await click(t.confirmWithdraw);
      expect(body).toContain(t.uncertain);
      expect(body).not.toContain("PRIVATE");
      expect(body).not.toContain(t.withdrew);
      expect(h.buttons.map((b) => b.text)).toEqual([t.load]);
      expect(onDecision).toHaveBeenCalledTimes(1);
    },
  );
  it("refuses ambiguous, unsorted or wrong-owner grant pages and hides unexpected fields", async () => {
    render();
    for (const patch of [
      { expectedOwnerId: id(8) },
      { after: id(8) },
      { next: id(3) },
      { connections: [grant(3), grant(2)] },
      { connections: [grant(2), grant(2)] },
      { connections: [{ ...grant(3), scope: "milo.projects.read milo.tasks.write" }] },
      { connections: [{ ...grant(3), access_token: "PRIVATE" }] },
    ]) {
      onConnections.mockResolvedValueOnce({ ...grants, ...patch });
      const html = await click(t.load);
      expect(html).toContain(t.unavailable);
      expect(html).not.toContain("PRIVATE");
      expect(html).not.toContain(id(3));
    }
  });
  it("discards wrong, malformed or stale record pages while leaving grant revocation available", async () => {
    render();
    await click(t.load);
    for (const patch of [
      { expectedOwnerId: id(9) },
      { grantId: id(9) },
      { next: id(8) },
      { after: id(7) },
      { tickets: [ticket(11), ticket(10)] },
      { tickets: [ticket(10), { ...ticket(11), key: "post-10" }] },
      { tickets: [{ ...ticket(10), markdown: "PRIVATE" }] },
      { tickets: [{ ...ticket(10), collection: "authorityOpportunities" as const }] },
    ]) {
      onTickets.mockResolvedValueOnce({ ...items, ...patch });
      const html = await click(t.inspect, 1);
      expect(html).toContain(t.unavailable);
      expect(html).not.toContain("post-10");
      expect(html).not.toContain("PRIVATE");
      expect(button(t.revoke)).toBeDefined();
      await click(t.back);
    }
  });
  it.each(["list", "inspect", "decision"])(
    "aborts pending %s during an account switch and ignores late replies",
    async (kind) => {
      let finish!: () => void;
      let pending: void | Promise<void>;
      let signal: AbortSignal;
      render();
      if (kind === "list") {
        onConnections.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finish = () => resolve(grants);
            }),
        );
        pending = button(t.load)();
        signal = onConnections.mock.calls[0][1];
      } else if (kind === "inspect") {
        await click(t.load);
        onTickets.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finish = () => resolve(items);
            }),
        );
        pending = button(t.inspect, 1)();
        signal = onTickets.mock.calls[0][1];
      } else {
        await inspect();
        await click(t.revoke);
        onDecision.mockImplementationOnce(
          (cmd) =>
            new Promise<ProjectManagementDecision>((resolve) => {
              finish = () => resolve(cmd);
            }),
        );
        pending = button(t.confirmRevoke)();
        signal = onDecision.mock.calls[0][1];
      }
      expect(render()).toContain(t.busy);
      const change = { expectedOwnerId: id(9), currentUserId: id(9), email: "other@example.test" };
      render(change);
      expect(signal.aborted).toBe(true);
      finish();
      await pending;
      const html = render(change);
      for (const text of [id(3), "post-10", t.revoked, props.email!])
        expect(html).not.toContain(text);
    },
  );
});
