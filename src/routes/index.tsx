import { AuthLanguagePicker } from "@/components/AuthLanguagePicker";
import { guideLabel } from "@/lib/setup-guide";
import { useAuthLanguage } from "@/hooks/use-auth-language";
import { translate } from "@/i18n/translate";
import { createFileRoute, Link } from "@tanstack/react-router";
import { PLAN_LIMITS } from "@/lib/billing";
import { hreflangLinks } from "@/lib/locales";
import { useState } from "react";
import {
  ArrowRight,
  CalendarBlank,
  ChartLineUp,
  FileText,
  House,
  Plus,
  MagnifyingGlass,
  CheckCircle,
  PencilLine,
  Compass,
} from "@phosphor-icons/react";
import { siteIntro } from "@/i18n/site-intro";
import bridge from "@/assets/workspace-bridge.svg";
import "../public-shell.css";
import "../landing.css";
import { RegionSuggestionBanner } from "@/components/RegionSuggestionBanner";
import { DISPLAY_REGIONS, REGION_SELECTOR_LABELS } from "@/lib/markets";

type HomeTranslate = ReturnType<typeof useAuthLanguage>["t"];

function homeFaq(t: HomeTranslate) {
  return [
    {
      id: "discovery",
      q: t("publicHome.faqDiscoveryQ"),
      a: t("publicHome.faqDiscoveryA"),
    },
    {
      id: "score",
      q: t("publicHome.faqScoreQ"),
      a: t("publicHome.faqScoreA"),
    },
    {
      id: "publish",
      q: t("publicHome.faqPublishQ"),
      a: t("publicHome.faqPublishA"),
    },
    {
      id: "backlinks",
      q: t("publicHome.faqBacklinksQ"),
      a: t("publicHome.backlinksBody"),
    },
    {
      id: "cancel",
      q: t("publicHome.faqCancelQ"),
      a: t("publicHome.faqCancelA"),
    },
    {
      id: "projects",
      q: t("publicHome.faqProjectsQ"),
      a: t("publicHome.faqProjectsA", { count: PLAN_LIMITS.agency.maxProjects }),
    },
  ];
}

export const Route = createFileRoute("/")({
  head: () => ({
    meta: [
      { title: "Milo Growth | SEO and AI visibility for small businesses" },
      {
        name: "description",
        content: `Plan content, review drafts and track search performance with Milo Growth. Start free with one site or manage up to ${PLAN_LIMITS.agency.maxProjects} projects on Agency.`,
      },
      { property: "og:title", content: "Milo Growth | SEO and AI visibility for small businesses" },
      {
        property: "og:description",
        content: "See which pages need work, plan content and review each draft before publishing.",
      },
      { property: "og:url", content: "https://milogrowth.com/" },
      {
        name: "twitter:title",
        content: "Milo Growth | SEO and AI visibility for small businesses",
      },
      {
        name: "twitter:description",
        content:
          "Turn website checks and search data into a monthly SEO plan. Start with one free project.",
      },
    ],
    links: [{ rel: "canonical", href: "https://milogrowth.com/" }, ...hreflangLinks()],
    scripts: [
      {
        type: "application/ld+json",
        children: JSON.stringify({
          "@context": "https://schema.org",
          "@type": "FAQPage",
          mainEntity: homeFaq((key, vars) => translate("en", key, vars)).map((item) => ({
            "@type": "Question",
            name: item.q,
            acceptedAnswer: { "@type": "Answer", text: item.a },
          })),
        }),
      },
    ],
  }),
  component: LandingPage,
});

