import type { OnboardingLanguage } from "@/lib/types";

const en = {
  title: "Choose a project",
  hint: "You’ll review the app’s permissions before granting access.",
  projects: "Your projects",
  review: "Review permissions",
  busy: "Preparing your review…",
  empty: "This account has no projects to choose from.",
  changed: "The request or project changed. Start a new request to continue.",
  error: "Milo couldn’t prepare the review. Start a new request.",
};
export const projectAccessChooserCopy = {
  en,
  pl: {
    title: "Wybierz projekt",
    hint: "Przed udzieleniem dostępu sprawdzisz uprawnienia aplikacji.",
    projects: "Twoje projekty",
    review: "Sprawdź uprawnienia",
    busy: "Przygotowujemy listę uprawnień…",
    empty: "Na tym koncie nie ma projektów do wyboru.",
    changed: "Prośba lub projekt uległy zmianie. Zacznij od nowej prośby.",
    error: "Milo nie mógł przygotować listy uprawnień. Zacznij od nowej prośby.",
  },
  sv: {
    title: "Välj ett projekt",
    hint: "Du får granska appens behörigheter innan du ger åtkomst.",
    projects: "Dina projekt",
    review: "Granska behörigheter",
    busy: "Hämtar behörigheter…",
    empty: "Det finns inga projekt att välja på för det här kontot.",
    changed: "Begäran eller projektet har ändrats. Starta en ny begäran.",
    error: "Milo kunde inte visa behörigheterna. Starta en ny begäran.",
  },
  da: {
    title: "Vælg et projekt",
    hint: "Du kan gennemgå appens tilladelser, før du giver adgang.",
    projects: "Dine projekter",
    review: "Gennemgå tilladelser",
    busy: "Henter tilladelser…",
    empty: "Der er ingen projekter at vælge på denne konto.",
    changed: "Anmodningen eller projektet er ændret. Start en ny anmodning.",
    error: "Milo kunne ikke vise tilladelserne. Start en ny anmodning.",
  },
} satisfies Record<OnboardingLanguage, typeof en>;
