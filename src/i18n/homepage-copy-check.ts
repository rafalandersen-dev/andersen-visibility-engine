/** Copy for the browser-only homepage text check. Its own namespace: no existing key changes. */
const en = {
  "copyCheck.title": "Check your homepage text",
  "copyCheck.intro": "Paste the text visitors see on your homepage to find what to improve first.",
  "copyCheck.limits":
    "Milo checks the text in your browser. It does not upload it, visit the page or predict rankings.",
  "copyCheck.text.label": "Homepage text",
  "copyCheck.text.help": "At least {min} words, up to {max} characters.",
  "copyCheck.name.label": "Business name (optional)",
  "copyCheck.area.label": "Service area (optional)",
  "copyCheck.area.help": "For example a town or district.",
  "copyCheck.check": "Check my text",
  "copyCheck.reset": "Clear",
  "copyCheck.error.empty": "Paste your homepage text first.",
  "copyCheck.error.short": "Paste a bit more text. At least {min} words are needed.",
  "copyCheck.error.long":
    "The text is longer than {max} characters. Shorten it to the main homepage text.",
  "copyCheck.error.url":
    "This check reads pasted text only and cannot open a link. Paste the text from the page.",
  "copyCheck.error.html": "This looks like page code. Paste the visible text instead.",
  "copyCheck.results.title": "What to fix first",
  "copyCheck.results.none":
    "These checks found no gaps. That only means the basics below are present in the pasted text.",
  "copyCheck.present.title": "Already in your text",
  "copyCheck.priority.high": "Fix first",
  "copyCheck.priority.medium": "Worth fixing",
  "copyCheck.priority.low": "Nice to have",
  "copyCheck.evidence": "From your text",
  "copyCheck.evidence.none": "Nothing matching was found in the pasted text.",
  "copyCheck.copy": "Copy as task",
  "copyCheck.copied": "Copied",
  "copyCheck.copyFailed": "Could not copy. Select the task text below.",
  "copyCheck.task.prefix": "Homepage task",
  "copyCheck.fix.nextStepMissing.title": "Tell visitors what to do next",
  "copyCheck.fix.nextStepMissing.action":
    "Add one clear next step near the top, such as booking, calling or asking for a quote, and repeat it at the end.",
  "copyCheck.fix.nextStepLate.title": "Move the next step higher",
  "copyCheck.fix.nextStepLate.action":
    "The first invitation to act appears in the second half of the text. Put it in the opening lines too.",
  "copyCheck.fix.contactMissing.title": "Add a phone number or email address",
  "copyCheck.fix.contactMissing.action":
    "The text has no phone number or email address. Add at least one where visitors can see it without searching.",
  "copyCheck.fix.areaMissing.title": "Say that you serve {area}",
  "copyCheck.fix.areaMissing.action":
    "{area} does not appear in the text. Name it in the opening lines so local visitors know you serve them.",
  "copyCheck.fix.areaLate.title": "Mention {area} earlier",
  "copyCheck.fix.areaLate.action":
    "{area} first appears well after the opening. Name it in the first lines.",
  "copyCheck.fix.nameMissing.title": "Use your business name in the text",
  "copyCheck.fix.nameMissing.action":
    "{name} does not appear in the text. Include it once near the top so visitors know whose page this is.",
  "copyCheck.fix.openingLong.title": "Shorten your opening sentence",
  "copyCheck.fix.openingLong.action":
    "The first sentence has more than 30 words. Say what you offer and for whom in one short sentence.",
  "copyCheck.fix.sentenceLong.title": "Split a long sentence",
  "copyCheck.fix.sentenceLong.action":
    "This sentence has more than 35 words. Split it into two or three shorter ones.",
  "copyCheck.fix.priceMissing.title": "Consider showing a price",
  "copyCheck.fix.priceMissing.action":
    "No price was found. A starting price or a price range helps visitors decide whether to get in touch.",
  "copyCheck.fix.hoursMissing.title": "Consider showing opening hours",
  "copyCheck.fix.hoursMissing.action":
    "No opening hours were found. If visitors can come or call at set times, state them.",
  "copyCheck.present.nextStepOk": "A next step is offered",
  "copyCheck.present.contactOk": "A contact detail is present",
  "copyCheck.present.areaOk": "Your service area is named early",
  "copyCheck.present.nameOk": "Your business name is used",
};

