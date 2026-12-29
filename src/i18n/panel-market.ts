import type { OnboardingLanguage } from "@/lib/types";

export const panelMarketCopy = {
  en: {
    label: "Question market",
    conflict:
      "This question targets a different market. Choose another question or correct the study market.",
    unverified:
      "Milo can’t confirm that the marked questions cover the same area as the study. Check the markets before comparing results.",
  },
  pl: {
    label: "Rynek pytania",
    conflict: "To pytanie dotyczy innego rynku. Wybierz inne pytanie lub popraw rynek badania.",
    unverified:
      "Milo nie może potwierdzić, że zaznaczone pytania dotyczą tego samego obszaru co badanie. Sprawdź rynki przed porównaniem wyników.",
  },
  sv: {
    label: "Frågans marknad",
    conflict: "Frågan gäller en annan marknad. Välj en annan fråga eller ändra studiens marknad.",
    unverified:
      "Milo kan inte bekräfta att de markerade frågorna gäller samma område som studien. Kontrollera marknaderna innan du jämför resultaten.",
  },
  da: {
    label: "Spørgsmålets marked",
    conflict:
      "Spørgsmålet gælder et andet marked. Vælg et andet spørgsmål, eller ret undersøgelsens marked.",
    unverified:
      "Milo kan ikke bekræfte, at de markerede spørgsmål dækker samme område som undersøgelsen. Tjek markederne, før du sammenligner resultaterne.",
  },
} satisfies Record<OnboardingLanguage, Record<"label" | "conflict" | "unverified", string>>;
