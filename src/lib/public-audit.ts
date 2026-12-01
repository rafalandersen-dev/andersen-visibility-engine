/**
 * Free AI Visibility Readiness Audit — pure score model, HTML signal extraction
 * and defensive normalization. No I/O, no secrets — safe to unit-test and to
 * import on the client (types) and server (logic).
 *
 * This estimates READINESS signals from public homepage content. It never
 * claims live rankings or AI-tool visibility.
 */

export type PublicAuditStatus = "strong" | "okay" | "needsWork";

export type PublicAuditCategoryKey =
  | "entityClarity"
  | "serviceClarity"
  | "localRelevance"
  | "answerReadiness"
  | "trustSignals"
  | "searchStructure"
  | "contentDepth"
  | "technicalBasics";

export interface PublicAuditCategoryScore {
  score: number;
  status: PublicAuditStatus;
  explanation: string;
  suggestions: string[];
}

export interface PublicAuditSignals {
  title?: string;
  metaDescription?: string;
  h1?: string;
  headings?: string[];
  detectedBusinessName?: string;
  detectedServices?: string[];
  detectedLocations?: string[];
  hasFaqSignals?: boolean;
  hasContactSignals?: boolean;
  hasTrustSignals?: boolean;
}

export interface PublicAiVisibilityAudit {
  id: string;
  url: string;
  normalizedUrl: string;
  auditedAt: string;
  overall: number;
  status: PublicAuditStatus;
  categories: Record<PublicAuditCategoryKey, PublicAuditCategoryScore>;
  topIssues: string[];
  quickWins: string[];
  recommendedActions: string[];
  summary: string;
  disclaimer: string;
  extractedSignals?: PublicAuditSignals;
  /**
   * Public address (origin + path only) of the page the Worker actually fetched after redirects.
   * `url`/`normalizedUrl` remain what was requested. Absent on reports from older Workers or cache
   * rows, which still display but cannot be treated as a verified scan of a specific page.
   */
  scannedPageUrl?: string;
}

export const PUBLIC_AUDIT_CATEGORY_KEYS: PublicAuditCategoryKey[] = [
  "entityClarity",
  "serviceClarity",
  "localRelevance",
  "answerReadiness",
  "trustSignals",
  "searchStructure",
  "contentDepth",
  "technicalBasics",
];

/** Weights sum to 1.0 (16+16+12+14+14+12+10+6 = 100). */
export const PUBLIC_AUDIT_WEIGHTS: Record<PublicAuditCategoryKey, number> = {
  entityClarity: 0.16,
  serviceClarity: 0.16,
  localRelevance: 0.12,
  answerReadiness: 0.14,
  trustSignals: 0.14,
  searchStructure: 0.12,
  contentDepth: 0.1,
  technicalBasics: 0.06,
};

export const PUBLIC_AUDIT_DISCLAIMER =
  "This audit estimates readiness signals based on your public website content. It does not check live rankings inside Google, ChatGPT, Gemini, Perplexity or other AI tools, and it does not guarantee traffic, rankings or citations.";

const clamp = (n: unknown): number => {
  const v = typeof n === "number" ? n : typeof n === "string" ? parseFloat(n) : NaN;
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(100, Math.round(v)));
};

export function publicAuditStatus(score: number): PublicAuditStatus {
  if (score >= 85) return "strong";
  if (score >= 65) return "okay";
  return "needsWork";
}

function asString(v: unknown): string {
  return typeof v === "string" ? v : v == null ? "" : String(v);
}
function asArr(v: unknown, max: number): string[] {
  if (!Array.isArray(v)) return [];
  return v.map((x) => (typeof x === "string" ? x.trim() : String(x ?? "").trim())).filter(Boolean).slice(0, max);
}

/** Placeholder used when a category came back without text; it is not an observation. */
export const PUBLIC_AUDIT_FALLBACK_EXPLANATION = "Not enough information to evaluate this fully.";

const FALLBACK_CAT: PublicAuditCategoryScore = {
  score: 50,
  status: "okay",
  explanation: PUBLIC_AUDIT_FALLBACK_EXPLANATION,
  suggestions: [],
};

function normalizeCategory(raw: unknown): PublicAuditCategoryScore {
  if (!raw || typeof raw !== "object") return { ...FALLBACK_CAT };
  const r = raw as Record<string, unknown>;
  const score = clamp(r.score);
  return {
    score,
    status: publicAuditStatus(score),
    explanation: asString(r.explanation).slice(0, 400) || FALLBACK_CAT.explanation,
    suggestions: asArr(r.suggestions, 3),
  };
}