type Copy = Record<keyof typeof en, string>;

const pl: Copy = {
  "copyCheck.title": "Sprawdź tekst strony głównej",
  "copyCheck.intro":
    "Wklej tekst, który widzą odwiedzający stronę główną. Zobacz, co warto poprawić w pierwszej kolejności.",
  "copyCheck.limits":
    "Milo sprawdza tekst w przeglądarce. Nie wysyła go na serwer, nie otwiera strony ani nie prognozuje pozycji w wynikach wyszukiwania.",
  "copyCheck.text.label": "Tekst strony głównej",
  "copyCheck.text.help": "Co najmniej {min} słów, do {max} znaków.",
  "copyCheck.name.label": "Nazwa firmy (opcjonalnie)",
  "copyCheck.area.label": "Obszar działania (opcjonalnie)",
  "copyCheck.area.help": "Na przykład miasto lub dzielnica.",
  "copyCheck.check": "Sprawdź mój tekst",
  "copyCheck.reset": "Wyczyść",
  "copyCheck.error.empty": "Najpierw wklej tekst strony głównej.",
  "copyCheck.error.short": "Wklej trochę więcej tekstu. Potrzeba co najmniej {min} słów.",
  "copyCheck.error.long": "Tekst ma więcej niż {max} znaków. Skróć go do głównej treści strony.",
  "copyCheck.error.url":
    "To narzędzie czyta tylko wklejony tekst i nie otwiera linków. Wklej tekst ze strony.",
  "copyCheck.error.html": "To wygląda na kod strony. Wklej widoczny tekst.",
  "copyCheck.results.title": "Co poprawić w pierwszej kolejności",
  "copyCheck.results.none":
    "Te kontrole nie znalazły braków. Oznacza to tylko, że poniższe podstawy są we wklejonym tekście.",
  "copyCheck.present.title": "To już jest w Twoim tekście",
  "copyCheck.priority.high": "Popraw najpierw",
  "copyCheck.priority.medium": "Warto poprawić",
  "copyCheck.priority.low": "Dobrze mieć",
  "copyCheck.evidence": "Z Twojego tekstu",
  "copyCheck.evidence.none": "We wklejonym tekście nie znaleziono nic pasującego.",
  "copyCheck.copy": "Kopiuj jako zadanie",
  "copyCheck.copied": "Skopiowano",
  "copyCheck.copyFailed": "Nie udało się skopiować. Zaznacz tekst zadania poniżej.",
  "copyCheck.task.prefix": "Zadanie dla strony głównej",
  "copyCheck.fix.nextStepMissing.title": "Powiedz odwiedzającym, co mają zrobić dalej",
  "copyCheck.fix.nextStepMissing.action":
    "Dodaj u góry jeden wyraźny następny krok, na przykład rezerwację, telefon lub prośbę o wycenę, i powtórz go na końcu.",
  "copyCheck.fix.nextStepLate.title": "Przenieś następny krok wyżej",
  "copyCheck.fix.nextStepLate.action":
    "Pierwsza zachęta do działania pojawia się dopiero w drugiej połowie tekstu. Umieść ją także w pierwszych zdaniach.",
  "copyCheck.fix.contactMissing.title": "Dodaj numer telefonu lub adres e-mail",
  "copyCheck.fix.contactMissing.action":
    "W tekście nie ma numeru telefonu ani adresu e-mail. Dodaj przynajmniej jedno w miejscu widocznym bez szukania.",
  "copyCheck.fix.areaMissing.title": "Napisz, że działasz w obszarze: {area}",
  "copyCheck.fix.areaMissing.action":
    "Nazwa {area} nie pojawia się w tekście. Podaj ją w pierwszych zdaniach, żeby lokalni klienci wiedzieli, że ich obsługujesz.",
  "copyCheck.fix.areaLate.title": "Wspomnij wcześniej o obszarze: {area}",
  "copyCheck.fix.areaLate.action":
    "Nazwa {area} pojawia się dopiero daleko za początkiem. Podaj ją w pierwszych zdaniach.",
  "copyCheck.fix.nameMissing.title": "Użyj w tekście nazwy firmy",
  "copyCheck.fix.nameMissing.action":
    "Nazwa {name} nie pojawia się w tekście. Podaj ją raz u góry, żeby było jasne, czyja to strona.",
  "copyCheck.fix.openingLong.title": "Skróć pierwsze zdanie",
  "copyCheck.fix.openingLong.action":
    "Pierwsze zdanie ma ponad 30 słów. Powiedz jednym krótkim zdaniem, co oferujesz i komu.",
  "copyCheck.fix.sentenceLong.title": "Podziel długie zdanie",
  "copyCheck.fix.sentenceLong.action":
    "To zdanie ma ponad 35 słów. Podziel je na dwa lub trzy krótsze.",
  "copyCheck.fix.priceMissing.title": "Rozważ podanie ceny",
  "copyCheck.fix.priceMissing.action":
    "Nie znaleziono ceny. Cena początkowa lub przedział cen pomaga zdecydować, czy się odezwać.",
  "copyCheck.fix.hoursMissing.title": "Rozważ podanie godzin otwarcia",
  "copyCheck.fix.hoursMissing.action":
    "Nie znaleziono godzin otwarcia. Jeśli klienci mogą przyjść lub zadzwonić w określonych godzinach, podaj je.",
  "copyCheck.present.nextStepOk": "Jest zachęta do następnego kroku",
  "copyCheck.present.contactOk": "Są dane kontaktowe",
  "copyCheck.present.areaOk": "Obszar działania jest podany na początku",
  "copyCheck.present.nameOk": "Nazwa firmy jest użyta",
};

