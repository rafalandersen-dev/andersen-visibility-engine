/**
 * Static-markup regressions (supporting evidence only, node env, no DOM): the owner authoring surfaces render
 * honest empty/blocked states and expose the real controls. Clicks, saves and conflicts are exercised in the
 * isolated browser harness (.coordination/harness) and by the PGlite/server tests, not here.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { PanelProtocol } from "@/lib/citation-panel";
import { panelMarketCopy } from "@/i18n/panel-market";
import { discoveryLockCopy } from "@/i18n/discovery-lock";

type Q = {
  data?: unknown;
  isError: boolean;
  isSuccess: boolean;
  isPending: boolean;
  isFetching: boolean;
  refetch: () => void;
};
const h = vi.hoisted(() => ({
  queries: {} as Record<string, unknown>,
  language: "en" as keyof typeof discoveryLockCopy,
  // The live workspace session the author's `sessionCurrent()` reads; default is the signed-in owner.
  session: {
    userId: "00000000-0000-4000-8000-000000000001" as string | null,
    epoch: 1,
    hydrated: true,
  },
}));
// A LIVE workspace session for the owner, so the author's live-session render/readiness gate exposes the
// draft in these static renders; the retired-session masking is an async race proven in the browser harness.
vi.mock("@/lib/store", () => ({
  getWorkspaceSaveContext: () => h.session,
  getActiveProjectRevision: () => 1,
  getState: () => ({ ...h.session, activeProjectId: "p", projects: [{ id: "p" }] }),
  useStore: (read: (s: unknown) => unknown) =>
    read({ ...h.session, activeProjectId: "p", projects: [{ id: "p" }] }),
}));
// The key is echoed, followed by the interpolation values so raw stored data (instants, versions) can be asserted.
vi.mock("@/i18n", () => ({
  useAppLanguage: () => h.language,
  useT: () => (key: string, vars?: Record<string, string | number>) =>
    vars ? `${key} ${Object.values(vars).join(" ")}` : key,
}));
vi.mock("@tanstack/react-query", () => ({
  useQuery: ({ queryKey }: { queryKey: string[] }) =>
    (h.queries[queryKey[0]] as Q | undefined) ?? {
      data: undefined,
      isError: false,
      isSuccess: false,
      isPending: true,
      isFetching: true,
      refetch: vi.fn(),
    },
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));
vi.mock("@/lib/answer-evidence.functions", () => ({ readAnswerEvidenceFn: vi.fn() }));
vi.mock("@/lib/citation-protocol.functions", () => ({
  readCitationProtocolFn: vi.fn(),
  saveCitationPanelDraftFn: vi.fn(),
  lockCitationPanelFn: vi.fn(),
}));
vi.mock("@/lib/project-knowledge.functions", () => ({ readProjectKnowledgeFn: vi.fn() }));
vi.mock("@/lib/citation-business-fact.functions", () => ({
  readCitationBusinessFactsFn: vi.fn(),
  saveCitationBusinessFactFn: vi.fn(),
  removeCitationBusinessFactFn: vi.fn(),
}));
vi.mock("@/lib/citation-record.functions", () => ({
  getCitationFindingFn: vi.fn(),
  readCitationFindingsFn: vi.fn(),
  saveCitationFindingFn: vi.fn(),
}));
vi.mock("@/lib/citation-finding-review.functions", () => ({
  getCitationFindingForReviewFn: vi.fn(),
  readCitationFindingReviewsFn: vi.fn(),
  saveCitationFindingReviewFn: vi.fn(),
  removeCitationFindingReviewFn: vi.fn(),
  grantCitationReviewAssignmentFn: vi.fn(),
  revokeCitationReviewAssignmentFn: vi.fn(),
}));
vi.mock("@/lib/project-team.functions", () => ({
  readProjectTeamRosterFn: vi.fn(),
  readOwnerTeamPolicyFn: vi.fn(),
}));
vi.mock("@/lib/native-ai-artifact.functions", () => ({ readNativeArtifactsFn: vi.fn() }));
vi.mock("@/lib/native-google-intake.functions", () => ({ readNativeReportBindingFn: vi.fn() }));
vi.mock("@/lib/auth", () => ({
  useAuth: () => {
    const user = { id: "00000000-0000-4000-8000-000000000001" };
    return {
      user,
      session: { user, expires_at: Math.floor(Date.now() / 1000) + 3600 },
      loading: false,
      isCurrentSession: () => true,
    };
  },
}));
vi.mock("./ui/select", async () => {
  const { createElement: el } = await import("react");
  const box = (name: string) => (p: { children?: React.ReactNode }) =>
    el("div", { "data-sel": name }, p.children);
  return {
    Select: box("root"),
    SelectContent: box("content"),
    SelectItem: box("item"),
    SelectTrigger: box("trigger"),
    SelectValue: () => null,
  };
});
import { CitationFindingAuthor } from "./CitationFindingAuthor";
import { CitationPanelProtocolPanel } from "./CitationPanelProtocolPanel";
import { CitationBusinessFactsPanel } from "./CitationBusinessFactsPanel";
import {
  authoringIdentity,
  authoringReducer,
  draftFromRecord,
  draftToFinding,
  emptySupport,
  initialAuthoringState,
  newFindingDraft,
  type AuthoringState,
} from "@/lib/citation-authoring";

const owner = "00000000-0000-4000-8000-000000000001";
const ok = (data: unknown): Q => ({
  data,
  isError: false,
  isSuccess: true,
  isPending: false,
  isFetching: false,
  refetch: vi.fn(),
});
const errored = (): Q => ({
  data: undefined,
  isError: true,
  isSuccess: false,
  isPending: false,
  isFetching: false,
  refetch: vi.fn(),
});
const lockedPanel: PanelProtocol = {
  panelId: "40000000-0000-4000-8000-000000000001",
  version: 2,
  kind: "brand",
  client: { name: "Acme", market: "SE" },
  questionLanguage: "sv-SE",
  interfaceLanguage: "sv-SE",
  surface: {
    service: "ChatGPT",
    interface: "web",
    mode: "consumer-web",
    searchMode: null,
    modelLabel: null,
    webSearchEvidenced: "unknown",
  },
  session: {
    freshSession: true,
    personalisation: "non_personalised",
    signedIn: "signed_out",
    memory: "off",
    customInstructions: "none",
    connectedTools: "none",
    extraInstruction: null,
    priorMessages: 0,
  },
  collection: { country: null, city: null, devicePermission: "unknown", vpn: null },
  questions: [
    {
      id: "AC-B01",
      promptId: "20000000-0000-4000-8000-000000000001",
      promptRevision: 1,
      text: "Q?",
      language: "sv-SE",
    },
  ],
  rounds: 0,
  status: "locked",
  approval: { approvedBy: owner, approvedAt: "2026-09-26T10:00:00.000Z" },
};
const draftPanel: PanelProtocol = {
  ...lockedPanel,
  panelId: "40000000-0000-4000-8000-000000000002",
  version: 1,
  status: "draft",
  approval: null,
};
const props = { projectId: "p", ownerId: owner };

describe("panel draft/lock surface", () => {
  it("lists a locked and a draft head; only the draft offers revise + review-and-lock; no auto-lock", () => {
    h.queries = {
      "citation-protocol": ok({ panels: [lockedPanel, draftPanel], brandRuns: [], answers: [] }),
      "answer-evidence": ok({
        prompts: [
          {
            id: "20000000-0000-4000-8000-000000000001",
            revision: 1,
            createdAt: "x",
            data: { prompt: "Q?", language: "sv-SE" },
          },
        ],
        answers: [],
      }),
    };
    const html = renderToStaticMarkup(
      createElement(CitationPanelProtocolPanel, {
        ...props,
        seed: { clientName: "Acme", market: "SE", language: "sv-SE" },
      }),
    );
    expect(html).toContain("citationAuthoring.panels.status.locked");
    expect(html).toContain("citationAuthoring.panels.status.draft");
    expect(html).toContain("citationAuthoring.panels.reviewLock");
    expect(html).toContain("citationAuthoring.panels.edit");
    expect(html).toContain("citationAuthoring.panels.new");
    expect(html).not.toContain("citationAuthoring.panels.lockConfirmTitle"); // confirmation only after an explicit click
  });
  // Codex B2: the review-and-lock region and the inspect toggle show the EXACT stored version, not a summary.
  const tenQuestions = Array.from({ length: 10 }, (_, i) => ({
    id: `AC-D${String(i + 1).padStart(2, "0")}`,
    promptId: `20000000-0000-4000-8000-0000000000${String(i + 1).padStart(2, "0")}`,
    promptRevision: i === 3 ? 2 : 1,
    text: `Distinct question number ${i + 1} about massage in Malmö?`,
    language: "sv-SE",
  }));
  const discoveryDraft: PanelProtocol = {
    ...draftPanel,
    panelId: "40000000-0000-4000-8000-000000000003",
    kind: "discovery",
    questionLanguage: "sv-SE",
    interfaceLanguage: "en-GB",
    surface: {
      service: "ChatGPT",
      interface: "web",
      mode: "search",
      searchMode: "web",
      modelLabel: "GPT-5 Thinking",
      webSearchEvidenced: "evidenced",
    },
    session: {
      freshSession: true,
      personalisation: "personalised",
      signedIn: "signed_in",
      memory: "on",
      customInstructions: "present",
      connectedTools: "present",
      accountTier: "Plus",
      extraInstruction: null,
      priorMessages: 0,
    },
    collection: { country: "Sweden", city: "Malmö", devicePermission: "denied", vpn: true },
    questions: tenQuestions,
    rounds: 4,
    schedule: {
      timezone: "Europe/Stockholm",
      slots: [1, 2, 3, 4].map((r) => ({
        round: r,
        intendedAt: `2027-01-${String(4 + 7 * (r - 1)).padStart(2, "0")}T09:00:00.000Z`,
      })),
    },
  };
  const apiPanel: PanelProtocol = {
    ...lockedPanel,
    panelId: "40000000-0000-4000-8000-000000000004",
    surface: { ...lockedPanel.surface, mode: "api" },
  };
  const prompts = ok({
    prompts: tenQuestions.map((q) => ({
      id: q.promptId,
      revision: q.promptRevision,
      createdAt: "x",
      data: { prompt: q.text, language: "sv-SE", market: "Sweden" },
    })),
    answers: [],
  });
  const lockedDiscovery: PanelProtocol = {
    ...discoveryDraft,
    version: 2,
    status: "locked",
    approval: lockedPanel.approval,
  };
  const laterDraft: PanelProtocol = { ...discoveryDraft, version: 3 };
  function renderReview(
    panels: PanelProtocol[],
    review: PanelProtocol,
    refreshing = false,
    coverage?: PanelProtocol[],
  ) {
    const key = `${review.panelId}:${review.version}`;
    h.queries = {
      "citation-protocol": {
        ...ok({ panels, brandRuns: [], answers: [] }),
        isFetching: refreshing,
      },
      "answer-evidence": prompts,
      ...(coverage && {
        "citation-coverage": ok({
          panels: coverage,
          brandRuns: [],
          captures: [],
          reports: [],
          erasedSlots: [],
          erasureOverflow: 0,
        }),
      }),
    };
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-01T10:00:00Z"));
    try {
      return renderToStaticMarkup(
        createElement(CitationPanelProtocolPanel, {
          ...props,
          seed: { clientName: "Acme", market: "SE", language: "sv-SE" },
          initialView: { lockCandidate: key, inspect: key },
        }),
      );
    } finally {
      now.mockRestore();
    }
  }
  it.each(["en", "pl", "sv", "da"] as const)(
    "keeps a newer draft inspectable and editable, never lockable, behind a historical discovery lock in %s",
    (lang) => {
      h.language = lang;
      try {
        const html = renderReview([laterDraft, lockedDiscovery, discoveryDraft], laterDraft);
        expect(html).toContain(discoveryLockCopy[lang].notice);
        expect(html).toContain(discoveryLockCopy[lang].draftOnly);
        expect(html).toContain("citationAuthoring.panels.edit");
        expect(html).toContain("citationAuthoring.panels.new");
        expect(html).toContain(tenQuestions[9].text);
        expect(html).not.toContain("citationAuthoring.panels.reviewLock");
        expect(html).not.toContain("citationAuthoring.panels.lockConfirmTitle");
        expect(html).not.toContain('role="region"');
      } finally {
        h.language = "en";
      }
    },
  );
  it("does not offer a parallel discovery lock under a different id or surface, even with multiple historical locks", () => {
    const second = { ...discoveryDraft, panelId: draftPanel.panelId, surface: draftPanel.surface };
    for (const history of [
      [lockedDiscovery],
      [lockedDiscovery, { ...lockedDiscovery, version: 4 }],
    ]) {
      const html = renderReview([...history, second], second);
      expect(html).toContain(discoveryLockCopy.en.notice);
      expect(html).not.toContain("citationAuthoring.panels.reviewLock");
      expect(html).not.toContain("citationAuthoring.panels.lockConfirmTitle");
    }
  });
  it("closes a pending review if either scoped read learns of an existing lock", () => {
    const external = { ...lockedDiscovery, panelId: draftPanel.panelId };
    for (const html of [
      renderReview([discoveryDraft], discoveryDraft, false, [external]),
      renderReview([discoveryDraft, external], discoveryDraft, false, []),
    ]) {
      expect(html).toContain(discoveryLockCopy.en.notice);
      expect(html).not.toContain("citationAuthoring.panels.lockConfirmTitle");
      expect(html).not.toContain("citationAuthoring.panels.reviewLock");
    }
  });
  it("permits a first discovery lock alongside a locked brand panel or another draft", () => {
    const html = renderReview(
      [lockedPanel, discoveryDraft, { ...discoveryDraft, panelId: draftPanel.panelId }],
      discoveryDraft,
    );
    expect(html).not.toContain("data-discovery-lock");
    expect(html).toMatch(
      /<button(?![^>]* disabled="")[^>]*>citationAuthoring\.panels\.lock<\/button>/,
    );
  });
  it.each(["en", "pl", "sv", "da"] as const)(
    "blocks conflicting markets at both approval steps and warns without blocking uncertain labels in %s",
    (lang) => {
      h.language = lang;
      const renderMarket = (market: string) => {
        const panel = { ...discoveryDraft, client: { ...discoveryDraft.client, market } };
        return renderReview([panel], panel);
      };
      try {
        const blocked = renderMarket("US");
        expect(blocked).toContain(panelMarketCopy[lang].conflict);
        expect(blocked).toContain(
          "AC-D01 · " + panelMarketCopy[lang].label + " · <bdi>Sweden</bdi>",
        );
        const check = renderMarket("Local");
        expect(check).toContain(panelMarketCopy[lang].unverified);
        expect(check).not.toContain(panelMarketCopy[lang].conflict);
        for (const action of ["reviewLock", "lock"]) {
          const button = (html: string) =>
            html
              .split(">citationAuthoring.panels." + action + "</button>")[0]
              .split("<button")
              .pop();
          expect(button(blocked)).toContain('disabled=""');
          expect(button(check)).not.toContain('disabled=""');
        }
        const compatible = renderMarket("SE — Malmö");
        expect(compatible).not.toContain("data-panel-market-review");
      } finally {
        h.language = "en";
      }
    },
  );
  it("disables both approval buttons when a saved language or bound text disagrees", () => {
    for (const bad of [
      draftPanel,
      {
        ...discoveryDraft,
        questionLanguage: "en",
        questions: tenQuestions.map((q) => ({ ...q, language: "en" })),
      },
    ]) {
      const html = renderReview([bad], bad);
      expect(html).toMatch(
        /<button[^>]*disabled=""[^>]*>citationAuthoring\.panels\.lock<\/button>/,
      );
      expect(html).toMatch(
        /<button[^>]*disabled=""[^>]*>citationAuthoring\.panels\.reviewLock<\/button>/,
      );
    }
  });
  it("a discovery lock leaves brand approvals independent", () => {
    const brandDraft = {
      ...draftPanel,
      questions: [{ ...draftPanel.questions[0], text: tenQuestions[0].text }],
    };
    const html = renderReview([lockedDiscovery, brandDraft], brandDraft);
    expect(html).toContain(discoveryLockCopy.en.notice);
    expect(html).toMatch(
      /<button(?![^>]* disabled="")[^>]*>citationAuthoring\.panels\.lock<\/button>/,
    );
    expect(html).toContain("citationAuthoring.panels.reviewLock");
  });
  it("blocks confirmation while refreshing and never transfers approval to another version", () => {
    const waiting = renderReview([discoveryDraft], discoveryDraft, true);
    expect(waiting).toMatch(
      /<button[^>]*disabled=""[^>]*>citationAuthoring\.panels\.lock<\/button>/,
    );
    expect(waiting).toMatch(
      /<button[^>]*disabled=""[^>]*>citationAuthoring\.panels\.reviewLock<\/button>/,
    );
    const changed = renderReview([discoveryDraft, laterDraft], discoveryDraft);
    expect(changed).not.toContain("citationAuthoring.panels.lockConfirmTitle");
    expect(changed).toContain("citationAuthoring.panels.reviewLock");
  });
  it("review-and-lock shows every stored question (text + prompt revision), languages, true mode/model/search, session, location and the schedule; no auto-lock", () => {
    h.queries = {
      "citation-protocol": ok({ panels: [discoveryDraft], brandRuns: [], answers: [] }),
      "answer-evidence": prompts,
    };
    const html = renderToStaticMarkup(
      createElement(CitationPanelProtocolPanel, {
        ...props,
        seed: { clientName: "Acme", market: "SE", language: "sv-SE" },
        initialView: { lockCandidate: `${discoveryDraft.panelId}:1` },
      }),
    );
    expect(html).toContain('role="region"');
    expect(html).toContain("aria-labelledby=");
    expect(html).toContain("citationAuthoring.panels.reviewRegion");
    expect(html).toContain("citationAuthoring.panels.lockConfirmTitle");
    for (const q of tenQuestions) expect(html).toContain(q.text);
    expect(html).toContain("AC-D04");
    expect(html).toContain("citationAuthoring.panels.detail.revision"); // every question shows prompt id + revision
    expect(html).toContain("en-GB");
    expect(html).toContain("citationAuthoring.panels.surface.mode.search"); // the TRUE stored mode
    expect(html).toContain("GPT-5 Thinking");
    expect(html).toContain("citationAuthoring.option.evidenced");
    expect(html).toContain("citationAuthoring.option.personalised");
    expect(html).toContain("citationAuthoring.option.signed_in");
    expect(html).toContain("citationAuthoring.option.on");
    expect(html).toContain("citationAuthoring.option.present");
    expect(html).toContain("Plus");
    expect(html).toContain("Malmö");
    expect(html).toContain("citationAuthoring.option.denied");
    expect(html).toContain("Europe/Stockholm");
    expect(html).toContain("2027-01-25 10:00"); // round 4 as Stockholm wall-clock…
    expect(html).toContain("2027-01-25T09:00:00.000Z"); // …beside the exact stored instant
    expect(html).toContain("citationAuthoring.panels.lock"); // explicit Approve and lock…
    expect(html).toContain("citationAuthoring.common.cancel"); // …and Cancel; nothing is called at render
    expect(html).toMatch(/citationAuthoring\.panels\.lockConfirmBody/);
  });
  it("an already-locked head can be inspected read-only and an api mode is shown as api, never rewritten", () => {
    h.queries = {
      "citation-protocol": ok({ panels: [apiPanel], brandRuns: [], answers: [] }),
      "answer-evidence": prompts,
    };
    const html = renderToStaticMarkup(
      createElement(CitationPanelProtocolPanel, {
        ...props,
        seed: { clientName: "Acme", market: "SE", language: "sv-SE" },
        initialView: { inspect: `${apiPanel.panelId}:2` },
      }),
    );
    expect(html).toContain("citationAuthoring.panels.hideDetail");
    expect(html).toContain("citationAuthoring.panels.detail.title");
    expect(html).toContain("citationAuthoring.panels.surface.mode.api");
    expect(html).not.toContain("citationAuthoring.panels.surface.mode.consumer-web");
    expect(html).toContain("citationAuthoring.panels.detail.noSchedule");
    expect(html).toContain("2026-09-26T10:00:00.000Z"); // the server-minted approval instant, verbatim
    expect(html).not.toContain('role="region"'); // no lock review for a locked head
    expect(html).not.toContain("citationAuthoring.panels.reviewLock");
  });
  it("without an explicit review click nothing is under review and heads only offer Inspect", () => {
    h.queries = {
      "citation-protocol": ok({ panels: [discoveryDraft, apiPanel], brandRuns: [], answers: [] }),
      "answer-evidence": prompts,
    };
    const html = renderToStaticMarkup(
      createElement(CitationPanelProtocolPanel, {
        ...props,
        seed: { clientName: "Acme", market: "SE", language: "sv-SE" },
      }),
    );
    expect(html).not.toContain('role="region"');
    expect(html).not.toContain("citationAuthoring.panels.lockConfirmTitle");
    expect(html).toContain("citationAuthoring.panels.inspect");
    expect(html).not.toContain(tenQuestions[9].text); // collapsed until Inspect / Review
  });
  it("renders an honest error when the protocol read fails", () => {
    h.queries = {
      "citation-protocol": errored(),
      "answer-evidence": ok({ prompts: [], answers: [] }),
    };
    const html = renderToStaticMarkup(
      createElement(CitationPanelProtocolPanel, {
        ...props,
        seed: { clientName: "Acme", market: "SE", language: "sv-SE" },
      }),
    );
    expect(html).toContain("citationAuthoring.panels.error");
    expect(html).not.toContain("citationAuthoring.panels.new");
  });
});

describe("dated business facts surface", () => {
  it("shows the head version per fact with correct/delete/history controls and a New fact action", () => {
    h.queries = {
      "citation-business-facts": ok({
        facts: [
          {
            id: "b1000001-0000-4000-8000-000000000001",
            version: 1,
            supersedesId: null,
            predecessorDeleted: false,
            createdAt: "2026-01-01T00:00:00Z",
            record: {
              factId: "a1000000-0000-4000-8000-000000000001",
              kind: "price",
              value: "500 SEK",
              confirmedBy: owner,
              confirmedAt: "2026-01-01T00:00:00Z",
              validFrom: "2026-01-01T00:00:00Z",
              validUntil: null,
            },
          },
          {
            id: "b1000002-0000-4000-8000-000000000001",
            version: 2,
            supersedesId: "b1000001-0000-4000-8000-000000000001",
            predecessorDeleted: false,
            createdAt: "2026-06-01T00:00:00Z",
            record: {
              factId: "a1000000-0000-4000-8000-000000000001",
              kind: "price",
              value: "550 SEK",
              confirmedBy: owner,
              confirmedAt: "2026-06-01T00:00:00Z",
              validFrom: "2026-06-01T00:00:00Z",
              validUntil: null,
            },
          },
        ],
      }),
    };
    const html = renderToStaticMarkup(createElement(CitationBusinessFactsPanel, props));
    expect(html).toContain("550 SEK");
    expect(html).not.toContain(">500 SEK<"); // history is collapsed until opened
    expect(html).toContain("citationAuthoring.facts.correct");
    expect(html).toContain("citationAuthoring.facts.removeVersion");
    expect(html).toContain("citationAuthoring.facts.history");
    expect(html).toContain("citationAuthoring.facts.new");
  });
  it("distinguishes empty from failed reads", () => {
    h.queries = { "citation-business-facts": ok({ facts: [] }) };
    expect(renderToStaticMarkup(createElement(CitationBusinessFactsPanel, props))).toContain(
      "citationAuthoring.facts.empty",
    );
    h.queries = { "citation-business-facts": errored() };
    const html = renderToStaticMarkup(createElement(CitationBusinessFactsPanel, props));
    expect(html).toContain("citationAuthoring.facts.error");
    expect(html).not.toContain("citationAuthoring.facts.empty");
  });
});

describe("finding author surface", () => {
  it("blocks authoring until a locked panel exists (no scope → no new-finding path) and says why", () => {
    h.queries = {
      "citation-protocol": ok({ panels: [draftPanel], brandRuns: [], answers: [] }),
      "answer-evidence": ok({ prompts: [], answers: [] }),
      "project-knowledge": ok({ sources: [], records: [] }),
      "citation-business-facts": ok({ facts: [] }),
      "citation-findings": ok({ findings: [] }),
    };
    const html = renderToStaticMarkup(createElement(CitationFindingAuthor, props));
    expect(html).toContain("citationAuthoring.author.scopeNone");
    expect(html).toContain("citationAuthoring.author.new");
    expect(html).toContain("disabled");
  });
  it("offers both families once a locked scope exists and the edit picker when findings exist, with provenance", () => {
    h.queries = {
      "citation-protocol": ok({ panels: [lockedPanel], brandRuns: [], answers: [] }),
      "answer-evidence": ok({ prompts: [], answers: [] }),
      "project-knowledge": ok({ sources: [], records: [] }),
      "citation-business-facts": ok({ facts: [] }),
      "citation-findings": ok({
        findings: [
          {
            id: "60000000-0000-4000-8000-000000000001",
            findingId: "61000000-0000-4000-8000-000000000001",
            version: 1,
            family: "citation_source",
            decision: "needs_second_review",
            panelId: lockedPanel.panelId,
            panelVersion: 2,
            client: lockedPanel.client,
            actorId: owner,
            reviewerId: owner,
            supersedesId: null,
            predecessorDeleted: false,
            createdAt: "2026-09-26T10:00:00Z",
            sourceAvailable: true,
            accuracyStatus: "none",
            reviewStatus: "second_review_pending",
            scopeEnforcedAt: null,
          },
        ],
      }),
    };
    const html = renderToStaticMarkup(createElement(CitationFindingAuthor, props));
    expect(html).toContain("citationReview.family.citation_source");
    expect(html).toContain("citationReview.family.recommendation_accuracy");
    expect(html).not.toContain("citationAuthoring.author.scopeNone");
    expect(html).toContain("citationAuthoring.author.editExisting");
    expect(html).toContain("citationAuthoring.binding.legacy");
  });
  const findingRow = (
    id: string,
    version: number,
    findingId = "61000000-0000-4000-8000-000000000001",
  ) => ({
    id,
    findingId,
    version,
    family: "citation_source" as const,
    decision: "needs_second_review" as const,
    panelId: lockedPanel.panelId,
    panelVersion: 2,
    client: lockedPanel.client,
    actorId: owner,
    reviewerId: owner,
    supersedesId: null,
    predecessorDeleted: false,
    createdAt: `2026-09-2${version}T10:00:00Z`,
    sourceAvailable: true,
    accuracyStatus: "none" as const,
    reviewStatus: "second_review_pending" as const,
    scopeEnforcedAt: "2026-09-26T10:00:00Z",
  });
  it("the edit picker offers only the HEAD of each finding, never a historical version", () => {
    h.queries = {
      "citation-protocol": ok({ panels: [lockedPanel], brandRuns: [], answers: [] }),
      "answer-evidence": ok({ prompts: [], answers: [] }),
      "project-knowledge": ok({ sources: [], records: [] }),
      "citation-business-facts": ok({ facts: [] }),
      "citation-findings": ok({
        findings: [
          findingRow("60000000-0000-4000-8000-000000000001", 1),
          findingRow("60000000-0000-4000-8000-000000000002", 2),
        ],
      }),
    };
    const html = renderToStaticMarkup(createElement(CitationFindingAuthor, props));
    expect(html).toContain('value="60000000-0000-4000-8000-000000000002"');
    expect(html).not.toContain('value="60000000-0000-4000-8000-000000000001"');
    expect(html).toContain("v2");
    // Mobile layout (R4E): the edit group stacks full-width so the select keeps a usable >=44px width and the
    // long translated edit button wraps below it, restoring the inline row from sm up.
    expect(html).toMatch(/<label[^>]*\bflex w-full flex-col gap-2 sm:w-auto sm:flex-row\b/);
    expect(html).toMatch(/<select[^>]*\bw-full min-h-11 sm:w-72 sm:shrink-0\b/);
  });
  // Reviewed-stage renders from a reducer state (the component's test seam): the conflict box offers the
  // "continue on top of version N" consent ONLY when the current head record could be shown and validated.
  const reviewedState = (conflictRecord: "valid" | "invalid" | null): AuthoringState => {
    const d = newFindingDraft("61000000-0000-4000-8000-000000000001", "citation_source");
    d.scope = { panelId: lockedPanel.panelId, panelVersion: 2, client: lockedPanel.client };
    d.answerId = "10000000-0000-4000-8000-000000000001";
    d.observation = "Observed.";
    let s = authoringReducer(initialAuthoringState(authoringIdentity(owner, "p")), {
      type: "startNew",
      draft: d,
    });
    s = authoringReducer(s, {
      type: "review",
      ownerId: owner,
      nowIso: "2026-09-26T10:00:00.000Z",
      answer: { capturedAt: "2026-09-10T09:00:00Z", status: "complete", citationsComplete: true },
    });
    if (conflictRecord === null) return s;
    s = authoringReducer(s, { type: "saveStarted" });
    s = authoringReducer(s, { type: "saveFailed", code: "citation_finding_version_conflict" });
    const built = draftToFinding(d, owner, "2026-09-26T09:00:00.000Z", "2026-09-10T09:00:00Z");
    if (!built.ok) throw new Error(built.issues.join());
    return authoringReducer(s, {
      type: "conflictLoaded",
      head: {
        id: "60000000-0000-4000-8000-000000000002",
        version: 2,
        record: conflictRecord === "valid" ? built.finding : null,
      },
    });
  };
  const withAnswer = (status = "complete", citationsComplete = true) => {
    h.queries = {
      "citation-protocol": ok({ panels: [lockedPanel], brandRuns: [], answers: [] }),
      "answer-evidence": ok({
        prompts: [],
        answers: [
          {
            id: "10000000-0000-4000-8000-000000000001",
            createdAt: "2026-09-10T09:00:00Z",
            hash: "a".repeat(64),
            input: {
              promptId: "20000000-0000-4000-8000-000000000001",
              promptRevision: 1,
              surface: "ChatGPT web",
              mode: "consumer-web",
              method: "manual",
              modelVersion: null,
              capturedAt: "2026-09-10T09:00:00Z",
              status,
              rawAnswer: "x",
              citations: [],
              citationsComplete,
              failure: null,
              reportedCostUsd: null,
              sourceUrl: null,
              supersedesId: null,
            },
            prompt: {
              id: "20000000-0000-4000-8000-000000000001",
              revision: 1,
              createdAt: "x",
              data: { prompt: "Q?", language: "sv-SE" },
            },
            analysis: null,
          },
        ],
      }),
      "project-knowledge": ok({ sources: [], records: [] }),
      "citation-business-facts": ok({ facts: [] }),
      "citation-findings": ok({ findings: [] }),
    };
  };
  it.each([
    ["failed", true],
    ["truncated", true],
    ["complete", false],
  ] as const)(
    "prevents an overclaim on %s and makes an older complete review stale",
    (status, citationsComplete) => {
      withAnswer(status, citationsComplete);
      const state = reviewedState(null);
      const render = (initialState: AuthoringState) =>
        renderToStaticMarkup(createElement(CitationFindingAuthor, { ...props, initialState }));
      const html = render(authoringReducer(state, { type: "back" }));
      const control = (label: string) =>
        html.match(new RegExp("(<input[^>]*>)\\s*citationAuthoring.author." + label))?.[1];
      expect(control("citationsComplete")).toContain("disabled");
      expect(control("citationsComplete")).not.toContain("checked");
      expect(control("answerComplete")).toContain(status === "complete" ? "checked" : "disabled");
      const stale = render(state);
      expect(stale).toContain("data-binding-stale");
      expect(stale).toMatch(/<button[^>]*disabled[^>]*>citationAuthoring\.author\.save/);
    },
  );
  it("leaves identity unclear and blocks acceptance until the owner confirms the business", () => {
    withAnswer();
    const edit = authoringReducer(reviewedState(null), { type: "back" });
    const render = (initialState: AuthoringState) =>
      renderToStaticMarkup(createElement(CitationFindingAuthor, { ...props, initialState }));
    const option = (html: string, value: string) =>
      html.match(new RegExp('<option[^>]*value="' + value + '"[^>]*>'))?.[0];
    const html = render(edit);
    expect(option(html, "ambiguous")).toContain("selected");
    expect(option(html, "accepted")).toContain("disabled");
    const confirmed = render(
      authoringReducer(edit, { type: "edit", patch: { entityMatch: "confirmed" } }),
    );
    expect(option(confirmed, "confirmed")).toContain("selected");
    expect(option(confirmed, "accepted")).not.toContain("disabled");
  });
  it("review stage renders the FROZEN reviewed record and the save for version 1", () => {
    withAnswer();
    const html = renderToStaticMarkup(
      createElement(CitationFindingAuthor, { ...props, initialState: reviewedState(null) }),
    );
    expect(html).toContain("citationAuthoring.author.review");
    expect(html).toContain("Observed.");
    expect(html).toContain("citationAuthoring.author.save");
    expect(html).not.toContain("citationAuthoring.author.conflictTitle");
  });
  it("a conflict whose current head is valid offers the explicit continue consent with the head shown", () => {
    withAnswer();
    const html = renderToStaticMarkup(
      createElement(CitationFindingAuthor, { ...props, initialState: reviewedState("valid") }),
    );
    expect(html).toContain("citationAuthoring.saveError.versionConflict");
    expect(html).toContain("citationAuthoring.author.conflictTitle");
    expect(html).toContain("citationAuthoring.author.conflictContinue");
    expect(html).not.toContain("citationAuthoring.author.conflictUnavailable");
    // The continue consent is an essential action: it keeps the 44px minimum target, and (R4E) wraps its long
    // translated label with an automatic height + bounded width so it never overflows on a narrow viewport.
    expect(html).toMatch(
      /<button[^>]*min-h-11 h-auto max-w-full whitespace-normal text-left[^>]*>citationAuthoring\.author\.conflictContinue/,
    );
  });
  it("a conflict whose current head cannot be shown/validated explains and offers NO continue consent; the draft stays", () => {
    withAnswer();
    const html = renderToStaticMarkup(
      createElement(CitationFindingAuthor, { ...props, initialState: reviewedState("invalid") }),
    );
    expect(html).toContain("citationAuthoring.author.conflictTitle");
    expect(html).toContain("citationAuthoring.author.conflictUnavailable");
    expect(html).not.toContain("citationAuthoring.author.conflictContinue");
    expect(html).toContain("Observed."); // the owner's reviewed draft is still there
    expect(html).toContain("citationAuthoring.author.save");
  });
  it("reopened source timestamps are visible in the UTC control and the exact stored form is shown when it differs (Codex B1)", () => {
    withAnswer();
    const d = newFindingDraft("61000000-0000-4000-8000-000000000001", "citation_source");
    d.scope = { panelId: lockedPanel.panelId, panelVersion: 2, client: lockedPanel.client };
    d.answerId = "10000000-0000-4000-8000-000000000001";
    d.observation = "Observed.";
    d.support = [
      {
        ...emptySupport(),
        claimSpan: "a",
        citedUrl: "https://x.example/a",
        status: "supports",
        sourcePassage: "p",
        sourceCapturedAt: "2026-09-10T09:30:00Z",
      },
      {
        ...emptySupport(),
        claimSpan: "b",
        citedUrl: "https://x.example/b",
        status: "supports",
        sourcePassage: "p",
        sourceCapturedAt: "2026-09-10T11:30:00.123456+02:00",
      },
    ];
    const built = draftToFinding(d, owner, "2026-09-26T10:00:00.000Z", "2026-09-10T09:00:00Z");
    if (!built.ok) throw new Error(built.issues.join());
    // Reopen exactly as startEdit does (from the stored record), then render the edit stage.
    const reopened = draftFromRecord(built.finding, d.scope!, {
      id: "60000000-0000-4000-8000-000000000002",
      version: 1,
    });
    const state = authoringReducer(initialAuthoringState(authoringIdentity(owner, "p")), {
      type: "startEdit",
      draft: reopened,
    });
    const html = renderToStaticMarkup(
      createElement(CitationFindingAuthor, { ...props, initialState: state }),
    );
    // Both instants are visible as UTC wall-clock in a seconds-capable datetime-local control…
    expect(html.match(/type="datetime-local" step="1" value="2026-09-10T09:30:00"/g)?.length).toBe(
      2,
    );
    expect(html).not.toContain('value="2026-09-10T09:30:00Z"'); // no undisplayable raw ISO in the control
    expect(html).toContain("citationAuthoring.author.utcInstant");
    // …and the offset/microsecond form is shown verbatim next to its control (kept unless edited).
    expect(html).toContain("2026-09-10T11:30:00.123456+02:00");
    expect(html.match(/citationAuthoring\.author\.storedInstant/g)?.length).toBe(1);
  });
  it("a frozen review whose evidence binding no longer matches disables Save and says so; the record picker is empty without a cited source (Codex C1/C2)", () => {
    // Reviewed with the fixture answer, then rendered while the evidence read is pending (no answers loaded).
    const state = reviewedState(null);
    h.queries = {
      "citation-protocol": ok({ panels: [lockedPanel], brandRuns: [], answers: [] }),
      "answer-evidence": ok({ prompts: [], answers: [] }),
      "project-knowledge": ok({ sources: [], records: [] }),
      "citation-business-facts": ok({ facts: [] }),
      "citation-findings": ok({ findings: [] }),
    };
    const html = renderToStaticMarkup(
      createElement(CitationFindingAuthor, { ...props, initialState: state }),
    );
    expect(html).toContain("data-binding-stale");
    expect(html).toContain("citationAuthoring.author.stale");
    expect(html).toContain("Observed."); // frozen payload still shown, not rebuilt
    expect(html).toMatch(/<button[^>]*disabled[^>]*>citationAuthoring\.author\.save/);
    // Edit stage with an assessed support entry and NO cited source: the pin select offers only "none".
    const d = newFindingDraft("61000000-0000-4000-8000-000000000001", "citation_source");
    d.scope = { panelId: lockedPanel.panelId, panelVersion: 2, client: lockedPanel.client };
    d.answerId = "10000000-0000-4000-8000-000000000001";
    d.support = [
      { ...emptySupport(), claimSpan: "c", citedUrl: "https://x.example", status: "supports" },
    ];
    withAnswer();
    h.queries["project-knowledge"] = ok({
      sources: [
        {
          ownerId: owner,
          projectId: "p",
          id: "80000000-0000-4000-8000-000000000001",
          revision: 3,
          kind: "website",
          label: "S",
          fingerprint: "f".repeat(64),
          observedAt: "2026-09-10T09:30:00Z",
          status: "active",
          url: "https://x.example",
        },
      ],
      records: [
        {
          ownerId: owner,
          projectId: "p",
          id: "b1000000-0000-4000-8000-000000000001",
          revision: 1,
          sourceId: "80000000-0000-4000-8000-000000000001",
          sourceRevision: 3,
          key: "k",
          category: "fact",
          appliesTo: "text",
          value: "Saturday",
          locator: "row 6",
        },
      ],
    });
    const editing = authoringReducer(initialAuthoringState(authoringIdentity(owner, "p")), {
      type: "startNew",
      draft: d,
    });
    const edit = renderToStaticMarkup(
      createElement(CitationFindingAuthor, { ...props, initialState: editing }),
    );
    expect(edit).toContain("citationAuthoring.author.selectedRecordNone");
    expect(edit).not.toContain('value="b1000000-0000-4000-8000-000000000001:1"');
  });
  it("fact validity controls use the UTC convention and show the exact stored form when it differs (Codex C3)", () => {
    h.queries = {
      "citation-business-facts": ok({
        facts: [
          {
            id: "b1000001-0000-4000-8000-000000000001",
            version: 1,
            supersedesId: null,
            predecessorDeleted: false,
            createdAt: "2026-01-01T00:00:00Z",
            record: {
              factId: "a1000000-0000-4000-8000-000000000001",
              kind: "price",
              value: "500 SEK",
              confirmedBy: owner,
              confirmedAt: "2026-01-01T00:00:00Z",
              validFrom: "2026-01-01T00:00:00Z",
              validUntil: "2026-06-30T22:00:00Z",
            },
          },
        ],
      }),
    };
    const html = renderToStaticMarkup(
      createElement(CitationBusinessFactsPanel, {
        ...props,
        initialDraft: {
          factId: "a1000000-0000-4000-8000-000000000002",
          kind: "price",
          value: "v",
          validFrom: "2026-06-01T10:00:00.5+02:00",
          validUntil: "",
          expectedVersion: 0,
          expectedHeadId: null,
        },
      }),
    );
    expect(html).toContain("2026-01-01 00:00 UTC"); // list shows the convention
    expect(html).toContain("2026-06-30 22:00 UTC");
    expect(html).toContain("citationAuthoring.facts.validityUtc");
    expect(html).toContain(
      'type="datetime-local" step="1" required="" value="2026-06-01T08:00:00"',
    );
    expect(html).toContain("2026-06-01T10:00:00.5+02:00"); // stored exactly, shown next to the control
    expect(html).toContain("citationAuthoring.author.utcInstant");
  });
  it("a state started under another owner/project identity is never rendered under this one", () => {
    withAnswer();
    const foreign = { ...reviewedState(null), identity: authoringIdentity(owner, "other-project") };
    const html = renderToStaticMarkup(
      createElement(CitationFindingAuthor, { ...props, initialState: foreign }),
    );
    expect(html).not.toContain("Observed.");
    expect(html).toContain("citationAuthoring.author.new");
  });

  /* ------------------------------------------------ native evidence authoring */
  const nativeId = "90000000-0000-4000-8000-000000000001";
  const bareId = "90000000-0000-4000-8000-000000000002";
  const nativeBinding = {
    rawSha256: "a".repeat(64),
    source: "gsc_generative_ai_search" as const,
    parserVersion: "native-google-ai-csv-v1" as const,
    parsedSha256: "b".repeat(64),
  };
  const artifact = (id: string, source = "gsc_generative_ai_search") => ({
    id,
    metadata: {
      source,
      declaredProperty: "example.com",
      period: { start: "2026-10-01", end: "2026-10-31" },
    },
  });
  const nativeScene = (
    natives: { id: string; binding: typeof nativeBinding | null }[],
    answerId: string | null,
  ) => {
    const d = newFindingDraft("61000000-0000-4000-8000-000000000009", "citation_source");
    d.scope = { panelId: lockedPanel.panelId, panelVersion: 2, client: lockedPanel.client };
    d.answerId = answerId;
    d.observation = "Observed native.";
    d.natives = natives;
    return authoringReducer(initialAuthoringState(authoringIdentity(owner, "p")), {
      type: "startNew",
      draft: d,
    });
  };
  const baseNativeQueries = (artifacts: unknown[]) => {
    h.queries = {
      "citation-protocol": ok({ panels: [lockedPanel], brandRuns: [], answers: [] }),
      "answer-evidence": ok({ prompts: [], answers: [] }),
      "project-knowledge": ok({ sources: [], records: [] }),
      "citation-business-facts": ok({ facts: [] }),
      "citation-findings": ok({ findings: [] }),
      "native-artifacts": ok({ artifacts }),
    };
  };
  it("a native-only finding cites a bound report, explains the absence of a captured answer, and omits every answer-derived section", () => {
    baseNativeQueries([artifact(nativeId)]);
    const html = renderToStaticMarkup(
      createElement(CitationFindingAuthor, {
        ...props,
        initialState: nativeScene([{ id: nativeId, binding: nativeBinding }], null),
      }),
    );
    expect(html).toContain("nativeIntake.bind.heading");
    expect(html).toContain("nativeIntake.bind.bound");
    expect(html).toContain("nativeIntake.bind.nativeOnly");
    expect(html).toContain("example.com"); // the cited report is identified by its declared property
    expect(html).toContain("data-native-only");
    // The answer-derived controls are OMITTED for a native-only finding.
    expect(html).not.toContain("citationAuthoring.author.answerComplete");
    expect(html).not.toContain("citationAuthoring.author.competitorCited");
    expect(html).not.toContain("citationAuthoring.author.recommendation");
    expect(html).not.toContain("citationAuthoring.author.support");
    expect(html).not.toContain("citationAuthoring.author.accuracy");
  });
  it("a mixed answer+native finding preserves both a bound and a bare legacy reference and keeps the answer sections", () => {
    baseNativeQueries([artifact(nativeId), artifact(bareId)]);
    const html = renderToStaticMarkup(
      createElement(CitationFindingAuthor, {
        ...props,
        initialState: nativeScene(
          [
            { id: nativeId, binding: nativeBinding },
            { id: bareId, binding: null },
          ],
          "10000000-0000-4000-8000-000000000001",
        ),
      }),
    );
    expect(html).toContain("nativeIntake.bind.bound"); // the bound reference
    expect(html).toContain("nativeIntake.bind.bare"); // the preserved legacy reference
    expect(html).toContain("nativeIntake.bind.bindCurrent"); // offered only for the bare one
    expect(html).not.toContain("nativeIntake.bind.nativeOnly"); // mixed keeps the answer sections
    expect(html).toContain("citationAuthoring.author.support");
  });
  it("a cited native report that no longer exists is shown as missing (stale) and never silently dropped", () => {
    baseNativeQueries([]); // the artifact was deleted; no summary resolves
    const html = renderToStaticMarkup(
      createElement(CitationFindingAuthor, {
        ...props,
        initialState: nativeScene([{ id: nativeId, binding: nativeBinding }], null),
      }),
    );
    expect(html).toContain("nativeIntake.bind.missing");
    expect(html).toContain(`data-native-ref="${nativeId}"`);
  });
  it("a bound cited native blocks Review until its CURRENT material is inspected, offering a view control", () => {
    // Material is component state the owner acquires by viewing/citing; a fresh render has none, so the
    // bound ref offers a "view current material" control and Review is disabled (nativeReady predicate).
    baseNativeQueries([artifact(nativeId)]);
    const html = renderToStaticMarkup(
      createElement(CitationFindingAuthor, {
        ...props,
        initialState: nativeScene([{ id: nativeId, binding: nativeBinding }], null),
      }),
    );
    expect(html).toContain("nativeIntake.view"); // view current material
    expect(html).toMatch(/<button[^>]*disabled[^>]*>citationAuthoring\.author\.review/);
  });
  it("a cited native whose current list read is unconfirmed blocks Review and flags it (cached success does not qualify)", () => {
    h.queries = {
      "citation-protocol": ok({ panels: [lockedPanel], brandRuns: [], answers: [] }),
      "answer-evidence": ok({ prompts: [], answers: [] }),
      "project-knowledge": ok({ sources: [], records: [] }),
      "citation-business-facts": ok({ facts: [] }),
      "citation-findings": ok({ findings: [] }),
      "native-artifacts": errored(), // the current list read failed; deletion cannot be confirmed either way
    };
    const html = renderToStaticMarkup(
      createElement(CitationFindingAuthor, {
        ...props,
        initialState: nativeScene([{ id: nativeId, binding: nativeBinding }], null),
      }),
    );
    expect(html).toContain("data-native-unconfirmed");
    expect(html).toMatch(/<button[^>]*disabled[^>]*>citationAuthoring\.author\.review/);
  });
  it("a BACKGROUND-fetching current list (cached success) does not qualify freshness: Review stays blocked", () => {
    // isFetching true with cached success must NOT qualify `nativeListReady` (R4 fix): a refetch in flight
    // is not a current confirmed read.
    const fetchingOk = (data: unknown): Q => ({
      data,
      isError: false,
      isSuccess: true,
      isPending: false,
      isFetching: true,
      refetch: vi.fn(),
    });
    h.queries = {
      "citation-protocol": ok({ panels: [lockedPanel], brandRuns: [], answers: [] }),
      "answer-evidence": ok({ prompts: [], answers: [] }),
      "project-knowledge": ok({ sources: [], records: [] }),
      "citation-business-facts": ok({ facts: [] }),
      "citation-findings": ok({ findings: [] }),
      "native-artifacts": fetchingOk({ artifacts: [artifact(nativeId)] }),
    };
    const html = renderToStaticMarkup(
      createElement(CitationFindingAuthor, {
        ...props,
        initialState: nativeScene([{ id: nativeId, binding: nativeBinding }], null),
      }),
    );
    expect(html).toContain("data-native-unconfirmed");
    expect(html).toMatch(/<button[^>]*disabled[^>]*>citationAuthoring\.author\.review/);
  });
  it("required journey field selects carry the 44px minimum target class", () => {
    baseNativeQueries([]);
    const html = renderToStaticMarkup(
      createElement(CitationFindingAuthor, {
        ...props,
        initialState: nativeScene([], "10000000-0000-4000-8000-000000000001"),
      }),
    );
    // The shared field class (scope/answer/entity/priority/decision selects) now holds min-h-11 (UIR3-05).
    expect(html).toContain("h-9 min-h-11");
  });
  it("a retired/replaced live session masks the entire private draft/report/list and admits no action (UIR5-01)", () => {
    // Populated draft + cached-successful native list, then the live session is no longer the owner (same
    // mount, before route remount): the exposure MASK hides the draft/report/native list/Review. The draft
    // data survives in state; only its rendering is gated. (The async race itself is a browser assertion.)
    baseNativeQueries([artifact(nativeId)]);
    h.session = { userId: "00000000-0000-4000-8000-0000000000ff", epoch: 1, hydrated: true };
    try {
      const html = renderToStaticMarkup(
        createElement(CitationFindingAuthor, {
          ...props,
          initialState: nativeScene([{ id: nativeId, binding: nativeBinding }], null),
        }),
      );
      expect(html).toContain("citationAuthoring.common.loading");
      expect(html).not.toContain("Observed native."); // the private draft observation
      expect(html).not.toContain("nativeIntake.bind.heading"); // the cited-native list
      expect(html).not.toContain("nativeIntake.bind.nativeOnly");
      expect(html).not.toContain("citationAuthoring.author.review"); // no Review action admitted
    } finally {
      h.session = { userId: "00000000-0000-4000-8000-000000000001", epoch: 1, hydrated: true };
    }
  });
});
