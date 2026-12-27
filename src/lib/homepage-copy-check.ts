/**
 * Browser-only clarity check of PASTED homepage text. Pure string rules: no network, no AI,
 * no storage, no HTML parsing. Every finding carries a quote from the customer's own text or
 * says plainly that nothing was found. It produces no score and predicts nothing.
 */
export const COPY_CHECK_MAX = 8000;
export const COPY_CHECK_MIN_WORDS = 20;
export const COPY_CHECK_FIELD_MAX = 80;

export type CopyCheckError = "empty" | "short" | "long" | "url" | "html";
export type CopyPriority = "high" | "medium" | "low";
export type CopyFixId =
  | "nextStepMissing"
  | "contactMissing"
  | "areaMissing"
  | "nextStepLate"
  | "areaLate"
  | "nameMissing"
  | "openingLong"
  | "sentenceLong"
  | "priceMissing"
  | "hoursMissing";
export type CopyPresentId = "nextStepOk" | "contactOk" | "areaOk" | "nameOk";

export interface CopyFix {
  id: CopyFixId;
  priority: CopyPriority;
  /** A quote from the pasted text. Absent when the finding is that nothing was found. */
  evidence?: string;
  vars?: Record<string, string>;
}
export interface CopyPresent {
  id: CopyPresentId;
  evidence: string;
}
export type CopyCheckResult =
  { ok: false; error: CopyCheckError } | { ok: true; fixes: CopyFix[]; present: CopyPresent[] };

const PRIORITY: Record<CopyFixId, CopyPriority> = {
  nextStepMissing: "high",
  contactMissing: "high",
  areaMissing: "high",
  nextStepLate: "medium",
  areaLate: "medium",
  nameMissing: "medium",
  openingLong: "medium",
  sentenceLong: "low",
  priceMissing: "low",
  hoursMissing: "low",
};
const ORDER: CopyPriority[] = ["high", "medium", "low"];

// Words that invite a next step, in the four supported languages. Matched at a word start.
const ACTION =
  /(?<![\p{L}])(?:book|contact|call us|call now|get a quote|request a quote|order|buy|sign up|get started|schedule|zarezerwuj|rezerwuj|umów|zadzwoń|skontaktuj|napisz do nas|zamów|kup teraz|wyceń|kontakt|boka|kontakta|ring oss|beställ|köp|offert|kom igång|bestil|ring til|køb|få et tilbud|kom i gang)/iu;
const EMAIL = /[\w.+-]+@[\w-]+\.[\w.-]+/;
const PHONE = /(?:\+|00)?\d[\d\s().-]{6,}\d/;
const PRICE =
  /\d[\d\s.,]*\s?(?:kr|zł|pln|sek|dkk|nok|eur|usd|gbp|€|£|\$)(?![\p{L}])|(?:€|£|\$)\s?\d/iu;
const HOURS = /\b\d{1,2}[:.]\d{2}\s?[-\u2013]\s?\d{1,2}[:.]\d{2}\b|\b\d{1,2}\s?(?:am|pm)\b/i;

const words = (text: string) => text.split(/\s+/).filter(Boolean);
const clip = (text: string) => (text.length > 160 ? `${text.slice(0, 157).trimEnd()}…` : text);
const field = (value: string | undefined) =>
  (value ?? "").trim().replace(/\s+/g, " ").slice(0, COPY_CHECK_FIELD_MAX);

function phoneIn(text: string): string | undefined {
  // At least seven digits, so a year or a price is not read as a phone number.
  const found = text.match(new RegExp(PHONE.source, "g")) ?? [];
  return found.find((candidate) => candidate.replace(/\D/g, "").length >= 7);
}

export function checkHomepageCopy(input: {
  text: string;
  businessName?: string;
  serviceArea?: string;
}): CopyCheckResult {
  const text = input.text.replace(/\r/g, "").trim();
  if (!text) return { ok: false, error: "empty" };
  if (text.length > COPY_CHECK_MAX) return { ok: false, error: "long" };
  // A link is never opened and markup is never parsed: both are refused with a reason.
  if (/^(?:https?:\/\/|www\.)\S+$/i.test(text)) return { ok: false, error: "url" };
  if ((text.match(/<\/?[a-z][^>]*>/gi)?.length ?? 0) >= 3) return { ok: false, error: "html" };
  if (words(text).length < COPY_CHECK_MIN_WORDS) return { ok: false, error: "short" };

  const lower = text.toLowerCase();
  const sentences = text
    .split(/(?<=[.!?…])\s+|\n+/)
    .map((sentence) => sentence.trim())
    .filter(Boolean);
  const sentenceWith = (test: (sentence: string) => boolean) => sentences.find(test);
  const fixes: CopyFix[] = [];
  const present: CopyPresent[] = [];
  const fix = (id: CopyFixId, evidence?: string, vars?: Record<string, string>) =>
    fixes.push({
      id,
      priority: PRIORITY[id],
      ...(evidence ? { evidence: clip(evidence) } : {}),
      ...(vars ? { vars } : {}),
    });

  // 1. Next step.
  const action = sentenceWith((sentence) => ACTION.test(sentence));
  if (!action) fix("nextStepMissing");
  else if (text.length > 600 && text.search(ACTION) > text.length / 2) fix("nextStepLate", action);
  else present.push({ id: "nextStepOk", evidence: clip(action) });

  // 2. Contact details.
  const contact = text.match(EMAIL)?.[0] ?? phoneIn(text);
  if (contact) present.push({ id: "contactOk", evidence: contact.trim() });
  else fix("contactMissing");

  // 3. Service area, when the customer named one. A short stem tolerates inflected forms.
  const area = field(input.serviceArea);
  if (area) {
    const stem = area.toLowerCase().slice(0, Math.max(4, area.length - 2));
    const at = lower.indexOf(stem);
    const where = sentenceWith((sentence) => sentence.toLowerCase().includes(stem));
    if (at < 0 || !where) fix("areaMissing", undefined, { area });
    else if (at > 300) fix("areaLate", where, { area });
    else present.push({ id: "areaOk", evidence: clip(where) });
  }

  // 4. Business name, when given.
  const name = field(input.businessName);
  if (name) {
    const where = sentenceWith((sentence) => sentence.toLowerCase().includes(name.toLowerCase()));
    if (where) present.push({ id: "nameOk", evidence: clip(where) });
    else fix("nameMissing", undefined, { name });
  }

  // 5. Opening and sentence length.
  const [opening, ...rest] = sentences;
  if (words(opening).length > 30) fix("openingLong", opening);
  const longest = rest.reduce(
    (found, sentence) => (words(sentence).length > words(found).length ? sentence : found),
    "",
  );
  if (words(longest).length > 35) fix("sentenceLong", longest);

  // 6. Practical details customers look for.
  if (!PRICE.test(text)) fix("priceMissing");
  if (!HOURS.test(text)) fix("hoursMissing");

  fixes.sort((a, b) => ORDER.indexOf(a.priority) - ORDER.indexOf(b.priority));
  return { ok: true, fixes, present };
}
