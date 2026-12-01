import { describe, expect, it } from "vitest";
import {
  deterministicFallbackAudit,
  extractAuditSignals,
  observedPageGaps,
  type ObservedPageGap,
} from "./public-audit";
import { selectFirstAction } from "./public-audit-handoff";
import { auditFixPrompt } from "./seo-fix-prompt";
import { inspectTechnicalPage } from "./technical-page";

const PAGE = "https://example.com/shop";
const ctx = {
  id: "audit_1",
  url: PAGE,
  normalizedUrl: PAGE,
  auditedAt: "2026-11-30T10:00:00.000Z",
};
const HEAD = `<title>Acme Plumbing</title><meta name="description" content="Plumbing in Malmö.">`;
const BODY = "<h1>Acme Plumbing</h1><p>We fix pipes in Malmö.</p>";
const page = (head = HEAD, body = BODY) =>
  `<!doctype html><html><head>${head}</head><body>${body}</body></html>`;

const UI_CODE: Record<string, string> = {
  english: "en",
  polish: "pl",
  swedish: "sv",
  danish: "da",
};
const uiCode = (language: string | undefined) => {
  const key = (language ?? "english").toLowerCase();
  return (
    UI_CODE[key] ??
    (Object.values(UI_CODE).includes(key.split(/[-_]/)[0]) ? key.split(/[-_]/)[0] : "en")
  );
};

/** The parser step the Worker runs on a response it has fully read as HTML. */
function gapsOf(
  html: string,
  status = 200,
  contentType = "text/html; charset=utf-8",
): ObservedPageGap[] {
  const observation = inspectTechnicalPage({
    url: PAGE,
    status,
    observedAt: ctx.auditedAt,
    html,
    headers: { "content-type": contentType },
  });
  return observedPageGaps(observation, extractAuditSignals(html).text);
}

/**
 * HTML -> observed gaps -> fallback audit -> first action -> copyable prompt, with no network and no model.
 * `language` is what the Worker passes (a name or a code). `scannedPageUrl` is the final page address; `null` means none.
 */
function run(html: string, language?: string, scannedPageUrl: string | null = PAGE) {
  const { signals } = extractAuditSignals(html);
  const gaps = gapsOf(html);
  const audit = deterministicFallbackAudit(signals, {
    ...ctx,
    scannedPageUrl: scannedPageUrl ?? undefined,
    language,
    observedGaps: gaps,
  });
  const first = selectFirstAction(audit);
  return {
    signals,
    gaps,
    audit,
    first,
    prompt: first ? auditFixPrompt(first, uiCode(language)) : null,
  };
}

const listsOf = (audit: ReturnType<typeof run>["audit"]) => [
  audit.topIssues,
  audit.quickWins,
  audit.recommendedActions,
];

