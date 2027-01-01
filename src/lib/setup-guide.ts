import type { OnboardingLanguage } from "@/lib/types";

// Stable public bookmarks. Only the position in the guide belongs in this URL.
export const guideSteps = [
  "market",
  "website",
  "profile",
  "offer",
  "competitors",
  "goal",
  "review",
] as const;
export type GuideStep = (typeof guideSteps)[number];

export const guideLabel = {
  en: "Setup guide",
  pl: "Instrukcja konfiguracji",
  sv: "Startguide",
  da: "Opsætningsguide",
} satisfies Record<OnboardingLanguage, string>;

export function guideFragment(step: number) {
  const key =
    Number.isInteger(step) && step >= 1 && step <= guideSteps.length
      ? guideSteps[step - 1]
      : guideSteps[0];
  return "#setup-" + key;
}

export function guideHref(step: number) {
  return "/demo-script" + guideFragment(step);
}

export function readGuideStep(hash: string) {
  const index = guideSteps.findIndex((_, i) => hash === guideFragment(i + 1));
  return index < 0 ? 1 : index + 1;
}

// Never copy a signed preview URL or any account-specific query parameters.
export function publicGuideLink(step: number) {
  return "https://milogrowth.com" + guideHref(step);
}
