import { requestSetupTopics } from "./setup-topics";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it, vi, afterEach } from "vitest";
import { makeEntityBackend } from "@/lib/workspace-entities.testkit";
import { resetProducerSessionsForTests } from "@/lib/producer-session";
import * as store from "@/lib/store";
import * as ai from "@/lib/mock-ai";
import { pickSampleOpportunity } from "@/lib/onboarding";
import { assetTypeForContentType } from "@/lib/asset-type-for-content";

const h = vi.hoisted(() => ({
  backend: undefined as unknown as ReturnType<
    typeof import("@/lib/workspace-entities.testkit").makeEntityBackend
  >,
  provider: {
    generateOpportunitiesFn: vi.fn(),
    generateCalendarFn: vi.fn(),
    generateAuditFn: vi.fn(),
    generateCompetitorGapFn: vi.fn(),
    generateContentFn: vi.fn(),
  },
  fetch: vi.fn(async () => {
    throw Error("offline test refused external traffic");
  }),
}));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    rpc: (name: string, data: Record<string, unknown>) => h.backend.rpc(name, data),
    from: () => ({
      select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }),
    }),
  },
}));
vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), {
    info: vi.fn(),
    error: vi.fn(),
    success: vi.fn(),
    message: vi.fn(),
    dismiss: vi.fn(),
  }),
}));
vi.mock("@/lib/ai.functions", () => h.provider);
vi.mock("@/lib/entitlements.functions", () => ({
  getMyEntitlementFn: async () => ({ entitlement: { planId: "freePreview" } }),
}));
vi.mock("@/lib/publish.functions", () => ({}));
vi.mock("@/lib/shopify.functions", () => ({}));
vi.mock("@/lib/wordpress.functions", () => ({}));
vi.mock("@/lib/sources.functions", () => ({}));
vi.mock("@/lib/sitemap.functions", () => ({ fetchSitemapInventoryFn: async () => null }));

// Run the route's completion handler and scope guards with the real client producer.
// Read the checkbox's onClick AST too, so unchecked runs cannot dispatch AI.
const route = readFileSync(
  new URL("../routes/_authenticated/app.onboarding.tsx", import.meta.url),
  "utf8",
);
const ast = ts.createSourceFile(
  "onboarding.tsx",
  route,
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX,
);
const functions = new Map<string, string>();
let click = "";
function visit(node: ts.Node) {
  if (ts.isFunctionDeclaration(node) && node.name) functions.set(node.name.text, node.getText(ast));
  if (
    ts.isJsxAttribute(node) &&
    node.name.getText(ast) === "onClick" &&
    node.initializer &&
    ts.isJsxExpression(node.initializer)
  ) {
    const expr = node.initializer.expression?.getText(ast);
    if (expr && /handleGenerate\(\s*true,\s*true\s*\)/.test(expr)) click = expr;
  }
  ts.forEachChild(node, visit);
}
visit(ast);
if (!click) throw Error("missing AI completion button");
const handlers = [
  "handleGenerate",
  "currentSetupProject",
  "canRetryCompletion",
  "selectSetupProject",
]
  .map((name) => {
    const source = functions.get(name);
    if (!source) throw Error("missing " + name);
    return source;
  })
  .join("\n");
