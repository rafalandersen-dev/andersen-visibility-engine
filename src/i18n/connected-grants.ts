import type { OnboardingLanguage } from "@/lib/types";
type Copy = {
  inactive: string;
  renew: string;
  until: string;
  status: string;
  verify: string;
  prompt: string;
  check: string;
  active: string;
  history: string;
  uncertain: string;
  tokenUse: string;
};
export const appGrantCopy: Record<OnboardingLanguage, Copy> = {
  en: {
    inactive: "Inactive",
    renew: "Renewable",
    until: "Can renew until",
    status:
      "Most recent records for this account. The permissions below cover all projects. Availability also depends on the app and Milo settings.",
    verify: "Refresh access",
    prompt:
      "This removes the app’s current permissions across all projects. Your content stays in Milo. A sign-in already underway could reconnect the app.",
    check: "Check access again if a sign-in was in progress.",
    active: "Live access tokens",
    history: "Past permissions",
    uncertain:
      "Disconnection wasn’t confirmed. Check access again. The app may still be connected.",
    tokenUse: "Latest token last used",
  },
  pl: {
    inactive: "Nieaktywny dostęp",
    renew: "Można odnowić",
    until: "Odnowienie możliwe do",
    status:
      "Ostatnie dane dla tego konta. Poniższe uprawnienia obejmują wszystkie projekty. Dostęp zależy też od ustawień aplikacji i Milo.",
    verify: "Sprawdź dostęp ponownie",
    prompt:
      "Aplikacja straci obecne uprawnienia do wszystkich projektów. Treści pozostaną w Milo. Trwające logowanie może ponownie połączyć aplikację.",
    check: "Jeśli logowanie było w toku, sprawdź dostęp ponownie.",
    active: "Aktywne tokeny dostępu",
    history: "Wcześniejsze uprawnienia",
    uncertain:
      "Nie potwierdzono odłączenia. Sprawdź dostęp ponownie. Aplikacja może nadal być połączona.",
    tokenUse: "Ostatnie użycie najnowszego tokenu",
  },
  sv: {
    inactive: "Inaktiv",
    renew: "Kan förnyas",
    until: "Kan förnyas till",
    status:
      "Senaste uppgifter för kontot. Behörigheterna gäller alla projekt. Åtkomsten beror också på inställningarna i appen och Milo.",
    verify: "Kontrollera åtkomst igen",
    prompt:
      "Appens nuvarande behörigheter tas bort för alla projekt. Ditt innehåll finns kvar i Milo. En pågående inloggning kan ansluta appen igen.",
    check: "Kontrollera åtkomsten igen om en inloggning pågick.",
    active: "Aktiva åtkomsttoken",
    history: "Tidigare behörigheter",
    uncertain:
      "Det gick inte att bekräfta att appen kopplades från. Kontrollera åtkomsten igen. Appen kan fortfarande vara ansluten.",
    tokenUse: "Senaste användning av den nyaste token",
  },
  da: {
    inactive: "Inaktiv",
    renew: "Kan fornyes",
    until: "Kan fornyes indtil",
    status:
      "Seneste oplysninger om kontoen. Tilladelserne gælder alle projekter. Adgang afhænger også af indstillingerne i appen og Milo.",
    verify: "Tjek adgang igen",
    prompt:
      "Appens nuværende tilladelser fjernes for alle projekter. Dit indhold bliver i Milo. Et login, der allerede er i gang, kan forbinde appen igen.",
    check: "Tjek adgangen igen, hvis et login var i gang.",
    active: "Aktive adgangstokens",
    history: "Tidligere tilladelser",
    uncertain:
      "Vi kunne ikke bekræfte afbrydelsen. Tjek adgangen igen. Appen kan stadig være forbundet.",
    tokenUse: "Seneste brug af den nyeste token",
  },
};
