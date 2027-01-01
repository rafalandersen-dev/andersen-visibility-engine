import { guideLabel } from "@/lib/setup-guide";
import { AuthLanguagePicker } from "@/components/AuthLanguagePicker";
import { translate } from "@/i18n/translate";
import type { OnboardingLanguage } from "@/lib/types";
import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { DISPLAY_REGIONS, REGION_SELECTOR_LABELS } from "@/lib/markets";
import "../public-shell.css";

/** Keep route-localized pages separate from the optional device language picker. */
export function MarketingShell({
  children,
  languageControls,
  hideSignIn = false,
  language = "en",
}: {
  children: ReactNode;
  hideSignIn?: boolean;
  language?: OnboardingLanguage;
  languageControls?: {
    language: OnboardingLanguage;
    chooseLanguage: (value: string) => void;
    disabled?: boolean;
  };
}) {
  const pageLanguage = languageControls?.language ?? language;
  const t = (key: string) => translate(pageLanguage, key);
  return (
    <main lang={pageLanguage} className="public-shell min-h-screen bg-background text-foreground">
      <header className="border-b border-border">
        <div className="public-shell-bar">
          <Link to="/" className="public-shell-brand" aria-label="Milo Growth">
            <strong>milo</strong> Growth
            <span className="sr-only">{t("appShell.tagline")}</span>
          </Link>
          <nav aria-label={t("publicHome.nav")}>
            <Link to="/blog" lang="en" hrefLang="en">
              Blog
            </Link>
            <Link to="/pricing">{t("publicHome.pricing")}</Link>
          </nav>
          {languageControls && (
            <div className="public-shell-language">
              <AuthLanguagePicker
                language={languageControls.language}
                onChange={languageControls.chooseLanguage}
                disabled={languageControls.disabled}
              />
            </div>
          )}
          <div className="public-shell-actions">
            {!hideSignIn && (
              <Link to="/auth" search={{ mode: "login" }}>
                {t("publicHome.signIn")}
              </Link>
            )}
            <Button asChild size="sm">
              <Link to="/auth" search={{ mode: "register" }}>
                {t("onboarding.getStarted")}
              </Link>
            </Button>
          </div>
        </div>
      </header>

      {children}

      <footer className="public-shell-footer">
        <div>
          <div className="flex flex-wrap items-center justify-between gap-x-6">
            <span>{t("shell.footerBuiltBy")}</span>
            <Link to="/">{t("publicBeta.home")}</Link>
          </div>
          <div className="flex flex-wrap gap-x-6">
            <Link to="/free-ai-visibility-audit">{t("publicAudit.badge")}</Link>
            <Link to="/demo-script">{guideLabel[pageLanguage]}</Link>
            <Link to="/beta">{t("publicBeta.beta")}</Link>
            <Link to="/case-studies">{t("publicBeta.caseStudies")}</Link>
            <Link to="/pricing">{t("betaScreen.pricing")}</Link>
            <Link to="/security">{t("publicHome.security")}</Link>
            <Link to="/terms">{t("shell.terms")}</Link>
            <Link to="/privacy">{t("shell.privacy")}</Link>
            <Link to="/trust">{t("publicHome.trust")}</Link>
            <Link to="/ai-disclaimer">{t("shell.aiDisclaimer")}</Link>
          </div>
          <div className="mt-3 flex flex-wrap items-center gap-x-5 border-t border-border pt-3">
            <span className="font-medium">{t("publicBeta.markets")}</span>
            {DISPLAY_REGIONS.map((r) => (
              <Link key={r} to={`/${r}` as never}>
                <span lang="en">{REGION_SELECTOR_LABELS[r]}</span>
              </Link>
            ))}
          </div>
        </div>
      </footer>
    </main>
  );
}
