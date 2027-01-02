import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { lockedPanelDocument } from "./citation-panel-fixture";
import { readStudyPairsFn } from "./study-pairs.functions";
import { citationFindingSummarySchema, citationImprovementSummarySchema } from "./citation-record";

// Keep the real auth middleware, endpoint, storage adapters and comparison.
// Only the transport and framework registration are simulated.
type Middleware = (args: {
  next: (ctx: { context: unknown }) => Promise<unknown>;
}) => Promise<unknown>;
const h = vi.hoisted(() => ({
  request: vi.fn(),
  claims: vi.fn(),
  options: [] as unknown[],
  middleware: [] as unknown[][],
  rpc: vi.fn(),
}));
vi.mock("@tanstack/react-start/server", () => ({ getRequest: h.request }));
vi.mock("@supabase/supabase-js", () => ({
  createClient: () => ({ auth: { getClaims: h.claims }, rpc: h.rpc }),
}));
vi.mock("@tanstack/react-start", () => ({
  createMiddleware: () => ({ server: (handler: Middleware) => handler }),
  createServerFn: (options: unknown) => {
    h.options.push(options);
    let parse = (v: unknown) => v;
    let authenticate: Middleware;
    const builder = {
      middleware: (items: Middleware[]) => {
        h.middleware.push(items);
        authenticate = items[0];
        return builder;
      },
      inputValidator: (validate: typeof parse) => {
        parse = validate;
        return builder;
      },
      handler:
        (run: (v: unknown) => unknown) =>
        async ({ data }: { data: unknown }) =>
          authenticate({ next: async ({ context }) => run({ context, data: parse(data) }) }),
    };
    return builder;
  },
}));
const uuid = (n: number) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const owner = uuid(1);
const request = {
  expectedOwnerId: owner,
  projectId: "private-project",
  panelId: uuid(2),
  panelVersion: 2,
};
const panel = {
  ...lockedPanelDocument({
    userId: owner,
    ...request,
    version: request.panelVersion,
    kind: "discovery",
    client: { name: "Private fixture client", market: "Private fixture market" },
  }),
  approval: { approvedBy: owner, approvedAt: "2026-09-01T10:00:00Z" },
  questionLanguage: "en",
  questions: Array.from({ length: 10 }, (_, i) => ({
    id: "XX-D" + String(i + 1).padStart(2, "0"),
    promptId: uuid(100 + i),
    promptRevision: 1,
    text: "Private fixture question " + (i + 1),
    language: "en",
  })),
  rounds: 4,
  schedule: {
    timezone: "Europe/Stockholm",
    slots: [1, 2, 3, 4].map((round) => ({
      round,
      intendedAt: "2026-09-" + String(round * 7).padStart(2, "0") + "T07:00:00Z",
    })),
  },
};
const protocol = { panels: [panel], brandRuns: [], answers: [] };
const coverage = "read_citation_protocol";
const findings = "read_ai_citation_findings_v2";
const improvements = "read_ai_citation_improvements_v4";
const invoke = (data: unknown) =>
  (readStudyPairsFn as unknown as (args: unknown) => Promise<unknown>)({ data });
