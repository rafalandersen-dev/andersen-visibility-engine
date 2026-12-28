/**
 * Onboarding Wizard v1 — option lists, market defaults, language mapping and the
 * "is this project set up?" heuristic used by the redirect guard.
 *
 * Onboarding data lives in the workspace JSONB (Project), so there is no DB
 * schema change. All fields are optional → existing projects keep working.
 */
import { contentLanguageName, type ContentLanguageCode } from "./content-languages";
export { CONTENT_LANGUAGE_OPTIONS } from "./content-languages";
import type { Currency, Market, OnboardingLanguage, Language, Opportunity, Project } from "./types";

export const MARKETS: {
  value: Market;
  label: string;
  currency: Currency;
  appLanguage: OnboardingLanguage;
  primaryContentLanguage: ContentLanguageCode;
}[] = [
  {
    value: "PL",
    label: "Poland",
    currency: "PLN",
    appLanguage: "pl",
    primaryContentLanguage: "pl",
  },
  {
    value: "SE",
    label: "Sweden",
    currency: "SEK",
    appLanguage: "sv",
    primaryContentLanguage: "sv",
  },
  {
    value: "DK",
    label: "Denmark",
    currency: "DKK",
    appLanguage: "da",
    primaryContentLanguage: "da",
  },
  {
    value: "UK",
    label: "United Kingdom",
    currency: "GBP",
    appLanguage: "en",
    primaryContentLanguage: "en",
  },
  {
    value: "EU",
    label: "Europe / Other",
    currency: "EUR",
    appLanguage: "en",
    primaryContentLanguage: "en",
  },
];

export const LANGUAGE_OPTIONS: { value: OnboardingLanguage; label: string }[] = [
  { value: "en", label: "English" },
  { value: "pl", label: "Polish" },
  { value: "sv", label: "Swedish" },
  { value: "da", label: "Danish" },
];

export const GROWTH_GOALS = [
  "More website visits",
  "More local leads",
  "More bookings",
  "More product sales",
  "Better Google visibility",
  "Better AI/search readiness",
  "Better content quality",
  "More trust and authority",
] as const;

/**
 * Maps each canonical (English, stored verbatim) growth goal to a translation
 * key, so the UI can render a localized label without changing what is stored.
 */
export const GOAL_KEYS: Record<string, string> = {
  "More website visits": "goal.visits",
  "More local leads": "goal.localLeads",
  "More bookings": "goal.bookings",
  "More product sales": "goal.productSales",
  "Better Google visibility": "goal.googleVisibility",
  "Better AI/search readiness": "goal.aiReadiness",
  "Better content quality": "goal.contentQuality",
  "More trust and authority": "goal.trustAuthority",
};

/** Translation key for a market value (e.g. "PL" → "market.PL"). */
export function marketKey(market: Market): string {
  return `market.${market}`;
}

export function marketDefaults(market: Market) {
  const m = MARKETS.find((x) => x.value === market) ?? MARKETS[4];
  return {
    currency: m.currency,
    appLanguage: m.appLanguage,
    primaryContentLanguage: m.primaryContentLanguage,
  };
}

/** Map content language codes to the canonical stored language name. */
export function contentLangToProjectLanguage(lang: ContentLanguageCode): Language {
  return contentLanguageName(lang);
}

/**
 * A project counts as "set up" when onboarding marked it complete, OR it already
 * has meaningful details from the legacy setup flow (protects existing projects
 * like Synergy / Nordic Crumb from being trapped in the wizard).
 */
export function isProjectSetupComplete(p: Project | undefined): boolean {
  if (!p) return false;
  if (p.setupComplete === true || p.setupComplete === false) return p.setupComplete;
  // Legacy projects (pre-onboarding wizard) only required a business name;
  // description was optional in the old setup form, so don't lock those users
  // out of their existing workspace.
  return Boolean(p.businessName?.trim());
}

/**
 * Onboarding TTFV (Europe move 2): pick the opportunity whose generated draft
 * makes the best FIRST piece — the one the user lands in right after the
 * wizard. Blog articles beat page types (fastest visible "wow", and the
 * generator needs no existing site structure), the project's own content
 * language beats a mismatch, higher priority beats lower. The caller must
 * derive the ASSET TYPE from the picked opportunity's contentType (P1-6
 * contract) — a non-blog pick gets its matching page type, never "article".
 */
export function pickSampleOpportunity(
  opportunities: Opportunity[],
  projectLanguage: Language,
): Opportunity | null {
  if (opportunities.length === 0) return null;
  const prio = (p: Opportunity) => (p.priority === "High" ? 2 : p.priority === "Medium" ? 1 : 0);
  const score = (o: Opportunity) =>
    (o.contentType === "Blog Article" ? 100 : 0) +
    (o.language === projectLanguage ? 10 : 0) +
    prio(o);
  return [...opportunities].sort((a, b) => score(b) - score(a))[0];
}
