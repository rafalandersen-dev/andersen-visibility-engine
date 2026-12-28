import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PUBLIC_AUDIT_CATEGORY_KEYS,
  deterministicFallbackAudit,
  normalizePublicAudit,
  type PublicAiVisibilityAudit,
} from "./public-audit";
import {
  AuditSaveError,
  HANDOFF_TTL_MS,
  auditAuthPath,
  auditRequestId,
  auditSetupPath,
  auditWebsiteParam,
  auditProjectReady,
  claimHandoff,
  discardHandoff,
  rememberAuditSave,
  resolveAuditReceipt,
  savedAuditAction,
  createHandoff,
  matchingProjects,
  readHandoff,
  saveAuditAction,
  selectFirstAction,
  type AuditFirstAction,
  type HandoffStorage,
  type SaveDeps,
} from "./public-audit-handoff";
import { safeRedirect, redirectFromAuthUrl } from "./auth-redirect";
import type { Opportunity, Project } from "./types";

const REF = "a".repeat(32);

function memoryStorage(): HandoffStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    get length() {
      return data.size;
    },
    key: (i) => [...data.keys()][i] ?? null,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
    removeItem: (k) => void data.delete(k),
  };
}

function audit(
  over: Partial<Record<string, { score: number; explanation: string; suggestions: string[] }>> = {},
  extra: Partial<PublicAiVisibilityAudit> = {},
) {
  const categories = Object.fromEntries(
    PUBLIC_AUDIT_CATEGORY_KEYS.map((k) => [
      k,
      over[k]
        ? { ...over[k], status: over[k]!.score >= 85 ? "strong" : "needsWork" }
        : {
            score: 90,
            status: "strong",
            explanation: `${k} fine`,
            suggestions: [],
          },
    ]),
  );
  return {
    id: "x",
    url: "milo.example",
    normalizedUrl: "https://milo.example",
    scannedPageUrl: "https://milo.example",
    auditedAt: "2026-11-20T10:00:00.000Z",
    overall: 50,
    status: "needsWork",
    categories,
    topIssues: [],
    quickWins: [],
    recommendedActions: [],
    summary: "",
    disclaimer: "",
    ...extra,
  } as unknown as PublicAiVisibilityAudit;
}

const action: AuditFirstAction = {
  category: "trustSignals",
  observation: "No reviews are visible on the homepage.",
  recommendation: "Add two customer reviews near the top.",
  url: "https://www.milo.example",
  observedAt: "2026-11-20T10:00:00.000Z",
  pageVerified: true,
};

describe("selectFirstAction", () => {
  it("uses the scan's own wording for the weakest category that has a suggestion", () => {
    const a = audit({
      trustSignals: {
        score: 20,
        explanation: action.observation,
        suggestions: [action.recommendation, "Second"],
      },
      entityClarity: { score: 10, explanation: "Fallback", suggestions: [] },
    });
    expect(selectFirstAction(a)).toMatchObject({
      category: "trustSignals",
      observation: action.observation,
      recommendation: action.recommendation,
      url: "https://milo.example",
      observedAt: a.auditedAt,
    });
  });
  it("returns null rather than inventing an action", () => {
    expect(selectFirstAction(audit())).toBeNull();
    expect(
      selectFirstAction(
        audit({
          trustSignals: {
            score: 10,
            explanation: "Not enough information to evaluate this fully.",
            suggestions: ["x"],
          },
        }),
      ),
    ).toBeNull();
  });
});

