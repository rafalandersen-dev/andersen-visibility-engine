/** Copy for the zero-AI setup path, the optional AI step and the onboarding to billing handoff.
 * A separate namespace so no existing or staged catalog key changes. */
const en = {
  "continuity.websiteHint":
    "Enter your website address. Nothing is read or generated unless you ask for it.",
  "continuity.scan.cta": "Pre-fill from my website with AI",
  "continuity.scan.hint":
    "Optional. Milo reads your homepage and suggests your business details. This uses your AI allowance. On a free account it works only if Milo has granted you AI access. You can also fill in everything yourself.",
  "continuity.fast.offer": "In a hurry? Save what you have entered and finish now. No AI is used.",
  "continuity.fast.cta": "Finish now without AI",
  "continuity.summaryIntro": "Review your setup. Saving it uses no AI.",
  "continuity.save.cta": "Save my setup",
  "continuity.done.title": "Your project is saved",
  "continuity.done.intro": "{project} is set up. Saving your details used no AI.",
  "continuity.step.eyebrow": "Your first step",
  "continuity.step.addService.title": "Add the service or product you most want customers to find",
  "continuity.step.addService.body":
    "You have not listed anything you sell yet. Topics and drafts are built around your services.",
  "continuity.step.addService.cta": "Add a service",
  "continuity.step.addWebsite.title": "Add your website address",
  "continuity.step.addWebsite.body":
    "Your project has no website yet. Milo needs it to check your pages and to connect publishing.",
  "continuity.step.addWebsite.cta": "Open project setup",
  "continuity.step.describeAudience.title": "Describe who buys {subject}",
  "continuity.step.describeAudience.body":
    "Your profile has no target audience yet. One or two sentences make later topics and drafts more relevant.",
  "continuity.step.describeAudience.cta": "Open project setup",
  "continuity.step.connectSite.title": "Connect {subject}",
  "continuity.step.connectSite.body":
    "Your profile and services are in place. Connect your website or Google Search Console to work from your real pages and search data.",
  "continuity.step.connectSite.cta": "Open connections",
  "continuity.step.unset": "Not set",
  "continuity.step.source": "Based on your saved project details",
  "continuity.step.scope": "This opens the next screen. It won’t run AI or publish anything.",
  "continuity.step.effort.addWebsite": "Paste your website address and save it.",
  "continuity.step.effort.addService": "Enter the name of one service or product and save it.",
  "continuity.step.effort.connectSite": "Choose a connection and review the access it needs.",
  "continuity.step.effort.describeAudience":
    "Write one or two sentences about your customers and what they need.",
  "continuity.ai.title": "Optional AI topic suggestions",
  "continuity.ai.body":
    "Choose which topics to add in Plan › Discover. Milo won’t scan websites, compare competitors, create a calendar or write a draft. Free accounts need AI access from Milo.",
  "continuity.ai.consent":
    "I agree to one AI request using my saved project details, materials and existing topic titles.",
  "continuity.ai.cta": "Suggest topics with AI",
  "continuity.ai.busy": "Suggesting topics…",
  "continuity.ai.saved": "Your topics are saved. Review them in Discover.",
  "continuity.ai.review": "Review saved topics",
  "continuity.ai.existing":
    "You already have suggestions in Discover. Reviewing them is free and uses no AI.",
  "continuity.ai.failed":
    "Your setup is saved. Milo couldn’t confirm the suggestions. Check Discover before trying again.",
  "continuity.ai.checking": "Checking AI access…",
  "continuity.ai.unavailable":
    "AI suggestions are unavailable right now. You can continue with your first step for free.",
  "continuity.ai.changed": "Save any changes and refresh the page to check the latest topics.",
  "continuity.ai.cost":
    "Milo requests one AI credit before generating topics. A failed attempt can still use that credit. Nothing is published and there’s no extra charge.",
  "continuity.compareHint":
    "Optional. Enter public links only. After saving, open Competitors to review them in this tab. Nothing runs automatically. Leaving setup another way discards these links.",
  "continuity.compareOpen": "Review links in Competitors",
  "continuity.billing.title": "You looked at the {plan} plan",
  "continuity.billing.body":
    "Review {plan} in Billing. Opening the plan does not start a subscription.",
  "continuity.billing.cta": "Continue to billing",
  "continuity.today.cta": "Go to Today",
  "continuity.status.loading": "Checking whether paid plans can be started for this account…",
  "continuity.status.unavailable":
    "We could not check whether paid plans can be started. Paid plan choices are held. Reload the page to try again.",
  "continuity.status.held":
    "Paid plans cannot be started online for this account yet. Nothing is charged.",
  "continuity.status.test":
    "Test checkout is on for this account. Use Stripe test payment details. No real charge is made.",
  "continuity.status.manual":
    "Your current plan was set manually by Milo. No online payment is attached to it.",
  "continuity.button.loading": "Checking…",
  "continuity.button.unavailable": "Unavailable right now",
  "continuity.button.held": "Not available yet",
  "continuity.review.title": "Review the plan you chose: {plan}",
  "continuity.review.intro":
    "You picked {plan} before setting up your project. Nothing is charged until you confirm on the secure payment page.",
  "continuity.review.price":
    "Catalogue price for your saved billing country ({country}): {price} per month.",
  "continuity.review.current": "{plan} is already your current plan. There is nothing to confirm.",
  "continuity.review.paidAlready":
    "You already have a paid plan. You can change it in the subscription section.",
  "continuity.review.checkoutUnresolved":
    "We couldn’t verify your earlier checkout. Contact support before trying another payment.",
  "continuity.review.accessConflict":
    "Contact support to review your existing plan before starting a new subscription.",
  "continuity.review.unlistedCountry":
    "Checkout requires a listed billing country. If yours is missing, contact support before choosing a paid plan.",
  "continuity.review.marketReview":
    "Your billing country needs review. Contact support before starting checkout.",
  "continuity.review.saveFailed":
    "We couldn’t save your billing profile. Save it again before continuing.",
  "continuity.review.needsCountry":
    "Save your billing country below first. The price and currency depend on it, and we do not guess it.",
  "continuity.review.unsavedCountry":
    "The billing country in the form differs from the saved one ({country}). Save the profile or switch back before you continue.",
  "continuity.review.cta": "Continue to payment for {plan}",
  "continuity.review.ctaTest": "Open test checkout for {plan}",
  "continuity.review.dismiss": "Not now",
};

