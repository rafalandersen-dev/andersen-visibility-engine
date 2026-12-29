import { acquireClosingLease } from "@/lib/producer-session";
import { afterEach, beforeEach, it, vi, expect } from "vitest";
import { createElement, act, type ButtonHTMLAttributes } from "react";
import type { Root } from "react-dom/client";
import { DOMImplementation } from "@xmldom/xmldom";
import { lockedPanelDocument } from "@/lib/citation-panel-fixture";
import { lockedPanelSchema, type CitationReport } from "@/lib/citation-protocol";
import { discoveryCoverage } from "@/lib/discovery-coverage";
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
  download: vi.fn(),
  click: undefined as undefined | (() => Promise<void>),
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
vi.mock("@/lib/discovery-coverage.functions", () => ({ readDiscoveryCoverageFn: h.read }));
vi.mock("@/lib/auth", () => ({
  useAuth: () => ({
    user: { id: ownerId },
    session: { user: { id: ownerId }, expires_at: expiry },
    loading: false,
    isCurrentSession: () => h.current,
  }),
}));
vi.mock("@/components/ui/button", () => ({
  Button: (props: ButtonHTMLAttributes<HTMLButtonElement>) => {
    h.click = props.onClick as unknown as () => Promise<void>;
    return createElement("button", { disabled: props.disabled }, props.children);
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
  outcomes: { complete: 1, failed: 1, truncated: 1, missed: 1, protocol_deviant: 1 },
};
const snapshot = { panels: [panel], reports: [report], erasureOverflow: 0 };
const expiry = Math.floor(Date.now() / 1000) + 3600;
const counts = discoveryCoverage(snapshot, pick)!;
let root: Root;
let container: HTMLElement;
let blobs: Blob[];
let settle: (data: unknown) => void;
let pending: Promise<void>;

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
      click: () => {
        if (name === "a") h.download((node as HTMLAnchorElement).download);
      },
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
  blobs = [];
  offlineDom();
  vi.stubGlobal(
    "fetch",
    vi.fn(() => {
      throw Error("Offline only");
    }),
  );
  vi.spyOn(URL, "createObjectURL").mockImplementation((value) => {
    blobs.push(value as Blob);
    return "blob:local-test";
  });
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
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
  const { DiscoveryCoverageDownload } = await import("./DiscoveryCoverageDownload");
  root = createRoot(container);
  await act(async () =>
    root.render(
      createElement(DiscoveryCoverageDownload, { ...pick, projectId: "example", snapshot }),
    ),
  );
  expect(h.click).toBeTypeOf("function");
  h.read.mockImplementation(
    () =>
      new Promise((resolve) => {
        settle = resolve;
      }),
  );
  await act(async () => {
    pending = h.click!();
  });
  expect(h.read.mock.calls).toEqual([
    [{ data: { expectedOwnerId: ownerId, projectId: "example", panelId, panelVersion: 2 } }],
  ]);
});
afterEach(async () => {
  if (root) await act(async () => root.unmount());
  resetStore();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
async function finish(data: unknown = counts) {
  await act(async () => {
    settle(data);
    await pending;
  });
  expect(fetch).not.toHaveBeenCalled();
}
it("saves only exact validated counts while the original project is current", async () => {
  await finish();
  expect(h.download).toHaveBeenCalledWith("milo-study-coverage.json");
  expect(blobs).toHaveLength(1);
  const output = await blobs[0].text();
  expect(JSON.parse(output)).toEqual(counts);
  for (const secret of [
    ownerId,
    panelId,
    "Private Client",
    "Test region",
    "Private question",
    "example",
    "2026-09-",
  ])
    expect(output).not.toContain(secret);
});
it("blocks a pending download after changing project", async () => {
  await act(async () => setActiveProject("other"));
  await finish();
  expect(h.download).not.toHaveBeenCalled();
  expect(blobs).toHaveLength(0);
});
it("blocks a pending download after changing away and back in separate renders", async () => {
  await act(async () => setActiveProject("other"));
  await act(async () => setActiveProject("example"));
  await finish();
  expect(h.download).not.toHaveBeenCalled();
  expect(blobs).toHaveLength(0);
});
it("blocks a pending download after changing away and back in one React batch", async () => {
  const first = getActiveProjectRevision();
  await act(async () => {
    setActiveProject("other");
    setActiveProject("example");
  });
  expect(getState().activeProjectId).toBe("example");
  expect(getActiveProjectRevision()).toBe(first + 2);
  await finish();
  expect(h.download).not.toHaveBeenCalled();
  expect(blobs).toHaveLength(0);
});
it("refuses extra fields before constructing a private download", async () => {
  await finish({ ...counts, rawAnswer: "Owner-only content" });
  expect(h.download).not.toHaveBeenCalled();
  expect(blobs).toHaveLength(0);
});
it("requires a fresh review after valid counts change", async () => {
  await finish({ ...counts, excluded: 2 });
  expect(h.download).not.toHaveBeenCalled();
  expect(blobs).toHaveLength(0);
  expect(container.textContent).toContain("40");
});
it("checks the selection again if a response settles inside the project-switch batch", async () => {
  await act(async () => {
    setActiveProject("other");
    setActiveProject("example");
    settle(counts);
    await pending;
  });
  expect(h.download).not.toHaveBeenCalled();
  expect(blobs).toHaveLength(0);
});
it.each([false, true])(
  "rechecks a changed preview on confirmation, switched away and back = %s",
  async (switched) => {
    const updated = { ...counts, excluded: 2 };
    await finish(updated);
    expect(h.download).not.toHaveBeenCalled();
    if (switched)
      await act(async () => {
        setActiveProject("other");
        setActiveProject("example");
      });
    await act(async () => {
      pending = h.click!();
    });
    await finish(updated);
    expect(h.read).toHaveBeenCalledTimes(2);
    expect(h.download).toHaveBeenCalledTimes(switched ? 0 : 1);
    expect(blobs).toHaveLength(switched ? 0 : 1);
    if (!switched) expect(JSON.parse(await blobs[0].text())).toEqual(updated);
  },
);
it("expires a pending request when the owner session is reset", async () => {
  await act(async () => {
    resetStore();
    await hydrateForUser(ownerId);
  });
  await finish();
  expect(h.download).not.toHaveBeenCalled();
  expect(blobs).toHaveLength(0);
});
it("discards a response after the page is hidden", async () => {
  await act(async () => {
    window.dispatchEvent(new Event("pagehide"));
  });
  await finish();
  expect(h.download).not.toHaveBeenCalled();
  expect(blobs).toHaveLength(0);
});
it("retires the count read as soon as the auth observer reports a change", async () => {
  h.current = false;
  await finish();
  expect(h.download).not.toHaveBeenCalled();
  expect(blobs).toHaveLength(0);
});
it.each([true, false])("retires counts across sign-out, cancelled = %s", async (cancelled) => {
  const close = acquireClosingLease();
  try {
    if (cancelled) close.release();
    else close.markIssued();
    await finish();
    expect(h.download).not.toHaveBeenCalled();
    expect(blobs).toHaveLength(0);
  } finally {
    close.release();
  }
});
