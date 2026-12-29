import { describe, it, expect } from "vitest";
import { splitWorkspaceDoc, diffWorkspaceDocs, type WorkspaceBundle } from "./workspace-entities";
import {
  changesProjects,
  checkedWorkspaceRevision,
  checkProjectBatch,
  WorkspaceProjectConflictError,
} from "./workspace-project-guard";

type Doc = Record<string, unknown>;
const original = {
  id: "a",
  name: "Example",
  autoScheduler: { enabled: true, timeZone: "Europe/Stockholm" },
  wordpress: { siteUrl: "https://cms.example", applicationPasswordSet: true },
};
const changed = { ...original, name: "Renamed" };
const other = { id: "b", name: "Other" };
const source = { projects: [original, other] };
const requested = { projects: [changed, other] };
const batch = diffWorkspaceDocs(source, requested);
function bundle(doc: Doc, rev = 7): WorkspaceBundle {
  const { entities, meta } = splitWorkspaceDoc(doc);
  return {
    entities,
    meta: {
      active_project_id: meta.activeProjectId,
      subscription: meta.subscription,
      billing_profile: meta.billingProfile,
      extras: meta.extras,
      rev,
    },
  };
}
const inspect = (doc: Doc) => checkProjectBatch(source, batch, bundle(doc));
describe("project save revision checks", () => {
  it.each([-1, 0.5, Number.MAX_SAFE_INTEGER, Number.NaN, Infinity, "5", true, null, undefined])(
    "cannot treat %j as a usable revision",
    (v) => expect(checkedWorkspaceRevision(v)).toBeNull(),
  );
  it.each([0, 1, 9000])("can guard revision %i", (v) =>
    expect(checkedWorkspaceRevision(v)).toBe(v),
  );
  it("does not enter project recovery for unrelated edits", () => {
    const change = diffWorkspaceDocs(source, {
      ...source,
      activeProjectId: "b",
      content: [{ id: "c" }],
    });
    expect(changesProjects(change)).toBe(false);
    expect(() => checkProjectBatch(source, change, bundle(source))).toThrow(
      WorkspaceProjectConflictError,
    );
  });
  it.each([
    source,
    requested,
    { ...source, content: [{ id: "draft" }] },
    {
      projects: [
        {
          wordpress: original.wordpress,
          autoScheduler: original.autoScheduler,
          name: original.name,
          id: "a",
          optional: undefined,
        },
        other,
      ],
    },
  ])("accepts only a baseline or exact replay without importing unrelated state %#", (doc) => {
    expect(inspect(doc)).toEqual({ revision: 7, complete: true });
    expect(batch.upserts).toHaveLength(1);
    expect(batch.upserts[0].data).toEqual(changed);
  });
  it.each([
    { projects: [] },
    { projects: [other, original] },
    {
      projects: [
        { ...original, autoScheduler: { ...original.autoScheduler, enabled: false } },
        other,
      ],
    },
    {
      projects: [
        {
          ...original,
          wordpress: { ...original.wordpress, siteUrl: "https://replacement.example" },
        },
        other,
      ],
    },
    {
      projects: [
        { ...changed, wordpress: { ...original.wordpress, applicationPasswordSet: false } },
        other,
      ],
    },
    { projects: [{ ...changed, mcpImageRequests: [{ requestId: "example" }] }, other] },
  ])("cannot replace a concurrently changed or missing project %#", (doc) => {
    expect(() => inspect(doc)).toThrow(WorkspaceProjectConflictError);
  });
  it("keeps a change to another project unconfirmed", () => {
    expect(inspect({ projects: [original, { ...other, name: "New" }] })).toEqual({
      revision: 7,
      complete: false,
    });
  });
  it("retains exact entity order, rejects duplicate and malformed live identities", () => {
    for (const modify of [
      (b: WorkspaceBundle) => b.entities.push(b.entities[0]),
      (b: WorkspaceBundle) => {
        b.entities[0].entity_id = "other";
      },
      (b: WorkspaceBundle) => {
        b.entities[0].ord = -1;
      },
      (b: WorkspaceBundle) => {
        b.entities[0].ord = 1.5;
      },
      (b: WorkspaceBundle) => {
        b.meta.rev = -1;
      },
    ]) {
      const b = bundle(source);
      modify(b);
      expect(() => checkProjectBatch(source, batch, b)).toThrow(WorkspaceProjectConflictError);
    }
  });
  it("prevents competing creates from occupying a new slot", () => {
    const add = diffWorkspaceDocs(source, { projects: [...source.projects, { id: "c" }] });
    expect(() =>
      checkProjectBatch(source, add, bundle({ projects: [...source.projects, { id: "d" }] })),
    ).toThrow(WorkspaceProjectConflictError);
  });
  it("handles a deletion whose acknowledgement was lost", () => {
    const after = { projects: [original] };
    const deletion = diffWorkspaceDocs(source, after);
    expect(changesProjects(deletion)).toBe(true);
    expect(checkProjectBatch(source, deletion, bundle(after))).toEqual({
      revision: 7,
      complete: true,
    });
  });
  it("rejects contradictory delete and write positions in one batch", () => {
    expect(() =>
      checkProjectBatch(
        source,
        { ...batch, deletes: [{ collection: "projects", entity_id: "a" }] },
        bundle(source),
      ),
    ).toThrow(WorkspaceProjectConflictError);
  });
  it.each(["billingProfile", "agencyBranding"])("protects changed %s in the same retry", (name) => {
    const before = { ...source, [name]: { value: "A" } };
    const after = { ...requested, [name]: { value: "B" } };
    const save = diffWorkspaceDocs(before, after);
    expect(checkProjectBatch(before, save, bundle(before))).toEqual({
      revision: 7,
      complete: true,
    });
    expect(() =>
      checkProjectBatch(before, save, bundle({ ...before, [name]: { value: "C" } })),
    ).toThrow(WorkspaceProjectConflictError);
  });
});