type Copy = Record<keyof typeof en, string>;

const pl: Copy = {
  "continuity.websiteHint":
    "Wpisz adres swojej strony. Nic nie jest odczytywane ani generowane, dopóki o to nie poprosisz.",
  "continuity.scan.cta": "Uzupełnij z mojej strony za pomocą AI",
  "continuity.scan.hint":
    "Opcjonalnie. Milo odczyta Twoją stronę główną i zaproponuje dane firmy. To zużywa Twój limit AI. Na darmowym koncie działa tylko wtedy, gdy Milo przyznało Ci dostęp do AI. Możesz też wpisać wszystko samodzielnie.",
  "continuity.fast.offer": "Mało czasu? Zapisz wpisane dane i zakończ teraz. AI nie jest używane.",
  "continuity.fast.cta": "Zakończ teraz bez AI",
  "continuity.summaryIntro": "Sprawdź konfigurację. Jej zapisanie nie używa AI.",
  "continuity.save.cta": "Zapisz konfigurację",
  "continuity.done.title": "Twój projekt jest zapisany",
  "continuity.done.intro":
    "Projekt {project} jest gotowy. Zapisanie danych nie wymagało użycia AI.",
  "continuity.step.eyebrow": "Twój pierwszy krok",
  "continuity.step.addService.title":
    "Dodaj usługę lub produkt, który klienci mają znaleźć w pierwszej kolejności",
  "continuity.step.addService.body":
    "Nie masz jeszcze na liście niczego, co sprzedajesz. Tematy i szkice powstają wokół Twoich usług.",
  "continuity.step.addService.cta": "Dodaj usługę",
  "continuity.step.addWebsite.title": "Dodaj adres swojej strony",
  "continuity.step.addWebsite.body":
    "Projekt nie ma jeszcze strony. Milo potrzebuje jej, żeby sprawdzić Twoje podstrony i podłączyć publikowanie.",
  "continuity.step.addWebsite.cta": "Otwórz konfigurację projektu",
  "continuity.step.describeAudience.title": "Opisz, kto kupuje: {subject}",
  "continuity.step.describeAudience.body":
    "W profilu nie ma jeszcze grupy docelowej. Jedno lub dwa zdania sprawią, że późniejsze tematy i szkice będą trafniejsze.",
  "continuity.step.describeAudience.cta": "Otwórz konfigurację projektu",
  "continuity.step.connectSite.title": "Podłącz {subject}",
  "continuity.step.connectSite.body":
    "Profil i usługi są gotowe. Podłącz stronę lub Google Search Console, żeby pracować na prawdziwych podstronach i danych z wyszukiwarki.",
  "continuity.step.connectSite.cta": "Otwórz połączenia",
  "continuity.step.unset": "Nie ustawiono",
  "continuity.step.source": "Na podstawie zapisanych danych projektu",
  "continuity.step.scope":
    "Otworzysz kolejny ekran. Milo nie uruchomi AI ani niczego nie opublikuje.",
  "continuity.step.effort.addWebsite": "Wklej adres swojej strony i zapisz go.",
  "continuity.step.effort.addService":
    "Wpisz nazwę jednej usługi lub jednego produktu i zapisz ją.",
  "continuity.step.effort.connectSite": "Wybierz połączenie i sprawdź, jakich uprawnień wymaga.",
  "continuity.step.effort.describeAudience":
    "Opisz w jednym lub dwóch zdaniach, kim są Twoi klienci i czego potrzebują.",
  "continuity.ai.title": "Propozycje tematów od AI (opcjonalnie)",
  "continuity.ai.body":
    "W sekcji Plan › Odkrywaj wybierzesz tematy do dodania. Milo nie przeskanuje stron, nie porówna konkurencji ani nie utworzy kalendarza czy szkicu. Na darmowym koncie potrzebujesz dostępu do AI przyznanego przez Milo.",
  "continuity.ai.consent":
    "Zgadzam się, by Milo raz użyło AI do zaproponowania tematów na podstawie zapisanych danych projektu, materiałów i tytułów istniejących tematów.",
  "continuity.ai.cta": "Zaproponuj tematy z AI",
  "continuity.ai.busy": "Trwa przygotowywanie propozycji…",
  "continuity.ai.saved": "Tematy są zapisane. Przejrzyj je w sekcji Odkrywaj.",
  "continuity.ai.review": "Przejrzyj zapisane tematy",
  "continuity.ai.existing":
    "Masz już propozycje w sekcji Odkrywaj. Ich przeglądanie jest bezpłatne i nie wymaga AI.",
  "continuity.ai.failed":
    "Konfiguracja jest zapisana. Nie udało się potwierdzić zapisania propozycji. Przed kolejną próbą sprawdź sekcję Odkrywaj.",
  "continuity.ai.checking": "Sprawdzanie dostępu do AI…",
  "continuity.ai.unavailable":
    "Propozycje AI są teraz niedostępne. Pierwszy krok możesz wykonać bezpłatnie.",
  "continuity.ai.changed": "Zapisz zmiany i odśwież stronę, aby sprawdzić aktualne tematy.",
  "continuity.ai.cost":
    "Przed przygotowaniem propozycji Milo prosi o jeden kredyt AI. Nawet nieudana próba może go zużyć. Milo niczego nie opublikuje ani nie naliczy dodatkowych opłat.",
  "continuity.compareHint":
    "Opcjonalnie. Wpisz tylko publiczne adresy. Po zapisaniu otwórz sekcję Konkurencja w tej karcie, aby je sprawdzić. Analiza nie ruszy sama. Jeśli wyjdziesz z konfiguracji w inny sposób, linki nie zostaną zachowane.",
  "continuity.compareOpen": "Sprawdź linki w sekcji Konkurencja",
  "continuity.billing.title": "Interesował Cię plan {plan}",
  "continuity.billing.body":
    "Sprawdź plan {plan} w sekcji Rozliczenia. Otwarcie planu nie uruchamia subskrypcji.",
  "continuity.billing.cta": "Przejdź do rozliczeń",
  "continuity.today.cta": "Przejdź do widoku Dzisiaj",
  "continuity.status.loading": "Sprawdzamy, czy na tym koncie można uruchomić płatny plan…",
  "continuity.status.unavailable":
    "Nie udało się sprawdzić, czy można uruchomić płatny plan. Wybór płatnych planów jest wstrzymany. Odśwież stronę, żeby spróbować ponownie.",
  "continuity.status.held":
    "Na tym koncie nie można jeszcze uruchomić płatnego planu online. Nic nie jest pobierane.",
  "continuity.status.test":
    "Na tym koncie włączona jest płatność testowa. Użyj testowych danych płatniczych Stripe. Żadna prawdziwa opłata nie jest pobierana.",
  "continuity.status.manual":
    "Twój obecny plan został ustawiony ręcznie przez Milo. Nie jest z nim powiązana żadna płatność online.",
  "continuity.button.loading": "Sprawdzamy…",
  "continuity.button.unavailable": "Chwilowo niedostępne",
  "continuity.button.held": "Jeszcze niedostępne",
  "continuity.review.title": "Sprawdź wybrany plan: {plan}",
  "continuity.review.intro":
    "Plan {plan} został wybrany przed konfiguracją projektu. Nic nie zostanie pobrane, dopóki nie potwierdzisz tego na bezpiecznej stronie płatności.",
  "continuity.review.price":
    "Cena katalogowa dla zapisanego kraju rozliczeniowego ({country}): {price} miesięcznie.",
  "continuity.review.current": "{plan} to już Twój obecny plan. Nie ma czego potwierdzać.",
  "continuity.review.paidAlready": "Masz już płatny plan. Zmienisz go w sekcji subskrypcji.",
  "continuity.review.checkoutUnresolved":
    "Nie udało się potwierdzić statusu poprzedniej płatności. Przed kolejną próbą skontaktuj się z pomocą.",
  "continuity.review.accessConflict":
    "Przed rozpoczęciem nowej subskrypcji skontaktuj się z pomocą, aby sprawdzić dotychczasowy plan.",
  "continuity.review.unlistedCountry":
    "Aby zapłacić, wybierz swój kraj rozliczeniowy z listy. Jeśli go brakuje, skontaktuj się z pomocą przed wyborem płatnego planu.",
  "continuity.review.marketReview":
    "Twój kraj rozliczeniowy wymaga weryfikacji. Przed płatnością skontaktuj się z pomocą.",
  "continuity.review.saveFailed":
    "Nie udało się zapisać profilu rozliczeniowego. Zapisz go ponownie, aby kontynuować.",
  "continuity.review.needsCountry":
    "Najpierw zapisz poniżej kraj rozliczeniowy. Od niego zależą cena i waluta, a my go nie zgadujemy.",
  "continuity.review.unsavedCountry":
    "Kraj rozliczeniowy w formularzu różni się od zapisanego ({country}). Zapisz profil albo wróć do zapisanego kraju, zanim przejdziesz dalej.",
  "continuity.review.cta": "Przejdź do płatności za plan {plan}",
  "continuity.review.ctaTest": "Otwórz płatność testową za plan {plan}",
  "continuity.review.dismiss": "Nie teraz",
};