describe("scanned page provenance", () => {
  const weak = {
    trustSignals: {
      score: 20,
      explanation: action.observation,
      suggestions: [action.recommendation],
    },
  };

  it("targets the page that was actually fetched, not the requested address", () => {
    const crossDomain = selectFirstAction(
      audit(weak, {
        url: "old-shop.example",
        normalizedUrl: "https://old-shop.example",
        scannedPageUrl: "https://new-shop.example/vendors/roses",
      }),
    );
    expect(crossDomain).toMatchObject({
      url: "https://new-shop.example/vendors/roses",
      pageVerified: true,
    });
    expect(JSON.stringify(crossDomain)).not.toContain("old-shop");
    const projects = [project("old", "old-shop.example"), project("new", "new-shop.example")];
    expect(matchingProjects(projects, crossDomain!.url).map((p) => p.id)).toEqual(["new"]);

    // Same host, a sibling storefront path: only the project covering that path matches.
    const sibling = selectFirstAction(
      audit(weak, {
        normalizedUrl: "https://shared.example",
        scannedPageUrl: "https://shared.example/vendors/ivy",
      }),
    )!;
    expect(sibling.url).toBe("https://shared.example/vendors/ivy");
    const shared = [
      project("root", "shared.example"),
      project("roses", "shared.example/vendors/roses"),
      project("ivy", "shared.example/vendors/ivy"),
    ];
    expect(matchingProjects(shared, sibling.url).map((p) => p.id)).toEqual(["root", "ivy"]);
  });

  it("makes no verified claim without a clean scanned page (older Worker, cache row or tampering)", () => {
    expect(selectFirstAction(audit(weak))).not.toBeNull();
    const older = audit(weak);
    delete older.scannedPageUrl;
    expect(selectFirstAction(older)).toBeNull();
    for (const scannedPageUrl of [
      undefined,
      "",
      "milo.example",
      "https://milo.example/?token=secret",
      "https://milo.example/page#section",
      "https://user:pass@milo.example/page",
      "https://milo.example/",
      "https://MILO.example",
      "ftp://milo.example",
      "javascript:alert(1)",
    ]) {
      expect(selectFirstAction(audit(weak, { scannedPageUrl }))).toBeNull();
    }
  });

  it("only a verified action can enter the browser handoff; v1 pending entries cannot claim it", async () => {
    const storage = memoryStorage();
    const unverified = { ...action, pageVerified: undefined };
    expect(createHandoff(storage, unverified)).toBeNull();
    expect(storage.length).toBe(0);
    const entry = (v: number, a: unknown) =>
      JSON.stringify({ v, expiresAt: Date.now() + HANDOFF_TTL_MS, action: a });
    storage.setItem(`milo_audit_handoff:${REF}`, entry(1, unverified));
    expect((await claimHandoff(storage, REF, "u1")).status).toBe("unavailable");
    storage.setItem(`milo_audit_handoff:${REF}`, entry(1, action));
    expect((await claimHandoff(storage, REF, "u1")).status).toBe("unavailable");
    storage.setItem(`milo_audit_handoff:${REF}`, entry(2, unverified));
    expect((await claimHandoff(storage, REF, "u1")).status).toBe("unavailable");
    storage.setItem(`milo_audit_handoff:${REF}`, entry(2, action));
    expect(await claimHandoff(storage, REF, "u1")).toEqual({ status: "ok", action });
  });

  it("still displays a record saved before the field existed, without claiming a verified page", () => {
    const legacy = { ...action, pageVerified: undefined };
    const saved = {
      id: "old",
      projectId: "a",
      title: legacy.recommendation,
      summary: legacy.observation,
      source: "audit",
      status: "prioritized",
      requestId: `free-audit:${legacy.category}:${legacy.observedAt}:${legacy.url}`,
      evidence: [
        { label: "Page", value: legacy.url },
        { label: "Observed", value: legacy.observedAt },
        { label: "Category", value: legacy.category },
        { label: "Observation", value: legacy.observation },
        { label: "Recommendation", value: legacy.recommendation },
      ],
    } as unknown as Opportunity;
    const restored = savedAuditAction(saved);
    expect(restored).toEqual(legacy);
    expect(restored).not.toHaveProperty("pageVerified");
    // The date, wording and address of an older or confirmed task survive unchanged.
    expect(restored).toMatchObject({
      observedAt: action.observedAt,
      observation: action.observation,
      recommendation: action.recommendation,
      url: action.url,
    });
  });

  it("keeps the exact slash and the verified marker in the saved task, and restores both after reload", async () => {
    const weak = {
      trustSignals: {
        score: 20,
        explanation: action.observation,
        suggestions: [action.recommendation],
      },
    };
    const picked = selectFirstAction(
      audit(weak, {
        normalizedUrl: "https://shared.example/shop",
        scannedPageUrl: "https://shared.example/vendors/roses/",
      }),
    )!;
    expect(picked).toMatchObject({
      url: "https://shared.example/vendors/roses/",
      pageVerified: true,
    });
    const sibling = selectFirstAction(
      audit(weak, { scannedPageUrl: "https://shared.example/vendors/roses" }),
    )!;
    expect(sibling.url).toBe("https://shared.example/vendors/roses");

    const storage = memoryStorage();
    const ref = createHandoff(storage, picked)!;
    await claimHandoff(storage, ref, "u1");
    const { deps, server } = setup("shared.example/vendors/roses");
    const saved = await saveAuditAction(deps, { storage, ref, ownerId: "u1" }, "a");
    const row = structuredClone(server.rows.get(saved.opportunityId)!);
    const value = (label: string) => row.evidence?.find((e) => e.label === label)?.value;
    expect(value("Page")).toBe("https://shared.example/vendors/roses/");
    expect(value("Page source")).toBeDefined();
    expect(JSON.stringify(row.evidence)).not.toMatch(/[?#]/);
    expect(row.requestId).toContain(":https://shared.example/vendors/roses/");
    expect(row.requestId).not.toBe(auditRequestId(sibling));
    expect(savedAuditAction(row)).toEqual(picked);
  });

  it("sets up the project from the verified final page on every path, and from the submitted address only without one", () => {
    const weak = {
      trustSignals: {
        score: 20,
        explanation: action.observation,
        suggestions: [action.recommendation],
      },
    };
    const redirected = audit(weak, {
      url: "old-shop.example",
      normalizedUrl: "https://old-shop.example",
      scannedPageUrl: "https://new-shop.example/welcome/",
    });
    const param = (path: string, name: string) =>
      new URL(path, "https://milogrowth.com").searchParams.get(name);
    const next = (path: string) => redirectFromAuthUrl(`https://milogrowth.com${path}`) ?? "";
    // Ordinary: a finding travels by reference and the project prefill is the scanned page.
    const ref = createHandoff(memoryStorage(), selectFirstAction(redirected)!)!;
    const ordinary = auditSetupPath(redirected, "old-shop.example", ref);
    expect(param(ordinary, "website")).toBe("https://new-shop.example/welcome/");
    expect(next(ordinary)).toBe(`/app/onboarding?audit=${ref}`);
    // Blocked browser storage: no reference, still the scanned page rather than the typed address.
    const blocked = auditSetupPath(redirected, "old-shop.example", null);
    expect(param(blocked, "website")).toBe("https://new-shop.example/welcome/");
    expect(next(blocked)).toBe("/app/onboarding?site=https%3A%2F%2Fnew-shop.example%2Fwelcome%2F");
    // A valid response without any suggestion keeps the same verified address.
    const noSuggestion = audit(
      {},
      {
        normalizedUrl: "https://old-shop.example",
        scannedPageUrl: "https://new-shop.example/welcome/",
      },
    );
    expect(selectFirstAction(noSuggestion)).toBeNull();
    expect(auditSetupPath(noSuggestion, "old-shop.example", null)).toBe(blocked);
    // No verified (or a tampered) address: fall back to the submitted normalized URL, then the typed text.
    for (const scannedPageUrl of [undefined, "https://new-shop.example/?token=secret"]) {
      const unverified = audit(weak, { ...redirected, scannedPageUrl });
      expect(param(auditSetupPath(unverified, "typed.example", null), "website")).toBe(
        "https://old-shop.example",
      );
    }
    expect(param(auditSetupPath(null, "typed.example/path?x=1", null), "website")).toBe(
      "https://typed.example/path",
    );
  });

  it("carries the fetched page into generated and fallback reports, never from model output", () => {
    const ctx = {
      id: "audit_1",
      url: "https://old-shop.example",
      normalizedUrl: "https://old-shop.example",
      auditedAt: "2026-11-20T10:00:00.000Z",
    };
    const scannedPageUrl = "https://new-shop.example/vendors/roses";
    const generated = normalizePublicAudit(
      { scannedPageUrl: "https://attacker.example/page" },
      { ...ctx, scannedPageUrl },
    );
    expect(generated).toMatchObject({ normalizedUrl: ctx.normalizedUrl, scannedPageUrl });
    const fallback = deterministicFallbackAudit({}, { ...ctx, scannedPageUrl });
    expect(fallback).toMatchObject({ normalizedUrl: ctx.normalizedUrl, scannedPageUrl });
    // Absent or unclean input leaves the field off, so such reports display but cannot transfer.
    for (const bad of [
      undefined,
      "https://new-shop.example/?token=secret",
      "https://u:p@new-shop.example",
    ]) {
      const raw = { scannedPageUrl: "https://attacker.example" };
      expect(normalizePublicAudit(raw, { ...ctx, scannedPageUrl: bad })).not.toHaveProperty(
        "scannedPageUrl",
      );
      expect(deterministicFallbackAudit({}, { ...ctx, scannedPageUrl: bad })).not.toHaveProperty(
        "scannedPageUrl",
      );
    }
  });
});

beforeEach(() => {
  let queue = Promise.resolve();
  vi.stubGlobal("navigator", {
    locks: {
      request: (_name: string, callback: () => unknown) => {
        const next = queue.then(callback);
        queue = next.then(
          () => {},
          () => {},
        );
        return next;
      },
    },
  });
});
afterEach(() => vi.unstubAllGlobals());

describe("handoff storage", () => {
  it("binds on first authenticated review, survives a new tab, and rejects a competing owner", async () => {
    const storage = memoryStorage();
    const ref = createHandoff(storage, action)!;
    expect(ref).toMatch(/^[a-f0-9]{32}$/);
    expect(readHandoff(storage, ref, "u1").status).toBe("unavailable");
    const [first, other] = await Promise.all([
      claimHandoff(storage, ref, "u1"),
      claimHandoff(storage, ref, "u2"),
    ]);
    expect(first).toEqual({ status: "ok", action });
    expect(other.status).toBe("unavailable");
    discardHandoff(storage, ref, "u2");
    expect(await claimHandoff(storage, ref, "u1")).toEqual(first);
    expect(await claimHandoff(memoryStorage(), ref, "u1")).toEqual({
      status: "missing",
    });
    expect(readHandoff(storage, ref, "u2")).toEqual({ status: "unavailable" });
    discardHandoff(storage, ref, "u1");
    expect(readHandoff(storage, ref, "u1").status).toBe("missing");
  });
  it("expires at the deadline; blocked storage, a denied lock or a malformed reference fails closed", async () => {
    const storage = memoryStorage();
    const now = Date.now();
    const ref = createHandoff(storage, action, now)!;
    await claimHandoff(storage, ref, "u1");
    expect(readHandoff(storage, ref, "u1", now + HANDOFF_TTL_MS)).toEqual({
      status: "expired",
    });
    const full = {
      ...storage,
      setItem: () => {
        throw new Error("quota");
      },
    };
    expect(createHandoff(full, action)).toBeNull();
    expect(createHandoff(null, action)).toBeNull();
    expect((await claimHandoff(storage, "../x", "u1")).status).toBe("unavailable");
    const available = createHandoff(storage, action)!;
    vi.stubGlobal("navigator", {});
    expect((await claimHandoff(storage, available, "u1")).status).toBe("unavailable");
  });
  it("rejects an invalid date, credentials, placeholder observations and invalid stored data", async () => {
    const s = memoryStorage();
    expect(createHandoff(s, { ...action, observedAt: "2026-02-31T03:00:00Z" })).toBeNull();
    expect(createHandoff(s, { ...action, url: "https://user@site.example" })).toBeNull();
    expect(
      createHandoff(s, {
        ...action,
        observation: "Not enough information to evaluate this fully.",
      }),
    ).toBeNull();
    s.setItem(
      `milo_audit_handoff:${REF}`,
      JSON.stringify({
        v: 1,
        expiresAt: Date.now() + HANDOFF_TTL_MS,
        action: { ...action, url: "javascript:x" },
      }),
    );
    expect((await claimHandoff(s, REF, "u1")).status).toBe("unavailable");
  });
  it("puts only the reference in the validated audit return; a missing finding keeps the safe website prefill", () => {
    const path = auditAuthPath("https://milo.example", REF);
    expect(path).not.toContain("reviews");
    const target = redirectFromAuthUrl(`https://milogrowth.com${path}`);
    expect(target).toBe(`/app/onboarding?audit=${REF}`);
    expect(safeRedirect(target)).toBe(target);
    const plain = auditAuthPath("milo.example/site?tracking=123", null);
    expect(redirectFromAuthUrl("https://milogrowth.com" + plain)).toBe(
      "/app/onboarding?site=https%3A%2F%2Fmilo.example%2Fsite",
    );
    expect(plain).not.toContain("tracking");
    for (const url of [
      "https://user@example.com",
      "//example.com",
      "javascript:hello",
      "ftp://example.net",
      "https://xyz.example/with space",
    ]) {
      expect(auditWebsiteParam(url)).toBeUndefined();
      expect(auditAuthPath(url, null)).toBe("/auth?source=free-audit");
    }
  });
});

const project = (id: string, websiteUrl: string): Project =>
  ({
    id,
    name: id,
    websiteUrl,
    primaryLanguage: "English",
    businessName: id,
    setupComplete: true,
  }) as Project;

function setup(
  website = "milo.example",
  server = { rev: 1, rows: new Map<string, Opportunity>() },
) {
  const state = {
    userId: "u1",
    hydrated: true,
    rev: server.rev,
    projects: [project("a", website)],
    opportunities: [] as Opportunity[],
  };
  const deps: SaveDeps = {
    getState: () => state,
    reloadWorkspaceForUser: vi.fn(async () => {
      state.rev = server.rev;
      state.opportunities = structuredClone([...server.rows.values()]);
      return "applied" as const;
    }),
    saveWorkspaceNow: vi.fn(async () => {}),
    insertAtRevision: vi.fn(async (_owner, rev, _position, item) => {
      if (rev !== server.rev) return "conflict" as const;
      server.rev++;
      server.rows.set(item.id, structuredClone(item));
      return "inserted" as const;
    }),
  };
  return { deps, state, server };
}

async function ticket() {
  const storage = memoryStorage();
  const ref = createHandoff(storage, action)!;
  const ownerId = "u1";
  await claimHandoff(storage, ref, ownerId);
  return { storage, ref, ownerId };
}
describe("saveAuditAction", () => {
  it("keeps only complete matching sites eligible, including a bare www equivalent", async () => {
    const projects = [project("a", "milo.example"), project("b", "other.example")];
    expect(matchingProjects(projects, action.url).map((p) => p.id)).toEqual(["a"]);
    const t = await ticket();
    const wrong = setup("other.example");
    await expect(saveAuditAction(wrong.deps, t, "a")).rejects.toMatchObject({
      reason: "project_mismatch",
    });
    expect(wrong.state.opportunities).toHaveLength(0);
    const incomplete = setup();
    const named = { ...incomplete.state.projects[0], businessName: "Existing business name" };
    expect(auditProjectReady({ ...named, setupComplete: undefined })).toBe(true);
    incomplete.state.projects[0] = { ...named, setupComplete: false };
    expect(auditProjectReady(incomplete.state.projects[0])).toBe(false);
    await expect(saveAuditAction(incomplete.deps, t, "a")).rejects.toMatchObject({
      reason: "project_mismatch",
    });
  });
  it("matches shared-host subdirectories only on an exact path boundary and keeps ports distinct", () => {
    const projects = [
      project("root", "shared.example"),
      project("shop", "https://www.shared.example/vendors/roses/"),
      project("elsewhere", "shared.example/vendors/ivy"),
      project("lookalike", "shared.example/vendors/roses2"),
      project("different port", "https://shared.example:8443/vendors/roses"),
    ];
    const match = (url: string) => matchingProjects(projects, url).map((p) => p.id);
    expect(match("https://shared.example/vendors/roses")).toEqual(["root", "shop"]);
    expect(match("https://shared.example/vendors/roses/bouquets")).toEqual(["root", "shop"]);
    expect(match("https://shared.example/vendors/roses20")).toEqual(["root"]);
    expect(match("https://shared.example/vendors/roses%2Fother")).toEqual(["root"]);
    expect(match("https://shared.example:8443/vendors/roses")).toEqual(["different port"]);
    expect(match("https://shared.example/vendors")).toEqual(["root"]);
  });
  it("deduplicates actual overlapping clicks and independent tabs, keeps source text after task edits", async () => {
    const t = await ticket();
    const tab1 = setup();
    const tab2 = setup("milo.example", tab1.server);
    const results = await Promise.all(
      [tab1, tab1, tab2].map((tab) => saveAuditAction(tab.deps, t, "a")),
    );
    expect(new Set(results.map((r) => r.opportunityId)).size).toBe(1);
    expect(tab1.state.opportunities).toHaveLength(1);
    expect(tab1.server.rows.size).toBe(1);
    const saved = tab1.state.opportunities[0];
    expect(
      savedAuditAction({
        ...saved,
        title: "Edited title",
        summary: "Edited summary",
      }),
    ).toEqual(action);
    expect(savedAuditAction({ ...saved, source: "manual" })).toBeNull();
    await expect(saveAuditAction(tab1.deps, t, "a")).resolves.toMatchObject({
      status: "already-saved",
    });
  });
  it("a stale tab cannot overwrite a later edit or revive a previous removal", async () => {
    const first = setup();
    const stale = setup("milo.example", first.server);
    const t = await ticket();
    const saved = await saveAuditAction(first.deps, t, "a");
    const item = first.server.rows.get(saved.opportunityId)!;
    first.server.rows.set(item.id, {
      ...item,
      title: "Owner-edited instruction",
      status: "prioritized",
    });
    first.server.rev++;
    await expect(saveAuditAction(stale.deps, t, "a")).resolves.toMatchObject({
      status: "already-saved",
    });
    expect(stale.state.opportunities[0].title).toBe("Owner-edited instruction");
    expect(stale.deps.insertAtRevision).not.toHaveBeenCalled();
    for (const mark of [{ status: "archived" as const }, { deletedAt: "2026-11-30T12:00:00Z" }]) {
      first.server.rows.set(item.id, { ...item, ...mark });
      first.server.rev++;
      await expect(saveAuditAction(stale.deps, t, "a")).rejects.toMatchObject({
        reason: "unavailable",
      });
    }
  });
  it("re-reads a lost acknowledgement, never reports a missing row as saved and retries cleanly", async () => {
    const { deps, state, server } = setup();
    const t = await ticket();
    const insert = deps.insertAtRevision;
    deps.insertAtRevision = vi
      .fn()
      .mockRejectedValueOnce(new Error("network"))
      .mockResolvedValue("inserted");
    await expect(saveAuditAction(deps, t, "a")).rejects.toMatchObject({
      reason: "not_persisted",
    });
    await expect(saveAuditAction(deps, t, "a")).rejects.toMatchObject({
      reason: "not_persisted",
    });
    expect(state.opportunities).toHaveLength(0);
    deps.insertAtRevision = async (...args) => {
      await insert(...args);
      throw new Error("ack lost");
    };
    await expect(saveAuditAction(deps, t, "a")).resolves.toMatchObject({
      status: "saved",
    });
    expect(server.rows.size).toBe(1);
  });
  it("handles a concurrent revision and preserves unrelated unsaved work on refusal", async () => {
    const { deps, server } = setup();
    const t = await ticket();
    const insert = deps.insertAtRevision;
    let first = true;
    deps.insertAtRevision = (...args) => {
      if (first) {
        server.rev++;
        first = false;
      }
      return insert(...args);
    };
    await expect(saveAuditAction(deps, t, "a")).resolves.toMatchObject({
      status: "saved",
    });
    expect(insert).toHaveBeenCalledTimes(2);
    const busy = setup();
    busy.deps.reloadWorkspaceForUser = vi.fn(async () => "unsaved" as const);
    await expect(saveAuditAction(busy.deps, t, "a")).rejects.toMatchObject({
      reason: "not_persisted",
    });
    expect(busy.deps.saveWorkspaceNow).toHaveBeenCalledOnce();
    expect(busy.deps.insertAtRevision).not.toHaveBeenCalled();
  });
  it("rechecks the current actor, expiry and the actor after the save", async () => {
    const { deps, state } = setup();
    const t = await ticket();
    state.userId = "u2";
    await expect(saveAuditAction(deps, t, "a")).rejects.toMatchObject({
      reason: "not_ready",
    });
    state.userId = "u1";
    state.hydrated = false;
    await expect(saveAuditAction(deps, t, "a")).rejects.toMatchObject({
      reason: "not_ready",
    });
    state.hydrated = true;
    const raw = JSON.parse(t.storage.getItem("milo_audit_handoff:" + t.ref)!);
    t.storage.setItem(
      "milo_audit_handoff:" + t.ref,
      JSON.stringify({ ...raw, expiresAt: Date.now() - 1 }),
    );
    await expect(saveAuditAction(deps, t, "a")).rejects.toMatchObject({
      reason: "unavailable",
    });
    expect(state.opportunities).toHaveLength(0);
    deps.insertAtRevision = async () => {
      state.userId = "u2";
      return "inserted";
    };
    await expect(saveAuditAction(deps, await ticket(), "a")).rejects.toBeInstanceOf(AuditSaveError);
  });
});

describe("confirmed audit return", () => {
  async function prepare() {
    const t = await ticket();
    const { state, deps } = setup();
    const saved = await saveAuditAction(deps, t, "a");
    const id = { projectId: "a", opportunityId: saved.opportunityId };
    return {
      t,
      state,
      deps,
      id,
      remember: (owner = "u1") => rememberAuditSave(t.storage, t.ref, owner, id),
    };
  }

  it("rejects unavailable cross-tab locking before offering to carry the finding", () => {
    const storage = memoryStorage();
    vi.stubGlobal("navigator", {});
    expect(createHandoff(storage, action)).toBeNull();
    vi.stubGlobal("navigator", {
      get locks() {
        throw new Error("blocked");
      },
    });
    expect(createHandoff(storage, action)).toBeNull();
    expect(storage.data.size).toBe(0);
  });

  it("replaces a claimed scan with a content-free pointer, preserving the original deadline", async () => {
    const { t, state, deps, id, remember } = await prepare();
    const entry = () => JSON.parse([...t.storage.data.values()][0]);
    const original = entry();
    remember("other");
    expect(entry()).toEqual(original);
    remember();
    expect(entry()).toEqual({ v: 3, ownerId: "u1", ...id, expiresAt: original.expiresAt });
    expect(await claimHandoff(t.storage, t.ref, "other")).toEqual({ status: "unavailable" });
    expect(await claimHandoff(t.storage, t.ref, "u1")).toEqual({ status: "receipt", ...id });
    expect(resolveAuditReceipt(id, state.projects, state.opportunities)).toEqual({
      action,
      result: { status: "already-saved", ...id, projectName: "a" },
    });
    await expect(saveAuditAction(deps, t, "a")).rejects.toMatchObject({ reason: "unavailable" });
    expect(deps.insertAtRevision).toHaveBeenCalledTimes(1);
    expect(readHandoff(t.storage, t.ref, "u1", original.expiresAt)).toEqual({ status: "expired" });
    expect(t.storage.length).toBe(0);
  });

  it("needs the same confirmed, non-deleted task, project and original evidence", async () => {
    const { state, id } = await prepare();
    const p = state.projects[0],
      row = state.opportunities[0];
    const valid = (projects: Project[], rows: Opportunity[]) =>
      resolveAuditReceipt(id, projects, rows);
    expect(valid([], [row])).toBeNull();
    expect(valid([p], [])).toBeNull();
    for (const override of [
      { id: "other" },
      { websiteUrl: "https://another.example" },
      { setupComplete: false },
    ])
      expect(valid([{ ...p, ...override }], [row])).toBeNull();
    for (const override of [
      { id: "another" },
      { projectId: "b" },
      { deletedAt: action.observedAt },
      { status: "Discarded" },
      { status: "archived" },
      { requestId: "free-audit:fake" },
      { evidence: [] },
    ]) {
      expect(valid([p], [{ ...row, ...override } as Opportunity])).toBeNull();
    }
    expect(valid([p], [{ ...row, title: "An edited title" }])?.action).toEqual(action);
  });

  it("does not restore finding text on a second discard, a failed write or a malformed pointer", async () => {
    const { t, remember, id } = await prepare();
    remember();
    discardHandoff(t.storage, t.ref, t.ownerId);
    expect(readHandoff(t.storage, t.ref, t.ownerId)).toEqual({ status: "receipt", ...id });
    const key = t.storage.key(0)!;
    const valid = JSON.parse(t.storage.getItem(key)!);
    for (const override of [
      { projectId: null },
      { opportunityId: "" },
      { ownerId: undefined },
      { expiresAt: Date.now() + HANDOFF_TTL_MS * 2 },
    ]) {
      t.storage.setItem(key, JSON.stringify({ ...valid, ...override }));
      expect((await claimHandoff(t.storage, t.ref, t.ownerId)).status).toBe("unavailable");
    }
    const blocked = await prepare();
    blocked.t.storage.setItem = () => {
      throw new Error("quota");
    };
    blocked.remember();
    expect(blocked.t.storage.length).toBe(0);
  });
});
