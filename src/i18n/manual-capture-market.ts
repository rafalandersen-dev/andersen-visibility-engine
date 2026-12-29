import type { OnboardingLanguage } from "@/lib/types";

type MarketCopy = {
  question: string;
  panel: string;
  slot: string;
  prompt_market_conflict: string;
  prompt_market_unverified: string;
};

export const manualCaptureMarketCopy = {
  en: {
    question: "Question market",
    panel: "Panel market",
    slot: "different market",
    prompt_market_conflict: "The question and the panel target different markets.",
    prompt_market_unverified:
      "Milo cannot confirm that the markets match. This answer cannot support a comparison.",
  },
  pl: {
    question: "Rynek pytania",
    panel: "Rynek panelu",
    slot: "inny rynek",
    prompt_market_conflict: "Pytanie i panel dotyczą różnych rynków.",
    prompt_market_unverified:
      "Milo nie może potwierdzić zgodności rynków. Tej odpowiedzi nie można użyć do porównania.",
  },
  sv: {
    question: "Frågans marknad",
    panel: "Panelens marknad",
    slot: "annan marknad",
    prompt_market_conflict: "Frågan och panelen gäller olika marknader.",
    prompt_market_unverified:
      "Milo kan inte bekräfta att marknaderna stämmer överens. Svaret kan inte användas för en jämförelse.",
  },
  da: {
    question: "Spørgsmålets marked",
    panel: "Panelets marked",
    slot: "andet marked",
    prompt_market_conflict: "Spørgsmålet og panelet vedrører forskellige markeder.",
    prompt_market_unverified:
      "Milo kan ikke bekræfte, at markederne er ens. Svaret kan ikke bruges til en sammenligning.",
  },
} satisfies Record<OnboardingLanguage, MarketCopy>;

export function captureMarketDeviation(language: OnboardingLanguage, code: string) {
  return code === "prompt_market_conflict" || code === "prompt_market_unverified"
    ? manualCaptureMarketCopy[language][code]
    : null;
}
