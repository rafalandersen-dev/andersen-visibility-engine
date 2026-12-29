import { describe, expect, it } from "vitest";
import { marketBinding } from "./panel-market";

describe("declared question and study markets", () => {
  it.each([
    [
      "US",
      [
        "USA",
        "United States",
        "Stany Zjednoczone",
        "Amerikas förenta stater",
        "Amerikas Forenede Stater",
      ],
    ],
    ["UK", ["GB", "United Kingdom", "Wielka Brytania", "Storbritannien", "Det Forenede Kongerige"]],
    ["SE", ["Sweden", "Szwecja", "Sverige", "SWE"]],
    ["PL", ["Poland", "Polska", "Polen", "POL"]],
    ["DK", ["Denmark", "Dania", "Danmark", "DNK"]],
    ["NO", ["Norway", "Norwegia", "Norge", "NOR"]],
    [
      "EU",
      ["European Union", "Unia Europejska", "Europeiska unionen", "Den Europæiske Union", "UE"],
    ],
  ] as const)("recognizes explicit aliases of %s across the app languages", (code, labels) => {
    for (const label of labels) {
      expect(marketBinding(label, code)).toBe("match");
      expect(marketBinding(code, label)).toBe("match");
      expect(marketBinding(label, code === "US" ? "GB" : "US")).toBe("conflict");
    }
  });

  it.each([
    ["Sweden", "Sweden — Malmö/Limhamn", "match"],
    ["NO — Oslo", "NO", "match"],
    ["  SVERIGE — MALMÖ ", "szwecja  –  Malmo\u0308", "match"],
    ["United States - New York", "USA — new york", "match"],
    ["SE — Malmö", "Sweden — Stockholm", "unverified"],
    ["DK — København", "Danmark — Copenhagen", "unverified"],
    ["PL — Gdańsk", "US — Gdańsk", "conflict"],
    ["FR", "DE", "conflict"],
    ["CA", "US", "conflict"],
    ["EU", "UK", "conflict"],
    ["European Union", "NO", "conflict"],
    ["EU", "Sverige", "unverified"],
    ["EU", "PL", "unverified"],
  ] as const)("compares %s with %s without inferring locations", (a, b, result) => {
    expect(marketBinding(a, b)).toBe(result);
    expect(marketBinding(b, a)).toBe(result);
  });

  it.each([
    undefined,
    "",
    "  ",
    "ZZ",
    "EN",
    "en-US",
    "US-East",
    "SE/US",
    "Europe",
    "Other",
    "Anywhere",
    "NO — ",
    "SE — DK",
    "SE — Oslo/US",
    "US — NY — UK",
    "US — ???",
    "US (worldwide)",
  ])("keeps the market unverified for %s, even if repeated", (label) => {
    expect(marketBinding(label, label)).toBe("unverified");
    expect(marketBinding(label, "US")).toBe("unverified");
    expect(marketBinding("GB", label)).toBe("unverified");
  });
});
