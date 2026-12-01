import { describe, expect, it } from "vitest";
import { deterministicFallbackAudit, extractAuditSignals } from "./public-audit";
import { selectFirstAction } from "./public-audit-handoff";
import { auditFixPrompt } from "./seo-fix-prompt";

const PAGE = "https://example.com/shop";
const ctx = { id: "audit_1", url: PAGE, normalizedUrl: PAGE, auditedAt: "2026-11-30T10:00:00.000Z" };
const HEAD = `<title>Acme Plumbing</title><meta name="description" content="Plumbing in Malmö.">`;
const BODY = "<h1>Acme Plumbing</h1><p>We fix pipes in Malmö.</p>";
const page = (head = HEAD, body = BODY) => `<!doctype html><html><head>${head}</head><body>${body}</body></html>`;

const UI_CODE: Record<string, string> = { english: "en", polish: "pl", swedish: "sv", danish: "da" };

/**
 * HTML -> fallback audit -> first action -> copyable prompt, with no network and no model. `language` is what the
 * Worker passes (a name or a code); the prompt is written for the matching UI language. `null` means no final page.
 */
function run(html: string, language?: string, scannedPageUrl: string | null = PAGE) {
  const { signals } = extractAuditSignals(html);
  const audit = deterministicFallbackAudit(signals, { ...ctx, scannedPageUrl: scannedPageUrl ?? undefined, language });
  const first = selectFirstAction(audit);
  const ui = UI_CODE[language?.toLowerCase() ?? ""] ?? language;
  return { signals, audit, first, prompt: first ? auditFixPrompt(first, ui) : null };
}

describe("fallback audit to first action", () => {
  const gaps = [
    { field: "title", html: page(`<meta name="description" content="Plumbing.">`), observed: "has no title text", suggested: "add a specific title" },
    { field: "metaDescription", html: page("<title>Acme Plumbing</title>"), observed: "has no meta description text", suggested: "add a concise one" },
    { field: "h1", html: page(HEAD, "<p>We fix pipes in Malmö.</p>"), observed: "has no H1 heading text", suggested: "add one H1" },
  ] as const;

  for (const gap of gaps) {
    it(`turns an empty ${gap.field} on the scanned page into a savable first action`, () => {
      const { signals, first, prompt } = run(gap.html, "English");
      expect(signals[gap.field]).toBe("");
      expect(first).toMatchObject({ category: "searchStructure", url: PAGE, pageVerified: true });
      expect(prompt).toContain(`Page: ${PAGE}\n`);
      expect(prompt).toContain(gap.observed);
      expect(prompt).toContain(gap.suggested);
      expect(prompt).toContain("rendered page");
    });
  }

  it("offers no action for a healthy page and recommends nothing that is already there", () => {
    const { audit, first, prompt } = run(page());
    expect(first).toBeFalsy();
    expect(prompt).toBeNull();
    expect(audit.quickWins.join(" ")).not.toMatch(/H1|meta description|title/i);
    expect(audit.topIssues.join(" ")).not.toMatch(/H1|meta description/i);
  });

  it("does not turn missing FAQ or trust keywords into a task", () => {
    const { audit, first } = run(page(HEAD, "<h1>Acme</h1><p>Pipes.</p>"));
    expect(audit.topIssues).toContain("No FAQ-style content detected.");
    expect(first).toBeFalsy();
    for (const category of Object.values(audit.categories)) expect(category.suggestions).toEqual([]);
  });

  it("makes no absence claim when the page was not read completely", () => {
    const unknown = {
      overBudget: `<html><head><title></title>${" ".repeat(600_000)}</head><body><h1></h1></body></html>`,
      unclosedComment: page("<title></title>", "<!-- <h1>Hello</h1>"),
      unclosedScript: page("<title></title>", "<h1></h1><script>var a = 1;"),
      unclosedTitle: "<html><head><title>",
      unclosedMeta: `<html><head><meta name="description" content="Joe's><title></title></head></html>`,
      imageOnlyHeading: page(HEAD, `<h1><img src="/logo.png" alt="Acme"></h1><p>We fix pipes.</p>`),
      scriptRenderedShell: page(HEAD, `<div id="root"></div>`),
    };
    for (const [name, html] of Object.entries(unknown)) {
      const { signals, first, prompt } = run(html);
      expect(first, name).toBeFalsy();
      expect(prompt, name).toBeNull();
      expect(Object.values(signals).filter((v) => v === ""), name).toEqual([]);
    }
    const { signals, audit } = run(unknown.overBudget);
    expect(signals).toMatchObject({ title: undefined, metaDescription: undefined, h1: undefined, hasFaqSignals: undefined });
    expect(audit.topIssues).toEqual([]);
    expect(audit.quickWins).toEqual([]);
  });

  it("has no savable action without a verified final page address", () => {
    for (const scanned of [null, `${PAGE}?x=1`, "javascript:alert(1)", "/shop"]) {
      const { audit, prompt } = run(page("<title>Acme</title>"), "English", scanned);
      expect(prompt, String(scanned)).toBeNull();
      expect(audit.categories.searchStructure.suggestions, String(scanned)).toEqual([]);
      expect(audit.scannedPageUrl).toBeUndefined();
    }
  });

  it("writes the observation and recommendation in the requested language", () => {
    const html = page("<title>Acme</title>");
    const expected: [name: string, code: string, text: string][] = [
      ["English", "en", "has no meta description text"],
      ["Polish", "pl", "nie ma tekstu meta opisu"],
      ["Swedish", "sv", "ingen metabeskrivning"],
      ["Danish", "da", "ingen metabeskrivelse"],
    ];
    const prompts = new Set<string | null>();
    for (const [name, code, text] of expected) {
      for (const language of [name, name.toLowerCase(), code, `${code}-XX`]) {
        const { prompt } = run(html, language);
        expect(prompt, language).toContain(text);
        prompts.add(prompt);
      }
    }
    expect(prompts.size).toBe(4);
    expect(run(html, "pl-PL").prompt).toBe(run(html, "Polish").prompt);
    expect(run(html, "klingon").prompt).toBe(run(html, "English").prompt);
    expect(run(html).prompt).toBe(run(html, "English").prompt);
  });

  it("keeps the score and report shape the same whatever the action or language", () => {
    const html = page("<title>Acme</title>");
    const plain = run(html, "English", null).audit;
    const withAction = run(html, "Polish").audit;
    expect(withAction.overall).toBe(plain.overall);
    expect(withAction.status).toBe(plain.status);
    for (const key of Object.keys(plain.categories) as (keyof typeof plain.categories)[])
      expect(withAction.categories[key].score).toBe(plain.categories[key].score);
    expect(Object.keys(withAction).sort()).toEqual([...Object.keys(plain), "scannedPageUrl"].sort());
    expect(JSON.parse(JSON.stringify(withAction))).toEqual(withAction);
  });
});

