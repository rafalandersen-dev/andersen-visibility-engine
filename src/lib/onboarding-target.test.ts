import { continuityCopy } from "@/i18n/onboarding-continuity";
import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { makeEntityBackend } from "./workspace-entities.testkit";

// Execute the real completion controls and store. The hook cells model a tab
// restored from session storage. Only the owner, navigation and RPCs are synthetic.
const h = vi.hoisted(() => ({
  backend: null as unknown as ReturnType<typeof makeEntityBackend>,
  cells: [] as unknown[],
  index: 0,
  effects: [] as (() => void)[],
  navigate: vi.fn(),
  error: vi.fn(),
  remove: vi.fn(),
  generate: vi.fn(),
  calendar: vi.fn(),
  audit: vi.fn(),
}));
vi.mock("react", async (load) => ({
  ...(await load<typeof import("react")>()),
  useRef: (value: unknown) => (h.cells[h.index++] ??= { current: value }),
  useState: (value: unknown) => {
    const i = h.index++;
    if (!(i in h.cells)) h.cells[i] = typeof value === "function" ? value() : value;
    return [
      h.cells[i],
      (next: unknown) => {
        h.cells[i] = typeof next === "function" ? next(h.cells[i]) : next;
      },
    ];
  },
  useEffect: (effect: () => void) => h.effects.push(effect),
}));
vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: unknown) => ({
    options,
    useSearch: () => ({ copyFix: "areaMissing" }),
  }),
  useNavigate: () => h.navigate,
}));
vi.mock("@/lib/auth", () => ({ useAuth: () => ({ user: { id: "owner" }, isOwner: false }) }));
vi.mock("@/i18n", () => ({
  useAppLanguage: () => "en",
  translate: (_: string, key: string) => key,
}));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: { rpc: (fn: string, args: Record<string, unknown>) => h.backend.rpc(fn, args) },
}));
vi.mock("./entitlements.functions", () => ({
  getMyEntitlementFn: async () => ({ entitlement: { planId: "freePreview" } }),
}));
vi.mock("sonner", () => ({ toast: { error: h.error, message: vi.fn(), success: vi.fn() } }));
vi.mock("@/lib/ai.functions", () => ({
  scanWebsiteFn: vi.fn(),
  readSetupTopicAccessFn: vi.fn(async () => ({ available: true })),
}));
vi.mock("@/lib/mock-ai", () => ({
  generateSeoOpportunities: h.generate,
  generateContentCalendar: h.calendar,
  runSiteAudit: h.audit,
}));
vi.mock("@/components/CreateContentDialog", () => ({ defaultAssetTypeFor: vi.fn() }));
vi.mock("@/components/ProjectKnowledgePanel", () => ({ ProjectKnowledgePanel: () => null }));
vi.mock("@/components/PublicAuditHandoff", () => ({ AuditHandoffReview: () => null }));

import { Route } from "../routes/_authenticated/app.onboarding";
import { getState, hydrateForUser, resetStore, saveWorkspaceNow, setState } from "./store";

type Props = {
  children?: ReactNode;
  onClick?: () => void;
  onChange?: (e: { target: { checked: boolean } }) => void;
  type?: string;
  role?: string;
};
function elements(node: ReactNode): Props[] {
  return Children.toArray(node).flatMap((el) =>
    isValidElement<Props>(el) ? [el.props, ...elements(el.props.children)] : [],
  );
}
const text = (el: Props) =>
  Children.toArray(el.children)
    .filter((s) => typeof s === "string")
    .join("")
    .trim();
const click = (rows: Props[], label: string) => {
  const button = rows.find((row) => row.onClick && text(row) === label);
  if (!button) throw Error("Missing control: " + label);
  button.onClick!();
};
const draftKey = "milo_onboarding_draft_v1:owner";
function renderWizard() {
  const page = (Route.options.component as () => ReactElement)();
  h.index = 0;
  return elements((page.type as (props: unknown) => ReactElement)(page.props));
}
function restore(review = false, consent = false) {
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) =>
      key === draftKey
        ? JSON.stringify({
            projectId: "A",
            completed: !review || consent,
            review,
            data: {
              appLanguage: "en",
              websiteUrl: "https://old-form.example",
              services: [{ name: "Old service", kind: "Service" }],
            },
          })
        : null,
    removeItem: h.remove,
    setItem: vi.fn(),
  });
  renderWizard();
  h.effects.splice(0).forEach((effect) => effect());
  return renderWizard();
}
async function authorizeTopics(review = false) {
  vi.stubGlobal("navigator", { locks: { request: vi.fn() } });
  const waiting = restore(review, true);
  expect(waiting.find((row) => row.type === "checkbox")).toBeUndefined();
  h.effects.splice(0).forEach((effect) => effect());
  await Promise.resolve();
  const rows = renderWizard();
  rows.find((row) => row.type === "checkbox")!.onChange!({ target: { checked: true } });
  return renderWizard();
}

