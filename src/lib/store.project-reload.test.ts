import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { makeEntityBackend } from "./workspace-entities.testkit";

const h = vi.hoisted(() => ({ rpc: vi.fn(), network: vi.fn() }));
vi.mock("@/integrations/supabase/client", () => ({ supabase: { rpc: h.rpc } }));
vi.mock("./entitlements.functions", () => ({
  getMyEntitlementFn: async () => ({ entitlement: { planId: "freePreview" } }),
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));

import {
  auditSaveDeps,
  getState,
  getWorkspaceSaveStatus,
  hasUnsavedWorkspaceChanges,
  hydrateForUser,
  reloadWorkspaceForUser,
  resetStore,
  saveWorkspaceNow,
  setState,
  updateProject,
} from "./store";

const owner = "synthetic-owner";
const project = (enabled: boolean) => ({
  id: "p",
  name: "Original",
  setupComplete: true,
  autoScheduler: {
    enabled,
    mode: "auto_publish" as const,
    weekdays: [2],
    publishTime: "08:00",
    timeZone: "Europe/Stockholm",
  },
});
const draft = { id: "d", projectId: "p", markdown: "Original draft" };
const batch = "apply_workspace_entity_batch";
let db: ReturnType<typeof makeEntityBackend>;
let loseNextReply: boolean;
let offline: boolean;

beforeEach(() => {
  resetStore();
  vi.stubGlobal("window", { localStorage: { getItem: () => null } });
  vi.stubGlobal("fetch", h.network.mockReset().mockRejectedValue(Error("Network forbidden")));
  db = makeEntityBackend();
  loseNextReply = offline = false;
  h.rpc.mockReset().mockImplementation(async (name: string, args: Record<string, unknown>) => {
    if (args.p_user_id !== owner) throw Error("Unexpected user");
    if (offline) throw Error("Offline");
    // Match the database precondition even on older versions of the fake.
    if (name === batch && args.p_expected_rev != null && args.p_expected_rev !== db.state.rev)
      return { data: null, error: { code: "40001", message: "workspace_conflict" } };
    const result = await db.rpc(name, JSON.parse(JSON.stringify(args)));
    if (name === batch && !result.error && loseNextReply) {
      loseNextReply = false;
      throw Error("Reply lost after commit");
    }
    return structuredClone(result);
  });
});

afterEach(() => {
  resetStore();
  vi.unstubAllGlobals();
  expect(h.network).not.toHaveBeenCalled();
});

async function open(enabled: boolean) {
  db.state.doc = { projects: [project(enabled)], activeProjectId: "p", content: [draft] };
  db.state.rev = 7;
  await hydrateForUser(owner);
  expect(getState().rev).toBe(7);
  expect(hasUnsavedWorkspaceChanges()).toBe(false);
}

const refresh = [
  ["ordinary", () => reloadWorkspaceForUser(owner)],
  ["audit", () => auditSaveDeps.reloadWorkspaceForUser(owner)],
] as const;

it.each(refresh)(
  "keeps a local pause through %s reload after a lost enable reply",
  async (_, reload) => {
    await open(false);
    updateProject("p", { autoScheduler: project(true).autoScheduler });
    loseNextReply = true;
    await expect(saveWorkspaceNow()).rejects.toBeTruthy();
    expect(db.state.doc?.projects).toEqual([project(true)]);
    expect(db.state.rev).toBe(8);

    // The local pause matches the last acknowledged row. Explicitly flush
    // offline to clear the debounce timer without confirming the pause.
    updateProject("p", { autoScheduler: project(false).autoScheduler });
    offline = true;
    await saveWorkspaceNow().catch(() => undefined);
    offline = false;
    expect(getState().projects).toEqual([project(false)]);
    expect(db.state.doc?.projects).toEqual([project(true)]);
    expect(db.state.batches).toHaveLength(1);
    h.rpc.mockClear();
    expect(await reload()).toBe("unsaved");
    expect(h.rpc).not.toHaveBeenCalled();
    expect(hasUnsavedWorkspaceChanges()).toBe(true);
    expect(getWorkspaceSaveStatus().kind).not.toBe("saved");
    expect(getState().projects).toEqual([project(false)]);

    // A later explicit save may reconcile the lost write. Ordinary and audit
    // refresh must both work again once the local pause is confirmed.
    await saveWorkspaceNow();
    expect(db.state.doc?.projects).toEqual([project(false)]);
    expect(hasUnsavedWorkspaceChanges()).toBe(false);
    expect(await reload()).toBe("applied");
    expect(getState().projects).toEqual([project(false)]);
  },
);

it("does not undo another tab's pause or monthly limit after a successful draft save", async () => {
  await open(true);
  const remote = { ...project(false), monthlyDiscoveryExhaustedFor: "2027-01" };
  db.state.doc = { ...db.state.doc, projects: [remote] };
  db.state.rev++;
  setState((s) => ({
    ...s,
    content: s.content.map((row) => ({ ...row, markdown: "Local draft edit" })),
  }));
  await saveWorkspaceNow();
  expect(db.state.doc?.content).toEqual([{ ...draft, markdown: "Local draft edit" }]);
  expect(db.state.rev).toBe(9);
  updateProject("p", { name: "Local rename" });
  await saveWorkspaceNow().catch(() => undefined);
  expect(db.state.doc?.projects).toEqual([remote]);
  expect(db.state.rev).toBe(9);
  expect(getState().projects[0].name).toBe("Local rename");
  expect(hasUnsavedWorkspaceChanges()).toBe(true);
  expect(getWorkspaceSaveStatus().kind).toBe("conflict");
});

it("allows a rename after an unrelated remote draft change without replacing the draft", async () => {
  await open(false);
  const remote = { ...draft, markdown: "Remote draft edit" };
  db.state.doc = { ...db.state.doc, content: [remote] };
  db.state.rev++;
  updateProject("p", { name: "Local rename" });
  await saveWorkspaceNow();
  expect(db.state.doc?.projects).toEqual([{ ...project(false), name: "Local rename" }]);
  expect(db.state.doc?.content).toEqual([remote]);
  expect(hasUnsavedWorkspaceChanges()).toBe(false);
  expect(db.state.batches).toHaveLength(1);
});