const unavailable = new Error("study_comparison_unavailable");
const storage = (overrides: Record<string, unknown> = {}) => {
  const values: Record<string, unknown> = {
    [coverage]: protocol,
    [findings]: { findings: [] },
    [improvements]: { improvements: [] },
    ...overrides,
  };
  h.rpc.mockImplementation(async (name: string) => {
    if (!Object.hasOwn(values, name)) throw Error("Unexpected RPC " + name);
    return { data: structuredClone(values[name]), error: null };
  });
};
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("SUPABASE_URL", "https://auth.example.invalid");
  vi.stubEnv("SUPABASE_PUBLISHABLE_KEY", "fixture-only");
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "fixture-only");
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("No transport")));
  h.request.mockReturnValue({
    headers: new Headers({ authorization: "Bearer fixture.session.token" }),
  });
  h.claims.mockResolvedValue({ data: { claims: { sub: owner } }, error: null });
  storage();
});
afterEach(() => {
  try {
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});

describe("private study-pairs endpoint", () => {
  it("uses the verified owner on every read and returns no prompt, project or reviewer details", async () => {
    expect(h.options).toEqual([{ method: "POST" }]);
    expect(h.middleware).toEqual([[requireSupabaseAuth]]);
    const result = await invoke(request);
    expect(h.claims).toHaveBeenCalledExactlyOnceWith("fixture.session.token");
    expect(result).toStrictEqual({
      panelId: request.panelId,
      panelVersion: request.panelVersion,
      report: {
        pairs: [],
        accounted: 0,
        eligibleAnswers: 0,
        verifiedChanges: 0,
        independentlyVerifiedChanges: 0,
        missing: panel.questions.map((q) => ({
          questionId: q.id,
          reason: "baseline_not_eligible",
        })),
      },
    });
    expect(h.rpc.mock.calls.map(([name]) => name).sort()).toEqual(
      [coverage, findings, improvements, coverage, findings, improvements].sort(),
    );
    for (const [, args] of h.rpc.mock.calls)
      expect(args).toStrictEqual({ p_user: owner, p_project: request.projectId });
  });

  it("does not read evidence without a session", async () => {
    h.request.mockReturnValueOnce({ headers: new Headers() });
    await expect(invoke(request)).rejects.toThrow(/^Unauthorized: No authorization/);
    expect(h.claims).not.toHaveBeenCalled();
    expect(h.rpc).not.toHaveBeenCalled();
  });

  it("refuses failed verification and a session with no subject", async () => {
    h.claims.mockResolvedValueOnce({ data: null, error: new Error("private claim failure") });
    await expect(invoke(request)).rejects.toThrow(/^Unauthorized: Invalid token$/);
    h.claims.mockResolvedValueOnce({ data: { claims: {} }, error: null });
    await expect(invoke(request)).rejects.toThrow(/^Unauthorized: No user ID/);
    expect(h.rpc).not.toHaveBeenCalled();
  });

  it("checks the session anew on a repeat request after a different owner signs in", async () => {
    await invoke(request);
    h.rpc.mockClear();
    h.claims.mockResolvedValueOnce({ data: { claims: { sub: uuid(3) } }, error: null });
    await expect(invoke(request)).rejects.toEqual(unavailable);
    expect(h.rpc).not.toHaveBeenCalled();
  });

  it("refuses another owner's panel even if the request matches the active session", async () => {
    h.claims.mockResolvedValueOnce({ data: { claims: { sub: uuid(3) } }, error: null });
    await expect(invoke({ ...request, expectedOwnerId: uuid(3) })).rejects.toEqual(unavailable);
    expect(h.rpc).toHaveBeenCalledExactlyOnceWith(coverage, {
      p_user: uuid(3),
      p_project: request.projectId,
    });
  });

  it.each(["finding actor", "reviewer", "improvement actor"])(
    "does not admit a foreign %s from a mixed result",
    async (kind) => {
      const row = {
        panelId: request.panelId,
        panelVersion: request.panelVersion,
        client: panel.client,
        id: uuid(4),
        version: 1,
        supersedesId: null,
        predecessorDeleted: false,
        createdAt: panel.approval.approvedAt,
        scopeEnforcedAt: panel.approval.approvedAt,
        actorId: kind === "reviewer" ? owner : uuid(3),
      };
      if (kind === "improvement actor") {
        const record = citationImprovementSummarySchema.parse({
          ...row,
          improvementId: uuid(5),
          verificationStatus: "unverified",
          evidenceStatus: "baseline_absent",
        });
        storage({ [improvements]: { improvements: [record] } });
      } else {
        const record = citationFindingSummarySchema.parse({
          ...row,
          findingId: uuid(5),
          reviewerId: kind === "reviewer" ? uuid(3) : owner,
          family: "citation_source",
          decision: "accepted",
          reviewStatus: "owner_only",
          sourceAvailable: true,
          accuracyStatus: "none",
        });
        storage({ [findings]: { findings: [record] } });
      }
      await expect(invoke(request)).rejects.toEqual(unavailable);
      expect(h.rpc.mock.calls.map(([name]) => name).sort()).toEqual(
        [coverage, findings, improvements].sort(),
      );
    },
  );

  it("rejects malformed or over-specified selectors before storage without echoing private input", async () => {
    for (const patch of [
      { ownerId: owner },
      { actorId: uuid(3) },
      { rawAnswer: "private answer" },
      { report: { pairs: [] } },
      { expectedOwnerId: undefined },
      { expectedOwnerId: "invalid" },
      { panelId: "invalid" },
      { projectId: "../private" },
      { projectId: "s".repeat(65) },
      { panelVersion: null },
      { panelVersion: "2" },
      { panelVersion: 1.5 },
      { panelVersion: 0 },
      { panelVersion: 1001 },
    ])
      await expect(invoke({ ...request, ...patch })).rejects.toEqual(unavailable);
    expect(h.rpc).not.toHaveBeenCalled();
  });

  it("never relays underlying exception text, database errors or malformed evidence", async () => {
    const message = "private content " + request.projectId + " " + owner;
    h.rpc.mockRejectedValueOnce(Error(message));
    await expect(invoke(request)).rejects.toEqual(unavailable);
    h.rpc.mockResolvedValueOnce({ data: null, error: { message } });
    await expect(invoke(request)).rejects.toEqual(unavailable);
    storage({ [findings]: { findings: [{ rawAnswer: message }] } });
    await expect(invoke(request)).rejects.toEqual(unavailable);
  });
});