const sv: Copy = {
  "copyCheck.title": "Kontrollera texten på din startsida",
  "copyCheck.intro":
    "Klistra in texten som besökarna ser på startsidan för att se vad du kan förbättra först.",
  "copyCheck.limits":
    "Milo granskar texten i webbläsaren. Texten laddas inte upp, sidan besöks inte och resultatet förutspår ingen sökplacering.",
  "copyCheck.text.label": "Startsidans text",
  "copyCheck.text.help": "Minst {min} ord, högst {max} tecken.",
  "copyCheck.name.label": "Företagsnamn (valfritt)",
  "copyCheck.area.label": "Område du verkar i (valfritt)",
  "copyCheck.area.help": "Till exempel en ort eller stadsdel.",
  "copyCheck.check": "Kontrollera min text",
  "copyCheck.reset": "Rensa",
  "copyCheck.error.empty": "Klistra först in texten från din startsida.",
  "copyCheck.error.short": "Klistra in lite mer text. Minst {min} ord behövs.",
  "copyCheck.error.long":
    "Texten är längre än {max} tecken. Korta ner den till startsidans huvudtext.",
  "copyCheck.error.url":
    "Kontrollen läser bara inklistrad text och kan inte öppna en länk. Klistra in texten från sidan.",
  "copyCheck.error.html": "Det här ser ut som sidkod. Klistra in den synliga texten i stället.",
  "copyCheck.results.title": "Det här bör du åtgärda först",
  "copyCheck.results.none":
    "Kontrollerna hittade inga luckor. Det betyder bara att grunderna nedan finns i den inklistrade texten.",
  "copyCheck.present.title": "Finns redan i din text",
  "copyCheck.priority.high": "Åtgärda först",
  "copyCheck.priority.medium": "Värt att åtgärda",
  "copyCheck.priority.low": "Bra att ha",
  "copyCheck.evidence": "Ur din text",
  "copyCheck.evidence.none": "Inget som matchar hittades i den inklistrade texten.",
  "copyCheck.copy": "Kopiera som uppgift",
  "copyCheck.copied": "Kopierat",
  "copyCheck.copyFailed": "Det gick inte att kopiera. Markera uppgiftstexten nedan.",
  "copyCheck.task.prefix": "Uppgift för startsidan",
  "copyCheck.fix.nextStepMissing.title": "Berätta för besökaren vad nästa steg är",
  "copyCheck.fix.nextStepMissing.action":
    "Lägg till ett tydligt nästa steg högt upp, till exempel att boka, ringa eller begära offert, och upprepa det i slutet.",
  "copyCheck.fix.nextStepLate.title": "Flytta upp nästa steg",
  "copyCheck.fix.nextStepLate.action":
    "Den första uppmaningen kommer först i textens andra halva. Lägg den även i de första raderna.",
  "copyCheck.fix.contactMissing.title": "Lägg till telefonnummer eller e-postadress",
  "copyCheck.fix.contactMissing.action":
    "Texten saknar telefonnummer och e-postadress. Lägg till minst ett av dem där besökaren ser det utan att leta.",
  "copyCheck.fix.areaMissing.title": "Skriv att du finns i {area}",
  "copyCheck.fix.areaMissing.action":
    "{area} nämns inte i texten. Nämn det i de första raderna så att lokala besökare förstår att du hjälper dem.",
  "copyCheck.fix.areaLate.title": "Nämn {area} tidigare",
  "copyCheck.fix.areaLate.action":
    "{area} nämns först långt efter inledningen. Nämn det i de första raderna.",
  "copyCheck.fix.nameMissing.title": "Använd företagsnamnet i texten",
  "copyCheck.fix.nameMissing.action":
    "{name} nämns inte i texten. Ta med det en gång högt upp så att besökaren vet vems sida det är.",
  "copyCheck.fix.openingLong.title": "Korta ner den första meningen",
  "copyCheck.fix.openingLong.action":
    "Den första meningen har fler än 30 ord. Säg i en kort mening vad du erbjuder och för vem.",
  "copyCheck.fix.sentenceLong.title": "Dela upp en lång mening",
  "copyCheck.fix.sentenceLong.action":
    "Den här meningen har fler än 35 ord. Dela upp den i två eller tre kortare.",
  "copyCheck.fix.priceMissing.title": "Överväg att visa ett pris",
  "copyCheck.fix.priceMissing.action":
    "Inget pris hittades. Ett från-pris eller ett prisintervall hjälper besökaren att avgöra om det är värt att höra av sig.",
  "copyCheck.fix.hoursMissing.title": "Överväg att visa öppettider",
  "copyCheck.fix.hoursMissing.action":
    "Inga öppettider hittades. Om besökare kan komma eller ringa vissa tider, skriv ut dem.",
  "copyCheck.present.nextStepOk": "Ett nästa steg erbjuds",
  "copyCheck.present.contactOk": "Kontaktuppgift finns",
  "copyCheck.present.areaOk": "Området nämns tidigt",
  "copyCheck.present.nameOk": "Företagsnamnet används",
};

