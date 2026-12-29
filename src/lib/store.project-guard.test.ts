import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { makeEntityBackend } from "./workspace-entities.testkit";
import type { WorkspaceBundle } from "./workspace-entities";

const h = vi.hoisted(() => ({
  rpc: vi.fn(),
  fetch: vi.fn(() => {
    throw Error("No network in this test");
  }),
}));
vi.mock("@/integrations/supabase/client", () => ({ supabase: { rpc: h.rpc } }));
vi.mock("./entitlements.functions", () => ({
  getMyEntitlementFn: async () => ({ entitlement: { planId: "freePreview" } }),
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));

import {
  getState,
  getWorkspaceSaveStatus,
  hasUnsavedWorkspaceChanges,
  hydrateForUser,
  resetStore,
  saveWorkspaceNow,
  setState,
  updateProject,
} from "./store";

const read = "read_workspace_bundle",
  batch = "apply_workspace_entity_batch";
const p = {
  id: "p",
  name: "Initial",
  targetLocations: ["United States"],
  autoScheduler: {
    enabled: true,
    mode: "auto_publish",
    weekdays: [2, 4],
    publishTime: "09:00",
    timeZone: "Europe/Stockholm",
  },
};
const paused = { ...p, autoScheduler: { ...p.autoScheduler, enabled: false } };
const edited = { ...p, name: "Revised" };
const other = { id: "b", name: "Other" };
const draft = { id: "asset", projectId: p.id, title: "Initial draft", markdown: "Before" };
const original = { projects: [p, other], activeProjectId: p.id, content: [draft] };
let backend: ReturnType<typeof makeEntityBackend>;
let afterRead: ((bundle: WorkspaceBundle) => Promise<void> | void) | undefined;
const requests = (fn: string) =>
  h.rpc.mock.calls.filter(([name]) => name === fn).map(([, args]) => args);
const revisions = () => requests(batch).map((args) => args.p_expected_rev);
const dirty = () => {
  expect(hasUnsavedWorkspaceChanges()).toBe(true);
  expect(getWorkspaceSaveStatus().kind).toBe("conflict");
};
const remote = (patch: Record<string, unknown>) => {
  backend.state.doc = { ...backend.state.doc, ...structuredClone(patch) };
  backend.state.rev++;
};
function editDraft() {
  setState((s) => ({
    ...s,
    content: s.content.map((row) => ({ ...row, markdown: "Local edit" })),
  }));
}
beforeEach(async () => {
  resetStore();
  vi.stubGlobal("window", { localStorage: { getItem: () => null } });
  vi.stubGlobal("fetch", h.fetch);
  backend = makeEntityBackend();
  backend.state.doc = structuredClone(original);
  backend.state.rev = 7;
  afterRead = undefined;
  h.rpc.mockReset().mockImplementation(async (fn: string, args: Record<string, unknown>) => {
    // No shared references across the simulated JSON transport. A second tab
    // can commit a new revision even while this snapshot is in transit.
    const result = structuredClone(await backend.rpc(fn, JSON.parse(JSON.stringify(args))));
    if (fn === read && afterRead) {
      const work = afterRead;
      afterRead = undefined;
      await work(result.data as WorkspaceBundle);
    }
    return result;
  });
  await hydrateForUser("owner");
  expect(getState().rev).toBe(7);
  h.rpc.mockClear();
});
afterEach(() => {
  resetStore();
  vi.unstubAllGlobals();
  expect(h.fetch).not.toHaveBeenCalled();
});

it("rejects stale non-null revisions before any batch effects, including revision zero", async () => {
  const args = {
    p_deletes: [{ collection: "projects", entity_id: p.id }],
    p_meta: { activeProjectId: other.id },
  };
  await expect(backend.rpc(batch, { ...args, p_expected_rev: 0 })).resolves.toEqual({
    data: null,
    error: { code: "40001", message: "workspace_conflict" },
  });
  expect(backend.state).toMatchObject({ rev: 7, doc: original, batches: [] });
  await expect(backend.rpc(batch, { p_expected_rev: 7 })).resolves.toEqual({
    data: 8,
    error: null,
  });
  await expect(backend.rpc(batch, { p_expected_rev: null })).resolves.toEqual({
    data: 9,
    error: null,
  });
});
it("uses the acknowledged revision for project changes without duplicating whole-row data", async () => {
  updateProject(p.id, { name: edited.name });
  await saveWorkspaceNow();
  updateProject(p.id, { businessName: "Example Studio" });
  await saveWorkspaceNow();
  expect(revisions()).toEqual([7, 8]);
  expect(requests(read)).toEqual([]);
  expect(requests(batch)[0].p_upserts[0]).not.toHaveProperty("expected_data");
  expect(backend.state.doc?.projects).toEqual([
    { ...edited, businessName: "Example Studio" },
    other,
  ]);
  expect(getWorkspaceSaveStatus().kind).toBe("saved");
});
it.each([
  ["paused automatic publishing", [paused, other]],
  ["removed the project", [other]],
  ["changed the main location", [{ ...p, mainLocation: "California" }, other]],
  [
    "changed the publishing destination",
    [{ ...p, publishEndpoint: "https://example.invalid/new" }, other],
  ],
  ["moved the project", [other, p]],
] as const)("retains local edits after another session has %s", async (_, projects) => {
  remote({ projects });
  updateProject(p.id, { name: edited.name });
  editDraft();
  await expect(saveWorkspaceNow()).rejects.toBeTruthy();
  dirty();
  expect(getState().projects[0]).toEqual(edited);
  expect(getState().content[0].markdown).toBe("Local edit");
  expect(backend.state.doc).toEqual({ ...original, projects });
  expect(backend.state.batches).toHaveLength(0);
  expect(revisions()).toEqual([7]);
  expect(requests(read)).toEqual([{ p_user_id: "owner" }]);
});
it("refuses to delete a project edited in another session", async () => {
  remote({ projects: [p, { ...other, name: "Changed" }] });
  setState((s) => ({ ...s, projects: s.projects.filter((row) => row.id !== other.id) }));
  await expect(saveWorkspaceNow()).rejects.toBeTruthy();
  dirty();
  expect(backend.state.doc?.projects).toEqual([p, { ...other, name: "Changed" }]);
});
it("does not trust the revision returned by a separate, non-project write", async () => {
  remote({ projects: [paused, other] });
  editDraft();
  await saveWorkspaceNow();
  expect(revisions()).toEqual([null]);
  expect(getState().rev).toBe(9);
  updateProject(p.id, { name: edited.name });
  await expect(saveWorkspaceNow()).rejects.toBeTruthy();
  dirty();
  expect(backend.state.doc?.projects).toEqual([paused, other]);
  expect(backend.state.doc?.content).toEqual([{ ...draft, markdown: "Local edit" }]);
});
it("retries one unaffected row with the rechecked revision and never blesses a different stale project", async () => {
  const changed = { ...other, mainLocation: "Other region" };
  remote({ projects: [p, changed] });
  updateProject(p.id, { name: edited.name });
  await saveWorkspaceNow();
  expect(revisions()).toEqual([7, 8]);
  expect(requests(read)).toHaveLength(1);
  expect(backend.state.doc?.projects).toEqual([edited, changed]);
  expect(getWorkspaceSaveStatus().kind).toBe("saved");
  updateProject(other.id, { name: "Local edit" });
  await expect(saveWorkspaceNow()).rejects.toBeTruthy();
  dirty();
  expect(backend.state.doc?.projects).toEqual([edited, changed]);
});
it("checks the exact project ordinal, even when compacting the array would hide a gap", async () => {
  remote({ content: [] });
  afterRead = (bundle) => {
    for (const row of bundle.entities) if (row.collection === "projects") row.ord += 1;
  };
  updateProject(p.id, { name: edited.name });
  await expect(saveWorkspaceNow()).rejects.toBeTruthy();
  dirty();
  expect(backend.state.batches).toEqual([]);
});

async function startPaused() {
  resetStore();
  backend.state.doc = structuredClone({ ...original, projects: [paused, other] });
  await hydrateForUser("owner");
  h.rpc.mockClear();
}
function setAutomatic(enabled: boolean) {
  updateProject(p.id, { autoScheduler: { ...p.autoScheduler, mode: "auto_publish", enabled } });
}
it.each(["conflict", "gap"])(
  "drops a superseded enable while checking a revision %s",
  async (reason) => {
    await startPaused();
    remote({ projects: [paused, { ...other, name: "Other change" }] });
    if (reason === "gap") {
      editDraft();
      await saveWorkspaceNow();
      expect(revisions()).toEqual([null]);
      h.rpc.mockClear();
    }
    const before = structuredClone(backend.state);
    const localRev = getState().rev;
    setAutomatic(true);
    afterRead = () => {
      setAutomatic(false);
      // One case returns to the original clean row. The other retains a
      // separate edit that must survive without reviving the older enable.
      if (reason === "gap") updateProject(p.id, { name: "Still local" });
    };
    await expect(saveWorkspaceNow()).rejects.toBeTruthy();
    expect(requests(read)).toHaveLength(1);
    expect(revisions()).toEqual(reason === "gap" ? [] : [7]);
    expect(backend.state).toEqual(before);
    expect(getState().rev).toBe(localRev);
    expect(getState().projects[0]).toEqual(
      reason === "gap" ? { ...paused, name: "Still local" } : paused,
    );
    expect(hasUnsavedWorkspaceChanges()).toBe(reason === "gap");
  },
);
async function loseAcknowledgement() {
  h.rpc.mockImplementationOnce(async (fn: string, args: Record<string, unknown>) => {
    await backend.rpc(fn, args);
    throw Error("Lost response");
  });
  await expect(saveWorkspaceNow()).rejects.toBeTruthy();
  expect(getWorkspaceSaveStatus().kind).toBe("unconfirmed");
  expect(backend.state.rev).toBe(8);
}
it.each([
  ["enable", paused],
  [
    "enable",
    { ...paused, autoScheduler: { ...paused.autoScheduler, timeZone: "America/Chicago" } },
  ],
  ["edit", { ...edited, mainLocation: "Remote edit" }],
] as const)(
  "does not undo a newer remote change after a lost %s acknowledgement (case %#)",
  async (action, newer) => {
    if (action === "enable") {
      await startPaused();
      setAutomatic(true);
    } else updateProject(p.id, { name: edited.name });
    await loseAcknowledgement();
    const first = action === "enable" ? p : edited;
    expect(backend.state.doc?.projects).toEqual([first, other]);
    // A pause can return every field to the original value even though the
    // previous enable reached the database. A later profile edit must not undo it.
    remote({ projects: [newer, other] });
    updateProject(p.id, { businessName: "Example Studio" });
    await expect(saveWorkspaceNow()).rejects.toBeTruthy();
    expect(hasUnsavedWorkspaceChanges()).toBe(true);
    expect(getState().projects[0]).toEqual({ ...first, businessName: "Example Studio" });
    expect(backend.state.rev).toBe(9);
    expect(backend.state.batches).toHaveLength(1);
    expect(backend.state.doc?.projects).toEqual([newer, other]);
  },
);
it("accepts an identical committed save after acknowledgement was lost", async () => {
  updateProject(p.id, { name: edited.name });
  await loseAcknowledgement();
  expect(backend.state.doc?.projects).toEqual([edited, other]);
  await saveWorkspaceNow();
  expect(requests(read)).toHaveLength(1);
  expect(getWorkspaceSaveStatus().kind).toBe("saved");
  expect(backend.state.doc?.projects).toEqual([edited, other]);
  const attempts = requests(batch).length;
  await saveWorkspaceNow();
  expect(requests(batch)).toHaveLength(attempts);
});
it.each([7, 6])(
  "never retries after a revision conflict followed by stale read %i",
  async (revision) => {
    // The current server revision is 8. The reader incorrectly reports a
    // snapshot at or below 7, the precondition the server already rejected.
    remote({ content: [] });
    afterRead = (bundle) => {
      bundle.meta.rev = revision;
    };
    updateProject(p.id, { name: edited.name });
    await expect(saveWorkspaceNow()).rejects.toBeTruthy();
    expect(requests(read)).toHaveLength(1);
    expect(revisions()).toEqual([7]);
    expect(backend.state.batches).toEqual([]);
    expect(backend.state.doc?.projects).toEqual([p, other]);
    expect(hasUnsavedWorkspaceChanges()).toBe(true);
    expect(getState().projects[0]).toEqual(edited);
  },
);
it("fails closed on a second change between the conflict read and the one guarded retry", async () => {
  remote({ content: [] });
  afterRead = () => remote({ projects: [paused, other] });
  updateProject(p.id, { name: edited.name });
  await expect(saveWorkspaceNow()).rejects.toBeTruthy();
  dirty();
  expect(revisions()).toEqual([7, 8]);
  expect(requests(read)).toHaveLength(1);
  expect(backend.state.batches).toEqual([]);
  expect(backend.state.doc?.projects).toEqual([paused, other]);
});
it("keeps the original content precondition on a compatible project retry", async () => {
  remote({ projects: [p, { ...other, name: "Changed" }] });
  updateProject(p.id, { name: edited.name });
  editDraft();
  await saveWorkspaceNow();
  expect(revisions()).toEqual([7, 8]);
  for (const call of requests(batch)) {
    expect(call.p_upserts).toContainEqual(
      expect.objectContaining({ collection: "content", entity_id: draft.id, expected_data: draft }),
    );
  }
  expect(backend.state.doc?.content).toEqual([{ ...draft, markdown: "Local edit" }]);
});
it("refuses the whole mixed batch when its draft changed elsewhere", async () => {
  const recovered = { ...draft, markdown: "Recovered remotely" };
  remote({ content: [recovered] });
  updateProject(p.id, { name: edited.name });
  editDraft();
  await expect(saveWorkspaceNow()).rejects.toBeTruthy();
  dirty();
  expect(revisions()).toEqual([7]);
  expect(backend.state.doc).toEqual({ ...original, content: [recovered] });
  expect(getState().projects[0]).toEqual(edited);
  expect(getState().content[0].markdown).toBe("Local edit");
});
it("never retries on a failed conflict read and keeps the original dirty snapshot", async () => {
  remote({ projects: [paused, other] });
  backend.state.errors.read = { message: "unavailable" };
  updateProject(p.id, { name: edited.name });
  await expect(saveWorkspaceNow()).rejects.toBeTruthy();
  expect(getWorkspaceSaveStatus().kind).toBe("unconfirmed");
  expect(hasUnsavedWorkspaceChanges()).toBe(true);
  expect(revisions()).toEqual([7]);
  expect(requests(read)).toHaveLength(1);
  delete backend.state.errors.read;
  await expect(saveWorkspaceNow()).rejects.toBeTruthy();
  dirty();
  expect(backend.state.batches).toEqual([]);
  expect(getState().projects[0]).toEqual(edited);
});
it.each([
  { code: "40001", message: "workspace_content_changed" },
  { code: "40001", message: "other failure" },
  { code: "P0002", message: "workspace_conflict" },
  { code: "503", message: "unavailable" },
])("does not resubmit after $code / $message", async (error) => {
  backend.state.errors.apply = error;
  updateProject(p.id, { name: edited.name });
  await expect(saveWorkspaceNow()).rejects.toBeTruthy();
  expect(hasUnsavedWorkspaceChanges()).toBe(true);
  expect(revisions()).toEqual([7]);
  expect(requests(read)).toEqual([]);
  expect(backend.state.doc).toEqual(original);
});
it.each([null, 7, 9])(
  "does not advance the project baseline on an invalid save acknowledgement (%s)",
  async (rev) => {
    updateProject(p.id, { name: edited.name });
    h.rpc.mockResolvedValueOnce({ data: rev, error: null });
    await expect(saveWorkspaceNow()).rejects.toBeTruthy();
    expect(getWorkspaceSaveStatus().kind).toBe("unconfirmed");
    expect(getState().rev).toBe(7);
    await saveWorkspaceNow();
    expect(revisions()).toEqual([7, 7]);
    expect(backend.state.doc?.projects).toEqual([edited, other]);
  },
);
it.each(["owner", "replacement"])(
  "rejects a stale collision read after a fresh session for %s",
  async (user) => {
    remote({ content: [] });
    const retired = backend;
    afterRead = async () => {
      resetStore();
      backend = makeEntityBackend();
      backend.state.rev = 13;
      backend.state.doc = { projects: [paused], activeProjectId: p.id };
      await hydrateForUser(user);
    };
    updateProject(p.id, { name: edited.name });
    await expect(saveWorkspaceNow()).rejects.toBeTruthy();
    expect(getState()).toMatchObject({ userId: user, rev: 13, projects: [paused] });
    expect(getWorkspaceSaveStatus().kind).toBe("saved");
    expect(backend.state.batches).toEqual([]);
    expect(retired.state.batches).toEqual([]);
    expect(revisions()).toEqual([7]);
  },
);
it("serializes later changes against the first acknowledgement", async () => {
  updateProject(p.id, { name: edited.name });
  let queued: Promise<void> | undefined;
  h.rpc.mockImplementationOnce(async (fn: string, args: Record<string, unknown>) => {
    const answer = await backend.rpc(fn, args);
    updateProject(p.id, { mainLocation: "New York" });
    queued = saveWorkspaceNow();
    return answer;
  });
  await saveWorkspaceNow();
  await queued;
  expect(revisions()).toEqual([7, 8]);
  expect(backend.state.doc?.projects).toEqual([{ ...edited, mainLocation: "New York" }, other]);
  expect(getWorkspaceSaveStatus().kind).toBe("saved");
});

it("persists an explicit return to the original pause when the lost enable actually committed", async () => {
  await startPaused();
  setAutomatic(true);
  await loseAcknowledgement();
  setAutomatic(false);
  expect(hasUnsavedWorkspaceChanges()).toBe(true);
  await saveWorkspaceNow();
  expect(requests(read)).toHaveLength(1);
  expect(revisions()).toEqual([7, 8]);
  expect(backend.state.doc?.projects).toEqual([paused, other]);
  expect(hasUnsavedWorkspaceChanges()).toBe(false);
});

it("never fabricates a project delete for an uncertain create that disappeared locally", async () => {
  setState((s) => ({ ...s, projects: [...s.projects, { id: "new", name: "New" } as never] }));
  await loseAcknowledgement();
  setState((s) => ({ ...s, projects: s.projects.filter((row) => row.id !== "new") }));
  await expect(saveWorkspaceNow()).rejects.toThrow(/changed in another session/i);
  expect(hasUnsavedWorkspaceChanges()).toBe(true);
  expect(revisions()).toEqual([7]);
  expect(backend.state.doc?.projects).toHaveLength(3);
});

it("leaves rejected project batches out of the legacy backfill path", async () => {
  backend.state.doc = null;
  updateProject(p.id, { name: edited.name });
  await expect(saveWorkspaceNow()).rejects.toMatchObject({ code: "P0002" });
  expect(backend.state.backfills).toHaveLength(0);
  expect(hasUnsavedWorkspaceChanges()).toBe(true);
});

it("keeps a newer unrelated local edit for the next save instead of dropping it", async () => {
  remote({ projects: [p, { ...other, name: "Remote" }] });
  updateProject(p.id, { name: edited.name });
  afterRead = editDraft;
  await saveWorkspaceNow();
  expect(backend.state.doc?.projects).toEqual([edited, { ...other, name: "Remote" }]);
  expect(backend.state.doc?.content).toEqual([draft]);
  expect(hasUnsavedWorkspaceChanges()).toBe(true);
  await saveWorkspaceNow();
  expect(backend.state.doc?.content).toEqual([{ ...draft, markdown: "Local edit" }]);
});

it("does not carry an unknown project attempt across a session boundary", async () => {
  updateProject(p.id, { name: edited.name });
  await loseAcknowledgement();
  resetStore();
  backend.state.doc = structuredClone(original);
  backend.state.rev = 21;
  await hydrateForUser("owner");
  expect(hasUnsavedWorkspaceChanges()).toBe(false);
  updateProject(p.id, { mainLocation: "New" });
  await saveWorkspaceNow();
  expect(revisions()).toEqual([7, 21]);
});
