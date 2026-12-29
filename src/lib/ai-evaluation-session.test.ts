/** Real comparison orchestration, session lifecycle and workspace persistence.
 * Only model responses and the storage transport are simulated. */
import { beforeEach, afterEach, vi, describe, it, expect } from "vitest";
import type { AiEvaluationRun } from "./types";
import { makeEntityBackend } from "./workspace-entities.testkit";
import {
  comparisonScope,
  runWorkspaceComparison,
  isCurrentComparison,
  changeComparisonFeedback,
} from "./ai-evaluation-session";
import type { FrozenEvaluationInput } from "./ai-evaluation";
import { EVALUATION_SESSION_CHANGED } from "./ai-evaluation-guard";
import {
  getState,
  setActiveProject,
  hydrateForUser,
  resetStore,
  setState,
  saveWorkspaceNow,
} from "./store";
import {
  resetProducerSessionsForTests,
  getPendingProducerWork,
  acquireClosingLease,
} from "./producer-session";

const h = vi.hoisted(() => ({
  backend: null as unknown as ReturnType<
    typeof import("./workspace-entities.testkit").makeEntityBackend
  >,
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

const owner = "00000000-0000-4000-8000-000000000001";
const other = "00000000-0000-4000-8000-000000000002";
const readScope = () => comparisonScope(owner, getState())!;
const run = (id = "a", projectId = "p"): AiEvaluationRun => ({
  id,
  projectId,
  taskType: "contentGeneration",
  existingModel: "first",
  candidateModel: "second",
  existingStatus: "success",
  candidateStatus: "success",
  createdAt: "2026-01-01T00:00:00.000Z",
});
function input(): FrozenEvaluationInput {
  return {
    task: "contentGeneration",
    project: getState().projects.find((p) => p.id === "p")!,
    services: [],
    livePages: [],
    existingModel: "first",
    candidateModel: "second",
    candidateConfigured: true,
    contentLanguage: "English",
    explanationLanguage: "English",
    opportunity: {
      id: "record",
      projectId: "p",
      title: "Synthetic example",
      language: "English",
    } as FrozenEvaluationInput["opportunity"],
  };
}
const mounted = () => true;
function adapters() {
  const generateContent = vi.fn(async (_data: Record<string, unknown>) => ({
    markdown: "Private example",
  }));
  return {
    generateContent,
    improveDraft: vi.fn(),
    generateAuthority: vi.fn(),
    evaluateQuality: vi.fn(),
    uid: () => "new",
    now: () => 0,
    needAssetMessage: "Select a draft",
  };
}
function fresh() {
  h.backend = makeEntityBackend();
  h.backend.state.doc = {
    projects: [
      { id: "p", name: "Example" },
      { id: "q", name: "Second" },
    ],
    opportunities: [],
    content: [],
    aiEvaluationRuns: [],
    activeProjectId: "p",
  };
  h.backend.state.rev = 1;
}
beforeEach(async () => {
  vi.clearAllMocks();
  vi.stubGlobal("window", globalThis as unknown as Window);
  vi.stubGlobal("fetch", () => {
    throw new Error("offline only");
  });
  fresh();
  resetStore();
  resetProducerSessionsForTests();
  await hydrateForUser(owner);
});
afterEach(() => {
  resetStore();
  resetProducerSessionsForTests();
  vi.unstubAllGlobals();
});

describe("comparison with the real workspace and a local entity backend", () => {
  it("saves the comparison for one owner, preserves ratings and updates the correct note", async () => {
    const scope = readScope();
    const tasks = adapters();
    const outcome = await runWorkspaceComparison(scope, mounted, input(), tasks);
    expect(outcome.saveUnconfirmed).toBe(false);
    expect(outcome.result.kind).toBe("recorded");
    expect(
      tasks.generateContent.mock.calls.map(([value]) => value.expectedEvaluationOwnerId),
    ).toEqual([owner, owner]);
    const row = getState().aiEvaluationRuns[0];
    expect(row.projectId).toBe("p");
    expect(
      changeComparisonFeedback(scope, mounted, row, { side: "existing", key: "quality", value: 5 }),
    ).toBe(true);
    expect(
      changeComparisonFeedback(scope, mounted, row, {
        side: "candidate",
        key: "usefulness",
        value: 3,
      }),
    ).toBe(true);
    expect(changeComparisonFeedback(scope, mounted, row, { notes: "Saved by the owner" })).toBe(
      true,
    );
    await saveWorkspaceNow();
    expect(h.backend.state.doc).toMatchObject({
      aiEvaluationRuns: [
        {
          id: "new",
          projectId: "p",
          notes: "Saved by the owner",
          ratings: { existing: { quality: 5 }, candidate: { usefulness: 3 } },
        },
      ],
    });
    expect(getPendingProducerWork().unretained).toBe(0);
  });
  it.each([
    "different project",
    "away and back",
    "another user",
    "new session",
    "record removed",
    "ambiguous project",
    "unmounted",
    "closing session",
    "signed out",
  ])("stops after the first request on %s", async (how) => {
    const scope = readScope();
    const tasks = adapters();
    let live = true;
    tasks.generateContent.mockImplementationOnce(async () => {
      switch (how) {
        case "different project":
          setActiveProject("q");
          break;
        case "away and back":
          setActiveProject("q");
          setActiveProject("p");
          break;
        case "another user":
          resetStore();
          fresh();
          await hydrateForUser(other);
          break;
        case "new session":
          resetStore();
          fresh();
          await hydrateForUser(owner);
          break;
        case "record removed":
          setState((s) => ({ ...s, projects: s.projects.slice(1) }));
          break;
        case "ambiguous project":
          setState((s) => ({ ...s, projects: [...s.projects, s.projects[0]] }));
          break;
        case "unmounted":
          live = false;
          break;
        case "closing session":
          acquireClosingLease();
          break;
        case "signed out":
          resetStore();
          break;
      }
      return { markdown: "Late example" };
    });
    await expect(runWorkspaceComparison(scope, () => live, input(), tasks)).rejects.toMatchObject({
      code: how === "closing session" ? "signing_out" : "stale_session",
    });
    expect(tasks.generateContent).toHaveBeenCalledTimes(1);
    expect(getState().aiEvaluationRuns).toHaveLength(0);
    expect(h.backend.state.batches).toHaveLength(0);
    expect(getPendingProducerWork().unretained).toBe(0);
  });
  it("allows equivalent project data updates within one selection", () => {
    const scope = readScope();
    setState((s) => ({ ...s, projects: s.projects.map((p) => ({ ...p })) }));
    setActiveProject("p");
    expect(isCurrentComparison(scope)).toBe(true);
  });
  it("does not admit a stale selection even if the requested project is active again", async () => {
    const scope = readScope();
    setActiveProject("q");
    setActiveProject("p");
    const tasks = adapters();
    await expect(runWorkspaceComparison(scope, mounted, input(), tasks)).rejects.toMatchObject({
      code: "stale_session",
    });
    expect(tasks.generateContent).not.toHaveBeenCalled();
  });
  it("suppresses a failed first request across a switch", async () => {
    const tasks = adapters();
    tasks.generateContent.mockImplementationOnce(async () => {
      setActiveProject("q");
      throw Error("Transport");
    });
    await expect(
      runWorkspaceComparison(readScope(), mounted, input(), tasks),
    ).rejects.toMatchObject({ code: "stale_session" });
    expect(tasks.generateContent).toHaveBeenCalledTimes(1);
    expect(getState().aiEvaluationRuns).toHaveLength(0);
  });
  it("does not treat an authenticated owner refusal as a model error", async () => {
    const tasks = adapters();
    tasks.generateContent.mockRejectedValueOnce(new Error(EVALUATION_SESSION_CHANGED));
    await expect(runWorkspaceComparison(readScope(), mounted, input(), tasks)).rejects.toThrow(
      EVALUATION_SESSION_CHANGED,
    );
    expect(tasks.generateContent).toHaveBeenCalledTimes(1);
    expect(getState().aiEvaluationRuns).toHaveLength(0);
  });
  it("does not attach a late second answer after the owner leaves", async () => {
    const tasks = adapters();
    tasks.generateContent
      .mockResolvedValueOnce({ markdown: "First" })
      .mockImplementationOnce(async () => {
        setActiveProject("q");
        return { markdown: "Second" };
      });
    await expect(
      runWorkspaceComparison(readScope(), mounted, input(), tasks),
    ).rejects.toMatchObject({ code: "stale_session" });
    expect(tasks.generateContent).toHaveBeenCalledTimes(2);
    expect(getState().aiEvaluationRuns).toHaveLength(0);
  });
  it("blocks overlapping attempts in the same workspace", async () => {
    const scope = readScope();
    const tasks = adapters();
    let resolve!: (result: { markdown: string }) => void;
    tasks.generateContent.mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolve = r;
        }),
    );
    const first = runWorkspaceComparison(scope, mounted, input(), tasks);
    await expect(runWorkspaceComparison(scope, mounted, input(), tasks)).rejects.toThrow(
      /Already generating/,
    );
    expect(tasks.generateContent).toHaveBeenCalledTimes(1);
    resolve({ markdown: "Original" });
    await first;
    expect(tasks.generateContent).toHaveBeenCalledTimes(2);
    expect(getState().aiEvaluationRuns).toHaveLength(1);
  });
  it("will not rate or annotate duplicate identifiers or a prior visit to a project", () => {
    const scope = readScope();
    const row = run();
    setState((s) => ({ ...s, aiEvaluationRuns: [row, run("a", "q")] }));
    expect(changeComparisonFeedback(scope, mounted, row, { notes: "Late note" })).toBe(false);
    setState((s) => ({ ...s, aiEvaluationRuns: [row] }));
    setActiveProject("q");
    setActiveProject("p");
    expect(
      changeComparisonFeedback(scope, mounted, row, { side: "existing", key: "quality", value: 5 }),
    ).toBe(false);
    expect(getState().aiEvaluationRuns).toEqual([row]);
  });
  it("refuses a missing owner or an off-project opportunity before dispatch", async () => {
    expect(comparisonScope(other, getState())).toBeNull();
    expect(comparisonScope(undefined, getState())).toBeNull();
    const args = input();
    args.opportunity!.projectId = "q";
    const tasks = adapters();
    await expect(runWorkspaceComparison(readScope(), mounted, args, tasks)).rejects.toMatchObject({
      code: "source_changed",
    });
    expect(tasks.generateContent).not.toHaveBeenCalled();
  });
  it("refuses to insert a run whose generated identifier collides with another project's history", async () => {
    const row = run("new", "q");
    setState((s) => ({ ...s, aiEvaluationRuns: [row] }));
    await expect(
      runWorkspaceComparison(readScope(), mounted, input(), adapters()),
    ).rejects.toMatchObject({ code: "source_changed" });
    expect(getState().aiEvaluationRuns).toEqual([row]);
    expect(h.backend.state.batches).toHaveLength(0);
  });
  it.each([0, 2.1, 6, NaN])("refuses an invalid rating %s", (value) => {
    const row = run();
    setState((s) => ({ ...s, aiEvaluationRuns: [row] }));
    expect(
      changeComparisonFeedback(readScope(), mounted, row, {
        side: "candidate",
        key: "quality",
        value,
      }),
    ).toBe(false);
    expect(getState().aiEvaluationRuns).toEqual([row]);
  });
  it("refuses a rating for a failed or absent side and ignores a replaced run", () => {
    const row: AiEvaluationRun = {
      ...run(),
      existingStatus: "error",
      candidateStatus: "notConfigured",
    };
    setState((s) => ({ ...s, aiEvaluationRuns: [row] }));
    for (const side of ["existing", "candidate"] as const) {
      expect(
        changeComparisonFeedback(readScope(), mounted, row, { side, key: "quality", value: 4 }),
      ).toBe(false);
    }
    expect(
      changeComparisonFeedback(
        readScope(),
        mounted,
        { ...row, createdAt: "2026-01-02T00:00:00.000Z" },
        { notes: "old" },
      ),
    ).toBe(false);
    expect(getState().aiEvaluationRuns).toEqual([row]);
  });
  it("keeps local output after an unconfirmed save and avoids requesting either model again", async () => {
    h.backend.state.errors.apply = { message: "offline" };
    const tasks = adapters();
    const outcome = await runWorkspaceComparison(readScope(), mounted, input(), tasks);
    expect(outcome.saveUnconfirmed).toBe(true);
    expect(tasks.generateContent).toHaveBeenCalledTimes(2);
    expect(getState().aiEvaluationRuns).toHaveLength(1);
    expect(h.backend.state.doc).toMatchObject({ aiEvaluationRuns: [] });
    delete h.backend.state.errors.apply;
    await saveWorkspaceNow();
    expect(h.backend.state.doc).toMatchObject({ aiEvaluationRuns: [{ id: "new" }] });
    expect(tasks.generateContent).toHaveBeenCalledTimes(2);
  });
});
