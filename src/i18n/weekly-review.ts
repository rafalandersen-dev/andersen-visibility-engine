export const weeklyReview = {
  en: {
    conflict: "The saved settings changed. Compare them with your edit before continuing.",
    unknown:
      "Milo could not confirm the change. Refresh to check the latest settings without sending it again.",
    observed:
      "The latest settings match your edit. Milo could not confirm which request saved them.",
    adopt: "Use latest saved settings",
    stored: "Latest saved settings",
    cancel:
      "Milo could not verify that preparation stopped for this time. Refresh to check. Publication schedules are separate.",
    cancelled: "Preparation stopped for this time. Check publication schedules separately.",
    check: "Use latest state",
  },
  pl: {
    conflict: "Zapisane ustawienia zmieniły się. Przed kontynuacją porównaj je ze swoimi zmianami.",
    unknown:
      "Milo nie może potwierdzić zmiany. Odśwież, aby sprawdzić ustawienia bez ponownego wysyłania.",
    observed:
      "Zapisane ustawienia są zgodne z Twoimi zmianami. Nie wiadomo, które żądanie je zapisało.",
    adopt: "Użyj ostatnich zapisanych ustawień",
    stored: "Ostatnio zapisane ustawienia",
    cancel:
      "Milo nie może potwierdzić zatrzymania przygotowań na tę godzinę. Odśwież dane. Harmonogram publikacji jest oddzielny.",
    cancelled: "Zatrzymano przygotowania na tę godzinę. Sprawdź oddzielnie harmonogram publikacji.",
    check: "Użyj bieżącego stanu",
  },
  sv: {
    conflict:
      "De sparade inställningarna har ändrats. Jämför dem med dina ändringar innan du fortsätter.",
    unknown:
      "Milo kunde inte bekräfta ändringen. Uppdatera för att kontrollera inställningarna utan att skicka igen.",
    observed:
      "Inställningarna matchar dina ändringar. Milo kunde inte bekräfta vilken begäran som sparade dem.",
    adopt: "Använd de senast sparade inställningarna",
    stored: "Senast sparade inställningar",
    cancel:
      "Milo kunde inte bekräfta att förberedelserna för den här tiden har stoppats. Uppdatera för att kontrollera. Publicering schemaläggs separat.",
    cancelled:
      "Förberedelserna för den här tiden stoppades. Kontrollera publiceringsschemat separat.",
    check: "Använd aktuellt läge",
  },
  da: {
    conflict:
      "De gemte indstillinger er ændret. Sammenlign dem med dine ændringer, før du fortsætter.",
    unknown:
      "Milo kunne ikke bekræfte ændringen. Opdater for at kontrollere indstillingerne uden at sende igen.",
    observed:
      "Indstillingerne svarer til dine ændringer. Milo kunne ikke bekræfte, hvilken anmodning der gemte dem.",
    adopt: "Brug de senest gemte indstillinger",
    stored: "Senest gemte indstillinger",
    cancel:
      "Milo kunne ikke bekræfte, at forberedelsen til dette tidspunkt er stoppet. Opdater for at kontrollere. Udgivelser planlægges separat.",
    cancelled: "Forberedelsen til dette tidspunkt er stoppet. Kontrollér udgivelsesplanen separat.",
    check: "Brug den aktuelle status",
  },
} as const;
