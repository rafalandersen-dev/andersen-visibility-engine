import type { OnboardingLanguage } from "../lib/types";
import type { PageSpeedFinding } from "../lib/technical-performance-findings";

type FindingCopy = {
  advice: Record<PageSpeedFinding["id"], string>;
  estimate: string;
  metricNames: string;
  measuredPage: string;
  draft: string;
  retest: string;
  image: string;
};

export const pageSpeedFindingCopy: Record<OnboardingLanguage, FindingCopy> = {
  en: {
    advice: {
      "image-delivery-insight":
        "Choose an image using its estimated byte saving. Try resizing or compressing it, then check text legibility and image quality at the displayed size.",
      "render-blocking-insight":
        "Inspect the stylesheets and scripts that block the first paint. Test deferring one noncritical resource and check the initial layout.",
      "unused-javascript":
        "Check JavaScript coverage during the first load. Test loading one unused module only when its feature opens, then exercise that feature.",
    },
    metricNames:
      "FCP is when the first text or image appears. LCP is when the largest visible image or text block appears.",
    measuredPage: "Measured page after redirects (query parameters omitted)",
    estimate: "Lighthouse estimated savings",
    draft:
      "Prepare one small change as a draft for my review. Identify the affected resource from the page source before editing.",
    retest:
      "Repeat PageSpeed with the exact requested URL saved in Milo history, including its original parameters, and the same device profile. Compare FCP and LCP across three fresh runs and report the measured difference.",
    image: "Candidate image and estimated byte saving",
  },
  pl: {
    advice: {
      "image-delivery-insight":
        "Sprawdź obrazy na tej stronie. Wybierz obraz na podstawie szacowanej oszczędności i zmniejsz jego wymiary lub wagę, a potem sprawdź czytelność tekstu i jakość w rozmiarze widocznym na stronie.",
      "render-blocking-insight":
        "Sprawdź, które arkusze stylów i skrypty opóźniają pojawienie się pierwszej treści. Przetestuj odroczenie jednego zbędnego na początku pliku i sprawdź układ strony.",
      "unused-javascript":
        "Sprawdź, które moduły JavaScript są używane podczas pierwszego ładowania. Przetestuj wczytywanie jednego nieużywanego modułu dopiero po otwarciu jego funkcji i sprawdź jej działanie.",
    },
    metricNames:
      "FCP to czas do pojawienia się pierwszego tekstu lub obrazu. LCP to czas do wyświetlenia największego widocznego obrazu lub bloku tekstu.",
    measuredPage: "Zmierzona strona po przekierowaniach (adres bez parametrów zapytania)",
    estimate: "Oszacowanie możliwej oszczędności według Lighthouse",
    draft:
      "Przygotuj jedną małą zmianę w wersji roboczej do mojej oceny. Przed edycją potwierdź w źródle strony, którego pliku dotyczy zmiana.",
    retest:
      "Powtórz PageSpeed dla dokładnego adresu podanego w historii Milo, ze wszystkimi pierwotnymi parametrami i na tym samym profilu urządzenia. Porównaj FCP i LCP w trzech próbach z pustą pamięcią podręczną i podaj zmierzoną różnicę.",
    image: "Obraz do sprawdzenia i szacowana oszczędność danych",
  },
  sv: {
    advice: {
      "image-delivery-insight":
        "Granska sidans bilder. Välj en bild utifrån den uppskattade besparingen. Prova att ändra storlek eller komprimera den och kontrollera textens läsbarhet och bildkvaliteten i visningsstorleken.",
      "render-blocking-insight":
        "Granska de stilmallar och skript som fördröjer den första visningen. Prova att senarelägga en resurs som inte behövs direkt och kontrollera sidans första vy.",
      "unused-javascript":
        "Granska vilken JavaScript-kod som används när sidan öppnas. Prova att ladda en oanvänd modul först när funktionen öppnas och kontrollera att den fungerar.",
    },
    metricNames:
      "FCP visar när den första texten eller bilden syns. LCP visar när den största synliga bilden eller det största textblocket visas.",
    measuredPage: "Uppmätt sida efter omdirigeringar (adress utan frågeparametrar)",
    estimate: "Uppskattad tidsbesparing enligt Lighthouse",
    draft:
      "Förbered en liten ändring som ett utkast för min granskning. Identifiera den berörda resursen i sidans källkod före ändringen.",
    retest:
      "Kör PageSpeed igen med exakt den begärda adressen i Milos historik, inklusive dess ursprungliga parametrar, och samma enhetsprofil. Jämför FCP och LCP i tre körningar med tom cache och redovisa den uppmätta skillnaden.",
    image: "Bild att granska och uppskattad databesparing",
  },
  da: {
    advice: {
      "image-delivery-insight":
        "Gennemgå billederne på siden. Vælg et billede ud fra den anslåede besparelse. Prøv at tilpasse størrelsen eller komprimere det, og kontrollér tekstens læsbarhed og billedkvaliteten i den viste størrelse.",
      "render-blocking-insight":
        "Undersøg, hvilke typografiark og scripts der forsinker den første visning. Prøv at udskyde en ressource, der ikke skal bruges med det samme, og kontrollér sidens første visning.",
      "unused-javascript":
        "Undersøg, hvilken JavaScript-kode der bruges ved første indlæsning. Prøv først at indlæse et ubrugt modul, når funktionen åbnes, og kontrollér, at den virker.",
    },
    metricNames:
      "FCP viser, hvornår den første tekst eller det første billede ses. LCP viser, hvornår det største synlige billede eller den største tekstblok vises.",
    measuredPage: "Målt side efter omdirigeringer (adresse uden forespørgselsparametre)",
    estimate: "Anslået tidsbesparelse ifølge Lighthouse",
    draft:
      "Forbered en lille ændring som et udkast til min gennemgang. Find den berørte ressource i sidens kildekode før ændringen.",
    retest:
      "Kør PageSpeed igen med den præcise adresse fra anmodningen i Milos historik, inklusive dens oprindelige parametre, og samme enhedsprofil. Sammenlign FCP og LCP i tre kørsler med tom cache, og oplys den målte forskel.",
    image: "Billede til gennemgang og anslået databesparelse",
  },
};
