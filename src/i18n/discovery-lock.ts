import type { OnboardingLanguage } from "@/lib/types";

export const discoveryLockCopy = {
  en: {
    notice:
      "This project already has a locked discovery panel. Only one can be locked per project. You can still view previous answers and edit drafts. Saving another draft won’t start a new round.",
    draftOnly: "Discovery drafts can be saved but cannot be locked again in this project.",
  },
  pl: {
    notice:
      "W tym projekcie jest już zablokowany panel odkrywania. Można zablokować tylko jeden taki panel na projekt. Nadal możesz przeglądać wcześniejsze odpowiedzi i edytować szkice. Zapisanie kolejnego szkicu nie rozpocznie nowej rundy.",
    draftOnly:
      "Możesz zapisać szkic panelu odkrywania, ale w tym projekcie nie można go już zablokować.",
  },
  sv: {
    notice:
      "Det här projektet har redan en låst upptäcktspanel. Du kan bara låsa en sådan panel per projekt. Du kan fortfarande läsa tidigare svar och redigera utkast. En ny omgång startar inte när du sparar ett utkast.",
    draftOnly:
      "Du kan spara utkast till upptäcktspaneler, men du kan inte låsa fler i det här projektet.",
  },
  da: {
    notice:
      "Dette projekt har allerede et låst opdagelsespanel. Du kan kun låse ét sådant panel pr. projekt. Du kan stadig se tidligere svar og redigere kladder. Når du gemmer en kladde, starter der ikke en ny runde.",
    draftOnly:
      "Du kan gemme kladder til opdagelsespaneler, men du kan ikke låse flere i dette projekt.",
  },
} satisfies Record<OnboardingLanguage, { notice: string; draftOnly: string }>;
