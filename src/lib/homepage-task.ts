import type { CopyFixId } from "./homepage-copy-check";
import type { OnboardingLanguage } from "./types";

// Only a known recommendation code crosses sign-in. Pasted content, evidence,
// business names and locations must stay on the visitor's device.
const titles = {
  nextStepMissing: [
    "Give homepage visitors a clear next step",
    "Dodaj wyraźne wezwanie do działania na stronie głównej",
    "Visa nästa steg på startsidan",
    "Vis det næste trin på forsiden",
  ],
  nextStepLate: [
    "Move the main action closer to the top of the homepage",
    "Przenieś główne wezwanie do działania wyżej na stronie",
    "Flytta den viktigaste uppmaningen högre upp på startsidan",
    "Flyt den vigtigste opfordring højere op på forsiden",
  ],
  contactMissing: [
    "Make contact details easy to find on the homepage",
    "Pokaż dane kontaktowe na stronie głównej",
    "Gör kontaktuppgifterna lätta att hitta på startsidan",
    "Gør kontaktoplysninger lette at finde på forsiden",
  ],
  areaMissing: [
    "Name the area your business serves on the homepage",
    "Podaj na stronie głównej obszar działania firmy",
    "Ange området där företaget är verksamt på startsidan",
    "Angiv på forsiden, hvilket område virksomheden dækker",
  ],
  areaLate: [
    "Mention the service area in the homepage introduction",
    "Podaj obszar działania we wstępie strony głównej",
    "Nämn området redan i inledningen på startsidan",
    "Nævn området i indledningen på forsiden",
  ],
  nameMissing: [
    "Include the business name in the homepage introduction",
    "Dodaj nazwę firmy we wstępie strony głównej",
    "Nämn företagsnamnet i inledningen på startsidan",
    "Nævn virksomhedens navn i indledningen på forsiden",
  ],
  openingLong: [
    "Shorten the opening sentence on the homepage",
    "Skróć pierwsze zdanie na stronie głównej",
    "Korta den första meningen på startsidan",
    "Gør den første sætning på forsiden kortere",
  ],
  sentenceLong: [
    "Split long sentences on the homepage",
    "Podziel długie zdania na stronie głównej",
    "Dela upp långa meningar på startsidan",
    "Del lange sætninger på forsiden",
  ],
  priceMissing: [
    "Explain pricing or how to get a quote on the homepage",
    "Pokaż ceny lub sposób uzyskania wyceny na stronie głównej",
    "Visa priser eller hur man får en offert på startsidan",
    "Vis priser eller vejen til et tilbud på forsiden",
  ],
  hoursMissing: [
    "Add opening hours or availability to the homepage",
    "Dodaj godziny otwarcia lub dostępność na stronie głównej",
    "Lägg till öppettider eller tillgänglighet på startsidan",
    "Tilføj åbningstider eller tilgængelighed på forsiden",
  ],
} satisfies Record<CopyFixId, [string, string, string, string]>;
export const handoffLabels = {
  en: {
    review: "Review this task in Milo",
    privacy: "Only the suggested task carries over. Your text stays here.",
    reason:
      "From the homepage copy check. Confirm the suggestion fits this page before adding it to your plan.",
  },
  pl: {
    review: "Sprawdź zadanie w Milo",
    privacy: "Przenosimy tylko sugestię zadania. Twój tekst zostaje tutaj.",
    reason:
      "Sugestia z przeglądu tekstu strony głównej. Sprawdź, czy pasuje do tej strony, zanim dodasz ją do planu.",
  },
  sv: {
    review: "Granska uppgiften i Milo",
    privacy: "Bara förslaget följer med. Din text stannar här.",
    reason:
      "Förslag från textgranskningen av startsidan. Kontrollera att det passar sidan innan du lägger till det i planen.",
  },
  da: {
    review: "Gennemgå opgaven i Milo",
    privacy: "Kun forslaget følger med. Din tekst bliver her.",
    reason:
      "Forslag fra teksttjekket af forsiden. Kontrollér, at det passer til siden, før du føjer det til planen.",
  },
};
export function copyTaskId(value: unknown): CopyFixId | undefined {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(titles, value)
    ? (value as CopyFixId)
    : undefined;
}
export function copyTaskPath(value: unknown) {
  const id = copyTaskId(value);
  return id ? "/app/plan?view=discover&copyFix=" + id : undefined;
}
export function copyTaskSetup(pathname: string, searchStr: string) {
  const p = new URLSearchParams(searchStr);
  if (
    pathname !== "/app/plan" ||
    p.get("view") !== "discover" ||
    p.has("selected") ||
    p.has("scheduleAsset") ||
    p.getAll("copyFix").length !== 1
  )
    return {};
  const copyFix = copyTaskId(p.get("copyFix"));
  return copyFix ? { copyFix } : {};
}
export function copyTask(value: unknown, language: OnboardingLanguage) {
  const id = copyTaskId(value);
  if (!id) return undefined;
  const slot = { en: 0, pl: 1, sv: 2, da: 3 }[language];
  return { title: titles[id][slot], reason: handoffLabels[language].reason };
}
