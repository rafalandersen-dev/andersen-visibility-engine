import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import {
  linkPublicationObservationFn,
  readPublicationEvidenceFn,
  readPublicationSnapshotFn,
} from "./publication-evidence.functions";
import { observationImportHash, type PublicationEvidence } from "./publication-evidence";
import type { GscImport } from "./types";

// Exercise the validators, real authentication middleware, server readers and
// import selection. Requests, token verification and persistence stay synthetic.
type Middleware = (args: {
  next: (input: { context: { userId: string } }) => Promise<unknown>;
}) => Promise<unknown>;
const h = vi.hoisted(() => ({
  middleware: [] as unknown[],
  claims: vi.fn(),
  rpc: vi.fn(),
  workspace: vi.fn(),
  overrideUser: undefined as string | undefined,
}));
vi.mock("@tanstack/react-start/server", () => ({
  getRequest: () => ({ headers: new Headers({ authorization: "Bearer fixture.test.token" }) }),
}));
vi.mock("@supabase/supabase-js", () => ({
  createClient: () => ({ auth: { getClaims: h.claims } }),
}));
vi.mock("@/integrations/supabase/client.server", () => ({ supabaseAdmin: { rpc: h.rpc } }));
vi.mock("./workspace.server", () => ({ readWorkspaceRow: h.workspace }));
vi.mock("@tanstack/react-start", () => ({
  createMiddleware: () => ({ server: (handler: Middleware) => handler }),
  createServerFn: (options: unknown) => ({
    middleware: (layers: Middleware[]) => {
      h.middleware.push([options, layers]);
      return {
        validator: (parse: (input: unknown) => unknown) => ({
          handler:
            (run: (input: unknown) => unknown) =>
            async ({ data }: { data: unknown }) =>
              layers[0]({
                next: async ({ context }) =>
                  run({
                    context: { ...context, userId: h.overrideUser ?? context.userId },
                    data: parse(data),
                  }),
              }),
        }),
      };
    },
  }),
}));

const owner = "00000000-0000-4000-8000-000000000001";
const other = "00000000-0000-4000-8000-000000000002";
const id = "00000000-0000-4000-8000-000000000003";
const projectId = "proj_a";
const scope = { expectedOwnerId: owner, projectId };
const claims = { sub: owner, role: "authenticated", is_anonymous: false };
const publication: PublicationEvidence = {
  id,
  title: "Fixture",
  assetId: "asset",
  versionHash: "a".repeat(64),
  startedAt: "2026-08-15T11:59:00Z",
  finishedAt: "2026-08-15T12:01:00Z",
  outcome: "published",
  outcomeData: {
    publishedAt: "2026-08-15T12:00:00Z",
    liveUrl: "https://example.com/article",
    verification: "connector_response_only",
    externalId: "1",
  },
  action: null,
  stages: [],
  otherPublicationAttemptsAt: [],
  sourceCount: 0,
  knowledgeCount: 0,
  observations: [],
};
const saved: GscImport = {
  id: "gsc",
  integrityVersion: 2,
  source: "api",
  selectedSiteUrl: "sc-domain:example.com",
  importedAt: "2026-09-01T00:00:00Z",
  importType: "pages",
  dateRange: { start: "2026-08-16", end: "2026-08-22" },
  rows: [
    {
      type: "page",
      page: "https://example.com/article",
      clicks: 2,
      impressions: 50,
      ctr: 4,
      position: 7,
    },
  ],
  summary: { totalClicks: 2, totalImpressions: 50, averageCtr: 4, averagePosition: 7, rowCount: 1 },
};
const project = { id: projectId, gscLite: { imports: [saved] } };
const selector = { id, importId: saved.id };
const selection = { ...selector, expectedImportHash: await observationImportHash(saved) };
const link = { ...scope, ...selection };
const invoke = (fn: unknown, data: unknown) =>
  (fn as (input: { data: unknown }) => Promise<unknown>)({ data });
const reply = (data: unknown) => ({ data, error: null });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-09-10T00:00:00Z"));
  vi.stubEnv("SUPABASE_URL", "https://auth.example.invalid");
  vi.stubEnv("SUPABASE_PUBLISHABLE_KEY", "fixture");
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(Error("unexpected transport")));
  h.overrideUser = undefined;
  h.claims.mockReset().mockResolvedValue(reply({ claims }));
  h.workspace.mockReset().mockResolvedValue({ data: { projects: [project] } });
  h.rpc.mockReset().mockResolvedValue(reply({ items: [publication], total: 4 }));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("uses the real authentication middleware for each POST", () => {
  expect(h.middleware).toEqual(Array(3).fill([{ method: "POST" }, [requireSupabaseAuth]]));
});

