import type { OnboardingLanguage } from "@/lib/types";

export const studyGuardCopy = {
  en: {
    finalBoundary:
      "The final week ends at a time that the Stockholm clock skips or repeats. Choose a different hour for the weekly rounds.",
    documentTooLarge:
      "This record exceeds 90,000 bytes. The limit includes the question, answer, citations, context and analysis. Keep the original answer and citations intact. Nothing has been cut or sent.",
  },
  pl: {
    finalBoundary:
      "Ostatni tydzień kończy się o godzinie, która przy zmianie czasu w Sztokholmie nie występuje lub występuje dwukrotnie. Wybierz inną godzinę cotygodniowych rund.",
    documentTooLarge:
      "Zapis przekracza 90 000 bajtów. Limit obejmuje pytanie, odpowiedź, cytowania, kontekst i analizę. Zachowaj oryginalną odpowiedź i wszystkie cytowania. Niczego nie skrócono ani nie wysłano.",
  },
  sv: {
    finalBoundary:
      "Den sista veckan slutar vid ett klockslag som hoppas över eller inträffar två gånger när tiden ställs om i Stockholm. Välj ett annat klockslag för de veckovisa omgångarna.",
    documentTooLarge:
      "Posten är större än 90 000 byte. Gränsen gäller frågan, svaret, källhänvisningarna, sammanhanget och analysen tillsammans. Behåll hela det ursprungliga svaret och alla källhänvisningar. Inget har kortats ned eller skickats.",
  },
  da: {
    finalBoundary:
      "Den sidste uge slutter på et tidspunkt, som springes over eller forekommer to gange, når uret stilles om i Stockholm. Vælg et andet tidspunkt for de ugentlige runder.",
    documentTooLarge:
      "Registreringen fylder mere end 90.000 byte. Grænsen omfatter spørgsmål, svar, kildehenvisninger, kontekst og analyse. Behold hele det oprindelige svar og alle kildehenvisninger. Intet er forkortet eller sendt.",
  },
} satisfies Record<OnboardingLanguage, { finalBoundary: string; documentTooLarge: string }>;
