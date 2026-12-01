/**
 * Ready-to-paste "fix prompt" for one observed page. Built deterministically from data the owner already
 * sees — no model call, no fetch. It names the page, the time of the observation, what was observed and a
 * concrete way to verify the fix, and asks the downstream assistant for the smallest change without
 * deploying anything. It never claims a ranking or a live measurement.
 */
import { seoFixCopy, seoFixLanguage, type SeoFixLanguage } from "../i18n/seo-fix-prompt";
import { translate } from "../i18n/translate";
import { isCleanPageUrl } from "./public-audit";
import { hostCategory, isSafePublicUrl } from "./safe-fetch";
import {
  auditWebsiteParam,
  isVerifiedAction,
  validObservedAt,
  type AuditFirstAction,
} from "./public-audit-handoff";
import {
  technicalFindingCodes,
  technicalFindingLabels,
  type TechnicalFindingCode,
} from "./technical-findings";

/** Findings that need a "was this intended?" check before any change. */
const INVESTIGATE: readonly TechnicalFindingCode[] = [
  "http_error",
  "multiple_canonicals",
  "noindex",
];
const NOINDEX = /(?:^|[\s,:])(?:noindex|none)(?:$|[\s,])/i;

/** The observation as the crawl or a saved evidence snapshot records it; optional where a snapshot omits it. */
export interface TechnicalPromptObservation {
  url: string;
  status: number;
  observedAt: string;
  complete: boolean;
  title?: string;
  descriptions?: readonly string[];
  headings?: readonly string[];
  headingCount?: number;
  canonicals?: readonly string[];
  canonicalCount?: number;
  robots?: readonly { source: string; agent: string; value: string }[];
  structuredData?: readonly { state: string; complete: boolean }[];
}

/**
 * Origin plus path of a public http(s) page: no credentials, query or fragment. Global IP literals (v4 and v6)
 * and dotted hostnames pass; local, private, internal and single-label hosts do not. One canonical form
 * (`auditWebsiteParam`) for every host, so a bare root has no trailing slash.
 */
function publicPageUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || !/^https?:\/\//i.test(raw) || !isSafePublicUrl(raw)) return null;
  const host = new URL(raw.trim()).hostname;
  if (
    hostCategory(host) !== "global" &&
    (!host.includes(".") || /\.(?:local|localhost|internal|lan)\.?$/i.test(host))
  )
    return null;
  return auditWebsiteParam(raw) ?? null;
}