describe.each([
  { name: "evidence", fn: readPublicationEvidenceFn, fields: { page: 0 } },
  { name: "snapshot", fn: readPublicationSnapshotFn, fields: { id } },
  { name: "link", fn: linkPublicationObservationFn, fields: selection },
])("$name owner binding", ({ fn, fields }) => {
  const data = { ...scope, ...fields };
  afterEach(() => {
    expect(h.rpc).not.toHaveBeenCalled();
    expect(h.workspace).not.toHaveBeenCalled();
  });

  it("requires the expected owner's UUID and rejects supplied storage scope", async () => {
    await expect(invoke(fn, { projectId, ...fields })).rejects.toThrow();
    await expect(invoke(fn, { ...data, expectedOwnerId: "invalid" })).rejects.toThrow();
    await expect(invoke(fn, { ...data, ownerId: owner })).rejects.toThrow();
  });

  it("blocks a stale owner after sign-in changes and mismatched token subjects", async () => {
    await expect(invoke(fn, { ...data, expectedOwnerId: other })).rejects.toThrow(
      "evidence_owner_changed",
    );
    h.overrideUser = other;
    await expect(invoke(fn, { ...data, expectedOwnerId: other })).rejects.toThrow(
      "evidence_owner_changed",
    );
  });

  it("blocks anonymous sessions, other roles and rejected tokens", async () => {
    for (const change of [{ is_anonymous: true }, { role: "anon" }, { role: "service_role" }]) {
      h.claims.mockResolvedValueOnce(reply({ claims: { ...claims, ...change } }));
      await expect(invoke(fn, data)).rejects.toThrow("evidence_owner_changed");
    }
    h.claims.mockResolvedValueOnce({ error: true, data: null });
    await expect(invoke(fn, data)).rejects.toThrow("Unauthorized");
  });
});

it("preserves the validated page and snapshot IDs under the signed-in owner", async () => {
  await invoke(readPublicationEvidenceFn, { ...scope, page: 19 });
  h.rpc.mockResolvedValueOnce(reply({ markdown: "Sample" }));
  await expect(invoke(readPublicationSnapshotFn, { ...scope, id })).resolves.toMatchObject({
    markdown: "Sample",
  });
  expect(h.rpc.mock.calls).toEqual([
    ["read_publication_evidence", { p_user: owner, p_project: projectId, p_page: 19, p_id: null }],
    ["read_publication_snapshot", { p_user: owner, p_project: projectId, p_id: id }],
  ]);
});

it("rejects invalid selectors before any read", async () => {
  await expect(invoke(readPublicationEvidenceFn, { ...scope, page: 20 })).rejects.toThrow();
  await expect(invoke(readPublicationSnapshotFn, { ...scope, id: "bad" })).rejects.toThrow();
  await expect(invoke(linkPublicationObservationFn, { ...link, importId: "  " })).rejects.toThrow();
  expect(h.rpc).not.toHaveBeenCalled();
  expect(h.workspace).not.toHaveBeenCalled();
});

it("requires a lowercase SHA-256 import digest before any read", async () => {
  expect(selection.expectedImportHash).toMatch(/^[a-f0-9]{64}$/);
  await expect(invoke(linkPublicationObservationFn, { ...scope, ...selector })).rejects.toThrow();
  for (const expectedImportHash of [
    null,
    "",
    "f".repeat(63),
    "a".repeat(65),
    "A".repeat(64),
    "z".repeat(64),
  ]) {
    await expect(
      invoke(linkPublicationObservationFn, { ...link, expectedImportHash }),
    ).rejects.toThrow();
  }
  expect(h.rpc).not.toHaveBeenCalled();
  expect(h.workspace).not.toHaveBeenCalled();
});

