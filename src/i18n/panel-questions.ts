import { useAppLanguage } from "@/i18n";
import type { OnboardingLanguage } from "@/lib/types";

export const panelQuestionCopy = {
  en: {
    choose: "Choose a saved question",
    unavailable: "This revision is unavailable. Choose a saved revision or remove this row.",
    duplicate: "This question is already selected. Choose another question or remove this row.",
  },
  pl: {
    choose: "Wybierz zapisane pytanie",
    unavailable: "Ta wersja jest niedostępna. Wybierz zapisaną wersję lub usuń ten wiersz.",
    duplicate: "To pytanie jest już wybrane. Wybierz inne pytanie lub usuń ten wiersz.",
  },
  sv: {
    choose: "Välj en sparad fråga",
    unavailable:
      "Den här versionen är inte tillgänglig. Välj en sparad version eller ta bort raden.",
    duplicate: "Frågan är redan vald. Välj en annan fråga eller ta bort raden.",
  },
  da: {
    choose: "Vælg et gemt spørgsmål",
    unavailable: "Denne version er ikke tilgængelig. Vælg en gemt version, eller fjern rækken.",
    duplicate: "Spørgsmålet er allerede valgt. Vælg et andet spørgsmål, eller fjern rækken.",
  },
} satisfies Record<OnboardingLanguage, Record<"choose" | "unavailable" | "duplicate", string>>;

export function usePanelQuestionCopy() {
  return panelQuestionCopy[useAppLanguage()];
}
