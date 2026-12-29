/**
 * Static-markup regressions (supporting evidence only, node env, no DOM): the forward panel renders honest
 * empty/blocked states and exposes the real controls and live labels. Clicks and saves are exercised in the
 * isolated browser harness (.coordination/harness) and the pure reducer/PGlite tests, not here.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  initialForwardState,
  newImprovementDraft,
  type ForwardState,
} from "@/lib/citation-forward";
import { lockedPanelDocument } from "@/lib/citation-panel-fixture";
import {
  citationReport,
  lockedPanelSchema,
  resolveStoredCaptures,
  type ResolvedCapture,
} from "@/lib/citation-protocol";

type Q = {
  data?: unknown;
  isError: boolean;
  isSuccess: boolean;
  isPending: boolean;
  isFetching: boolean;
  isPaused?: boolean;
  refetch: () => void;
};
const h = vi.hoisted(() => ({
  queries: {} as Record<string, unknown>,
  publicationQueries: {} as Record<string, () => Promise<unknown>>,
  readPage: vi.fn(),
  readSnapshot: vi.fn(),
  state: { opportunities: [] as unknown[], content: [] as unknown[] },
}));
vi.mock("@/i18n", () => ({
  useAppLanguage: () => "en",
  useT: () => (key: string, vars?: Record<string, string | number>) =>
    vars ? `${key} ${Object.values(vars).join(" ")}` : key,
}));
vi.mock("@tanstack/react-query", () => ({
  useQuery: ({
    queryKey,
    enabled,
    queryFn,
  }: {
    queryKey: unknown[];
    enabled?: boolean;
    queryFn: () => Promise<unknown>;
  }) => {
    const name = String(queryKey[0]);
    if (name === "publication-evidence" || name === "publication-snapshot")
      h.publicationQueries[name] = queryFn;
    return enabled === false
      ? {
          data: undefined,
          isError: false,
          isSuccess: false,
          isPending: true,
          isFetching: false,
          refetch: vi.fn(),
        }
      : ((h.queries[String(queryKey[0])] as Q | undefined) ?? {
          data: undefined,
          isError: false,
          isSuccess: false,
          isPending: true,
          isFetching: true,
          refetch: vi.fn(),
        });
  },
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));
vi.mock("@/lib/citation-protocol.functions", () => ({ readResolvedCapturesFn: vi.fn() }));
vi.mock("@/lib/citation-approval.functions", () => ({
  readPublicationApprovalProvenanceFn: vi.fn(),
}));
vi.mock("@/lib/project-team.functions", () => ({
  readProjectTeamRosterFn: vi.fn(),
  readOwnerTeamPolicyFn: vi.fn(),
}));
vi.mock("@/lib/citation-change.functions", () => ({
  readChangeArtifactsFn: vi.fn(),
  saveChangeArtifactFn: vi.fn(),
  removeChangeArtifactFn: vi.fn(),
  setChangeApprovalFn: vi.fn(),
  saveChangeReceiptFn: vi.fn(),
  removeChangeReceiptFn: vi.fn(),
  grantInspectionAssignmentFn: vi.fn(),
  revokeInspectionAssignmentFn: vi.fn(),
}));
vi.mock("@/lib/publication-evidence.functions", () => ({
  readPublicationEvidenceFn: h.readPage,
  readPublicationSnapshotFn: h.readSnapshot,
}));
vi.mock("@/lib/citation-record.functions", () => ({
  getCitationFindingFn: vi.fn(),
  getCitationImprovementFn: vi.fn(),
  readCitationFindingsFn: vi.fn(),
  readCitationImprovementsFn: vi.fn(),
  removeCitationImprovementFn: vi.fn(),
  saveCitationImprovementFn: vi.fn(),
}));
vi.mock("@/lib/store", () => ({
  useStore: (sel: (s: unknown) => unknown) => sel(h.state),
  addOpportunity: vi.fn(),
  updateOpportunity: vi.fn(),
  upsertContent: vi.fn(),
  uid: () => "k3j9x2ab",
}));
import { CitationForwardPanel } from "./CitationForwardPanel";

const OWNER = "00000000-0000-4000-8000-000000000001";
const ROW = "00000000-0000-4000-8000-0000000000f1";
const PUB = "00000000-0000-4000-8000-0000000000b1";
const ok = (data: unknown): Q => ({
  data,
  isError: false,
  isSuccess: true,
  isPending: false,
  isFetching: false,
  refetch: vi.fn(),
});
const failed: Q = {
  data: undefined,
  isError: true,
  isSuccess: false,
  isPending: false,
  isFetching: false,
  refetch: vi.fn(),
};
const finding = (over: Record<string, unknown> = {}) => ({
  id: ROW,
  findingId: "00000000-0000-4000-8000-0000000000d1",
  version: 2,
  family: "citation_source",
  decision: "accepted",
  panelId: "00000000-0000-4000-8000-0000000000c1",
  panelVersion: 2,
  client: { name: "Acme", market: "SE" },
  actorId: OWNER,
  reviewerId: OWNER,
  supersedesId: null,
  predecessorDeleted: false,
  createdAt: "2026-09-20T10:00:00Z",
  sourceAvailable: true,
  accuracyStatus: "none",
  reviewStatus: "owner_only",
  scopeEnforcedAt: null,
  ...over,
});
const summaryRow = {
  id: "00000000-0000-4000-8000-0000000000a1",
  improvementId: "00000000-0000-4000-8000-000000000071",
  version: 1,
  panelId: "00000000-0000-4000-8000-0000000000c1",
  panelVersion: 2,
  client: { name: "Acme", market: "SE" },
  actorId: OWNER,
  supersedesId: null,
  predecessorDeleted: false,
  createdAt: "2026-09-26T10:00:00Z",
  verificationStatus: "connector_receipt",
  evidenceStatus: "baseline_recorded",
  scopeEnforcedAt: null,
};
const render = (initialState?: ForwardState) =>
  renderToStaticMarkup(
    createElement(CitationForwardPanel, {
      projectId: "proj_a",
      ownerId: OWNER,
      language: "English",
      initialState,
    }),
  );
const reset = () => {
  h.queries = {};
  h.publicationQueries = {};
  h.readPage.mockReset();
  h.readSnapshot.mockReset();
  h.state = { opportunities: [], content: [] };
};

describe("forward panel — honest states and real controls", () => {
  it("binds each attempt page to the displayed owner and project", async () => {
    reset();
    h.readPage
      .mockResolvedValueOnce({ items: [{ id: PUB }], total: 2 })
      .mockResolvedValueOnce({ items: [{ id: ROW }], total: 2 });
    render();
    await h.publicationQueries["publication-evidence"]();
    expect(h.readPage.mock.calls).toEqual(
      [0, 1].map((page) => [{ data: { expectedOwnerId: OWNER, projectId: "proj_a", page } }]),
    );
  });
  it("renders the authority note, loading, and the empty finding state; never a fabricated task", () => {
    reset();
    let html = render();
    expect(html).toContain("citationForward.authority");
    expect(html).toContain("citationForward.common.loading");
    // Codex P3: while the improvements list is still pending, readiness shows loading, never a measured zero.
    expect(html).not.toContain("citationChange.readiness.verified");
    expect(html).toContain("citationForward.readiness.title");
    h.queries["citation-findings"] = ok({ findings: [] });
    h.queries["citation-improvements"] = ok({ improvements: [] });
    html = render();
    expect(html).toContain("citationForward.findings.empty");
    expect(html).toContain("citationForward.improvement.listEmpty");
    expect(html).not.toContain("citationForward.task.create");
    expect(html).toContain("citationChange.readiness.verified 0 2");
    expect(html).toContain("citationForward.task.pinnedEmpty");
  });
  it("Codex P1: when a non-deleted task is already pinned to the selected row, creation is disabled and the existing pin is named", () => {
    reset();
    h.state = {
      opportunities: [
        {
          id: "k3j9x2ab",
          projectId: "proj_a",
          title: "Pinned task",
          status: "captured",
          sourceRefs: [
            {
              sourceType: "citation_finding",
              sourceRecordId: ROW,
              capturedAt: "2026-09-26T00:00:00Z",
            },
          ],
        },
      ],
      content: [],
    };
    h.queries["citation-findings"] = ok({ findings: [finding()] });
    h.queries["citation-improvements"] = ok({ improvements: [] });
    // Static render cannot pick a row (component state); the guard is proven by the helper test and the
    // browser run. Here the pinned view names the task and the create button is absent without a pick.
    const html = render();
    expect(html).toContain("Pinned task");
    expect(html).not.toContain("citationForward.task.create");
  });
  it("Codex N1/R4: existing pins are listed independently of the picker, with the live chain state of every pin, even when the pin is superseded", () => {
    reset();
    h.state = {
      opportunities: [
        {
          id: "k3j9x2ab",
          projectId: "proj_a",
          title: "Pinned task",
          status: "captured",
          sourceRefs: [
            {
              sourceType: "citation_finding",
              sourceRecordId: "00000000-0000-4000-8000-0000000000f0",
              capturedAt: "2026-09-26T00:00:00Z",
            },
          ],
        },
      ],
      content: [],
    };
    // v1 (pinned) was superseded by v2 (the only offered NEW source).
    h.queries["citation-findings"] = ok({
      findings: [finding({ id: "00000000-0000-4000-8000-0000000000f0", version: 1 }), finding()],
    });
    h.queries["citation-improvements"] = ok({ improvements: [] });
    const html = render();
    expect(html).toContain("citationForward.task.pinnedTitle");
    expect(html).toContain("Pinned task");
    expect(html).toContain("citationForward.findings.state.superseded");
    expect(html).toContain("citationForward.findings.pinned 1 2");
    expect(html).toContain("citationForward.improvement.start");
    expect(html).toContain("citationForward.studio.manualDraft");
    // The picker offers only the current head; the pinned v1 row is not a NEW source.
    expect(html).toContain(`value="${ROW}"`);
    expect(html).not.toContain('value="00000000-0000-4000-8000-0000000000f0"');
  });
  it("CG-02A: each pin's Plan control belongs to that exact task and is disabled for a deleted task", () => {
    reset();
    const pin = (id: string, title: string, over: Record<string, unknown> = {}) => ({
      id,
      projectId: "proj_a",
      title,
      status: "captured",
      sourceRefs: [
        { sourceType: "citation_finding", sourceRecordId: ROW, capturedAt: "2026-09-26T00:00:00Z" },
      ],
      ...over,
    });
    h.state = {
      opportunities: [
        pin("task-active", "Active pin"),
        pin("task-archived", "Archived pin", { status: "archived" }),
        pin("task-deleted", "Deleted pin", { deletedAt: "2026-09-27T00:00:00Z" }),
      ],
      content: [],
    };
    h.queries["citation-findings"] = ok({ findings: [finding()] });
    h.queries["citation-improvements"] = ok({ improvements: [] });
    const html = render();
    const planButton = (title: string) => {
      const item = html.split("<li ").find((part) => part.includes(`>${title}</span>`));
      expect(item, title).toBeDefined();
      const button = /<button([^>]*)>citationForward\.studio\.plan<\/button>/.exec(item ?? "");
      expect(button, title).not.toBeNull();
      return button?.[1] ?? "";
    };
    expect(planButton("Active pin")).not.toMatch(/\sdisabled=""/);
    // An archived task still exists; Plan opens it with an explicit archived notice, never another task.
    expect(planButton("Archived pin")).not.toMatch(/\sdisabled=""/);
    expect(planButton("Deleted pin")).toMatch(/\sdisabled=""/);
  });
  it("shows each study's proof separately and withholds it during a scope conflict", () => {
    reset();
    h.queries["citation-findings"] = ok({ findings: [] });
    const first = {
      ...summaryRow,
      createdAt: "2031-02-07T10:01:00Z",
      verificationStatus: "owner_attested",
      verifiedEligible: true,
      verifiedAt: "2031-02-07T10:00:00Z",
      scopeEnforcedAt: "2031-02-07T09:00:00.012345Z",
    };
    const other = {
      ...first,
      id: "00000000-0000-4000-8000-0000000000a2",
      improvementId: "00000000-0000-4000-8000-000000000072",
      panelId: "00000000-0000-4000-8000-0000000000c2",
      client: { name: "Brand <North>", market: "DK" },
      scopeEnforcedAt: null,
    };
    const studies = [baselineStudy(first), baselineStudy(other, 1000)];
    h.queries["citation-coverage"] = ok({
      panels: studies.flatMap(({ available }) => available.panels),
      reports: studies.flatMap(({ available }) => available.reports),
      captures: studies.flatMap(({ available }) => available.captures),
    });
    const artifacts = studies.map(({ uuid }, i) => ({
      id: uuid(500),
      kind: "listing",
      reference: "destination-" + i,
      artifactSha256: String(i + 1).repeat(64),
      approval: {
        approved: true,
        current: true,
        approverId: OWNER,
        approvedAt: "2031-02-07T08:10:00Z",
      },
      receipts: [{ id: uuid(501), current: true, performedAt: "2031-02-07T08:15:00Z" }],
    }));
    h.queries["citation-change-artifacts"] = ok({ artifacts });
    const details = [first, other].map((s, i) => ({
      ...s,
      changeBinding: {
        artifactId: artifacts[i].id,
        artifactSha256: artifacts[i].artifactSha256,
        receiptId: artifacts[i].receipts[0].id,
        receiptCurrent: true,
        artifactDeleted: false,
        kind: artifacts[i].kind,
        reference: artifacts[i].reference,
        ownerInspection: {
          observedAt: s.verifiedAt,
          checkResult: "shows_approved_content",
          observedReference: artifacts[i].reference,
        },
      },
      publicationBinding: null,
      record: {
        improvementId: s.improvementId,
        baselineCaptureIds: [studies[i].clean.answerId],
        taskId: "task-" + i,
        change: {
          approvedAt: artifacts[i].approval.approvedAt,
          approvedVersion: artifacts[i].artifactSha256,
          approvedBy: OWNER,
        },
        destination: { kind: "listing", reference: "destination-" + i },
        verification: {
          method: "owner_inspection",
          verifiedAt: s.verifiedAt,
          reviewer: OWNER,
          receipt: artifacts[i].receipts[0].id,
        },
      },
    }));
    h.queries["citation-improvements"] = ok({ improvements: [first, other] });
    h.queries["citation-improvement-attested"] = ok(new Map(details.map((d) => [d.id, d])));
    const html = render();
    expect(html.match(/citationChange\.readiness\.verified 1 2/g)).toHaveLength(2);
    expect(html).not.toContain("citationChange.readiness.verified 2 2");
    expect(html).toContain(first.panelId);
    expect(html).toContain(other.panelId);
    expect(html).toContain("Brand &lt;North&gt;");
    expect(html).toContain(">DK<");
    expect(html).toContain("citationAuthoring.panels.version 2");
    expect(html).toContain("citationAuthoring.binding.legacy");
    expect(html).toContain("citationAuthoring.binding.enforced");
    details[1].panelVersion++;
    const changed = render();
    expect(changed).toContain("citationForward.readiness.unavailable");
    expect(changed).not.toContain("data-readiness=");
    h.queries["citation-improvements"] = ok({ improvements: [{ ...first, client: undefined }] });
    expect(render()).toContain("citationForward.readiness.unavailable");
  });
  it("Codex N1/R3: readiness is withheld when the live list cannot be refreshed, and earlier versions are labelled as history", () => {
    reset();
    h.queries["citation-findings"] = ok({ findings: [] });
    h.queries["citation-improvements"] = failed;
    let html = render();
    expect(html).toContain("citationForward.readiness.unavailable");
    expect(html).not.toContain("citationChange.readiness.verified");
    h.queries["citation-improvements"] = ok({
      improvements: [
        {
          ...summaryRow,
          id: "00000000-0000-4000-8000-0000000000a1",
          version: 1,
          verificationStatus: "owner_attested",
          evidenceStatus: "baseline_recorded",
        },
        {
          ...summaryRow,
          id: "00000000-0000-4000-8000-0000000000a2",
          version: 2,
          supersedesId: "00000000-0000-4000-8000-0000000000a1",
          verificationStatus: "connector_receipt",
          evidenceStatus: "baseline_absent",
        },
      ],
    });
    html = render();
    expect(html).toContain("citationForward.improvement.historyRow");
    // The attested fetch only covers HEADS: no head is attested, so the query is disabled and counts render at 0.
    expect(html).toContain("citationChange.readiness.verified 0 2");
  });
  it("offers only current, non-dismissed heads as finding versions and reports load failures as errors", () => {
    reset();
    h.queries["citation-findings"] = ok({
      findings: [
        finding({ id: "00000000-0000-4000-8000-0000000000f0", version: 1 }),
        finding(),
        finding({
          id: "00000000-0000-4000-8000-0000000000f5",
          findingId: "00000000-0000-4000-8000-0000000000d5",
          decision: "dismissed",
        }),
      ],
    });
    h.queries["citation-improvements"] = failed;
    const html = render();
    expect(html).toContain(`value="${ROW}"`);
    expect(html).not.toContain('value="00000000-0000-4000-8000-0000000000f0"');
    expect(html).not.toContain("0000000000f5");
    expect(html).toContain("citationForward.error.loadImprovements");
  });
  it("in the improvement author: no published attempt for the task → explicit empty notice; issues listed; review control present", () => {
    reset();
    h.queries["citation-findings"] = ok({ findings: [finding()] });
    h.queries["publication-evidence"] = ok({ items: [], total: 0, complete: true });
    h.queries["citation-improvements"] = ok({ improvements: [] });
    const html = render({
      identity: `${OWNER}:proj_a`,
      stage: "draft",
      draft: {
        improvementId: "00000000-0000-4000-8000-000000000071",
        findingRowIds: [ROW],
        taskId: "k3j9x2ab",
        publicationId: null,
        changeArtifactId: null,
        changeReceiptId: null,
        approvedBy: OWNER,
        description: "",
        baselineCaptureIds: [],
        expectedVersion: 0,
        expectedHeadId: null,
      },
      reviewed: null,
      issues: ["publication_required", "description_required"],
      errorKey: null,
      conflict: null,
      savedVersion: null,
    });
    expect(html).toContain("citationForward.improvement.publicationNone");
    expect(html).toContain("citationForward.issue.publication_required");
    expect(html).toContain("citationForward.issue.description_required");
    expect(html).toContain("citationForward.improvement.review");
    // Codex N2/S3: no typed approver — without a chosen attempt nothing is claimed, and no text input exists.
    expect(html).not.toContain("citationForward.improvement.approvedByOwner");
    expect(html).not.toContain('<input class="block w-full');
  });
  it("Codex N2/S3: the approver is shown from the provenance read of the chosen attempt — owner, delegate (roster email) or not approved — never typed", () => {
    reset();
    h.queries["citation-findings"] = ok({ findings: [finding()] });
    h.queries["citation-improvements"] = ok({ improvements: [] });
    h.queries["publication-evidence"] = ok({
      items: [
        {
          id: PUB,
          assetId: "asset-1",
          versionHash: "a".repeat(64),
          title: "Services",
          startedAt: "2026-09-25T09:00:00Z",
          finishedAt: "2026-09-25T09:05:00Z",
          outcome: "published",
          outcomeData: {
            liveUrl: "https://acme.example/services",
            externalId: "x",
            publishedAt: "2026-09-25T09:05:00Z",
            verification: "connector_response_only",
          },
          action: {
            id: "k3j9x2ab",
            title: "t",
            businessValue: null,
            source: null,
            capturedAt: "2026-09-24T00:00:00Z",
          },
          stages: [],
          otherPublicationAttemptsAt: [],
          sourceCount: 0,
          knowledgeCount: 0,
          observations: [],
        },
      ],
      total: 1,
      complete: true,
    });
    const state: ForwardState = {
      identity: `${OWNER}:proj_a`,
      stage: "draft",
      draft: {
        improvementId: "00000000-0000-4000-8000-000000000071",
        findingRowIds: [ROW],
        taskId: "k3j9x2ab",
        publicationId: PUB,
        changeArtifactId: null,
        changeReceiptId: null,
        approvedBy: OWNER,
        description: "",
        baselineCaptureIds: [],
        expectedVersion: 0,
        expectedHeadId: null,
      },
      reviewed: null,
      issues: [],
      errorKey: null,
      conflict: null,
      savedVersion: null,
    };
    h.queries["publication-approval-provenance"] = ok({
      approved: true,
      approverKind: "owner",
      approverId: OWNER,
      approvedAt: "2026-09-25T09:00:00Z",
    });
    let html = render(state);
    expect(html).toContain('data-approver="owner"');
    expect(html).toContain("citationForward.improvement.approvedByOwner");
    h.queries["publication-approval-provenance"] = ok({
      approved: true,
      approverKind: "delegate",
      approverId: "00000000-0000-4000-8000-0000000000a1",
      approvedAt: "2026-09-25T09:00:00Z",
    });
    h.queries["project-team-roster"] = ok({
      projectId: "proj_a",
      ownerId: OWNER,
      members: [
        {
          actorId: "00000000-0000-4000-8000-0000000000a1",
          email: "reviewer@acme.example",
          role: "reviewer",
          revision: 1,
          active: true,
          expiresAt: null,
        },
      ],
      invitations: [],
      audit: [],
    });
    html = render(state);
    expect(html).toContain('data-approver="delegate"');
    expect(html).toContain("citationForward.improvement.approvalDelegate reviewer@acme.example");
    h.queries["publication-approval-provenance"] = ok({
      approved: false,
      approverKind: null,
      approverId: null,
      approvedAt: null,
    });
    html = render(state);
    expect(html).toContain("citationForward.improvement.approvalNone");
    h.queries["publication-approval-provenance"] = failed;
    html = render(state);
    expect(html).toContain("citationForward.issue.approval_unknown");
  });
  it("in review: the exact frozen payload is shown as raw audit; a conflict offers continuation only once the head was loaded", () => {
    reset();
    h.queries["citation-findings"] = ok({ findings: [finding()] });
    h.queries["citation-improvements"] = ok({ improvements: [] });
    const reviewed = {
      scope: {
        panelId: "00000000-0000-4000-8000-0000000000c1",
        panelVersion: 2,
        client: { name: "Acme", market: "SE" },
      },
      improvement: {
        improvementId: "00000000-0000-4000-8000-000000000071",
        findingIds: ["00000000-0000-4000-8000-0000000000d1"],
        taskId: "k3j9x2ab",
        change: {
          description: "Added",
          approvedVersion: "a".repeat(64),
          approvedBy: OWNER,
          approvedAt: "2026-09-25T09:05:00Z",
        },
        destination: { kind: "public_url" as const, reference: "https://acme.example/services" },
        baselineCaptureIds: [],
        verification: null,
      },
      changeBinding: null,
      binding: {
        publicationId: PUB,
        assetId: "asset-1",
        versionHash: "a".repeat(64),
        ownerInspection: null,
      },
      expectedFindingRowIds: [ROW],
    };
    const base: ForwardState = {
      identity: `${OWNER}:proj_a`,
      stage: "review",
      draft: {
        improvementId: reviewed.improvement.improvementId,
        findingRowIds: [ROW],
        taskId: "k3j9x2ab",
        publicationId: PUB,
        changeArtifactId: null,
        changeReceiptId: null,
        approvedBy: OWNER,
        description: "Added",
        baselineCaptureIds: [],
        expectedVersion: 0,
        expectedHeadId: null,
      },
      reviewed,
      issues: [],
      errorKey: "citationForward.error.conflict",
      conflict: null,
      savedVersion: null,
    };
    let html = render(base);
    expect(html).toContain("https://acme.example/services");
    expect(html).toContain("citationForward.improvement.retry");
    expect(html).toContain("citationForward.error.conflict");
    expect(html).not.toContain("citationForward.error.conflictContinue");
    html = render({
      ...base,
      conflict: { version: 2, id: "00000000-0000-4000-8000-0000000000a2" },
    });
    expect(html).toContain("citationForward.error.conflictContinue");
  });
  it("lists improvements with LIVE status labels and the honest status note; a foreign-scope save is not rendered as attested", () => {
    reset();
    h.queries["citation-findings"] = ok({ findings: [] });
    h.queries["citation-improvements"] = ok({
      improvements: [
        {
          id: "00000000-0000-4000-8000-0000000000a1",
          improvementId: "00000000-0000-4000-8000-000000000071",
          version: 1,
          panelId: "00000000-0000-4000-8000-0000000000c1",
          panelVersion: 2,
          client: { name: "Acme", market: "SE" },
          actorId: OWNER,
          supersedesId: null,
          predecessorDeleted: false,
          createdAt: "2026-09-26T10:00:00Z",
          verificationStatus: "connector_receipt",
          evidenceStatus: "baseline_recorded",
          scopeEnforcedAt: null,
        },
        {
          id: "00000000-0000-4000-8000-0000000000a2",
          improvementId: "00000000-0000-4000-8000-000000000072",
          version: 1,
          panelId: "00000000-0000-4000-8000-0000000000c1",
          panelVersion: 2,
          client: { name: "Acme", market: "SE" },
          actorId: OWNER,
          supersedesId: null,
          predecessorDeleted: true,
          createdAt: "2026-09-26T11:00:00Z",
          verificationStatus: "unverified",
          evidenceStatus: "baseline_missing",
          scopeEnforcedAt: null,
        },
      ],
    });
    const html = render();
    expect(html).toContain("citationForward.improvement.status.connector_receipt");
    expect(html).toContain("citationForward.improvement.evidence.baseline_missing");
    expect(html).toContain("citationForward.improvement.statusNote");
    expect(html).toContain("citationForward.readiness.receipts 1");
    expect(html).toContain("citationForward.readiness.baselineMissing 1");
    expect(html).not.toContain("citationForward.improvement.status.owner_attested");
  });
  it("detail (pre-opened seam): pinned rows with LIVE link state, task state from the store, the inspection block with a noopener link, three explicit results and the negative note", async () => {
    reset();
    h.state = {
      opportunities: [
        {
          id: "k3j9x2ab",
          projectId: "proj_a",
          title: "Task",
          status: "archived",
          archivedAt: "2026-09-26T00:00:00Z",
          sourceRefs: [],
        },
      ],
      content: [],
    };
    h.queries["citation-findings"] = ok({
      findings: [finding({ id: "00000000-0000-4000-8000-0000000000f3", version: 3 }), finding()],
    });
    h.queries["citation-improvements"] = ok({ improvements: [summaryRow] });
    h.queries["citation-improvement"] = ok({
      ...summaryRow,
      record: {
        improvementId: summaryRow.improvementId,
        findingIds: ["00000000-0000-4000-8000-0000000000d1"],
        taskId: "k3j9x2ab",
        change: {
          description: "Added",
          approvedVersion: "a".repeat(64),
          approvedBy: OWNER,
          approvedAt: "2026-09-25T09:05:00Z",
        },
        destination: { kind: "public_url", reference: "https://acme.example/services" },
        baselineCaptureIds: ["00000000-0000-4000-8000-0000000000e1"],
        verification: null,
      },
      boundFindingRowIds: [ROW],
      publicationBinding: {
        publicationId: PUB,
        assetId: "asset-1",
        versionHash: "a".repeat(64),
        ownerInspection: null,
      },
    });
    const html = renderToStaticMarkup(
      createElement(CitationForwardPanel, {
        projectId: "proj_a",
        ownerId: OWNER,
        language: "English",
        initialOpenImprovementId: summaryRow.id,
      }),
    );
    expect(html).toContain('aria-pressed="true"');
    // Snapshot requests stay dormant until opened. Exercise the registered callback separately.
    expect(h.readSnapshot).not.toHaveBeenCalled();
    await h.publicationQueries["publication-snapshot"]();
    expect(h.readSnapshot).toHaveBeenCalledWith({
      data: { expectedOwnerId: OWNER, projectId: "proj_a", id: PUB },
    });
    // The pinned row is v2 while the head is v3: shown as superseded, never silently moved to the head.
    expect(html).toContain("citationForward.findings.state.superseded");
    expect(html).toContain("citationForward.findings.pinned 2 3");
    expect(html).toContain("citationForward.task.state.archived");
    expect(html).toContain(
      'href="https://acme.example/services" target="_blank" rel="noopener noreferrer"',
    );
    expect(html).toContain("citationForward.inspection.open");
    for (const r of ["shows_approved_content", "does_not_show", "inconclusive"])
      expect(html).toContain(`value="${r}"`);
    expect(html).toContain("citationForward.inspection.negativeNote");
    expect(html).toContain("citationForward.inspection.record");
    expect(html).toContain("citationForward.improvement.remove");
    // A missing task is reported, never rebound: same detail with an empty store.
    h.state = { opportunities: [], content: [] };
    const missing = renderToStaticMarkup(
      createElement(CitationForwardPanel, {
        projectId: "proj_a",
        ownerId: OWNER,
        language: "English",
        initialOpenImprovementId: summaryRow.id,
      }),
    );
    expect(missing).toContain("citationForward.task.state.missing");
    expect(missing).not.toContain("citationForward.task.state.archived");
  });
  it("change-kind detail (candidate 20260928120000): the bound artifact/receipt, the owner inspection controls without a hyperlink, the independent status, live dissent provenance, inspector chains with validity reasons, and readiness lines", () => {
    reset();
    const ART_SHA = "d".repeat(64);
    const inspector = "00000000-0000-4000-8000-0000000000a1";
    const head = {
      ...summaryRow,
      verificationStatus: "owner_attested",
      evidenceStatus: "baseline_recorded",
      independentStatus: "disputed",
      verifiedEligible: false,
      verifiedAt: null,
    };
    h.queries["citation-findings"] = ok({ findings: [finding()] });
    h.queries["citation-improvements"] = ok({ improvements: [head] });
    h.queries["citation-improvement"] = ok({
      ...head,
      record: {
        improvementId: summaryRow.improvementId,
        findingIds: ["00000000-0000-4000-8000-0000000000d1"],
        taskId: "k3j9x2ab",
        change: {
          description: "Corrected the opening hours.",
          approvedVersion: ART_SHA,
          approvedBy: OWNER,
          approvedAt: "2026-09-27T10:05:00Z",
        },
        destination: { kind: "listing", reference: "google-business-profile:acme" },
        baselineCaptureIds: ["00000000-0000-4000-8000-0000000000e1"],
        verification: {
          method: "owner_inspection",
          receipt: "r",
          verifiedAt: "2026-09-27T12:00:00Z",
          reviewer: OWNER,
        },
      },
      boundFindingRowIds: [ROW],
      publicationBinding: null,
      changeBinding: {
        kind: "listing",
        reference: "google-business-profile:acme",
        artifactId: "00000000-0000-4000-8000-0000000000aa",
        artifactSha256: ART_SHA,
        receiptId: "00000000-0000-4000-8000-0000000000ab",
        ownerInspection: {
          observedAt: "2026-09-27T12:00:00Z",
          checkResult: "shows_approved_content",
          observedReference: "google-business-profile:acme",
        },
        artifactDeleted: false,
      },
      assignments: [
        {
          inspectorId: inspector,
          active: true,
          grantedAt: "2026-09-27T11:00:00Z",
          revokedAt: null,
          effective: true,
        },
      ],
      inspections: [
        {
          id: "00000000-0000-4000-8000-0000000000e7",
          inspectorId: "00000000-0000-4000-8000-0000000000a4",
          version: 1,
          supersedesId: null,
          checkResult: "shows_approved_content",
          observedAt: "2026-09-27T11:20:00Z",
          createdAt: "2026-09-27T11:20:01Z",
          isHead: true,
          effective: false,
          ineffectiveReason: "authority",
        },
        {
          id: "00000000-0000-4000-8000-0000000000e9",
          inspectorId: inspector,
          version: 2,
          supersedesId: "00000000-0000-4000-8000-0000000000e8",
          checkResult: "does_not_show",
          observedAt: "2026-09-27T11:30:00Z",
          createdAt: "2026-09-27T11:30:01Z",
          isHead: true,
          effective: true,
          ineffectiveReason: null,
        },
        {
          id: "00000000-0000-4000-8000-0000000000e8",
          inspectorId: inspector,
          version: 1,
          supersedesId: null,
          checkResult: "shows_approved_content",
          observedAt: "2026-09-27T11:10:00Z",
          createdAt: "2026-09-27T11:10:01Z",
          isHead: false,
          effective: false,
          ineffectiveReason: "superseded",
        },
      ],
      dissent: [
        {
          receiptId: "00000000-0000-4000-8000-0000000000e9",
          improvementRowId: "00000000-0000-4000-8000-0000000000a0",
          inspectorId: inspector,
          observedAt: "2026-09-27T11:30:00Z",
        },
      ],
    });
    const html = renderToStaticMarkup(
      createElement(CitationForwardPanel, {
        projectId: "proj_a",
        ownerId: OWNER,
        language: "English",
        initialOpenImprovementId: summaryRow.id,
      }),
    );
    expect(html).toContain("data-change-binding");
    expect(html).toContain("citationChange.artifact.kind.listing");
    expect(html).toContain("google-business-profile:acme");
    expect(html).toContain("d".repeat(16));
    // Owner inspection controls exist for a change row, but there is no hyperlink to "open" (no URL to visit).
    expect(html).toContain('name="inspection-result"');
    expect(html).not.toContain("citationForward.inspection.open");
    expect(html).not.toContain("citationForward.inspection.snapshot");
    // The independent section: disputed + not eligible although the owner attested; dissent names the earlier row.
    expect(html).toContain('data-independent="disputed"');
    expect(html).toContain('data-eligible="no"');
    expect(html).toContain('data-dissent="1"');
    expect(html).toContain("citationChange.dissent.row");
    expect(html).toContain('data-effective="yes"');
    // A second inspector whose positive head lost effect under renewed authority is labelled with the reason and
    // never counted.
    expect(html).toContain('data-effective="no"');
    expect(html).toContain("citationChange.inspect.reason.authority");
    expect(html).toContain("citationChange.assign.link");
    expect(html).toContain("citationChange.assign.revoke");
    // The list chip carries the server label; readiness waits for the fresh detail of the disputed/attested head
    // (its query key is not mocked here → loading, never a measured count).
    expect(html).toContain("citationChange.independent.disputed");
    expect(html).toContain("citationForward.readiness.title");
    expect(html).not.toContain("citationChange.readiness.disputed 1");
  });
  function independentStudy() {
    reset();
    const study = baselineStudy();
    const ART = "00000000-0000-4000-8000-0000000000aa";
    const ART_SHA = "d".repeat(64);
    const independentHead = {
      ...summaryRow,
      createdAt: "2031-02-07T08:07:00Z",
      verificationStatus: "receipt_recorded",
      evidenceStatus: "baseline_absent",
      independentStatus: "independently_inspected",
      verifiedEligible: true,
      verifiedAt: study.publication,
    };
    const detailOf = (changeBinding: Record<string, unknown>) => ({
      ...independentHead,
      record: {
        improvementId: summaryRow.improvementId,
        findingIds: ["00000000-0000-4000-8000-0000000000d1"],
        taskId: "k3j9x2ab",
        change: {
          description: "Set the site title.",
          approvedVersion: ART_SHA,
          approvedBy: OWNER,
          approvedAt: "2031-02-07T08:01:00Z",
        },
        destination: { kind: "configuration", reference: "site-settings:general" },
        baselineCaptureIds: [study.clean.answerId],
        verification: null,
      },
      boundFindingRowIds: [ROW],
      publicationBinding: null,
      changeBinding: {
        kind: "configuration",
        reference: "site-settings:general",
        artifactId: ART,
        artifactSha256: ART_SHA,
        receiptId: "00000000-0000-4000-8000-0000000000ab",
        ownerInspection: null,
        artifactDeleted: false,
        receiptCurrent: true,
        ...changeBinding,
      },
      assignments: [],
      inspections: [
        {
          id: study.uuid(702),
          inspectorId: study.uuid(701),
          version: 1,
          supersedesId: null,
          checkResult: "shows_approved_content",
          observedAt: independentHead.verifiedAt,
          createdAt: "2031-02-07T08:10:01Z",
          isHead: true,
          effective: true,
          ineffectiveReason: null,
        },
      ],
      dissent: [],
    });
    const artifact = (sha = ART_SHA) => ({
      id: ART,
      kind: "configuration",
      reference: "site-settings:general",
      fields: { siteTitle: { before: null, after: "Milo fixture title" } },
      artifactSha256: sha,
      createdBy: OWNER,
      createdAt: "2031-02-07T08:00:00Z",
      approval: {
        approved: true,
        current: true,
        approverId: OWNER,
        approvedAt: "2031-02-07T08:01:00Z",
      },
      receipts: [
        {
          id: "00000000-0000-4000-8000-0000000000ab",
          performedAt: "2031-02-07T08:06:00Z",
          current: true,
        },
      ],
    });
    const renderDetail = () =>
      renderToStaticMarkup(
        createElement(CitationForwardPanel, {
          projectId: "proj_a",
          ownerId: OWNER,
          language: "English",
          initialOpenImprovementId: summaryRow.id,
        }),
      );
    h.queries["citation-coverage"] = ok(study.available);
    h.queries["citation-findings"] = ok({ findings: [finding()] });
    h.queries["citation-improvements"] = ok({ improvements: [independentHead] });
    h.queries["citation-improvement"] = ok(detailOf({}));
    h.queries["citation-improvement-attested"] = ok(new Map([[summaryRow.id, detailOf({})]]));
    h.queries["citation-change-artifacts"] = ok({ artifacts: [artifact()] });
    return { study, artifact, detailOf, renderDetail, independentHead };
  }
  function expectHistory(html: string) {
    expect(html).toContain('data-independent="independently_inspected"');
    expect(html).toContain("citationChange.inspect.history");
    expect(html).toContain("citationChange.inspect.shows_approved_content");
    expect(html).toContain("2031-02-07T08:10:00");
    expect(html).toContain("site-settings:general");
  }
  it("keeps the independent observation but removes proof when a correction replaces the pinned answer", () => {
    const { study, renderDetail } = independentStudy();
    const replacement = { ...study.clean, answerId: study.uuid(901) };
    h.queries["citation-coverage"] = ok(study.snapshot([replacement]));
    const html = renderDetail();
    expectHistory(html);
    expect(html).toContain("citationChange.readiness.verified 0 2");
    expect(html).toContain("citationChange.readiness.sources 0 1");
    expect(html).toContain("data-stale-baselines");
    expect(html).toContain('data-eligible="no"');
    expect(html).not.toContain('data-eligible="yes"');
  });
  it("rechecks an opened historical version even when its replacement needs no evidence", () => {
    const { study, independentHead, renderDetail } = independentStudy();
    const replacement = {
      ...summaryRow,
      id: study.uuid(710),
      version: 2,
      supersedesId: independentHead.id,
      createdAt: "2031-02-08T11:00:00Z",
      verifiedEligible: false,
      verifiedAt: null,
    };
    h.queries["citation-improvements"] = ok({ improvements: [replacement, independentHead] });
    h.queries["citation-coverage"] = ok(study.snapshot([]));
    const html = renderDetail();
    expectHistory(html);
    expect(html).toContain("citationForward.improvement.historyRow");
    expect(html).toContain("citationChange.readiness.verified 0 2");
    expect(html).toContain('data-eligible="no"');
  });
  it.each(["approval", "receipt"])(
    "rechecks a withdrawn change %s even with a matching answer",
    (kind) => {
      const { artifact, renderDetail } = independentStudy();
      const source = artifact();
      if (kind === "approval") source.approval.current = false;
      else source.receipts[0].current = false;
      h.queries["citation-change-artifacts"] = ok({ artifacts: [source] });
      const html = renderDetail();
      expectHistory(html);
      expect(html).toContain("citationChange.readiness.verified 0 2");
      expect(html).toContain('data-eligible="no"');
    },
  );
  it.each(["simultaneous", "later"] as const)(
    "checks every pinned answer including one %s relative to verification",
    (key) => {
      const { study, detailOf, renderDetail } = independentStudy();
      const detail = detailOf({});
      detail.record.baselineCaptureIds.push(study[key].answerId);
      h.queries["citation-improvement"] = ok(detail);
      h.queries["citation-improvement-attested"] = ok(new Map([[detail.id, detail]]));
      h.queries["citation-coverage"] = ok(study.snapshot([study.clean, study[key]]));
      const html = renderDetail();
      expectHistory(html);
      expect(html).toContain("citationChange.readiness.verified 0 2");
      expect(html).toContain('data-eligible="no"');
    },
  );
  it("requires a capture strictly before the change itself even when verification happened later", () => {
    const { study, artifact, renderDetail } = independentStudy();
    const source = artifact();
    source.receipts[0].performedAt = study.actual;
    h.queries["citation-change-artifacts"] = ok({ artifacts: [source] });
    const html = renderDetail();
    expectHistory(html);
    expect(html).toContain("citationChange.readiness.verified 0 2");
    expect(html).toContain('data-eligible="no"');
  });
  it.each(["loading", "refreshing", "error", "paused", "partial", "missing report"])(
    "keeps the history and withholds eligibility and the verified count for %s coverage",
    (state) => {
      const {
        study: { available },
        renderDetail,
      } = independentStudy();
      const coverage: Record<string, Q> = {
        loading: { ...failed, isError: false, isPending: true, isFetching: true },
        refreshing: { ...ok(available), isFetching: true },
        error: { ...failed, data: available },
        paused: { ...ok(available), isPaused: true },
        partial: ok({
          ...available,
          reports: [{ ...available.reports[0], coverageComplete: false, neverObserved: null }],
        }),
        "missing report": ok({ ...available, reports: [] }),
      };
      h.queries["citation-coverage"] = coverage[state];
      const html = renderDetail();
      expectHistory(html);
      expect(html).not.toContain("citationChange.readiness.verified");
      expect(html).not.toContain("data-stale-baselines");
      expect(html).toContain('data-eligible="unknown"');
      expect(html).not.toContain('data-eligible="yes"');
    },
  );
  it("Codex R5: an independent-only eligible row is labelled by its proof source (never 'no baseline recorded'), the neutral readiness count names its sources, and the owner sees the EXACT bound artifact fields with a reference-appropriate instruction; unavailable content disables a positive attestation", () => {
    const { artifact, detailOf, renderDetail } = independentStudy();
    const tagOf = (html: string, marker: string) => {
      const at = html.indexOf(marker);
      return html.slice(html.lastIndexOf("<input", at), at);
    };
    let html = renderDetail();
    expect(html).toContain('data-eligible="yes"');
    // Evidence chip: proof-source label, never the owner-axis "no baseline recorded".
    expect(html).toContain("citationChange.evidence.independentBaseline");
    expect(html).not.toContain("citationForward.improvement.evidence.baseline_absent");
    expect(html).toContain('data-evidence="baseline_absent"');
    // Neutral count with its sources: 1 verified through the independent path, 0 owner-attested.
    expect(html).toContain("citationChange.readiness.verified 1 2");
    expect(html).toContain("citationChange.readiness.sources 0 1");
    expect(html).not.toContain("citationForward.readiness.verified");
    // Owner content: the exact bound artifact's fields + the reference-appropriate instruction; positive allowed.
    expect(html).toContain('data-owner-content="fields"');
    expect(html).toContain("siteTitle");
    expect(html).toContain("Milo fixture title");
    expect(html).toContain("citationChange.inspect.ownerIntro");
    expect(html).not.toContain("citationForward.inspection.intro");
    expect(html).not.toContain("citationForward.inspection.open");
    expect(tagOf(html, 'value="shows_approved_content"')).not.toContain('disabled=""');
    // Hash mismatch (a newer artifact under the same id) → unavailable, positive disabled, negative allowed.
    h.queries["citation-change-artifacts"] = ok({ artifacts: [artifact("e".repeat(64))] });
    html = renderDetail();
    expect(html).toContain('data-owner-content="unavailable"');
    expect(html).not.toContain("Milo fixture title");
    expect(tagOf(html, 'value="shows_approved_content"')).toContain('disabled=""');
    expect(tagOf(html, 'value="does_not_show"')).not.toContain('disabled=""');
    // Artifact read error → unavailable; loading → loading (positive disabled until loaded); deleted → unavailable.
    h.queries["citation-change-artifacts"] = failed;
    expect(renderDetail()).toContain('data-owner-content="unavailable"');
    delete h.queries["citation-change-artifacts"];
    html = renderDetail();
    expect(html).toContain('data-owner-content="loading"');
    expect(tagOf(html, 'value="shows_approved_content"')).toContain('disabled=""');
    h.queries["citation-change-artifacts"] = ok({ artifacts: [artifact()] });
    h.queries["citation-improvement"] = ok(detailOf({ artifactDeleted: true }));
    html = renderDetail();
    expect(html).toContain("citationChange.binding.deleted");
    expect(html).not.toContain('data-eligible="yes"');
    expect(html).not.toContain('name="inspection-result"');
    // An owner-only row keeps the released owner labels; a disputed row never qualifies.
    const ownerHead = {
      ...summaryRow,
      createdAt: "2031-02-07T08:12:01Z",
      verificationStatus: "owner_attested",
      evidenceStatus: "baseline_recorded",
      independentStatus: "none",
      verifiedEligible: true,
      verifiedAt: "2031-02-07T08:12:00Z",
    };
    const ownerRow = detailOf({
      ownerInspection: {
        observedAt: ownerHead.verifiedAt,
        checkResult: "shows_approved_content",
        observedReference: "site-settings:general",
      },
    });
    const ownerDetail = {
      ...ownerRow,
      ...ownerHead,
      inspections: [],
      record: {
        ...ownerRow.record,
        verification: {
          method: "owner_inspection",
          verifiedAt: ownerHead.verifiedAt,
          reviewer: OWNER,
          receipt: ownerRow.changeBinding.receiptId,
        },
      },
    };
    h.queries["citation-improvements"] = ok({ improvements: [ownerHead] });
    h.queries["citation-improvement"] = ok(ownerDetail);
    h.queries["citation-improvement-attested"] = ok(new Map([[summaryRow.id, ownerDetail]]));
    html = renderDetail();
    expect(html).toContain("citationForward.improvement.evidence.baseline_recorded");
    expect(html).not.toContain("citationChange.evidence.independentBaseline");
    expect(html).toContain("citationChange.readiness.verified 1 2");
    expect(html).toContain("citationChange.readiness.sources 1 0");
    const currentDetails = h.queries["citation-improvement-attested"] as Q;
    const currentList = h.queries["citation-improvements"] as Q;
    for (const key of ["citation-improvements", "citation-improvement-attested"]) {
      const current = h.queries[key] as Q;
      h.queries[key] = { ...current, isFetching: true };
      const loading = renderDetail();
      expect(loading).not.toContain("data-readiness=");
      expect(loading).toContain("citationForward.common.loading");
      h.queries[key] = { ...current, isPaused: true };
      expect(renderDetail()).toContain("citationForward.readiness.unavailable");
      h.queries[key] = current;
    }
    h.queries["citation-improvements"] = ok({
      improvements: [
        { ...ownerHead, independentStatus: "disputed", verifiedEligible: false, verifiedAt: null },
      ],
    });
    const dispute = renderDetail();
    expect(dispute).toContain("citationChange.readiness.verified 0 2");
    expect(dispute).toContain("citationChange.readiness.disputed 1");
    expect(dispute).not.toContain('data-eligible="yes"');
    h.queries["citation-improvements"] = currentList;
    h.queries["citation-improvement-attested"] = ok(new Map());
    expect(renderDetail()).toContain("citationForward.readiness.unavailable");
    h.queries["citation-improvement-attested"] = currentDetails;

    // T (PR157 finding 4118473980): a bound receipt from an earlier approval epoch is named as such and the owner
    // inspection controls are withheld (no new inspection may bind that receipt); the audit block stays.
    h.queries["citation-improvement"] = ok(detailOf({ receiptCurrent: false }));
    const stale = renderDetail();
    expect(stale).toContain("data-change-binding");
    expect(stale).toContain("data-receipt-stale");
    expect(stale).toContain("citationChange.binding.receiptStale");
    expect(stale).not.toContain('data-eligible="yes"');
    expect(stale).not.toContain('name="inspection-result"');
    h.queries["citation-improvement"] = ok(detailOf({ receiptCurrent: true }));
    expect(renderDetail()).not.toContain("data-receipt-stale");
  });
});

describe("repairing and reviewing improvement drafts", () => {
  const task = "k3j9x2ab";
  const first = "11111111-0000-4000-8000-0000000000f0";
  const latest = "33333333-0000-4000-8000-0000000000f3";
  function pins(findingRowIds: string[]) {
    reset();
    h.state.opportunities = [
      {
        id: task,
        projectId: "proj_a",
        title: "Test task",
        status: "captured",
        sourceRefs: [
          {
            sourceType: "citation_finding",
            sourceRecordId: first,
            capturedAt: "2026-09-26T00:00:00Z",
          },
        ],
      },
    ];
    h.queries["citation-findings"] = ok({
      findings: [
        finding({ id: first, version: 1 }),
        finding({ supersedesId: first }),
        finding({ id: latest, version: 3, supersedesId: ROW }),
      ],
    });
    h.queries["citation-improvements"] = ok({ improvements: [] });
    const html = render({
      ...initialForwardState(OWNER + ":proj_a"),
      stage: "draft",
      draft: {
        ...newImprovementDraft(summaryRow.improvementId, task, OWNER),
        findingRowIds,
      },
    });
    const field = html.match(/citationForward\.improvement\.rowsPick[\s\S]*?<\/fieldset>/)?.[0];
    expect(field).toBeDefined();
    return field!;
  }

  it("allows removing a selected superseded pin without selecting its replacement, but never adding it back", () => {
    const field = pins([first]);
    expect(field).toContain("citationForward.findings.state.superseded");
    expect(field).toContain("citationForward.improvement.useCurrent 3");
    const controls = field.match(/<input\b[^>]*type="checkbox"[^>]*>/g)!;
    expect(controls).toHaveLength(2);
    expect(controls[0]).toContain("checked");
    expect(controls[0]).not.toContain("disabled");
    expect(controls[1]).not.toContain("checked");
    expect(controls[1]).not.toContain("disabled");
    expect(field).not.toContain("data-remove-orphan-pin");
    const after = pins([latest]);
    const old = after.match(/<input\b[^>]*type="checkbox"[^>]*>/)?.[0];
    expect(old).toContain("disabled");
    expect(old).not.toContain("checked");
    expect(after).not.toContain("data-remove-orphan-pin");
  });

  it("offers one removal per lost selection, including a previously chosen head that has since moved", () => {
    const removed = "44444444-0000-4000-8000-0000000000f4";
    const buttons = pins([first, ROW, removed, latest]).match(
      /<button\b[^>]*data-remove-orphan-pin[^>]*>/g,
    )!;
    expect(buttons).toHaveLength(2);
    for (const button of buttons) {
      expect(button).toContain('type="button"');
      expect(button).not.toMatch(/\sdisabled[\s=>]/);
    }
    expect(pins([ROW, latest]).match(/data-remove-orphan-pin/g)).toHaveLength(1);
    expect(pins([latest])).not.toContain("data-remove-orphan-pin");
  });

  it("shows the reviewed configuration artifact, digest and exact receipt in the frozen audit payload", () => {
    reset();
    h.queries["citation-findings"] = ok({ findings: [finding()] });
    h.queries["citation-improvements"] = ok({ improvements: [] });
    const changeBinding = {
      artifactId: "00000000-0000-4000-8000-0000000000aa",
      artifactSha256: "d".repeat(64),
      receiptId: "00000000-0000-4000-8000-0000000000ab",
      ownerInspection: null,
    };
    const html = render({
      ...initialForwardState(OWNER + ":proj_a"),
      stage: "review",
      draft: {
        ...newImprovementDraft(summaryRow.improvementId, task, OWNER),
        findingRowIds: [ROW],
        changeArtifactId: changeBinding.artifactId,
        changeReceiptId: changeBinding.receiptId,
        description: "Set the site title.",
      },
      reviewed: {
        scope: {
          panelId: summaryRow.panelId,
          panelVersion: summaryRow.panelVersion,
          client: summaryRow.client,
        },
        improvement: {
          improvementId: summaryRow.improvementId,
          findingIds: [finding().findingId],
          taskId: task,
          change: {
            description: "Set the site title.",
            approvedVersion: changeBinding.artifactSha256,
            approvedBy: OWNER,
            approvedAt: "2026-09-28T02:50:00Z",
          },
          destination: { kind: "configuration", reference: "site-settings:general" },
          baselineCaptureIds: [],
          verification: null,
        },
        expectedFindingRowIds: [ROW],
        binding: null,
        changeBinding,
      },
    });
    const audit = html.match(
      /citationReview\.record\.rawAudit<\/summary>\s*<pre[^>]*>([\s\S]*?)<\/pre>/,
    )?.[1];
    expect(audit).toBeDefined();
    expect(JSON.parse(audit!.replaceAll("&quot;", '"'))).toMatchObject({
      binding: null,
      changeBinding,
    });
  });
});

function baselineStudy(
  source: Pick<typeof summaryRow, "panelId" | "panelVersion" | "client"> = summaryRow,
  offset = 0,
) {
  const uuid = (n: number) => "abcd0000-0000-4000-8000-" + String(n + offset).padStart(12, "0");
  const panel = lockedPanelSchema.parse({
    ...lockedPanelDocument({
      userId: OWNER,
      projectId: "proj_a",
      panelId: source.panelId,
      version: source.panelVersion,
      kind: "discovery",
      client: source.client,
    }),
    questions: Array.from({ length: 10 }, (_, i) => ({
      id: "XX-D" + String(i + 1).padStart(2, "0"),
      promptId: uuid(100 + i),
      promptRevision: 1,
      text: "Synthetic question " + (i + 1),
      language: "sv-SE",
    })),
    rounds: 4,
    schedule: {
      timezone: "Europe/Stockholm",
      slots: [1, 2, 3, 4].map((round) => ({
        round,
        intendedAt: "2031-02-" + String(round * 7).padStart(2, "0") + "T08:00:00Z",
      })),
    },
  });
  const actual = "2031-02-07T08:02:00Z";
  const publication = "2031-02-07T08:10:00Z";
  const after = "2031-02-07T08:11:00Z";
  const task = "k3j9x2ab";
  function capture(index: number, at: string, status: "complete" | "failed" = "complete") {
    const q = panel.questions[index];
    const intendedSlotAt = panel.schedule!.slots[0].intendedAt;
    const { extraInstruction, priorMessages, ...session } = panel.session;
    return {
      id: uuid(300 + index),
      promptId: q.promptId,
      promptRevision: q.promptRevision,
      promptMarket: panel.client.market,
      status,
      captureContext: {
        panelId: panel.panelId,
        panelVersion: panel.version,
        brandRunId: null,
        slot: { questionId: q.id, round: 1 },
        session: { ...session, temporaryChat: "yes" },
        location: {
          inQuestion: null,
          collectionCountry: null,
          collectionCity: null,
          devicePermission: "unknown",
          vpn: null,
        },
        language: { prompt: q.language, interface: panel.interfaceLanguage, answer: q.language },
        surface: panel.surface,
        time: {
          intendedSlotAt,
          capturedAt: at,
          delayMinutes: (Date.parse(at) - Date.parse(intendedSlotAt)) / 60000,
        },
        instructions: { questionText: q.text, extraInstruction, priorMessages },
        capture: { screenshotRef: null, missingReason: status === "failed" ? "Synthetic" : null },
        deviationNotes: [],
      },
    };
  }
  const [clean, failedAnswer, later, simultaneous] = resolveStoredCaptures(
    [
      capture(0, actual),
      capture(1, "2031-02-07T08:03:00Z", "failed"),
      capture(2, after),
      capture(3, publication),
    ],
    [panel],
    [],
  );
  const wrong = { ...clean, answerId: uuid(390), panelId: uuid(399) };
  function snapshot(captures: ResolvedCapture[]) {
    const report = citationReport(panel, captures, {
      slots: [],
      excludedByVersion: {},
      coverageCompleteByVersion: {},
      consumedByRun: {},
      extraAttemptsByVersion: {},
    });
    return {
      panels: [panel],
      reports: [report],
      captures,
      erasedSlots: [],
      brandRuns: [],
      erasureOverflow: 0,
    };
  }
  const available = snapshot([clean]);
  return {
    available,
    snapshot,
    uuid,
    clean,
    failedAnswer,
    later,
    simultaneous,
    wrong,
    actual,
    publication,
    after,
    task,
  };
}

describe("improvement baseline picker", () => {
  const source = finding({ scopeEnforcedAt: "2031-02-07T08:03:00Z" });
  const {
    available,
    snapshot,
    uuid,
    clean,
    failedAnswer,
    later,
    simultaneous,
    wrong,
    actual,
    publication,
    after,
    task,
  } = baselineStudy(source);
  function picker(
    coverage: Q,
    baselineCaptureIds: string[] = [],
    findingRowIds = [ROW],
    removed = false,
  ) {
    reset();
    h.queries["citation-findings"] = ok({ findings: [source] });
    h.queries["citation-coverage"] = coverage;
    h.queries["citation-improvements"] = ok({ improvements: [] });
    h.queries["publication-evidence"] = ok({
      items: [
        {
          id: PUB,
          assetId: "asset-1",
          versionHash: "a".repeat(64),
          title: "Synthetic page",
          startedAt: "2031-02-07T08:09:00Z",
          finishedAt: "2031-02-07T08:12:00Z",
          outcome: "published",
          outcomeData: {
            liveUrl: "https://example.test/page",
            externalId: "x",
            publishedAt: publication,
            verification: "connector_response_only",
          },
          action: {
            id: task,
            title: "Fixture",
            businessValue: null,
            source: null,
            capturedAt: "2031-02-07T08:04:00Z",
          },
          stages: [],
          otherPublicationAttemptsAt: [],
          sourceCount: 0,
          knowledgeCount: 0,
          observations: [],
        },
      ],
      total: 1,
      complete: true,
    });
    if (removed) h.queries["publication-evidence"] = ok({ items: [], total: 0, complete: true });
    const html = render({
      ...initialForwardState(OWNER + ":proj_a"),
      stage: "draft",
      draft: {
        ...newImprovementDraft(summaryRow.improvementId, task, OWNER),
        publicationId: PUB,
        findingRowIds,
        baselineCaptureIds,
      },
    });
    const field = html.match(
      /<fieldset\b[^>]*data-baseline-status=[^>]*>[\s\S]*?<\/fieldset>/,
    )?.[0];
    expect(field).toBeDefined();
    return field!;
  }
  const noOptions = (field: string) => {
    expect(field).not.toContain("data-baseline-option");
    expect(field).not.toContain(actual);
  };

  it("offers only resolved current answers strictly before the actual publication, not its later receipt", () => {
    const field = picker(ok(snapshot([failedAnswer, clean, later, simultaneous, wrong])));
    expect(field).toContain('data-baseline-status="ready"');
    const choices = field.match(/<input\b[^>]*data-baseline-option[^>]*>/g);
    expect(choices).toHaveLength(1);
    expect(choices![0]).toContain('type="checkbox"');
    expect(choices![0]).not.toContain(clean.answerId);
    expect(field).toContain(actual);
    expect(field).not.toContain(after);
    expect(field).not.toContain(publication);
  });

  it("does not offer any answer until a finding establishes a study", () => {
    const field = picker(ok(available), [], []);
    expect(field).toContain('data-baseline-status="select"');
    noOptions(field);
  });

  it.each([[], [wrong], [failedAnswer], [later], [simultaneous]].map((captures) => ({ captures })))(
    "distinguishes confirmed empty choices from unavailable evidence %#",
    ({ captures }) => {
      const field = picker(ok(snapshot(captures)));
      expect(field).toContain('data-baseline-status="empty"');
      noOptions(field);
    },
  );

  it.each([
    {
      name: "initial read",
      query: { ...failed, isError: false, isPending: true, isFetching: true },
      status: "loading",
    },
    { name: "cached refetch", query: { ...ok(available), isFetching: true }, status: "loading" },
    {
      name: "paused cached read",
      query: { ...ok(available), isPaused: true },
      status: "unavailable",
    },
    { name: "read error", query: failed, status: "unavailable" },
    { name: "failed refresh", query: { ...failed, data: available }, status: "unavailable" },
    { name: "missing report", query: ok({ ...available, reports: [] }), status: "unavailable" },
    {
      name: "incomplete history",
      query: ok({
        ...available,
        reports: [{ ...available.reports[0], coverageComplete: false, neverObserved: null }],
      }),
      status: "unavailable",
    },
  ])("withholds choices on $name", ({ query, status }) => {
    const field = picker(query);
    expect(field).toContain('data-baseline-status="' + status + '"');
    noOptions(field);
  });

  it("allows a stale pin to be cleared without silently selecting its replacement", () => {
    const field = picker(ok(available), [uuid(999)]);
    expect(field).toContain("data-clear-baselines");
    expect(field).not.toMatch(/<input\b[^>]*\bchecked/);
    expect(picker(ok(available), [clean.answerId])).not.toContain("data-clear-baselines");
  });

  it("shows a removed publication as unavailable even when the capture query is disabled", () => {
    const field = picker(
      { ...ok({}), data: undefined, isSuccess: false, isPending: true, isFetching: false },
      [clean.answerId],
      [ROW],
      true,
    );
    expect(field).toContain('data-baseline-status="unavailable"');
    noOptions(field);
  });
  it("withholds the picker if a clean record was omitted from the snapshot", () => {
    const field = picker(ok({ ...available, captures: [] }));
    expect(field).toContain('data-baseline-status="unavailable"');
    noOptions(field);
  });
});
