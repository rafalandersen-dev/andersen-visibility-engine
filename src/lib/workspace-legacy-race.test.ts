import { beforeEach, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ read: vi.fn(), rpc: vi.fn() }));
vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: {
    rpc: h.rpc,
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: h.read }) }) }),
  },
}));
import { readWorkspaceRow, mutateWorkspace } from "./workspace.server";
const owner = "example-owner";
const project = { id: "p", autoScheduler: { enabled: true } };
const paused = { ...project, autoScheduler: { enabled: false } };
const bundle = {
  meta: { rev: 3, extras: {}, active_project_id: "p" },
  entities: [{ collection: "projects", entity_id: "p", ord: 0, data: paused }],
};
const ok = (data: unknown) => ({ data, error: null });
const failed = { error: { message: "synthetic private failure" }, data: null };
beforeEach(() => {
  h.read.mockReset().mockResolvedValue(ok({ data: { projects: [project], activeProjectId: "p" } }));
  h.rpc.mockReset().mockResolvedValueOnce(ok(null));
});
it("reads the winner's pause and revision when another session migrated first", async () => {
  h.rpc.mockResolvedValueOnce(ok(false)).mockResolvedValueOnce(ok(bundle));
  const current = await readWorkspaceRow(owner);
  expect(current).toMatchObject({ rev: 3, data: { projects: [paused] } });
  expect(h.rpc.mock.calls.map(([name]) => name)).toEqual([
    "read_workspace_bundle",
    "backfill_workspace_entities",
    "read_workspace_bundle",
  ]);
  expect(h.rpc.mock.calls[2][1]).toEqual({ p_user_id: owner });
});
it("a losing server import cannot recreate a deleted project or draft", async () => {
  h.rpc.mockResolvedValueOnce(ok(false)).mockResolvedValueOnce(ok({ ...bundle, entities: [] }));
  const current = await readWorkspaceRow(owner);
  expect(current?.rev).toBe(3);
  expect(current?.data.projects ?? []).toEqual([]);
  expect(current?.data.content ?? []).toEqual([]);
});
it("a stale legacy schedule is never passed into a mutation", async () => {
  h.rpc
    .mockResolvedValueOnce(ok(false))
    .mockResolvedValueOnce(ok(bundle))
    .mockResolvedValueOnce(ok(4));
  const result = await mutateWorkspace(owner, (data) => {
    expect(data.projects).toEqual([paused]);
    return { data: { ...data, projects: [{ ...paused, name: "Renamed" }] }, result: "edited" };
  });
  expect(result.rev).toBe(4);
  expect(h.rpc.mock.calls[3][1]).toMatchObject({
    p_expected_rev: 3,
    p_upserts: [{ data: { ...paused, name: "Renamed" } }],
  });
});
it.each([
  ["legacy read", failed, undefined, undefined],
  ["legacy import", undefined, failed, undefined],
  ["uncertain import and missing workspace", undefined, ok(null), ok(null)],
  ["lost race and failed read", undefined, ok(false), failed],
  ["lost race and invalid revision", undefined, ok(false), ok({ ...bundle, meta: { rev: null } })],
  ["lost race and missing entities", undefined, ok(false), ok({ meta: bundle.meta })],
] as const)("refuses to act on an unverifiable %s", async (_, legacy, adopt, next) => {
  if (legacy) h.read.mockResolvedValueOnce(legacy);
  if (adopt) h.rpc.mockResolvedValueOnce(adopt);
  if (next) h.rpc.mockResolvedValueOnce(next);
  const mutation = vi.fn((data) => ({ data, result: true }));
  await expect(mutateWorkspace(owner, mutation)).rejects.toThrow("workspace_read_failed");
  expect(mutation).not.toHaveBeenCalled();
  expect(h.rpc.mock.calls.map(([name]) => name)).not.toContain("apply_workspace_entity_batch");
  expect(h.rpc.mock.calls.length).toBeLessThanOrEqual(3);
});

it("checks stored project rows even when the import created the marker", async () => {
  h.rpc.mockResolvedValueOnce(ok(true)).mockResolvedValueOnce(ok(bundle));
  const saved = await readWorkspaceRow(owner);
  expect(saved).toMatchObject({ rev: 3, data: { projects: [paused] } });
  expect(h.rpc.mock.calls.map(([name]) => name)).toEqual([
    "read_workspace_bundle",
    "backfill_workspace_entities",
    "read_workspace_bundle",
  ]);
});
it("never authorizes work on an unconfirmed successful import", async () => {
  h.rpc.mockResolvedValueOnce(ok(true)).mockResolvedValueOnce(failed);
  const mutation = vi.fn((data) => ({ data, result: true }));
  await expect(mutateWorkspace(owner, mutation)).rejects.toThrow("workspace_read_failed");
  expect(mutation).not.toHaveBeenCalled();
  expect(h.rpc).toHaveBeenCalledTimes(3);
});