describe("signal extraction", () => {
  const sig = (html: string) => extractAuditSignals(html).signals;

  it("ignores real comments and inert markup but not text that merely looks like them", () => {
    expect(sig(page("<!-- <title>Old</title><meta name=description content=Old> -->", "<!-- <h1>Old</h1> --><p>Text</p>"))).toMatchObject({ title: "", metaDescription: "", h1: "" });
    expect(sig(`<html><head><script>var t = "<!--";</script><title>Real</title></head><body><h1>Hi</h1><!-- x --></body></html>`)).toMatchObject({ title: "Real", h1: "Hi" });
    expect(sig(page("<title>Real</title>", "<template><h1>Tpl</h1></template><noscript><h1>No JS</h1></noscript><p>text</p>"))).toMatchObject({ title: "Real", h1: "" });
    expect(sig(page(HEAD, "<!--><h1>Visible</h1><!---><p>x</p>"))).toMatchObject({ h1: "Visible" });
  });

  it("reads common meta description formats", () => {
    const formats: [string, string][] = [
      [`<meta name="description" content="Joe's pipes">`, "Joe's pipes"],
      [`<meta name='description' content='Say "hi"'>`, 'Say "hi"'],
      [`<meta content="Reversed order" name="description">`, "Reversed order"],
      [`<meta content='It&#39;s &amp; more' NAME=Description>`, "It's & more"],
      [`<meta name=description content=Unquoted>`, "Unquoted"],
      [`<meta name="description" content="a > b" />`, "a > b"],
      [`<meta property="og:description" content="Social"><meta name="description" content="Plain">`, "Plain"],
    ];
    for (const [meta, expected] of formats) expect(sig(page(`<title>T</title>${meta}`)).metaDescription, meta).toBe(expected);
    expect(sig(page(`<title>T</title><meta property="og:description" content="Social">`)).metaDescription).toBe("");
  });

  it("treats a blank element as empty and uses a later non-empty one", () => {
    expect(sig(page(`<title> &nbsp; </title><title>Second</title><meta name="description" content="  "><meta content="Later" name="description">`, "<h1> </h1><h1><span>Later heading</span></h1>"))).toMatchObject({
      title: "Second",
      metaDescription: "Later",
      h1: "Later heading",
    });
    expect(sig(page(`<title> </title><meta name="description" content="&nbsp;">`, "<h1></h1><p>Body.</p>"))).toMatchObject({ title: "", metaDescription: "", h1: "" });
  });
});
