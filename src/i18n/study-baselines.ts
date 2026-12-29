import type { OnboardingLanguage } from "@/lib/types";
const en = {
  select: "Choose a finding and its change to see earlier answers from the same study.",
  unavailable:
    "Milo could not confirm the study records. Check the selected findings and reload before choosing an answer.",
  empty: "This study has no eligible complete answer from before the change.",
  stale:
    "A selected answer no longer qualifies. Review the current answers or remove the unavailable selection.",
  excluded:
    "Some observations no longer count. Review the original answers and the proof of the change.",
  removeFinding: "Remove this finding from the selection",
  clear: "Remove unavailable selections",
};
export const baselineCopy: Record<OnboardingLanguage, typeof en> = {
  en,
  pl: {
    select:
      "Wybierz ustalenie i powiązaną zmianę, aby zobaczyć wcześniejsze odpowiedzi z tego samego badania.",
    unavailable:
      "Milo nie może potwierdzić zapisów badania. Sprawdź wybrane ustalenia i odśwież stronę przed wyborem odpowiedzi.",
    empty: "W tym badaniu nie ma pełnej odpowiedzi sprzed zmiany, która spełnia warunki.",
    stale:
      "Wybrana odpowiedź nie spełnia już warunków. Sprawdź aktualne odpowiedzi lub usuń niedostępne pozycje z wyboru.",
    excluded:
      "Część obserwacji nie spełnia już warunków. Sprawdź pierwotne odpowiedzi i potwierdzenie zmiany.",
    removeFinding: "Usuń to ustalenie z wyboru",
    clear: "Usuń niedostępne pozycje z wyboru",
  },
  sv: {
    select:
      "Välj en iakttagelse och tillhörande ändring för att se tidigare svar från samma studie.",
    unavailable:
      "Milo kunde inte bekräfta studiens uppgifter. Kontrollera dina val och ladda om sidan innan du väljer ett svar.",
    empty: "Studien saknar fullständiga svar från tiden före ändringen som uppfyller kraven.",
    stale:
      "Ett valt svar uppfyller inte längre kraven. Granska de aktuella svaren eller ta bort det otillgängliga svaret från urvalet.",
    excluded:
      "Vissa observationer räknas inte längre. Granska de ursprungliga svaren och underlaget för ändringen.",
    removeFinding: "Ta bort den här iakttagelsen från urvalet",
    clear: "Ta bort otillgängliga svar från urvalet",
  },
  da: {
    select:
      "Vælg en observation og den tilhørende ændring for at se tidligere svar fra samme undersøgelse.",
    unavailable:
      "Milo kunne ikke bekræfte undersøgelsens oplysninger. Kontrollér dine valg, og genindlæs siden, før du vælger et svar.",
    empty: "Undersøgelsen har ingen fuldstændige svar fra før ændringen, der opfylder kravene.",
    stale:
      "Et valgt svar opfylder ikke længere kravene. Gennemgå de aktuelle svar, eller fjern det utilgængelige svar fra dit valg.",
    excluded:
      "Nogle observationer tæller ikke længere. Gennemgå de oprindelige svar og dokumentationen for ændringen.",
    removeFinding: "Fjern denne observation fra valget",
    clear: "Fjern utilgængelige svar fra valget",
  },
};
