import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { OnboardingLanguage } from "@/lib/types";
import { SetupGuideLink } from "./SetupGuideLink";

const render = (language: OnboardingLanguage, step?: number) =>
  renderToStaticMarkup(createElement(SetupGuideLink, { language, step }));

it.each([
  ["en", "Setup guide (opens in a new tab)"],
  ["pl", "Instrukcja konfiguracji (otwiera się w nowej karcie)"],
  ["sv", "Startguide (öppnas i en ny flik)"],
  ["da", "Opsætningsguide (åbner i en ny fane)"],
] as const)(
  "announces the separate tab and protects the original form in %s",
  (language, label) => {
    const html = render(language);
    expect(html).toContain(`>${label}</a>`);
    expect(html).toContain('href="/demo-script#setup-market"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toMatch(/referrerpolicy="no-referrer"/i);
  },
);

it("links each wizard step to its public section without passing setup data", () => {
  const sections = ["market", "website", "profile", "offer", "competitors", "goal", "review"];
  sections.forEach((section, index) => {
    expect(render("en", index + 1)).toContain(`href="/demo-script#setup-${section}"`);
  });
});

it("falls back to the first public section for invalid or stale step numbers", () => {
  for (const step of [0, -1, 8, 1.5, Number.NaN]) {
    expect(render("en", step)).toContain('href="/demo-script#setup-market"');
  }
});