const transpile = (raw: string) =>
  ts.transpileModule(raw, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
const runJs = transpile(handlers);
const clickJs = transpile("const consentButton=" + click);
const projectId = "p1",
  ownerId = "00000000-0000-4000-8000-000000000011";
const website = "https://fixture.example.invalid/",
  competitor = "https://other.example.invalid/";
const topic = {
  title: "New suggestion",
  language: "English",
  contentType: "Blog Article",
  searchIntent: "Informational",
  targetAudience: "Buyers",
  businessValue: "Introduce service",
  recommendedCta: "Read more",
  priority: "High",
} as const;
const old = {
  ...topic,
  title: "Old planned work",
  id: "old",
  projectId,
  status: "captured",
  priority: "Medium",
} as const;
const foreign = { ...old, title: "Other project opportunity", id: "foreign", projectId: "p2" };
const project = {
  id: projectId,
  name: "Fixture",
  businessName: "Fixture",
  primaryLanguage: "English",
  appLanguage: "en",
  primaryContentLanguage: "en",
  setupComplete: true,
};
type Row = Record<string, unknown>;
type State = Record<string, Row[]>;
const pending = {
  ...old,
  id: "pending",
  title: "Earlier suggestion",
  status: "suggested",
  deduplicationKey: "prior",
  generatedAt: "2026-12-01T12:00:00Z",
} as const;
const prior = {
  opportunities: [
    old,
    { ...old, id: "archived", status: "archived", archivedAt: "2026-10-18T12:00:00Z" },
    foreign,
  ],
  calendar: [
    { id: "plan", projectId, opportunityId: old.id, plannedDate: "2027-03-15", status: "Planned" },
  ],
  content: [
    {
      id: "draft",
      projectId,
      opportunityId: old.id,
      title: "Existing draft",
      markdown: "Keep this",
      status: "Draft",
    },
  ],
  services: [
    { id: "service", projectId, name: "Current service" },
    { id: "other-service", projectId: "p2", name: "Other service" },
  ],
  discoverySuggestions: [
    { ...pending, id: "accepted", status: "accepted", acceptedOpportunityId: old.id },
    { ...pending, id: "dismissed", status: "dismissed", deduplicationKey: "dismissed" },
    { ...pending, id: "other", projectId: "p2" },
  ],
};
const destination = { to: "/app/plan", search: { view: "discover" } };
const forbidden = {
  generateContentCalendar: vi.fn(ai.generateContentCalendar),
  generateContentForOpportunity: vi.fn(ai.generateContentForOpportunity),
  runSiteAudit: vi.fn(ai.runSiteAudit),
  runCompetitorGap: vi.fn(ai.runCompetitorGap),
};
async function fixture(rows: Partial<State> = {}, aiConsent = true) {
  vi.stubGlobal("window", globalThis);
  vi.stubGlobal("navigator", {
    locks: {
      request: vi.fn(
        async (_name: string, _opts: unknown, run: (lock: object) => Promise<unknown>) => run({}),
      ),
    },
  });
  vi.stubGlobal("localStorage", {
    getItem: vi.fn(() => null),
    setItem: vi.fn(),
    removeItem: vi.fn(),
  });
  vi.stubGlobal("fetch", h.fetch);
  vi.clearAllMocks();
  h.backend = makeEntityBackend();
  h.backend.state.doc = {
    projects: [
      { ...project, websiteUrl: website },
      { ...project, id: "p2" },
    ],
    activeProjectId: projectId,
    ...structuredClone(rows),
  };
  h.backend.state.rev = 1;
  store.resetStore();
  resetProducerSessionsForTests();
  await store.hydrateForUser(ownerId);
  expect(store.getConfirmedSetup(ownerId, projectId)?.unchanged).toBe(true);
  const provider = h.provider.generateOpportunitiesFn
    .mockReset()
    .mockResolvedValue({ opportunities: [topic] });
  const produce = vi.fn(ai.generateSeoOpportunities);
  const toast = { message: vi.fn(), success: vi.fn(), error: vi.fn() };
  const completed = vi.fn();
  const removed = vi.fn();
  const saved = () => h.backend.state.doc as State;
  const atNavigation: unknown[] = [];
  const navigate = vi.fn(async (_destination: unknown) => {
    atNavigation.push(
      structuredClone({
        active: store.getState().activeProjectId,
        confirmed: store.getConfirmedSetupTopics(ownerId, projectId),
        persisted: saved().discoverySuggestions?.filter(
          (row) => row.projectId === projectId && row.status === "suggested",
        ),
      }),
    );
  });
  const deps = {
    requestSetupTopics,
    mayRequestTopics: true,
    confirmedSetupStillCurrent: store.confirmedSetupStillCurrent,
    getActiveProjectRevision: store.getActiveProjectRevision,
    generatingRef: { current: false },
    alive: { current: true },
    audit: undefined,
    reviewProjectId: projectId,
    completedProjectId: projectId,
    ownerId,
    user: { id: ownerId },
    setupEpoch: store.getWorkspaceSaveContext().epoch,
    pendingCompletion: { current: null },
    setGenerating: vi.fn(),
    setAiConsent: vi.fn(),
    setGenStatus: vi.fn(),
    setCompletedProjectId: completed,
    setReviewProjectId: vi.fn(),
    w: { services: [], competitorUrls: [competitor] },
    getConfirmedSetup: store.getConfirmedSetup,
    getWorkspaceSaveContext: store.getWorkspaceSaveContext,
    getState: store.getState,
    setActiveProject: store.setActiveProject,
    saveWorkspaceNow: store.saveWorkspaceNow,
    updateProject: store.updateProject,
    ProjectLimitError: store.ProjectLimitError,
    ...forbidden,
    aiConsent,
    getConfirmedSetupTopics: store.getConfirmedSetupTopics,
    generateSeoOpportunities: produce,
    pickSampleOpportunity,
    defaultAssetTypeFor: assetTypeForContentType,
    draftKey: "fixture",
    sessionStorage: { removeItem: removed },
    t: (key: string) => key,
    c: (key: string) => key,
    navigate,
    toast,
  };
  const run = new Function(...Object.keys(deps), runJs + "\nreturn handleGenerate;")(
    ...Object.values(deps),
  ) as (reviewed: boolean, ai?: boolean) => Promise<void>;
  const press = async (consent = aiConsent) => {
    let pending: Promise<void> | undefined;
    new Function("aiConsent", "handleGenerate", clickJs + "\nconsentButton();")(
      consent,
      (reviewed: boolean, requested: boolean) => {
        pending = run(reviewed, requested);
      },
    );
    // Deliberately no harness save. The route must wait for its own acknowledgement.
    await pending;
  };
  return {
    run,
    press,
    produce,
    provider,
    navigate,
    atNavigation,
    removed,
    completed,
    toast,
    saved,
  };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
function expectStopped(f: Fixture) {
  expect(f.navigate).not.toHaveBeenCalled();
  expect(f.removed).not.toHaveBeenCalled();
  expect(f.toast.success).not.toHaveBeenCalled();
  expect(f.toast.error).toHaveBeenCalledOnce();
}
afterEach(() => {
  store.resetStore();
  resetProducerSessionsForTests();
  vi.unstubAllGlobals();
  expect(h.fetch).not.toHaveBeenCalled();
  for (const call of Object.values(forbidden)) expect(call).not.toHaveBeenCalled();
  for (const [name, call] of Object.entries(h.provider))
    if (name !== "generateOpportunitiesFn") expect(call).not.toHaveBeenCalled();
});

describe("setup to Discover with real producers and a simulated entity backend", () => {
  it("finishes review without generation and rejects an unchecked click and direct invocation", async () => {
    const f = await fixture({}, false);
    await f.run(true, false);
    expect(f.completed).toHaveBeenCalledWith(projectId);
    await f.press();
    await f.run(true, true);
    expect(f.produce).not.toHaveBeenCalled();
    expect(f.provider).not.toHaveBeenCalled();
    expect(f.navigate).not.toHaveBeenCalled();
  });
  it.each(["blocked", "unsupported"])(
    "never spends a credit with a %s browser lock",
    async (reason) => {
      const f = await fixture();
      vi.stubGlobal(
        "navigator",
        reason === "blocked"
          ? {
              locks: {
                request: async (
                  _key: string,
                  _opts: unknown,
                  run: (slot: null) => Promise<unknown>,
                ) => run(null),
              },
            }
          : {},
      );
      await f.press();
      expect(f.provider).not.toHaveBeenCalled();
      expectStopped(f);
    },
  );
  it.each([
    "remote suggestions",
    "remote service",
    "remote setup",
    "missing read",
    "failed read",
    "old revision",
  ])(
    "stops before the provider when a second tab or read changes the inputs (%s)",
    async (change) => {
      const f = await fixture(prior);
      const data = structuredClone(f.saved());
      if (change === "remote suggestions") data.discoverySuggestions.push(pending);
      if (change === "remote service") data.services[0].name = "Edited elsewhere";
      if (change === "remote setup") data.projects[0].name = "Different business";
      h.backend.state.doc = change === "missing read" ? null : data;
      h.backend.state.rev = change === "old revision" ? 0 : 2;
      if (change === "failed read") h.backend.state.errors.read = { message: "offline" };
      await f.press();
      expect(f.provider).not.toHaveBeenCalled();
      expectStopped(f);
      expect(h.backend.state.batches).toEqual([]);
    },
  );
  it.each(["remote project", "remote topics", "offline"])(
    "does not save over a change during generation (%s)",
    async (change) => {
      const f = await fixture();
      f.provider.mockImplementationOnce(async () => {
        const data = structuredClone(f.saved());
        if (change === "remote project") data.projects[0].name = "Changed";
        if (change === "remote topics") data.discoverySuggestions = [pending];
        if (change === "offline") h.backend.state.errors.read = { message: "offline" };
        h.backend.state.rev += 1;
        h.backend.state.doc = data;
        return { opportunities: [topic] };
      });
      await f.press();
      expect(f.provider).toHaveBeenCalledOnce();
      expectStopped(f);
      expect(h.backend.state.batches).toEqual([]);
      expect(store.getState().discoverySuggestions).toEqual([]);
      expect(f.saved().discoverySuggestions ?? []).toEqual(
        change === "remote topics" ? [pending] : [],
      );
    },
  );
  it.each(["lost read", "deleted suggestion", "lost acknowledgement"])(
    "does not claim success or repeat a paid call after a committed save with %s",
    async (change) => {
      const f = await fixture();
      const rpc = h.backend.rpc;
      h.backend.rpc = async (fn, args) => {
        const response = await rpc(fn, args);
        if (fn === "apply_workspace_entity_batch" && f.saved().discoverySuggestions?.length) {
          if (change === "lost read") h.backend.state.errors.read = { message: "offline" };
          if (change === "deleted suggestion") {
            h.backend.state.doc = { ...f.saved(), discoverySuggestions: [] };
            h.backend.state.rev += 1;
          }
          if (change === "lost acknowledgement")
            return { data: null, error: { message: "offline" } };
        }
        return response;
      };
      await f.press();
      expect(f.provider).toHaveBeenCalledOnce();
      expectStopped(f);
      expect(h.backend.state.batches).toHaveLength(1);
      expect(f.saved().discoverySuggestions).toHaveLength(change === "deleted suggestion" ? 0 : 1);
    },
  );
  it.each(["project", "suggestions"])(
    "uses a revision guard if another device changes %s at the write boundary",
    async (change) => {
      const f = await fixture();
      const rpc = h.backend.rpc;
      let attempts = 0;
      h.backend.rpc = async (fn, args) => {
        if (fn === "apply_workspace_entity_batch") {
          attempts++;
          expect(args.p_expected_rev).toBe(1);
          expect(args.p_meta).toEqual({});
          expect(args.p_deletes).toEqual([]);
          expect(args.p_upserts).toMatchObject([{ collection: "discoverySuggestions" }]);
          const data = structuredClone(f.saved());
          if (change === "project") data.projects[0].name = "Edited remotely";
          else data.discoverySuggestions = [pending];
          h.backend.state.doc = data;
          h.backend.state.rev += 1;
          if (args.p_expected_rev !== null && args.p_expected_rev !== h.backend.state.rev)
            return { data: null, error: { code: "40001", message: "workspace_revision_mismatch" } };
        }
        return JSON.parse(JSON.stringify(await rpc(fn, args)));
      };
      await f.press();
      expect(attempts).toBe(1);
      expect(f.provider).toHaveBeenCalledOnce();
      expectStopped(f);
      expect(store.getState().discoverySuggestions).toEqual([]);
      expect(h.backend.state.batches).toEqual([]);
      expect(f.saved().discoverySuggestions ?? []).toEqual(
        change === "suggestions" ? [pending] : [],
      );
      await f.press();
      expect(f.provider).toHaveBeenCalledOnce();
    },
  );
  it("confirms the saved values after JSON round trips without an extra workspace write", async () => {
    const f = await fixture(prior);
    const rpc = h.backend.rpc;
    h.backend.rpc = async (fn, args) =>
      JSON.parse(JSON.stringify(await rpc(fn, JSON.parse(JSON.stringify(args)))));
    await f.press();
    expect(f.navigate).toHaveBeenCalledExactlyOnceWith(destination);
    expect(store.getState().rev).toBe(2);
    await store.saveWorkspaceNow();
    expect(h.backend.state.batches).toHaveLength(1);
    expect(h.backend.state.batches[0].upserts).toMatchObject([
      { collection: "discoverySuggestions" },
    ]);
  });
  it("opens Discover only after the requested project has saved suggestions", async () => {
    const f = await fixture();
    const next = { ...topic, title: "Second suggestion" };
    f.provider.mockResolvedValueOnce({ opportunities: [topic, next] });
    await f.press();
    expect(f.produce).toHaveBeenCalledExactlyOnceWith(projectId, { expectedSetupOwnerId: ownerId });
    expect(f.provider).toHaveBeenCalledOnce();
    expect(f.provider.mock.calls[0][0].data).toMatchObject({
      expectedSetupOwnerId: ownerId,
      project: { id: projectId, websiteUrl: website },
    });
    const items = f.saved().discoverySuggestions;
    expect(items).toMatchObject(
      [topic, next].map(({ title }) => ({ title, projectId, status: "suggested" })),
    );
    expect(f.atNavigation).toEqual([{ active: projectId, confirmed: items, persisted: items }]);
    expect(f.navigate).toHaveBeenCalledExactlyOnceWith(destination);
    expect(f.toast.success).toHaveBeenCalledOnce();
    expect(f.toast.error).not.toHaveBeenCalled();
    expect(f.removed).toHaveBeenCalledWith("fixture");
    for (const key of ["opportunities", "calendar", "content", "audits", "competitorAnalyses"])
      expect(f.saved()[key] ?? []).toEqual([]);
  });
  it("ignores a repeat click and preserves planned work, history and other projects", async () => {
    const f = await fixture(prior);
    f.provider.mockImplementationOnce(async () => {
      await f.press();
      return { opportunities: [topic] };
    });
    await f.press();
    expect(f.produce).toHaveBeenCalledOnce();
    expect(f.provider).toHaveBeenCalledOnce();
    expect(f.provider.mock.calls[0][0].data).toMatchObject({
      services: [prior.services[0]],
      existingTitles: [old.title, old.title],
    });
    expect(f.navigate).toHaveBeenCalledExactlyOnceWith(destination);
    expect(f.saved()).toMatchObject({
      ...prior,
      discoverySuggestions: [
        ...prior.discoverySuggestions,
        { title: topic.title, projectId, status: "suggested" },
      ],
    });
    expect(h.backend.state.batches.flatMap((batch) => batch.deletes)).toEqual([]);
  });
  it("opens previously saved suggestions without another provider claim, even from a stale button", async () => {
    const f = await fixture({ discoverySuggestions: [pending] });
    await f.press();
    expect(f.produce).not.toHaveBeenCalled();
    expect(f.provider).not.toHaveBeenCalled();
    expect(f.atNavigation).toEqual([
      { active: projectId, confirmed: [pending], persisted: [pending] },
    ]);
    expect(f.navigate).toHaveBeenCalledExactlyOnceWith(destination);
  });
  it("declines an existing suggestion after a different device removes it", async () => {
    const f = await fixture({ discoverySuggestions: [pending] });
    h.backend.state.doc = { ...f.saved(), discoverySuggestions: [] };
    h.backend.state.rev += 1;
    await f.press();
    expectStopped(f);
    expect(f.provider).not.toHaveBeenCalled();
  });
  it("rejects a mismatched physical entity identifier before the first provider call", async () => {
    const f = await fixture(prior);
    const rpc = h.backend.rpc;
    h.backend.rpc = async (fn, args) => {
      const result = await rpc(fn, args);
      if (fn === "read_workspace_bundle") {
        const row = (
          result.data as { entities: { collection: string; entity_id: string }[] }
        ).entities.find((e) => e.collection === "discoverySuggestions")!;
        row.entity_id = "mismatch";
      }
      return result;
    };
    await f.press();
    expectStopped(f);
    expect(f.provider).not.toHaveBeenCalled();
  });
  it("treats malformed prior work as unconfirmed, never as permission to generate", async () => {
    const f = await fixture({ discoverySuggestions: [{ ...pending, title: "  " }] });
    await f.press();
    expect(f.provider).not.toHaveBeenCalled();
    expectStopped(f);
  });
  it.each(["provider rejection", "empty result", "failed save"])(
    "keeps setup available after %s with no resend or false success",
    async (reason) => {
      const f = await fixture(prior);
      f.provider.mockImplementationOnce(async () => {
        if (reason === "provider rejection") throw Error("offline");
        if (reason === "failed save") h.backend.state.errors.apply = { message: "save rejected" };
        return { opportunities: reason === "empty result" ? [] : [topic] };
      });
      await f.press();
      expect(f.produce).toHaveBeenCalledOnce();
      expect(f.provider).toHaveBeenCalledOnce();
      expectStopped(f);
      expect(f.saved()).toMatchObject(prior);
      if (reason === "failed save")
        expect(store.getConfirmedSetupTopics(ownerId, projectId)).toEqual([]);
    },
  );
  it("never starts discovery when the selection changes during the initial setup save", async () => {
    const f = await fixture();
    const request = f.press();
    store.setActiveProject("p2");
    await request;
    expect(f.produce).not.toHaveBeenCalled();
    expect(f.provider).not.toHaveBeenCalled();
    expectStopped(f);
    expect(store.getState().activeProjectId).toBe("p2");
  });
  it.each(["fresh session", "active selection", "switch back"])(
    "does not navigate after a change to %s during save acknowledgement",
    async (change) => {
      const f = await fixture();
      const rpc = h.backend.rpc;
      h.backend.rpc = async (fn, args) => {
        const result = await rpc(fn, args);
        if (fn === "apply_workspace_entity_batch" && f.saved().discoverySuggestions?.length) {
          if (change === "fresh session") {
            store.resetStore();
            await store.hydrateForUser(ownerId);
          } else {
            store.setActiveProject("p2");
            if (change === "switch back") store.setActiveProject(projectId);
          }
        }
        return result;
      };
      await f.press();
      expect(f.provider).toHaveBeenCalledOnce();
      expect(f.saved().discoverySuggestions).toMatchObject([
        { title: topic.title, projectId, status: "suggested" },
      ]);
      expectStopped(f);
      if (change === "active selection") expect(store.getState().activeProjectId).toBe("p2");
    },
  );
  it.each([
    "owner",
    "session",
    "project",
    "active selection",
    "switch back",
    "existing suggestions",
  ])("discards a late response after a change to %s", async (change) => {
    const f = await fixture();
    f.provider.mockImplementationOnce(async () => {
      if (change === "owner" || change === "session") {
        store.resetStore();
        await store.hydrateForUser(
          change === "owner" ? "00000000-0000-4000-8000-000000000022" : ownerId,
        );
      } else if (change === "project") {
        store.updateProject(projectId, { name: "Changed name" });
      } else if (change === "active selection" || change === "switch back") {
        store.setActiveProject("p2");
        if (change === "switch back") store.setActiveProject(projectId);
      } else {
        store.setState((state) => ({
          ...state,
          discoverySuggestions: [pending],
        }));
        await store.saveWorkspaceNow();
      }
      return { opportunities: [topic] };
    });
    await f.press();
    expect(f.provider).toHaveBeenCalledOnce();
    expectStopped(f);
    const expected = change === "existing suggestions" ? [pending] : [];
    expect(store.getState().discoverySuggestions).toEqual(expected);
    expect(f.saved().discoverySuggestions ?? []).toEqual(expected);
  });
});
