import { createElement, type ComponentType, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { UI_LANGUAGE_CODES } from "@/i18n/ui-languages";
import { translate } from "@/i18n/translate";
import type { OnboardingLanguage } from "@/lib/types";

const state = vi.hoisted(() => ({ locale: "en" as OnboardingLanguage }));
vi.mock("@/hooks/use-auth-language", () => ({
  useAuthLanguage: () => ({
    language: state.locale,
    chooseLanguage: vi.fn(),
    t: (key: string) => translate(state.locale, key),
  }),
}));
vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: unknown) => ({ options }),
  useNavigate: () => vi.fn(),
  Link: ({ children, to }: { children: ReactNode; to: string }) =>
    createElement("a", { href: to }, children),
}));

import { Route as Audit } from "@/routes/free-ai-visibility-audit";
import { Route as Privacy } from "@/routes/privacy";
import { Route as Providers } from "@/routes/subprocessors";
import { Route as Cookies } from "@/routes/cookies";
import { Route as Terms } from "@/routes/terms";
import { Route as Refunds } from "@/routes/refunds";
import { Route as Security } from "@/routes/security";
import { Route as Agreement } from "@/routes/dpa";

const render = (route: { options: { component?: unknown } }) =>
  renderToStaticMarkup(createElement(route.options.component as ComponentType));

it.each(UI_LANGUAGE_CODES)("links the %s scanner field to the shared report notice", (locale) => {
  state.locale = locale;
  const html = render(Audit);
  expect(html).toContain('aria-describedby="scan-notice"');
  const notice = html.match(/<p id="scan-notice"[^>]*>(.*?)<\/p>/s)?.[1];
  expect(notice).toContain("Cloudflare Turnstile");
  expect(notice).toContain("Google Gemini");
  expect(notice).toContain("24");
  expect(notice).toContain('href="/privacy"');
  expect(notice).toContain('href="/subprocessors"');
});

it("distinguishes browser storage, report expiry, active database cleanup and provider logs", () => {
  const policy = render(Privacy);
  expect(policy).toContain("24 hours");
  expect(policy).toContain("rolling hour");
  expect(policy).toContain("30 calendar days");
  expect(policy).toContain("hourly cleanup");
  expect(policy).toContain("separate retention periods");
  expect(render(Cookies)).toContain("expires after two hours");
  const providers = render(Providers);
  for (const service of ["Turnstile", "Cloudflare", "Google Gemini API", "Stripe", "Supabase"]) {
    expect(providers).toContain(service);
  }
  expect(providers + policy).not.toMatch(/billing is not active|to be confirmed|to be finalised/i);
});

it("keeps Stripe payment disclosures conditional across the terms and refund policy", () => {
  for (const route of [Terms, Refunds]) {
    const page = render(route).replace(/\s+/g, " ");
    expect(page).toContain(
      "Where paid checkout is available, Stripe processes payments for Milo Growth.",
    );
    expect(page).toContain(
      "The seller, payment-provider, applicable tax and invoice details will be shown before you pay.",
    );
    expect(page).not.toMatch(/Stripe is the planned payment provider|checkout remains on hold/i);
  }
});

it("keeps the scanner notice consistent with provider retention and the business terms", () => {
  const policy = render(Privacy).replace(/\s+/g, " ");
  const terms = render(Terms).replace(/\s+/g, " ");
  for (const page of [policy, terms]) {
    expect(page).toContain("55 days");
    expect(page).toContain("24 hours");
    expect(page).toContain("18");
  }
  expect(policy).toContain("seven days");
  expect(policy).toContain("separate controller");
  expect(policy).toContain("object to processing");
  expect(terms).toContain('href="/privacy"');
  for (const route of [Security, Agreement]) {
    const text = render(route).replace(/\s+/g, " ");
    expect(text).toMatch(/pseudonymous/i);
    expect(text).not.toMatch(
      /to be (confirmed|finalised|formalised|expanded)|anonymous website analytics/i,
    );
  }
});
