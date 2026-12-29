import { marketBinding } from "./panel-market";
import type { PanelProtocol } from "./citation-panel";
import { canonicalUuid } from "./pg-uuid";

// The library predates the panel and accepts names as well as tags. Permit
// unambiguous aliases but never invent a region, strip a script or guess from
// the app, collection country, interface language or text of the question.
const names = new Map([
  ["english", "en"],
  ["swedish", "sv"],
  ["svenska", "sv"],
  ["polish", "pl"],
  ["polski", "pl"],
  ["danish", "da"],
  ["dansk", "da"],
]);
function languageKey(label: string) {
  const lower = label.trim().toLowerCase();
  return names.get(lower) ?? lower;
}

export function sameQuestionLanguage(saved: string, panel: string): boolean {
  const key = languageKey(saved);
  return !!key && key === languageKey(panel);
}

type Prompt = { id: string; revision: number; text: string; language: string; market: string };
// The read is bounded to 200 immutable revisions. Ambiguity is a failed
// binding even if one of the returned rows happens to have the expected text.
export function panelBindingIssue(
  panel: Pick<PanelProtocol, "questions" | "questionLanguage" | "client">,
  prompts: readonly Prompt[],
): "unavailable" | "language" | "market" | null {
  for (const q of panel.questions) {
    const matches = prompts.filter(
      (p) => canonicalUuid(p.id) === canonicalUuid(q.promptId) && p.revision === q.promptRevision,
    );
    if (matches.length !== 1 || matches[0].text !== q.text) return "unavailable";
    if (!sameQuestionLanguage(matches[0].language, panel.questionLanguage)) return "language";
    if (marketBinding(matches[0].market, panel.client.market) === "conflict") return "market";
  }
  return null;
}
