import { acquireClosingLease } from "@/lib/producer-session";
import { afterEach, beforeEach, it, vi, expect } from "vitest";
import { createElement, act, type ButtonHTMLAttributes } from "react";
import type { Root } from "react-dom/client";
import { DOMImplementation } from "@xmldom/xmldom";
import { lockedPanelDocument } from "@/lib/citation-panel-fixture";
import { lockedPanelSchema, type CitationReport } from "@/lib/citation-protocol";
import type { studyPairs } from "@/lib/study-pairs";
import type { StudyComparison } from "./StudyComparison";
import { makeEntityBackend } from "@/lib/workspace-entities.testkit";
import {
  setActiveProject,
  hydrateForUser,
  getActiveProjectRevision,
  getState,
  resetStore,
} from "@/lib/store";
const h = vi.hoisted(() => ({
  current: true,
  backend: null as unknown as ReturnType<
    typeof import("@/lib/workspace-entities.testkit").makeEntityBackend
  >,
  read: vi.fn(),
  actor: "",
  expires: 0,
  click: undefined as undefined | (() => void),
}));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    rpc: (fn: string, args: Record<string, unknown>) => h.backend.rpc(fn, args),
    from: () => ({
      select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }),
    }),
  },
}));
vi.mock("sonner", () => ({ toast: { info: vi.fn(), error: vi.fn(), success: vi.fn() } }));
vi.mock("@/lib/study-pairs.functions", () => ({ readStudyPairsFn: h.read }));
vi.mock("@/i18n", () => ({ useAppLanguage: () => "en" }));
vi.mock("@/lib/auth", () => ({
  useAuth: () => ({
    user: { id: h.actor },
    session: { user: { id: h.actor }, expires_at: h.expires },
    loading: false,
    isCurrentSession: () => h.current,
  }),
}));
vi.mock("@/components/ui/button", () => ({
  Button: (
    props: ButtonHTMLAttributes<HTMLButtonElement> & { "data-study-open"?: string | boolean },
  ) => {
    if ("data-study-open" in props) h.click = props.onClick as unknown as () => void;
    return createElement(
      "button",
      { disabled: props.disabled, "data-study-open": props["data-study-open"] },
      props.children,
    );
  },
}));
const uuid = (n: number) => "abcd0000-0000-4000-8000-" + String(n).padStart(12, "0");
const ownerId = uuid(1);
const panelId = uuid(2);
const pick = { ownerId, panelId, panelVersion: 2 };
const panel = lockedPanelSchema.parse({
  ...lockedPanelDocument({
    userId: ownerId,
    projectId: "example",
    panelId,
    version: 2,
    kind: "discovery",
    client: { name: "Fixture-only Private Client", market: "Test region" },
  }),
  approval: { approvedBy: ownerId, approvedAt: "2026-09-01T10:00:00Z" },
  questions: Array.from({ length: 10 }, (_, i) => ({
    id: "XX-D" + String(i + 1).padStart(2, "0"),
    promptId: uuid(100 + i),
    promptRevision: 1,
    text: "Private question " + (i + 1),
    language: "sv-SE",
  })),
  rounds: 4,
  schedule: {
    timezone: "Europe/Stockholm",
    slots: [1, 2, 3, 4].map((round) => ({
      round,
      intendedAt: "2026-09-" + String(round * 7).padStart(2, "0") + "T07:00:00Z",
    })),
  },
});
const report: CitationReport = {
  panelId,
  panelVersion: 2,
  kind: "discovery",
  planned: 40,
  observed: 5,
  erased: 2,
  recorded: 7,
  erasedExtra: 4,
  liveExtra: 3,
  coverageComplete: true,
  neverObserved: 33,
  excluded: 1,
  brandRuns: [],
  outcomes: { complete: 2, failed: 1, truncated: 1, missed: 1, protocol_deviant: 0 },
};
const snapshot = { panels: [panel], reports: [report], erasureOverflow: 0 };
const expiry = Math.floor(Date.now() / 1000) + 3600;

