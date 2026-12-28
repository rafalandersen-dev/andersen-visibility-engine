import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { projectAccessReviewCopy as common } from "@/i18n/project-access-review";
import { projectRecordReviewCopy as copy } from "@/i18n/project-record-review";
import {
  ProjectRecordReview,
  type ProjectRecordCandidate,
  type ProjectRecordDecision,
  type ProjectRecordReviewProps,
} from "./ProjectRecordReview";

// Server-render the real controls and retain the component's state between simulated commits.
// No DOM, app session, credential or live approval is needed.
const h = vi.hoisted(() => ({
  effect: null as null | (() => (() => void) | undefined),
  phase: "ready",
  first: null as unknown,
  live: { current: null as unknown },
  actions: new Map<string, () => Promise<void>>(),
}));
vi.mock("react", async (original) => {
  const react = await original<typeof import("react")>();
  return {
    ...react,
    useLayoutEffect: (run: typeof h.effect) => {
      h.effect = run;
    },
    useRef: (initial: unknown) => (initial === null ? h.live : react.useRef(initial)),
    useState: (initial: unknown) => {
      if (initial === "ready")
        return [
          h.phase,
          (phase: string) => {
            h.phase = phase;
          },
        ];
      if (initial && typeof initial === "object" && "candidate" in initial)
        return [(h.first ??= initial)];
      return react.useState(initial);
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
const record = { id: "draft-1", projectId: "garden-1", title: "  A garden  in winter  " };
const candidate: ProjectRecordCandidate = {
  ticket: id(2),
  grantId: id(3),
  projectId: record.projectId,
  name: "Milo Garden",
  clientId: "milo_demo",
  clientName: "Example App",
  collection: "content",
  scope: "milo.content.read",
  record: { ...record, markdown: "  ## Text\n\n# Final line  " },
  decideUntil: "2026-12-28T12:10:00Z",
  grantUntil: "2026-12-28T14:00:00+01:00",
};
const onDecision = vi.fn<ProjectRecordReviewProps["onDecision"]>();
const props: ProjectRecordReviewProps = {
  candidate,
  expectedOwnerId: id(1),
  currentUserId: id(1),
  email: "owner@example.com",
  locale: "en",
  onDecision,
};
const receipt = (action: ProjectRecordDecision["action"]) => ({
  expectedOwnerId: id(1),
  grantId: id(3),
  ticket: id(2),
  action,
});
const render = (change: Partial<ProjectRecordReviewProps> = {}) => {
  h.actions.clear();
  return renderToStaticMarkup(ProjectRecordReview({ ...props, ...change }));
};
const preview = (change: Partial<ProjectRecordCandidate>) =>
  render({ candidate: { ...candidate, ...change } });
const action = (name: ProjectRecordDecision["action"]) => h.actions.get(copy.en[name])!;
const mount = () => {
  render();
  return h.effect!()!;
};
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  h.first = null;
  h.phase = "ready";
  h.live.current = null;
  h.effect = null;
  onDecision.mockReset().mockImplementation(async (decision) => ({ ...decision }));
});
afterEach(() => vi.useRealTimers());

describe("one exact record", () => {
  it.each(["en", "pl", "sv", "da"] as const)(
    "shows both deadlines and one plain-text preview in %s",
    (locale) => {
      const html = render({ locale });
      const t = copy[locale];
      const c = common[locale];
      for (const text of [
        t.title,
        t.limit,
        t.warning,
        t.content,
        t.recordTitle,
        t.recordId,
        t.markdown,
        c.project,
        c.projectId,
        c.account,
        c.clientId,
        c.app,
        c.expires,
        c.deadline,
        t.decline,
        t.share,
        candidate.name,
        candidate.projectId,
        candidate.clientName,
        candidate.clientId,
        candidate.scope,
        record.id,
        record.title,
        candidate.record.markdown!,
        props.email!,
        candidate.decideUntil,
        candidate.grantUntil,
        "UTC",
      ])
        expect(html).toContain(text);
      expect(html).toContain('lang="' + locale + '"');
      expect(html).toContain('role="region"');
      expect(html).toContain('tabindex="0"');
      expect(html).toContain("aria-labelledby=");
      expect(html).toContain("overflow-wrap:anywhere");
      expect(html).toContain("whitespace-pre-wrap");
      expect(html.match(/type="button"/g)).toHaveLength(2);
      expect(html.match(/min-h-11/g)).toHaveLength(2);
      for (const value of [
        t.withdraw,
        t.shared,
        candidate.ticket,
        candidate.grantId,
        id(1),
        "<form",
        "href=",
      ])
        expect(html).not.toContain(value);
      expect(onDecision).not.toHaveBeenCalled();
    },
  );

  it("keeps script, image, HTML, and Markdown syntax literal, including the last character", () => {
    const markdown =
      "\n![image](https://example.com)\n<img src=x>\n<script>alert(1)</script>\n# **end** ";
    const html = preview({
      name: "<svg>",
      clientName: "<input>",
      record: { ...record, title: "<button>send</button>", markdown },
    });
    for (const literal of [
      "&lt;svg&gt;",
      "&lt;input&gt;",
      "&lt;button&gt;send",
      "![image](https://example.com)",
      "&lt;img src=x&gt;",
      "&lt;script&gt;alert(1)&lt;/script&gt;\n# **end** ",
    ])
      expect(html).toContain(literal);
    expect(html).not.toMatch(/<(script|svg|input|img|a|strong)\b/);
  });
  it("does not copy any content into a React key", () => {
    const node = ProjectRecordReview(props);
    expect(node.key).toBe(candidate.ticket);
    expect(
      ProjectRecordReview({ ...props, candidate: { ...candidate, ticket: id(4) } }).key,
    ).not.toBe(node.key);
  });
  it("includes the complete permitted Unicode title and Markdown at both limits", () => {
    const title = "🌷".repeat(4000);
    const markdown = "🌷".repeat(25000);
    const html = preview({ record: { ...record, title, markdown } });
    expect(html).toContain(title);
    expect(html).toContain(markdown);
    expect(h.actions.size).toBe(2);
  });
  it("distinguishes a present empty Markdown field", () => {
    expect(preview({ record: { ...record, markdown: "" } })).toContain(copy.en.empty);
  });
  it.each([
    ["content", "milo.content.read"],
    ["opportunities", "milo.content.read"],
    ["authorityOpportunities", "milo.authority.read"],
  ] as const)("shows title-only %s with its exact scope", (collection, scope) => {
    const html = preview({ collection, scope, record });
    expect(html).toContain(copy.en[collection] + " (" + collection + ")");
    expect(html).toContain(scope);
    expect(html).not.toContain(copy.en.markdown);
    expect(h.actions.size).toBe(2);
  });
  it("fails closed for mismatched identity, unexpected data, scope or invalid limits", () => {
    const changes: unknown[] = [
      { currentUserId: null },
      { currentUserId: id(9) },
      { expectedOwnerId: "bad" },
      { email: "bad" },
      { locale: "no" },
      { onDecision: null },
      { candidate: null },
      { ownerToken: "private" },
      ...[
        { grantId: "bad" },
        { ticket: "bad" },
        { clientId: " " },
        { clientName: "spoof\u202eapp" },
        { name: "" },
        { projectId: "garden-2" },
        { scope: "milo.authority.read" },
        { scope: "milo.content.write" },
        { scope: "milo.projects.read milo.content.read" },
        { collection: "services" },
        { collection: "audits" },
        { collection: "opportunities" },
        { collection: "authorityOpportunities", scope: "milo.authority.read" },
        { collection: "authorityOpportunities", record },
        { collection: "opportunities", scope: "milo.authority.read", record },
        { decideUntil: "invalid" },
        { grantUntil: "unlimited" },
        { grantUntil: "2026-12-28T12:09:59Z" },
        { decideUntil: "2026-12-28T12:10:01Z" },
        { grantUntil: "2026-12-29T12:00:01Z" },
        { secret: "private" },
        { record: [record] },
        ...[
          { id: "bad id" },
          { projectId: "other" },
          { title: "  " },
          { title: "\u200b" },
          { title: "🌷".repeat(4001) },
          { title: { html: "private" } },
          { markdown: ["private"] },
          { markdown: null },
          { markdown: "🌷".repeat(25000) + "!" },
          { markdown: "x".repeat(100001) },
          { markdown: "hidden\u202e" },
          { markdown: "\u0000" },
          { title: "\ud800" },
          { token: "private" },
          { author: { id: "private" } },
        ].map((value) => ({ record: { ...record, ...value } })),
      ].map((value) => ({ candidate: { ...candidate, ...value } })),
    ];
    for (const change of changes) {
      const html = render(change as Partial<ProjectRecordReviewProps>);
      expect(html).toContain('role="alert"');
      for (const field of ["<button", "private", props.email!, candidate.name, record.title])
        expect(html).not.toContain(field);
      expect(h.actions.size).toBe(0);
    }
  });
  it("never substitutes another owner, client, project, grant, version or deadline under the same ticket", () => {
    render();
    for (const change of [
      { expectedOwnerId: id(9), currentUserId: id(9) },
      { email: "other@example.com" },
      ...[
        { grantId: id(8) },
        { clientId: "other" },
        { clientName: "Other app" },
        { name: "Other name" },
        { projectId: "garden-2", record: { ...candidate.record, projectId: "garden-2" } },
        { record: { ...candidate.record, id: "draft-2" } },
        { record: { ...candidate.record, title: "Other" } },
        { record: { ...candidate.record, markdown: "Other" } },
        { record, collection: "opportunities" as const },
        { decideUntil: "2026-12-28T12:08:00Z" },
        { grantUntil: "2026-12-28T12:30:00Z" },
      ].map((value) => ({ candidate: { ...candidate, ...value } })),
    ]) {
      expect(render(change)).toContain(common.en.invalid);
      expect(h.actions.size).toBe(0);
    }
  });
});

describe("exact-ticket owner decision", () => {
  it.each(["share", "decline"] as const)(
    "sends one %s decision only and requires a matching receipt",
    async (choice) => {
      const cleanup = mount();
      const click = action(choice);
      await Promise.all([click(), click(), action(choice === "share" ? "decline" : "share")()]);
      await click();
      expect(onDecision).toHaveBeenCalledTimes(1);
      expect(onDecision).toHaveBeenCalledWith(receipt(choice), expect.any(AbortSignal));
      expect(h.phase).toBe(choice === "share" ? "shared" : "declined");
      cleanup();
      const html = render();
      expect(html).toContain(choice === "share" ? copy.en.shared : copy.en.declined);
      expect(h.actions.size).toBe(choice === "share" ? 1 : 0);
    },
  );
  it.each([
    null,
    { ...receipt("share"), ticket: id(8) },
    { ...receipt("share"), expectedOwnerId: id(9) },
    { ...receipt("share"), grantId: id(8) },
    { ...receipt("share"), action: "decline" as const },
    { ...receipt("share"), privateDetail: "private" },
  ])("rejects absent, mismatched and overbroad receipts %#", async (bad) => {
    onDecision.mockResolvedValue(bad);
    const cleanup = mount();
    await action("share")();
    await action("decline")();
    expect(onDecision).toHaveBeenCalledTimes(1);
    expect(h.phase).toBe("error");
    expect(render()).toContain(common.en.error);
    expect(h.actions.size).toBe(0);
    cleanup();
  });
  it("does not display service errors and cannot turn a failed decline into a share", async () => {
    onDecision.mockRejectedValue(new Error("synthetic private service detail"));
    const cleanup = mount();
    await action("decline")();
    await action("share")();
    expect(onDecision).toHaveBeenCalledTimes(1);
    expect(render()).not.toContain("private");
    expect(h.phase).toBe("error");
    cleanup();
  });
  it("uses the same approved ticket for withdrawal after the decision deadline", async () => {
    const cleanup = mount();
    const oldShare = action("share");
    const oldDecline = action("decline");
    await oldShare();
    cleanup();
    const html = render();
    expect(html).toContain(copy.en.withdraw);
    expect(html).not.toContain(candidate.decideUntil);
    expect(html).toContain(candidate.grantUntil);
    expect(h.actions.size).toBe(1);
    const stop = h.effect!()!;
    vi.advanceTimersByTime(600001);
    expect(render()).toContain(copy.en.withdraw);
    await oldShare();
    await oldDecline();
    await Promise.all([action("withdraw")(), action("withdraw")()]);
    expect(onDecision.mock.calls.map(([decision]) => decision)).toEqual([
      receipt("share"),
      receipt("withdraw"),
    ]);
    expect(render()).toContain(copy.en.withdrawn);
    expect(h.actions.size).toBe(0);
    stop();
  });
  it("does not confirm withdrawal with a different ticket", async () => {
    const cleanup = mount();
    await action("share")();
    cleanup();
    const stop = mount();
    onDecision.mockResolvedValue({ ...receipt("withdraw"), ticket: id(8) });
    await action("withdraw")();
    const html = render();
    expect(html).toContain(common.en.error);
    expect(html).not.toContain(copy.en.withdrawn);
    stop();
  });
  it("blocks withdrawal at grant expiry even before the timer fires", async () => {
    const cleanup = mount();
    await action("share")();
    cleanup();
    const stop = mount();
    vi.setSystemTime(Date.parse(candidate.grantUntil));
    await action("withdraw")();
    expect(onDecision).toHaveBeenCalledTimes(1);
    expect(render()).toContain(copy.en.expired);
    stop();
  });
  it("blocks sharing at the exact review deadline", async () => {
    const cleanup = mount();
    vi.setSystemTime(Date.parse(candidate.decideUntil));
    await action("share")();
    expect(onDecision).not.toHaveBeenCalled();
    const html = render();
    expect(html).toContain(copy.en.expired);
    expect(html).not.toContain(record.title);
    expect(h.actions.size).toBe(0);
    cleanup();
  });
  it.each(["unmount", "expiry", "change"] as const)(
    "aborts pending work on %s and ignores stale handlers and replies",
    async (event) => {
      let finish!: () => void;
      onDecision.mockImplementation(
        (decision) =>
          new Promise((resolve) => {
            finish = () => resolve(decision);
          }),
      );
      const cleanup = mount();
      const stale = action("decline");
      const pending = action("share")();
      expect(render()).toContain(common.en.busy);
      if (event === "expiry") vi.advanceTimersByTime(600000);
      else if (event === "change") {
        expect(preview({ record: { ...record, title: "different" } })).toContain(common.en.invalid);
        cleanup();
        h.effect!();
      } else cleanup();
      expect(onDecision.mock.calls[0][1].aborted).toBe(true);
      await stale();
      finish();
      await pending;
      expect(h.phase).toBe(
        event === "expiry" ? "expired" : event === "change" ? "invalid" : "busy",
      );
      expect(onDecision).toHaveBeenCalledTimes(1);
      if (event === "expiry") cleanup();
    },
  );
});
