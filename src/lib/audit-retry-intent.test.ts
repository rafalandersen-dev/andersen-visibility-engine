import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const id = "00000000-0000-4000-8000-000000000001";
const replacement = "00000000-0000-4000-8000-000000000002";
let subject = id;
let anonymous = false;
const h = vi.hoisted(() => ({ text: vi.fn(), page: vi.fn(), usage: vi.fn() }));
vi.mock("@/integrations/supabase/auth-middleware", () => ({ requireSupabaseAuth: {} }));
vi.mock("@tanstack/react-start", () => ({
  createServerOnlyFn: <T>(fn: T) => fn,
  createServerFn: () => {
    let parse = (value: unknown) => value;
    const builder = {
      middleware: () => builder,
      inputValidator: (fn: typeof parse) => {
        parse = fn;
        return builder;
      },
      handler: (fn: (value: unknown) => unknown) => async (args: { data: unknown }) =>
        fn({
          context: { userId: id, claims: { sub: subject, is_anonymous: anonymous } },
          data: parse(args.data),
        }),
    };
    return builder;
  },
}));
vi.mock("./ai-usage.server", () => ({ claimAiUsage: h.usage }));
vi.mock("./ai-provider-expense.server", () => ({ generateBudgetedText: h.text }));
vi.mock("./homepage-fetch.server", () => ({ fetchHomepageHtml: h.page }));
import { generateAuditFn } from "./ai.functions";
import { AiExpenseUnavailableError } from "./ai-expense.server";

const run = (extra: Record<string, unknown> = {}) =>
  (generateAuditFn as unknown as (args: { data: unknown }) => Promise<unknown>)({
    data: {
      project: { id: "project", name: "Fixture", primaryLanguage: "English" },
      websiteUrl: "https://site.example/",
      operation: "forged",
      userId: "forged",
      expectedUserId: id,
      maxOutputTokens: 12345,
      ...extra,
    },
  });
beforeEach(() => {
  vi.resetAllMocks();
  subject = id;
  anonymous = false;
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("no network")));
  vi.spyOn(console, "info").mockImplementation(() => {});
  h.page.mockResolvedValue(null);
  h.text.mockResolvedValue(JSON.stringify({ findings: [{ title: "Missing title" }] }));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("explicit website audit retry intent", () => {
  it.each([
    [{}, "generateAuditFn"],
    [{ retryIntent: false }, "generateAuditFn"],
    [{ retryIntent: true }, "generateAuditFn.retry"],
  ] as const)("uses the usual audit quota and token bound for %o", async (data, operation) => {
    await run(data);
    expect(h.usage).toHaveBeenCalledExactlyOnceWith({ userId: id, bucket: "audit" });
    expect(h.usage).toHaveBeenCalledBefore(h.text);
    expect(h.text).toHaveBeenCalledExactlyOnceWith(
      { userId: id, operation },
      expect.any(String),
      7000,
      undefined,
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "stops an account change before claiming an audit, retry %s",
    async (retryIntent) => {
      await expect(run({ expectedUserId: replacement, retryIntent })).rejects.toThrow(
        "session changed",
      );
      expect(h.usage).not.toHaveBeenCalled();
      expect(h.page).not.toHaveBeenCalled();
      expect(h.text).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    },
  );
  it.each([undefined, null, "", "invalid", 23])(
    "refuses a missing or malformed workspace identity %s",
    async (expectedUserId) => {
      await expect(run({ expectedUserId })).rejects.toThrow();
      expect(h.usage).not.toHaveBeenCalled();
      expect(h.page).not.toHaveBeenCalled();
      expect(h.text).not.toHaveBeenCalled();
    },
  );
  it.each(["changed subject", "anonymous"])(
    "stops an unverified session before the claim for %s",
    async (reason) => {
      if (reason === "changed subject") subject = replacement;
      else anonymous = true;
      await expect(run()).rejects.toThrow("session changed");
      expect(h.usage).not.toHaveBeenCalled();
      expect(h.page).not.toHaveBeenCalled();
      expect(h.text).not.toHaveBeenCalled();
    },
  );

  it.each(["true", 1, null, {}])(
    "rejects malformed intent %o before the claim",
    async (retryIntent) => {
      await expect(run({ retryIntent })).rejects.toThrow();
      expect(h.usage).not.toHaveBeenCalled();
      expect(h.page).not.toHaveBeenCalled();
      expect(h.text).not.toHaveBeenCalled();
    },
  );
  it("stops a denied retry before the website or provider", async () => {
    h.usage.mockRejectedValueOnce(new Error("denied"));
    await expect(run({ retryIntent: true })).rejects.toThrow("denied");
    expect(h.page).not.toHaveBeenCalled();
    expect(h.text).not.toHaveBeenCalled();
  });
  it("never tries the regular operation after a permit refusal", async () => {
    h.text.mockRejectedValueOnce(new AiExpenseUnavailableError("permit_invalid"));
    await expect(run({ retryIntent: true })).rejects.toMatchObject({ reason: "permit_invalid" });
    expect(h.text).toHaveBeenCalledOnce();
    expect(h.text.mock.calls[0][0].operation).toBe("generateAuditFn.retry");
  });
});

describe("website audit control wiring", () => {
  const page = readFileSync(
    new URL("../routes/_authenticated/app.audit.tsx", import.meta.url),
    "utf8",
  );
  it("uses the marker once, only on the explicit Retry button", () => {
    expect(page.match(/runAudit\(true\)/g)).toHaveLength(1);
    expect(page).toMatch(
      /error && !running[\s\S]*?onClick=\{\(\) => runAudit\(true\)\}[\s\S]*?evidenceScreen\.retry/,
    );
    expect(page).toContain("onClick={() => runAudit()}");
    expect(page).toContain("runAudit(retryIntent = false)");
    expect(page).toContain("runSiteAudit(projectId, websiteUrl, retryIntent)");
  });
  it("resets on workspace, project, target or ordinary run changes", () => {
    expect(page).toContain("key={JSON.stringify([user?.id, ownerId, activeProjectId])}");
    expect(page).toMatch(/setEditedWebsite\(e.target.value\);\s+setFailure\(null\)/);
    expect(page).toContain("failure?.target === target ? failure.message : null");
    expect(page).toContain("if (failure && failure.target !== target) setFailure(null)");
    expect(page).toMatch(/setFailure\(null\);\s+try \{\s+await runSiteAudit/);
  });
});
