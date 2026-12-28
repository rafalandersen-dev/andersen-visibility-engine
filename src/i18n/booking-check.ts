import type { OnboardingLanguage } from "@/lib/types";
const en = {
  check: "Check booking",
  checking: "Checking the publication queue…",
  unknown:
    "Milo could not verify the queue. Check again before sending or scheduling. If this continues, refresh after saving your work.",
  unsaved: "Save your changes to check the publication queue.",
  empty: "No active booking found. Check the destination separately to confirm delivery.",
  active: "Cancel the booking before sending manually.",
  legacy:
    "The time matches an older booking. Milo will check its identity again before cancellation.",
  conflict:
    "The queue and editor disagree. Save your changes and refresh. If they still differ, contact support before taking further action.",
  cancelled: "The previous booking is marked cancelled. No active booking was found.",
  pending: "Queued",
  publishing: "Publication in progress",
  review_required: "Waiting for review",
  interrupted:
    "Milo could not confirm the booking. Open Publish and check the queue before trying again.",
  previousSend:
    "Milo paused this action because an earlier publication is unconfirmed. Check the destination site and publication history before trying again.",
  cancelUnknown: "Milo could not confirm cancellation. Check the queue before trying again.",
};
type Copy = Record<keyof typeof en, string>;
export const bookingCopy: Record<OnboardingLanguage, Copy> = {
  en,
  pl: {
    check: "Sprawdź termin",
    checking: "Sprawdzanie kolejki publikacji…",
    unknown:
      "Nie udało się sprawdzić kolejki. Sprawdź ją ponownie przed wysłaniem lub zaplanowaniem publikacji. Jeśli problem nie ustąpi, zapisz zmiany i odśwież stronę.",
    unsaved: "Zapisz zmiany, aby sprawdzić kolejkę publikacji.",
    empty: "Brak aktywnego terminu. Sprawdź na stronie docelowej, czy artykuł został opublikowany.",
    active: "Przed ręcznym wysłaniem anuluj termin publikacji.",
    legacy:
      "Czas zgadza się ze starszym terminem. Przed anulowaniem Milo ponownie sprawdzi, czy to ten sam termin.",
    conflict:
      "Kolejka i edytor pokazują różne dane. Zapisz zmiany i odśwież stronę. Jeśli nadal widzisz różnice, skontaktuj się z pomocą techniczną.",
    cancelled: "Poprzedni termin ma status anulowany. Nie znaleziono aktywnego terminu.",
    pending: "W kolejce",
    publishing: "Publikowanie w toku",
    review_required: "Czeka na sprawdzenie",
    interrupted:
      "Milo nie potwierdził terminu. Otwórz panel publikacji i sprawdź kolejkę przed kolejną próbą.",
    previousSend:
      "Milo wstrzymało tę czynność, ponieważ nie ma potwierdzenia wcześniejszej publikacji. Przed kolejną próbą sprawdź stronę docelową i historię publikacji.",
    cancelUnknown: "Milo nie potwierdził anulowania. Sprawdź kolejkę przed kolejną próbą.",
  },
  sv: {
    check: "Kontrollera bokningen",
    checking: "Kontrollerar publiceringskön…",
    unknown:
      "Milo kunde inte kontrollera kön. Kontrollera igen innan du skickar eller schemalägger. Om problemet kvarstår, spara och uppdatera sidan.",
    unsaved: "Spara dina ändringar för att kontrollera publiceringskön.",
    empty: "Ingen aktiv bokning hittades. Kontrollera på webbplatsen om artikeln har publicerats.",
    active: "Avboka publiceringen innan du skickar manuellt.",
    legacy:
      "Tiden stämmer med en äldre bokning. Milo kontrollerar att det är rätt bokning före avbokning.",
    conflict:
      "Kön och redigeraren visar olika uppgifter. Spara och uppdatera sidan. Kontakta supporten om uppgifterna fortfarande skiljer sig.",
    cancelled: "Den tidigare bokningen är markerad som avbokad. Ingen aktiv bokning hittades.",
    pending: "I kö",
    publishing: "Publicering pågår",
    review_required: "Väntar på granskning",
    interrupted:
      "Milo kunde inte bekräfta bokningen. Öppna publiceringspanelen och kontrollera kön innan du försöker igen.",
    previousSend:
      "Milo har pausat åtgärden eftersom en tidigare publicering inte har bekräftats. Kontrollera webbplatsen och publiceringshistoriken innan du försöker igen.",
    cancelUnknown: "Milo kunde inte bekräfta avbokningen. Kontrollera kön innan du försöker igen.",
  },
  da: {
    check: "Tjek planlægningen",
    checking: "Tjekker udgivelseskøen…",
    unknown:
      "Milo kunne ikke tjekke køen. Tjek igen, før du sender eller planlægger. Gem og opdater siden, hvis problemet fortsætter.",
    unsaved: "Gem dine ændringer for at tjekke udgivelseskøen.",
    empty: "Ingen aktiv planlægning fundet. Tjek på hjemmesiden, om artiklen er udgivet.",
    active: "Annuller den planlagte udgivelse, før du sender manuelt.",
    legacy:
      "Tidspunktet passer med en ældre planlægning. Milo tjekker igen, at det er den rigtige udgivelse, før du annullerer.",
    conflict:
      "Køen og editoren viser forskellige oplysninger. Gem og opdater siden. Kontakt support, hvis oplysningerne stadig er forskellige.",
    cancelled:
      "Den tidligere planlægning er markeret som annulleret. Ingen aktiv planlægning fundet.",
    pending: "I kø",
    publishing: "Udgivelse i gang",
    review_required: "Afventer gennemgang",
    interrupted:
      "Milo kunne ikke bekræfte planlægningen. Åbn udgivelsespanelet, og tjek køen, før du prøver igen.",
    previousSend:
      "Milo har sat handlingen på pause, fordi en tidligere udgivelse ikke er bekræftet. Tjek hjemmesiden og udgivelseshistorikken, før du prøver igen.",
    cancelUnknown: "Milo kunne ikke bekræfte annulleringen. Tjek køen, før du prøver igen.",
  },
};
