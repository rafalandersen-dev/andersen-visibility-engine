import { createElement, type ComponentProps, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { projectAccessChooserCopy as copy } from "@/i18n/project-access-chooser";
import { projectAccessReviewCopy as review } from "@/i18n/project-access-review";
import {
  ProjectAccessChooser,
  type ProjectAccessChooserProps as Props,
  type PreparedProjectAccess,
} from "./ProjectAccessChooser";

// Exercise the chooser and real review handlers in the Node-only test suite.
// Carry hook values between explicit renders and run layout cleanups on removal.
const h = vi.hoisted(() => ({
  cursor: 0,
  slots: [] as unknown[],
  effects: [] as (() => () => void)[],
  cleanups: [] as (() => void)[],
  radios: new Map<string, () => void>(),
  buttons: new Map<string, () => Promise<void>>(),
}));
vi.mock("react", async (original) => {
  const react = await original<typeof import("react")>();
  return {
    ...react,
    useLayoutEffect: (run: () => () => void) => h.effects.push(run),
    useRef: (initial: unknown) => (h.slots[h.cursor++] ??= { current: initial }),
    useState: (initial: unknown) => {
      const index = h.cursor++;
      return [(h.slots[index] ??= initial), (value: unknown) => (h.slots[index] = value)];
    },
  };
});
vi.mock("./ui/input", async (original) => {
  const { Input } = await original<typeof import("./ui/input")>();
  return {
    Input: (props: ComponentProps<typeof Input>) => {
      h.radios.set(String(props.value), props.onChange as () => void);
      return createElement(Input, props);
    },
  };
});
vi.mock("./ui/button", async (original) => {
  const { Button } = await original<typeof import("./ui/button")>();
  return {
    Button: (props: ComponentProps<typeof Button>) => {
      h.buttons.set(String(props.children), props.onClick as unknown as () => Promise<void>);
      return createElement(Button, props);
    },
  };
});

const uuid = (n: number) => "10000000-0000-4000-8000-" + String(n).padStart(12, "0");
const one = { id: "p1", name: "Garden" };
const two = { id: "p2", name: "Garden" };
const onPrepare = vi.fn<Props["onPrepare"]>();
const onDecision = vi.fn<Props["onDecision"]>();
const props: Props = {
  currentUserId: uuid(1),
  expectedOwnerId: uuid(1),
  email: "studio@example.test",
  req: uuid(2),
  clientId: "example_app",
  projects: [one, two],
  locale: "en",
  onPrepare,
  onDecision,
};
const prepared: PreparedProjectAccess = {
  expectedOwnerId: props.expectedOwnerId,
  clientName: "Example app",
  req: props.req,
  reviewVersion: "a".repeat(64),
  candidate: {
    projectId: two.id,
    name: two.name,
    clientId: props.clientId,
    handle: uuid(3),
    scope: "milo.projects.read milo.content.read",
    reviewUntil: "2026-12-28T12:09:00Z",
    expiresAt: "2026-12-28T13:00:00Z",
  },
};
function render(change: Partial<Props> = {}) {
  h.cursor = 0;
  h.effects = [];
  h.buttons.clear();
  h.radios.clear();
  const html = renderToStaticMarkup(createElement(ProjectAccessChooser, { ...props, ...change }));
  while (h.cleanups.length > h.effects.length) h.cleanups.pop()!();
  for (const [index, run] of h.effects.entries()) h.cleanups[index] ??= run();
  return html;
}
function choose() {
  render();
  h.radios.get(two.id)!();
  render();
  return h.buttons.get(copy.en.review)!;
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.parse("2026-12-28T12:00:00Z"));
  h.slots = [];
  onPrepare.mockReset().mockResolvedValue(prepared);
  onDecision.mockReset().mockImplementation(async (receipt) => receipt);
});
afterEach(() => {
  for (const cleanup of h.cleanups.splice(0)) cleanup();
  vi.useRealTimers();
});

