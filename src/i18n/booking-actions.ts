import type { OnboardingLanguage } from "@/lib/types";

export const bookingActionCopy = {
  en: {
    cancelBeforeDelete: "Cancel the scheduled publication before deleting this article. If publishing has started, wait for the outcome.",
    deleteUnconfirmed: "Deletion could not be confirmed. Refresh and check the article before trying again.",
    bookingUnknown: "Milo could not confirm the new time. Check the queue before scheduling again.",
    cancelUnknown: "Milo could not confirm cancellation. Check the queue before trying again.",
  },
  pl: {
    cancelBeforeDelete: "Zanim usuniesz artykuł, anuluj zaplanowaną publikację. Jeśli publikacja już trwa, poczekaj na jej wynik.",
    deleteUnconfirmed: "Nie udało się potwierdzić usunięcia. Odśwież widok i sprawdź artykuł przed kolejną próbą.",
    bookingUnknown: "Milo nie potwierdził nowego terminu. Sprawdź kolejkę, zanim ponownie zaplanujesz publikację.",
    cancelUnknown: "Milo nie potwierdził anulowania. Sprawdź kolejkę przed kolejną próbą.",
  },
  sv: {
    cancelBeforeDelete: "Avbryt den schemalagda publiceringen innan du tar bort artikeln. Om publiceringen redan har börjat, vänta tills den är klar.",
    deleteUnconfirmed: "Det gick inte att bekräfta borttagningen. Uppdatera sidan och kontrollera artikeln innan du försöker igen.",
    bookingUnknown: "Milo kunde inte bekräfta den nya tiden. Kontrollera kön innan du schemalägger igen.",
    cancelUnknown: "Milo kunde inte bekräfta avbokningen. Kontrollera kön innan du försöker igen.",
  },
  da: {
    cancelBeforeDelete: "Annuller den planlagte udgivelse, før du sletter artiklen. Hvis udgivelsen er i gang, skal du vente, til den er færdig.",
    deleteUnconfirmed: "Sletningen kunne ikke bekræftes. Opdater siden, og tjek artiklen, før du prøver igen.",
    bookingUnknown: "Milo kunne ikke bekræfte det nye tidspunkt. Tjek køen, før du planlægger igen.",
    cancelUnknown: "Milo kunne ikke bekræfte annulleringen. Tjek køen, før du prøver igen.",
  },
} satisfies Record<OnboardingLanguage, {
  cancelBeforeDelete: string;
  deleteUnconfirmed: string;
  bookingUnknown: string;
  cancelUnknown: string;
}>;
