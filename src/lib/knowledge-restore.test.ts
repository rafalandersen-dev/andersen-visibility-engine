import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { KnowledgeRestorePreview } from "@/components/KnowledgeRestorePreview";
import { knowledgeRestoreCopy } from "@/i18n/knowledge-restore";
import { projectKnowledge } from "@/i18n/project-knowledge";
import type { OnboardingLanguage } from "./types";
import { emptyCoverage } from "./location-coverage";
import type { KnowledgeSource, KnowledgeRecord } from "./project-knowledge";
import { revertProjectKnowledgeRecord } from "./project-knowledge.server";
import {
  checkKnowledgeRestore,
  confirmedKnowledgeRestore,
  matchesKnowledgeRestoreReadback,
  knowledgeRestoreHash,
  type KnowledgeRestore,
} from "./knowledge-restore";

const lang = vi.hoisted(() => ({ value: "en" as OnboardingLanguage }));
vi.mock("@/i18n", () => ({
  useAppLanguage: () => lang.value,
  useT: () => (key: string) => (projectKnowledge[lang.value] as Record<string, string>)[key],
}));

const scope = { ownerId: "00000000-0000-4000-8000-000000000001", projectId: "sample" };
const other = "00000000-0000-4000-8000-000000000002";
const now = "2026-12-29T10:00:00.000Z";
const source: KnowledgeSource = {
  ...scope,
  id: "00000000-0000-4000-8000-000000000003",
  revision: 1,
  kind: "document",
  label: "Service guide",
  fingerprint: "a".repeat(64),
  observedAt: "2026-08-01T00:00:00Z",
  status: "active",
};
const target: KnowledgeRecord = {
  ...scope,
  id: "00000000-0000-4000-8000-000000000004",
  revision: 1,
  sourceId: source.id,
  sourceRevision: 1,
  key: "service.length",
  category: "fact",
  appliesTo: "both",
  value: "60 minutes",
  locator: "Page 3",
  excerpt: "Standard session",
  validUntil: "2027-01-03T12:00:00.123456+01:00",
  status: "accepted",
  updatedAt: "2026-09-02T00:00:00Z",
  reviewedAt: "2026-09-03T00:00:00Z",
};
const current: KnowledgeRecord = {
  ...target,
  revision: 23,
  key: "service.offer",
  category: "offer",
  appliesTo: "text",
  value: "45 minutes",
  locator: "Page 4",
  excerpt: undefined,
  status: "disputed",
  validUntil: undefined,
  updatedAt: "2026-12-01T00:00:00Z",
  reviewedAt: "2026-12-02T00:00:00Z",
};
const inspected = { current, target, source };
const state = { sources: [source], records: [current] };
const secondSource = {
  ...source,
  id: "00000000-0000-4000-8000-000000000005",
  fingerprint: "b".repeat(64),
};
const competitor = { ...target, id: other, sourceId: secondSource.id, value: "30 minutes" };

// Each read after the append sees the saved row plus any concurrent changes.
function restoreRpc(
  old: KnowledgeRecord,
  readback: (saved: KnowledgeRecord) => unknown = (saved) => ({ ...state, records: [saved] }),
) {
  let saved: KnowledgeRecord | undefined;
  return vi.fn(async (name: string, args: Record<string, unknown>) => {
    if (name === "read_project_knowledge_history") return { data: [old], error: null };
    if (name === "read_project_knowledge")
      return { data: saved ? readback(saved) : state, error: null };
    if (name === "save_project_knowledge") {
      saved = structuredClone(args.p_payload) as KnowledgeRecord;
      return { data: args.p_payload, error: null };
    }
    throw Error("Unexpected operation");
  });
}
function review(
  changes: Partial<KnowledgeRestore> = {},
  fresh: unknown = state,
  history: unknown = [target],
) {
  return checkKnowledgeRestore(scope, { ...inspected, ...changes }, fresh, history, now);
}

