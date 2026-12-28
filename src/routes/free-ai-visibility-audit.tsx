import { copyTaskPath, handoffLabels } from "@/lib/homepage-task";
import type { CopyFixId } from "@/lib/homepage-copy-check";
import { HomepageCopyCheck } from "@/components/HomepageCopyCheck";
import { siteIntro } from "@/i18n/site-intro";
import "../public-shell.css";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useAuthLanguage } from "@/hooks/use-auth-language";
import { AuthLanguagePicker } from "@/components/AuthLanguagePicker";
import { contentLangToProjectLanguage } from "@/lib/onboarding";
import {
  mountAuditCheck,
  PublicAuditUnavailableError,
  runPublicAudit,
} from "@/lib/public-audit-client";
import {
  PUBLIC_AUDIT_CATEGORY_KEYS,
  type PublicAiVisibilityAudit,
  type PublicAuditStatus,
} from "@/lib/public-audit";
import { AuditFirstActionCard } from "@/components/PublicAuditHandoff";
import { auditHandoffText } from "@/i18n/public-audit-handoff";
import {
  auditSetupPath,
  createHandoff,
  selectFirstAction,
  browserHandoffStorage,
} from "@/lib/public-audit-handoff";
import { Gauge, Loader2, Search, AlertTriangle, ArrowRight } from "lucide-react";
import { useEffect, useRef, useState } from "react";

const PAGE_URL = "https://milogrowth.com/free-ai-visibility-audit";
const scannerAvailable =
  !import.meta.env.PROD || Boolean(import.meta.env.VITE_TURNSTILE_SITE_KEY?.trim());
const TITLE = scannerAvailable
  ? "Free AI Visibility Readiness Audit — Milo Growth"
  : "Free Homepage Copy Check | Milo Growth";
const DESCRIPTION = scannerAvailable
  ? "Check how clearly your website explains your business to modern search engines and AI-assisted discovery tools."
  : "Paste your homepage text to find unclear details and get a practical next step. Free, in your browser, without an account.";
const SHARE_DESCRIPTION = scannerAvailable
  ? "Enter a website address and get a readiness score per category, with the issues, quick wins and signals the page text actually exposes. A readability check, not a ranking prediction."
  : DESCRIPTION;

export const Route = createFileRoute("/free-ai-visibility-audit")({
  head: () => ({
    meta: [
      { title: TITLE },
      { name: "description", content: DESCRIPTION },
      { property: "og:title", content: TITLE },
      { property: "og:description", content: SHARE_DESCRIPTION },
      { property: "og:url", content: PAGE_URL },
      { name: "twitter:title", content: TITLE },
      { name: "twitter:description", content: SHARE_DESCRIPTION },
    ],
    links: [{ rel: "canonical", href: PAGE_URL }],
  }),
  component: PublicAuditPage,
});

function statusClasses(s: PublicAuditStatus) {
  return s === "strong"
    ? "bg-emerald-500/15 border-emerald-500/40 text-emerald-600"
    : s === "okay"
      ? "bg-amber-500/10 border-amber-500/30 text-amber-600"
      : "bg-destructive/10 border-destructive/30 text-destructive";
}

