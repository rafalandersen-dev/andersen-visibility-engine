import type { OnboardingLanguage } from "@/lib/types";

const en = {
  title: "Draft forecast",
  selected: "This project",
  total: "All monthly schedules",
  left: "Left in",
  available: "Left after preparation",
  short: "Extra drafts needed",
  unlimited: "No draft limit",
  covered: "All monthly slots are covered.",
  uncertain: "We couldn't verify the remaining allowance. Check again before saving.",
  waiting: "Checking open slots and the shared allowance…",
  expired: "This estimate has expired. Refresh to check the latest allowance.",
  unavailable: "Forecast unavailable. Check your time zone and refresh.",
  refresh: "Refresh",
  weekly:
    "Weekly preparation is active for this project. Its drafts are excluded from this monthly estimate.",
  paused:
    "Preparation is paused for this project. Its drafts are excluded from this monthly estimate.",
  invalidZone:
    "Use a time zone such as Europe/Stockholm. Save a valid zone to see weekly preparation.",
  detail:
    "Preparing now could use one draft per open slot from this month’s shared allowance. Monthly preparation is scheduled for the 25th at 06:00 UTC. Saving won’t start a run or reserve drafts. Milo checks capacity and AI availability again before generation.",
};
export const forecastCopy: Record<OnboardingLanguage, typeof en> = {
  en,
  sv: {
    title: "Prognos för utkast",
    selected: "Det här projektet",
    total: "Alla månadsscheman",
    left: "Kvar i",
    available: "Kvar efter förberedelse",
    short: "Utkast som saknas",
    unlimited: "Ingen gräns för utkast",
    covered: "Alla platser i månadsschemat är fyllda.",
    uncertain:
      "Vi kunde inte bekräfta hur många utkast som återstår. Kontrollera igen innan du sparar.",
    waiting: "Kontrollerar lediga platser och gemensam kvot…",
    expired: "Prognosen har gått ut. Uppdatera för att se aktuell kvot.",
    unavailable: "Prognosen är inte tillgänglig. Kontrollera tidszonen och uppdatera.",
    refresh: "Uppdatera",
    weekly: "Projektet har veckovis förberedelse. Dess utkast ingår inte i månadsprognosen.",
    paused: "Förberedelserna för projektet är pausade. Dess utkast ingår inte i månadsprognosen.",
    invalidZone:
      "Ange en tidszon, till exempel Europe/Stockholm. Spara en giltig tidszon för att se veckoplanen.",
    detail:
      "Vid förberedelse nu kan varje ledig plats kräva ett utkast från månadens gemensamma kvot. Nästa månad förbereds den 25:e kl. 06:00 UTC. Att spara startar ingen körning och reserverar inga utkast. Milo kontrollerar kvoten och tillgången till AI igen före generering.",
  },
  pl: {
    title: "Prognoza wersji roboczych",
    selected: "Ten projekt",
    total: "Wszystkie plany miesięczne",
    left: "Pozostało w",
    available: "Po przygotowaniu pozostanie",
    short: "Brakujące wersje robocze",
    unlimited: "Bez limitu wersji",
    covered: "Wszystkie terminy w planie miesięcznym są zajęte.",
    uncertain: "Nie udało się potwierdzić dostępnego limitu. Sprawdź ponownie przed zapisaniem.",
    waiting: "Sprawdzam wolne terminy i wspólny limit…",
    expired: "Ta prognoza wygasła. Odśwież ją, aby sprawdzić aktualny limit.",
    unavailable: "Prognoza niedostępna. Sprawdź strefę czasową i odśwież.",
    refresh: "Odśwież",
    weekly:
      "Projekt ma włączone przygotowanie tygodniowe. Jego wersje robocze są pomijane w prognozie miesięcznej.",
    paused:
      "Przygotowanie treści w tym projekcie jest wstrzymane. Jego wersje robocze są pomijane w prognozie miesięcznej.",
    invalidZone:
      "Wpisz strefę czasową, np. Europe/Warsaw. Zapisz poprawną strefę, aby zobaczyć plan tygodniowy.",
    detail:
      "Przygotowanie treści teraz może zużyć po jednej wersji roboczej ze wspólnego limitu na każdy wolny termin. Milo planuje kolejny miesiąc 25. dnia miesiąca o 06:00 UTC. Zapisanie ustawień nie uruchamia planowania ani nie rezerwuje limitu. Przed generowaniem Milo sprawdzi limit i dostępność AI.",
  },
  da: {
    title: "Prognose for udkast",
    selected: "Dette projekt",
    total: "Alle månedsplaner",
    left: "Tilbage i",
    available: "Tilbage efter forberedelse",
    short: "Manglende udkast",
    unlimited: "Ingen grænse for udkast",
    covered: "Alle tider i månedsplanen er dækket.",
    uncertain: "Vi kunne ikke bekræfte den resterende kvote. Tjek igen, før du gemmer.",
    waiting: "Tjekker ledige tider og fælles kvote…",
    expired: "Prognosen er udløbet. Opdater for at se den aktuelle kvote.",
    unavailable: "Prognosen er ikke tilgængelig. Kontrollér tidszonen og opdater.",
    refresh: "Opdater",
    weekly:
      "Dette projekt bruger ugentlig forberedelse. Projektets udkast er udeladt af månedsprognosen.",
    paused:
      "Forberedelsen er sat på pause for dette projekt. Projektets udkast er udeladt af månedsprognosen.",
    invalidZone:
      "Angiv en tidszone, f.eks. Europe/Copenhagen. Gem en gyldig tidszone for at se ugeplanen.",
    detail:
      "Hvis du forbereder nu, kan hver ledig tid bruge ét udkast fra månedens fælles kvote. Næste måned forberedes den 25. kl. 06:00 UTC. Når du gemmer, starter du ingen kørsel og reserverer ingen udkast. Milo tjekker kvoten og adgangen til AI igen før generering.",
  },
};
