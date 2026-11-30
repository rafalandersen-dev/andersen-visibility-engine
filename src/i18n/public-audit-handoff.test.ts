import { describe, expect, it } from "vitest";
import { auditHandoffCopy, auditHandoffText } from "./public-audit-handoff";

describe("audit handoff copy", () => {
  it("has every key in every supported language with the same placeholders", () => {
    const keys = Object.keys(auditHandoffCopy.en);
    for (const [lang, table] of Object.entries(auditHandoffCopy)) {
      expect(Object.keys(table).sort(), lang).toEqual([...keys].sort());
      for (const key of keys) {
        const vars = (s: string) => (s.match(/\{\w+\}/g) ?? []).sort();
        expect(vars((table as Record<string, string>)[key]), `${lang}:${key}`).toEqual(
          vars((auditHandoffCopy.en as Record<string, string>)[key]),
        );
      }
    }
  });
  it("labels an unverified recorded address differently from a scanned page in every language", () => {
    for (const lang of Object.keys(auditHandoffCopy)) {
      const text = (key: Parameters<typeof auditHandoffText>[1]) => auditHandoffText(lang, key);
      expect(text("auditHandoff.pageRecorded"), lang).not.toBe(text("auditHandoff.page"));
      expect(text("auditHandoff.scopeRecorded"), lang).not.toBe(text("auditHandoff.scope"));
      expect(text("auditHandoff.pageRecorded"), lang).not.toMatch(/scann|skan/i);
    }
  });
  it("interpolates and falls back to English for unsupported languages", () => {
    expect(auditHandoffText("sv", "auditHandoff.saved", { project: "Acme" })).toBe("Sparad i Acme.");
    expect(auditHandoffText("xx", "auditHandoff.notNow")).toBe("Not now");
  });
});
