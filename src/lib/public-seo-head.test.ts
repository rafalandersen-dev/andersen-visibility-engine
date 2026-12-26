import { expect, it, vi } from "vitest";
import { PLAN_IDS, PLAN_META } from "./billing";
import { SITE_ORIGIN } from "./locales";
import { MARKETS } from "./markets";

// Inspect the actual route heads without creating a user session or loading a workspace.
vi.mock("@/lib/auth", () => ({}));
vi.mock("@/lib/store", () => ({}));
vi.mock("@tanstack/react-router", () => ({
  createRootRouteWithContext: () => (options: unknown) => ({ options }),
  createFileRoute: () => (options: unknown) => ({ options }),
}));

import { Route as Root } from "@/routes/__root";
import { Route as Workspace } from "@/routes/_authenticated/route";
import { Route as Demo } from "@/routes/demo-script";
import { Route as Pricing } from "@/routes/pricing";
import { Route as Dk } from "@/routes/dk";
import { Route as Eu } from "@/routes/eu";
import { Route as Pl } from "@/routes/pl";
import { Route as Se } from "@/routes/se";
import { Route as Uk } from "@/routes/uk";
import { Route as Disclaimer } from "@/routes/ai-disclaimer";
import { Route as Cookies } from "@/routes/cookies";
import { Route as Dpa } from "@/routes/dpa";
import { Route as Imprint } from "@/routes/imprint";
import { Route as Privacy } from "@/routes/privacy";
import { Route as Refunds } from "@/routes/refunds";
import { Route as Security } from "@/routes/security";
import { Route as Subprocessors } from "@/routes/subprocessors";
import { Route as Terms } from "@/routes/terms";
import { Route as Trust } from "@/routes/trust";

type Head = { meta: Record<string, string>[]; links?: Record<string, string>[] };
function head(route: unknown): Head {
  return (route as { options: { head: () => Head } }).options.head();
}
function values(route: unknown, key: string) {
  return head(route)
    .meta.filter((m) => (m.property ?? m.name) === key)
    .map((m) => m.content);
}
function assertCanonical(route: unknown, path: string) {
  expect(head(route).links?.filter((link) => link.rel === "canonical")).toEqual([
    { rel: "canonical", href: SITE_ORIGIN + path },
  ]);
}

it("shares one first-party image without excluding public pages from indexing", () => {
  const image = SITE_ORIGIN + "/images/milo-growth-social.png";
  expect(values(Root, "og:image")).toEqual([image]);
  expect(values(Root, "twitter:image")).toEqual([image]);
  expect(values(Root, "robots")).toEqual([]);
  expect(values(Workspace, "robots")).toEqual(["noindex"]);
  expect(values(Demo, "robots")).toEqual(["noindex"]);
});

it("uses the current plan lineup in search and social descriptions", () => {
  assertCanonical(Pricing, "/pricing");
  for (const key of ["description", "og:description", "twitter:description"]) {
    const descriptions = values(Pricing, key);
    expect(descriptions).toHaveLength(1);
    for (const id of PLAN_IDS) expect(descriptions[0]).toContain(PLAN_META[id].name);
  }
});

it("keeps regional share metadata in the language of the canonical URL", () => {
  const regions = { dk: Dk, eu: Eu, pl: Pl, se: Se, uk: Uk };
  for (const key of Object.keys(regions) as (keyof typeof regions)[]) {
    const route = regions[key];
    assertCanonical(route, "/" + key);
    expect(values(route, "og:url")).toEqual([SITE_ORIGIN + "/" + key]);
    for (const prefix of ["og", "twitter"]) {
      expect(values(route, prefix + ":title")).toEqual([MARKETS[key].title]);
      expect(values(route, prefix + ":description")).toEqual([MARKETS[key].metaDescription]);
    }
  }
});

it("keeps every trust and legal page independently canonical", () => {
  const pages = {
    "ai-disclaimer": Disclaimer,
    cookies: Cookies,
    dpa: Dpa,
    imprint: Imprint,
    privacy: Privacy,
    refunds: Refunds,
    security: Security,
    subprocessors: Subprocessors,
    terms: Terms,
    trust: Trust,
  };
  for (const [path, route] of Object.entries(pages)) assertCanonical(route, "/" + path);
});
