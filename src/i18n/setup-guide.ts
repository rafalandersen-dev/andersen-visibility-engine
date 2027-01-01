import type { OnboardingLanguage } from "@/lib/types";
import type { GuideStep } from "@/lib/setup-guide";

type GuideCopy = {
  title: string;
  intro: string;
  nav: string;
  step: string;
  example: string;
  previous: string;
  next: string;
  copy: string;
  copied: string;
  manual: string;
  today: string;
  fromAudit: string;
  fixedSite: string;
  steps: Record<
    GuideStep,
    {
      label: string;
      title: string;
      body: string;
      example: string;
      tip: string;
    }
  >;
};

const en = {
  title: "Set up your first project",
  intro:
    "Choose the guide language at the top. A copied link saves your place in the guide without saving any project details.",
  nav: "Project setup steps",
  step: "Step",
  example: "Example",
  previous: "Previous",
  next: "Next",
  copy: "Copy step link",
  copied: "Step link copied",
  manual: "Select and copy this link",
  today: "Go to Today",
  fromAudit:
    "If you brought a suggested task from the free audit, choose “{action}” and check the task before saving it.",
  fixedSite:
    "A suggested task from the audit locks the scanned address. If only the address carried over, you can edit it.",
  steps: {
    market: {
      label: "Market",
      title: "Where are your customers?",
      body: "Choose the country you want to reach. Check the suggested currency and languages.",
      example:
        "Hjul 17, a fictional bike shop in Malmö, chooses Sweden. Milo suggests SEK and Swedish.",
      tip: "You can use Milo in English and write for customers in Swedish.",
    },
    website: {
      label: "Website",
      title: "Have a website?",
      body: "Enter a homepage, upload brand guidelines or skip this step. AI prefill is optional and may use your allowance even if it returns no suggestions.",
      example: "Hjul 17 enters hjul17.example and fills in the shop details by hand.",
      tip: "Check any AI suggestions against your current services and locations.",
    },
    profile: {
      label: "Profile",
      title: "Who do you help?",
      body: "Enter your business name. Add your location and describe who you serve.",
      example: "Hjul 17 repairs bikes for people who cycle to work in Malmö.",
      tip: "Short on time? Once you enter a business name, you can choose “Finish now without AI”.",
    },
    offer: {
      label: "Offer",
      title: "What should customers find first?",
      body: "Add one service or product and set its priority. Describe what’s included.",
      example: "Hjul 17 adds a spring bike tune-up as a high-priority service.",
      tip: "Name the work a customer can book, such as checking the brakes and adjusting the gears.",
    },
    competitors: {
      label: "Competitors",
      title: "Who else might customers consider?",
      body: "Add up to three competitor websites. You can leave these fields blank.",
      example: "Hjul 17 adds pedal8.example, another workshop offering spring tune-ups in Malmö.",
      tip: "Choose a shop serving the same customers in the same area.",
    },
    goal: {
      label: "Goal",
      title: "What would you like customers to do?",
      body: "Choose the outcome that matters most right now. You can change it later.",
      example: "Hjul 17 chooses “More bookings” for spring tune-ups.",
      tip: "Write down what you’ll count, such as confirmed workshop appointments each week.",
    },
    review: {
      label: "Review",
      title: "Ready to save?",
      body: "Check the summary and choose “Save my setup”. Saving uses no AI and publishes nothing. On “Review what Milo knows”, choose “Continue with reviewed knowledge” or “Skip for now” to finish.",
      example:
        "Hjul 17 checks that the summary shows one service, one competitor and “More bookings”.",
      tip: "Pick one next action. Hjul 17 can choose “Open connections” to connect its website.",
    },
  },
};

