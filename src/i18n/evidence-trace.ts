// Active interface languages only. Older catalog snapshots stay unchanged.
import type { OnboardingLanguage } from "@/lib/types";
export const evidenceTrace = {
  en: {
    mentioned: "Name found",
    unmentioned: "Name missing",
    unmeasured: "Mention unknown",
    group: "All answers in this group",
    literal:
      "These counts check the exact business name. A name alone doesn’t confirm a recommendation.",
    absent: "Show answers without a citation to",
    unreadable: "No visible answer text",
    unreadableHelp:
      "This record contains no visible answer text. It stays in history and is excluded from the results.",
    same: "Some records have the same capture time, answer and sources. Check the originals before using these counts. Each saved record is counted separately.",
    conflict:
      "Saved question details differ for the same revision. Check the original answers before comparing results.",
    showing: "Matching answers",
  },
  pl: {
    mentioned: "Nazwa występuje",
    unmentioned: "Brak nazwy",
    unmeasured: "Wzmianka nieznana",
    group: "Wszystkie odpowiedzi w grupie",
    literal: "Sprawdzamy dokładną nazwę firmy. Sama wzmianka nie potwierdza rekomendacji.",
    absent: "Pokaż odpowiedzi bez cytowania domeny",
    unreadable: "Brak widocznej treści odpowiedzi",
    unreadableHelp:
      "Ten zapis nie zawiera widocznej treści odpowiedzi. Pozostaje w historii i nie wlicza się do wyników.",
    same: "Niektóre wpisy mają tę samą godzinę zapisu, treść i źródła. Sprawdź oryginały przed użyciem wyników. Każdy zapis jest liczony osobno.",
    conflict:
      "Zapisane dane pytania różnią się w ramach tej samej wersji. Przed porównaniem sprawdź oryginalne odpowiedzi.",
    showing: "Pasujące odpowiedzi",
  },
  sv: {
    mentioned: "Namnet finns med",
    unmentioned: "Namnet saknas",
    unmeasured: "Okänt om namnet nämns",
    group: "Alla svar i gruppen",
    literal:
      "Vi söker efter det exakta företagsnamnet. Ett omnämnande räcker inte för att visa att företaget rekommenderas.",
    absent: "Visa svar utan hänvisning till",
    unreadable: "Synlig svarstext saknas",
    unreadableHelp:
      "Posten saknar synlig svarstext. Den finns kvar i historiken och räknas inte med i resultaten.",
    same: "Vissa poster har samma tidpunkt, svar och källor. Kontrollera originalen innan du använder resultaten. Varje sparad post räknas separat.",
    conflict:
      "Uppgifterna om samma frågeversion skiljer sig åt. Kontrollera de ursprungliga svaren innan du jämför resultaten.",
    showing: "Matchande svar",
  },
  da: {
    mentioned: "Navnet er med",
    unmentioned: "Navnet mangler",
    unmeasured: "Uviss omtale",
    group: "Alle svar i gruppen",
    literal:
      "Vi søger efter virksomhedens præcise navn. En omtale alene bekræfter ikke en anbefaling.",
    absent: "Vis svar uden henvisning til",
    unreadable: "Ingen synlig svartekst",
    unreadableHelp:
      "Posten har ingen synlig svartekst. Den bliver i historikken og tæller ikke med i resultaterne.",
    same: "Nogle poster har samme tidspunkt, svar og kilder. Tjek originalerne, før du bruger resultaterne. Hver gemt post tæller separat.",
    conflict:
      "Oplysningerne om samme version af spørgsmålet er forskellige. Tjek de oprindelige svar, før du sammenligner resultaterne.",
    showing: "Matchende svar",
  },
} satisfies Record<OnboardingLanguage, Record<string, string>>;

export function evidenceDeviation(locale: OnboardingLanguage, code: string) {
  return code === "answer_invisible" ? evidenceTrace[locale].unreadableHelp : undefined;
}
