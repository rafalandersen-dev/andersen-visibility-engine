import { afterEach, beforeEach, it, vi, expect } from "vitest";
import { createElement, act, type ButtonHTMLAttributes } from "react";
import type { Root } from "react-dom/client";
import { DOMImplementation } from "@xmldom/xmldom";
import {
  analyzeAnswer,
  type AnswerEvidence,
  type EvidencePrompt,
  type EvidenceRow,
} from "@/lib/answer-evidence";
import { makeEntityBackend } from "@/lib/workspace-entities.testkit";
import {
  setActiveProject,
  hydrateForUser,
  getActiveProjectRevision,
  resetStore,
} from "@/lib/store";

const h = vi.hoisted(() => ({
  backend: null as unknown as ReturnType<
    typeof import("@/lib/workspace-entities.testkit").makeEntityBackend
  >,
  client: { getQueryState: vi.fn(), setQueryData: vi.fn(), invalidateQueries: vi.fn() },
  read: vi.fn(),
  download: vi.fn(),
  busy: vi.fn(),
  button: undefined as ButtonHTMLAttributes<HTMLButtonElement> | undefined,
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
vi.mock("@tanstack/react-query", () => ({ useQueryClient: () => h.client }));
vi.mock("@/lib/answer-evidence.functions", () => ({ readAnswerEvidenceFn: h.read }));
vi.mock("@/lib/auth", () => ({
  useAuth: () => ({
    user: { id: ownerId, email: privateEmail },
    session: { user: { id: ownerId, email: privateEmail }, expires_at: expiry },
    loading: false,
    isCurrentSession: () => true,
  }),
}));
vi.mock("@/components/ui/button", () => ({
  Button: (props: ButtonHTMLAttributes<HTMLButtonElement>) => {
    if ("data-answer-export" in props) h.button = props;
    return createElement("button", { disabled: props.disabled }, props.children);
  },
}));

const uuid = (n: number) => "abcd0000-0000-4000-8000-" + String(n).padStart(12, "0");
const ownerId = uuid(1),
  projectId = "example",
  privateEmail = "synthetic-owner@example.invalid";
const createdAt = "2024-01-03T08:30:00Z";
const prompt: EvidencePrompt = {
  id: uuid(2),
  revision: 1,
  createdAt,
  data: {
    prompt: "Synthetic discovery question?",
    intent: "discovery",
    source: "manual",
    market: "SE",
    language: "en",
    brand: "Sample",
    websiteUrl: "https://sample.example.com",
    competitorUrls: [],
    active: true,
  },
};
function answer(n: number, extra: Partial<AnswerEvidence>): EvidenceRow {
  const input: AnswerEvidence = {
    promptId: prompt.id,
    promptRevision: 1,
    surface: "Fixture",
    mode: "consumer-web",
    method: "manual",
    modelVersion: null,
    capturedAt: createdAt,
    status: "complete",
    rawAnswer: "Synthetic answer " + n,
    citations: [],
    citationsComplete: false,
    failure: null,
    reportedCostUsd: null,
    sourceUrl: null,
    supersedesId: null,
    ...extra,
  };
  return {
    id: uuid(n),
    createdAt,
    hash: String(n).repeat(64),
    input,
    prompt,
    analysis: analyzeAnswer(input, prompt),
  };
}
function fixture() {
  return {
    prompts: [structuredClone(prompt), { ...structuredClone(prompt), revision: 2 }],
    answers: [
      answer(3, {}),
      answer(4, { supersedesId: uuid(3), citationsComplete: true }),
      answer(5, {
        status: "failed",
        failure: "Unavailable",
        rawAnswer: "",
        captureContext: { slot: { questionId: "XX-D01", round: 1 } },
      }),
    ],
  };
}
type Snapshot = ReturnType<typeof fixture>;
let snapshot: Snapshot;
let expiry: number;
let root: Root;
let container: HTMLElement;
let blobs: Blob[];
let query: {
  data: Snapshot;
  status: string;
  fetchStatus: string;
  isInvalidated: boolean;
  dataUpdatedAt: number;
  dataUpdateCount: number;
};
let requests: { resolve: (value: unknown) => void; reject: (reason: Error) => void }[];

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

async function render(disabled = false) {
  const { AnswerEvidenceDownload } = await import("./AnswerEvidenceDownload");
  h.button = undefined;
  await act(async () =>
    root.render(
      createElement(AnswerEvidenceDownload, {
        ownerId,
        projectId,
        snapshot,
        disabled,
        className: "fixture",
        label: "Export all prompts and evidence",
        onBusyChange: h.busy,
      }),
    ),
  );
}
beforeEach(async () => {
  vi.clearAllMocks();
  blobs = [];
  requests = [];
  offlineDom();
  vi.stubGlobal(
    "fetch",
    vi.fn(() => {
      throw Error("offline fixture");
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
      { id: projectId, name: "Example" },
      { id: "other", name: "Other" },
    ],
    activeProjectId: projectId,
  };
  resetStore();
  await hydrateForUser(ownerId);
  snapshot = fixture();
  expiry = Math.floor(Date.now() / 1000) + 3600;
  query = {
    data: snapshot,
    status: "success",
    fetchStatus: "idle",
    isInvalidated: false,
    dataUpdatedAt: Date.now(),
    dataUpdateCount: 1,
  };
  h.client.getQueryState.mockImplementation((key: unknown) => {
    expect(key).toEqual(["answer-evidence", ownerId, projectId]);
    return query;
  });
  h.read.mockImplementation(
    () => new Promise((resolve, reject) => requests.push({ resolve, reject })),
  );
  const { createRoot } = await import("react-dom/client");
  root = createRoot(container);
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  await render();
  expect(h.read).not.toHaveBeenCalled();
});
afterEach(async () => {
  try {
    if (root) await act(async () => root.unmount());
    expect(fetch).not.toHaveBeenCalled();
    expect(h.client.setQueryData).not.toHaveBeenCalled();
    expect(h.client.invalidateQueries).not.toHaveBeenCalled();
  } finally {
    resetStore();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
function handler() {
  expect(h.button?.onClick).toBeTypeOf("function");
  expect(h.button?.disabled).toBeFalsy();
  return h.button!.onClick as unknown as () => void;
}
async function press() {
  const click = handler();
  await act(async () => {
    click();
  });
}
async function finish(value: unknown = fixture(), index = 0) {
  await act(async () => {
    requests[index].resolve(value);
  });
}
function noFile() {
  expect(h.download).not.toHaveBeenCalled();
  expect(blobs).toHaveLength(0);
}
it("reads once and preserves every prompt, correction, failed study answer and unknown value in the owner export", async () => {
  const click = handler();
  await act(async () => {
    click();
    click();
  });
  expect(h.read.mock.calls).toEqual([[{ data: { expectedOwnerId: ownerId, projectId } }]]);
  noFile();
  expect(h.busy.mock.calls).toEqual([[true]]);
  await finish();
  expect(h.busy.mock.calls).toEqual([[true], [false]]);
  expect(h.download.mock.calls).toEqual([["milo-answer-evidence-example.json"]]);
  expect(blobs).toHaveLength(1);
  const text = await blobs[0].text();
  expect(JSON.parse(text)).toEqual({
    format: "milo-owner-answer-evidence-v1",
    projectId,
    verified: false,
    exportedAt: new Date().toISOString(),
    ...fixture(),
  });
  expect(text).not.toContain(privateEmail);
  expect(text).not.toContain(ownerId);
  await vi.advanceTimersByTimeAsync(2000);
  expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:local-test");
});
it.each(["deleted", "same count, different text", "prompt only", "capture context"] as const)(
  "a different tab changed evidence (%s): wait for a reviewed refresh",
  async (change) => {
    const fresh = fixture();
    if (change === "deleted") fresh.answers.pop();
    if (change === "same count, different text") fresh.answers[1].input.rawAnswer = "Replacement";
    if (change === "prompt only") fresh.prompts[1].data.prompt = "Revised";
    if (change === "capture context")
      fresh.answers[2].input.captureContext = { slot: { questionId: "XX-D01", round: 2 } };
    await press();
    await finish(fresh);
    noFile();
    expect(snapshot).toEqual(fixture());
    expect(h.read).toHaveBeenCalledOnce();
    snapshot = fresh;
    query = { ...query, data: fresh, dataUpdatedAt: query.dataUpdatedAt + 1 };
    await render();
    noFile();
    await press();
    await finish(structuredClone(fresh), 1);
    expect(h.download).toHaveBeenCalledOnce();
    expect(JSON.parse(await blobs[0].text())).toMatchObject(fresh);
  },
);
it("does not start while disabled and retires a request if disabled while waiting", async () => {
  await render(true);
  expect(h.button?.disabled).toBe(true);
  expect(h.read).not.toHaveBeenCalled();
  await render(false);
  await press();
  await render(true);
  expect(h.busy).toHaveBeenLastCalledWith(false);
  await finish();
  noFile();
});
it.each([
  { fetchStatus: "paused" },
  { fetchStatus: "fetching" },
  { status: "error" },
  { isInvalidated: true },
  { dataUpdatedAt: 0 },
  { dataUpdateCount: 2 },
])("a changed query during the read cannot release a file after reconnect: %j", async (change) => {
  await press();
  const original = query;
  query = { ...query, ...change };
  await finish();
  query = original;
  await render();
  noFile();
  expect(h.read).toHaveBeenCalledOnce();
});
it("checks the live selection when the project switches away and back within one React batch", async () => {
  const first = getActiveProjectRevision();
  await press();
  await act(async () => {
    setActiveProject("other");
    setActiveProject(projectId);
    requests[0].resolve(fixture());
  });
  expect(getActiveProjectRevision()).toBe(first + 2);
  noFile();
});
it("rejects a response after sign-out and sign-in by the same user", async () => {
  await press();
  await act(async () => {
    resetStore();
    await hydrateForUser(ownerId);
  });
  await finish();
  noFile();
});
it("does not resume a pending private download after hiding the page", async () => {
  await press();
  await act(async () => {
    window.dispatchEvent(new Event("pagehide"));
  });
  await finish();
  noFile();
});
it("never falls back to the cached copy when the request fails", async () => {
  await press();
  await act(async () => requests[0].reject(Error("Offline")));
  noFile();
  await press();
  await finish(fixture(), 1);
  expect(h.download).toHaveBeenCalledOnce();
});
it("a late timed-out response cannot complete a newer request", async () => {
  await press();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(30000);
  });
  noFile();
  await press();
  await finish();
  noFile();
  await finish(fixture(), 1);
  expect(h.download).toHaveBeenCalledOnce();
});
it("never starts or queues a read from a paused query", async () => {
  query = { ...query, fetchStatus: "paused" };
  await press();
  query = { ...query, fetchStatus: "idle" };
  await render();
  expect(h.read).not.toHaveBeenCalled();
  noFile();
});
it("checks session expiry again before creating a file", async () => {
  expiry = Math.floor(Date.now() / 1000) + 2;
  await render();
  await press();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(3000);
  });
  await finish();
  noFile();
});
it("rejects unexpected server fields without caching them", async () => {
  await press();
  await finish({ ...fixture(), email: privateEmail });
  noFile();
  expect(container.textContent).not.toContain(privateEmail);
});
it("releases the parent controls and revokes the URL if the browser rejects a download", async () => {
  h.download.mockImplementationOnce(() => {
    throw Error("Download unavailable");
  });
  await press();
  await finish();
  expect(h.download).toHaveBeenCalledOnce();
  expect(h.busy).toHaveBeenLastCalledWith(false);
  await vi.advanceTimersByTimeAsync(2000);
  expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:local-test");
  expect(document.getElementsByTagName("a").length).toBe(0);
});
