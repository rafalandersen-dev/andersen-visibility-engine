/** Copy for saving the free homepage audit's first action. The observation and the fix themselves are the
 * scan's own wording and are never translated or reworded here — only the labels around them. */
const en = {
  "auditHandoff.resumeTitle": "Finish setting up your project",
  "auditHandoff.resumeIntro":
    "A project for {host} is already in setup. Continue there to save this action.",
  "auditHandoff.resumeProject": "Continue with {project}",
  "auditHandoff.newTitle": "Set up your first project",
  "auditHandoff.newIntro":
    "Create a project for {host} to keep this action and its source together.",
  "auditHandoff.finishSetup": "Review and save the project",
  "auditHandoff.loading": "Opening your audit…",
  "auditHandoff.openFailed": "Your action is saved. Try opening the project again.",
  "auditHandoff.blocked":
    "This browser could not keep the finding for signup. You can copy it here or continue with just the website.",
  "auditHandoff.eyebrow": "First action from your free audit",
  "auditHandoff.observation": "What the scan saw",
  "auditHandoff.recommendation": "Suggested change",
  "auditHandoff.page": "Page scanned",
  "auditHandoff.date": "Scanned on",
  "auditHandoff.pageRecorded": "Address on record",
  "auditHandoff.scope":
    "Based on the page shown above. Search rankings and traffic require separate measurements.",
  "auditHandoff.scopeRecorded":
    "Saved before the scanned page was confirmed, so this is the address originally recorded, not a verified page. Search rankings and traffic require separate measurements.",
  "auditHandoff.cta": "Save this action",
  "auditHandoff.ctaHint":
    "You sign in or create an account first, then review it before anything is saved.",
  "auditHandoff.reviewTitle": "Review your first action",
  "auditHandoff.project": "Project",
  "auditHandoff.save": "Save to my project",
  "auditHandoff.saving": "Saving…",
  "auditHandoff.saved": "Saved to {project}.",
  "auditHandoff.alreadySaved": "This action was already saved in {project}.",
  "auditHandoff.open": "Open in plan",
  "auditHandoff.notNow": "Not now",
  "auditHandoff.failed":
    "We could not confirm the save, so it is not marked as saved. Please try again.",
  "auditHandoff.notReady": "Your workspace is still loading. Please try again in a moment.",
  "auditHandoff.unavailableTitle": "This audit result is not available here",
  "auditHandoff.unavailable":
    "Results are only kept for a short time in the browser that ran the audit. Run the free audit again to get a fresh one.",
  "auditHandoff.rerun": "Run the free audit again",
  "auditHandoff.mismatchTitle": "This result belongs to a different website",
  "auditHandoff.mismatch":
    "The audit scanned {host}, and none of your projects use that website, so it was not saved to any of them.",
  "auditHandoff.setupProject": "Set up a project for this website",
  "auditHandoff.pendingSetup":
    "Finish setting up your project and you can review this action before it is saved.",
  "auditHandoff.savedTitle": "Saved from your free audit",
  "auditHandoff.reopen": "Open",
} as const;
type Copy = Record<keyof typeof en, string>;
const pl: Copy = {
  "auditHandoff.resumeTitle": "Dokończ konfigurację projektu",
  "auditHandoff.resumeIntro":
    "Masz już rozpoczęty projekt dla {host}. Dokończ konfigurację, aby zapisać zalecenie.",
  "auditHandoff.resumeProject": "Kontynuuj w projekcie {project}",
  "auditHandoff.newTitle": "Utwórz swój pierwszy projekt",
  "auditHandoff.newIntro": "Załóż projekt dla {host}, aby zachować zalecenie razem ze źródłem.",
  "auditHandoff.finishSetup": "Zapisz projekt i sprawdź zalecenie",
  "auditHandoff.loading": "Otwieranie audytu…",
  "auditHandoff.openFailed": "Działanie jest zapisane. Spróbuj ponownie otworzyć projekt.",
  "auditHandoff.blocked":
    "Ta przeglądarka nie zachowała zalecenia na czas logowania. Możesz skopiować je tutaj lub przejść dalej z samym adresem strony.",
  "auditHandoff.eyebrow": "Pierwsze działanie z darmowego audytu",
  "auditHandoff.observation": "Co wykazał skan",
  "auditHandoff.recommendation": "Proponowana zmiana",
  "auditHandoff.page": "Skanowana strona",
  "auditHandoff.date": "Data skanu",
  "auditHandoff.pageRecorded": "Zapisany adres",
  "auditHandoff.scope":
    "Wynik dotyczy strony pod podanym adresem. Pozycje w wyszukiwarce i ruch wymagają osobnych pomiarów.",
  "auditHandoff.scopeRecorded":
    "Zapisane, zanim potwierdzono skanowaną stronę, więc to adres pierwotnie zapisany, a nie zweryfikowana strona. Pozycje w wyszukiwarce i ruch wymagają osobnych pomiarów.",
  "auditHandoff.cta": "Zachowaj to zalecenie",
  "auditHandoff.ctaHint":
    "Najpierw logujesz się lub zakładasz konto, a przed zapisem sam je sprawdzasz.",
  "auditHandoff.reviewTitle": "Sprawdź pierwsze działanie",
  "auditHandoff.project": "Projekt",
  "auditHandoff.save": "Zapisz w moim projekcie",
  "auditHandoff.saving": "Zapisywanie…",
  "auditHandoff.saved": "Zapisano w projekcie {project}.",
  "auditHandoff.alreadySaved": "To działanie było już zapisane w projekcie {project}.",
  "auditHandoff.open": "Otwórz w planie",
  "auditHandoff.notNow": "Nie teraz",
  "auditHandoff.failed":
    "Nie udało się potwierdzić zapisu, więc nie oznaczamy go jako zapisanego. Spróbuj ponownie.",
  "auditHandoff.notReady": "Twoja przestrzeń robocza jeszcze się ładuje. Spróbuj za chwilę.",
  "auditHandoff.unavailableTitle": "Ten wynik audytu nie jest tutaj dostępny",
  "auditHandoff.unavailable":
    "Wyniki są przechowywane krótko w przeglądarce, w której uruchomiono audyt. Uruchom darmowy audyt ponownie, aby uzyskać nowy.",
  "auditHandoff.rerun": "Uruchom darmowy audyt ponownie",
  "auditHandoff.mismatchTitle": "Ten wynik dotyczy innej strony",
  "auditHandoff.mismatch":
    "Audyt skanował {host}, a żaden z Twoich projektów nie używa tej strony, więc nic nie zapisano.",
  "auditHandoff.setupProject": "Skonfiguruj projekt dla tej strony",
  "auditHandoff.pendingSetup":
    "Dokończ konfigurację projektu, a przed zapisem sprawdzisz to działanie.",
  "auditHandoff.savedTitle": "Zapisane z darmowego audytu",
  "auditHandoff.reopen": "Otwórz",
};
const sv: Copy = {
  "auditHandoff.resumeTitle": "Slutför projektinställningarna",
  "auditHandoff.resumeIntro":
    "Det finns ett påbörjat projekt för {host}. Fortsätt där för att spara förslaget.",
  "auditHandoff.resumeProject": "Fortsätt med {project}",
  "auditHandoff.newTitle": "Skapa ditt första projekt",
  "auditHandoff.newIntro":
    "Skapa ett projekt för {host} för att spara förslaget tillsammans med källan.",
  "auditHandoff.finishSetup": "Spara projektet och granska förslaget",
  "auditHandoff.loading": "Öppnar granskningen…",
  "auditHandoff.openFailed": "Åtgärden är sparad. Försök öppna projektet igen.",
  "auditHandoff.blocked":
    "Webbläsaren kunde inte spara förslaget inför inloggningen. Du kan kopiera det här eller fortsätta med bara webbadressen.",
  "auditHandoff.eyebrow": "Första åtgärden från din gratis granskning",
  "auditHandoff.observation": "Vad skanningen såg",
  "auditHandoff.recommendation": "Föreslagen ändring",
  "auditHandoff.page": "Skannad sida",
  "auditHandoff.date": "Skannad den",
  "auditHandoff.pageRecorded": "Registrerad adress",
  "auditHandoff.scope":
    "Resultatet gäller sidan ovan. Sökplaceringar och trafik kräver separata mätningar.",
  "auditHandoff.scopeRecorded":
    "Sparades innan den skannade sidan bekräftades, så det här är den ursprungligen registrerade adressen, inte en verifierad sida. Sökplaceringar och trafik kräver separata mätningar.",
  "auditHandoff.cta": "Spara den här första åtgärden i mitt projekt",
  "auditHandoff.ctaHint":
    "Du loggar först in eller skapar ett konto och granskar den innan något sparas.",
  "auditHandoff.reviewTitle": "Granska din första åtgärd",
  "auditHandoff.project": "Projekt",
  "auditHandoff.save": "Spara i mitt projekt",
  "auditHandoff.saving": "Sparar…",
  "auditHandoff.saved": "Sparad i {project}.",
  "auditHandoff.alreadySaved": "Åtgärden var redan sparad i {project}.",
  "auditHandoff.open": "Öppna i planen",
  "auditHandoff.notNow": "Inte nu",
  "auditHandoff.failed":
    "Vi kunde inte bekräfta sparandet, så det markeras inte som sparat. Försök igen.",
  "auditHandoff.notReady": "Din arbetsyta laddas fortfarande. Försök igen om en stund.",
  "auditHandoff.unavailableTitle": "Det här granskningsresultatet finns inte här",
  "auditHandoff.unavailable":
    "Resultat sparas bara en kort stund i webbläsaren där granskningen kördes. Kör den gratis granskningen igen för ett nytt.",
  "auditHandoff.rerun": "Kör den gratis granskningen igen",
  "auditHandoff.mismatchTitle": "Resultatet gäller en annan webbplats",
  "auditHandoff.mismatch":
    "Granskningen skannade {host}, och inget av dina projekt använder den webbplatsen, så inget sparades.",
  "auditHandoff.setupProject": "Skapa ett projekt för den här webbplatsen",
  "auditHandoff.pendingSetup": "Slutför projektet så kan du granska åtgärden innan den sparas.",
  "auditHandoff.savedTitle": "Sparad från din gratis granskning",
  "auditHandoff.reopen": "Öppna",
};
const da: Copy = {
  "auditHandoff.resumeTitle": "Gør projektet klar",
  "auditHandoff.resumeIntro":
    "Der er allerede oprettet et projekt for {host}. Fortsæt der for at gemme forslaget.",
  "auditHandoff.resumeProject": "Fortsæt med {project}",
  "auditHandoff.newTitle": "Opret dit første projekt",
  "auditHandoff.newIntro": "Opret et projekt for {host}, så forslaget og kilden gemmes sammen.",
  "auditHandoff.finishSetup": "Gem projektet og gennemgå forslaget",
  "auditHandoff.loading": "Åbner gennemgangen…",
  "auditHandoff.openFailed": "Handlingen er gemt. Prøv at åbne projektet igen.",
  "auditHandoff.blocked":
    "Browseren kunne ikke gemme forslaget til login. Du kan kopiere det her eller fortsætte med webadressen alene.",
  "auditHandoff.eyebrow": "Første handling fra din gratis gennemgang",
  "auditHandoff.observation": "Hvad scanningen så",
  "auditHandoff.recommendation": "Foreslået ændring",
  "auditHandoff.page": "Scannet side",
  "auditHandoff.date": "Scannet den",
  "auditHandoff.pageRecorded": "Registreret adresse",
  "auditHandoff.scope":
    "Resultatet gælder siden ovenfor. Placeringer i søgninger og trafik kræver særskilte målinger.",
  "auditHandoff.scopeRecorded":
    "Gemt, før den scannede side blev bekræftet, så dette er den oprindeligt registrerede adresse, ikke en verificeret side. Placeringer i søgninger og trafik kræver særskilte målinger.",
  "auditHandoff.cta": "Gem denne første handling i mit projekt",
  "auditHandoff.ctaHint":
    "Du logger først ind eller opretter en konto og gennemgår den, før noget gemmes.",
  "auditHandoff.reviewTitle": "Gennemgå din første handling",
  "auditHandoff.project": "Projekt",
  "auditHandoff.save": "Gem i mit projekt",
  "auditHandoff.saving": "Gemmer…",
  "auditHandoff.saved": "Gemt i {project}.",
  "auditHandoff.alreadySaved": "Handlingen var allerede gemt i {project}.",
  "auditHandoff.open": "Åbn i planen",
  "auditHandoff.notNow": "Ikke nu",
  "auditHandoff.failed":
    "Vi kunne ikke bekræfte, at det blev gemt, så det er ikke markeret som gemt. Prøv igen.",
  "auditHandoff.notReady": "Dit arbejdsområde indlæses stadig. Prøv igen om lidt.",
  "auditHandoff.unavailableTitle": "Dette gennemgangsresultat er ikke tilgængeligt her",
  "auditHandoff.unavailable":
    "Resultater gemmes kun kort i den browser, hvor gennemgangen kørte. Kør den gratis gennemgang igen for at få en ny.",
  "auditHandoff.rerun": "Kør den gratis gennemgang igen",
  "auditHandoff.mismatchTitle": "Resultatet hører til et andet websted",
  "auditHandoff.mismatch":
    "Gennemgangen scannede {host}, og ingen af dine projekter bruger det websted, så intet blev gemt.",
  "auditHandoff.setupProject": "Opret et projekt til dette websted",
  "auditHandoff.pendingSetup":
    "Gør projektet færdigt, så kan du gennemgå handlingen, før den gemmes.",
  "auditHandoff.savedTitle": "Gemt fra din gratis gennemgang",
  "auditHandoff.reopen": "Åbn",
};

export const auditHandoffCopy = { en, pl, sv, da } as const;
export type AuditHandoffKey = keyof typeof en;

/** Falls back to English for any language without a translation here. */
export function auditHandoffText(
  language: string | undefined,
  key: AuditHandoffKey,
  vars: Record<string, string> = {},
): string {
  const table: Copy = (auditHandoffCopy as Record<string, Copy>)[language ?? ""] ?? en;
  return table[key].replace(/\{(\w+)\}/g, (m, name: string) => vars[name] ?? m);
}
