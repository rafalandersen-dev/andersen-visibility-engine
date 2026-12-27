import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { HomepageCopyCheck } from "@/components/HomepageCopyCheck";
import { copyCheckCopy, copyCheckText } from "@/i18n/homepage-copy-check";
import { UI_LANGUAGE_CODES } from "@/i18n/ui-languages";
import { COPY_CHECK_MAX, checkHomepageCopy } from "./homepage-copy-check";

const filler =
  "We help small teams keep their offices tidy and pleasant all year round with reliable weekly visits.";
const ids = (result: ReturnType<typeof checkHomepageCopy>) =>
  result.ok ? result.fixes.map((fix) => fix.id) : [];
const fixOf = (result: ReturnType<typeof checkHomepageCopy>, id: string) =>
  result.ok ? result.fixes.find((fix) => fix.id === id) : undefined;

describe("input validation", () => {
  it.each([
    ["", "empty"],
    ["   \n ", "empty"],
    ["Too short to check.", "short"],
    ["https://example.com/home", "url"],
    ["www.example.com", "url"],
    [`<div><p>${filler}</p><a href="/x">Book</a></div>`, "html"],
    ["word ".repeat(COPY_CHECK_MAX / 4), "long"],
  ])("refuses %j as %s", (text, error) => {
    expect(checkHomepageCopy({ text })).toEqual({ ok: false, error });
  });
  it("accepts text that merely mentions a link", () => {
    expect(checkHomepageCopy({ text: `${filler} ${filler} See www.example.com.` }).ok).toBe(true);
  });
});

describe("findings are grounded in the pasted text", () => {
  it("reports a missing next step and missing contact details first, with no invented quote", () => {
    const result = checkHomepageCopy({ text: `${filler} ${filler}` });
    expect(ids(result).slice(0, 2)).toEqual(["nextStepMissing", "contactMissing"]);
    expect(fixOf(result, "nextStepMissing")?.evidence).toBeUndefined();
    expect(fixOf(result, "contactMissing")?.evidence).toBeUndefined();
  });
  it("quotes the customer's own next step and contact detail when present", () => {
    const result = checkHomepageCopy({
      text: `${filler} Book a visit today. Write to hello@example.com or call 040 123 45 67. Open 08:00-17:00, from 450 kr.`,
    });
    expect(result).toMatchObject({
      ok: true,
      fixes: [],
      present: [
        { id: "nextStepOk", evidence: "Book a visit today." },
        { id: "contactOk", evidence: "hello@example.com" },
      ],
    });
  });
  it("does not read a year or a price as a phone number", () => {
    const result = checkHomepageCopy({ text: `${filler} ${filler} Since 2015, from 1 200 kr.` });
    expect(ids(result)).toContain("contactMissing");
    expect(ids(result)).not.toContain("priceMissing");
  });
  it("flags a next step that only appears late and quotes it", () => {
    const result = checkHomepageCopy({
      text: `${(filler + " ").repeat(8)}Contact us for a quote.`,
    });
    expect(fixOf(result, "nextStepLate")).toMatchObject({
      priority: "medium",
      evidence: "Contact us for a quote.",
    });
  });
  it("checks the service area and business name only when they were given", () => {
    const text = `${filler} ${filler}`;
    expect(ids(checkHomepageCopy({ text }))).not.toContain("areaMissing");
    const result = checkHomepageCopy({ text, serviceArea: " Limhamn ", businessName: "Acme" });
    expect(fixOf(result, "areaMissing")).toMatchObject({
      priority: "high",
      vars: { area: "Limhamn" },
    });
    expect(fixOf(result, "nameMissing")?.vars).toEqual({ name: "Acme" });
  });
  it("recognises an inflected area name and a late first mention", () => {
    const early = checkHomepageCopy({
      text: `Sprzątamy biura w Krakowie od lat. ${filler} ${filler}`,
      serviceArea: "Kraków",
    });
    expect(early).toMatchObject({
      present: expect.arrayContaining([
        { id: "areaOk", evidence: "Sprzątamy biura w Krakowie od lat." },
      ]),
    });
    const late = checkHomepageCopy({
      text: `${(filler + " ").repeat(4)}We also work in Limhamn.`,
      serviceArea: "Limhamn",
    });
    expect(fixOf(late, "areaLate")?.evidence).toBe("We also work in Limhamn.");
  });
  it("quotes a long opening and clips long evidence", () => {
    const opening = `${"very ".repeat(60)}long opening.`;
    const fix = fixOf(checkHomepageCopy({ text: `${opening} ${filler}` }), "openingLong");
    expect(fix?.evidence?.startsWith("very very")).toBe(true);
    expect(fix?.evidence?.length).toBeLessThanOrEqual(160);
  });
  it.each([
    ["Zarezerwuj termin już dziś.", "pl"],
    ["Boka tid redan i dag.", "sv"],
    ["Bestil tid allerede i dag.", "da"],
  ])("finds the next step in %s", (cta) => {
    const result = checkHomepageCopy({ text: `${filler} ${cta} ${filler}` });
    expect(result).toMatchObject({
      present: expect.arrayContaining([{ id: "nextStepOk", evidence: cta }]),
    });
  });
  it("orders fixes by priority and returns no score", () => {
    const result = checkHomepageCopy({ text: `${filler} ${filler}`, serviceArea: "Lund" });
    if (!result.ok) throw new Error("expected a result");
    const rank = { high: 0, medium: 1, low: 2 };
    const order = result.fixes.map((fix) => rank[fix.priority]);
    expect(order).toEqual([...order].sort());
    expect(JSON.stringify(result)).not.toMatch(/score|rank|percent/i);
  });
});

