import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  advanceTechnicalCrawl,
  startTechnicalCrawl,
  type TechnicalCrawl,
} from "@/lib/technical-crawl";
import { robotsEvidence, type RobotsEvidence } from "@/lib/technical-robots";
import { translate } from "@/i18n/translate";

const fixture = vi.hoisted(() => ({ state: null as TechnicalCrawl | null }));
vi.mock("@/lib/auth", () => ({ useAuth: () => ({ user: { id: "owner" } }) }));
vi.mock("@/i18n", () => ({
  useAppLanguage: () => "pl",
  useT: () => (key: string, values?: Record<string, string | number>) =>
    translate("pl", key, values),
}));
vi.mock("@/lib/technical-crawl.functions", () => ({}));
vi.mock("@/lib/use-crawl-ownership", () => ({ useCrawlOwnership: () => ({}) }));
vi.mock("./CrawlOwnershipPanel", () => ({ CrawlOwnershipPanel: () => null }));
vi.mock("./TechnicalFindingActions", () => ({ TechnicalFindingActions: () => null }));
vi.mock("@tanstack/react-query", () => ({
  useQuery: ({ queryKey }: { queryKey: string[] }) => ({
    data:
      queryKey[0] === "technical-history"
        ? [
            {
              run_id: "saved",
              created_at: "2026-12-03",
              status: "completed",
              origin: "https://example.test",
            },
          ]
        : {
            runId: "saved",
            status: "completed",
            origin: "https://example.test",
            state: fixture.state,
          },
  }),
}));
import { TechnicalCrawlPanel } from "./TechnicalCrawlPanel";

async function renderResult(robots: RobotsEvidence) {
  const now = "2026-12-03T20:35:50Z";
  const crawl = startTechnicalCrawl({
    siteUrl: "https://example.test",
    robots,
    robotsFetchedAt: now,
    now,
  });
  fixture.state = await advanceTechnicalCrawl(
    crawl,
    async (url) => ({
      state: "response",
      url,
      status: 200,
      headers: { "content-type": "text/html" },
      body: "<title>Bakery</title>",
    }),
    now,
  );
  return renderToStaticMarkup(createElement(TechnicalCrawlPanel, { projectId: "project" }));
}

describe("saved technical inspection result in Polish", () => {
  it.each(["network", "transport_unsupported"] as const)(
    "shows no inspected pages for %s",
    async (reason) => {
      const html = await renderResult({ state: "unknown", reason });
      expect(html).toContain(translate("pl", "crawl.noPagesInspected"));
      expect(html).toContain(translate("pl", "crawl.viewResult"));
      expect(html).not.toContain(translate("pl", "crawl.completed"));
      expect(html).not.toContain(translate("pl", "crawl.counts", { done: 1, queued: 0 }));
      expect(html).toContain(
        translate(
          "pl",
          reason === "transport_unsupported" ? "crawl.transportHelp" : "crawl.noPagesRobotsHelp",
        ),
      );
      if (reason === "network") expect(html).not.toContain(translate("pl", "crawl.transportHelp"));
    },
  );

  it("shows a successful observation and its processed count", async () => {
    const html = await renderResult(robotsEvidence(200, "User-agent: *\nAllow: /"));
    expect(html).toContain(translate("pl", "crawl.completed"));
    expect(html).toContain(translate("pl", "crawl.counts", { done: 1, queued: 0 }));
    expect(html).toContain("Bakery");
    expect(html).not.toContain(translate("pl", "crawl.noPagesInspected"));
  });
});