beforeEach(async () => {
  resetStore();
  vi.clearAllMocks();
  h.cells = [];
  h.effects = [];
  h.backend = makeEntityBackend();
  h.backend.state.doc = {
    projects: [
      { id: "A", name: "Restored", setupComplete: true },
      { id: "B", name: "Other", setupComplete: true },
    ],
    activeProjectId: "A",
    services: [{ id: "onlyB", projectId: "B", name: "Other service" }],
  };
  // The other tab selected B after this tab saved A's completion.
  vi.stubGlobal("window", {
    location: { search: "" },
    localStorage: { getItem: () => "B", setItem: vi.fn() },
  });
  await hydrateForUser("owner");
  expect(getState().activeProjectId).toBe("B");
  h.navigate.mockImplementation(() => expect(getState().activeProjectId).toBe("A"));
});
afterEach(() => {
  resetStore();
  vi.unstubAllGlobals();
});

it.each([
  ["Add a service", "/app/services"],
  ["Go to Today", "/app/today"],
  ["Review this task in Milo", "/app/plan"],
  ["knowledge.ui.finishLater", "/app/setup"],
])("reselects the restored project before %s", (label, to) => {
  const review = label === "knowledge.ui.finishLater";
  click(restore(review), label);
  expect(h.navigate).toHaveBeenCalledWith(expect.objectContaining({ to }));
  expect(h.remove.mock.calls).toEqual(review ? [] : [[draftKey]]);
});

it.each([
  ["", "", "Open project setup", "/app/setup"],
  ["https://project-a.example", "", "Open project setup", "/app/setup"],
  ["https://project-a.example", "Visitors", "Open connections", "/app/connect"],
])(
  "uses A's confirmed website (%s) and audience (%s)",
  async (websiteUrl, targetAudience, label, to) => {
    resetStore();
    h.backend.state.doc = {
      projects: [
        { id: "A", name: "Restored", setupComplete: true, websiteUrl, targetAudience },
        { id: "B", name: "Other", setupComplete: true },
      ],
      activeProjectId: "A",
      services: [{ id: "a", projectId: "A", name: "A service" }],
    };
    await hydrateForUser("owner");
    expect(getState().activeProjectId).toBe("B");
    click(restore(), label);
    expect(h.navigate).toHaveBeenCalledWith(expect.objectContaining({ to }));
    expect(h.remove.mock.calls).toEqual([[draftKey]]);
  },
);

it("uses only confirmed services to recommend a next step", () => {
  setState((s) => ({
    ...s,
    services: [...s.services, { ...s.services[0], projectId: "A", id: "optimistic" }],
  }));
  click(restore(), "Add a service");
  expect(h.navigate).toHaveBeenCalledWith({ to: "/app/services" });
});

async function rejectReview(label: string) {
  resetStore();
  h.backend.state.doc = {
    projects: [
      { id: "A", name: "Reviewed", setupComplete: false },
      { id: "B", name: "Other", setupComplete: true },
    ],
    services: [{ id: "a", projectId: "A", name: "Old service", kind: "Service" }],
    activeProjectId: "A",
  };
  await hydrateForUser("owner");
  h.backend.state.errors.apply = { message: "offline" };
  click(restore(true), label);
  await vi.waitFor(() => expect(h.error).toHaveBeenCalledWith("onboarding.toast.saveError"));
  delete h.backend.state.errors.apply;
  expect(h.backend.state.batches).toEqual([]);
  expect(h.backend.state.doc?.projects).toContainEqual(
    expect.objectContaining({ id: "A", setupComplete: false }),
  );
  const pending = getState().projects.find((p) => p.id === "A")!;
  expect(pending.setupComplete).toBe(true);
  expect(pending.onboardingCompletedAt).toBeTruthy();
  const retry = renderWizard();
  expect(retry.some((row) => row.role === "alert")).toBe(false);
  expect(retry.map(text)).not.toContain("Go to Today");
  return { retry, pending };
}

it.each(["knowledge.ui.continue", "knowledge.ui.skip"])(
  "retries only the exact optimistic review row after a failed %s write",
  async (label) => {
    const { retry, pending } = await rejectReview(label);
    click(retry, label);
    await vi.waitFor(() => expect(renderWizard().map(text)).toContain("Go to Today"));
    expect(getState().projects.find((p) => p.id === "A")).toBe(pending);
    expect(getState().projects.map((p) => p.id)).toEqual(["A", "B"]);
    expect(h.backend.state.batches.flatMap((b) => b.upserts).map((u) => u.data)).toEqual([pending]);
    expect(h.error).toHaveBeenCalledTimes(1);
    expect(h.generate).not.toHaveBeenCalled();
    expect(h.audit).not.toHaveBeenCalled();
    expect(h.navigate).not.toHaveBeenCalled();
    expect(h.remove).not.toHaveBeenCalled();
  },
);