describe("explicit project selection", () => {
  it.each(["en", "pl", "sv", "da"] as const)(
    "never preselects even one project in %s",
    async (locale) => {
      const html = render({ locale, projects: [one] });
      for (const text of [
        copy[locale].title,
        copy[locale].hint,
        copy[locale].projects,
        copy[locale].review,
        review[locale].account,
        review[locale].projectId,
        props.email!,
        props.clientId,
        one.name,
        one.id,
      ])
        expect(html).toContain(text);
      expect(html).toContain('lang="' + locale + '"');
      expect(html).toContain('type="radio"');
      expect(html).not.toContain("checked=");
      expect(html).toMatch(/<button[^>]+disabled/);
      expect(html).not.toContain(props.req);
      expect(html).not.toContain(props.expectedOwnerId);
      await h.buttons.get(copy[locale].review)!();
      expect(onPrepare).not.toHaveBeenCalled();
    },
  );
  it("isolates labels, fails closed for ambiguous IDs and hides choices for an invalid identity", () => {
    expect(render({ projects: [{ ...one, name: "<img src=x>" }] })).toContain("&lt;img src=x&gt;");
    expect(render({ projects: [] })).toContain(copy.en.empty);
    const invalid: Partial<Props>[] = [
      { currentUserId: null },
      { currentUserId: uuid(9) },
      { expectedOwnerId: "bad" },
      { email: "bad" },
      { req: "bad" },
      { clientId: "bad id" },
      { locale: "xx" as "en" },
      { onPrepare: undefined },
      { onDecision: undefined },
      { projects: [one, { ...one, name: "Another" }] },
      { projects: [one, one] },
      { projects: [{ ...one, id: " " }] },
      { projects: [{ ...one, name: "spoof\u202e" }] },
      { projects: [{ ...one, name: " Garden" }] },
    ];
    for (const override of invalid) {
      const html = render(override);
      expect(html).toContain('role="alert"');
      expect(html).not.toContain(one.name);
      expect(html).not.toContain(props.email);
      expect(h.buttons.size + h.radios.size).toBe(0);
    }
  });
  it("keys the request and its selection on the exact authenticated context and project list", () => {
    const page = (overrides: Partial<Props>) => ProjectAccessChooser({ ...props, ...overrides });
    const key = (changes: Partial<Props>) => {
      h.cursor = 0;
      const element = page(changes);
      return (element.type as (input: Props) => ReactElement)(element.props).key;
    };
    expect(page({ req: uuid(8) }).key).not.toBe(page({}).key);
    const original = key({});
    expect(key({ projects: [{ ...one }, { ...two }], locale: "da" })).toBe(original);
    for (const change of [
      { projects: [one] },
      { projects: [one, { ...two, name: "Other" }] },
      { clientId: "other" },
      { currentUserId: uuid(8), expectedOwnerId: uuid(8) },
      { email: "other@example.test" },
    ])
      expect(key(change)).not.toBe(original);
  });
  it.each(["allow", "cancel"] as const)(
    "selects the exact ID even with equal names, then explicitly hands off %s",
    async (decision) => {
      const submit = choose();
      await Promise.all([submit(), submit()]);
      expect(onPrepare).toHaveBeenCalledTimes(1);
      expect(onPrepare).toHaveBeenCalledWith(
        {
          expectedOwnerId: props.expectedOwnerId,
          projectId: two.id,
          clientId: props.clientId,
          req: props.req,
        },
        expect.any(AbortSignal),
      );
      const html = render();
      expect(html).toContain(review.en.title);
      expect(html).toContain(prepared.clientName);
      expect(html).toContain(two.id);
      expect(html).not.toContain(one.id);
      expect(html).not.toContain("radio");
      expect(onDecision).not.toHaveBeenCalled();
      await h.buttons.get(review.en[decision])!();
      expect(onDecision).toHaveBeenCalledWith(
        {
          expectedOwnerId: props.expectedOwnerId,
          req: props.req,
          handle: prepared.candidate.handle,
          reviewVersion: prepared.reviewVersion,
          decision,
        },
        expect.any(AbortSignal),
      );
      expect(render()).toContain(decision === "allow" ? review.en.allowed : review.en.cancelled);
    },
  );
  it("does not submit an old handler after another project is chosen", async () => {
    const stale = choose();
    h.radios.get(one.id)!();
    await stale();
    expect(onPrepare).not.toHaveBeenCalled();
  });
  it.each([
    "owner",
    "request",
    "client",
    "project",
    "name",
    "version",
    "scope",
    "expiry",
    "null",
    "failure",
  ] as const)("offers no decision after a %s mismatch or failure", async (kind) => {
    const result = structuredClone(prepared);
    if (kind === "owner") result.expectedOwnerId = uuid(4);
    if (kind === "request") result.req = uuid(5);
    if (kind === "client") result.candidate.clientId = "another";
    if (kind === "project") result.candidate.projectId = one.id;
    if (kind === "name") result.candidate.name = "Renamed";
    if (kind === "version") result.reviewVersion = "malformed";
    if (kind === "scope") result.candidate.scope += " milo.content.write";
    if (kind === "expiry") result.candidate.reviewUntil = "2026-12-28T12:00:00Z";
    if (kind === "failure") onPrepare.mockRejectedValue(new Error("private diagnostic"));
    else onPrepare.mockResolvedValue(kind === "null" ? null : result);
    const submit = choose();
    await submit();
    await submit();
    const html = render();
    expect(html).toContain('role="alert"');
    expect(html).not.toContain("private diagnostic");
    expect(h.buttons.size).toBe(0);
    expect(onPrepare).toHaveBeenCalledTimes(1);
    expect(onDecision).not.toHaveBeenCalled();
  });
  it.each([
    { projects: [one] },
    { email: "new@example.test" },
    { clientId: "other" },
    { currentUserId: null },
    { projects: [one, { ...two, name: "Renamed" }] },
  ])("aborts pending preparation after a context change %j", async (change) => {
    let resolve!: (v: PreparedProjectAccess) => void;
    onPrepare.mockImplementation(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    const submit = choose();
    const pending = submit();
    expect(render()).toContain(copy.en.busy);
    expect(render(change)).toContain('role="alert"');
    expect(onPrepare.mock.calls[0][1].aborted).toBe(true);
    resolve(prepared);
    await pending;
    await submit();
    expect(render()).toContain(copy.en.changed);
    expect(h.buttons.size).toBe(0);
    expect(onPrepare).toHaveBeenCalledTimes(1);
    expect(onDecision).not.toHaveBeenCalled();
  });
  it("aborts decision work on a list change and ignores the late receipt", async () => {
    let finish!: () => void;
    onDecision.mockImplementation(
      (receipt) =>
        new Promise((resolve) => {
          finish = () => resolve(receipt);
        }),
    );
    await choose()();
    render();
    const pending = h.buttons.get(review.en.allow)!();
    expect(render({ projects: [one] })).toContain(copy.en.changed);
    expect(onDecision.mock.calls[0][1].aborted).toBe(true);
    finish();
    await pending;
    expect(render()).not.toContain(review.en.allowed);
    expect(h.buttons.size).toBe(0);
  });
});