describe("copy", () => {
  const keys = Object.keys(copyCheckCopy.en).sort();
  const placeholders = (text: string) => (text.match(/\{[^{}]+\}/g) ?? []).sort();
  it.each(UI_LANGUAGE_CODES)(
    "%s is complete, keeps placeholders and states the limits",
    (locale) => {
      const copy = copyCheckCopy[locale] as Record<string, string>;
      expect(Object.keys(copy).sort()).toEqual(keys);
      for (const key of keys) {
        expect(copy[key].trim(), `${locale}:${key}`).not.toBe("");
        expect(copy[key], `${locale}:${key}`).not.toMatch(/[\u2013\u2014]/);
        expect(placeholders(copy[key]), `${locale}:${key}`).toEqual(
          placeholders((copyCheckCopy.en as Record<string, string>)[key]),
        );
      }
    },
  );
  it.each(["pl", "sv", "da"] as const)("%s is authored, not copied English", (locale) => {
    const copy = copyCheckCopy[locale] as Record<string, string>;
    expect(
      keys.filter((key) => copy[key] === (copyCheckCopy.en as Record<string, string>)[key]),
    ).toEqual([]);
  });
  it("covers every finding the analyzer can return", () => {
    const source = readFileSync(new URL("./homepage-copy-check.ts", import.meta.url), "utf8");
    for (const id of source.match(/(?<=fix\(")\w+/g) ?? [])
      expect(keys).toEqual(
        expect.arrayContaining([`copyCheck.fix.${id}.title`, `copyCheck.fix.${id}.action`]),
      );
    for (const id of source.match(/(?<=id: ")\w+Ok/g) ?? [])
      expect(keys).toContain(`copyCheck.present.${id}`);
  });
});

describe("the component", () => {
  it.each(UI_LANGUAGE_CODES)("%s renders labelled fields and the limitation notice", (locale) => {
    const html = renderToStaticMarkup(createElement(HomepageCopyCheck, { language: locale }));
    const shown = html.replace(/&#x27;/g, "'");
    for (const key of ["copyCheck.title", "copyCheck.limits", "copyCheck.check"] as const)
      expect(shown).toContain(copyCheckText(locale, key));
    expect(html).toContain(`lang="${locale}"`);
    expect(html.match(/<label /g)).toHaveLength(3);
    expect(html).toContain(`maxLength="${COPY_CHECK_MAX}"`);
    expect(html).not.toContain("<form");
    expect(html).not.toContain("copyCheck.");
  });
  it("keeps the text in the browser: no network, storage, tracking or HTML parsing", () => {
    for (const file of ["../components/HomepageCopyCheck.tsx", "./homepage-copy-check.ts"]) {
      const code = readFileSync(new URL(file, import.meta.url), "utf8").replace(
        /\/\*[\s\S]*?\*\/|\/\/.*/g,
        "",
      );
      expect(code).not.toMatch(
        /fetch\(|XMLHttpRequest|sendBeacon|WebSocket|localStorage|sessionStorage|indexedDB|document\.cookie|DOMParser|innerHTML|createServerFn|track\(|analytics|supabase/i,
      );
    }
  });
});