describe("exact knowledge restore", () => {
  afterEach(() => vi.useRealTimers());
  it.each(["accepted", "proposed", "rejected", "expired", "disputed"] as const)(
    "matches the real server's append and review times for %s history",
    async (status) => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date(now));
      const old = { ...target, status };
      const before = structuredClone(state);
      const checked = review({ target: old }, state, [old]);
      const rpc = restoreRpc(old);
      const receipt = await revertProjectKnowledgeRecord(
        scope,
        current.id,
        current.revision,
        old.revision,
        await knowledgeRestoreHash(checked),
        rpc,
      );
      expect(rpc).toHaveBeenCalledTimes(4);
      expect(rpc).toHaveBeenLastCalledWith("read_project_knowledge", {
        p_user: scope.ownerId,
        p_project: scope.projectId,
      });
      expect(rpc).toHaveBeenCalledWith(
        "read_project_knowledge_history",
        expect.objectContaining({ p_before: 2 }),
      );
      expect(rpc).toHaveBeenCalledWith(
        "save_project_knowledge",
        expect.objectContaining({
          p_expected: 23,
          p_kind: "record",
          p_id: current.id,
          p_payload: expect.objectContaining({ revision: 24, status }),
        }),
      );
      expect(confirmedKnowledgeRestore(checked, receipt)).toBe(true);
      expect(receipt).toMatchObject({
        reviewedAt: status === "accepted" ? expect.any(String) : old.reviewedAt,
      });
      expect(state).toEqual(before);
    },
  );
  it.each(["text", "visual", "missing", "revoked", "expired"] as const)(
    "withholds confirmation after a successful append if readback is %s",
    async (change) => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date(now));
      const old = { ...target, validUntil: "2026-12-29T11:00:01.000+01:00" };
      const rpc = restoreRpc(old, (saved) => {
        if (change === "missing") return null;
        if (change === "revoked")
          return { sources: [{ ...source, status: "revoked" }], records: [saved] };
        if (change === "expired") {
          vi.setSystemTime(new Date(old.validUntil));
          return { ...state, records: [saved] };
        }
        return {
          sources: [source, secondSource],
          records: [saved, { ...competitor, appliesTo: change }],
        };
      });
      await expect(
        revertProjectKnowledgeRecord(
          scope,
          current.id,
          current.revision,
          old.revision,
          await knowledgeRestoreHash({ ...inspected, target: old }),
          rpc,
        ),
      ).rejects.toThrow("could not be confirmed");
      expect(rpc.mock.calls.map(([name]) => name)).toEqual([
        "read_project_knowledge_history",
        "read_project_knowledge",
        "save_project_knowledge",
        "read_project_knowledge",
      ]);
    },
  );
  it("binds owner, project and all three inspected rows independently of property order", async () => {
    const digest = await knowledgeRestoreHash(inspected);
    expect(digest).toMatch(/^[a-f0-9]{64}$/);
    await expect(
      knowledgeRestoreHash({
        ...inspected,
        current: { ...Object.fromEntries(Object.entries(current).reverse()) } as KnowledgeRecord,
      }),
    ).resolves.toBe(digest);
    for (const change of [
      { current: { ...current, projectId: "other" } },
      { target: { ...target, ownerId: other } },
      { target: { ...target, excerpt: "Changed" } },
      { source: { ...source, label: "Changed" } },
    ])
      await expect(knowledgeRestoreHash({ ...inspected, ...change })).resolves.not.toBe(digest);
  });
  it("requires the same saved row and source in a fresh scoped readback, even after an exact echo", () => {
    const ack = { ...target, revision: 24, updatedAt: now, reviewedAt: now };
    const latest = { sources: [source], records: [ack] };
    expect(matchesKnowledgeRestoreReadback(inspected, ack, latest, now)).toBe(true);
    for (const read of [
      null,
      state,
      { ...latest, records: [] },
      { ...latest, sources: [] },
      { ...latest, sources: [source, source] },
      { ...latest, sources: [{ ...source, status: "revoked" }] },
      { ...latest, sources: [{ ...source, revision: 2 }] },
      { ...latest, records: [ack, ack] },
      { ...latest, records: [{ ...ack, revision: 25 }] },
      { ...latest, records: [{ ...ack, projectId: "other" }] },
      { ...latest, records: [{ ...ack, ownerId: other }] },
      { ...latest, records: [{ ...ack, updatedAt: target.updatedAt }] },
      { ...latest, records: [{ ...ack, locator: "Changed" }] },
    ])
      expect(matchesKnowledgeRestoreReadback(inspected, ack, read, now)).toBe(false);
    expect(matchesKnowledgeRestoreReadback(inspected, target, latest, now)).toBe(false);
    expect(matchesKnowledgeRestoreReadback(inspected, ack, latest, target.validUntil!)).toBe(false);
  });
  it.each(["text", "visual"] as const)("rechecks only applicable %s conflicts", (appliesTo) => {
    const old = { ...target, appliesTo };
    const checked = review({ target: old }, state, [old]);
    const ack = { ...old, revision: 24, updatedAt: now, reviewedAt: now };
    const valid = (row: KnowledgeRecord, backing = secondSource) =>
      matchesKnowledgeRestoreReadback(
        checked,
        ack,
        { sources: [source, backing], records: [ack, row] },
        now,
      );
    expect(valid(competitor)).toBe(false);
    expect(valid({ ...competitor, value: old.value })).toBe(true);
    expect(valid({ ...competitor, appliesTo: appliesTo === "text" ? "visual" : "text" })).toBe(
      true,
    );
    expect(valid({ ...competitor, validUntil: now })).toBe(true);
    expect(valid(competitor, { ...secondSource, status: "revoked" })).toBe(true);
  });
  it("rechecks coverage across distinct keys without conflating different languages", () => {
    const coverage = (language: string, pageUrl: string) =>
      JSON.stringify({ ...emptyCoverage, kind: "global", target: "Sweden", language, pageUrl });
    const old = {
      ...target,
      key: "coverage.global.one",
      appliesTo: "text" as const,
      value: coverage("sv", "https://example.invalid/one"),
    };
    const checked = review({ target: old }, state, [old]);
    const ack = { ...old, revision: 24, updatedAt: now, reviewedAt: now };
    const valid = (language: string) => {
      const row = {
        ...competitor,
        key: "coverage.global.two",
        appliesTo: "text" as const,
        value: coverage(language, "https://example.invalid/two"),
      };
      return matchesKnowledgeRestoreReadback(
        checked,
        ack,
        { sources: [source, secondSource], records: [ack, row] },
        now,
      );
    };
    expect(valid("SV")).toBe(false);
    expect(valid("pl")).toBe(true);
  });
  it("binds the inspected values independently of live object identities", () => {
    const copy = structuredClone({ state, versions: [target] });
    const checked = review({}, copy.state, copy.versions);
    copy.state.records[0].locator = "Revised";
    copy.versions[0].value = "Unseen";
    expect(checked).toEqual(inspected);
    expect(() => review(checked, copy.state, copy.versions)).toThrow();
  });
  it.each([
    { revision: 24 },
    { ownerId: other },
    { projectId: "other" },
    { id: other },
    { sourceId: other },
    { sourceRevision: 2 },
    { locator: "Page 9" },
    { value: "70 minutes" },
    { key: "changed" },
    { category: "audience" },
    { appliesTo: "visual" },
    { excerpt: "Other" },
    { validUntil: now },
    { status: "rejected" },
    { reviewedAt: now },
    { updatedAt: now },
  ])("blocks a different saved row even if the version number is reused %j", (patch) => {
    expect(() => review({}, { ...state, records: [{ ...current, ...patch }] })).toThrow();
    expect(() => review({}, state, [{ ...target, ...patch }])).toThrow();
  });
  it.each([
    { id: other },
    { ownerId: other },
    { projectId: "other" },
    { revision: 2 },
    { fingerprint: "b".repeat(64) },
    { label: "Updated" },
    { status: "revoked" },
  ])("refuses changed source evidence %j", (patch) => {
    expect(() => review({}, { ...state, sources: [{ ...source, ...patch }] })).toThrow();
  });
  it("refuses removed, duplicate or ambiguous versions and malformed authority", () => {
    for (const history of [[], [target, target], [current], [{}], undefined as unknown]) {
      expect(() => checkKnowledgeRestore(scope, inspected, state, history, now)).toThrow();
    }
    expect(() => review({}, { ...state, records: [current, current] })).toThrow();
    expect(() => review({}, { ...state, records: [] })).toThrow();
    expect(() => review({}, { ...state, sources: [] })).toThrow();
    expect(() => review({}, { ...state, sources: [source, source] })).toThrow();
    expect(() => review({ target: current }, state, [current])).toThrow();
  });
  it("blocks expiration between preview and confirmation and invalid coverage", () => {
    const checked = review();
    expect(() =>
      checkKnowledgeRestore(scope, checked, state, [target], target.validUntil!),
    ).toThrow();
    const bad = { ...target, key: "coverage.local.invalid", appliesTo: "text" as const };
    expect(() => review({ target: bad }, state, [bad])).toThrow();
  });
  it.each(["text", "visual"] as const)(
    "checks new %s conflicts just before saving",
    (appliesTo) => {
      const checked = review();
      const competing = { ...target, id: other, appliesTo, value: "A different duration" };
      expect(() => review(checked, { ...state, records: [current, competing] })).toThrow();
    },
  );
  it("does not treat a malformed echo, another row or an old review time as confirmation", () => {
    const checked = review();
    const ack = { ...target, revision: 24, updatedAt: now, reviewedAt: now };
    expect(confirmedKnowledgeRestore(checked, ack)).toBe(true);
    for (const receipt of [
      null,
      current,
      target,
      { ...ack, reviewedAt: target.reviewedAt },
      { ...ack, projectId: "other" },
      { ...ack, revision: 25 },
      { ...ack, locator: "Edited" },
    ])
      expect(confirmedKnowledgeRestore(checked, receipt)).toBe(false);
  });
});

