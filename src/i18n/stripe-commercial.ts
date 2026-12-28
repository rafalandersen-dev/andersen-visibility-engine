import type { OnboardingLanguage } from "@/lib/types";

/** Used for both unsupported and unverifiable tax settings. Neither proves a tax amount. */
export const reductionTaxReviewCopy = {
  en: "We need to review your subscription’s tax settings before you can move to a smaller plan or reduce seats. Contact billing@milogrowth.com.",
  pl: "Zanim przejdziesz na niższy plan lub zmniejszysz liczbę stanowisk, musimy sprawdzić ustawienia podatkowe subskrypcji. Napisz do nas na billing@milogrowth.com.",
  sv: "Vi behöver granska skatteinställningarna för din prenumeration innan du kan byta till ett mindre abonnemang eller minska antalet platser. Kontakta billing@milogrowth.com.",
  da: "Vi skal gennemgå skatteindstillingerne for dit abonnement, før du kan skifte til en mindre plan eller reducere antallet af pladser. Kontakt billing@milogrowth.com.",
} satisfies Record<OnboardingLanguage, string>;
