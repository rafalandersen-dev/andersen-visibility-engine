import type { OnboardingLanguage } from "@/lib/types";

// A workspace save can include changes outside the open project. A conflict
// doesn't identify which project changed or guarantee a retry will succeed.
export const projectSaveConflictCopy: Record<OnboardingLanguage, string> = {
  en: "A conflict blocked this workspace save, including project changes. Retrying won’t merge edits. Copy your unsaved work before refreshing, then compare it with the saved version.",
  pl: "Konflikt wersji uniemożliwił zapis zmian w obszarze roboczym, w tym zmian w projekcie. Ponowna próba nie scali wersji. Przed odświeżeniem strony skopiuj niezapisane zmiany, a potem porównaj je z zapisaną wersją.",
  sv: "En versionskonflikt hindrade Milo från att spara ändringarna i arbetsytan, inklusive projektändringar. Ett nytt försök slår inte ihop versionerna. Kopiera osparade ändringar innan du laddar om sidan och jämför dem sedan med den sparade versionen.",
  da: "En versionskonflikt forhindrede Milo i at gemme ændringerne i arbejdsområdet, herunder projektændringer. Et nyt forsøg fletter ikke versionerne. Kopiér ændringer, du ikke har gemt, før du genindlæser siden, og sammenlign dem derefter med den gemte version.",
};
