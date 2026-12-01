/**
 * Free AI Visibility Readiness Audit — pure score model, HTML signal extraction
 * and defensive normalization. No I/O, no secrets — safe to unit-test and to
 * import on the client (types) and server (logic).
 *
 * This estimates READINESS signals from public homepage content. It never
 * claims live rankings or AI-tool visibility.
 */

import type { TechnicalPageObservation } from "./technical-page";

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

/**
 * Approximate title/meta/h1/headings and boolean signals for scoring and the AI prompt. This is not a parser:
 * a missing field is "" here, so it must never be reported as a finding. Findings come from `observedPageGaps`.
 */
export function extractAuditSignals(html: string): { signals: PublicAuditSignals; text: string } {
  const source = html.slice(0, 500_000)
    .replace(/<!--[\s\S]*?(?:-->|$)/g, " ")
    .replace(/<(script|style|noscript|template)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ");
  const first = (re: RegExp) => stripTags(source.match(re)?.[1] ?? "");
  const title = first(/<title[^>]*>([\s\S]*?)<\/title>/i).slice(0, 200);
  const metaTag = source.match(/<meta\b(?=[^>]*\bname\s*=\s*["']?description\b)[^>]*>/i)?.[0] ?? "";
  const metaDescription = (metaTag.match(/\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)')/i)?.slice(1).find((v) => v !== undefined) ?? "").replace(/\s+/g, " ").trim().slice(0, 320);
  const h1 = first(/<h1[^>]*>([\s\S]*?)<\/h1>/i).slice(0, 200);

  const headings: string[] = [];
  const hRe = /<h[23][^>]*>([\s\S]*?)<\/h[23]>/gi;
  let m: RegExpExecArray | null;
  while ((m = hRe.exec(source)) && headings.length < 14) {
    const h = stripTags(m[1]).slice(0, 120);
    if (h) headings.push(h);
  }

  // Text outside head, scripts and styles; an empty result means the page is probably built in the browser.
  const text = stripTags(source.replace(/<head\b[^>]*>[\s\S]*?<\/head\s*>/gi, " ")).slice(0, 3500);
  const hay = `${headings.join(" ")} ${text}`.toLowerCase();

  const hasFaqSignals = /\bfaq\b|frequently asked|vanliga frågor|ofte stillede|często zadawane/.test(hay) || headings.some((h) => h.trim().endsWith("?"));
  const hasContactSignals = /contact|kontakt|book|boka|appointment|email|e-mail|phone|telefon|call us|address|adress/.test(hay);
  const hasTrustSignals = /review|testimonial|rated|rating|certified|accredit|award|years of experience|trusted|guarantee|recension|omdöme|anmeldelse|opinie|certyfik/.test(hay);

  return {
    signals: { title, metaDescription, h1, headings, hasFaqSignals, hasContactSignals, hasTrustSignals },
    text,
  };
}

/** The title, meta description and H1 gaps that can be reported, strongest first (same order as their score weight). */
export const OBSERVED_PAGE_GAPS = ["title", "metaDescription", "h1"] as const;
export type ObservedPageGap = (typeof OBSERVED_PAGE_GAPS)[number];

/**
 * Gaps in a page that a standards-based parser (`inspectTechnicalPage`) read completely. Anything unknown stays
 * out: an incomplete read reports none, and an H1 that exists without text (it may hold an image) or a page with no
 * visible text (probably built in the browser) is not an H1 gap. `visibleText` is the `text` from `extractAuditSignals`.
 */
export function observedPageGaps(
  observation: Pick<TechnicalPageObservation, "complete" | "title" | "descriptions" | "headings">,
  visibleText: string,
): ObservedPageGap[] {
  if (!observation.complete) return [];
  const gaps: ObservedPageGap[] = [];
  if (!observation.title.trim()) gaps.push("title");
  if (!observation.descriptions.some((description) => description.trim())) gaps.push("metaDescription");
  if (observation.headings.length === 0 && visibleText.trim()) gaps.push("h1");
  return gaps;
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
const FIELD_GAPS: Record<ObservedPageGap, Record<FallbackLanguage, readonly [string, string]>> = {
  title: {
    en: ["The page HTML we read has no title text.", "Check the title on the rendered page. If it really is missing, add a title that tells visitors and search engines what this page is about."],
    pl: ["W przeczytanym kodzie HTML tej strony nie ma tekstu tytułu.", "Sprawdź tytuł na wyrenderowanej stronie. Jeśli rzeczywiście go brakuje, dodaj tytuł, który mówi odwiedzającym i wyszukiwarkom, o czym jest ta strona."],
    sv: ["HTML-koden vi läste för sidan innehåller ingen titeltext.", "Kontrollera titeln på den renderade sidan. Om den verkligen saknas, lägg till en titel som berättar för besökare och sökmotorer vad sidan handlar om."],
    da: ["Den HTML-kode, vi læste for siden, indeholder ingen titeltekst.", "Kontrollér titlen på den gengivne side. Hvis den virkelig mangler, så tilføj en titel, der fortæller besøgende og søgemaskiner, hvad siden handler om."],
  },
  metaDescription: {
    en: ["The page HTML we read has no meta description text.", "Check the meta description on the rendered page. If it really is missing, add a short description that summarizes what this page is for."],
    pl: ["W przeczytanym kodzie HTML tej strony nie ma tekstu meta opisu.", "Sprawdź meta opis na wyrenderowanej stronie. Jeśli rzeczywiście go brakuje, dodaj krótki opis, który podsumowuje, do czego służy ta strona."],
    sv: ["HTML-koden vi läste för sidan innehåller ingen metabeskrivning.", "Kontrollera metabeskrivningen på den renderade sidan. Om den verkligen saknas, lägg till en kort beskrivning som sammanfattar vad sidan är till för."],
    da: ["Den HTML-kode, vi læste for siden, indeholder ingen metabeskrivelse.", "Kontrollér metabeskrivelsen på den gengivne side. Hvis den virkelig mangler, så tilføj en kort beskrivelse, der opsummerer, hvad siden er til for."],
  },
  h1: {
    en: ["The page HTML we read has no H1 heading text.", "Check the rendered page for a main heading. If it really is missing, add one H1 that says what this page is about."],
    pl: ["W przeczytanym kodzie HTML tej strony nie ma tekstu nagłówka H1.", "Sprawdź na wyrenderowanej stronie, czy jest nagłówek główny. Jeśli rzeczywiście go brakuje, dodaj jeden nagłówek H1, który mówi, o czym jest ta strona."],
    sv: ["HTML-koden vi läste för sidan innehåller ingen H1-rubrik med text.", "Kontrollera om den renderade sidan har en huvudrubrik. Om den verkligen saknas, lägg till en H1 som säger vad sidan handlar om."],
    da: ["Den HTML-kode, vi læste for siden, indeholder ingen H1-overskrift med tekst.", "Kontrollér, om den gengivne side har en hovedoverskrift. Hvis den virkelig mangler, så tilføj én H1, der siger, hvad siden handler om."],
  },
};

const FALLBACK_SUMMARY: Record<FallbackLanguage, string> = {
  en: "A full AI analysis isn’t available, so this is an approximate readiness estimate for the scanned page, based on the HTML Milo could read.",
  pl: "Pełna analiza AI jest niedostępna, więc to przybliżona ocena gotowości zeskanowanej strony, oparta na kodzie HTML, który Milo mógł odczytać.",
  sv: "En fullständig AI-analys är inte tillgänglig, så detta är en ungefärlig bedömning av den skannade sidans beredskap, baserad på den HTML som Milo kunde läsa.",
  da: "En fuld AI-analyse er ikke tilgængelig, så dette er et omtrentligt overslag over den scannede sides beredskab, baseret på den HTML, som Milo kunne læse.",
};

/**
 * Conservative deterministic audit from signals — used when the AI call fails. Scores come from the approximate
 * signals. Findings come only from `observedGaps` (see `observedPageGaps`) and only for a verified scanned page; each
 * one is an observation plus a suggested change; topIssues and quickWins list those same pairs, strongest first, and
 * searchStructure carries them too. recommendedActions stays empty: this fallback has no independent broader advice,
 * and the results page shows it next to quickWins. Without observed gaps the lists are empty.
 */
export function deterministicFallbackAudit(
  signals: PublicAuditSignals,
  ctx: {
    id: string;
    url: string;
    normalizedUrl: string;
    auditedAt: string;
    scannedPageUrl?: string;
    language?: string;
    observedGaps?: readonly ObservedPageGap[];
  },
): PublicAiVisibilityAudit {
  const { scannedPageUrl, language, observedGaps, ...identity } = ctx;
  const lang = fallbackLanguage(language);
  const gaps = isCleanPageUrl(scannedPageUrl)
    ? OBSERVED_PAGE_GAPS.filter((gap) => observedGaps?.includes(gap)).map((gap) => FIELD_GAPS[gap][lang])
    : [];
  const [gapObservation] = gaps[0] ?? [];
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
      suggestions: gaps.map(([, recommendation]) => recommendation),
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
    topIssues: gaps.map(([observation]) => observation),
    quickWins: gaps.map(([, recommendation]) => recommendation),
    recommendedActions: [],
    summary: FALLBACK_SUMMARY[lang],
    disclaimer: PUBLIC_AUDIT_DISCLAIMER,
    extractedSignals: signals,
    ...(isCleanPageUrl(scannedPageUrl) ? { scannedPageUrl } : {}),
  };
}