function LandingPage() {
  const { language, t, chooseLanguage } = useAuthLanguage();
  const copy = siteIntro[language];
  return (
    <main lang={language} className="milo-landing">
      <RegionSuggestionBanner language={language} />
      <header className="landing-header">
        <div className="public-shell-bar">
          <Link to="/" className="public-shell-brand" aria-label="Milo Growth">
            <strong>milo</strong> Growth
          </Link>
          <nav aria-label={t("publicHome.nav")}>
            <a href="#how">{t("publicHome.how")}</a>
            <Link to="/pricing">{t("publicHome.pricing")}</Link>
            <a href="#resources">{t("publicHome.resources")}</a>
          </nav>
          <div className="public-shell-language">
            <AuthLanguagePicker language={language} onChange={chooseLanguage} />
          </div>
          <div className="public-shell-actions">
            <Link to="/auth" search={{ mode: "login" }}>
              {t("publicHome.signIn")}
            </Link>
            <Link to="/auth" className="landing-action" search={{ mode: "register" }}>
              {t("publicHome.startFree")}
            </Link>
          </div>
        </div>
      </header>
      <section className="landing-hero landing-width" id="product">
        <div className="landing-intro">
          <div className="landing-eyebrow">{copy.kicker}</div>
          <h1>{copy.title}</h1>
          <p>{copy.lead}</p>
          <div className="landing-actions">
            <Link to="/auth" search={{ mode: "register" }} className="landing-action">
              {t("publicHome.startFree")} <ArrowRight size={18} aria-hidden="true" />
            </Link>
            <a href="#example">{copy.example}</a>
          </div>
          <small>{copy.free}</small>
        </div>
        <WorkspaceExample language={language} t={t} />
      </section>
      <section id="how" className="landing-how">
        <div className="landing-width">
          <div className="landing-eyebrow">{t("publicHome.how")}</div>
          <h2>{copy.process}</h2>
          <div className="landing-features">
            {[
              { icon: MagnifyingGlass, title: copy.check, body: copy.detail },
              { icon: PencilLine, title: copy.ownership, body: t("publicHome.publishBody") },
              { icon: ChartLineUp, title: copy.result, body: t("publicHome.measureBody") },
            ].map(({ icon: Icon, title, body }) => (
              <article key={title}>
                <Icon size={28} weight="duotone" aria-hidden="true" />
                <h3>{title}</h3>
                <p>{body}</p>
              </article>
            ))}
          </div>
          <p className="landing-limits">{copy.limits}</p>
        </div>
      </section>
      <section className="landing-width landing-choice">
        <article>
          <div className="landing-eyebrow">{t("publicHome.pricing")}</div>
          <h2>{t("publicHome.pricingHeading", { count: PLAN_LIMITS.agency.maxProjects })}</h2>
          <p>{copy.included}</p>
          <div className="landing-actions">
            <Link to="/pricing" className="landing-action">
              {t("publicHome.seePricing")} <ArrowRight size={16} />
            </Link>
          </div>
        </article>
        <article>
          <div className="landing-eyebrow">{t("publicHome.beta")}</div>
          <h2>{copy.support}</h2>
          <p>
            {t("publicBeta.aGuided30DaySetupToPlan")}{" "}
            {t("publicBeta.pilotAvailabilityAndScopeAreAgreedIndividually")}
          </p>
          <div className="landing-actions">
            <Link to="/beta">
              {t("publicStudies.beta")} <ArrowRight size={16} />
            </Link>
            <Link to="/case-studies">{t("publicBeta.examples")}</Link>
          </div>
        </article>
      </section>
      <section className="landing-width landing-faq" id="resources">
        <div>
          <h2>{t("publicHome.beforeStart")}</h2>
          <Link to="/blog" lang="en" hrefLang="en">
            Milo Growth Blog <ArrowRight size={15} />
          </Link>
        </div>
        <div>
          {homeFaq(t).map((item) => (
            <details id={item.id} key={item.id}>
              <summary>
                {item.q}
                <Plus size={19} aria-hidden="true" />
              </summary>
              <p>{item.a}</p>
            </details>
          ))}
        </div>
      </section>
      <PublicFooter language={language} t={t} />
    </main>
  );
}