describe("owner preview", () => {
  it.each(["en", "pl", "sv", "da"] as const)(
    "shows the exact fields and explicit acceptance in %s",
    (locale) => {
      lang.value = locale;
      const copy = knowledgeRestoreCopy[locale];
      const render = (input: KnowledgeRestore, busy = false) =>
        renderToStaticMarkup(
          createElement(KnowledgeRestorePreview, {
            review: input,
            busy,
            onCancel: vi.fn(),
            onConfirm: vi.fn(),
          }),
        );
      const html = render(review());
      for (const field of [
        "revision",
        "key",
        "value",
        "category",
        "appliesTo",
        "source",
        "sourceRevision",
        "locator",
        "excerpt",
        "status",
        "validUntil",
        "updatedAt",
        "reviewedAt",
      ])
        expect(html).toContain(`data-knowledge-field="${field}"`);
      for (const literal of [
        target.key,
        current.key,
        target.value,
        current.value,
        current.locator,
        target.locator,
        target.excerpt!,
        target.validUntil!,
        current.reviewedAt!,
        copy.savedAt,
        copy.confirmAccepted,
        copy.cancel,
        copy.accept,
        copy.effect,
      ])
        expect(html).toContain(literal);
      expect(html).not.toContain(scope.ownerId);
      const disputed = { ...target, status: "disputed" as const };
      const inactive = render(review({ target: disputed }, state, [disputed]), true);
      expect(inactive).toContain(copy.confirm);
      expect(inactive).not.toContain(copy.confirmAccepted);
      expect(inactive).toContain(disputed.reviewedAt!);
      expect(inactive.match(/ disabled=""/g)).toHaveLength(2);
    },
  );
});