/** Quoted audit wording stays verbatim, minus non-public links, query, fragment or credentials and email addresses. */
function quote(text: string): string {
  return JSON.stringify(
    text
      .replace(/https?:\/\/[^\s"'<>]+/gi, (link) => {
        const core = link.replace(/[.,;:!?)]+$/, "");
        const clean = publicPageUrl(core);
        return (clean ? (/[?#@]/.test(core) ? clean : core) : "[link]") + link.slice(core.length);
      })
      .replace(/[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']+/g, "[email]"),
  );
}

function assemble(
  language: SeoFixLanguage,
  details: string[],
  verify: string,
  investigate: boolean,
): string {
  const c = seoFixCopy[language];
  return [
    c.task,
    "",
    ...details,
    "",
    ...(investigate ? [c.investigate, ""] : []),
    `${c.verify}: ${verify}`,
    "",
    ...c.rules.map((rule) => `- ${rule}`),
    "",
    c.reply,
  ].join("\n");
}

/** Null unless the action carries a verified scanned page; recorded-only (legacy) addresses never qualify. */
export function auditFixPrompt(action: AuditFirstAction, language?: string): string | null {
  if (
    !isVerifiedAction(action) ||
    !isCleanPageUrl(action.url) ||
    publicPageUrl(action.url) !== action.url
  )
    return null;
  const lang = seoFixLanguage(language);
  const c = seoFixCopy[lang];
  const areaKey = `publicAudit.cat.${action.category}`;
  const area = translate(lang, areaKey);
  return assemble(
    lang,
    [
      `${c.page}: ${action.url}`,
      `${c.observedAt}: ${action.observedAt}`,
      ...(area && area !== areaKey ? [`${c.area}: ${area}`] : []),
      `${c.observed} ${c.quoted}: ${quote(action.observation)}`,
      `${c.suggested} ${c.quoted}: ${quote(action.recommendation)}`,
    ],
    c.verifyAudit[action.category],
    false,
  );
}

const count = (declared: number | undefined, items: readonly string[] | undefined) =>
  declared ?? items?.length ?? 0;

const invalidBlocks = (o: TechnicalPromptObservation) =>
  (o.structuredData ?? []).filter((s) => s.state === "invalid_json" && s.complete).length;

const noindexDirectives = (o: TechnicalPromptObservation) =>
  (o.robots ?? []).filter((r) => (o.complete || r.source === "header") && NOINDEX.test(r.value));

/** The observation must itself show the finding; a code that its data does not support gets no prompt. */
function supports(code: TechnicalFindingCode, o: TechnicalPromptObservation): boolean {
  const served = o.status >= 200 && o.status < 300 && o.complete;
  switch (code) {
    case "http_error":
      return o.status >= 400;
    case "missing_title":
      return served && o.title !== undefined && !o.title.trim();
    case "missing_description":
      return served && !!o.descriptions && !o.descriptions.some((v) => v.trim());
    case "missing_h1":
      return served && !!o.headings && !o.headings.some((v) => v.trim());
    case "multiple_h1":
      return served && count(o.headingCount, o.headings) > 1;
    case "multiple_canonicals":
      return served && count(o.canonicalCount, o.canonicals) > 1;
    case "invalid_jsonld":
      return o.complete && invalidBlocks(o) > 0;
    case "noindex":
      return noindexDirectives(o).length > 0;
  }
}

/** One crawl finding for one observed page. Only counts and statuses are quoted — never the page's own text. */
export function technicalFixPrompt(
  code: TechnicalFindingCode,
  o: TechnicalPromptObservation,
  language?: string,
): string | null {
  const url = publicPageUrl(o.url);
  if (
    !url ||
    !technicalFindingCodes.includes(code) ||
    !validObservedAt(o.observedAt) ||
    !Number.isInteger(o.status) ||
    o.status < 100 ||
    o.status > 599 ||
    !supports(code, o)
  )
    return null;
  const lang = seoFixLanguage(language);
  const c = seoFixCopy[lang];
  const facts = [`${c.facts.status}: ${o.status}`];
  if (code === "multiple_h1") facts.push(`${c.facts.h1}: ${count(o.headingCount, o.headings)}`);
  if (code === "multiple_canonicals")
    facts.push(`${c.facts.canonical}: ${count(o.canonicalCount, o.canonicals)}`);
  // A saved receipt may project a single item, so these two report a lower bound, never a page total.
  if (code === "invalid_jsonld")
    facts.push(`${c.facts.invalidJson}: ${c.facts.atLeast} ${invalidBlocks(o)}`);
  if (code === "noindex") {
    const hits = noindexDirectives(o);
    const sources = [...new Set(hits.map((r) => r.source).filter((s) => /^[\w.-]{1,32}$/.test(s)))];
    facts.push(
      `${c.facts.robots}: ${c.facts.atLeast} ${hits.length}${sources.length ? ` (${c.facts.source}: ${sources.join(", ")})` : ""}`,
    );
  }
  return assemble(
    lang,
    [
      `${c.page}: ${url}`,
      `${c.observedAt}: ${o.observedAt}`,
      `${c.finding}: ${technicalFindingLabels[lang][code]}`,
      `${c.evidence}: ${facts.join("; ")}`,
    ],
    c.verifyTechnical[code],
    INVESTIGATE.includes(code),
  );
}
