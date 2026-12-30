import { requestSetupTopics } from "./setup-topics";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";

// Execute the real route handler with controlled service boundaries. No router,
// account credentials, network, provider calls or production workspace are used.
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
let handler = "";
function find(node: ts.Node) {
  if (ts.isFunctionDeclaration(node) && node.name?.text === "handleGenerate")
    handler = node.getText(ast);
  ts.forEachChild(node, find);
}
find(ast);
if (!handler) throw new Error("The actual onboarding completion handler must be tested.");
const executable = ts.transpileModule(handler, {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

function fixture(
  options: {
    auditEntry?: boolean;
    planFails?: boolean;
    prior?: boolean;
    unchecked?: boolean;
    auditFails?: boolean;
    oldOpportunity?: boolean;
  } = {},
) {
  const events: string[] = [];
  const opportunities = options.oldOpportunity
    ? [{ id: "old-opportunity", projectId: "test-project" }]
    : [];
  const batch = [{ id: "new-topic", projectId: "test-project", status: "suggested" }];
  const deps = {
    requestSetupTopics,
    mayRequestTopics: true,
    confirmedSetupStillCurrent: vi.fn(async () => true),
    getActiveProjectRevision: () => 1,
    aiConsent: !options.unchecked,
    c: (key: string) => key,
    getConfirmedSetupTopics: vi
      .fn()
      .mockReturnValueOnce(options.prior ? batch : [])
      .mockReturnValue(batch),
    audit: options.auditEntry ? { onReady: vi.fn() } : undefined,
    generatingRef: { current: false },
    alive: { current: true },
    setGenerating: vi.fn(),
    setAiConsent: vi.fn(),
    setGenStatus: vi.fn(),
    setReviewProjectId: vi.fn(),
    setCompletedProjectId: vi.fn(),
    reviewProjectId: "test-project",
    completedProjectId: "test-project",
    pendingCompletion: { current: null },
    ownerId: "test-owner",
    setupEpoch: 1,
    canRetryCompletion: (id: string) => id === "test-project",
    selectSetupProject: (id: string) => id === "test-project",
    currentSetupProject: (id: string) =>
      id === "test-project"
        ? { id, websiteUrl: options.auditFails ? "https://example.invalid" : "" }
        : null,
    pendingProjectId: { current: "test-project" },
    updateProject: vi.fn(),
    persistSetupProject: vi.fn(),
    saveWorkspaceNow: vi.fn().mockResolvedValue(undefined),
    getState: () => ({
      activeProjectId: "test-project",
      projects: [{ id: "test-project", primaryLanguage: "English" }],
      services: [],
      opportunities,
    }),
    w: {
      services: [],
      websiteUrl: options.auditFails ? "https://example.invalid" : "",
      competitorUrls: [],
    },
    addService: vi.fn(),
    ProjectLimitError: class extends Error {},
    generateSeoOpportunities: options.planFails
      ? vi.fn().mockRejectedValue(new Error("budget_unconfigured"))
      : vi.fn().mockResolvedValue(batch),
    generateContentCalendar: vi.fn(),
    runSiteAudit: options.auditFails
      ? vi.fn().mockRejectedValue(new Error("audit unavailable"))
      : vi.fn(),
    runCompetitorGap: vi.fn(),
    pickSampleOpportunity: () => opportunities[0] ?? null,
    generateContentForOpportunity: vi.fn().mockResolvedValue({ id: "sample-draft" }),
    defaultAssetTypeFor: vi.fn().mockReturnValue("blog"),
    sessionStorage: { removeItem: vi.fn() },
    draftKey: "synthetic-draft",
    navigate: vi.fn(async () => {
      events.push("navigation");
    }),
    t: (key: string) => key,
    toast: {
      success: vi.fn((key: string) => events.push(key)),
      message: vi.fn((key: string) => events.push(key)),
      error: vi.fn(),
    },
  };
  const run = new Function(...Object.keys(deps), `${executable}\nreturn handleGenerate;`)(
    ...Object.values(deps),
  ) as (reviewed: boolean, useAi?: boolean) => Promise<void>;
  return { run, deps, events };
}

describe("real onboarding completion outcome", () => {
  it("returns the audit customer to review after acknowledged setup without starting billable work", async () => {
    const f = fixture({ auditEntry: true });
    f.deps.persistSetupProject.mockResolvedValue("test-project");
    await f.run(false);
    expect(f.deps.persistSetupProject).toHaveBeenCalledWith(true);
    // Audit setup and services are acknowledged in one batch inside persistSetupProject.
    expect(f.deps.saveWorkspaceNow).not.toHaveBeenCalled();
    expect(f.deps.audit?.onReady).toHaveBeenCalledOnce();
    expect(f.deps.generateSeoOpportunities).not.toHaveBeenCalled();
    expect(f.deps.runSiteAudit).not.toHaveBeenCalled();
    expect(f.deps.generateContentForOpportunity).not.toHaveBeenCalled();
  });
  it("completes reviewed setup with zero AI calls unless AI work was explicitly requested", async () => {
    const f = fixture({ oldOpportunity: true });
    f.deps.w.websiteUrl = "https://example.invalid";
    await f.run(true);
    expect(f.deps.saveWorkspaceNow).toHaveBeenCalled();
    expect(f.deps.setCompletedProjectId).toHaveBeenCalledWith("test-project");
    for (const ai of [
      f.deps.generateSeoOpportunities,
      f.deps.generateContentCalendar,
      f.deps.runSiteAudit,
      f.deps.runCompetitorGap,
      f.deps.generateContentForOpportunity,
    ])
      expect(ai).not.toHaveBeenCalled();
    // The customer stays on the completion screen: no navigation, no "ready" claim.
    expect(f.deps.navigate).not.toHaveBeenCalled();
    expect(f.events).toEqual([]);
    expect(f.deps.generatingRef.current).toBe(false);
  });
  it("does not show the completion screen when the save fails", async () => {
    const f = fixture();
    f.deps.saveWorkspaceNow.mockRejectedValue(new Error("offline"));
    await f.run(true);
    expect(f.deps.setCompletedProjectId).not.toHaveBeenCalled();
    expect(f.deps.toast.error).toHaveBeenCalledWith("onboarding.toast.saveError");
    expect(f.deps.generateSeoOpportunities).not.toHaveBeenCalled();
  });
  it("on denial leaves the setup in place, reports no work ready and never auto retries", async () => {
    const f = fixture({ planFails: true, oldOpportunity: true });
    await f.run(true, true);
    expect(f.deps.setAiConsent).toHaveBeenCalledExactlyOnceWith(false);
    expect(f.deps.saveWorkspaceNow).toHaveBeenCalled();
    expect(f.deps.generateSeoOpportunities).toHaveBeenCalledTimes(1);
    expect(f.deps.generateContentCalendar).not.toHaveBeenCalled();
    expect(f.deps.generateContentForOpportunity).not.toHaveBeenCalled();
    expect(f.events).toEqual([]);
    expect(f.deps.toast.error).toHaveBeenCalledWith("continuity.ai.failed");
    expect(f.deps.generatingRef.current).toBe(false);
  });
  it.each([true, false])(
    "hands saved topics to Discover instead of drafting any previous opportunity (%s)",
    async (oldOpportunity) => {
      const f = fixture({ oldOpportunity, auditFails: true });
      await f.run(true, true);
      expect(f.deps.generateSeoOpportunities).toHaveBeenCalledExactlyOnceWith("test-project", {
        expectedSetupOwnerId: "test-owner",
      });
      expect(f.deps.generateContentCalendar).not.toHaveBeenCalled();
      expect(f.deps.generateContentForOpportunity).not.toHaveBeenCalled();
      expect(f.deps.runSiteAudit).not.toHaveBeenCalled();
      expect(f.deps.runCompetitorGap).not.toHaveBeenCalled();
      expect(f.deps.navigate).toHaveBeenCalledWith({
        to: "/app/plan",
        search: { view: "discover" },
      });
      expect(f.events).toEqual(["navigation", "continuity.ai.saved"]);
    },
  );
  it("will not dispatch without the current permission, even if called directly", async () => {
    const f = fixture({ unchecked: true });
    await f.run(true, true);
    expect(f.deps.generateSeoOpportunities).not.toHaveBeenCalled();
    expect(f.deps.saveWorkspaceNow).not.toHaveBeenCalled();
    expect(f.events).toEqual([]);
  });
  it("does not generate when access has not been confirmed", async () => {
    const f = fixture();
    f.deps.mayRequestTopics = false;
    const deps = f.deps;
    const run = new Function(...Object.keys(deps), executable + "\nreturn handleGenerate;")(
      ...Object.values(deps),
    );
    await run(true, true);
    expect(deps.generateSeoOpportunities).not.toHaveBeenCalled();
    expect(deps.navigate).not.toHaveBeenCalled();
  });
  it("reuses an existing pending suggestion without generation", async () => {
    const f = fixture({ prior: true });
    await f.run(true, true);
    expect(f.deps.generateSeoOpportunities).not.toHaveBeenCalled();
    expect(f.events).toEqual(["navigation", "continuity.ai.saved"]);
  });
  it.each([
    { after: null },
    { after: [] },
    { after: [{ id: "another-topic", projectId: "test-project", status: "suggested" }] },
  ])("waits for the exact saved result before navigation (%j)", async ({ after }) => {
    const f = fixture();
    f.deps.getConfirmedSetupTopics.mockReturnValueOnce(after);
    await f.run(true, true);
    expect(f.deps.navigate).not.toHaveBeenCalled();
    expect(f.deps.sessionStorage.removeItem).not.toHaveBeenCalled();
    expect(f.deps.toast.error).toHaveBeenCalledWith("continuity.ai.failed");
    expect(f.events).toEqual([]);
  });
  it("recovers a rejected navigation without clearing the saved setup", async () => {
    const f = fixture();
    f.deps.navigate.mockRejectedValueOnce(Error("link failed"));
    await f.run(true, true);
    expect(f.events).toEqual([]);
    expect(f.deps.sessionStorage.removeItem).not.toHaveBeenCalled();
    expect(f.deps.generatingRef.current).toBe(false);
  });
});
