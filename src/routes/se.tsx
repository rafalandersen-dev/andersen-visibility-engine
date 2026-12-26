import { createFileRoute } from "@tanstack/react-router";
import { MarketPage } from "@/components/MarketPage";
import { MARKETS } from "@/lib/markets";
import { hreflangLinks, localeHref } from "@/lib/locales";

const cfg = MARKETS.se;
const pageUrl = localeHref(cfg.route);

export const Route = createFileRoute("/se")({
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
    links: [{ rel: "canonical", href: pageUrl }, ...hreflangLinks()],
  }),
  component: () => <MarketPage config={cfg} />,
});
