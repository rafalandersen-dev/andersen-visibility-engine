import { afterEach, beforeEach, it, vi, expect } from "vitest";
import { createElement, act, useLayoutEffect, type ButtonHTMLAttributes } from "react";
import type { Root } from "react-dom/client";
import { DOMImplementation } from "@xmldom/xmldom";
import { makeEntityBackend } from "@/lib/workspace-entities.testkit";
import { getWorkspaceSaveContext, hydrateForUser, resetStore } from "@/lib/store";
import {
  acquireClosingLease,
  resetProducerSessionsForTests,
  type ClosingLease,
} from "@/lib/producer-session";
import { AuthProvider, useAuth } from "@/lib/auth";

const ownerId = "00000000-0000-4000-8000-000000000033";
const otherId = "00000000-0000-4000-8000-000000000034";
const projectId = "sample";
const snapshot = { prompts: [], answers: [] };
const initial = { user: { id: ownerId }, expires_at: Math.floor(Date.now() / 1000) + 3600 };
type SessionEvent = (event: string, session: typeof initial | null) => void;
const h = vi.hoisted(() => ({
  backend: null as unknown as ReturnType<
    typeof import("@/lib/workspace-entities.testkit").makeEntityBackend
  >,
  read: vi.fn(),
  download: vi.fn(),
  currentButton: undefined as ButtonHTMLAttributes<HTMLButtonElement> | undefined,
  event: undefined as SessionEvent | undefined,
  committedUser: undefined as string | undefined,
}));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: {
      getSession: async () => ({ data: { session: initial } }),
      onAuthStateChange: (callback: SessionEvent) => {
        h.event = callback;
        return {
          data: {
            subscription: {
              unsubscribe: () => {
                h.event = undefined;
              },
            },
          },
        };
      },
    },
    rpc: (fn: string, args: Record<string, unknown>) => h.backend.rpc(fn, args),
    from: () => {
      const query = {
        select: () => query,
        eq: () => query,
        maybeSingle: async () => ({ data: null, error: null }),
      };
      return query;
    },
  },
}));
vi.mock("sonner", () => ({ toast: { info: vi.fn(), error: vi.fn(), success: vi.fn() } }));
vi.mock("@/lib/answer-evidence.functions", () => ({ readAnswerEvidenceFn: h.read }));
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({
    getQueryState: () => ({
      data: snapshot,
      status: "success",
      fetchStatus: "idle",
      isInvalidated: false,
      dataUpdatedAt: 100,
      dataUpdateCount: 1,
    }),
  }),
}));
vi.mock("@/components/ui/button", () => ({
  Button: (props: ButtonHTMLAttributes<HTMLButtonElement>) => {
    if ("data-answer-export" in props) h.currentButton = props;
    return createElement("button", { disabled: props.disabled }, props.children);
  },
}));

let root: Root;
let container: HTMLElement;
let finishRead: (snapshot: unknown) => void;
let lease: ClosingLease | undefined;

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
  h.currentButton = undefined;
  h.committedUser = undefined;
  offlineDom();
  vi.stubGlobal(
    "fetch",
    vi.fn(() => {
      throw Error("Offline auth fixture");
    }),
  );
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:synthetic");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  h.backend = makeEntityBackend();
  h.backend.state.rev = 1;
  h.backend.state.doc = {
    projects: [{ id: projectId, name: "Example" }],
    activeProjectId: projectId,
  };
  resetStore();
  resetProducerSessionsForTests();
  await hydrateForUser(ownerId);
  h.read.mockImplementation(
    () =>
      new Promise((resolve) => {
        finishRead = resolve;
      }),
  );
  const { createRoot } = await import("react-dom/client");
  const { AnswerEvidenceDownload } = await import("./AnswerEvidenceDownload");
  function Workspace() {
    const { user } = useAuth();
    useLayoutEffect(() => {
      h.committedUser = user?.id;
    }, [user]);
    if (user?.id !== ownerId) return null;
    return createElement(AnswerEvidenceDownload, {
      ownerId,
      projectId,
      snapshot,
      disabled: false,
      label: "Export",
      className: "",
    });
  }
  root = createRoot(container);
  await act(async () => root.render(createElement(AuthProvider, null, createElement(Workspace))));
  expect(h.committedUser).toBe(ownerId);
  expect(h.event).toBeTypeOf("function");
  expect(h.read).not.toHaveBeenCalled();
});
afterEach(async () => {
  if (root) await act(async () => root.unmount());
  lease?.release();
  lease = undefined;
  resetStore();
  resetProducerSessionsForTests();
  expect(fetch).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function activeClick() {
  expect(h.currentButton?.disabled).toBeFalsy();
  expect(h.currentButton?.onClick).toBeTypeOf("function");
  return h.currentButton!.onClick as unknown as () => void;
}
async function start() {
  const click = activeClick();
  await act(async () => {
    click();
  });
  expect(h.read).toHaveBeenLastCalledWith({ data: { expectedOwnerId: ownerId, projectId } });
}
function noFile() {
  expect(URL.createObjectURL).not.toHaveBeenCalled();
  expect(h.download).not.toHaveBeenCalled();
}

// Let the entire promise chain settle BEFORE React commits the pending auth update.
// The workspace is still the original one, as happens before the layout's reset effect.
const afterMicrotasks = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
async function settleBeforeCommit(transition: () => void) {
  const previous = getWorkspaceSaveContext();
  await act(async () => {
    transition();
    finishRead(structuredClone(snapshot));
    await afterMicrotasks();
    expect(h.committedUser).toBe(ownerId);
    expect(getWorkspaceSaveContext()).toEqual(previous);
  });
}
it("completes one owner download when the session stays unchanged", async () => {
  await start();
  await settleBeforeCommit(() => {});
  expect(h.download).toHaveBeenCalledExactlyOnceWith("milo-answer-evidence-sample.json");
});
it.each(["sign-out", "replacement account", "sign-out and same account re-login"] as const)(
  "retires a read synchronously on %s before the workspace reset or component unmount",
  async (transition) => {
    await start();
    await settleBeforeCommit(() => {
      if (transition !== "replacement account") h.event!("SIGNED_OUT", null);
      if (transition !== "sign-out")
        h.event!("SIGNED_IN", {
          ...initial,
          user: { id: transition === "replacement account" ? otherId : ownerId },
        });
    });
    noFile();
    expect(h.read).toHaveBeenCalledOnce();
  },
);
it("does not issue a new private read from the previous render after sign-out", async () => {
  const click = activeClick();
  await act(async () => {
    h.event!("SIGNED_OUT", null);
    click();
    await afterMicrotasks();
  });
  expect(h.read).not.toHaveBeenCalled();
  noFile();
});
it.each([false, true])(
  "blocks a pending answer download once sign-out starts (auth issued = %s)",
  async (issued) => {
    await start();
    await settleBeforeCommit(() => {
      lease = acquireClosingLease();
      if (issued) lease.markIssued();
    });
    noFile();
  },
);
it("cancelling sign-out permits a new click but does not restore the retired read", async () => {
  await start();
  await settleBeforeCommit(() => {
    lease = acquireClosingLease();
    lease.release();
  });
  noFile();
  await start();
  expect(h.read).toHaveBeenCalledTimes(2);
  await settleBeforeCommit(() => {});
  expect(h.download).toHaveBeenCalledOnce();
});