const pl = {
  title: "Skonfiguruj swój pierwszy projekt",
  intro:
    "Wybierz język instrukcji u góry strony. Skopiowany link prowadzi do tego kroku i nie zawiera danych projektu.",
  nav: "Kroki konfiguracji projektu",
  step: "Krok",
  example: "Przykład",
  previous: "Wstecz",
  next: "Dalej",
  copy: "Kopiuj link do kroku",
  copied: "Link do kroku skopiowany",
  manual: "Zaznacz i skopiuj ten link",
  today: "Przejdź do widoku Dzisiaj",
  fromAudit:
    "Jeśli z bezpłatnego audytu przeniesiono propozycję zadania, wybierz „{action}” i sprawdź zadanie przed zapisaniem.",
  fixedSite:
    "Jeśli przeniesiono propozycję zadania z audytu, adres strony jest zablokowany. Jeśli przeniesiono tylko adres, możesz go zmienić.",
  steps: {
    market: {
      label: "Rynek",
      title: "Gdzie są Twoi klienci?",
      body: "Wybierz kraj, w którym chcesz dotrzeć do klientów. Sprawdź proponowaną walutę i języki.",
      example:
        "Hjul 17, fikcyjny sklep rowerowy w Malmö, wybiera Szwecję. Milo proponuje walutę SEK i język szwedzki.",
      tip: "Możesz korzystać z Milo po polsku i pisać dla klientów po szwedzku.",
    },
    website: {
      label: "Strona",
      title: "Masz już stronę?",
      body: "Wpisz adres strony, prześlij wytyczne marki lub pomiń ten krok. Opcjonalne uzupełnianie danych przez AI może wykorzystać część limitu, nawet jeśli nie otrzymasz propozycji.",
      example: "Hjul 17 podaje adres hjul17.example i ręcznie wpisuje dane sklepu.",
      tip: "Sprawdź, czy AI poprawnie podaje zakres usług i obszar działania firmy.",
    },
    profile: {
      label: "Profil",
      title: "Komu pomagasz?",
      body: "Wpisz nazwę firmy. Dodaj lokalizację i krótko opisz swoich klientów.",
      example: "Hjul 17 naprawia rowery osób, które dojeżdżają do pracy w Malmö.",
      tip: "Masz mało czasu? Po wpisaniu nazwy firmy możesz wybrać „Zakończ teraz bez AI”.",
    },
    offer: {
      label: "Oferta",
      title: "Co klienci powinni znaleźć w pierwszej kolejności?",
      body: "Dodaj jedną usługę lub jeden produkt i ustaw priorytet. Opisz, co wchodzi w skład oferty.",
      example: "Hjul 17 dodaje wiosenny przegląd roweru jako usługę o wysokim priorytecie.",
      tip: "Wymień konkretne czynności, na przykład kontrolę hamulców i regulację przerzutek.",
    },
    competitors: {
      label: "Konkurencja",
      title: "Kogo jeszcze mogą wybrać klienci?",
      body: "Dodaj adresy stron maksymalnie trzech konkurentów. Możesz też zostawić te pola puste.",
      example:
        "Hjul 17 dodaje pedal8.example, stronę innego warsztatu w Malmö, który oferuje wiosenne przeglądy.",
      tip: "Wybierz sklep z tej samej okolicy, który obsługuje podobnych klientów.",
    },
    goal: {
      label: "Cel",
      title: "Co mają zrobić klienci?",
      body: "Wybierz cel, na którym teraz najbardziej Ci zależy. Możesz go później zmienić.",
      example:
        "Hjul 17 wybiera „Więcej rezerwacji”, żeby zachęcić klientów do umawiania się na wiosenne przeglądy.",
      tip: "Ustal, jak sprawdzisz postępy. Możesz co tydzień liczyć potwierdzone wizyty w warsztacie.",
    },
    review: {
      label: "Podsumowanie",
      title: "Wszystko się zgadza?",
      body: "Sprawdź podsumowanie i wybierz „Zapisz konfigurację”. Milo zapisze dane bez użycia AI i niczego nie opublikuje. Na ekranie „Sprawdź, co Milo wie” wybierz „Kontynuuj ze sprawdzoną wiedzą” lub „Pomiń na razie”, aby zakończyć konfigurację.",
      example:
        "Hjul 17 sprawdza, czy w podsumowaniu widać jedną usługę, jednego konkurenta i cel „Więcej rezerwacji”.",
      tip: "Wybierz jedno działanie na początek. Hjul 17 może wybrać „Otwórz połączenia”, aby połączyć stronę z Milo.",
    },
  },
};

