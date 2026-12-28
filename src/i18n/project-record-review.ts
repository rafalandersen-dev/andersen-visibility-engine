import type { OnboardingLanguage } from "@/lib/types";

const en = {
  title: "Review one record",
  limit:
    "This approval lets the app read only the version shown here. Sharing it does not allow editing or publishing.",
  warning:
    "This record may belong to an older project with the same ID. Check the entire text before sharing.",
  collection: "Collection",
  content: "Content",
  opportunities: "Opportunities",
  authorityOpportunities: "Authority opportunities",
  recordId: "Record ID",
  permission: "Read permission",
  recordTitle: "Exact title",
  markdown: "Full Markdown text",
  empty: "The Markdown field is empty.",
  share: "Share this record",
  decline: "Decline",
  withdraw: "Withdraw access to this record",
  shared:
    "Sharing confirmed. Withdrawing stops future reads through this approval. The app may keep copies it already received.",
  declined: "You declined this request.",
  withdrawn: "Access through this approval has been withdrawn.",
  expired:
    "The time limit has passed. If you already responded, check the status of your decision.",
};
type Labels = typeof en;

const pl: Labels = {
  title: "Sprawdź jeden wpis",
  limit:
    "Ta zgoda pozwoli aplikacji odczytać tylko pokazaną wersję. Udostępnienie nie pozwala na edycję ani publikację.",
  warning:
    "Wpis może pochodzić ze starszego projektu o tym samym identyfikatorze. Przed udostępnieniem sprawdź cały tekst.",
  collection: "Kolekcja",
  content: "Treści",
  opportunities: "Propozycje",
  authorityOpportunities: "Propozycje budowania autorytetu",
  recordId: "Identyfikator wpisu",
  permission: "Prawo do odczytu",
  recordTitle: "Dokładny tytuł",
  markdown: "Pełny tekst w formacie Markdown",
  empty: "Pole Markdown jest puste.",
  share: "Udostępnij ten wpis",
  decline: "Odrzuć",
  withdraw: "Cofnij dostęp do tego wpisu",
  shared:
    "Udostępnienie potwierdzone. Cofnięcie zgody zablokuje kolejne odczyty na jej podstawie. Aplikacja może zachować otrzymane wcześniej kopie.",
  declined: "Prośba została odrzucona.",
  withdrawn: "Dostęp na podstawie tej zgody został cofnięty.",
  expired: "Termin upłynął. Jeśli decyzja została już wysłana, sprawdź jej status.",
};

const sv: Labels = {
  title: "Granska en post",
  limit:
    "Med detta godkännande får appen bara läsa den version som visas här. Delningen ger ingen rätt att ändra eller publicera.",
  warning:
    "Posten kan höra till ett äldre projekt med samma ID. Kontrollera hela texten innan du delar den.",
  collection: "Samling",
  content: "Innehåll",
  opportunities: "Förslag",
  authorityOpportunities: "Förslag för att stärka webbplatsens auktoritet",
  recordId: "Postens ID",
  permission: "Läsbehörighet",
  recordTitle: "Exakt rubrik",
  markdown: "Hela texten i Markdown",
  empty: "Markdown-fältet är tomt.",
  share: "Dela den här posten",
  decline: "Avböj",
  withdraw: "Återkalla åtkomst till posten",
  shared:
    "Delningen har bekräftats. Om du återkallar åtkomsten stoppas framtida läsningar med detta godkännande. Appen kan behålla kopior som den redan fått.",
  declined: "Du avböjde begäran.",
  withdrawn: "Åtkomsten via detta godkännande har återkallats.",
  expired: "Tiden har gått ut. Om du redan har svarat kan du kontrollera beslutets status.",
};

const da: Labels = {
  title: "Gennemgå én post",
  limit:
    "Med denne godkendelse kan appen kun læse den viste version. Deling giver ikke ret til at redigere eller udgive.",
  warning:
    "Posten kan tilhøre et ældre projekt med samme ID. Kontrollér hele teksten, før du deler den.",
  collection: "Samling",
  content: "Indhold",
  opportunities: "Forslag",
  authorityOpportunities: "Forslag til at styrke hjemmesidens autoritet",
  recordId: "Postens ID",
  permission: "Læsetilladelse",
  recordTitle: "Præcis titel",
  markdown: "Hele teksten i Markdown",
  empty: "Markdown-feltet er tomt.",
  share: "Del denne post",
  decline: "Afvis",
  withdraw: "Træk adgangen til posten tilbage",
  shared:
    "Delingen er bekræftet. Hvis du trækker adgangen tilbage, stopper fremtidig læsning med denne godkendelse. Appen kan beholde kopier, den allerede har fået.",
  declined: "Du afviste anmodningen.",
  withdrawn: "Adgangen via denne godkendelse er trukket tilbage.",
  expired: "Tiden er udløbet. Har du allerede svaret, kan du tjekke status for dit valg.",
};

export const projectRecordReviewCopy = { en, pl, sv, da } satisfies Record<
  OnboardingLanguage,
  Labels
>;
