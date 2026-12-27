import type { OnboardingLanguage } from "@/lib/types";

// Public pages ship in four languages. Keep the example separate from customer data.
const en = {
  title: "Know what to publish next.",
  kicker: "SEO and AI visibility for small businesses",
  lead: "Milo Growth turns website checks and search data into a monthly SEO plan. Pick a topic, edit a draft and decide when it goes live.",
  example: "See an example",
  workspace: "Example workspace",
  brand: "Harbour Studio",
  task: "Add booking details to your service page",
  why: "Visitors can see what you offer, but they have to leave the page to find out how to book.",
  plan: "Add a price, opening hours and a booking link. Set a date to review the page.",
  draft: "Review the draft before scheduling",
  copy: "Choose a time online. You’ll see the price and available appointments before you confirm.",
  result: "Check what changed",
  evidence:
    "Connect Google Search Console to compare clicks and impressions for this page before and after the edit.",
  free: "One website. No card required.",
  included:
    "Start with one project in Free Preview. AI tools require activation and have monthly limits. Publishing requires a paid plan and a supported website connection.",
  support: "Prefer a guided setup?",
  process: "From a search question to a published page",
  check: "Which pages need attention?",
  detail:
    "Check your site, compare competitors and see where your business appears in the AI answers you track. Choose which ideas to add to your plan.",
  ownership: "You choose what goes live",
  limits:
    "Search data depends on your connections. AI mentions are snapshots, and no position in search or AI answers is guaranteed.",
  copyLabel: "Free homepage copy check",
  copyTitle: "Check your homepage copy",
  audit: "Check the words visitors see. Automatic URL scanning is temporarily unavailable.",
  guide: "Read the local SEO guide (English)",
  home: "Home",
  answer: "A draft example",
  month: "Monthly plan",
};
type Copy = Record<keyof typeof en, string>;
export const siteIntro: Record<OnboardingLanguage, Copy> = {
  en,
  pl: {
    title: "Zaplanuj, co opublikować dalej.",
    kicker: "SEO i widoczność w AI dla małych firm",
    lead: "Milo Growth łączy wyniki audytu strony i dane z wyszukiwarki w miesięczny plan SEO. Wybierz temat, popraw szkic i zdecyduj, kiedy go opublikować.",
    example: "Zobacz przykład",
    workspace: "Przykładowy obszar roboczy",
    brand: "Harbour Studio",
    task: "Dodaj informacje o rezerwacji na stronie usługi",
    why: "Klienci widzą ofertę, ale muszą opuścić stronę, by sprawdzić, jak zarezerwować termin.",
    plan: "Dodaj cenę, godziny otwarcia i link do rezerwacji. Wyznacz termin przeglądu strony.",
    draft: "Sprawdź szkic przed zaplanowaniem publikacji",
    copy: "Wybierz termin online. Przed potwierdzeniem zobaczysz cenę i dostępne godziny.",
    result: "Sprawdź, co się zmieniło",
    evidence:
      "Połącz Google Search Console, aby porównać kliknięcia i wyświetlenia tej strony przed zmianą i po niej.",
    free: "Jedna strona. Bez podawania karty.",
    included:
      "W bezpłatnej wersji możesz zacząć od jednego projektu. Narzędzia AI wymagają aktywacji i mają miesięczne limity. Publikacja wymaga płatnego planu i obsługiwanego połączenia ze stroną.",
    support: "Wolisz konfigurację z pomocą?",
    process: "Od pytania w wyszukiwarce do gotowej strony",
    check: "Które strony wymagają uwagi?",
    detail:
      "Sprawdź swoją stronę, porównaj konkurencję i zobacz, kiedy Twoja firma pojawia się w monitorowanych odpowiedziach AI. Wybierz pomysły do planu.",
    ownership: "Ty decydujesz o publikacji",
    limits:
      "Dane zależą od połączonych usług. Wzmianki w AI to wyniki z chwili pomiaru. Nie gwarantujemy pozycji w wyszukiwarkach ani w odpowiedziach AI.",
    copyLabel: "Bezpłatne sprawdzenie tekstu strony",
    copyTitle: "Sprawdź tekst strony głównej",
    audit:
      "Sprawdź tekst, który widzą odwiedzający. Automatyczne skanowanie adresów jest chwilowo niedostępne.",
    guide: "Poradnik lokalnego SEO (po angielsku)",
    home: "Strona główna",
    answer: "Przykładowy szkic",
    month: "Plan miesięczny",
  },
  sv: {
    title: "Få koll på vad du ska publicera härnäst.",
    kicker: "SEO och synlighet i AI för småföretag",
    lead: "Milo Growth gör om webbplatskontroller och sökdata till en SEO-plan för månaden. Välj ett ämne, redigera ett utkast och bestäm när det ska publiceras.",
    example: "Se ett exempel",
    workspace: "Exempel på arbetsyta",
    brand: "Harbour Studio",
    task: "Lägg till bokningsinformation på din tjänstesida",
    why: "Besökare ser vad du erbjuder men måste lämna sidan för att ta reda på hur de bokar.",
    plan: "Lägg till pris, öppettider och en bokningslänk. Välj ett datum för att granska sidan.",
    draft: "Granska utkastet innan du schemalägger det",
    copy: "Välj en tid online. Du ser pris och lediga tider innan du bekräftar.",
    result: "Se vad som förändrats",
    evidence:
      "Anslut Google Search Console för att jämföra klick och visningar för sidan före och efter ändringen.",
    free: "En webbplats. Inget kort krävs.",
    included:
      "Börja med ett projekt i gratisversionen. AI-verktygen kräver aktivering och har månadsgränser. Publicering kräver ett betalabonnemang och en anslutning som stöds.",
    support: "Vill du ha hjälp att komma igång?",
    process: "Från sökfråga till publicerad sida",
    check: "Vilka sidor behöver ses över?",
    detail:
      "Granska webbplatsen, jämför med konkurrenter och se var ditt företag nämns i de AI-svar du följer. Välj vilka idéer du vill lägga i planen.",
    ownership: "Du väljer vad som publiceras",
    limits:
      "Sökdata beror på anslutna tjänster. AI-omnämnanden är ögonblicksbilder. Vi garanterar ingen placering i sökresultat eller AI-svar.",
    copyLabel: "Gratis textgranskning",
    copyTitle: "Granska texten på startsidan",
    audit:
      "Granska texten som dina besökare ser. Automatisk granskning via webbadress är tillfälligt avstängd.",
    guide: "Läs guiden om lokal SEO (på engelska)",
    home: "Startsida",
    answer: "Exempel på utkast",
    month: "Månadsplan",
  },
  da: {
    title: "Find dit næste emne.",
    kicker: "SEO og synlighed i AI for små virksomheder",
    lead: "Milo Growth omsætter tjek af dit website og søgedata til en månedlig SEO-plan. Vælg et emne, redigér et udkast, og bestem, hvornår det udgives.",
    example: "Se et eksempel",
    workspace: "Eksempel på arbejdsområde",
    brand: "Harbour Studio",
    task: "Tilføj bookingoplysninger på din ydelsesside",
    why: "Besøgende kan se dine ydelser, men de skal forlade siden for at finde ud af, hvordan de booker.",
    plan: "Tilføj pris, åbningstider og et bookinglink. Vælg en dato for gennemgang af siden.",
    draft: "Gennemgå udkastet, før du planlægger udgivelsen",
    copy: "Vælg en tid online. Du kan se pris og ledige tider, før du bekræfter.",
    result: "Se, hvad der ændrede sig",
    evidence:
      "Tilslut Google Search Console for at sammenligne klik og visninger for siden før og efter ændringen.",
    free: "Ét website. Intet kort påkrævet.",
    included:
      "Start med ét projekt i gratisversionen. AI-værktøjer kræver aktivering og har månedlige grænser. Udgivelse kræver et betalt abonnement og en understøttet forbindelse til dit website.",
    support: "Vil du have hjælp til opsætningen?",
    process: "Fra søgespørgsmål til udgivet side",
    check: "Hvilke sider kræver opmærksomhed?",
    detail:
      "Tjek dit website, sammenlign med konkurrenter, og se, hvor din virksomhed nævnes i de AI-svar, du følger. Vælg de idéer, du vil tilføje til planen.",
    ownership: "Du vælger, hvad der udgives",
    limits:
      "Søgedata afhænger af tilsluttede tjenester. Omtaler i AI er øjebliksbilleder. Vi garanterer ingen placering i søgeresultater eller AI-svar.",
    copyLabel: "Gratis teksttjek",
    copyTitle: "Tjek teksten på din forside",
    audit:
      "Tjek den tekst, dine besøgende ser. Automatisk scanning af webadresser er midlertidigt utilgængelig.",
    guide: "Læs guiden om lokal SEO (på engelsk)",
    home: "Forside",
    answer: "Eksempel på udkast",
    month: "Månedsplan",
  },
};