const sv = {
  title: "Skapa ditt första projekt",
  intro:
    "Välj språk för guiden högst upp. Den kopierade länken leder till det här steget och innehåller inga projektuppgifter.",
  nav: "Steg för att skapa ett projekt",
  step: "Steg",
  example: "Exempel",
  previous: "Föregående",
  next: "Nästa",
  copy: "Kopiera länk till steget",
  copied: "Länken till steget har kopierats",
  manual: "Markera och kopiera länken",
  today: "Gå till Idag",
  fromAudit:
    "Om du tog med ett uppgiftsförslag från den kostnadsfria granskningen väljer du ”{action}” och kontrollerar uppgiften innan du sparar den.",
  fixedSite:
    "Med ett uppgiftsförslag från granskningen är webbadressen låst. Om bara adressen följde med kan du ändra den.",
  steps: {
    market: {
      label: "Marknad",
      title: "Var finns dina kunder?",
      body: "Välj det land där du vill nå kunder. Kontrollera förslagen på valuta och språk.",
      example:
        "Hjul 17, en fiktiv cykelbutik i Malmö, väljer Sverige. Milo föreslår SEK och svenska.",
      tip: "Du kan använda Milo på engelska och skriva för kunderna på svenska.",
    },
    website: {
      label: "Webbplats",
      title: "Har du en webbplats?",
      body: "Ange webbadressen, ladda upp varumärkesriktlinjer eller hoppa över steget. Att låta AI fylla i uppgifter är frivilligt och kan förbruka en del av din kvot även om du inte får några förslag.",
      example: "Hjul 17 anger hjul17.example och fyller i butikens uppgifter för hand.",
      tip: "Kontrollera att AI-förslagen stämmer med dina tjänster och de orter du arbetar på.",
    },
    profile: {
      label: "Profil",
      title: "Vem hjälper du?",
      body: "Ange företagets namn. Lägg till orten och beskriv dina kunder.",
      example: "Hjul 17 reparerar cyklar åt personer som cyklar till jobbet i Malmö.",
      tip: "Ont om tid? När du har angett företagsnamnet kan du välja ”Avsluta nu utan AI”.",
    },
    offer: {
      label: "Utbud",
      title: "Vad ska kunderna hitta först?",
      body: "Lägg till en tjänst eller produkt och välj prioritet. Beskriv vad som ingår.",
      example: "Hjul 17 lägger till vårservice för cyklar som en tjänst med hög prioritet.",
      tip: "Beskriv vad verkstaden gör, till exempel att kontrollera bromsarna och justera växlarna.",
    },
    competitors: {
      label: "Konkurrenter",
      title: "Vilka andra företag överväger kunderna?",
      body: "Lägg till webbadresser för upp till tre konkurrenter. Du kan också lämna fälten tomma.",
      example:
        "Hjul 17 lägger till pedal8.example, en annan verkstad i Malmö som erbjuder vårservice.",
      tip: "Välj en butik som vänder sig till samma kunder i samma område.",
    },
    goal: {
      label: "Mål",
      title: "Vad vill du att kunderna ska göra?",
      body: "Välj det mål som är viktigast just nu. Du kan ändra det senare.",
      example: "Hjul 17 väljer ”Fler bokningar” för vårservicen.",
      tip: "Skriv ner vad du tänker mäta, till exempel antalet bekräftade verkstadsbokningar per vecka.",
    },
    review: {
      label: "Översikt",
      title: "Stämmer allt?",
      body: "Granska sammanfattningen och välj ”Spara min konfiguration”. När du sparar används ingen AI och inget publiceras. På sidan ”Granska vad Milo vet” väljer du ”Fortsätt med granskad kunskap” eller ”Hoppa över tills vidare” för att slutföra inställningarna.",
      example:
        "Hjul 17 kontrollerar att en tjänst, en konkurrent och målet ”Fler bokningar” finns med.",
      tip: "Välj en sak att börja med. Hjul 17 kan välja ”Öppna anslutningar” för att ansluta webbplatsen.",
    },
  },
};

