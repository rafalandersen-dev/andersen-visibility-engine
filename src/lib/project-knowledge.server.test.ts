import { afterEach, describe, expect, it, vi } from "vitest";
import {
  forgetProjectKnowledge,
  loadProjectKnowledgeContext,
  readProjectKnowledge,
  writeProjectKnowledge,
  saveProjectKnowledgeDocument,
  revertProjectKnowledgeRecord,
} from "./project-knowledge.server";
import type { KnowledgeSource, KnowledgeRecord } from "./project-knowledge";
import { knowledgeRestoreHash } from "./knowledge-restore";
const scope = { ownerId: "00000000-0000-4000-8000-000000000001", projectId: "p" };
const source: KnowledgeSource = {
  ...scope,
  id: "00000000-0000-4000-8000-000000000002",
  revision: 1,
  kind: "owner",
  label: "Owner guidance",
  fingerprint: "a".repeat(64),
  observedAt: "2026-09-09T10:00:00Z",
  status: "active",
};
afterEach(() => vi.useRealTimers());
describe("server project-knowledge boundary", () => {
  it("requires an exact forget acknowledgement", async () => {
    const rpc = vi.fn().mockResolvedValue({ data: null, error: null });
    await expect(forgetProjectKnowledge(scope, "source", source.id, 1, rpc)).rejects.toThrow(
      "could not be confirmed",
    );
    rpc.mockResolvedValue({
      data: { forgotten: true, id: source.id, kind: "source" },
      error: null,
    });
    await expect(
      forgetProjectKnowledge(scope, "source", source.id, 1, rpc),
    ).resolves.toBeUndefined();
  });
  it("computes the document fingerprint from bytes on the server", async () => {
    const rpc = vi.fn(async (_name, args) => ({ data: args.p_payload, error: null }));
    const bytes = new TextEncoder().encode("%PDF-synthetic");
    const expected = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (b) =>
      b.toString(16).padStart(2, "0"),
    ).join("");
    const result = await saveProjectKnowledgeDocument(
      scope,
      { id: source.id, expectedRevision: 0, label: "Brand", base64: btoa("%PDF-synthetic") },
      rpc,
    );
    expect(result.fingerprint).toBe(expected);
    expect(result.kind).toBe("document");
    expect(rpc).toHaveBeenCalledTimes(1);
    await expect(
      saveProjectKnowledgeDocument(
        scope,
        { id: source.id, expectedRevision: 0, label: "Brand", base64: btoa("not a document") },
        rpc,
      ),
    ).rejects.toThrow("format");
    expect(rpc).toHaveBeenCalledTimes(1);
  });
  describe("restore checks at the final server read", () => {
    const older: KnowledgeRecord = {
      ...scope,
      id: "00000000-0000-4000-8000-000000000003",
      revision: 1,
      sourceId: source.id,
      sourceRevision: 1,
      key: "voice",
      category: "voice",
      appliesTo: "both",
      value: "Calm",
      locator: "Owner",
      status: "accepted",
      updatedAt: source.observedAt,
      reviewedAt: source.observedAt,
    };
    const current = { ...older, revision: 2, value: "Direct" };
    const checked = { current, source, target: older };
    const state = { sources: [source], records: [current] };
    const rpcFor = (latest: unknown, history: unknown = [older]) =>
      vi.fn(async (name: string, args: Record<string, unknown>) => {
        if (name === "read_project_knowledge_history") return { data: history, error: null };
        if (name === "read_project_knowledge") return { data: latest, error: null };
        if (name === "save_project_knowledge") return { data: args.p_payload, error: null };
        throw Error("unexpected operation");
      });
    it.each([
      ["source replacement", { ...state, sources: [{ ...source, revision: 2 }] }],
      ["revocation", { ...state, sources: [{ ...source, status: "revoked" }] }],
      ["changed source", { ...state, sources: [{ ...source, fingerprint: "b".repeat(64) }] }],
      ["changed current", { ...state, records: [{ ...current, value: "Changed" }] }],
      ["newer revision", { ...state, records: [{ ...current, revision: 3 }] }],
      ["missing record", { ...state, records: [] }],
      [
        "conflicting record",
        {
          ...state,
          records: [
            current,
            { ...older, id: "00000000-0000-4000-8000-000000000004", value: "Conflicting" },
          ],
        },
      ],
    ] as const)("refuses %s without attempting a write", async (_name, latest) => {
      const rpc = rpcFor(latest);
      await expect(
        revertProjectKnowledgeRecord(
          scope,
          older.id,
          2,
          1,
          await knowledgeRestoreHash(checked),
          rpc,
        ),
      ).rejects.toThrow("could not be confirmed");
      expect(rpc.mock.calls.map(([name]) => name)).toEqual([
        "read_project_knowledge_history",
        "read_project_knowledge",
      ]);
    });
    it("refuses an altered historical payload under the inspected revision", async () => {
      const rpc = rpcFor(state, [{ ...older, locator: "Different evidence" }]);
      await expect(
        revertProjectKnowledgeRecord(
          scope,
          older.id,
          2,
          1,
          await knowledgeRestoreHash(checked),
          rpc,
        ),
      ).rejects.toThrow("could not be confirmed");
      expect(rpc).toHaveBeenCalledTimes(2);
    });
    it("checks source eligibility and expiration against the server clock even for a matching hash", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-29T10:00:00Z"));
      for (const pair of [
        { ...checked, source: { ...source, status: "revoked" as const } },
        { ...checked, source: { ...source, revision: 2 } },
        { ...checked, source: { ...source, observedAt: "2027-01-01T00:00:00Z" } },
        { ...checked, target: { ...older, validUntil: "2026-12-29T10:00:00Z" } },
      ]) {
        const rpc = rpcFor({ records: [current], sources: [pair.source] }, [pair.target]);
        await expect(
          revertProjectKnowledgeRecord(
            scope,
            older.id,
            2,
            1,
            await knowledgeRestoreHash(pair),
            rpc,
          ),
        ).rejects.toThrow("could not be confirmed");
        expect(rpc).toHaveBeenCalledTimes(2);
      }
    });
  });
  it("always forwards the authenticated scope and refuses mismatched stored records", async () => {
    const rpc = vi
      .fn()
      .mockResolvedValue({ data: { sources: [source], records: [] }, error: null });
    await readProjectKnowledge(scope, rpc);
    expect(rpc).toHaveBeenCalledExactlyOnceWith("read_project_knowledge", {
      p_user: scope.ownerId,
      p_project: "p",
    });
    rpc.mockResolvedValue({
      data: { sources: [{ ...source, projectId: "other" }], records: [] },
      error: null,
    });
    await expect(readProjectKnowledge(scope, rpc)).rejects.toThrow("could not be confirmed");
  });
  it("does not write foreign ownership or an inconsistent revision", async () => {
    const rpc = vi.fn();
    await expect(
      writeProjectKnowledge(scope, "source", { ...source, projectId: "other" }, 0, rpc),
    ).rejects.toThrow();
    await expect(writeProjectKnowledge(scope, "source", source, 1, rpc)).rejects.toThrow();
    expect(rpc).not.toHaveBeenCalled();
  });
  it("validates the exact save acknowledgement", async () => {
    const rpc = vi.fn().mockResolvedValue({ data: source, error: null });
    await expect(writeProjectKnowledge(scope, "source", source, 0, rpc)).resolves.toEqual(source);
    rpc.mockResolvedValue({ data: { ...source, label: "Changed elsewhere" }, error: null });
    await expect(writeProjectKnowledge(scope, "source", source, 0, rpc)).rejects.toThrow(
      "could not be confirmed",
    );
  });
  it("never retries an uncertain write or returns infrastructure details", async () => {
    vi.useFakeTimers();
    const rpc = vi.fn(() => new Promise<never>(() => {}));
    const pending = expect(writeProjectKnowledge(scope, "source", source, 0, rpc)).rejects.toThrow(
      "could not be confirmed",
    );
    await vi.advanceTimersByTimeAsync(10000);
    await pending;
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    const failed = vi
      .fn()
      .mockResolvedValue({ data: null, error: { message: "private connection detail" } });
    await expect(forgetProjectKnowledge(scope, "source", source.id, 1, failed)).rejects.toThrow(
      "could not be confirmed",
    );
  });
  it("reads fresh state on each context request rather than serving revoked cached knowledge", async () => {
    const record = {
      ...scope,
      id: "00000000-0000-4000-8000-000000000003",
      revision: 1,
      sourceId: source.id,
      sourceRevision: 1,
      key: "voice",
      category: "voice",
      appliesTo: "both",
      value: "Calm",
      locator: "Owner instruction",
      status: "accepted",
      updatedAt: source.observedAt,
      reviewedAt: source.observedAt,
    };
    const rpc = vi
      .fn()
      .mockResolvedValueOnce({ data: { sources: [source], records: [record] }, error: null })
      .mockResolvedValueOnce({
        data: { sources: [{ ...source, status: "revoked" }], records: [record] },
        error: null,
      });
    expect(
      (await loadProjectKnowledgeContext(scope, "text", source.observedAt, rpc)).context,
    ).toContain("Calm");
    expect(
      (await loadProjectKnowledgeContext(scope, "visual", source.observedAt, rpc)).context,
    ).toBe("");
    expect(rpc).toHaveBeenCalledTimes(2);
  });
});
