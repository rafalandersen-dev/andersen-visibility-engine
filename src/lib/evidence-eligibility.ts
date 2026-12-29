/**
 * A visible symbol or mark is enough in any script. A pasted selection made
 * entirely of spacing, controls, font selectors or blank filler glyphs cannot
 * establish even a negative result. Preserve the original capture verbatim.
 */
export function hasVisibleAnswer(text: string): boolean {
  return /[^\p{C}\p{Z}\p{Default_Ignorable_Code_Point}\u2800]/u.test(text);
}

// Entire labels only. An automatic selector or rolling default supplies no
// specific model version. Never strip an alias from a version-bearing name.
const unknownModelLabels = new Set([
  "n/a",
  "na",
  "n.a.",
  "none",
  "null",
  "unknown",
  "not known",
  "unknown model",
  "model unknown",
  "unknown version",
  "model version unknown",
  "unknown model version",
  "unspecified",
  "not specified",
  "not provided",
  "unavailable",
  "not available",
  "not displayed",
  "not shown",
  "not disclosed",
  "not visible",
  "not recorded",
  "auto",
  "automatic",
  "automatic selection",
  "default",
  "latest",
  "nieznany",
  "nieznana",
  "nieznane",
  "nieznany model",
  "model nieznany",
  "nieznana wersja",
  "nieznana wersja modelu",
  "nie podano",
  "brak",
  "brak danych",
  "nie wyświetlono",
  "niedostępny",
  "niedostępna",
  "niewidoczny",
  "niewidoczna",
  "automatyczny",
  "automatyczna",
  "automatycznie",
  "domyślny",
  "domyślna",
  "najnowszy",
  "najnowsza",
  "okänd",
  "okänt",
  "okänd modell",
  "okänd version",
  "okänd modellversion",
  "ej angiven",
  "ej angivet",
  "inte angiven",
  "inte angivet",
  "visas inte",
  "ej tillgänglig",
  "inte tillgänglig",
  "automatisk",
  "automatiskt",
  "standard",
  "senaste",
  "ukendt",
  "ukendte",
  "ukendt model",
  "ukendt version",
  "ukendt modelversion",
  "ikke angivet",
  "uoplyst",
  "ikke oplyst",
  "vises ikke",
  "ikke vist",
  "ikke tilgængelig",
  "seneste",
]);

export function isUnknownModelVersion(value: string | null | undefined): boolean {
  if (value == null) return true;
  const label = value
    .normalize("NFKC")
    .replace(/\p{White_Space}+/gu, " ")
    .replace(/[\p{C}\p{Default_Ignorable_Code_Point}\u2800]/gu, "")
    .trim()
    .toLowerCase();
  return !/[\p{L}\p{N}]/u.test(label) || unknownModelLabels.has(label);
}
