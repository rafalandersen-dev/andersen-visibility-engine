import type { OnboardingLanguage } from "@/lib/types";
import { PLAN_LIMITS, type PlanId } from "@/lib/billing";

// The plan specifies a base allowance. Metering, previous usage and the
// shared spending limit can change what is currently available.
export const planCopy = {
  en: {
    owner:
      "Owner access unlocks plan features. AI use is still tracked and subject to account limits and the shared spending limit.",
    base: "Monthly base allowance for content generation · {n}",
  },
  pl: {
    owner:
      "Właściciel ma dostęp do funkcji planu. Milo nadal rejestruje użycie AI. Obowiązują limity konta i wspólny limit wydatków.",
    base: "Bazowy miesięczny limit generowania treści · {n}",
  },
  sv: {
    owner:
      "Som ägare har du tillgång till abonnemangets funktioner. Milo registrerar fortfarande AI-användningen. Kontots gränser och den gemensamma utgiftsgränsen gäller.",
    base: "Grundkvot för att skapa innehåll per månad · {n}",
  },
  da: {
    owner:
      "Som ejer har du adgang til abonnementets funktioner. Milo registrerer stadig brugen af AI. Kontoens grænser og den fælles udgiftsgrænse gælder.",
    base: "Grundkvote for oprettelse af indhold pr. måned · {n}",
  },
} as const satisfies Record<OnboardingLanguage, { owner: string; base: string }>;

export function planBaseLabel(locale: OnboardingLanguage, planId: PlanId) {
  return planCopy[locale].base.replace(
    "{n}",
    String(PLAN_LIMITS[planId].monthlyContentGenerations),
  );
}
