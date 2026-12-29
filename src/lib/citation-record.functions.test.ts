import { describe, expect, it, vi } from "vitest";
import { findingSchema, isCompetitorOnlyCitationGap } from "./citation-finding";
import { citationFindingStageSchema } from "./citation-record";
const h = vi.hoisted(() => ({
  auth: Symbol("auth"),
  registered: [] as unknown[][],
  readF: vi.fn(),
  answers: vi.fn().mockResolvedValue({
    answers: [
      {
        id: "10000000-0000-4000-8000-000000000001",
        input: { status: "complete", citationsComplete: true },
      },
    ],
  }),
  saveF: vi.fn(),
  getF: vi.fn(),
  removeF: vi.fn(),
  readI: vi.fn(),
  saveI: vi.fn(),
  confirm: vi.fn().mockResolvedValue(undefined),
  getI: vi.fn(),
  removeI: vi.fn(),
}));
vi.mock("@/integrations/supabase/auth-middleware", () => ({ requireSupabaseAuth: h.auth }));
vi.mock("@tanstack/react-start", () => ({
  createServerFn: () => {
    let parse = (v: unknown) => v;
    const b = {
      middleware: (items: unknown[]) => {
        h.registered.push(items);
        return b;
      },
      inputValidator: (fn: typeof parse) => {
        parse = fn;
        return b;
      },
      handler: (fn: (args: unknown) => unknown) => (args: { data: unknown; context: unknown }) =>
        fn({ ...args, data: parse(args.data) }),
    };
    return b;
  },
}));
vi.mock("./answer-evidence.server", () => ({ readAnswerEvidence: h.answers }));
vi.mock("./study-baselines.server", () => ({ confirmStudyBaselines: h.confirm }));
vi.mock("./citation-record.server", () => ({
  readCitationFindings: h.readF,
  saveCitationFinding: h.saveF,
  getCitationFinding: h.getF,
  removeCitationFinding: h.removeF,
  readCitationImprovements: h.readI,
  saveCitationImprovement: h.saveI,
  getCitationImprovement: h.getI,
  removeCitationImprovement: h.removeI,
}));
import {
  getCitationFindingFn,
  getCitationImprovementFn,
  readCitationFindingsFn,
  readCitationImprovementsFn,
  removeCitationFindingFn,
  removeCitationImprovementFn,
  saveCitationFindingFn,
  saveCitationImprovementFn,
} from "./citation-record.functions";
const owner = "00000000-0000-4000-8000-000000000001",
  other = "00000000-0000-4000-8000-000000000002";
const answer = "10000000-0000-4000-8000-000000000001";
const scope = { expectedOwnerId: owner, projectId: "p" };
const panelScope = {
  panelId: "40000000-0000-4000-8000-000000000001",
  panelVersion: 1,
  client: { name: "Acme", market: "US" },
};
const finding = {
  findingId: "60000000-0000-4000-8000-000000000001",
  family: "citation_source",
  evidence: [{ kind: "answer", id: answer }],
  entityMatch: "confirmed",
  capture: { answerComplete: true, citationsComplete: true },
  observation: "The answer cites a competitor but not this business.",
  hypothesis: null,
  competitorCited: true,
  ownCited: false,
  recommendation: null,
  support: [],
  accuracy: [],
  priority: { harm: "low", relevance: "low", fixability: "low" },
  decision: "accepted",
  review: { reviewer: owner, reviewedAt: "2026-09-19T12:00:00Z" },
  secondReview: null,
  linkedTaskId: null,
};
const improvement = {
  improvementId: "70000000-0000-4000-8000-000000000001",
  findingIds: [finding.findingId],
  taskId: "50000000-0000-4000-8000-000000000001",
  change: {
    description: "Added a service page.",
    approvedVersion: "v1",
    approvedBy: owner,
    approvedAt: "2026-09-19T12:00:00Z",
  },
  destination: { kind: "public_url", reference: "https://example.com/services" },
  baselineCaptureIds: [answer],
  verification: {
    method: "publication_receipt",
    receipt: "r",
    verifiedAt: "2026-09-19T18:00:00Z",
    reviewer: owner,
  },
};
const call = (fn: unknown, data: unknown) =>
  (fn as (v: unknown) => Promise<unknown>)({ data, context: { userId: owner } });
