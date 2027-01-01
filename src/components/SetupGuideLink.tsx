import { guideHref, guideLabel } from "@/lib/setup-guide";
import type { OnboardingLanguage } from "@/lib/types";

const newTab: Record<OnboardingLanguage, string> = {
  en: "opens in a new tab",
  pl: "otwiera się w nowej karcie",
  sv: "öppnas i en ny flik",
  da: "åbner i en ny fane",
};

export function SetupGuideLink({
  language,
  step = 1,
}: {
  language: OnboardingLanguage;
  step?: number;
}) {
  return (
    <a
      href={guideHref(step)}
      target="_blank"
      rel="noopener noreferrer"
      referrerPolicy="no-referrer"
      className="inline-flex min-h-11 min-w-0 max-w-full items-center rounded-sm py-2 text-sm leading-5 whitespace-normal text-primary underline underline-offset-4 [overflow-wrap:anywhere] hover:decoration-2 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-primary"
    >
      {guideLabel[language]} ({newTab[language]})
    </a>
  );
}
