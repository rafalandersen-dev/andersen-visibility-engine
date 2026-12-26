import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { MarketingShell } from "@/components/MarketingShell";
import { LEGAL_PAGES, LEGAL_LAST_UPDATED, LEGAL_LOCALIZATION_NOTE } from "@/lib/legal";

/**
 * Shared public layout for legal / trust pages. No authentication required.
 * Documents retain their own language, dates and cross-links.
 */
export function LegalPage({
  title,
  intro,
  lastUpdated = LEGAL_LAST_UPDATED,
  children,
}: {
  title: string;
  intro?: string;
  lastUpdated?: string;
  children: ReactNode;
}) {
  const directory = (
    <nav aria-label="Legal and trust">
      {LEGAL_PAGES.map((page) => (
        <Link key={page.to} to={page.to as never} activeProps={{ className: "active" }}>
          {page.title}
        </Link>
      ))}
    </nav>
  );

  return (
    <MarketingShell>
      <div className="public-legal">
        <aside>
          <details className="lg:hidden">
            <summary>Legal &amp; Trust</summary>
            {directory}
          </details>
          <div className="hidden lg:block">
            <h2 className="mb-3 px-3 text-sm font-semibold">Legal &amp; Trust</h2>
            {directory}
          </div>
        </aside>

        <article className="min-w-0">
          <h1 className="font-display text-3xl md:text-4xl">{title}</h1>
          <div className="mt-3 text-sm text-muted-foreground">Last updated: {lastUpdated}</div>

          {intro ? <p className="mt-6 text-lg text-muted-foreground">{intro}</p> : null}

          <div className="legal-body mt-8 space-y-8">{children}</div>

          <div className="mt-10 rounded-xl bg-[#f3f5f8] px-5 py-4 text-sm text-muted-foreground">
            {LEGAL_LOCALIZATION_NOTE}
          </div>
        </article>
      </div>
    </MarketingShell>
  );
}

/** A titled section within a legal page. */
export function LegalSection({ heading, children }: { heading: string; children: ReactNode }) {
  return (
    <section className="space-y-2">
      <h2 className="font-display text-lg text-foreground">{heading}</h2>
      <div className="space-y-2 text-foreground/85">{children}</div>
    </section>
  );
}
