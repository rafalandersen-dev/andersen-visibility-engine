const en = {
  market: "Target market",
  language: "Prompt language",
  scope:
    "The market and language describe the question. They do not establish where the answer was collected or which language it used.",
  study: "Study record",
  separate:
    "Study records in this period are shown separately in the answer history. Use the study to compare them.",
  protected:
    "This answer belongs to a study. The ordinary correction form cannot preserve its collection details.",
  incomplete: "The collection details are incomplete or unreadable.",
  unavailable:
    "This question version or answer is no longer available. Check the original before continuing.",
  discardTitle: "Discard your unsaved changes?",
  discardHelp:
    "Continuing will clear your edits to this answer. Saved answers will stay unchanged.",
  stay: "Keep editing",
  discard: "Discard changes",
};
type Copy = typeof en;
const pl: Copy = {
  market: "Rynek docelowy",
  language: "Język pytania",
  scope:
    "Rynek i język dotyczą pytania. Nie wskazują, gdzie zebrano odpowiedź ani w jakim języku jej udzielono.",
  study: "Zapis z badania",
  separate:
    "Zapisy z badania z tego okresu są wyświetlane osobno w historii odpowiedzi. Porównaj je w ramach badania.",
  protected:
    "Ta odpowiedź należy do badania. Zwykły formularz korekty nie zachowuje szczegółów jej zebrania.",
  incomplete: "Dane o zebraniu odpowiedzi są niepełne lub nieczytelne.",
  unavailable:
    "Ta wersja pytania lub odpowiedź jest już niedostępna. Sprawdź oryginał, zanim przejdziesz dalej.",
  discardTitle: "Odrzucić niezapisane zmiany?",
  discardHelp:
    "Jeśli przejdziesz dalej, zmiany w tej odpowiedzi zostaną usunięte. Zapisane odpowiedzi pozostaną bez zmian.",
  stay: "Edytuj dalej",
  discard: "Odrzuć zmiany",
};
const sv: Copy = {
  market: "Målmarknad",
  language: "Frågans språk",
  scope:
    "Marknaden och språket gäller frågan. De visar inte var svaret samlades in eller vilket språk svaret var på.",
  study: "Studiepost",
  separate: "Periodens studieposter visas separat i svarshistoriken. Jämför dem i studien.",
  protected:
    "Svaret ingår i en studie. Det vanliga formuläret för rättelser kan inte bevara uppgifterna om insamlingen.",
  incomplete: "Uppgifterna om insamlingen är ofullständiga eller oläsliga.",
  unavailable:
    "Den här versionen av frågan eller svaret är inte längre tillgänglig. Kontrollera originalet innan du fortsätter.",
  discardTitle: "Vill du ta bort dina osparade ändringar?",
  discardHelp:
    "Om du fortsätter försvinner dina ändringar i det här svaret. Sparade svar påverkas inte.",
  stay: "Fortsätt redigera",
  discard: "Ta bort ändringar",
};
const da: Copy = {
  market: "Målmarked",
  language: "Spørgsmålets sprog",
  scope:
    "Marked og sprog beskriver spørgsmålet. De viser ikke, hvor svaret blev indsamlet, eller hvilket sprog svaret var på.",
  study: "Studiepost",
  separate: "Periodens studieposter vises separat i svarhistorikken. Sammenlign dem i studiet.",
  protected:
    "Dette svar indgår i et studie. Den almindelige formular til rettelser kan ikke bevare oplysninger om indsamlingen.",
  incomplete: "Oplysningerne om indsamlingen er ufuldstændige eller ulæselige.",
  unavailable:
    "Denne version af spørgsmålet eller svaret er ikke længere tilgængelig. Kontrollér originalen, før du fortsætter.",
  discardTitle: "Vil du kassere dine ændringer?",
  discardHelp: "Hvis du fortsætter, mister du dine ændringer i dette svar. Gemte svar ændres ikke.",
  stay: "Fortsæt redigering",
  discard: "Kassér ændringer",
};
export function answerScopeCopy(language: string): Copy {
  return language === "pl" ? pl : language === "sv" ? sv : language === "da" ? da : en;
}
