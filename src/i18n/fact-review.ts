import type { OnboardingLanguage } from "@/lib/types";
const en = {
  preview: "Review changes",
  refresh: "Check latest version",
  edit: "Back to editing",
  latest: "Latest saved version",
  proposed: "Proposed version",
  confirm: "Confirm and save",
  purpose:
    "Check the value and the dates it applies to. The end time is excluded. Earlier versions stay in the history.",
  historical:
    "These exact details already appear in the history. Saving them again cannot restore that version. Keep the real dates and review the latest version.",
  unchanged: "These details match the latest version. No change is needed.",
  conflict:
    "The saved version changed or does not match this edit. Your draft is still here. Check the latest version before starting another correction.",
  unconfirmed: "The change could not be confirmed. Check the latest version before trying again.",
  observed: "The latest version matches your draft. No repeat request was sent.",
  removal:
    "Remove this version permanently? Evidence linked to it may lose its supporting fact. Earlier versions stay in the history.",
  remove: "Permanently remove this version",
  removed: "This version was removed.",
  busy: "Checking the saved versions…",
};
export const factReviewCopy: Record<OnboardingLanguage, typeof en> = {
  en,
  pl: {
    preview: "Sprawdź zmiany",
    refresh: "Sprawdź najnowszą wersję",
    edit: "Wróć do edycji",
    latest: "Ostatnia zapisana wersja",
    proposed: "Proponowana wersja",
    confirm: "Potwierdź i zapisz",
    purpose:
      "Sprawdź wartość i okres obowiązywania. Godzina końcowa nie wchodzi w ten okres. Wcześniejsze wersje pozostaną w historii.",
    historical:
      "Te same dane i daty są już w historii. Ponowny zapis nie przywróci tej wersji. Zachowaj rzeczywiste daty i sprawdź najnowszą wersję.",
    unchanged: "Dane są zgodne z najnowszą wersją. Zmiana nie jest potrzebna.",
    conflict:
      "Zapisana wersja zmieniła się lub nie pasuje do tej korekty. Szkic pozostał w formularzu. Przed kolejną korektą sprawdź najnowszą wersję.",
    unconfirmed: "Nie udało się potwierdzić zmiany. Przed ponowną próbą sprawdź najnowszą wersję.",
    observed: "Najnowsza wersja jest zgodna ze szkicem. Żądanie nie zostało ponowione.",
    removal:
      "Trwale usunąć tę wersję? Powiązane oceny mogą utracić podstawę w danych. Wcześniejsze wersje pozostaną w historii.",
    remove: "Usuń tę wersję na stałe",
    removed: "Wersja została usunięta.",
    busy: "Sprawdzanie zapisanych wersji…",
  },
  sv: {
    preview: "Granska ändringar",
    refresh: "Kontrollera senaste versionen",
    edit: "Tillbaka till redigering",
    latest: "Senast sparade version",
    proposed: "Föreslagen version",
    confirm: "Bekräfta och spara",
    purpose:
      "Kontrollera värdet och när det gäller. Sluttiden ingår inte. Tidigare versioner finns kvar i historiken.",
    historical:
      "Exakt dessa uppgifter och datum finns redan i historiken. Du kan inte återställa versionen genom att spara igen. Behåll de verkliga datumen och kontrollera den senaste versionen.",
    unchanged: "Uppgifterna stämmer med den senaste versionen. Ingen ändring behövs.",
    conflict:
      "Den sparade versionen har ändrats eller stämmer inte med din ändring. Utkastet finns kvar. Kontrollera den senaste versionen innan du gör en ny rättelse.",
    unconfirmed:
      "Ändringen kunde inte bekräftas. Kontrollera den senaste versionen innan du försöker igen.",
    observed: "Den senaste versionen stämmer med ditt utkast. Ingen ny begäran skickades.",
    removal:
      "Ta bort versionen permanent? Kopplade bedömningar kan förlora sitt faktaunderlag. Tidigare versioner finns kvar i historiken.",
    remove: "Ta bort versionen permanent",
    removed: "Versionen har tagits bort.",
    busy: "Kontrollerar sparade versioner…",
  },
  da: {
    preview: "Gennemgå ændringer",
    refresh: "Tjek seneste version",
    edit: "Tilbage til redigering",
    latest: "Senest gemte version",
    proposed: "Foreslået version",
    confirm: "Bekræft og gem",
    purpose:
      "Tjek værdien og dens gyldighedsperiode. Sluttidspunktet er ikke medregnet. Tidligere versioner bliver i historikken.",
    historical:
      "De samme oplysninger og datoer findes allerede i historikken. Du kan ikke gendanne versionen ved at gemme igen. Behold de faktiske datoer, og tjek den seneste version.",
    unchanged: "Oplysningerne svarer til den seneste version. Ingen ændring er nødvendig.",
    conflict:
      "Den gemte version er ændret eller passer ikke til din rettelse. Din kladde er her stadig. Tjek den seneste version før en ny rettelse.",
    unconfirmed: "Ændringen kunne ikke bekræftes. Tjek den seneste version, før du prøver igen.",
    observed: "Den seneste version svarer til din kladde. Der blev ikke sendt en ny anmodning.",
    removal:
      "Vil du fjerne denne version permanent? Tilknyttede vurderinger kan miste deres faktagrundlag. Tidligere versioner bliver i historikken.",
    remove: "Fjern denne version permanent",
    removed: "Versionen er fjernet.",
    busy: "Tjekker gemte versioner…",
  },
};