const da = {
  title: "Opret dit første projekt",
  intro:
    "Vælg sprog for guiden øverst. Det kopierede link fører til dette trin og indeholder ingen projektoplysninger.",
  nav: "Trin til opsætning af projektet",
  step: "Trin",
  example: "Eksempel",
  previous: "Forrige",
  next: "Næste",
  copy: "Kopiér link til trinnet",
  copied: "Linket til trinnet er kopieret",
  manual: "Markér og kopiér linket",
  today: "Gå til I dag",
  fromAudit:
    "Har du taget et opgaveforslag med fra den gratis analyse? Vælg ”{action}”, og gennemgå opgaven, før du gemmer den.",
  fixedSite:
    "Med et opgaveforslag fra analysen er webadressen låst. Hvis kun adressen fulgte med, kan du ændre den.",
  steps: {
    market: {
      label: "Marked",
      title: "Hvor er dine kunder?",
      body: "Vælg det land, hvor du vil nå kunderne. Tjek forslagene til valuta og sprog.",
      example:
        "Hjul 17, en fiktiv cykelbutik i Malmø, vælger Sverige. Milo foreslår SEK og svensk.",
      tip: "Du kan bruge Milo på dansk og skrive til kunderne på svensk.",
    },
    website: {
      label: "Website",
      title: "Har du et website?",
      body: "Angiv webadressen, upload retningslinjer for dit brand, eller spring trinnet over. Du kan vælge at lade AI udfylde felterne. Det kan bruge en del af din kvote, selv hvis du ikke får nogen forslag.",
      example: "Hjul 17 angiver hjul17.example og udfylder selv butikkens oplysninger.",
      tip: "Tjek, at AI-forslagene passer til dine ydelser og de områder, du dækker.",
    },
    profile: {
      label: "Profil",
      title: "Hvem hjælper du?",
      body: "Indtast virksomhedens navn. Angiv byen, og beskriv dine kunder.",
      example: "Hjul 17 reparerer cykler for folk, der cykler til arbejde i Malmø.",
      tip: "Har du travlt? Når du har angivet virksomhedens navn, kan du vælge ”Afslut nu uden AI”.",
    },
    offer: {
      label: "Udvalg",
      title: "Hvad skal kunderne finde først?",
      body: "Tilføj en ydelse eller et produkt, og vælg prioritet. Beskriv, hvad der indgår.",
      example: "Hjul 17 tilføjer forårseftersyn af cykler som en ydelse med høj prioritet.",
      tip: "Nævn konkrete opgaver som at tjekke bremserne og justere gearene.",
    },
    competitors: {
      label: "Konkurrenter",
      title: "Hvem overvejer kunderne ellers?",
      body: "Tilføj webadresser på op til tre konkurrenter. Du kan også lade felterne stå tomme.",
      example:
        "Hjul 17 tilføjer pedal8.example, et andet værksted i Malmø, der tilbyder forårseftersyn.",
      tip: "Vælg en butik, der henvender sig til samme kunder i samme område.",
    },
    goal: {
      label: "Mål",
      title: "Hvad vil du have kunderne til at gøre?",
      body: "Vælg det mål, der er vigtigst lige nu. Du kan ændre det senere.",
      example: "Hjul 17 vælger ”Flere bookinger” til forårseftersyn.",
      tip: "Skriv ned, hvad du vil tælle, for eksempel antallet af bekræftede værkstedstider om ugen.",
    },
    review: {
      label: "Oversigt",
      title: "Ser alt rigtigt ud?",
      body: "Gennemgå oversigten, og vælg ”Gem min opsætning”. Når du gemmer, bruges der ingen AI, og intet bliver udgivet. På siden ”Gennemgå, hvad Milo ved” skal du vælge ”Fortsæt med gennemgået viden” eller ”Spring over indtil videre” for at afslutte opsætningen.",
      example:
        "Hjul 17 tjekker, at oversigten viser én ydelse, én konkurrent og målet ”Flere bookinger”.",
      tip: "Vælg én ting at starte med. Hjul 17 kan vælge ”Åbn forbindelser” for at forbinde sit website med Milo.",
    },
  },
};

export const setupGuideCopy = { en, pl, sv, da } satisfies Record<OnboardingLanguage, GuideCopy>;