const sv: Copy = {
  "continuity.websiteHint":
    "Ange adressen till din webbplats. Inget läses eller genereras om du inte ber om det.",
  "continuity.scan.cta": "Fyll i från min webbplats med AI",
  "continuity.scan.hint":
    "Valfritt. Milo läser din startsida och föreslår företagsuppgifter. Det använder ditt AI-utrymme. På ett gratiskonto fungerar det bara om Milo har gett dig AI-åtkomst. Du kan också fylla i allt själv.",
  "continuity.fast.offer": "Ont om tid? Spara det du har fyllt i och avsluta nu. Ingen AI används.",
  "continuity.fast.cta": "Avsluta nu utan AI",
  "continuity.summaryIntro": "Granska din konfiguration. Att spara den använder ingen AI.",
  "continuity.save.cta": "Spara min konfiguration",
  "continuity.done.title": "Ditt projekt är sparat",
  "continuity.done.intro": "{project} är klart. Uppgifterna sparades utan AI.",
  "continuity.step.eyebrow": "Ditt första steg",
  "continuity.step.addService.title":
    "Lägg till den tjänst eller produkt du helst vill att kunder ska hitta",
  "continuity.step.addService.body":
    "Du har inte lagt till något du säljer ännu. Ämnen och utkast byggs kring dina tjänster.",
  "continuity.step.addService.cta": "Lägg till en tjänst",
  "continuity.step.addWebsite.title": "Lägg till adressen till din webbplats",
  "continuity.step.addWebsite.body":
    "Projektet har ingen webbplats ännu. Milo behöver den för att kontrollera dina sidor och koppla publicering.",
  "continuity.step.addWebsite.cta": "Öppna projektinställningarna",
  "continuity.step.describeAudience.title": "Beskriv vem som köper {subject}",
  "continuity.step.describeAudience.body":
    "Din profil saknar målgrupp. En eller två meningar gör senare ämnen och utkast mer träffsäkra.",
  "continuity.step.describeAudience.cta": "Öppna projektinställningarna",
  "continuity.step.connectSite.title": "Anslut {subject}",
  "continuity.step.connectSite.body":
    "Profil och tjänster är på plats. Anslut din webbplats eller Google Search Console för att arbeta utifrån dina riktiga sidor och sökdata.",
  "continuity.step.connectSite.cta": "Öppna anslutningar",
  "continuity.step.unset": "Inte angivet",
  "continuity.step.source": "Baserat på dina sparade projektuppgifter",
  "continuity.step.scope": "Du öppnar nästa sida. Milo använder ingen AI och publicerar ingenting.",
  "continuity.step.effort.addWebsite": "Klistra in webbadressen och spara den.",
  "continuity.step.effort.addService":
    "Skriv in namnet på en tjänst eller en produkt och spara det.",
  "continuity.step.effort.connectSite":
    "Välj en anslutning och granska vilka behörigheter som krävs.",
  "continuity.step.effort.describeAudience":
    "Beskriv dina kunder och deras behov i en eller två meningar.",
  "continuity.ai.title": "Ämnesförslag med AI (valfritt)",
  "continuity.ai.body":
    "Välj vilka ämnen du vill lägga till i Plan › Upptäck. Milo skannar inga webbplatser, jämför inga konkurrenter och skapar varken kalender eller utkast. På ett gratiskonto behöver du AI-åtkomst från Milo.",
  "continuity.ai.consent":
    "Jag godkänner att Milo använder AI en gång för att föreslå ämnen utifrån mina sparade projektuppgifter, mitt material och befintliga ämnesrubriker.",
  "continuity.ai.cta": "Föreslå ämnen med AI",
  "continuity.ai.busy": "Tar fram ämnesförslag…",
  "continuity.ai.saved": "Ämnena har sparats. Granska dem i Upptäck.",
  "continuity.ai.review": "Granska sparade ämnen",
  "continuity.ai.existing":
    "Du har redan förslag i Upptäck. Du kan granska dem gratis utan att använda AI.",
  "continuity.ai.failed":
    "Inställningarna har sparats. Milo kunde inte bekräfta att förslagen sparades. Kontrollera Upptäck innan du försöker igen.",
  "continuity.ai.checking": "Kontrollerar åtkomst till AI…",
  "continuity.ai.unavailable":
    "AI-förslag är inte tillgängliga just nu. Du kan fortsätta med ditt första steg utan kostnad.",
  "continuity.ai.changed": "Spara ändringarna och uppdatera sidan för att se aktuella ämnen.",
  "continuity.ai.cost":
    "Milo begär en AI-kredit innan förslagen tas fram. Även ett misslyckat försök kan förbruka krediten. Inget publiceras och ingen extra avgift tillkommer.",
  "continuity.compareHint":
    "Valfritt. Ange endast offentliga länkar. När du har sparat kan du granska dem i Konkurrenter i den här fliken. Ingen analys startar automatiskt. Länkarna försvinner om du lämnar inställningarna på annat sätt.",
  "continuity.compareOpen": "Granska länkar i Konkurrenter",
  "continuity.billing.title": "Du tittade på planen {plan}",
  "continuity.billing.body":
    "Granska {plan} under Fakturering. Att öppna planen startar inget abonnemang.",
  "continuity.billing.cta": "Fortsätt till fakturering",
  "continuity.today.cta": "Gå till Idag",
  "continuity.status.loading": "Kontrollerar om betalda planer kan startas för det här kontot…",
  "continuity.status.unavailable":
    "Vi kunde inte kontrollera om betalda planer kan startas. Val av betalda planer är pausade. Ladda om sidan för att försöka igen.",
  "continuity.status.held":
    "Betalda planer kan ännu inte startas online för det här kontot. Inget debiteras.",
  "continuity.status.test":
    "Testbetalning är aktiverad för det här kontot. Använd Stripes testuppgifter. Ingen riktig debitering görs.",
  "continuity.status.manual":
    "Din nuvarande plan har ställts in manuellt av Milo. Ingen onlinebetalning är kopplad till den.",
  "continuity.button.loading": "Kontrollerar…",
  "continuity.button.unavailable": "Inte tillgängligt just nu",
  "continuity.button.held": "Inte tillgängligt ännu",
  "continuity.review.title": "Granska planen du valde: {plan}",
  "continuity.review.intro":
    "Du valde {plan} innan du konfigurerade projektet. Inget debiteras förrän du bekräftar på den säkra betalsidan.",
  "continuity.review.price":
    "Katalogpris för ditt sparade faktureringsland ({country}): {price} per månad.",
  "continuity.review.current": "{plan} är redan din nuvarande plan. Det finns inget att bekräfta.",
  "continuity.review.paidAlready":
    "Du har redan en betald plan. Du kan ändra det under Abonnemang.",
  "continuity.review.checkoutUnresolved":
    "Vi kunde inte bekräfta statusen för ditt tidigare köp. Kontakta supporten innan du försöker betala igen.",
  "continuity.review.accessConflict":
    "Kontakta supporten för att gå igenom din befintliga plan innan du tecknar ett nytt abonnemang.",
  "continuity.review.unlistedCountry":
    "Välj ditt faktureringsland i listan för att betala. Om landet saknas, kontakta supporten innan du väljer ett betalabonnemang.",
  "continuity.review.marketReview":
    "Ditt faktureringsland behöver granskas. Kontakta supporten innan du betalar.",
  "continuity.review.saveFailed":
    "Det gick inte att spara din faktureringsprofil. Spara den igen för att fortsätta.",
  "continuity.review.needsCountry":
    "Spara först ditt faktureringsland nedan. Pris och valuta beror på det, och vi gissar det inte.",
  "continuity.review.unsavedCountry":
    "Faktureringslandet i formuläret skiljer sig från det sparade ({country}). Spara profilen eller byt tillbaka innan du fortsätter.",
  "continuity.review.cta": "Fortsätt till betalning för {plan}",
  "continuity.review.ctaTest": "Öppna testbetalning för {plan}",
  "continuity.review.dismiss": "Inte nu",
};

