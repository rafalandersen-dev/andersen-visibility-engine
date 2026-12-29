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
import { getState, hydrateForUser, resetStore } from "./store";
import type { AuditFirstAction } from "./public-audit-handoff";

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

// Preserve the real batch API's revision check. The shared in-memory test
// backend does not model p_expected_rev. A browser without it may still write.
function installRevisionCheck() {
  const backend = h.backend;
  const rpc = backend.rpc;
  backend.rpc = async (fn, args) => {
    if (
      fn === "apply_workspace_entity_batch" &&
      args.p_expected_rev != null &&
      Number(args.p_expected_rev) !== backend.state.rev
    ) {
      return { data: null, error: { code: "40001", message: "workspace_conflict" } };
    }
    return rpc(fn, args);
  };
}

async function failedFirstSave(mode: "rejected" | "lost reply") {
  installRevisionCheck();
  const backend = h.backend;
  const rpc = backend.rpc;
  let failed = false;
  backend.rpc = async (fn, args) => {
    if (!failed && fn === "apply_workspace_entity_batch") {
      failed = true;
      if (mode === "lost reply") {
        const committed = await rpc(fn, args);
        expect(committed.error).toBeNull();
      }
      return { data: null, error: { message: mode } };
    }
    return rpc(fn, args);
  };
  click(open(), save);
  await vi.waitFor(() => expect(h.error).toHaveBeenCalled());
  expect(failed).toBe(true);
  expect(backend.state.rev).toBe(mode === "lost reply" ? 1 : 0);
  expect(sessionStorage.getItem(draftKey())).not.toBeNull();
  h.error.mockClear();
}

async function secondTab(project: Record<string, unknown>, services: Record<string, unknown>[]) {
  const { state, rpc } = h.backend;
  const entity = (collection: string, data: Record<string, unknown>, ord: number) => ({
    collection,
    entity_id: data.id,
    ord,
    data,
  });
  const result = await rpc("apply_workspace_entity_batch", {
    p_user_id: "owner",
    p_expected_rev: state.rev,
    p_meta: { activeProjectId: project.id },
    p_upserts: [
      entity("projects", project, 0),
      ...services.map((v, i) => entity("services", v, i)),
    ],
    p_deletes: [],
  });
  expect(result.error).toBeNull();
  return structuredClone(state.doc);
}

async function retry() {
  click(render(), save);
  await vi.waitFor(() => expect(h.cells[0] === null || h.error.mock.calls.length > 0).toBe(true));
  expect(h.generate).not.toHaveBeenCalled();
  expect(h.audit).not.toHaveBeenCalled();
  expect(h.calendar).not.toHaveBeenCalled();
}

it("a rejected audit save followed by another tab's project does not create a second copy", async () => {
  await failedFirstSave("rejected");
  const latest = await secondTab(
    { id: "remote", name: "Other tab", websiteUrl: action.url, setupComplete: true },
    [{ id: "remote-service", projectId: "remote", kind: "Service", name: "Other tab service" }],
  );
  await retry();
  expect(h.backend.state.doc).toEqual(latest);
  expect(h.backend.state.batches).toHaveLength(1);
});

it("a committed batch with a lost reply cannot erase later owner edits on retry", async () => {
  await failedFirstSave("lost reply");
  const saved = structuredClone(h.backend.state.doc) as {
    projects: Record<string, unknown>[];
    services: Record<string, unknown>[];
  };
  const latest = await secondTab(
    { ...saved.projects[0], name: "Updated in second tab", description: "Latest owner revision" },
    saved.services.map((row) => ({ ...row, description: "Current service details" })),
  );
  await retry();
  expect(h.backend.state.doc).toEqual(latest);
  expect(h.backend.state.batches).toHaveLength(2);
});

it("rejects a stale retry after the browser switched owners", async () => {
  await failedFirstSave("rejected");
  const old = render();
  resetStore();
  h.backend = makeEntityBackend();
  h.backend.state.doc = { projects: [], services: [] };
  await hydrateForUser("replacement");
  click(old, save);
  await vi.waitFor(() => expect(h.error).toHaveBeenCalled());
  expect(h.backend.state.batches).toEqual([]);
  expect(getState().projects).toEqual([]);
  expect(getState().services).toEqual([]);
});

// Go back to the real step-four fields, then return to the final review.
function editServices(change: "description" | "removal") {
  for (let i = 0; i < 3; i++) click(render(), "common.back");
  type Field = Props & {
    "aria-label"?: string;
    onChange?: (e: { target: { value: string } }) => void;
  };
  const fields = render() as Field[];
  if (change === "description") {
    const input = fields.find((row) => row["aria-label"] === "onboarding.serviceDesc");
    expect(input?.onChange).toBeTypeOf("function");
    input!.onChange!({ target: { value: "Edited after failure" } });
  } else {
    const remove = fields.filter((row) => row["aria-label"] === "common.delete");
    expect(remove).toHaveLength(4);
    remove[2].onClick!();
  }
  for (let i = 0; i < 3; i++) click(render(), "common.continue");
}

it.each(["description", "removal"] as const)(
  "saves the reviewed service %s after a rejected batch",
  async (change) => {
    await failedFirstSave("rejected");
    editServices(change);
    await retry();
    expect(h.error).not.toHaveBeenCalled();
    expect(h.backend.state.batches).toHaveLength(1);
    const doc = h.backend.state.doc!;
    expect(doc.projects).toHaveLength(1);
    const rows = doc.services as { name: string; kind: string; description: string }[];
    expect(rows).toHaveLength(change === "removal" ? 1 : 2);
    expect(rows[0]).toMatchObject({
      name: "Styling",
      kind: "Service",
      description: change === "description" ? "Edited after failure" : "First",
    });
    expect(sessionStorage.getItem(draftKey())).toBeNull();
  },
);