/** Normalize raw AI output into a complete audit. Overall is recomputed. */
export function normalizePublicAudit(
  raw: unknown,
  ctx: {
    id: string;
    url: string;
    normalizedUrl: string;
    auditedAt: string;
    extractedSignals?: PublicAuditSignals;
    /** From the successful fetch only — never from the model output. */
    scannedPageUrl?: string;
  },
): PublicAiVisibilityAudit {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const rawCats = (r.categories && typeof r.categories === "object" ? r.categories : {}) as Record<string, unknown>;
  const categories = {} as Record<PublicAuditCategoryKey, PublicAuditCategoryScore>;
  for (const key of PUBLIC_AUDIT_CATEGORY_KEYS) categories[key] = normalizeCategory(rawCats[key]);

  const overall = clamp(
    PUBLIC_AUDIT_CATEGORY_KEYS.reduce((sum, k) => sum + categories[k].score * PUBLIC_AUDIT_WEIGHTS[k], 0),
  );

  // Merge AI-detected entities into the deterministic signals.
  const aiSig = (r.extractedSignals && typeof r.extractedSignals === "object" ? r.extractedSignals : {}) as Record<string, unknown>;
  const extractedSignals: PublicAuditSignals = {
    ...ctx.extractedSignals,
    detectedBusinessName: asString(aiSig.detectedBusinessName) || ctx.extractedSignals?.detectedBusinessName,
    detectedServices: asArr(aiSig.detectedServices, 8).length ? asArr(aiSig.detectedServices, 8) : ctx.extractedSignals?.detectedServices,
    detectedLocations: asArr(aiSig.detectedLocations, 8).length ? asArr(aiSig.detectedLocations, 8) : ctx.extractedSignals?.detectedLocations,
  };

  return {
    id: ctx.id,
    url: ctx.url,
    normalizedUrl: ctx.normalizedUrl,
    auditedAt: ctx.auditedAt,
    overall,
    status: publicAuditStatus(overall),
    categories,
    topIssues: asArr(r.topIssues, 5),
    quickWins: asArr(r.quickWins, 5),
    recommendedActions: asArr(r.recommendedActions ?? r.recommended_actions ?? r.nextActions, 5),
    summary: asString(r.summary).slice(0, 320),
    disclaimer: PUBLIC_AUDIT_DISCLAIMER,
    extractedSignals,
    ...(isCleanPageUrl(ctx.scannedPageUrl) ? { scannedPageUrl: ctx.scannedPageUrl } : {}),
  };
}

// ---- HTML signal extraction (deterministic) ----