function WorkspaceExample({ t, language }: { t: HomeTranslate; language: keyof typeof siteIntro }) {
  const c = siteIntro[language];
  const [current, select] = useState(0);
  const steps = [
    { icon: House, name: t("shell.nav.home"), phase: c.check, title: c.task, body: c.why },
    { icon: CalendarBlank, name: t("shell.nav.plan"), phase: c.month, title: c.task, body: c.plan },
    { icon: FileText, name: t("shell.nav.content"), phase: c.answer, title: c.draft, body: c.copy },
    {
      icon: ChartLineUp,
      name: t("workspace.results"),
      phase: "Google Search Console",
      title: c.result,
      body: c.evidence,
    },
  ];
  const active = steps[current];
  return (
    <section
      id="example"
      tabIndex={-1}
      aria-label={t("publicHome.workspaceAlt")}
      className="landing-example"
    >
      <div className="example-top">
        <strong>
          <Compass size={18} weight="duotone" aria-hidden="true" /> {c.brand}
        </strong>
        <span>{c.workspace}</span>
      </div>
      <div className="example-view">
        <div className="example-controls" role="group" aria-label={c.workspace}>
          {steps.map(({ name, icon: Icon }, i) => (
            <button
              type="button"
              key={name}
              onClick={() => select(i)}
              aria-pressed={i === current}
              aria-controls="sample-detail"
            >
              <Icon size={18} weight={i === current ? "duotone" : "regular"} aria-hidden="true" />
              {name}
            </button>
          ))}
        </div>
        <div className="example-detail" id="sample-detail" aria-live="polite" aria-atomic="true">
          <div className="example-title">{active.name}</div>
          <div className="example-scene">
            <img src={bridge} alt="" width="760" height="350" fetchPriority="high" />
            <div>{active.phase}</div>
            <h2>{active.title}</h2>
          </div>
          <div className="example-note">
            <CheckCircle weight="duotone" size={20} aria-hidden="true" />
            <p>{active.body}</p>
          </div>
          <button
            type="button"
            className="example-next"
            onClick={() => select((current + 1) % steps.length)}
          >
            {steps[(current + 1) % steps.length].name} <ArrowRight size={16} aria-hidden="true" />
          </button>
        </div>
      </div>
    </section>
  );
}
function PublicFooter({ language, t }: { language: keyof typeof siteIntro; t: HomeTranslate }) {
  return (
    <footer className="landing-footer">
      <div className="mx-auto max-w-[1224px] px-5 py-10 md:px-8">
        <div className="flex flex-wrap items-start justify-between gap-8">
          <div>
            <div className="font-display text-xl">Milo Growth</div>
            <p className="mt-2 max-w-xs text-sm leading-5 text-[#647183]">
              {t("publicHome.footerBody")}
            </p>
          </div>
          <div className="grid grid-cols-2 gap-x-10 gap-y-2 text-sm text-[#52606c] sm:grid-cols-4">
            <Link to="/pricing">{t("publicHome.pricing")}</Link>
            <Link to="/free-ai-visibility-audit">
              {import.meta.env.VITE_TURNSTILE_SITE_KEY?.trim()
                ? t("publicHome.freeAudit")
                : siteIntro[language].copyLabel}
            </Link>
            <Link to="/demo-script">{guideLabel[language]}</Link>
            <Link to="/case-studies">{t("publicHome.caseStudies")}</Link>
            <Link to="/beta">{t("publicHome.beta")}</Link>
            {/* The guide itself is written in English only, so the label stays
                English and declares it — same convention as the English market
                labels in the region selector. */}
            <Link to="/blog/local-seo-guide" hrefLang="en" lang="en">
              Local SEO guide (English)
            </Link>
            <Link to="/terms">{t("publicHome.terms")}</Link>
            <Link to="/privacy">{t("publicHome.privacy")}</Link>
            <Link to="/security">{t("publicHome.security")}</Link>
            <Link to="/trust">{t("publicHome.trust")}</Link>
            <Link to="/ai-disclaimer">{t("publicHome.disclaimer")}</Link>
          </div>
        </div>
        <div className="mt-9 flex flex-wrap items-center justify-between gap-4 border-t border-border pt-6 text-xs text-[#697282]">
          <span>© {new Date().getUTCFullYear()} Andersen Innovations</span>
          <div className="flex flex-wrap gap-3">
            <span className="uppercase tracking-[0.16em]">{t("publicHome.markets")}</span>
            {DISPLAY_REGIONS.map((region) => (
              <Link key={region} to={`/${region}` as never}>
                {REGION_SELECTOR_LABELS[region]}
              </Link>
            ))}
          </div>
        </div>
      </div>
    </footer>
  );
}
