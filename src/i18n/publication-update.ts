import type { OnboardingLanguage } from "@/lib/types";

const en = {
  failure:
    "Check the destination and its publication history. If this was an update, look for the latest changes. Don’t send again if you’re unsure.",
  title: "Check the latest update",
  reminder:
    "The original page may still be online. Check the live page and its publication history for the latest changes. If you’re unsure, don’t send or schedule the update again.",
  savedTime: "Saved update time",
  error: "The scheduler reported an update error",
};
export const publicationUpdateCopy: Record<OnboardingLanguage, typeof en> = {
  en,
  pl: {
    failure:
      "Sprawdź stronę docelową i historię publikacji. Jeśli to aktualizacja, poszukaj najnowszych zmian. W razie wątpliwości nie wysyłaj ponownie.",
    title: "Sprawdź ostatnią aktualizację",
    reminder:
      "Poprzednia wersja strony może nadal być dostępna. Sprawdź najnowsze zmiany na stronie i w historii publikacji. W razie wątpliwości nie wysyłaj ani nie planuj aktualizacji ponownie.",
    savedTime: "Zapisany termin aktualizacji",
    error: "Harmonogram zgłosił błąd aktualizacji",
  },
  sv: {
    failure:
      "Kontrollera målsidan och publiceringshistoriken. Om det gäller en uppdatering, leta efter de senaste ändringarna. Skicka inte igen om du är osäker.",
    title: "Kontrollera den senaste uppdateringen",
    reminder:
      "Den tidigare versionen av sidan kan fortfarande vara publicerad. Kontrollera de senaste ändringarna på sidan och i publiceringshistoriken. Om du är osäker ska du inte skicka eller schemalägga uppdateringen igen.",
    savedTime: "Sparad tid för uppdateringen",
    error: "Schemaläggaren rapporterade ett fel vid uppdateringen",
  },
  da: {
    failure:
      "Tjek målsiden og udgivelseshistorikken. Hvis det var en opdatering, så se efter de seneste ændringer. Send ikke igen, hvis du er i tvivl.",
    title: "Tjek den seneste opdatering",
    reminder:
      "Den tidligere version af siden kan stadig være online. Tjek de seneste ændringer på siden og i udgivelseshistorikken. Hvis du er i tvivl, så undlad at sende eller planlægge opdateringen igen.",
    savedTime: "Gemt tidspunkt for opdateringen",
    error: "Der opstod en fejl ved den planlagte opdatering",
  },
};