type Props = React.ComponentProps<typeof StudyComparison>;
type Report = NonNullable<ReturnType<typeof studyPairs>>;
const props: Props = { ...pick, projectId: "example", snapshot };
function fresh() {
  const report: Report = {
    accounted: 7,
    eligibleAnswers: 2,
    verifiedChanges: 2,
    independentlyVerifiedChanges: 0,
    pairs: [
      {
        questionId: panel.questions[0].id,
        baseline: false,
        followUp: true,
        elapsedMs: 21 * 86_400_000,
      },
    ],
    missing: panel.questions
      .slice(1)
      .map(({ id }) => ({ questionId: id, reason: "baseline_not_eligible" })),
  };
  return { panelId, panelVersion: 2, report };
}
type Response = ReturnType<typeof fresh>;
type Deferred = { resolve: (response: unknown) => void; reject: (error: Error) => void };
let requests: Deferred[];
let root: Root;
let container: HTMLElement;
let View: typeof StudyComparison;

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
  vi.clearAllMocks();
  h.current = true;
  h.click = undefined;
  h.actor = ownerId;
  h.expires = expiry;
  requests = [];
  h.read.mockImplementation(
    () => new Promise((resolve, reject) => requests.push({ resolve, reject })),
  );
  offlineDom();
  vi.stubGlobal(
    "fetch",
    vi.fn(() => {
      throw Error("Offline only");
    }),
  );
  h.backend = makeEntityBackend();
  h.backend.state.rev = 1;
  h.backend.state.doc = {
    projects: [
      { id: "example", name: "One" },
      { id: "other", name: "Two" },
    ],
    activeProjectId: "example",
    opportunities: [],
    content: [],
  };
  resetStore();
  await hydrateForUser(ownerId);
  const { createRoot } = await import("react-dom/client");

  View = (await import("./StudyComparison")).StudyComparison;
  root = createRoot(container);
});
afterEach(async () => {
  if (root) await act(async () => root.unmount());
  resetStore();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function markers(name: string) {
  return Array.from(container.getElementsByTagName("*")).filter((node) =>
    node.hasAttribute("data-" + name),
  );
}
function expectHidden() {
  expect(markers("study-comparison")).toHaveLength(0);
  expect(container.textContent).not.toContain(panel.questions[0].id);
}
function expectShown() {
  expect(markers("study-comparison")).toHaveLength(1);
  expect(markers("study-pair")).toHaveLength(1);
  expect(markers("study-missing")).toHaveLength(9);
  expect(markers("study-error")).toHaveLength(0);
  for (const q of panel.questions) expect(container.textContent).toContain(q.id);
  for (const text of [
    ownerId,
    panelId,
    "Private question",
    "Fixture-only Private Client",
    "Test region",
  ])
    expect(container.textContent).not.toContain(text);
}
async function mount(over: Partial<Props> = {}) {
  await act(async () => root.render(createElement(View, { ...props, ...over })));
}
async function toggle() {
  expect(markers("study-open")).toHaveLength(1);
  expect(h.click).toBeTypeOf("function");
  await act(async () => {
    h.click!();
  });
}
async function start() {
  await mount();
  expectHidden();
  expect(h.read).not.toHaveBeenCalled();
  await toggle();
  expect(h.read.mock.calls).toEqual([
    [{ data: { expectedOwnerId: ownerId, projectId: "example", panelId, panelVersion: 2 } }],
  ]);
}
async function finish(data: unknown = fresh(), index = 0) {
  await act(async () => {
    requests[index].resolve(data);
  });
  expect(fetch).not.toHaveBeenCalled();
}
it("reads only on explicit request and hides the report on close without fetching again", async () => {
  await start();
  expectHidden();
  await finish();
  expectShown();
  await toggle();
  expectHidden();
  expect(h.read).toHaveBeenCalledTimes(1);
});
it("hides private server errors and reads once more only on closing and reopening", async () => {
  await start();
  await act(async () => {
    requests[0].reject(new Error("synthetic private detail"));
  });
  expectHidden();
  expect(markers("study-error")).toHaveLength(1);
  expect(container.textContent).not.toContain("synthetic private detail");
  expect(h.read).toHaveBeenCalledTimes(1);
  await toggle();
  expectHidden();
  expect(markers("study-error")).toHaveLength(0);
  expect(h.read).toHaveBeenCalledTimes(1);
  await toggle();
  expect(h.read).toHaveBeenCalledTimes(2);
  await finish(fresh(), 1);
  expectShown();
});
it("cancels a pending read and ignores its late success after reopening", async () => {
  await start();
  await toggle();
  expect(h.read).toHaveBeenCalledTimes(1);
  await toggle();
  expect(h.read).toHaveBeenCalledTimes(2);
  await finish();
  expectHidden();
  await finish(fresh(), 1);
  expectShown();
});
it("does not let a cancelled error replace the next successful comparison", async () => {
  await start();
  await toggle();
  await toggle();
  await finish(fresh(), 1);
  await act(async () => {
    requests[0].reject(new Error("old error"));
  });
  expectShown();
});
it("two immediate clicks cancel without queueing or restarting", async () => {
  await mount();
  await act(async () => {
    h.click!();
    h.click!();
  });
  expect(h.read).toHaveBeenCalledTimes(1);
  await finish();
  expectHidden();
  expect(markers("study-error")).toHaveLength(0);
});
it("rejects a response settled inside one project A to B to A batch", async () => {
  await start();
  const revision = getActiveProjectRevision();
  await act(async () => {
    setActiveProject("other");
    setActiveProject("example");
    requests[0].resolve(fresh());
  });
  expect(getState().activeProjectId).toBe("example");
  expect(getActiveProjectRevision()).toBe(revision + 2);
  expectHidden();
});
it.each(["project", "owner", "epoch", "session", "expiry", "pagehide", "closing", "unmount"])(
  "retires a pending read on %s change",
  async (change) => {
    await start();
    switch (change) {
      case "project":
        await act(async () => setActiveProject("other"));
        break;
      case "owner":
        h.actor = uuid(90);
        await mount();
        break;
      case "epoch":
        await act(async () => {
          resetStore();
          await hydrateForUser(ownerId);
        });
        break;
      case "session":
        h.current = false;
        break;
      case "expiry":
        h.expires = 1;
        await mount();
        break;
      case "pagehide":
        await act(async () => {
          window.dispatchEvent(new Event("pagehide"));
        });
        break;
      case "closing":
        acquireClosingLease().release();
        break;
      case "unmount":
        await act(async () => root.render(null));
        break;
    }
    await finish();
    expectHidden();
    expect(h.read).toHaveBeenCalledTimes(1);
  },
);
it("does not keep a displayed report across project changes or restore it on return", async () => {
  await start();
  await finish();
  expectShown();
  await act(async () => setActiveProject("other"));
  expectHidden();
  await act(async () => setActiveProject("example"));
  expectHidden();
  expect(h.read).toHaveBeenCalledTimes(1);
});
it("drops a pending answer for a previous panel version after the component is rebound", async () => {
  await start();
  await mount({
    panelVersion: 3,
    snapshot: {
      ...snapshot,
      panels: [{ ...panel, version: 3 }],
      reports: [{ ...report, panelVersion: 3 }],
    },
  });
  await finish();
  expectHidden();
  expect(h.read).toHaveBeenCalledTimes(1);
});
it.each(["owner", "expired", "panel owner", "duplicate panel", "duplicate report"])(
  "does not offer a comparison for invalid %s",
  async (kind) => {
    if (kind === "owner") h.actor = uuid(90);
    if (kind === "expired") h.expires = 1;
    const input = { ...snapshot };
    if (kind === "panel owner")
      input.panels = [
        { ...panel, approval: { approvedAt: panel.approval!.approvedAt, approvedBy: uuid(90) } },
      ];
    if (kind === "duplicate panel") input.panels = [panel, panel];
    if (kind === "duplicate report") input.reports = [report, report];
    await mount({ snapshot: input });
    expect(markers("study-open")).toHaveLength(0);
    expect(h.read).not.toHaveBeenCalled();
    expectHidden();
  },
);
const malformed: [string, (r: Response) => void][] = [
  [
    "two pairs from seven accounted slots but only two complete answers",
    ({ report }) => {
      const { questionId } = report.missing.shift()!;
      report.pairs.push({ ...report.pairs[0], questionId });
    },
  ],
  [
    "panel",
    (r) => {
      r.panelId = uuid(55);
    },
  ],
  [
    "panel version",
    (r) => {
      r.panelVersion++;
    },
  ],
  [
    "missing report",
    (r) => {
      Object.assign(r, { report: null });
    },
  ],
  [
    "slot count",
    (r) => {
      r.report.accounted++;
    },
  ],
  [
    "too many reviewed answers",
    (r) => {
      r.report.eligibleAnswers = 3;
    },
  ],
  [
    "pair without two reviewed answers",
    (r) => {
      r.report.eligibleAnswers = 1;
    },
  ],
  [
    "more independently checked changes than verified changes",
    (r) => {
      r.report.independentlyVerifiedChanges = 3;
    },
  ],
  [
    "insufficient changes",
    (r) => {
      r.report.verifiedChanges = 1;
    },
  ],
  [
    "missing question",
    (r) => {
      r.report.missing.pop();
    },
  ],
  [
    "extra question",
    (r) => {
      r.report.missing.push({ ...r.report.missing[1] });
    },
  ],
  [
    "duplicate pair and missing identity",
    (r) => {
      r.report.missing[0].questionId = r.report.pairs[0].questionId;
    },
  ],
  [
    "duplicate missing identity",
    (r) => {
      r.report.missing[0].questionId = r.report.missing[1].questionId;
    },
  ],
  [
    "foreign question",
    (r) => {
      r.report.pairs[0].questionId = "XY-D11";
    },
  ],
  [
    "missing citation verdict",
    (r) => {
      Object.assign(r.report.pairs[0], { baseline: null });
    },
  ],
  [
    "string citation verdict",
    (r) => {
      Object.assign(r.report.pairs[0], { followUp: "false" });
    },
  ],
  [
    "negative elapsed time",
    (r) => {
      r.report.pairs[0].elapsedMs = -1;
    },
  ],
  [
    "additional raw answer",
    (r) => {
      Object.assign(r.report, { answer: "synthetic private detail" });
    },
  ],
];
it.each(malformed)("withholds a malformed %s response", async (_, mutate) => {
  await start();
  const result = fresh();
  mutate(result);
  await finish(result);
  expectHidden();
  expect(markers("study-error")).toHaveLength(1);
  expect(container.textContent).not.toContain("synthetic private detail");
  expect(h.read).toHaveBeenCalledTimes(1);
});
