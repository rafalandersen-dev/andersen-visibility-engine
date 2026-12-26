import { createFileRoute } from "@tanstack/react-router";
import { MarketPage } from "@/components/MarketPage";
import { MARKETS } from "@/lib/markets";
import { localeHref } from "@/lib/locales";

const cfg = MARKETS.eu;
const pageUrl = localeHref(cfg.route);

/**
 * Generic English market page. Selectable like every other market and keeps its
 * own self-canonical, but deliberately emits no hreflang: it is not a separate
 * language version of `/`. See the note in @/lib/locales.
 */
export const Route = createFileRoute("/eu")({
  head: () => ({
    meta: [
      { title: cfg.title },
      { name: "description", content: cfg.metaDescription },
      { property: "og:title", content: cfg.title },
      { property: "og:description", content: cfg.metaDescription },
      { property: "og:url", content: pageUrl },
      { name: "twitter:title", content: cfg.title },
      { name: "twitter:description", content: cfg.metaDescription },
    ],
    links: [{ rel: "canonical", href: pageUrl }],
  }),
  component: () => <MarketPage config={cfg} />,
});
