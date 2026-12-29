import type { OnboardingLanguage } from "@/lib/types";
type Copy = {
  retry: string;
  read: string;
  create: string;
  revoke: string;
  hide: string;
  refresh: string;
};
export const connectionCopy: Record<OnboardingLanguage, Copy> = {
  en: {
    retry: "Try again",
    refresh: "Refresh list",
    read: "We couldn’t verify the active tokens. Check the list again.",
    create:
      "A token may have been created. Check the list and revoke any unused token before creating another.",
    revoke: "Revocation wasn’t confirmed. Check the list again. The token may still work.",
    hide: "Hide token",
  },
  pl: {
    retry: "Spróbuj ponownie",
    refresh: "Odśwież listę",
    read: "Nie udało się potwierdzić aktywnych tokenów. Sprawdź listę ponownie.",
    create:
      "Token mógł zostać utworzony. Przed utworzeniem kolejnego sprawdź listę i unieważnij nieużywane tokeny.",
    revoke: "Nie potwierdzono unieważnienia. Sprawdź listę ponownie. Token może nadal działać.",
    hide: "Ukryj token",
  },
  sv: {
    retry: "Försök igen",
    refresh: "Uppdatera listan",
    read: "Det gick inte att bekräfta vilka token som är aktiva. Kontrollera listan igen.",
    create:
      "En token kan ha skapats. Kontrollera listan och återkalla oanvända token innan du skapar en ny.",
    revoke:
      "Återkallelsen kunde inte bekräftas. Kontrollera listan igen. Din token kan fortfarande fungera.",
    hide: "Dölj token",
  },
  da: {
    retry: "Prøv igen",
    refresh: "Opdater listen",
    read: "Vi kunne ikke bekræfte, hvilke tokens der er aktive. Tjek listen igen.",
    create:
      "Der kan være oprettet en token. Tjek listen, og tilbagekald ubrugte tokens, før du opretter en ny.",
    revoke: "Tilbagekaldelsen blev ikke bekræftet. Tjek listen igen. Din token kan stadig virke.",
    hide: "Skjul token",
  },
};
