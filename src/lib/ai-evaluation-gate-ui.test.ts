/**
 * AI Evaluation route controls mirror the server access result in all four active languages:
 * - checking (first status read in flight): a loading status, Run disabled, no plan claim;
 * - unavailable (failed status request, unconfirmed access or an unexpected value): the localized explanation
 *   and a status-only Retry, Run disabled, no Upgrade and no plan claim;
 * - restricted (known lower plan, verified non-owner): the plan explanation and Upgrade;
 * - allowed: no notice, Run follows its usual input checks.
 * Saved evaluation history and imported workflow comparisons stay on the page in every state, and Retry
 * re-reads the status only: no comparison, model task or history run. A side refused mid-run shows the
 * server's authored sentence through the real ResultCard mapper in the active language.
 *
 * Static render of the REAL page component. No DOM renderer is installed, so a minimal hook shim keeps the
 * page's first two states (router status, task) and its effects observable: setters update the next render,
 * effects run when the test mounts the page, and Button records its click handler by label.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { draftLanguageWarning } from "@/i18n/ai-evaluation-access";
import { translate } from "@/i18n/translate";
import type { AiEvaluationRun } from "@/lib/types";

type Lang = "en" | "pl" | "sv" | "da";
const h = vi.hoisted(() => ({
  lang: "en" as "en" | "pl" | "sv" | "da",
  seeds: [] as unknown[],
  effects: [] as (() => void)[],
  clicks: new Map<string, () => void>(),
  state: {} as Record<string, unknown>,
  status: vi.fn(),
  tasks: [vi.fn(), vi.fn(), vi.fn(), vi.fn()],
  addRun: vi.fn(),
  save: vi.fn(),
  update: vi.fn(),
  epoch: 1,
  selection: 1,
  auth: "owner" as string | undefined,
  messages: vi.fn(),
  unmount: null as null | (() => void),
}));
vi.mock("react", async (importOriginal) => {
  const React = await importOriginal<typeof import("react")>();
  const realState = React.useState;
  let calls = 0;
  return {
    ...React,
    useState: (init: unknown) => {
      const i = calls++;
      if (i < h.seeds.length)
        return [h.seeds[i], (v: unknown) => (h.seeds[i] = v)] as [unknown, (v: unknown) => void];
      return realState(init);
    },
    useLayoutEffect: (fn: () => () => void) => {
      h.unmount = fn();
    },
    useEffect: (fn: () => void) => void h.effects.push(fn),
    __resetSeed: () => (calls = 0),
  };
});
vi.mock("@/components/ui/button", async () => {
  const { createElement: el } = await vi.importActual<typeof import("react")>("react");
  const text = (c: unknown): string =>
    Array.isArray(c) ? c.map(text).join("") : typeof c === "string" ? c : "";
  return {
    Button: ({
      children,
      onClick,
      disabled,
    }: {
      children: unknown;
      onClick?: () => void;
      disabled?: boolean;
    }) => {
      if (onClick) h.clicks.set(text(children), onClick);
      return el("button", { disabled }, children as never);
    },
  };
});
vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: unknown) => ({ options }),
  useNavigate: () => () => undefined,
  Link: ({ to, children, className }: { to: string; children: unknown; className?: string }) =>
    createElement("a", { href: to, className }, children as never),
}));
vi.mock("@/components/AppShell", () => ({
  AppShell: ({ children }: { children: unknown }) => createElement("main", null, children as never),
}));
vi.mock("@/components/WorkflowComparisonPanel", () => ({
  WorkflowComparisonPanel: () => createElement("section", { "data-workflow-comparisons": "" }),
}));
vi.mock("sonner", () => ({ toast: { error: h.messages } }));
vi.mock("@/lib/auth", () => ({
  useAuth: () => ({ loading: false, session: h.auth ? { user: { id: h.auth } } : null }),
}));
vi.mock("@/lib/store", () => ({
  getWorkspaceSaveContext: () => ({
    userId: h.state.userId,
    hydrated: h.state.hydrated,
    epoch: h.epoch,
  }),
  getState: () => h.state,
  getActiveProjectRevision: () => h.selection,
  saveWorkspaceNow: h.save,
  useStore: (select: (s: unknown) => unknown) => select(h.state),
  addAiEvaluationRun: h.addRun,
  updateAiEvaluationRun: h.update,
  uid: () => "id",
}));
vi.mock("@/lib/ai.functions", () => ({
  getAiRouterStatusFn: h.status,
  generateContentFn: h.tasks[0],
  improveContentDraftFn: h.tasks[1],
  evaluateContentQualityFn: h.tasks[2],
  generateAuthorityOpportunitiesFn: h.tasks[3],
}));
vi.mock("@/i18n", () => ({
  useAppLanguage: () => h.lang,
  useT: () => (k: string, vars?: Record<string, string | number>) => translate(h.lang, k, vars),
}));
import * as React from "react";
import { ResultCard, Route } from "@/routes/_authenticated/app.ai-evaluation";
import { AiEvaluationGateError } from "./ai-usage.server";

const LANGS: readonly Lang[] = ["en", "pl", "sv", "da"];
const savedRun: AiEvaluationRun = {
  id: "saved-run",
  createdAt: "2026-10-01T10:00:00.000Z",
  projectId: "p",
  taskType: "contentQualityScore",
  existingModel: "existing",
  existingStatus: "success",
  candidateStatus: "notConfigured",
  existingLatencyMs: 1234,
} as AiEvaluationRun;
const status = (evaluationAccess: string) => ({
  defaultModel: { label: "Default", model: "default-model", enabled: true },
  candidateConfigured: false,
  candidateLabel: "Candidate",
  candidateModel: null,
  candidateProvider: "openrouter",
  experimentalRoutingEnabled: false,
  evaluationAccess,
});
const Page = (Route as unknown as { options: { component: () => null } }).options.component;
const render = () => {
  (React as unknown as { __resetSeed: () => void }).__resetSeed();
  h.clicks.clear();
  return renderToStaticMarkup(createElement(Page));
};
// Authority needs no input, so only the access state can disable its run control.
const seed = (s: unknown, lang: Lang = "en") => {
  h.seeds = [s, "authorityGeneration"];
  h.lang = lang;
  return render();
};
// The attribute, not the "disabled:" utility classes.
const runButton = (html: string, lang: Lang) =>
  html.match(
    new RegExp(`<button[^>]*>(?:(?!</button>).)*${translate(lang, "aiEval.run")}</button>`),
  )?.[0] ?? "";
const DISABLED = /^<button[^>]*\sdisabled=""/;
const planNote = (lang: Lang) =>
  `${translate(lang, "publicPricing.evaluation")} · ${translate(lang, "publicPricing.included")}: Pro, Agency`;
const expectHistory = (html: string, lang: Lang) => {
  expect(html).toContain(translate(lang, "aiEval.history"));
  expect(html).toContain("1234ms");
  expect(html).toContain("data-workflow-comparisons");
};
const expectNoPlanClaim = (html: string, lang: Lang) => {
  expect(html).not.toContain("data-evaluation-plan-gate");
  expect(html).not.toContain('href="/app/billing"');
  expect(html).not.toContain(planNote(lang));
  expect(html).not.toMatch(/feature_gate|evaluationAccess|aiEvalAccess\./);
};

beforeEach(() => {
  vi.clearAllMocks();
  h.effects = [];
  h.lang = "en";
  h.auth = "owner";
  h.selection = 1;
  h.epoch = 1;
  h.unmount = null;
  h.addRun.mockImplementation((run) => {
    h.state.aiEvaluationRuns = [run, ...(h.state.aiEvaluationRuns as AiEvaluationRun[])];
  });
  h.save.mockResolvedValue(undefined);
  h.state = {
    userId: "owner",
    hydrated: true,
    projects: [{ id: "p", name: "Synthetic", businessName: "Synthetic", appLanguage: "en" }],
    activeProjectId: "p",
    services: [],
    opportunities: [],
    content: [],
    aiEvaluationRuns: [savedRun],
  };
});

describe("AI Evaluation route access states", () => {
  for (const lang of LANGS) {
    it(`${lang}: checking shows a loading status, holds Run and makes no plan claim`, () => {
      const html = seed(undefined, lang);
      expect(html).toMatch(/role="status"[^>]*data-evaluation-access="checking"/);
      expect(html).toContain(translate(lang, "common.loading"));
      expect(runButton(html, lang)).toMatch(DISABLED);
      expectNoPlanClaim(html, lang);
      expectHistory(html, lang);
    });

    for (const [label, s] of [
      ["a failed status request", null],
      ["unconfirmed access", status("unavailable")],
      ["an unexpected access value", status("maybe")],
    ] as const)
      it(`${lang}: ${label} explains unavailability with a status-only Retry, no Upgrade`, () => {
        const html = seed(s, lang);
        expect(html).toMatch(/role="alert"[^>]*data-evaluation-access="unavailable"/);
        expect(html).toContain(translate(lang, "aiEvalAccess.unavailable"));
        expect(h.clicks.has(translate(lang, "common.retry"))).toBe(true);
        expect(runButton(html, lang)).toMatch(DISABLED);
        expectNoPlanClaim(html, lang);
        expectHistory(html, lang);
      });

    it(`${lang}: a known restriction shows the plan explanation and Upgrade, Run held`, () => {
      const html = seed(status("restricted"), lang);
      expect(runButton(html, lang)).toMatch(DISABLED);
      expect(html).toContain("data-evaluation-plan-gate");
      expect(html).toContain(planNote(lang));
      expect(html).toMatch(
        new RegExp(`href="/app/billing"[^>]*>${translate(lang, "billing.upgrade")}<`),
      );
      expect(html).not.toContain("data-evaluation-access");
      expectHistory(html, lang);
    });

    it(`${lang}: allowed shows no notice and an enabled Run`, () => {
      const html = seed(status("allowed"), lang);
      expect(runButton(html, lang)).not.toBe("");
      expect(runButton(html, lang)).not.toMatch(DISABLED);
      expect(html).not.toContain("data-evaluation-access");
      expect(html).not.toContain("data-evaluation-plan-gate");
      expectHistory(html, lang);
    });
  }

  it("mount → failed read → status-only Retry → allowed: no comparison, model task or history run", async () => {
    h.status.mockRejectedValueOnce(new Error("network")).mockResolvedValueOnce(status("allowed"));
    expect(runButton(seed(undefined), "en")).toMatch(DISABLED); // first render: checking
    h.effects.splice(0).forEach((fn) => fn()); // mount effect: the first status read
    await vi.waitFor(() => expect(h.seeds[0]).toBeNull());
    let html = render();
    expect(html).toContain('data-evaluation-access="unavailable"');
    expectHistory(html, "en");

    h.clicks.get(translate("en", "common.retry"))!();
    expect(h.seeds[0]).toBeUndefined(); // back to checking while the status is re-read
    expect(render()).toContain('data-evaluation-access="checking"');
    await vi.waitFor(() => expect(h.seeds[0]).toMatchObject({ evaluationAccess: "allowed" }));
    html = render();
    expect(runButton(html, "en")).not.toMatch(DISABLED);
    expect(html).not.toContain("data-evaluation-access");
    expectHistory(html, "en");

    expect(h.status).toHaveBeenCalledTimes(2);
    for (const task of h.tasks) expect(task).not.toHaveBeenCalled();
    expect(h.addRun).not.toHaveBeenCalled();
  });
});

describe("a side refused mid-run shows the authored sentence in the active language (real ResultCard mapper)", () => {
  for (const access of ["restricted", "unavailable"] as const)
    for (const lang of LANGS)
      it(`${access} in ${lang}`, () => {
        // Exactly what crosses the wire: the thrown Error's message, kept by the orchestrator's runOne.
        const message = new AiEvaluationGateError(access).message;
        const html = renderToStaticMarkup(
          createElement(ResultCard, {
            title: "Candidate",
            result: { status: "error", error: message, latencyMs: 5 },
            side: "candidate",
            running: false,
            t: (k: string, vars?: Record<string, string | number>) => translate(lang, k, vars),
          }),
        );
        expect(html).toContain(translate(lang, `aiEvalAccess.${access}`));
        if (lang !== "en") expect(html).not.toContain(message);
      });

  it("an unknown error message is still shown exactly as received", () => {
    const html = renderToStaticMarkup(
      createElement(ResultCard, {
        title: "Candidate",
        result: { status: "error", error: "Something else entirely", latencyMs: 5 },
        side: "candidate",
        running: false,
        t: (k: string) => translate("pl", k),
      }),
    );
    expect(html).toContain("Something else entirely");
  });
});

describe("language selection before comparison", () => {
  it.each(LANGS)("%s blocks an unsupported choice before either model runs", async (lang) => {
    h.lang = lang;
    h.state.content = [{ id: "a", projectId: "p", title: "Example", language: "Unsupported" }];
    h.state.opportunities = [
      { id: "o", projectId: "p", title: "Example", language: "Unsupported" },
    ];
    for (const task of ["contentImprove", "contentQualityScore", "contentGeneration"]) {
      h.seeds = [status("allowed"), task, "o", "", "a", false];
      const html = render();
      expect(runButton(html, lang)).toMatch(DISABLED);
      expect(html).toContain("data-invalid-language");
      const warning = draftLanguageWarning[lang];
      expect(warning.trim()).not.toBe("");
      expect(new Set(Object.values(draftLanguageWarning)).size).toBe(4);
      expect(html).toContain(warning);
      const click = h.clicks.get(translate(lang, "aiEval.run"));
      expect(click).toBeDefined();
      await click!();
      expect(h.seeds[5]).toBe(false);
      expectHistory(html, lang);
    }
    for (const task of h.tasks) expect(task).not.toHaveBeenCalled();
    expect(h.addRun).not.toHaveBeenCalled();
  });

  it("uses the selected project language for a new evaluation topic", async () => {
    h.lang = "en";
    h.state.projects = [
      { id: "p", name: "Example", primaryLanguage: "English", primaryContentLanguage: "sv" },
    ];
    h.seeds = [status("allowed"), "contentGeneration", "", "Example topic", "", false];
    h.status.mockResolvedValueOnce(status("allowed"));
    h.tasks[0].mockResolvedValueOnce({ markdown: "Synthetic" });
    const html = render();
    expect(runButton(html, "en")).not.toMatch(DISABLED);
    await h.clicks.get(translate("en", "aiEval.run"))!();
    expect(h.tasks[0]).toHaveBeenCalledTimes(1);
    expect(h.tasks[0].mock.calls[0][0].data.opportunity.language).toBe("Swedish");
    expect(h.seeds[5]).toBe(false);
  });

  it("does not submit a removed opportunity and accepts a supported replacement", () => {
    h.lang = "en";
    h.seeds = [status("allowed"), "contentGeneration", "o", "old topic", "", false];
    expect(runButton(render(), "en")).toMatch(DISABLED);
    h.state.opportunities = [{ id: "o", projectId: "p", title: "Example", language: "pl-PL" }];
    expect(runButton(render(), "en")).not.toMatch(DISABLED);
  });
});

describe("evaluation ownership at the actual route controls", () => {
  const start = () => {
    h.seeds = [
      { ...status("allowed"), candidateConfigured: true, candidateModel: "candidate" },
      "contentGeneration",
      "",
      "Synthetic topic",
      "",
      false,
      null,
      null,
      null,
      null,
    ];
    render();
    const click = h.clicks.get(translate("en", "aiEval.run"));
    expect(click).toBeDefined();
    return click as unknown as () => Promise<void>;
  };
  it.each([
    "switch",
    "return",
    "owner",
    "same owner rehydrated",
    "removed",
    "duplicate",
    "unmounted",
  ])("discards a late first response after %s", async (reason) => {
    h.tasks[0].mockImplementationOnce(async () => {
      switch (reason) {
        case "switch":
          h.state.activeProjectId = "other";
          break;
        case "return":
          h.selection += 2;
          break;
        case "owner":
          h.state.userId = "replacement";
          break;
        case "same owner rehydrated":
          h.epoch++;
          break;
        case "removed":
          h.state.projects = [];
          break;
        case "duplicate":
          h.state.projects = [{ id: "p" }, { id: "p" }];
          break;
        case "unmounted":
          h.unmount!();
          break;
      }
      return { markdown: "DO NOT SHOW" };
    });
    await start()();
    expect(h.tasks[0]).toHaveBeenCalledTimes(1);
    expect(h.tasks[0].mock.calls[0][0].data.expectedEvaluationOwnerId).toBe("owner");
    expect(h.addRun).not.toHaveBeenCalled();
    expect(h.save).not.toHaveBeenCalled();
    expect(h.status).not.toHaveBeenCalled();
    expect(JSON.stringify(h.seeds)).not.toContain("DO NOT SHOW");
    expect(h.messages).not.toHaveBeenCalled();
  });
  it("does not write or project a result when the second call changes projects", async () => {
    h.tasks[0]
      .mockResolvedValueOnce({ markdown: "first private" })
      .mockImplementationOnce(async () => {
        h.state.activeProjectId = "other";
        return { markdown: "second private" };
      });
    await start()();
    expect(h.tasks[0]).toHaveBeenCalledTimes(2);
    expect(h.addRun).not.toHaveBeenCalled();
    expect(h.save).not.toHaveBeenCalled();
    expect(JSON.stringify(h.seeds)).not.toContain("private");
  });
  it("does not run from an old button after the selection changed", async () => {
    const click = start();
    h.selection++;
    await click();
    expect(h.tasks[0]).not.toHaveBeenCalled();
    expect(h.addRun).not.toHaveBeenCalled();
  });
  it("discards an access answer after switching project", async () => {
    h.status.mockImplementationOnce(async () => {
      h.state.activeProjectId = "other";
      return status("allowed");
    });
    seed(undefined);
    h.effects.splice(0).forEach((fn) => fn());
    await h.status.mock.results[0].value;
    expect(h.status).toHaveBeenCalledTimes(1);
    expect(h.seeds[0]).toBeUndefined();
  });
  it("filters history by project and does not render another owner's workspace", () => {
    h.state.aiEvaluationRuns = [
      savedRun,
      { ...savedRun, id: "elsewhere", projectId: "q", existingLatencyMs: 8932 },
    ];
    const html = seed(status("allowed"));
    expectHistory(html, "en");
    expect(html).not.toContain("8932ms");
    h.auth = "someone-else";
    const blocked = render();
    expect(blocked).not.toContain("1234ms");
    expect(runButton(blocked, "en")).toBe("");
  });
  it("submits each side once on a double click and does not repeat a failed save", async () => {
    h.status.mockResolvedValueOnce(status("allowed"));
    h.save.mockRejectedValueOnce(new Error("offline"));
    h.tasks[0]
      .mockResolvedValueOnce({ markdown: "first" })
      .mockResolvedValueOnce({ markdown: "second" });
    const click = start();
    await Promise.all([click(), click()]);
    expect(h.tasks[0]).toHaveBeenCalledTimes(2);
    expect(
      h.tasks[0].mock.calls.map(([request]) => request.data.expectedEvaluationOwnerId),
    ).toEqual(["owner", "owner"]);
    expect(h.addRun).toHaveBeenCalledTimes(1);
    expect(h.save).toHaveBeenCalledTimes(1);
    expect(h.messages).toHaveBeenCalledWith(translate("en", "shell.workspaceSave.unsaved"));
    expect(h.seeds[5]).toBe(false);
    expect(h.seeds[8]).toBe("id");
  });
  it("hides stale results when the owner changes during the save", async () => {
    h.tasks[0]
      .mockResolvedValueOnce({ markdown: "secret-result" })
      .mockResolvedValueOnce({ markdown: "secret-result" });
    h.save.mockImplementationOnce(async () => {
      h.epoch++;
    });
    await start()();
    expect(h.save).toHaveBeenCalledTimes(1);
    expect(h.status).not.toHaveBeenCalled();
    expect(JSON.stringify(h.seeds)).not.toContain("secret-result");
  });
});