it.each(["deleted", "replaced", "new session", "new owner"])(
  "blocks a failed review retry after the project or session changed (%s)",
  async (cause) => {
    const { retry } = await rejectReview("knowledge.ui.continue");
    if (cause === "deleted" || cause === "replaced") {
      setState((s) => ({
        ...s,
        projects:
          cause === "deleted"
            ? s.projects.filter((p) => p.id !== "A")
            : s.projects.map((p) => (p.id === "A" ? { ...p } : p)),
      }));
    } else {
      resetStore();
      await hydrateForUser(cause === "new owner" ? "other" : "owner");
    }
    click(retry, "knowledge.ui.skip");
    expect(h.error).toHaveBeenLastCalledWith("knowledge.ui.projectChanged");
    expect(renderWizard().find((row) => row.role === "alert")?.children).toBe(
      "knowledge.ui.projectChanged",
    );
    expect(h.backend.state.batches).toEqual([]);
    expect(h.generate).not.toHaveBeenCalled();
    expect(h.navigate).not.toHaveBeenCalled();
    expect(h.remove).not.toHaveBeenCalled();
  },
);

const startAI = "Suggest topics with AI";
it.each([true, false])(
  "blocks a stale AI click without recreating A (review %s)",
  async (review) => {
    const rows = await authorizeTopics(review);
    setState((s) => ({ ...s, projects: s.projects.filter((p) => p.id !== "A") }));
    click(rows, startAI);
    expect(h.error).toHaveBeenCalledWith("knowledge.ui.projectChanged");
    expect(h.generate).not.toHaveBeenCalled();
    expect(h.audit).not.toHaveBeenCalled();
    expect(h.navigate).not.toHaveBeenCalled();
    expect(h.remove).not.toHaveBeenCalled();
    expect(getState().projects.map((p) => p.id)).toEqual(["B"]);
    expect(h.backend.state.batches).toEqual([]);
  },
);

it("does not scan a site or redirect another project on topic failure", async () => {
  setState((s) => ({
    ...s,
    projects: s.projects.map((p) =>
      p.id === "A" ? { ...p, websiteUrl: "https://confirmed.example" } : p,
    ),
  }));
  await saveWorkspaceNow();
  const initial = getState();
  const activeAtStart: string[] = [];
  h.generate.mockImplementationOnce(async () => {
    activeAtStart.push(getState().activeProjectId);
    setState((s) => ({ ...s, activeProjectId: "B" }));
    throw new Error("plan unavailable");
  });
  click(await authorizeTopics(), startAI);
  await vi.waitFor(() => expect(h.error).toHaveBeenCalledWith("knowledge.ui.projectChanged"));
  expect(h.navigate).not.toHaveBeenCalled();
  expect(activeAtStart).toEqual(["A"]);
  expect(h.generate.mock.calls).toEqual([["A", { expectedSetupOwnerId: "owner" }]]);
  expect(h.audit).not.toHaveBeenCalled();
  expect(h.calendar).not.toHaveBeenCalled();
  expect(getState().projects).toEqual(initial.projects);
  expect(getState().services).toEqual(initial.services);
  expect(getState().activeProjectId).toBe("B");
  expect(h.remove).not.toHaveBeenCalled();
});

it("stops subsequent AI and fallback navigation if A disappears mid-request", async () => {
  h.generate.mockImplementationOnce(async () => {
    setState((s) => ({
      ...s,
      activeProjectId: "B",
      projects: s.projects.filter((p) => p.id !== "A"),
    }));
  });
  click(await authorizeTopics(), startAI);
  await vi.waitFor(() => expect(h.error).toHaveBeenCalledWith("knowledge.ui.projectChanged"));
  expect(h.generate.mock.calls).toEqual([["A", { expectedSetupOwnerId: "owner" }]]);
  expect(h.calendar).not.toHaveBeenCalled();
  expect(h.audit).not.toHaveBeenCalled();
  expect(h.navigate).not.toHaveBeenCalled();
  expect(h.remove).not.toHaveBeenCalled();
});

it.each(["removed", "changed owner", "new session", "rejected edit"])(
  "keeps the draft and refuses a stale completion click after %s",
  async (cause) => {
    const rows = restore();
    if (cause === "removed")
      setState((s) => ({ ...s, projects: s.projects.filter((p) => p.id !== "A") }));
    else if (cause === "rejected edit") {
      setState((s) => ({
        ...s,
        projects: s.projects.map((p) => (p.id === "A" ? { ...p, name: "Unconfirmed" } : p)),
      }));
      h.backend.state.errors.apply = { message: "offline" };
      await expect(saveWorkspaceNow()).rejects.toBeTruthy();
    } else {
      resetStore();
      await hydrateForUser(cause === "new session" ? "owner" : "other");
    }
    click(rows, "Go to Today");
    expect(h.error).toHaveBeenCalledWith("knowledge.ui.projectChanged");
    expect(h.navigate).not.toHaveBeenCalled();
    expect(h.remove).not.toHaveBeenCalled();
    expect(getState().activeProjectId).toBe("B");
  },
);

it("does not restore a missing completed project as a fresh setup for B", async () => {
  resetStore();
  h.backend.state.doc = { projects: [{ id: "B", name: "Other" }], activeProjectId: "B" };
  await hydrateForUser("owner");
  const rows = restore();
  expect(rows.find((row) => row.role === "alert")?.children).toBe("knowledge.ui.projectChanged");
  expect(h.navigate).not.toHaveBeenCalled();
  expect(h.remove).not.toHaveBeenCalled();
});
