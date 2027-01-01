import type { OnboardingLanguage } from "@/lib/types";

type Actions = { editor: string; plan: string; unavailable: string; untitled: string };
export const articleActions: Record<OnboardingLanguage, Actions> = {
  en: {
    editor: "Open article",
    plan: "Draft missing · Open in Plan",
    unavailable: "Article unavailable",
    untitled: "Untitled article",
  },
  pl: {
    editor: "Otwórz artykuł",
    plan: "Brak szkicu · Otwórz w Planie",
    unavailable: "Artykuł niedostępny",
    untitled: "Artykuł bez tytułu",
  },
  sv: {
    editor: "Öppna artikel",
    plan: "Utkast saknas · Öppna i Plan",
    unavailable: "Artikeln är inte tillgänglig",
    untitled: "Artikel utan rubrik",
  },
  da: {
    editor: "Åbn artikel",
    plan: "Kladde mangler · Åbn i Plan",
    unavailable: "Artiklen er ikke tilgængelig",
    untitled: "Artikel uden titel",
  },
};