it("accepts a rehydrated import with reordered object keys and unrelated project edits", async () => {
  const reverseKeys = <T extends object>(row: T) =>
    Object.fromEntries(Object.entries(row).reverse()) as T;
  const rehydrated = reverseKeys({
    ...saved,
    rows: saved.rows.map(reverseKeys),
    summary: reverseKeys(saved.summary),
  });
  expect(JSON.stringify(rehydrated)).not.toBe(JSON.stringify(saved));
  expect(await observationImportHash(rehydrated)).toBe(selection.expectedImportHash);
  const updated = { id: projectId, name: "New name", gscLite: { imports: [rehydrated] } };
  h.workspace.mockResolvedValueOnce({ data: { projects: [updated] } });
  h.rpc
    .mockResolvedValueOnce(reply({ items: [publication], total: 1 }))
    .mockResolvedValueOnce(reply(true));
  await expect(invoke(linkPublicationObservationFn, link)).resolves.toMatchObject({
    relation: "later",
  });
  expect(h.rpc).toHaveBeenLastCalledWith(
    "link_publication_observation",
    expect.objectContaining({ p_import: rehydrated, p_project: projectId, p_user: owner }),
  );
});

it("rejects a same-ID replacement before any link even when another project retains the original", async () => {
  for (const changed of [
    { ...saved, rows: [{ ...saved.rows[0], position: 11 }] },
    { ...saved, summary: { ...saved.summary, averagePosition: 11 } },
    { ...saved, importedAt: "2026-09-02T00:00:00Z" },
  ]) {
    expect(await observationImportHash(changed)).not.toBe(selection.expectedImportHash);
    const updated = { ...project, gscLite: { imports: [changed] } };
    h.workspace.mockResolvedValueOnce({
      data: { projects: [{ ...project, id: "other" }, updated] },
    });
    await expect(invoke(linkPublicationObservationFn, link)).rejects.toThrow();
  }
  expect(h.workspace).toHaveBeenCalledTimes(3);
  expect(h.rpc.mock.calls.map(([name]) => name)).toEqual(
    Array(3).fill("read_publication_evidence"),
  );
});

it("links exactly one saved import in the selected project even when IDs repeat elsewhere", async () => {
  h.workspace.mockResolvedValueOnce({ data: { projects: [{ ...project, id: "other" }, project] } });
  h.rpc
    .mockResolvedValueOnce(reply({ items: [publication], total: 4 }))
    .mockResolvedValueOnce(reply(true));
  const observation = await invoke(linkPublicationObservationFn, link);
  expect(observation).toMatchObject({ relation: "later", metrics: { clicks: 2 } });
  expect(h.workspace).toHaveBeenCalledWith(owner);
  expect(h.rpc.mock.calls).toEqual([
    ["read_publication_evidence", { p_user: owner, p_project: projectId, p_page: 0, p_id: id }],
    [
      "link_publication_observation",
      {
        p_user: owner,
        p_project: projectId,
        p_id: id,
        p_import: saved,
        p_observation: observation,
      },
    ],
  ]);
});

it("never chooses the first missing, duplicate or mismatched publication", async () => {
  for (const items of [[], [publication, publication], [{ ...publication, id: other }]]) {
    h.rpc.mockResolvedValueOnce(reply({ items, total: 4 }));
    await expect(invoke(linkPublicationObservationFn, link)).rejects.toThrow(
      "publication_evidence_missing",
    );
  }
  expect(h.workspace).not.toHaveBeenCalled();
  expect(h.rpc.mock.calls.map(([name]) => name)).toEqual(
    Array(3).fill("read_publication_evidence"),
  );
});

it("never links missing or ambiguous project and import IDs, including identical duplicates", async () => {
  const conflicting = { ...saved, importedAt: "2026-09-02T00:00:00Z" };
  const cases = [
    [],
    [{ ...project, id: "other" }],
    [project, project],
    [{ ...project, gscLite: { imports: [] } }],
    [{ ...project, gscLite: { imports: [saved, saved] } }],
    [{ ...project, gscLite: { imports: [saved, conflicting] } }],
    [{ ...project, gscLite: { imports: [conflicting, saved] } }],
  ];
  for (const projects of cases) {
    h.workspace.mockResolvedValueOnce({ data: { projects } });
    await expect(invoke(linkPublicationObservationFn, link)).rejects.toThrow(
      "observation_import_missing",
    );
  }
  expect(h.rpc.mock.calls.map(([name]) => name)).toEqual(
    Array(cases.length).fill("read_publication_evidence"),
  );
});
