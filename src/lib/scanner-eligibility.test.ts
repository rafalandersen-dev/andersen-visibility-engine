import { createElement, type ComponentType, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { siteIntro } from "@/i18n/site-intro";
import { UI_LANGUAGE_CODES } from "@/i18n/ui-languages";

const state = vi.hoisted(() => ({ language: "en" }));
vi.mock("@/hooks/use-auth-language", () => ({
  useAuthLanguage: () => ({
    language: state.language,
    chooseLanguage: vi.fn(),
    t: (key: string) => key,
  }),
}));
vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: unknown) => ({ options }),
  useNavigate: () => vi.fn(),
  Link: ({ children, to }: { children: ReactNode; to: string }) =>
    createElement("a", { href: to }, children),
}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

async function renderAudit(siteKey: string, production = true) {
  vi.stubEnv("PROD", production);
  vi.stubEnv("VITE_TURNSTILE_SITE_KEY", siteKey);
  const { Route } = await import("@/routes/free-ai-visibility-audit");
  return renderToStaticMarkup(createElement(Route.options.component as ComponentType));
}

const retention = { en: "55 days", pl: "55 dni", sv: "55 dagar", da: "55 dage" };
it.each(UI_LANGUAGE_CODES)(
  "requires an unchecked public scan confirmation in %s",
  async (locale) => {
    state.language = locale;
    const html = await renderAudit("test-site-key");
    const checkbox = html.match(/<input[^>]+id="scan-eligibility"[^>]*>/)?.[0];
    expect(checkbox).toContain('type="checkbox"');
    expect(checkbox).toContain("required");
    expect(checkbox).not.toContain("checked");
    expect(checkbox).toContain('aria-describedby="scan-notice"');
    expect(html).toMatch(/<label for="scan-eligibility">[^<]*18[^<]*<\/label>/);
    expect(html).toContain('href="https://ai.google.dev/gemini-api/docs/available-regions"');
    expect(html.match(/<p id="scan-notice"[^>]*>(.*?)<\/p>/s)?.[1]).toContain(retention[locale]);
    expect(html).toMatch(/<button[^>]*disabled[^>]*>.*?publicAudit\.run<\/button>/s);
    const copyCheck = html.match(/<details[^>]*>.*?<\/details>/s)?.[0];
    expect(copyCheck).toContain(siteIntro[locale].copyLabel);
    expect(copyCheck).not.toMatch(/<details[^>]* open/);
    expect(copyCheck).toContain("<textarea");
    expect(copyCheck).not.toContain("scan-eligibility");
    expect(html.match(/<textarea/g)).toHaveLength(1);
  },
);

it("blocks scans until confirmed even when development skips Turnstile", async () => {
  const html = await renderAudit("", false);
  expect(html).toMatch(/<button[^>]*disabled[^>]*>.*?publicAudit\.run<\/button>/s);
});

it("keeps the production copy checker independent of scan eligibility", async () => {
  const html = await renderAudit("");
  expect(html.match(/<textarea/g)).toHaveLength(1);
  expect(html).not.toContain("<details");
  expect(html).not.toContain("scan-eligibility");
  expect(html).not.toContain("publicAudit.run");
});
