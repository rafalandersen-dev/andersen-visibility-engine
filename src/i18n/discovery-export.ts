import type { OnboardingLanguage } from "@/lib/types";

const en = {
  action: "Download study counts",
  preview: "Counts in the file",
  unassigned: "Excluded attempts with no matching question and round · {count}",
  hint: "JSON for this version only. Includes observation counts and outcomes, with no answers or identifiers. Complete answers alone do not establish mentions or citations.",
  busy: "Checking the latest counts…",
  error: "The latest counts could not be verified. Check your sign-in and project, then try again.",
  changed: "The counts changed. Review the latest figures below before downloading.",
  minimum: "At least {count} deleted observations",
  saved: "Download requested.",
};
export const discoveryExportCopy: Record<OnboardingLanguage, typeof en> = {
  en,
  pl: {
    action: "Pobierz podsumowanie badania",
    preview: "Dane w pliku",
    unassigned: "Wykluczone próby bez przypisanego pytania i rundy · {count}",
    hint: "Plik JSON tylko dla tej wersji. Zawiera liczby obserwacji i ich wyniki, bez odpowiedzi i identyfikatorów. Kompletna odpowiedź sama w sobie nie potwierdza wzmianki ani cytowania.",
    busy: "Sprawdzanie najnowszych danych…",
    error:
      "Nie udało się potwierdzić aktualnych liczb. Sprawdź logowanie i projekt, a następnie spróbuj ponownie.",
    changed: "Liczby się zmieniły. Przed pobraniem sprawdź najnowsze dane poniżej.",
    minimum: "Usunięte obserwacje · co najmniej {count}",
    saved: "Zlecono pobranie pliku.",
  },
  sv: {
    action: "Hämta studiesammanställning",
    preview: "Antal i filen",
    unassigned: "Uteslutna försök som inte kunde kopplas till en fråga och omgång · {count}",
    hint: "JSON för den här versionen. Filen visar antalet observationer och deras utfall, utan svar eller identifierare. Ett komplett svar visar inte i sig om företaget nämns eller anges som källa.",
    busy: "Kontrollerar de senaste uppgifterna…",
    error:
      "Det gick inte att bekräfta de senaste uppgifterna. Kontrollera din inloggning och ditt projekt och försök igen.",
    changed: "Antalen har ändrats. Granska de senaste uppgifterna nedan innan du hämtar filen.",
    minimum: "Minst {count} raderade observationer",
    saved: "Nedladdning begärd.",
  },
  da: {
    action: "Hent undersøgelsens tal",
    preview: "Tal i filen",
    unassigned: "Udeladte forsøg, der ikke kunne knyttes til et spørgsmål og en runde · {count}",
    hint: "JSON for denne version. Filen indeholder observationstal og udfald uden svar eller identifikatorer. Et fuldstændigt svar bekræfter ikke i sig selv en omtale eller en kildehenvisning.",
    busy: "Kontrollerer de seneste tal…",
    error: "De seneste tal kunne ikke bekræftes. Kontrollér dit login og projekt, og prøv igen.",
    changed: "Tallene er ændret. Gennemgå de nyeste tal nedenfor, før du henter filen.",
    minimum: "Mindst {count} slettede observationer",
    saved: "Download anmodet.",
  },
};