const da: Copy = {
  "copyCheck.title": "Tjek teksten på din forside",
  "copyCheck.intro":
    "Indsæt den tekst, dine besøgende ser på forsiden, og se, hvad du kan forbedre først.",
  "copyCheck.limits":
    "Milo tjekker teksten i din browser. Teksten uploades ikke, siden besøges ikke, og tjekket forudsiger ingen placering i søgeresultaterne.",
  "copyCheck.text.label": "Forsidens tekst",
  "copyCheck.text.help": "Mindst {min} ord, højst {max} tegn.",
  "copyCheck.name.label": "Virksomhedsnavn (valgfrit)",
  "copyCheck.area.label": "Område, du dækker (valgfrit)",
  "copyCheck.area.help": "For eksempel en by eller bydel.",
  "copyCheck.check": "Tjek min tekst",
  "copyCheck.reset": "Ryd",
  "copyCheck.error.empty": "Indsæt først teksten fra din forside.",
  "copyCheck.error.short": "Indsæt lidt mere tekst. Der skal mindst {min} ord til.",
  "copyCheck.error.long":
    "Teksten er længere end {max} tegn. Kort den ned til forsidens hovedtekst.",
  "copyCheck.error.url":
    "Tjekket læser kun indsat tekst og kan ikke åbne et link. Indsæt teksten fra siden.",
  "copyCheck.error.html": "Det ligner sidekode. Indsæt den synlige tekst i stedet.",
  "copyCheck.results.title": "Det bør du rette først",
  "copyCheck.results.none":
    "Tjekkene fandt ingen mangler. Det betyder kun, at det grundlæggende nedenfor findes i den indsatte tekst.",
  "copyCheck.present.title": "Står allerede i din tekst",
  "copyCheck.priority.high": "Ret først",
  "copyCheck.priority.medium": "Værd at rette",
  "copyCheck.priority.low": "Rart at have",
  "copyCheck.evidence": "Fra din tekst",
  "copyCheck.evidence.none": "Der blev ikke fundet noget tilsvarende i den indsatte tekst.",
  "copyCheck.copy": "Kopiér som opgave",
  "copyCheck.copied": "Kopieret",
  "copyCheck.copyFailed": "Kunne ikke kopiere. Markér opgaveteksten nedenfor.",
  "copyCheck.task.prefix": "Opgave til forsiden",
  "copyCheck.fix.nextStepMissing.title": "Fortæl besøgende, hvad næste skridt er",
  "copyCheck.fix.nextStepMissing.action":
    "Tilføj ét tydeligt næste skridt øverst, for eksempel at booke, ringe eller bede om et tilbud, og gentag det til sidst.",
  "copyCheck.fix.nextStepLate.title": "Flyt næste skridt højere op",
  "copyCheck.fix.nextStepLate.action":
    "Den første opfordring kommer først i tekstens anden halvdel. Sæt den også i de første linjer.",
  "copyCheck.fix.contactMissing.title": "Tilføj telefonnummer eller e-mailadresse",
  "copyCheck.fix.contactMissing.action":
    "Teksten har hverken telefonnummer eller e-mailadresse. Tilføj mindst én af dem, hvor besøgende ser den uden at lede.",
  "copyCheck.fix.areaMissing.title": "Skriv, at du dækker {area}",
  "copyCheck.fix.areaMissing.action":
    "{area} nævnes ikke i teksten. Nævn det i de første linjer, så lokale besøgende ved, at du hjælper dem.",
  "copyCheck.fix.areaLate.title": "Nævn {area} tidligere",
  "copyCheck.fix.areaLate.action":
    "{area} nævnes først længe efter indledningen. Nævn det i de første linjer.",
  "copyCheck.fix.nameMissing.title": "Brug virksomhedens navn i teksten",
  "copyCheck.fix.nameMissing.action":
    "{name} nævnes ikke i teksten. Tag det med én gang øverst, så besøgende ved, hvis side det er.",
  "copyCheck.fix.openingLong.title": "Kort den første sætning ned",
  "copyCheck.fix.openingLong.action":
    "Den første sætning har over 30 ord. Sig i én kort sætning, hvad du tilbyder og til hvem.",
  "copyCheck.fix.sentenceLong.title": "Del en lang sætning op",
  "copyCheck.fix.sentenceLong.action":
    "Denne sætning har over 35 ord. Del den op i to eller tre kortere.",
  "copyCheck.fix.priceMissing.title": "Overvej at vise en pris",
  "copyCheck.fix.priceMissing.action":
    "Der blev ikke fundet nogen pris. En fra-pris eller et prisinterval hjælper besøgende med at afgøre, om de vil tage kontakt.",
  "copyCheck.fix.hoursMissing.title": "Overvej at vise åbningstider",
  "copyCheck.fix.hoursMissing.action":
    "Der blev ikke fundet åbningstider. Hvis besøgende kan komme eller ringe på bestemte tidspunkter, så skriv dem.",
  "copyCheck.present.nextStepOk": "Der tilbydes et næste skridt",
  "copyCheck.present.contactOk": "Der er en kontaktoplysning",
  "copyCheck.present.areaOk": "Dit område nævnes tidligt",
  "copyCheck.present.nameOk": "Virksomhedens navn bruges",
};

export const copyCheckCopy = { en, pl, sv, da } as const;
export type CopyCheckKey = keyof typeof en;

/** Falls back to English for any language without a translation here. */
export function copyCheckText(
  language: string | undefined,
  key: CopyCheckKey,
  vars: Record<string, string> = {},
): string {
  const table: Copy = (copyCheckCopy as Record<string, Copy>)[language ?? ""] ?? en;
  return table[key].replace(/\{(\w+)\}/g, (m, name: string) => vars[name] ?? m);
}