describe("study baseline checks on improvement saves", () => {
  const target = { ownerId: owner, projectId: "study-test" };
  const reviewed = Object.freeze({
    ...panelScope,
    client: Object.freeze({ ...panelScope.client, name: "  Acme  " }),
  });
  const rows = Object.freeze([
    "60000000-0000-4000-8000-0000000000bb",
    "60000000-0000-4000-8000-0000000000aa",
  ]);
  const request = Object.freeze({
    expectedOwnerId: owner,
    projectId: target.projectId,
    scope: reviewed,
    improvement: {
      ...improvement,
      findingIds: [finding.findingId, "60000000-0000-4000-8000-000000000002"],
    },
    binding: {
      publicationId: "80000000-0000-4000-8000-000000000001",
      assetId: "test-asset",
      versionHash: "a".repeat(64),
      ownerInspection: null,
    },
    changeBinding: null,
    expectedVersion: 0,
    expectedHeadId: null,
    expectedFindingRowIds: rows,
  });

  it("rejects account switches and invalid records before checking baselines or saving", async () => {
    const checks = h.confirm.mock.calls.length,
      writes = h.saveI.mock.calls.length;
    await expect(
      call(saveCitationImprovementFn, { ...request, expectedOwnerId: other }),
    ).rejects.toThrow("evidence_owner_changed");
    expect(() => call(saveCitationImprovementFn, { ...request, expectedVersion: 1 })).toThrow();
    expect(() =>
      call(saveCitationImprovementFn, {
        ...request,
        improvement: { ...request.improvement, baselineCaptureIds: [] },
      }),
    ).toThrow();
    expect(h.confirm).toHaveBeenCalledTimes(checks);
    expect(h.saveI).toHaveBeenCalledTimes(writes);
  });

  it("rechecks the same reviewed action on retry and saves exactly the input that passed", async () => {
    for (let attempt = 0; attempt < 2; attempt++) {
      const checks = h.confirm.mock.calls.length,
        writes = h.saveI.mock.calls.length;
      await call(saveCitationImprovementFn, request);
      expect(h.confirm).toHaveBeenCalledTimes(checks + 1);
      expect(h.saveI).toHaveBeenCalledTimes(writes + 1);
      expect(h.confirm.mock.invocationCallOrder[checks]).toBeLessThan(
        h.saveI.mock.invocationCallOrder[writes],
      );
      const checked = h.confirm.mock.calls[checks];
      expect(checked).toStrictEqual([
        target,
        {
          scope: panelScope,
          improvement: request.improvement,
          binding: request.binding,
          changeBinding: null,
          expectedVersion: 0,
          expectedHeadId: null,
          expectedFindingRowIds: rows,
        },
      ]);
      expect(h.saveI.mock.calls[writes]).toStrictEqual(checked);
      expect(h.saveI.mock.calls[writes][1]).toBe(checked[1]);
    }
  });

  it("waits for the baseline decision and never saves a rejected edit", async () => {
    const checks = h.confirm.mock.calls.length,
      writes = h.saveI.mock.calls.length;
    let refuse!: (error: Error) => void;
    h.confirm.mockReturnValueOnce(
      new Promise<void>((_, reject) => {
        refuse = reject;
      }),
    );
    const edit = {
      ...request,
      expectedVersion: 2,
      expectedHeadId: "70000000-0000-4000-8000-0000000000aa",
    };
    const pending = call(saveCitationImprovementFn, edit);
    await vi.waitFor(() => expect(h.confirm).toHaveBeenCalledTimes(checks + 1));
    expect(h.confirm).toHaveBeenLastCalledWith(
      target,
      expect.objectContaining({
        scope: panelScope,
        expectedVersion: edit.expectedVersion,
        expectedHeadId: edit.expectedHeadId,
        expectedFindingRowIds: rows,
      }),
    );
    expect(h.saveI).toHaveBeenCalledTimes(writes);
    const rejected = expect(pending).rejects.toThrow("citation_improvement_baseline_unresolved");
    refuse(Error("citation_improvement_baseline_unresolved"));
    await rejected;
    expect(h.saveI).toHaveBeenCalledTimes(writes);
  });

  it("also passes an unverified draft through the guard with normalized missing head fields", async () => {
    const draft = { ...improvement, baselineCaptureIds: [], verification: null };
    const checks = h.confirm.mock.calls.length,
      writes = h.saveI.mock.calls.length;
    await call(saveCitationImprovementFn, { ...scope, scope: panelScope, improvement: draft });
    expect(h.confirm).toHaveBeenCalledTimes(checks + 1);
    expect(h.confirm).toHaveBeenLastCalledWith(
      { ownerId: owner, projectId: "p" },
      {
        scope: panelScope,
        improvement: draft,
        expectedVersion: null,
        expectedHeadId: null,
        expectedFindingRowIds: null,
      },
    );
    expect(h.saveI).toHaveBeenCalledTimes(writes + 1);
    expect(h.saveI.mock.calls[writes][1]).toBe(h.confirm.mock.calls[checks][1]);
  });
});

