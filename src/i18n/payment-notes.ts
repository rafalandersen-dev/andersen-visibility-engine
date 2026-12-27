import type { OnboardingLanguage } from "@/lib/types";
export const paymentNotes = {
  en: {
    title: "Verify Stripe checkout and subscription access",
    body: "Check the account status in Billing, then verify the plan after Stripe confirms payment.",
    limit: "Billing shows which payment options are available for this account.",
    demo: "Review the plan, currency and monthly price in Billing before you open Stripe checkout.",
  },
  pl: {
    title: "Sprawdź płatność Stripe i dostęp do planu",
    body: "Sprawdź stan konta w sekcji Rozliczenia, a po potwierdzeniu płatności przez Stripe sprawdź dostęp do planu.",
    limit: "W sekcji Rozliczenia znajdziesz metody płatności dostępne dla tego konta.",
    demo: "Przed przejściem do Stripe sprawdź plan, walutę i miesięczną cenę w sekcji Rozliczenia.",
  },
  sv: {
    title: "Kontrollera betalning via Stripe och tillgång till abonnemanget",
    body: "Kontrollera kontots status under Fakturering och tillgången till abonnemanget när Stripe har bekräftat betalningen.",
    limit: "Under Fakturering visas betalningsalternativen för det här kontot.",
    demo: "Kontrollera abonnemang, valuta och månadspris under Fakturering innan du går vidare till Stripe.",
  },
  da: {
    title: "Kontrollér betaling via Stripe og adgang til abonnementet",
    body: "Kontrollér kontostatus under Fakturering og adgang til abonnementet, når Stripe har bekræftet betalingen.",
    limit: "Under Fakturering kan du se betalingsmulighederne for denne konto.",
    demo: "Kontrollér abonnement, valuta og månedspris under Fakturering, før du fortsætter til Stripe.",
  },
} satisfies Record<OnboardingLanguage, Record<"title" | "body" | "limit" | "demo", string>>;
