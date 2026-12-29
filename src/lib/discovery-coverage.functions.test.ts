import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { lockedPanelDocument } from "./citation-panel-fixture";
import { discoveryCoverage } from "./discovery-coverage";
import { readDiscoveryCoverageFn } from "./discovery-coverage.functions";

// Exercise the real authentication middleware, single-snapshot reader and
// resolver with synthetic request, claim verification and storage boundaries.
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
  createClient: () => ({ auth: { getClaims: h.claims } }),
}));
vi.mock("@/integrations/supabase/client.server", () => ({ supabaseAdmin: { rpc: h.rpc } }));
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
vi.mock("./discovery-coverage", async (original) => {
  const module = await original<typeof import("./discovery-coverage")>();
  return { ...module, discoveryCoverage: vi.fn(module.discoveryCoverage) };
});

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
const counts = {
  format: "discovery_coverage_counts_v1" as const,
  planned: 40 as const,
  observed: 0,
  erased: 0,
  knownErasedMinimum: 0,
  neverObserved: 40,
  coverageComplete: true,
  unassignedLiveAttempts: 0,
  excluded: 0,
  additionalLiveAttempts: 0,
  additionalErasedAttempts: 0,
  outcomes: { complete: 0, failed: 0, truncated: 0, missed: 0, protocol_deviant: 0 },
};
const invoke = (data: unknown) =>
  (readDiscoveryCoverageFn as unknown as (args: unknown) => Promise<unknown>)({ data });
const unavailable = new Error("discovery_coverage_unavailable");
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("SUPABASE_URL", "https://auth.example.invalid");
  vi.stubEnv("SUPABASE_PUBLISHABLE_KEY", "fixture-only");
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("No transport")));
  h.request.mockReturnValue({
    headers: new Headers({ authorization: "Bearer fixture.session.token" }),
  });
  h.claims.mockResolvedValue({ data: { claims: { sub: owner } }, error: null });
  h.rpc.mockResolvedValue({ error: null, data: protocol });
});
afterEach(() => {
  try {
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});

describe("private discovery coverage", () => {
  it("uses one authenticated POST and returns only the exact version's counts", async () => {
    expect(h.options).toEqual([{ method: "POST" }]);
    expect(h.middleware).toEqual([[requireSupabaseAuth]]);
    const result = await invoke(request);
    expect(h.claims).toHaveBeenCalledExactlyOnceWith("fixture.session.token");
    expect(h.rpc).toHaveBeenCalledExactlyOnceWith("read_citation_protocol", {
      p_user: owner,
      p_project: request.projectId,
    });
    expect(discoveryCoverage).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
      ownerId: owner,
      panelId: request.panelId,
      panelVersion: request.panelVersion,
    });
    expect(result).toStrictEqual(counts);
    expect(JSON.stringify(result)).not.toMatch(/private|00000000-|Stockholm|2026-/i);
  });

  it("keeps an erased attempt distinct from an unanswered slot without revealing its ID", async () => {
    const erased = {
      answerId: uuid(10),
      panelId: request.panelId,
      panelVersion: request.panelVersion,
      brandRunId: null,
      questionId: panel.questions[0].id,
      round: 1,
    };
    h.rpc.mockResolvedValueOnce({ error: null, data: { ...protocol, tombstones: [erased] } });
    expect(await invoke(request)).toStrictEqual({
      ...counts,
      erased: 1,
      knownErasedMinimum: 1,
      neverObserved: 39,
    });
  });

  it("does not assert precise missing counts when the erasure history is incomplete", async () => {
    h.rpc.mockResolvedValueOnce({
      error: null,
      data: {
        ...protocol,
        erasureByVersion: [
          {
            panelId: request.panelId,
            panelVersion: request.panelVersion,
            gridRows: 2,
            duplicateRows: 1,
            excludedRows: 0,
          },
        ],
      },
    });
    expect(await invoke(request)).toStrictEqual({
      ...counts,
      erased: null,
      neverObserved: null,
      additionalErasedAttempts: 1,
      coverageComplete: false,
    });
  });

  it("refuses switched and missing sessions before storage", async () => {
    h.claims.mockResolvedValueOnce({ data: { claims: { sub: uuid(9) } }, error: null });
    await expect(invoke(request)).rejects.toEqual(unavailable);
    h.claims.mockResolvedValueOnce({ data: null, error: new Error("private claim error") });
    await expect(invoke(request)).rejects.toThrow("Unauthorized: Invalid token");
    h.claims.mockResolvedValueOnce({ data: { claims: {} }, error: null });
    await expect(invoke(request)).rejects.toThrow("Unauthorized: No user ID");
    h.request.mockReturnValueOnce({ headers: new Headers() });
    await expect(invoke(request)).rejects.toThrow("Unauthorized: No authorization");
    expect(h.rpc).not.toHaveBeenCalled();
  });

  it("rejects untrusted authority, selection extras and invalid bounds without echoing input", async () => {
    for (const patch of [
      { ownerId: uuid(3) },
      { rawAnswer: "private answer" },
      { "private-secret": true },
      { expectedOwnerId: "invalid" },
      { projectId: "../private" },
      { projectId: "a".repeat(65) },
      { panelId: "invalid" },
      { panelVersion: undefined },
      { panelVersion: "2" },
      { panelVersion: 1.5 },
      { panelVersion: 0 },
      { panelVersion: 1001 },
    ])
      await expect(invoke({ ...request, ...patch })).rejects.toEqual(unavailable);
    expect(h.rpc).not.toHaveBeenCalled();
    expect(discoveryCoverage).not.toHaveBeenCalled();
  });

  it("does not substitute a different panel, version or approving owner", async () => {
    await expect(invoke({ ...request, panelId: uuid(8) })).rejects.toEqual(unavailable);
    await expect(invoke({ ...request, panelVersion: 1 })).rejects.toEqual(unavailable);
    await expect(invoke({ ...request, panelVersion: 3 })).rejects.toEqual(unavailable);
    const foreign = { ...panel, approval: { ...panel.approval, approvedBy: uuid(9) } };
    h.rpc.mockResolvedValueOnce({ error: null, data: { ...protocol, panels: [foreign] } });
    await expect(invoke(request)).rejects.toEqual(unavailable);
    expect(h.rpc).toHaveBeenCalledTimes(4);
  });

  it("does not convert incomplete or malformed source data into forty missing answers", async () => {
    for (const data of [
      null,
      { ...protocol, answers: undefined },
      { ...protocol, answers: [{ rawAnswer: "private answer" }] },
      { ...protocol, panels: [] },
      { ...protocol, panels: [panel, panel] },
      { ...protocol, panels: [{ ...panel, status: "draft", approval: null }] },
    ]) {
      h.rpc.mockResolvedValueOnce({ error: null, data });
      await expect(invoke(request)).rejects.toEqual(unavailable);
    }
  });

  it("returns a generic failure on a storage exception and never retries", async () => {
    h.rpc.mockRejectedValueOnce(new Error("private error " + owner));
    await expect(invoke(request)).rejects.toEqual(unavailable);
    expect(h.rpc).toHaveBeenCalledOnce();
    expect(discoveryCoverage).not.toHaveBeenCalled();
  });

  it("validates the final counts and rejects extra metadata and nested leaks", async () => {
    for (const invalid of [
      { ...counts, observed: -1 },
      { ...counts, ownerId: owner, panel },
      { ...counts, outcomes: { ...counts.outcomes, rawAnswer: "private" } },
    ]) {
      vi.mocked(discoveryCoverage).mockReturnValueOnce(invalid);
      await expect(invoke(request)).rejects.toEqual(unavailable);
    }
  });
});
