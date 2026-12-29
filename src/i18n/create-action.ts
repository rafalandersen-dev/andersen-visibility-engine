import type { OnboardingLanguage } from "@/lib/types";
type Messages = { uncertain: string; recent: string; created: string; open: string; blank: string };
export const creationCopy: Record<OnboardingLanguage, Messages> = {
  en: {
    uncertain:
      "Milo could not confirm the result. Check recent generations first. A new AI request may use more of your allowance.",
    recent: "Check recent generations",
    created: "The draft was created, but the editor did not open.",
    open: "Open created draft",
    blank:
      "Milo could not confirm the blank draft was saved. Check your drafts before starting another.",
  },
  pl: {
    uncertain:
      "Milo nie może potwierdzić wyniku. Najpierw sprawdź ostatnie wyniki. Nowe zapytanie do AI może zużyć kolejną część limitu.",
    recent: "Sprawdź ostatnie wyniki",
    created: "Szkic powstał, ale nie udało się otworzyć edytora.",
    open: "Otwórz utworzony szkic",
    blank:
      "Milo nie może potwierdzić zapisania pustego szkicu. Sprawdź szkice przed utworzeniem kolejnego.",
  },
  sv: {
    uncertain:
      "Milo kunde inte bekräfta resultatet. Kontrollera de senaste genereringarna först. En ny AI-förfrågan kan förbruka mer av din kvot.",
    recent: "Kontrollera senaste genereringar",
    created: "Utkastet skapades men redigeraren öppnades inte.",
    open: "Öppna det skapade utkastet",
    blank:
      "Milo kunde inte bekräfta att det tomma utkastet sparades. Kontrollera dina utkast innan du skapar ett nytt.",
  },
  da: {
    uncertain:
      "Milo kunne ikke bekræfte resultatet. Tjek de seneste genereringer først. En ny AI-anmodning kan bruge mere af din kvote.",
    recent: "Tjek seneste genereringer",
    created: "Kladden blev oprettet, men editoren åbnede ikke.",
    open: "Åbn den oprettede kladde",
    blank:
      "Milo kunne ikke bekræfte, at den tomme kladde blev gemt. Tjek dine kladder, før du opretter en ny.",
  },
};