const botCheckCopy = {
  en: {
    eligibility:
      "I’m at least 18, in a supported region and acting for a business. I have permission to scan this public page and have shared the privacy notice with everyone affected. The page and URL contain no private or sensitive data.",
    regions: "Check supported regions",
    notice:
      "Cloudflare Turnstile checks requests. Google Gemini may analyse public page text. Google keeps inputs and responses in safety logs for 55 days. Others scanning the same page in the same language may see the report for up to 24 hours.",
    privacy: "Privacy",
    providers: "Providers",
    waiting: "Waiting for the bot check…",
    failed: "The bot check failed or expired. Try again or check your homepage text below.",
  },
  pl: {
    eligibility:
      "Mam co najmniej 18 lat, jestem w obsługiwanym regionie i działam w imieniu firmy. Mam zgodę na skanowanie tej publicznej strony. Wszystkie osoby, których to dotyczy, otrzymały ode mnie informację o prywatności. Strona i jej adres nie zawierają danych prywatnych ani wrażliwych.",
    regions: "Sprawdź obsługiwane regiony",
    notice:
      "Cloudflare Turnstile weryfikuje żądania. Google Gemini może analizować publicznie dostępny tekst strony. Google przechowuje dane wejściowe i odpowiedzi w dziennikach bezpieczeństwa przez 55 dni. Inne osoby sprawdzające tę samą stronę w tym samym języku mogą otrzymać ten sam raport przez maksymalnie 24 godziny.",
    privacy: "Prywatność",
    providers: "Dostawcy",
    waiting: "Czekamy na weryfikację…",
    failed:
      "Weryfikacja nie powiodła się lub wygasła. Spróbuj ponownie albo sprawdź tekst strony poniżej.",
  },
  sv: {
    eligibility:
      "Jag har fyllt 18 år, befinner mig i en region som stöds och företräder ett företag. Jag har tillstånd att granska den här offentliga sidan och har delat integritetsinformationen med alla berörda. Varken sidan eller webbadressen innehåller privata eller känsliga uppgifter.",
    regions: "Se vilka regioner som stöds",
    notice:
      "Cloudflare Turnstile kontrollerar förfrågningar. Google Gemini kan analysera offentlig text på sidan. Google sparar indata och svar i säkerhetsloggar i 55 dagar. Andra som granskar samma sida på samma språk kan få samma rapport i upp till 24 timmar.",
    privacy: "Integritet",
    providers: "Leverantörer",
    waiting: "Väntar på verifiering…",
    failed:
      "Verifieringen misslyckades eller gick ut. Försök igen eller kontrollera texten på startsidan nedan.",
  },
  da: {
    eligibility:
      "Jeg er fyldt 18 år, befinder mig i en understøttet region og repræsenterer en virksomhed. Jeg har tilladelse til at scanne denne offentlige side og har delt privatlivspolitikken med alle berørte. Hverken siden eller webadressen indeholder private eller følsomme oplysninger.",
    regions: "Se understøttede regioner",
    notice:
      "Cloudflare Turnstile kontrollerer forespørgsler. Google Gemini kan analysere offentlig tekst på siden. Google gemmer input og svar i sikkerhedslogge i 55 dage. Andre, der tjekker samme side på samme sprog, kan få samme rapport i op til 24 timer.",
    privacy: "Privatliv",
    providers: "Leverandører",
    waiting: "Venter på bekræftelse…",
    failed:
      "Bekræftelsen mislykkedes eller udløb. Prøv igen, eller tjek teksten på din forside nedenfor.",
  },
};