describe("citation record endpoint authentication", () => {
  it("requires auth on all eight endpoints", () => {
    expect(h.registered).toHaveLength(8);
    for (const registration of h.registered) expect(registration).toEqual([h.auth]);
  });
  it.each([
    ["truncated", true],
    ["failed", false],
    ["complete", false],
  ] as const)(
    "refuses a stronger capture claim than %s with citations %s",
    async (status, citationsComplete) => {
      h.answers.mockResolvedValueOnce({
        answers: [{ id: answer, input: { status, citationsComplete } }],
      });
      const before = h.saveF.mock.calls.length;
      await expect(
        call(saveCitationFindingFn, { ...scope, scope: panelScope, finding }),
      ).rejects.toThrow("citation_record_unavailable");
      expect(h.answers).toHaveBeenLastCalledWith({ ownerId: owner, projectId: "p" });
      expect(h.saveF).toHaveBeenCalledTimes(before);
    },
  );
  it("checks every cited answer and fails closed if one is missing or belongs to another project", async () => {
    const before = h.saveF.mock.calls.length;
    const evidence = [...finding.evidence, { kind: "answer", id: other }];
    await expect(
      call(saveCitationFindingFn, {
        ...scope,
        scope: panelScope,
        finding: { ...finding, evidence },
      }),
    ).rejects.toThrow("citation_record_unavailable");
    expect(h.saveF).toHaveBeenCalledTimes(before);
  });
  it("lets a reviewer explicitly limit an incomplete observation without upgrading it", async () => {
    const capture = { answerComplete: false, citationsComplete: false };
    const limited = { ...finding, capture, decision: "needs_second_review", ownCited: null };
    h.answers.mockResolvedValueOnce({
      answers: [{ id: answer, input: { status: "truncated", citationsComplete: false } }],
    });
    await call(saveCitationFindingFn, { ...scope, scope: panelScope, finding: limited });
    expect(h.saveF).toHaveBeenLastCalledWith(
      { ownerId: owner, projectId: "p" },
      expect.objectContaining({ finding: limited }),
    );
  });
  it("preserves historical source notes without treating them as answer-level gaps", async () => {
    const source = { ...finding, evidence: [{ kind: "source", id: other }] };
    const prior = findingSchema.parse(source);
    expect(isCompetitorOnlyCitationGap(prior)).toBe(false);
    expect(() =>
      call(saveCitationFindingFn, { ...scope, scope: panelScope, finding: source }),
    ).toThrow();
    const note = {
      ...source,
      capture: { answerComplete: false, citationsComplete: false },
      ownCited: null,
      competitorCited: null,
    };
    const reads = h.answers.mock.calls.length;
    await call(saveCitationFindingFn, { ...scope, scope: panelScope, finding: note });
    expect(h.answers).toHaveBeenCalledTimes(reads);
    expect(h.saveF).toHaveBeenLastCalledWith(
      { ownerId: owner, projectId: "p" },
      expect.objectContaining({ finding: note }),
    );
  });
  it.each([
    [true, false],
    [false, true],
    [true, true],
  ])("requires a real answer for completeness (%s, %s)", (answerComplete, citationsComplete) => {
    const source = {
      ...finding,
      evidence: [{ kind: "source", id: other }],
      capture: { answerComplete, citationsComplete },
      ownCited: null,
      competitorCited: null,
    };
    expect(
      citationFindingStageSchema.safeParse({ scope: panelScope, finding: source }).success,
    ).toBe(false);
  });
  it.each([
    [true, false],
    [false, true],
    [false, false],
  ])(
    "requires full capture for competitor absence (%s, %s)",
    (answerComplete, citationsComplete) => {
      const absence = {
        ...finding,
        capture: { answerComplete, citationsComplete },
        ownCited: null,
        competitorCited: false,
      };
      expect(findingSchema.safeParse(absence).success).toBe(true);
      expect(
        citationFindingStageSchema.safeParse({ scope: panelScope, finding: absence }).success,
      ).toBe(false);
      expect(() =>
        call(saveCitationFindingFn, { ...scope, scope: panelScope, finding: absence }),
      ).toThrow();
      expect(
        citationFindingStageSchema.safeParse({
          scope: panelScope,
          finding: { ...absence, competitorCited: true },
        }).success,
      ).toBe(true);
    },
  );
  it("binds reads and saves to the authenticated owner and refuses a mismatched owner", async () => {
    await call(readCitationFindingsFn, scope);
    expect(h.readF).toHaveBeenLastCalledWith({ ownerId: owner, projectId: "p" });
    await call(saveCitationFindingFn, { ...scope, scope: panelScope, finding });
    expect(h.saveF).toHaveBeenLastCalledWith(
      { ownerId: owner, projectId: "p" },
      { scope: panelScope, finding, expectedVersion: null, expectedHeadId: null },
    );
    // The inspected head ROW (version + immutable row id) travels with the edit (expected-head conflict guard).
    const head = "60000000-0000-4000-8000-0000000000aa";
    await call(saveCitationFindingFn, {
      ...scope,
      scope: panelScope,
      finding,
      expectedVersion: 2,
      expectedHeadId: head,
    });
    expect(h.saveF).toHaveBeenLastCalledWith(
      { ownerId: owner, projectId: "p" },
      { scope: panelScope, finding, expectedVersion: 2, expectedHeadId: head },
    );
    expect(() =>
      call(saveCitationFindingFn, { ...scope, scope: panelScope, finding, expectedVersion: -1 }),
    ).toThrow();
    // A version without its row id (or a row id without a version) is refused at the boundary: the numeric
    // version alone is not an ABA-proof token.
    expect(() =>
      call(saveCitationFindingFn, { ...scope, scope: panelScope, finding, expectedVersion: 2 }),
    ).toThrow();
    expect(() =>
      call(saveCitationFindingFn, {
        ...scope,
        scope: panelScope,
        finding,
        expectedVersion: 0,
        expectedHeadId: head,
      }),
    ).toThrow();
    await call(saveCitationImprovementFn, { ...scope, scope: panelScope, improvement });
    expect(h.saveI).toHaveBeenLastCalledWith(
      { ownerId: owner, projectId: "p" },
      {
        scope: panelScope,
        improvement,
        expectedVersion: null,
        expectedHeadId: null,
        expectedFindingRowIds: null,
      },
    );
    // Improvement edits carry the inspected head ROW too (candidate v3 guard), with the same pairing rule and a
    // store-minted (non-UUID) Plan task id accepted by the repaired taskId contract.
    await call(saveCitationImprovementFn, {
      ...scope,
      scope: panelScope,
      improvement: { ...improvement, taskId: "k3j9x2ab" },
      binding: null,
      expectedVersion: 3,
      expectedHeadId: head,
      expectedFindingRowIds: [head],
    });
    expect(h.saveI).toHaveBeenLastCalledWith(
      { ownerId: owner, projectId: "p" },
      {
        scope: panelScope,
        improvement: { ...improvement, taskId: "k3j9x2ab" },
        binding: null,
        expectedVersion: 3,
        expectedHeadId: head,
        expectedFindingRowIds: [head],
      },
    );
    expect(() =>
      call(saveCitationImprovementFn, {
        ...scope,
        scope: panelScope,
        improvement,
        expectedVersion: 3,
      }),
    ).toThrow();
    expect(() =>
      call(saveCitationImprovementFn, {
        ...scope,
        scope: panelScope,
        improvement: { ...improvement, taskId: "not a task id" },
      }),
    ).toThrow();
    const foreign = { ...scope, expectedOwnerId: other };
    for (const [fn, data] of [
      [readCitationFindingsFn, foreign],
      [saveCitationFindingFn, { ...foreign, scope: panelScope, finding }],
      [getCitationFindingFn, { ...foreign, id: owner }],
      [removeCitationFindingFn, { ...foreign, id: owner }],
      [readCitationImprovementsFn, foreign],
      [saveCitationImprovementFn, { ...foreign, scope: panelScope, improvement }],
      [getCitationImprovementFn, { ...foreign, id: owner }],
      [removeCitationImprovementFn, { ...foreign, id: owner }],
    ] as const)
      await expect(call(fn, data)).rejects.toThrow("owner_changed");
  });
  it("refuses caller-supplied owners, malformed ids and off-contract records at the boundary", async () => {
    for (const data of [
      { ...scope, ownerId: other },
      { ...scope, projectId: "../p" },
    ])
      expect(() => call(readCitationFindingsFn, data)).toThrow();
    // A forged server-only extra key is refused by the strict finding schema.
    expect(() =>
      call(saveCitationFindingFn, {
        ...scope,
        scope: panelScope,
        finding: { ...finding, actorId: owner },
      }),
    ).toThrow();
    // An accepted finding needs a confirmed entity (schema superRefine).
    expect(() =>
      call(saveCitationFindingFn, {
        ...scope,
        scope: panelScope,
        finding: { ...finding, entityMatch: "ambiguous" },
      }),
    ).toThrow();
    // An improvement must reference at least one finding.
    expect(() =>
      call(saveCitationImprovementFn, {
        ...scope,
        scope: panelScope,
        improvement: { ...improvement, findingIds: [] },
      }),
    ).toThrow();
    // A verified improvement needs the baseline captures it improves on (schema superRefine).
    expect(() =>
      call(saveCitationImprovementFn, {
        ...scope,
        scope: panelScope,
        improvement: { ...improvement, baselineCaptureIds: [] },
      }),
    ).toThrow();
    expect(() => call(getCitationFindingFn, { ...scope, id: "not-a-uuid" })).toThrow();
    expect(() => call(removeCitationImprovementFn, { ...scope, id: "not-a-uuid" })).toThrow();
  });
  it("guards account switches on deletion without touching storage", async () => {
    await expect(
      call(removeCitationFindingFn, { ...scope, expectedOwnerId: other, id: owner }),
    ).rejects.toThrow("owner_changed");
    expect(h.removeF).not.toHaveBeenCalled();
  });
});