describe("fallback audit to first action", () => {
  const single = [
    {
      gap: "title",
      html: page(`<meta name="description" content="Plumbing.">`),
      observed: "has no title text",
    },
    {
      gap: "metaDescription",
      html: page("<title>Acme Plumbing</title>"),
      observed: "has no meta description text",
    },
    {
      gap: "h1",
      html: page(HEAD, "<p>We fix pipes in Malmö.</p>"),
      observed: "has no H1 heading text",
    },
  ] as const;

  for (const { gap, html, observed } of single) {
    it(`turns a missing ${gap} on the scanned page into a savable first action`, () => {
      const { gaps, audit, first, prompt } = run(html, "English");
      const { explanation, suggestions } = audit.categories.searchStructure;
      expect(gaps).toEqual([gap]);
      expect(first).toMatchObject({ category: "searchStructure", url: PAGE, pageVerified: true });
      expect(explanation).toContain(observed);
      expect(suggestions).toHaveLength(1);
      expect(prompt).toContain(`Page: ${PAGE}\n`);
      expect(prompt).toContain(observed);
      expect(prompt).toContain(suggestions[0]);
      expect(prompt).toContain("rendered page");
      expect(audit.topIssues).toEqual([explanation]);
      expect(audit.quickWins).toEqual(suggestions);
      expect(audit.recommendedActions).toEqual([]);
    });
  }

  it("lists every observed gap in the same order in topIssues and quickWins, strongest first", () => {
    const { gaps, audit, first, prompt } = run(page("", "<p>Welcome.</p>"), "English");
    const { explanation, suggestions } = audit.categories.searchStructure;
    expect(gaps).toEqual(["title", "metaDescription", "h1"]);
    expect(audit.topIssues).toHaveLength(3);
    expect(audit.topIssues[0]).toBe(explanation);
    expect(new Set(audit.topIssues).size).toBe(3);
    expect(audit.quickWins).toEqual(suggestions);
    expect(audit.recommendedActions).toEqual([]);
    expect(first).toMatchObject({ category: "searchStructure", url: PAGE, pageVerified: true });
    expect(prompt).toContain(audit.topIssues[0]);
    expect(prompt).toContain(suggestions[0]);
  });

  it("does not assume the kind of page or a fixed length", () => {
    const { audit } = run(page("", "<p>Welcome.</p>"), "English");
    expect(listsOf(audit).flat().join(" ")).not.toMatch(
      /business|service|homepage|\d+\s*(?:characters|chars)|faq|trust|review/i,
    );
  });

  it("offers no action and no list entry for a healthy page", () => {
    const { gaps, audit, first, prompt } = run(page());
    expect(gaps).toEqual([]);
    expect(first).toBeFalsy();
    expect(prompt).toBeNull();
    expect(listsOf(audit)).toEqual([[], [], []]);
    for (const category of Object.values(audit.categories))
      expect(category.suggestions).toEqual([]);
  });

  it("does not turn missing FAQ or trust wording into a finding", () => {
    const { audit, first } = run(page(HEAD, "<h1>Acme</h1><p>Pipes.</p>"));
    expect(first).toBeFalsy();
    expect(listsOf(audit)).toEqual([[], [], []]);
  });

  it("reports nothing when the page was not read as a complete page", () => {
    const empty = page("", "<p>Welcome.</p>");
    expect(gapsOf(empty)).toHaveLength(3);
    expect(gapsOf(empty, 206), "partial content").toEqual([]);
    expect(gapsOf(empty, 204), "no content").toEqual([]);
    expect(gapsOf(empty, 404), "error status").toEqual([]);
    expect(gapsOf(page("", `<p>${"x".repeat(520_000)}</p>`)), "over budget").toEqual([]);
  });

  it("never reports an H1 it cannot know is missing", () => {
    const unknown = {
      imageOnlyHeading: page(HEAD, `<h1><img src="/logo.png" alt="Acme"></h1><p>We fix pipes.</p>`),
      emptyHeading: page(HEAD, `<h1></h1><p>We fix pipes.</p>`),
      scriptRenderedShell: page(HEAD, `<div id="root"></div><script>render()</script>`),
      emptyBody: page(HEAD, ""),
    };
    for (const [name, html] of Object.entries(unknown))
      expect(gapsOf(html), name).not.toContain("h1");
  });

  it("reads the page the way a browser does", () => {
    // Text that is only inside a comment is not on the page.
    expect(
      gapsOf(
        page(
          "<!-- <title>Old</title> -->" + HEAD.replace(/<title>.*?<\/title>/, ""),
          "<!-- <h1>Old</h1> --><p>Text</p>",
        ),
      ),
    ).toEqual(["title", "h1"]);
    // Blank text, including a non-breaking space, is a gap.
    expect(
      gapsOf(page(`<title> &nbsp; </title><meta name="description" content="  ">`, "<h1>Hi</h1>")),
    ).toEqual(["title", "metaDescription"]);
    // Damaged or unusual markup that still holds the text is not reported as missing it.
    expect(
      gapsOf(`<html><head><title>Acme Plumbing</head><body><h1>Acme</h1><p>Pipes`),
    ).not.toContain("title");
    expect(gapsOf(page(HEAD, "<h1>Acme<p>Pipes"))).not.toContain("h1");
    const formats = [
      `<meta name="description" content="Joe's pipes">`,
      `<meta name='description' content='Say "hi"'>`,
      `<meta content="Reversed order" name="description">`,
      `<meta content='It&#39;s &amp; more' NAME=Description>`,
      `<meta name=description content=Unquoted>`,
      `<meta name="description" content="a > b" />`,
    ];
    for (const meta of formats)
      expect(gapsOf(page(`<title>T</title>${meta}`)), meta).not.toContain("metaDescription");
    expect(
      gapsOf(page(`<title>T</title><meta property="og:description" content="Social">`)),
    ).toContain("metaDescription");
  });

  it("has no savable action without a verified final page address", () => {
    for (const scanned of [null, `${PAGE}?x=1`, "javascript:alert(1)", "/shop"]) {
      const { gaps, audit, first, prompt } = run(page("<title>Acme</title>"), "English", scanned);
      expect(gaps, String(scanned)).toContain("metaDescription");
      expect(first, String(scanned)).toBeFalsy();
      expect(prompt, String(scanned)).toBeNull();
      expect(listsOf(audit), String(scanned)).toEqual([[], [], []]);
      expect(audit.categories.searchStructure.suggestions, String(scanned)).toEqual([]);
      expect(audit.scannedPageUrl).toBeUndefined();
    }
  });

  it("writes the observation and recommendation in the requested language", () => {
    const html = page("<title>Acme</title>", "<h1>Acme</h1><p>Pipes.</p>");
    const expected: [name: string, code: string, text: string][] = [
      ["English", "en", "has no meta description text"],
      ["Polish", "pl", "nie ma tekstu meta opisu"],
      ["Swedish", "sv", "ingen metabeskrivning"],
      ["Danish", "da", "ingen metabeskrivelse"],
    ];
    const lists = new Set<string>();
    for (const [name, code, text] of expected) {
      for (const language of [name, name.toLowerCase(), code, `${code}-XX`]) {
        const { audit, prompt } = run(html, language);
        expect(prompt, language).toContain(text);
        for (const list of [audit.topIssues, audit.quickWins]) expect(list, language).toHaveLength(1);
        expect(audit.recommendedActions, language).toEqual([]);
        expect(audit.topIssues[0], language).toBe(audit.categories.searchStructure.explanation);
        lists.add(JSON.stringify(listsOf(audit)));
      }
    }
    expect(lists.size).toBe(4);
    const english = JSON.stringify(listsOf(run(html, "English").audit));
    expect(JSON.stringify(listsOf(run(html, "klingon").audit))).toBe(english);
    expect(JSON.stringify(listsOf(run(html).audit))).toBe(english);
    expect(run(html, "pl-PL").prompt).toBe(run(html, "Polish").prompt);
  });

  it("summarizes the scanned page as an approximate estimate in the requested language", () => {
    const html = page("<title>Acme</title>");
    const summaries = new Map<string, string>();
    for (const [language, code] of [["English", "en"], ["Polish", "pl"], ["Swedish", "sv"], ["Danish", "da"]]) {
      for (const variant of [language, `${code}-XX`]) {
        const { summary } = run(html, variant).audit;
        expect(summary, variant).not.toMatch(/homepage|your/i);
        expect(summaries.get(code) ?? summary, variant).toBe(summary);
        summaries.set(code, summary);
      }
    }
    expect(summaries.get("en")).toContain("approximate");
    expect(new Set(summaries.values()).size).toBe(4);
    expect(run(html, "klingon").audit.summary).toBe(summaries.get("en"));
    expect(run(html, "Polish", null).audit.summary).toBe(summaries.get("pl"));
  });

  it("keeps the score and report shape the same whatever the findings or language", () => {
    const html = page("<title>Acme</title>");
    const plain = run(html, "English", null).audit;
    const withAction = run(html, "Polish").audit;
    expect(withAction.overall).toBe(plain.overall);
    expect(withAction.status).toBe(plain.status);
    for (const key of Object.keys(plain.categories) as (keyof typeof plain.categories)[])
      expect(withAction.categories[key].score).toBe(plain.categories[key].score);
    expect(Object.keys(withAction).sort()).toEqual(
      [...Object.keys(plain), "scannedPageUrl"].sort(),
    );
    expect(JSON.parse(JSON.stringify(withAction))).toEqual(withAction);
  });
});

describe("signal extraction for scoring", () => {
  it("reads the basic fields and never leaves one undefined", () => {
    const { signals, text } = extractAuditSignals(page());
    expect(signals).toMatchObject({
      title: "Acme Plumbing",
      metaDescription: "Plumbing in Malmö.",
      h1: "Acme Plumbing",
    });
    expect(text).toContain("We fix pipes");
    const { signals: bare } = extractAuditSignals("");
    expect(bare).toMatchObject({ title: "", metaDescription: "", h1: "" });
    for (const value of Object.values(bare)) expect(value).not.toBeUndefined();
  });

  it("keeps script and style code out of the visible text", () => {
    const { text } = extractAuditSignals(
      page(HEAD, "<script>var secret = 1;</script><style>p{}</style><p>Hello</p>"),
    );
    expect(text).toContain("Hello");
    expect(text).not.toMatch(/secret|p\{\}/);
  });
});
