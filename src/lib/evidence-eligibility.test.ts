import { describe, expect, it } from "vitest";
import { hasVisibleAnswer, isUnknownModelVersion } from "./evidence-eligibility";

const invisible = [
  "",
  "\n\t \u00a0\u3000",
  "\u200b",
  "\u200c\u200d",
  "\u200e\u200f",
  "\u202a\u202e\u2066\u2069",
  "\ufeff\u2060",
  "\u0001\u0080\u007f",
  "\ufe0f\u034f",
  "\u3164\uffa0\u115f\u1160",
  "\u2800",
  "\u{e0100}",
  " \u200b\t\ufe0f\u2800\u00ad\n",
];
describe("visibility of pasted evidence", () => {
  it.each(invisible)("ignores only blank characters %#", (text) => {
    expect(hasVisibleAnswer(text)).toBe(false);
    expect(isUnknownModelVersion(text)).toBe(true);
  });
  it.each([
    "スタジオ",
    "العَرَبِيَّة",
    "जो",
    "א",
    "ś",
    "e\u0301",
    "\u064e",
    "\u093f",
    "\u2801",
    "\u200b0",
    "否",
    "👩🏽‍🔬",
    "✅",
    "—",
    "！",
    "\u2066م\u2069",
  ])("preserves a visible answer in any writing system %s", (text) => {
    expect(hasVisibleAnswer(text)).toBe(true);
  });
});

describe("model version comparability", () => {
  it.each([
    undefined,
    null,
    "?",
    "-",
    "—",
    "…",
    "N/A",
    "Unknown",
    "Auto",
    "DEFAULT",
    "Latest",
    "unknown model",
    "not shown",
    "model version unknown",
    "  Ａｕｔｏ ",
    "Un\u200bknown",
    "not  \tprovided",
    "Nieznane",
    "NIEZNANY MODEL",
    "nie podano",
    "niedostępna",
    "domyślny",
    "najnowsza",
    "Okänt",
    "oka\u0308nd modell",
    "Ej angiven",
    "Visas inte",
    "Automatiskt",
    "Senaste",
    "Ukendt",
    "ukendt model",
    "ikke angivet",
    "Vises ikke",
    "Automatisk",
    "Standard",
    "Seneste",
  ])("keeps owner placeholders unpooled %#", (text) => {
    expect(isUnknownModelVersion(text)).toBe(true);
  });
  it.each([
    "synthetic-unknown-v1",
    "foo-latest",
    "Auto 2.3",
    "2026-12-01",
    "v1-default",
    "v1.1",
    "α1",
    "モデル ２",
    "gpt-4o-2024-08-06",
    "4.0",
    "AutoPilot",
    "najnowsza-2026",
  ])("retains the complete supplied identifier %s", (text) => {
    expect(isUnknownModelVersion(text)).toBe(false);
  });
});