function stripTags(html: string): string {
  return html
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&[a-z]+;/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Origin plus the exact path, without credentials, query or fragment. A trailing slash on a non-root path is
 * kept because `/shop` and `/shop/` can serve different pages; a bare root has no slash. Project matching handles equivalent directory prefixes separately.
 */
export function normalizeAuditUrl(rawUrl: string): string {
  let url = (rawUrl || "").trim();
  if (!url) return "";
  if (!/^https?:\/\//i.test(url)) url = `https://${url}`;
  try {
    const u = new URL(url);
    return u.origin + (u.pathname === "/" ? "" : u.pathname);
  } catch {
    return "";
  }
}

/** True only for an already-clean page address: http(s) origin plus path, with no credentials, query or fragment. */
export function isCleanPageUrl(raw: unknown): raw is string {
  return typeof raw === "string" && /^https?:\/\//i.test(raw) && normalizeAuditUrl(raw) === raw;
}

/** HTML characters inspected. An absence in a longer page is unknown, never a finding. */
const SCAN_CHARS = 500_000;
/** Real comments and inert elements, matched left to right so one cannot hide inside another. */
const INERT =
  /<!--(?:-?>|[\s\S]*?(?:-->|$))|<(script|style|template|noscript|textarea)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi;
const ATTRIBUTE = /([^\s"'<>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
const ENTITIES = new Map([["amp", "&"], ["quot", '"'], ["apos", "'"], ["lt", "<"], ["gt", ">"], ["nbsp", " "]]);

function decodeEntities(text: string): string {
  return text
    .replace(/&(?:#(x[\da-f]+|\d+)|([a-z]+));/gi, (entity, num?: string, name?: string) => {
      if (name) return ENTITIES.get(name.toLowerCase()) ?? entity;
      const code = /^x/i.test(num!) ? parseInt(num!.slice(1), 16) : parseInt(num!, 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
    })
    .replace(/\s+/g, " ")
    .trim();
}

/** Texts found; `uncertain` when an empty one may still show content (image), `broken` when the markup cannot be trusted. */
interface Found {
  texts: string[];
  uncertain: boolean;
  broken: boolean;
}

/** Text of each `<tag>` element. */
function elementTexts(source: string, tag: string): Found {
  const re = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)(?:</${tag}\\s*>|$)`, "gi");
  const closed = new RegExp(`</${tag}\\s*>$`, "i");
  const found: Found = { texts: [], uncertain: false, broken: false };
  for (let m = re.exec(source); m; m = re.exec(source)) {
    if (!closed.test(m[0])) return { ...found, broken: true };
    const text = stripTags(m[1]);
    if (!text && /<(?:img|svg|picture|canvas|input|object|iframe|video)\b/i.test(m[1])) found.uncertain = true;
    found.texts.push(text);
  }
  return found;
}

/** Content of every `<meta name="description">`, whatever the quoting or attribute order. */
function metaDescriptions(source: string): Found {
  const texts: string[] = [];
  let tags = 0;
  for (const m of source.matchAll(/<meta\b((?:[^>"']|"[^"]*"|'[^']*')*)>/gi)) {
    tags++;
    const attrs = new Map<string, string>();
    for (const a of m[1].matchAll(ATTRIBUTE)) {
      const name = a[1].toLowerCase();
      if (!attrs.has(name)) attrs.set(name, a[2] ?? a[3] ?? a[4] ?? "");
    }
    if (attrs.get("name")?.trim().toLowerCase() === "description") texts.push(decodeEntities(attrs.get("content") ?? ""));
  }
  return { texts, uncertain: false, broken: (source.match(/<meta\b/gi)?.length ?? 0) !== tags };
}

/**
 * Extract title/meta/h1/headings + approximate boolean signals from homepage HTML. A field is "" only when
 * the whole page was read and no element has text; `undefined` means unknown (over budget, unclosed markup).
 */
export function extractAuditSignals(html: string): { signals: PublicAuditSignals; text: string } {
  let incomplete = html.length > SCAN_CHARS;
  const cleaned = html.slice(0, SCAN_CHARS).replace(INERT, (m, tag?: string) => {
    if (tag ? !new RegExp(`</${tag}\\s*>$`, "i").test(m) : !m.endsWith("-->")) incomplete = true;
    return " ";
  });
  const fullText = stripTags(cleaned);
  const found = { title: elementTexts(cleaned, "title"), meta: metaDescriptions(cleaned), h1: elementTexts(cleaned, "h1") };
  if (Object.values(found).some((f) => f.broken)) incomplete = true;
  const pick = ({ texts, uncertain }: Found, readable = true) =>
    texts.find(Boolean) ?? (readable && !incomplete && !uncertain ? "" : undefined);
  const title = pick(found.title)?.slice(0, 200);
  const metaDescription = pick(found.meta)?.slice(0, 320);
  // A page with no visible text is probably built in the browser, so a missing H1 there is not a finding.
  const visible = stripTags(cleaned.replace(/<(head|title)\b[\s\S]*?<\/\1\s*>/gi, " "));
  const h1 = pick(found.h1, visible.length > 0)?.slice(0, 200);

  const headings: string[] = [];
  const hRe = /<h[23][^>]*>([\s\S]*?)<\/h[23]>/gi;
  let m: RegExpExecArray | null;
  while ((m = hRe.exec(cleaned)) && headings.length < 14) {
    const h = stripTags(m[1]).slice(0, 120);
    if (h) headings.push(h);
  }

  const hay = `${headings.join(" ")} ${fullText}`.toLowerCase();
  const seen = (found: boolean) => (found || !incomplete ? found : undefined);

  const hasFaqSignals = seen(/\bfaq\b|frequently asked|vanliga frågor|ofte stillede|często zadawane/.test(hay) || headings.some((h) => h.trim().endsWith("?")));
  const hasContactSignals = seen(/contact|kontakt|book|boka|appointment|email|e-mail|phone|telefon|call us|address|adress/.test(hay));
  const hasTrustSignals = seen(/review|testimonial|rated|rating|certified|accredit|award|years of experience|trusted|guarantee|recension|omdöme|anmeldelse|opinie|certyfik/.test(hay));

  return {
    signals: { title, metaDescription, h1, headings, hasFaqSignals, hasContactSignals, hasTrustSignals },
    text: fullText.slice(0, 3500),
  };
}

type FallbackLanguage = "en" | "pl" | "sv" | "da";
const FALLBACK_LANGUAGES = new Map<string, FallbackLanguage>([
  ["en", "en"], ["english", "en"], ["pl", "pl"], ["polish", "pl"],
  ["sv", "sv"], ["swedish", "sv"], ["da", "da"], ["danish", "da"],
]);

/** Accepts the Worker's language names or UI codes such as "pl-PL"; anything else is English. */
function fallbackLanguage(raw: unknown): FallbackLanguage {
  const v = String(raw ?? "").trim().toLowerCase();
  return FALLBACK_LANGUAGES.get(v) ?? FALLBACK_LANGUAGES.get(v.split(/[-_]/)[0]) ?? "en";
}

/** Observation and suggested change for one empty extracted field; both say to check the rendered page first. */
const FIELD_GAPS: Record<"title" | "metaDescription" | "h1", Record<FallbackLanguage, readonly [string, string]>> = {
  title: {
    en: ["The page HTML we read has no title text.", "Check the title on the rendered page. If it really is missing, add a specific title that names the business and its main service."],
    pl: ["W przeczytanym kodzie HTML tej strony nie ma tekstu tytułu.", "Sprawdź tytuł na wyrenderowanej stronie. Jeśli rzeczywiście go brakuje, dodaj konkretny tytuł z nazwą firmy i główną usługą."],
    sv: ["HTML-koden vi läste för sidan innehåller ingen titeltext.", "Kontrollera titeln på den renderade sidan. Om den verkligen saknas, lägg till en specifik titel som nämner verksamheten och huvudtjänsten."],
    da: ["Den HTML-kode, vi læste for siden, indeholder ingen titeltekst.", "Kontrollér titlen på den gengivne side. Hvis den virkelig mangler, så tilføj en specifik titel, der nævner virksomheden og hovedydelsen."],
  },
  metaDescription: {
    en: ["The page HTML we read has no meta description text.", "Check the meta description on the rendered page. If it really is missing, add a concise one (under 160 characters) that says what the page offers."],
    pl: ["W przeczytanym kodzie HTML tej strony nie ma tekstu meta opisu.", "Sprawdź meta opis na wyrenderowanej stronie. Jeśli rzeczywiście go brakuje, dodaj zwięzły opis (do 160 znaków), który mówi, co oferuje strona."],
    sv: ["HTML-koden vi läste för sidan innehåller ingen metabeskrivning.", "Kontrollera metabeskrivningen på den renderade sidan. Om den verkligen saknas, lägg till en kortfattad (under 160 tecken) som säger vad sidan erbjuder."],
    da: ["Den HTML-kode, vi læste for siden, indeholder ingen metabeskrivelse.", "Kontrollér metabeskrivelsen på den gengivne side. Hvis den virkelig mangler, så tilføj en kortfattet (under 160 tegn), der siger, hvad siden tilbyder."],
  },
  h1: {
    en: ["The page HTML we read has no H1 heading text.", "Check the rendered page for a main heading. If it really is missing, add one H1 that names the business and its main service."],
    pl: ["W przeczytanym kodzie HTML tej strony nie ma tekstu nagłówka H1.", "Sprawdź na wyrenderowanej stronie, czy jest nagłówek główny. Jeśli rzeczywiście go brakuje, dodaj jeden nagłówek H1 z nazwą firmy i główną usługą."],
    sv: ["HTML-koden vi läste för sidan innehåller ingen H1-rubrik med text.", "Kontrollera om den renderade sidan har en huvudrubrik. Om den verkligen saknas, lägg till en H1 som nämner verksamheten och huvudtjänsten."],
    da: ["Den HTML-kode, vi læste for siden, indeholder ingen H1-overskrift med tekst.", "Kontrollér, om den gengivne side har en hovedoverskrift. Hvis den virkelig mangler, så tilføj én H1, der nævner virksomheden og hovedydelsen."],
  },
};

/**
 * Conservative deterministic audit from signals — used when the AI call fails. Only an empty extracted field
 * (`""`, never `undefined`) on a verified scanned page becomes a page-level observation and suggested change.
 */
export function deterministicFallbackAudit(
  signals: PublicAuditSignals,
  ctx: { id: string; url: string; normalizedUrl: string; auditedAt: string; scannedPageUrl?: string; language?: string },
): PublicAiVisibilityAudit {
  const { scannedPageUrl, language, ...identity } = ctx;
  const gapField = isCleanPageUrl(scannedPageUrl)
    ? (["title", "metaDescription", "h1"] as const).find((field) => signals[field] === "")
    : undefined;
  const [gapObservation, gapRecommendation] = gapField ? FIELD_GAPS[gapField][fallbackLanguage(language)] : [];
  const has = (b?: boolean) => (b ? 1 : 0);
  const headingCount = signals.headings?.length ?? 0;
  const base = (...parts: number[]) => clamp(parts.reduce((a, b) => a + b, 0));

  const cat = (score: number, explanation: string): PublicAuditCategoryScore => ({
    score: clamp(score),
    status: publicAuditStatus(clamp(score)),
    explanation,
    suggestions: [],
  });

  const categories: Record<PublicAuditCategoryKey, PublicAuditCategoryScore> = {
    entityClarity: cat(base(signals.title ? 30 : 0, signals.h1 ? 20 : 0, signals.metaDescription ? 15 : 0), "Based on whether your page clearly names the business in the title, H1 and description."),
    serviceClarity: cat(base(headingCount * 6, signals.detectedServices?.length ? 25 : 0), "Based on whether your homepage clearly lists what you offer."),
    localRelevance: cat(base(signals.detectedLocations?.length ? 50 : 20, signals.hasContactSignals ? 15 : 0), "Based on visible location and contact details."),
    answerReadiness: cat(base(signals.hasFaqSignals ? 45 : 15, headingCount * 4), "Based on FAQ-style headings and direct answers."),
    trustSignals: cat(base(signals.hasTrustSignals ? 50 : 15), "Based on visible reviews, credentials or guarantees."),
    searchStructure: {
      ...cat(base(signals.title ? 25 : 0, signals.metaDescription ? 25 : 0, signals.h1 ? 20 : 0), gapObservation ?? "Based on title, meta description and heading structure."),
      suggestions: gapRecommendation ? [gapRecommendation] : [],
    },
    contentDepth: cat(base(Math.min(60, headingCount * 8)), "Based on the amount of structured content on the homepage."),
    technicalBasics: cat(base(signals.title ? 35 : 0, signals.metaDescription ? 35 : 0), "Based on basic on-page elements being present."),
  };
  const overall = clamp(PUBLIC_AUDIT_CATEGORY_KEYS.reduce((s, k) => s + categories[k].score * PUBLIC_AUDIT_WEIGHTS[k], 0));

  return {
    ...identity,
    overall,
    status: publicAuditStatus(overall),
    categories,
    // Only a measured empty field or absence is reported; unknown (undefined) says nothing.
    topIssues: [
      signals.metaDescription === "" ? "No meta description found." : "",
      signals.h1 === "" ? "No clear H1 heading found." : "",
      signals.hasFaqSignals === false ? "No FAQ-style content detected." : "",
      signals.hasTrustSignals === false ? "No visible trust signals detected." : "",
    ].filter(Boolean).slice(0, 5),
    quickWins: [
      signals.title === "" ? "Add a specific title that names your business and main service." : "",
      signals.h1 === "" ? "Add a clear H1 that names your business and main service." : "",
      signals.metaDescription === "" ? "Write a concise meta description (under 160 characters)." : "",
      signals.hasFaqSignals === false ? "Add an FAQ section answering common customer questions." : "",
    ].filter(Boolean).slice(0, 5),
    recommendedActions: [
      "Clarify who you are, what you offer and where you operate.",
      "Add trust signals such as reviews, credentials or guarantees.",
      "Create focused pages and FAQs that answer real customer questions.",
    ].slice(0, 5),
    summary: "We read your homepage but couldn’t complete the full AI analysis, so this is an approximate readiness estimate based on the page structure.",
    disclaimer: PUBLIC_AUDIT_DISCLAIMER,
    extractedSignals: signals,
    ...(isCleanPageUrl(scannedPageUrl) ? { scannedPageUrl } : {}),
  };
}