const da: Copy = {
  "continuity.websiteHint":
    "Indtast adressen på dit website. Intet læses eller genereres, medmindre du beder om det.",
  "continuity.scan.cta": "Udfyld fra mit website med AI",
  "continuity.scan.hint":
    "Valgfrit. Milo læser din forside og foreslår virksomhedsoplysninger. Det bruger af dit AI-forbrug. På en gratis konto virker det kun, hvis Milo har givet dig AI-adgang. Du kan også udfylde det hele selv.",
  "continuity.fast.offer":
    "Har du travlt? Gem det, du har udfyldt, og afslut nu. Der bruges ingen AI.",
  "continuity.fast.cta": "Afslut nu uden AI",
  "continuity.summaryIntro": "Gennemgå din opsætning. Det bruger ingen AI at gemme den.",
  "continuity.save.cta": "Gem min opsætning",
  "continuity.done.title": "Dit projekt er gemt",
  "continuity.done.intro": "{project} er klar. Oplysningerne blev gemt uden AI.",
  "continuity.step.eyebrow": "Dit første skridt",
  "continuity.step.addService.title":
    "Tilføj den ydelse eller det produkt, du helst vil have kunderne til at finde",
  "continuity.step.addService.body":
    "Du har endnu ikke tilføjet noget, du sælger. Emner og udkast bygges op omkring dine ydelser.",
  "continuity.step.addService.cta": "Tilføj en ydelse",
  "continuity.step.addWebsite.title": "Tilføj adressen på dit website",
  "continuity.step.addWebsite.body":
    "Projektet har endnu ikke noget website. Milo skal bruge det til at tjekke dine sider og forbinde udgivelse.",
  "continuity.step.addWebsite.cta": "Åbn projektopsætning",
  "continuity.step.describeAudience.title": "Beskriv, hvem der køber {subject}",
  "continuity.step.describeAudience.body":
    "Din profil mangler en målgruppe. En eller to sætninger gør senere emner og udkast mere relevante.",
  "continuity.step.describeAudience.cta": "Åbn projektopsætning",
  "continuity.step.connectSite.title": "Forbind {subject}",
  "continuity.step.connectSite.body":
    "Profil og ydelser er på plads. Forbind dit website eller Google Search Console for at arbejde ud fra dine rigtige sider og søgedata.",
  "continuity.step.connectSite.cta": "Åbn forbindelser",
  "continuity.step.unset": "Ikke angivet",
  "continuity.step.source": "Baseret på dine gemte projektoplysninger",
  "continuity.step.scope": "Du åbner næste side. Milo bruger ikke AI og udgiver ikke noget.",
  "continuity.step.effort.addWebsite": "Indsæt adressen på dit website, og gem den.",
  "continuity.step.effort.addService": "Skriv navnet på én ydelse eller ét produkt, og gem det.",
  "continuity.step.effort.connectSite":
    "Vælg en forbindelse, og gennemgå de nødvendige tilladelser.",
  "continuity.step.effort.describeAudience":
    "Beskriv dine kunder og deres behov i en eller to sætninger.",
  "continuity.ai.title": "Emneforslag med AI (valgfrit)",
  "continuity.ai.body":
    "Vælg i Plan › Opdag, hvilke emner du vil tilføje. Milo scanner ingen websites, sammenligner ingen konkurrenter og opretter hverken kalender eller udkast. På en gratis konto skal Milo give dig adgang til AI.",
  "continuity.ai.consent":
    "Jeg accepterer, at Milo bruger AI én gang til at foreslå emner ud fra mine gemte projektoplysninger, mit materiale og eksisterende emnetitler.",
  "continuity.ai.cta": "Foreslå emner med AI",
  "continuity.ai.busy": "Finder emneforslag…",
  "continuity.ai.saved": "Emnerne er gemt. Gennemgå dem i Opdag.",
  "continuity.ai.review": "Gennemgå gemte emner",
  "continuity.ai.existing":
    "Du har allerede forslag i Opdag. Du kan gennemgå dem gratis uden at bruge AI.",
  "continuity.ai.failed":
    "Din opsætning er gemt. Milo kunne ikke bekræfte, at forslagene blev gemt. Tjek Opdag, før du prøver igen.",
  "continuity.ai.checking": "Kontrollerer adgang til AI…",
  "continuity.ai.unavailable":
    "AI-forslag er ikke tilgængelige lige nu. Du kan fortsætte med dit første trin gratis.",
  "continuity.ai.changed": "Gem ændringerne, og genindlæs siden for at se de aktuelle emner.",
  "continuity.ai.cost":
    "Milo anmoder om én AI-kredit, før forslagene bliver lavet. Et mislykket forsøg kan stadig bruge kreditten. Intet bliver udgivet, og det koster ikke ekstra.",
  "continuity.compareHint":
    "Valgfrit. Indtast kun offentlige links. Efter du har gemt, kan du gennemgå dem i Konkurrenter i denne fane. Ingen analyse starter automatisk. Dine links forsvinder, hvis du forlader opsætningen på en anden måde.",
  "continuity.compareOpen": "Gennemgå links i Konkurrenter",
  "continuity.billing.title": "Du kiggede på planen {plan}",
  "continuity.billing.body":
    "Gennemgå {plan} under Fakturering. Du starter ikke et abonnement ved at åbne planen.",
  "continuity.billing.cta": "Fortsæt til fakturering",
  "continuity.today.cta": "Gå til I dag",
  "continuity.status.loading": "Tjekker, om betalte planer kan startes for denne konto…",
  "continuity.status.unavailable":
    "Vi kunne ikke tjekke, om betalte planer kan startes. Valg af betalte planer er sat på hold. Genindlæs siden for at prøve igen.",
  "continuity.status.held":
    "Betalte planer kan endnu ikke startes online for denne konto. Der opkræves intet.",
  "continuity.status.test":
    "Testbetaling er slået til for denne konto. Brug Stripes testoplysninger. Der foretages ingen rigtig opkrævning.",
  "continuity.status.manual":
    "Din nuværende plan er sat manuelt af Milo. Der er ikke knyttet nogen onlinebetaling til den.",
  "continuity.button.loading": "Tjekker…",
  "continuity.button.unavailable": "Ikke tilgængelig lige nu",
  "continuity.button.held": "Ikke tilgængelig endnu",
  "continuity.review.title": "Gennemgå den plan, du valgte: {plan}",
  "continuity.review.intro":
    "Du valgte {plan}, før du satte projektet op. Der opkræves intet, før du bekræfter på den sikre betalingsside.",
  "continuity.review.price":
    "Katalogpris for dit gemte faktureringsland ({country}): {price} om måneden.",
  "continuity.review.current": "{plan} er allerede din nuværende plan. Der er intet at bekræfte.",
  "continuity.review.paidAlready":
    "Du har allerede en betalt plan. Du kan ændre det under Abonnement.",
  "continuity.review.checkoutUnresolved":
    "Vi kunne ikke bekræfte status på dit tidligere køb. Kontakt support, før du prøver at betale igen.",
  "continuity.review.accessConflict":
    "Kontakt support for at gennemgå din nuværende plan, før du tegner et nyt abonnement.",
  "continuity.review.unlistedCountry":
    "Vælg dit faktureringsland på listen for at betale. Hvis landet mangler, skal du kontakte support, før du vælger et betalt abonnement.",
  "continuity.review.marketReview":
    "Dit faktureringsland skal gennemgås. Kontakt support, før du betaler.",
  "continuity.review.saveFailed":
    "Vi kunne ikke gemme din faktureringsprofil. Gem den igen for at fortsætte.",
  "continuity.review.needsCountry":
    "Gem først dit faktureringsland nedenfor. Pris og valuta afhænger af det, og vi gætter det ikke.",
  "continuity.review.unsavedCountry":
    "Faktureringslandet i formularen er et andet end det gemte ({country}). Gem profilen, eller skift tilbage, før du fortsætter.",
  "continuity.review.cta": "Fortsæt til betaling for {plan}",
  "continuity.review.ctaTest": "Åbn testbetaling for {plan}",
  "continuity.review.dismiss": "Ikke nu",
};

export const continuityCopy = { en, pl, sv, da } as const;
export type ContinuityKey = keyof typeof en;

/** Falls back to English for any language without a translation here. */
export function continuityText(
  language: string | undefined,
  key: ContinuityKey,
  vars: Record<string, string> = {},
): string {
  const table: Copy = (continuityCopy as Record<string, Copy>)[language ?? ""] ?? en;
  return table[key].replace(/\{(\w+)\}/g, (m, name: string) => vars[name] ?? m);
}
