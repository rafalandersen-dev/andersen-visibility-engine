import { en } from "../en";

// Use the reviewed English consent wording until staged translations reflect the new clients and permissions.
const fallbackKeys = [
  "claude.chatgpt.heading",
  "claude.chatgpt.steps",
  "claude.chatgpt.pilot",
  "claude.chatgpt.unverified",
  "claude.chatgpt.link",
  "claude.chatgpt.disabled",
  "claude.chatgpt.unknown",
  "connect.intro.elevated",
  "connect.accountScope",
  "connect.clientSelfDeclared",
  "connect.pilotDecline",
  "claude.title",
  "claude.accountNote",
  "claude.apps.subtitle",
  "claude.apps.revokeTitle",
  "claude.apps.revokeBody",
  "connect.badge",
  "connect.title",
  "connect.intro",
  "connect.canTitle",
  "connect.cannotTitle",
  "connect.footer",
  "connect.error.restart",
  "connect.error.generic",
] as const;

export const stagedConsentFallback = Object.freeze(
  Object.fromEntries(fallbackKeys.map((key) => [key, en[key]])),
);

// SHA-256 of the sorted English configuration entries; recomputed by the staged catalog tests.
export const STAGED_CONFIGURATION_SOURCE_HASH =
  "2411b34f16d5788a7083c7f3ee6855edffaa3f6420d7c8342c082857da938274";

export function stagedConfiguration(translated: Readonly<Record<string, string>>) {
  return Object.freeze({ ...translated, ...stagedConsentFallback });
}
