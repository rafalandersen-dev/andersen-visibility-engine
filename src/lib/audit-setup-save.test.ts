import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { makeEntityBackend } from "./workspace-entities.testkit";

// Real route, draft effects, completion controls and store. Only browser state,
// authentication and the workspace backend are synthetic.
const h = vi.hoisted(() => ({
  backend: null as unknown as ReturnType<typeof makeEntityBackend>,
  cells: [] as unknown[],
  index: 0,
  effects: [] as (() => void)[],
  navigate: vi.fn(),
  error: vi.fn(),
  auditRef: "ab".repeat(16) as string | undefined,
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
    useSearch: () => ({ audit: h.auditRef }),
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
vi.mock("@/lib/ai.functions", () => ({ scanWebsiteFn: vi.fn() }));
vi.mock("@/lib/mock-ai", () => ({
  generateSeoOpportunities: h.generate,
  generateContentCalendar: h.calendar,
  runSiteAudit: h.audit,
}));
vi.mock("@/components/CreateContentDialog", () => ({ defaultAssetTypeFor: vi.fn() }));
vi.mock("@/components/ProjectKnowledgePanel", () => ({ ProjectKnowledgePanel: () => null }));
vi.mock("@/components/PublicAuditHandoff", () => ({ AuditHandoffReview: () => null }));

import { Route } from "../routes/_authenticated/app.onboarding";
import { auditSaveDeps, getState, hydrateForUser, resetStore, updateProject } from "./store";
import { saveReviewedAudit, type AuditFirstAction } from "./public-audit-handoff";

type Props = {
  children?: ReactNode;
  onClick?: () => void;
  onSetupProject?: (action: AuditFirstAction, projectId?: string) => void;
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
const ref = "ab".repeat(16);
const action: AuditFirstAction = {
  category: "entityClarity",
  observedAt: "2026-11-20T10:00:00.000Z",
  url: "https://shop.example",
  observation: "No business name",
  recommendation: "Show the business name",
  businessName: "Example",
  pageVerified: true,
};
const services = [
  { name: "  Styling  ", description: "  First  ", kind: "Service", priority: "High" },
  { name: "STYLING", description: "Second", kind: "Service", priority: "Low" },
  { name: "Styling", kind: "Product", priority: "Medium" },
  { name: "  ", kind: "Service", priority: "Medium" },
];
const draftKey = (id = "new") => `milo_onboarding_draft_v1:owner:audit:${ref}:${id}`;
const save = "Review and save the project";
const invoke = (el: ReactElement) => (el.type as (props: unknown) => ReactElement)(el.props);
function render() {
  h.index = 0;
  h.effects = [];
  const page = (Route.options.component as () => ReactElement)();
  const shell = invoke(page);
  return elements(h.auditRef && h.cells[0] ? invoke(shell) : shell);
}
function open(id?: string) {
  h.cells = [];
  render().find((row) => row.onSetupProject)!.onSetupProject!(action, id);
  render();
  h.effects.splice(0).forEach((effect) => effect());
  return render();
}
function draft(projectId?: string) {
  sessionStorage.setItem(
    draftKey(projectId),
    JSON.stringify({
      projectId,
      step: 7,
      data: { websiteUrl: action.url, appLanguage: "en", businessName: "Example", services },
    }),
  );
}
function handoff(patch: Record<string, unknown> = {}) {
  window.localStorage.setItem(
    "milo_audit_handoff:" + ref,
    JSON.stringify({
      v: 2,
      ownerId: "owner",
      action,
      expiresAt: Date.now() + 60000,
      ...patch,
    }),
  );
}
function storage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  };
}
beforeEach(async () => {
  resetStore();
  vi.clearAllMocks();
  h.cells = [];
  h.auditRef = ref;
  h.backend = makeEntityBackend();
  h.backend.state.doc = { projects: [], services: [] };
  vi.stubGlobal("window", { location: { search: "" }, localStorage: storage() });
  vi.stubGlobal("sessionStorage", storage());
  vi.stubGlobal("navigator", {
    locks: { request: vi.fn(async (_name: string, invoke: () => unknown) => invoke()) },
  });
  handoff();
  draft();
  await hydrateForUser("owner");
});
afterEach(() => {
  resetStore();
  vi.unstubAllGlobals();
});
it("commits the project and all distinct services in the very first batch and survives reload", async () => {
  const rows = open();
  click(rows, save);
  click(rows, save);
  await vi.waitFor(() => expect(sessionStorage.getItem(draftKey())).toBeNull());
  expect(h.error).not.toHaveBeenCalled();
  expect(h.backend.state.batches).toHaveLength(1);
  expect(h.backend.state.batches[0].upserts.map((u) => u.collection).sort()).toEqual([
    "projects",
    "services",
    "services",
  ]);
  expect(h.cells[0]).toBeNull();
  expect(h.generate).not.toHaveBeenCalled();
  expect(h.audit).not.toHaveBeenCalled();
  resetStore();
  await hydrateForUser("owner");
  const state = getState();
  expect(state.projects).toHaveLength(1);
  expect(state.projects[0]).toMatchObject({ websiteUrl: action.url, setupComplete: true });
  const projectId = state.projects[0].id;
  expect(state.services).toMatchObject([
    { projectId, name: "Styling", kind: "Service", description: "First", priority: "High" },
    { projectId, name: "Styling", kind: "Product", description: "" },
  ]);
});
it.each([false, true])(
  "keeps the scoped draft on rejection and saves once on retry (reload %s)",
  async (reload) => {
    h.backend.state.errors.apply = { message: "offline" };
    let rows = open();
    click(rows, save);
    await vi.waitFor(() => expect(h.error).toHaveBeenCalled());
    expect(h.backend.state.doc).toMatchObject({ projects: [], services: [] });
    expect(getState().projects).toHaveLength(0);
    expect(getState().services).toHaveLength(0);
    const failedId = JSON.parse(sessionStorage.getItem(draftKey())!).projectId;
    expect(failedId).toBeTruthy();
    expect(JSON.parse(sessionStorage.getItem(draftKey())!)).toMatchObject({
      projectId: failedId,
      data: { services },
    });
    expect(h.cells[0]).not.toBeNull();
    delete h.backend.state.errors.apply;
    if (reload) {
      resetStore();
      await hydrateForUser("owner");
      rows = open();
    }
    click(rows, save);
    await vi.waitFor(() => expect(sessionStorage.getItem(draftKey())).toBeNull());
    expect(h.backend.state.batches).toHaveLength(1);
    expect(getState().projects).toHaveLength(1);
    if (!reload) expect(getState().projects[0].id).toBe(failedId);
    expect(getState().services).toHaveLength(2);
  },
);
it("uses the original row identities if the first batch committed but the reply was lost", async () => {
  const rpc = h.backend.rpc;
  let loseReply = true;
  h.backend.rpc = async (fn, args) => {
    const result = await rpc(fn, args);
    if (fn === "apply_workspace_entity_batch" && loseReply) {
      loseReply = false;
      return { data: null, error: { message: "reply lost" } };
    }
    return result;
  };
  const rows = open();
  click(rows, save);
  await vi.waitFor(() => expect(h.error).toHaveBeenCalled());
  expect(sessionStorage.getItem(draftKey())).not.toBeNull();
  expect(getState().projects).toHaveLength(0);
  expect(getState().services).toHaveLength(0);
  const { projects, services } = structuredClone(h.backend.state.doc!) as {
    projects: { id: string }[];
    services: { id: string }[];
  };
  expect(projects).toHaveLength(1);
  expect(services).toHaveLength(2);
  click(rows, save);
  await vi.waitFor(() => expect(sessionStorage.getItem(draftKey())).toBeNull());
  resetStore();
  await hydrateForUser("owner");
  expect(getState().projects.map((p) => p.id)).toEqual(projects.map((p) => p.id));
  expect(getState().services).toEqual(services);
  expect(h.backend.state.batches).toHaveLength(1);
});
it("does not queue a partial project when a draft service cannot be prepared", async () => {
  const stored = JSON.parse(sessionStorage.getItem(draftKey())!);
  stored.data.services[2].description = 41;
  sessionStorage.setItem(draftKey(), JSON.stringify(stored));
  click(open(), save);
  await vi.waitFor(() => expect(h.error).toHaveBeenCalled());
  expect(getState().projects).toHaveLength(0);
  expect(getState().services).toHaveLength(0);
  expect(h.backend.state.batches).toHaveLength(0);
  expect(sessionStorage.getItem(draftKey())).not.toBeNull();
});
it("keeps the original draft and never advances the next account on a late reply", async () => {
  const rpc = h.backend.rpc;
  const other = makeEntityBackend();
  other.state.doc = { projects: [], services: [] };
  h.backend.rpc = async (fn, args) => {
    const result = await rpc(fn, args);
    if (fn === "apply_workspace_entity_batch") {
      h.backend.rpc = other.rpc;
      await hydrateForUser("other");
    }
    return result;
  };
  click(open(), save);
  await vi.waitFor(() => expect(h.error).toHaveBeenCalled());
  expect(h.cells[0]).not.toBeNull();
  expect(sessionStorage.getItem(draftKey())).not.toBeNull();
  expect(getState()).toMatchObject({ userId: "other", projects: [], services: [] });
  expect(other.state.batches).toHaveLength(0);
});
it("resumes the selected incomplete project without overwriting matching services or using the active project", async () => {
  resetStore();
  const old = {
    id: "saved",
    projectId: "a",
    name: "styling",
    kind: "Service",
    description: "Owner edit",
  };
  const other = { ...old, id: "other", projectId: "b", kind: "Product" };
  h.backend.state.doc = {
    projects: [
      { id: "a", name: "Saved", websiteUrl: action.url, setupComplete: false },
      { id: "b", name: "Active", websiteUrl: "https://elsewhere.example", setupComplete: false },
    ],
    services: [old, other],
    activeProjectId: "b",
  };
  await hydrateForUser("owner");
  draft("a");
  click(open("a"), save);
  await vi.waitFor(() => expect(sessionStorage.getItem(draftKey("a"))).toBeNull());
  expect(getState().projects).toMatchObject([
    { id: "a", name: "Saved", setupComplete: true },
    { id: "b", setupComplete: false },
  ]);
  expect(getState().services).toMatchObject([
    old,
    other,
    { projectId: "a", kind: "Product", name: "Styling" },
  ]);
  expect(h.backend.state.batches).toHaveLength(1);
  expect(sessionStorage.getItem(draftKey())).not.toBeNull();
});
it.each(["owner", "other"])("refuses a stale save after a new session for %s", async (id) => {
  const rows = open();
  resetStore();
  await hydrateForUser(id);
  click(rows, save);
  await vi.waitFor(() => expect(h.error).toHaveBeenCalledWith("knowledge.ui.projectChanged"));
  expect(h.backend.state.batches).toHaveLength(0);
  expect(getState().projects).toHaveLength(0);
  expect(sessionStorage.getItem(draftKey())).not.toBeNull();
});
it.each([
  { ownerId: "other" },
  { pendingProjectId: "elsewhere" },
  { action: { ...action, businessName: "Changed" } },
  { action: { ...action, observation: "New finding" } },
  { expiresAt: Date.now() - 1000 },
])("prevents writes when the reviewed handoff changes or expires (%#)", async (patch) => {
  const rows = open();
  handoff(patch);
  click(rows, save);
  await vi.waitFor(() => expect(h.error).toHaveBeenCalledWith("knowledge.ui.projectChanged"));
  expect(h.backend.state.batches).toHaveLength(0);
  expect(getState().projects).toHaveLength(0);
  expect(sessionStorage.getItem(draftKey())).not.toBeNull();
});
it("never imports a previous visitor's unowned legacy audit into ordinary setup", () => {
  h.auditRef = undefined;
  sessionStorage.setItem(
    "milo_free_audit",
    JSON.stringify({ url: "https://previous.example", businessName: "Previous" }),
  );
  render();
  h.effects.splice(0).forEach((effect) => effect());
  expect(sessionStorage.getItem("milo_free_audit")).toBeNull();
  expect(h.cells).toContainEqual(expect.objectContaining({ websiteUrl: "", businessName: "" }));
});

it("checks the latest workspace after another tab creates a project for the same scan", async () => {
  const rows = open();
  const project = {
    id: "new-in-another-tab",
    name: "Original",
    websiteUrl: action.url,
    setupComplete: true,
  };
  h.backend.state.doc = { projects: [project], services: [] };
  click(rows, save);
  await vi.waitFor(() => expect(h.error).toHaveBeenCalledWith("knowledge.ui.projectChanged"));
  expect(navigator.locks.request).toHaveBeenCalledWith(
    "milo_audit_handoff:" + ref,
    expect.any(Function),
  );
  expect(getState().projects).toEqual([project]);
  expect(h.backend.state.batches).toHaveLength(0);
  expect(sessionStorage.getItem(draftKey())).not.toBeNull();
});
it("blocks a stale incomplete-project form after another tab completed it", async () => {
  resetStore();
  const previous = {
    id: "existing",
    name: "Example",
    websiteUrl: action.url,
    setupComplete: false,
  };
  h.backend.state.doc = { projects: [previous], services: [] };
  await hydrateForUser("owner");
  draft("existing");
  const rows = open("existing");
  const complete = { ...previous, name: "Current", setupComplete: true };
  h.backend.state.doc = { projects: [complete], services: [] };
  click(rows, save);
  await vi.waitFor(() => expect(h.error).toHaveBeenCalledWith("knowledge.ui.projectChanged"));
  expect(getState().projects).toEqual([complete]);
  expect(h.backend.state.batches).toHaveLength(0);
});
it.each(["read", "lock"])("leaves setup intact if synchronization fails (%s)", async (kind) => {
  const rows = open();
  if (kind === "read") h.backend.state.errors.read = { message: "offline" };
  else
    vi.stubGlobal("navigator", {
      locks: {
        request: async () => {
          throw Error("denied");
        },
      },
    });
  click(rows, save);
  await vi.waitFor(() => expect(h.error).toHaveBeenCalled());
  expect(getState().projects).toHaveLength(0);
  expect(h.backend.state.batches).toHaveLength(0);
  expect(sessionStorage.getItem(draftKey())).not.toBeNull();
});

// PublicAuditHandoff offers one Resume button per incomplete matching project.
// Exercise its explicit selection through the real wizard, including a device
// whose local active project differs from workspace_meta.active_project_id.
async function resumeFixture(mode: "same site" | "stale selection" | "legacy subscription") {
  resetStore();
  const sibling = {
    id: "sibling",
    name: "Unselected project",
    websiteUrl: mode === "same site" ? action.url : "https://sibling.example",
    setupComplete: false,
  };
  const siblingService = {
    id: "sibling-service",
    projectId: sibling.id,
    name: "Styling",
    kind: "Service",
    description: "Keep the other project untouched",
  };
  const selected = {
    id: "chosen",
    name: "Chosen project",
    websiteUrl: action.url,
    setupComplete: false,
  };
  h.backend.state.doc = {
    projects: [sibling, selected],
    services: [siblingService],
    activeProjectId: mode === "stale selection" ? selected.id : sibling.id,
    ...(mode === "legacy subscription" ? { subscription: { planId: "growth" } } : {}),
  };
  window.localStorage.setItem("milo.activeProject.owner", sibling.id);
  await hydrateForUser("owner");
  expect(getState().activeProjectId).toBe(sibling.id);
  draft(selected.id);
  return { rows: open(selected.id), sibling, siblingService, selected };
}

it.each(["same site", "stale selection", "legacy subscription"] as const)(
  "resumes only the explicitly chosen incomplete project with %s",
  async (mode) => {
    const { rows, sibling, siblingService, selected } = await resumeFixture(mode);
    click(rows, save);
    await vi.waitFor(() => expect(h.error.mock.calls.length > 0 || h.cells[0] === null).toBe(true));
    expect(h.error).not.toHaveBeenCalled();
    expect(h.backend.state.batches).toHaveLength(1);
    expect(h.backend.state.doc).toMatchObject({
      projects: [sibling, { ...selected, setupComplete: true }],
      services: [
        siblingService,
        { projectId: selected.id, name: "Styling", kind: "Service" },
        { projectId: selected.id, name: "Styling", kind: "Product" },
      ],
    });
    expect(getState().activeProjectId).toBe(selected.id);
    expect(window.localStorage.getItem("milo.activeProject.owner")).toBe(selected.id);
    if (mode === "legacy subscription") {
      // The store debounces a normal edit for 600 ms. Selection must not write again.
      await new Promise((resolve) => setTimeout(resolve, 900));
      expect(h.backend.state.batches).toHaveLength(1);
      expect(h.backend.state.rev).toBe(1);
    }
    expect(sessionStorage.getItem(draftKey(selected.id))).toBeNull();
    expect(h.generate).not.toHaveBeenCalled();
    expect(h.audit).not.toHaveBeenCalled();
  },
);

it("does not mistake a real unsaved project edit for the stale device selection", async () => {
  const { rows, sibling, selected } = await resumeFixture("stale selection");
  const original = structuredClone(h.backend.state.doc);
  updateProject(sibling.id, { description: "Local unpublished edit" });
  click(rows, save);
  await vi.waitFor(() => expect(h.error.mock.calls.length > 0 || h.cells[0] === null).toBe(true));
  expect(h.error).toHaveBeenCalled();
  expect(h.backend.state.batches).toHaveLength(0);
  expect(h.backend.state.doc).toEqual(original);
  expect(getState().projects).toMatchObject([
    { ...sibling, description: "Local unpublished edit" },
    selected,
  ]);
  expect(getState().activeProjectId).toBe(sibling.id);
  expect(sessionStorage.getItem(draftKey(selected.id))).not.toBeNull();
});

async function reviewedImport() {
  const { rows, sibling, selected } = await resumeFixture("legacy subscription");
  click(rows, save);
  await vi.waitFor(() => expect(h.cells[0]).toBeNull());
  expect(h.backend.state.rev).toBe(1);
  const ticket = { storage: window.localStorage, ref, ownerId: "owner" };
  return {
    sibling,
    selected,
    saveFinding: () => saveReviewedAudit(auditSaveDeps, ticket, selected.id, action),
  };
}

it("imports one reviewed finding at the setup revision without rewriting legacy plan metadata", async () => {
  const { selected, saveFinding } = await reviewedImport();
  const rpc = vi.spyOn(h.backend, "rpc");
  const receipt = await saveFinding();
  expect(receipt.status).toBe("saved");
  const writes = rpc.mock.calls.filter(([fn]) => fn === "apply_workspace_entity_batch");
  expect(writes).toHaveLength(1);
  expect(writes[0][1]).toMatchObject({
    p_user_id: "owner",
    p_expected_rev: 1,
    p_upserts: [
      {
        collection: "opportunities",
        entity_id: receipt.opportunityId,
        data: { projectId: selected.id },
      },
    ],
    p_deletes: [],
  });
  expect(writes[0][1].p_meta).toEqual({});
  expect(h.backend.state.rev).toBe(2);
  expect(h.backend.state.doc?.subscription).toEqual({ planId: "growth" });
  expect(getState().subscription).toBeUndefined();
});

it("keeps a genuine project edit if the pre-import save fails, then saves it before the finding", async () => {
  const { sibling, selected, saveFinding } = await reviewedImport();
  const patch = { description: "Local unpublished change" };
  updateProject(sibling.id, patch);
  h.backend.state.errors.apply = { message: "offline" };
  await expect(saveFinding()).rejects.toMatchObject({ reason: "not_persisted" });
  expect(getState().projects.find((p) => p.id === sibling.id)).toMatchObject(patch);
  expect(h.backend.state.rev).toBe(1);
  expect(getState().opportunities).toEqual([]);

  delete h.backend.state.errors.apply;
  const receipt = await saveFinding();
  expect(receipt.status).toBe("saved");
  expect(h.backend.state.batches.slice(1)).toMatchObject([
    { upserts: [{ collection: "projects", entity_id: sibling.id, data: patch }] },
    {
      upserts: [
        {
          collection: "opportunities",
          entity_id: receipt.opportunityId,
          data: { projectId: selected.id },
        },
      ],
    },
  ]);
});

it("stops a reviewed import when the account changes during its workspace read", async () => {
  const { selected, saveFinding } = await reviewedImport();
  const original = h.backend;
  const rpc = original.rpc;
  const other = makeEntityBackend();
  const project = { ...selected, name: "Different account", setupComplete: true };
  other.state.doc = { projects: [project], services: [] };
  original.rpc = async (fn, args) => {
    const reply = await rpc(fn, args);
    if (fn === "read_workspace_bundle") {
      h.backend = other;
      await hydrateForUser("other");
    }
    return reply;
  };
  await expect(saveFinding()).rejects.toMatchObject({ reason: "not_ready" });
  expect(original.state.rev).toBe(1);
  expect(other.state.batches).toEqual([]);
  expect(getState()).toMatchObject({ userId: "other", projects: [project], opportunities: [] });
});