function PublicAuditPage() {
  const navigate = useNavigate();
  const { language: lang, chooseLanguage, t } = useAuthLanguage();

  function taskAction(id: CopyFixId) {
    const redirect = copyTaskPath(id);
    return redirect ? (
      <>
        <Button asChild size="sm" className="h-auto min-h-9 whitespace-normal">
          <Link to="/auth" search={{ mode: "register", redirect }}>
            {handoffLabels[lang].review}
          </Link>
        </Button>
        <p className="w-full text-xs text-muted-foreground">{handoffLabels[lang].privacy}</p>
      </>
    ) : null;
  }

  const [url, setUrl] = useState("");
  const [scanConfirmed, setScanConfirmed] = useState(false);
  const [loading, setLoading] = useState(false);
  const requestPending = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [result, setResult] = useState<PublicAiVisibilityAudit | null>(null);
  // An empty string is pending. A null result keeps the copy checker available.
  const [botProof, setBotProof] = useState<string | null>("");
  const challenge = useRef<HTMLDivElement>(null);
  const [turnstileReset, setTurnstileReset] = useState(0);
  const turnstileSiteKey = import.meta.env.VITE_TURNSTILE_SITE_KEY?.trim() as string | undefined;

  const checkFailed = botProof === null;
  useEffect(() => {
    if (turnstileSiteKey && challenge.current && !checkFailed) {
      return mountAuditCheck(challenge.current, turnstileSiteKey, setBotProof);
    }
  }, [turnstileSiteKey, turnstileReset, checkFailed]);

  const configured = scannerAvailable;
  const canRun =
    scanConfirmed && !loading && !checkFailed && (!import.meta.env.PROD || Boolean(botProof));

  function changeUrl(value: string) {
    setUrl(value);
    setScanConfirmed(false);
  }

  async function run() {
    // A ref closes the gap before React renders the disabled controls.
    if (requestPending.current || !canRun) return;
    setUnavailable(false);
    const trimmed = url.trim();
    if (!trimmed || !/\.\w{2,}/.test(trimmed)) {
      setError(t("publicAudit.invalidUrl"));
      return;
    }
    requestPending.current = true;
    setLoading(true);
    setError(null);
    setResult(null);
    setTransferFailed(false);
    try {
      const audit = await runPublicAudit({
        url: trimmed,
        language: contentLangToProjectLanguage(lang),
        botProof,
      });
      setResult(audit);
    } catch (e) {
      setUnavailable(e instanceof PublicAuditUnavailableError);
      setError(e instanceof Error ? e.message : t("publicAudit.genericError"));
    } finally {
      requestPending.current = false;
      setLoading(false);
      setBotProof("");
      setTurnstileReset((value) => value + 1);
    }
  }

  const [transferFailed, setTransferFailed] = useState(false);
  const firstAction = result ? selectFirstAction(result) : null;

  function startProject() {
    const ref = firstAction ? createHandoff(browserHandoffStorage(), firstAction) : null;
    if (firstAction && !ref) {
      setTransferFailed(true);
      return;
    }
    // Prefill the page that was actually scanned whenever it is known, so the project can match it.
    navigate({ to: auditSetupPath(result, url.trim(), ref) as never });
  }

  return (
    <main lang={lang} className="public-shell min-h-screen bg-background text-foreground">
      <header className="border-b border-border bg-background/85 backdrop-blur">
        <div className="public-shell-bar">
          <Link to="/" className="public-shell-brand" aria-label="Milo Growth">
            <strong>milo</strong> Growth
          </Link>
          <div className="public-shell-language">
            <AuthLanguagePicker language={lang} onChange={chooseLanguage} disabled={loading} />
          </div>
          <div className="public-shell-actions">
            <Link to="/">{siteIntro[lang].home}</Link>
            <Button asChild size="sm">
              <Link to="/auth" search={{ mode: "register" }}>
                {t("onboarding.getStarted")}
              </Link>
            </Button>
          </div>
        </div>
      </header>
      <section className="mx-auto max-w-3xl px-6 py-14">
        <div className="text-[10px] uppercase tracking-[0.22em] text-gold inline-flex items-center gap-1.5">
          <Gauge className="h-3.5 w-3.5" /> {t("publicAudit.badge")}
        </div>
        <h1 className="mt-3 font-display text-4xl md:text-5xl">
          {configured ? t("publicAudit.title") : siteIntro[lang].copyTitle}
        </h1>
        <p className="mt-3 text-muted-foreground max-w-2xl">
          {configured ? t("publicAudit.subtitle") : siteIntro[lang].audit}
        </p>

        {configured && (
          <>
            <div className="mt-7 grid max-w-xl gap-3 sm:grid-cols-[minmax(0,1fr)_auto]">
              <Input
                value={url}
                onChange={(e) => changeUrl(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && canRun) run();
                }}
                aria-label={t("launch.conn.website")}
                aria-describedby="scan-notice"
                placeholder="yourbusiness.com"
                disabled={loading}
              />
              <div className="flex items-start gap-2 text-sm leading-5 sm:col-span-2 sm:row-start-2">
                <input
                  type="checkbox"
                  id="scan-eligibility"
                  className="mt-0.5 size-4 shrink-0 accent-primary"
                  required
                  disabled={loading}
                  checked={scanConfirmed}
                  onChange={(e) => setScanConfirmed(e.target.checked)}
                  aria-describedby="scan-notice"
                />
                <span>
                  <label htmlFor="scan-eligibility">{botCheckCopy[lang].eligibility}</label>{" "}
                  <a
                    href="https://ai.google.dev/gemini-api/docs/available-regions"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="underline underline-offset-4"
                  >
                    {botCheckCopy[lang].regions}
                  </a>
                </span>
              </div>
              <Button
                className="justify-self-start sm:col-start-2 sm:row-start-1"
                onClick={run}
                disabled={!canRun}
              >
                {loading ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Search className="h-4 w-4" />
                )}
                {loading ? t("publicAudit.running") : t("publicAudit.run")}
              </Button>
            </div>
            <p className="mt-2 text-xs text-muted-foreground">{t("publicAudit.helper")}</p>
            <p id="scan-notice" className="mt-2 max-w-xl text-xs leading-5 text-muted-foreground">
              {botCheckCopy[lang].notice}{" "}
              <Link to="/privacy" className="underline underline-offset-4">
                {botCheckCopy[lang].privacy}
              </Link>
              {" · "}
              <Link to="/subprocessors" className="underline underline-offset-4">
                {botCheckCopy[lang].providers}
              </Link>
            </p>
          </>
        )}
        {configured && <p className="text-xs text-muted-foreground">{t("publicAudit.safeNote")}</p>}

        {turnstileSiteKey ? (
          <div className="mt-4">
            {checkFailed ? (
              <>
                <p role="alert" className="text-sm text-muted-foreground">
                  {botCheckCopy[lang].failed}
                </p>
                <Button
                  className="mt-2"
                  variant="outline"
                  disabled={loading}
                  onClick={() => setBotProof("")}
                >
                  {t("common.retry")}
                </Button>
              </>
            ) : (
              <>
                {!botProof && (
                  <p role="status" className="text-sm text-muted-foreground">
                    {botCheckCopy[lang].waiting}
                  </p>
                )}
                <div ref={challenge} />
              </>
            )}
          </div>
        ) : import.meta.env.PROD ? (
          <div className="mt-6">
            <HomepageCopyCheck language={lang} showTitle={false} taskAction={taskAction} />
            <div className="mt-4 flex flex-wrap items-center gap-5">
              <Button asChild>
                <Link to="/auth" search={{ mode: "register" }}>
                  {t("onboarding.getStarted")}
                </Link>
              </Button>
              <Link
                to="/blog/local-seo-guide"
                hrefLang="en"
                className="text-primary underline underline-offset-4"
              >
                {siteIntro[lang].guide}
              </Link>
              <Link to="/beta" className="text-primary underline underline-offset-4">
                {t("publicStudies.beta")}
              </Link>
            </div>
          </div>
        ) : null}

        {/* The endpoint returns a final result, not stage progress. */}
        {loading ? (
          <div
            role="status"
            className="mt-8 rounded-lg border border-border bg-card p-5 flex items-center gap-2 text-sm"
          >
            <Loader2 className="h-4 w-4 animate-spin text-gold" aria-hidden="true" />
            {t("publicAudit.running")}
          </div>
        ) : null}

        {/* Error */}
        {error && !loading ? (
          <div
            role="alert"
            className="mt-8 rounded-lg border border-border bg-card p-6 text-center"
          >
            <AlertTriangle className="mx-auto h-7 w-7 text-amber-500" strokeWidth={1.5} />
            <p className="mt-2 text-sm text-muted-foreground max-w-md mx-auto">{error}</p>
            {/* Offer project setup when no usable service response was received. */}
            {unavailable ? (
              <div className="mt-4 flex flex-wrap justify-center gap-2">
                <Button onClick={startProject}>{t("publicAudit.cta")}</Button>
                <Button asChild variant="outline">
                  <Link to="/beta">{t("publicStudies.beta")}</Link>
                </Button>
              </div>
            ) : !checkFailed ? (
              <Button className="mt-4" variant="outline" onClick={run} disabled={!canRun}>
                {t("common.retry")}
              </Button>
            ) : null}
          </div>
        ) : null}

        {/* Keep one copy checker mounted if Turnstile fails while someone is editing. */}
        {configured && !loading && !result ? (
          <details className="mt-6" open={checkFailed || unavailable}>
            <summary className="cursor-pointer text-sm font-medium underline underline-offset-4">
              {siteIntro[lang].copyLabel}
            </summary>
            <div className="mt-3">
              <HomepageCopyCheck language={lang} showTitle={false} taskAction={taskAction} />
            </div>
          </details>
        ) : null}
        {/* Results */}
        {result && !loading ? (
          <div className="mt-10 space-y-7">
            <div className="rounded-lg border border-border bg-card p-6 flex flex-wrap items-center gap-x-6 gap-y-3">
              <div className="flex items-baseline gap-1.5">
                <span className="font-display text-5xl">{result.overall}</span>
                <span className="text-sm text-muted-foreground">/ 100</span>
              </div>
              <div>
                <div className="text-[10px] uppercase tracking-[0.18em] text-muted-foreground">
                  {t("publicAudit.overall")}
                </div>
                <span
                  className={`mt-1 inline-block text-[10px] uppercase tracking-[0.14em] px-2 py-0.5 rounded-full border ${statusClasses(result.status)}`}
                >
                  {t(`publicAudit.status.${result.status}`)}
                </span>
              </div>
            </div>

            {result.summary ? (
              <p className="text-sm text-foreground/85 max-w-2xl">{result.summary}</p>
            ) : null}

            {/* First action: one observation and its fix, saved only after sign-in and review. */}
            {firstAction ? (
              <div className="space-y-3">
                <AuditFirstActionCard
                  action={firstAction}
                  language={String(lang)}
                  id="audit-result"
                />
                <div className="flex flex-wrap items-center gap-3">
                  <Button
                    className="h-auto max-w-full whitespace-normal py-2.5 text-left"
                    onClick={startProject}
                  >
                    {auditHandoffText(String(lang), "auditHandoff.cta")}{" "}
                    <ArrowRight className="h-4 w-4" />
                  </Button>
                  <p className="text-xs text-muted-foreground">
                    {auditHandoffText(String(lang), "auditHandoff.ctaHint")}
                  </p>
                </div>
                {transferFailed && (
                  <div role="alert" className="space-y-2 text-sm">
                    <p>{auditHandoffText(lang, "auditHandoff.blocked")}</p>
                    <Button
                      variant="outline"
                      onClick={() =>
                        navigate({ to: auditSetupPath(result, url.trim(), null) as never })
                      }
                    >
                      {t("publicAudit.cta")}
                    </Button>
                  </div>
                )}
              </div>
            ) : null}

            {/* Category breakdown */}
            <div>
              <div className="text-[10px] uppercase tracking-[0.22em] text-muted-foreground mb-2">
                {t("publicAudit.breakdown")}
              </div>
              <div className="grid sm:grid-cols-2 gap-3">
                {PUBLIC_AUDIT_CATEGORY_KEYS.map((k) => {
                  const c = result.categories[k];
                  return (
                    <div key={k} className="rounded-md border border-border bg-card p-3">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-sm font-medium">{t(`publicAudit.cat.${k}`)}</span>
                        <span className="flex items-center gap-2">
                          <span className="text-sm font-mono">{c.score}</span>
                          <span
                            className={`text-[9px] uppercase tracking-[0.12em] px-1.5 py-0.5 rounded-full border ${statusClasses(c.status)}`}
                          >
                            {t(`publicAudit.status.${c.status}`)}
                          </span>
                        </span>
                      </div>
                      <p className="mt-1 text-xs text-muted-foreground">{c.explanation}</p>
                      {c.suggestions.length ? (
                        <ul className="mt-1.5 list-disc pl-4 space-y-0.5 text-xs text-muted-foreground">
                          {c.suggestions.map((s, i) => (
                            <li key={i}>{s}</li>
                          ))}
                        </ul>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Issues / wins / actions */}
            <div className="grid md:grid-cols-3 gap-4">
              <ListCard title={t("publicAudit.topIssues")} items={result.topIssues} />
              <ListCard title={t("publicAudit.quickWins")} items={result.quickWins} />
              <ListCard title={t("publicAudit.recommended")} items={result.recommendedActions} />
            </div>

            {/* Extracted signals */}
            {result.extractedSignals ? (
              <div className="rounded-lg border border-border bg-card p-5">
                <div className="text-[10px] uppercase tracking-[0.22em] text-muted-foreground">
                  {t("publicAudit.signals")}
                </div>
                <p className="mt-1 text-xs text-muted-foreground">{t("publicAudit.approxNote")}</p>
                <dl className="mt-3 grid sm:grid-cols-2 gap-x-6 gap-y-2 text-sm">
                  <Sig
                    label={t("publicAudit.signal.title")}
                    value={result.extractedSignals.title}
                  />
                  <Sig
                    label={t("publicAudit.signal.meta")}
                    value={result.extractedSignals.metaDescription}
                  />
                  <Sig label={t("publicAudit.signal.h1")} value={result.extractedSignals.h1} />
                  <Sig
                    label={t("publicAudit.signal.business")}
                    value={result.extractedSignals.detectedBusinessName}
                  />
                  <Sig
                    label={t("publicAudit.signal.services")}
                    value={result.extractedSignals.detectedServices?.join(", ")}
                  />
                  <Sig
                    label={t("publicAudit.signal.locations")}
                    value={result.extractedSignals.detectedLocations?.join(", ")}
                  />
                  <Sig
                    label={t("publicAudit.signal.faq")}
                    value={
                      result.extractedSignals.hasFaqSignals
                        ? t("publicAudit.yes")
                        : t("publicAudit.no")
                    }
                  />
                  <Sig
                    label={t("publicAudit.signal.contact")}
                    value={
                      result.extractedSignals.hasContactSignals
                        ? t("publicAudit.yes")
                        : t("publicAudit.no")
                    }
                  />
                  <Sig
                    label={t("publicAudit.signal.trust")}
                    value={
                      result.extractedSignals.hasTrustSignals
                        ? t("publicAudit.yes")
                        : t("publicAudit.no")
                    }
                  />
                </dl>
              </div>
            ) : null}

            {/* CTA */}
            {!firstAction && (
              <div className="rounded-lg border border-gold/40 bg-gold/5 p-6 text-center">
                <h2 className="font-display text-xl">{t("publicAudit.ctaTitle")}</h2>
                <p className="mt-1 text-sm text-muted-foreground max-w-xl mx-auto">
                  {t("publicAudit.ctaBody")}
                </p>
                <div className="mt-4 flex flex-wrap justify-center gap-2">
                  <Button onClick={startProject}>
                    {t("publicAudit.cta")} <ArrowRight className="h-4 w-4" />
                  </Button>
                  <Button
                    variant="outline"
                    onClick={() => {
                      setResult(null);
                      changeUrl("");
                    }}
                  >
                    {t("publicAudit.ctaSecondary")}
                  </Button>
                </div>
              </div>
            )}
            {firstAction && (
              <Button
                variant="outline"
                onClick={() => {
                  setResult(null);
                  changeUrl("");
                }}
              >
                {t("publicAudit.ctaSecondary")}
              </Button>
            )}

            <p className="text-xs text-muted-foreground">{result.disclaimer}</p>
          </div>
        ) : null}

        {configured && !result && !loading ? (
          <p className="mt-8 text-xs text-muted-foreground">{t("publicAudit.privacy")}</p>
        ) : null}
      </section>

      <footer className="border-t border-border bg-card/40">
        <div className="mx-auto max-w-5xl px-6 py-8 flex flex-wrap items-center justify-between gap-3 text-sm text-muted-foreground">
          <span>Milo Growth — built by Andersen Innovations</span>
          <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
            <Link to="/pricing" className="hover:text-foreground">
              Pricing
            </Link>
            <Link to="/privacy" className="hover:text-foreground">
              Privacy
            </Link>
            <Link to="/" className="hover:text-foreground">
              Home
            </Link>
          </div>
        </div>
      </footer>
    </main>
  );
}

function ListCard({ title, items }: { title: string; items: string[] }) {
  if (!items.length) return null;
  return (
    <div className="rounded-lg border border-border bg-card p-4">
      <div className="text-[10px] uppercase tracking-[0.18em] text-muted-foreground mb-1.5">
        {title}
      </div>
      <ul className="list-disc pl-4 space-y-1 text-sm text-foreground/85">
        {items.map((x, i) => (
          <li key={i}>{x}</li>
        ))}
      </ul>
    </div>
  );
}

function Sig({ label, value }: { label: string; value?: string }) {
  return (
    <div className="flex gap-2 min-w-0">
      <dt className="text-muted-foreground shrink-0">{label}:</dt>
      <dd className="truncate text-foreground/85">{value || "—"}</dd>
    </div>
  );
}