it("reports a revision conflict when a second tab wins during the setup RPC", async () => {
  installRevisionCheck();
  const backend = h.backend;
  const rpc = backend.rpc;
  let latest: typeof backend.state.doc = null;
  let expectedRev: unknown;
  let conflict: unknown;
  let racing = false;
  backend.rpc = async (fn, args) => {
    if (fn !== "apply_workspace_entity_batch" || racing) return rpc(fn, args);
    racing = true;
    expectedRev = args.p_expected_rev;
    latest = await secondTab(
      { id: "winner", name: "Other tab", websiteUrl: action.url, setupComplete: true },
      [{ id: "existing", projectId: "winner", kind: "Service", name: "Consultation" }],
    );
    const result = await rpc(fn, args);
    conflict = result.error;
    return result;
  };

  open();
  await retry();
  expect(expectedRev).toBe(0);
  expect(conflict).toMatchObject({ code: "40001" });
  expect(h.error).toHaveBeenCalledWith("knowledge.ui.projectChanged");
  expect(sessionStorage.getItem(draftKey())).not.toBeNull();
  h.error.mockClear();
  await retry();
  expect(h.error).toHaveBeenCalledWith("knowledge.ui.projectChanged");
  expect(backend.state.rev).toBe(1);
  expect(backend.state.doc).toEqual(latest);
  expect(backend.state.batches).toHaveLength(1);
});

it("checks the non-owner project cap after refreshing a stale setup page", async () => {
  open();
  const latest = await secondTab(
    { id: "other", name: "Another site", websiteUrl: "https://other.example", setupComplete: true },
    [],
  );
  const calls = vi.spyOn(h.backend, "rpc");
  await retry();
  expect(h.error).toHaveBeenCalledWith(expect.stringContaining("Project limit reached (1)"));
  expect(calls).not.toHaveBeenCalledWith("apply_workspace_entity_batch", expect.anything());
  expect(h.backend.state.doc).toEqual(latest);
  expect(h.backend.state.rev).toBe(1);
  expect(sessionStorage.getItem(draftKey())).not.toBeNull();
  expect(h.cells[0]).not.toBeNull();
});

it("lets a non-owner finish the matching project at the cap without replacing prior services", async () => {
  const prior = { id: "prior", projectId: "existing", kind: "Service", name: "Consultation" };
  await secondTab(
    { id: "existing", name: "Example", websiteUrl: action.url, setupComplete: false },
    [prior],
  );
  await hydrateForUser("owner");
  draft("existing");
  open("existing");
  await retry();
  expect(h.error).not.toHaveBeenCalled();
  expect(h.cells[0]).toBeNull();
  expect(h.backend.state.doc!.projects).toMatchObject([{ id: "existing", setupComplete: true }]);
  expect(h.backend.state.doc!.services).toHaveLength(3);
  expect(h.backend.state.doc!.services).toContainEqual(prior);
  expect(sessionStorage.getItem(draftKey("existing"))).toBeNull();
});

it.each([
  ["a renamed business", { action: { ...action, businessName: "Different business" } }],
  ["a different finding", { action: { ...action, observation: "Different observation" } }],
  ["a pending import", { pendingProjectId: "another" }],
] as const)("blocks a write when the handoff changes to %s during refresh", async (_, patch) => {
  open();
  const rpc = h.backend.rpc;
  let replaced = false;
  h.backend.rpc = async (fn, args) => {
    const result = await rpc(fn, args);
    if (!replaced && fn === "read_workspace_bundle") {
      replaced = true;
      handoff(patch);
    }
    return result;
  };
  await retry();
  expect(replaced).toBe(true);
  expect(h.error).toHaveBeenCalledWith("knowledge.ui.projectChanged");
  expect(h.cells[0]).not.toBeNull();
  expect(h.backend.state.batches).toEqual([]);
  expect(sessionStorage.getItem(draftKey())).not.toBeNull();
  expect(JSON.parse(window.localStorage.getItem("milo_audit_handoff:" + ref)!)).toMatchObject(
    patch,
  );
});

it("does not finish another owner's handoff when the original batch has just committed", async () => {
  open();
  const rpc = h.backend.rpc;
  h.backend.rpc = async (fn, args) => {
    const result = await rpc(fn, args);
    if (fn === "apply_workspace_entity_batch" && !result.error) {
      handoff({ ownerId: "replacement" });
    }
    return result;
  };

  await retry();
  expect(h.error).toHaveBeenCalledWith("knowledge.ui.projectChanged");
  expect(h.cells[0]).not.toBeNull();
  expect(sessionStorage.getItem(draftKey())).not.toBeNull();
  expect(JSON.parse(window.localStorage.getItem("milo_audit_handoff:" + ref)!)).toMatchObject({
    ownerId: "replacement",
  });
  const saved = structuredClone(h.backend.state.doc!);
  expect(saved.projects).toHaveLength(1);
  expect(saved.services).toHaveLength(2);

  handoff();
  h.error.mockClear();
  await retry();
  expect(h.error).not.toHaveBeenCalled();
  expect(h.cells[0]).toBeNull();
  expect(sessionStorage.getItem(draftKey())).toBeNull();
  expect(h.backend.state.doc).toEqual(saved);
  expect(h.backend.state.batches).toHaveLength(1);
});
