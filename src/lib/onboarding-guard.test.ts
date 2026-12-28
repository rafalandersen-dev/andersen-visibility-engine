/**
 * Authenticated-layout onboarding guard contract (P4 integration fix): a non-owner reviewer with zero or
 * incomplete own projects must still reach /app/citation-review (the owner-shared review link), while normal
 * onboarding elsewhere is preserved. Authentication/hydration are NOT decided here (see route.tsx).
 */
import { describe, expect, it } from "vitest";
import {
  ONBOARDING_EXEMPT_PATHS,
  onboardingRedirectNeeded,
  signupDestination,
} from "./onboarding-guard";
import type { Project } from "./types";
import {
  parseSignupInterest,
  postSignupPath,
  redirectFromAuthUrl,
  startOAuthSignIn,
} from "./auth-redirect";
import { copyTaskSetup } from "./homepage-task";

const project = (over: Partial<Project>): Project =>
  ({ id: "p1", businessName: "", setupComplete: false, ...over }) as Project;
const complete = project({ id: "p1", setupComplete: true });
const incomplete = project({ id: "p2", setupComplete: false, businessName: "" });

describe("onboardingRedirectNeeded — review link reachable without an owned workspace", () => {
  it.each([
    [false, true],
    [true, false],
    [undefined, false],
  ] as const)(
    "respects the setup flag %s for named projects on Today and signup",
    (setupComplete, required) => {
      const input = {
        activeProjectId: "p1",
        projects: [project({ businessName: "Sample", setupComplete })],
      };
      expect(onboardingRedirectNeeded({ ...input, pathname: "/app/today" })).toBe(required);
      expect(
        signupDestination({
          ...input,
          isOwner: false,
          pathname: "/app",
          searchStr: "?plan=starter",
        })?.to,
      ).toBe(required ? "/app/onboarding" : "/app/billing");
    },
  );
  it("a reviewer with ZERO own projects is NOT redirected off /app/citation-review", () => {
    expect(
      onboardingRedirectNeeded({
        pathname: "/app/citation-review",
        projects: [],
        activeProjectId: null,
      }),
    ).toBe(false);
  });
  it("a reviewer with only an INCOMPLETE own project is NOT redirected off /app/citation-review", () => {
    expect(
      onboardingRedirectNeeded({
        pathname: "/app/citation-review",
        projects: [incomplete],
        activeProjectId: "p2",
      }),
    ).toBe(false);
  });
  it("normal onboarding elsewhere is preserved for the same users", () => {
    expect(
      onboardingRedirectNeeded({ pathname: "/app/plan", projects: [], activeProjectId: null }),
    ).toBe(true);
    expect(
      onboardingRedirectNeeded({
        pathname: "/app/plan",
        projects: [incomplete],
        activeProjectId: "p2",
      }),
    ).toBe(true);
    expect(
      onboardingRedirectNeeded({
        pathname: "/app/ai-visibility",
        projects: [],
        activeProjectId: null,
      }),
    ).toBe(true);
  });
  it("a set-up active project (or first project when none is active) needs no onboarding", () => {
    expect(
      onboardingRedirectNeeded({
        pathname: "/app/plan",
        projects: [complete],
        activeProjectId: "p1",
      }),
    ).toBe(false);
    expect(
      onboardingRedirectNeeded({
        pathname: "/app/plan",
        projects: [complete, incomplete],
        activeProjectId: null,
      }),
    ).toBe(false);
    expect(
      onboardingRedirectNeeded({
        pathname: "/app/plan",
        projects: [complete, incomplete],
        activeProjectId: "p2",
      }),
    ).toBe(true);
  });
  it("the exemption is the EXACT path only — a sibling or prefixed path still onboards", () => {
    expect(
      onboardingRedirectNeeded({
        pathname: "/app/citation-review/other",
        projects: [],
        activeProjectId: null,
      }),
    ).toBe(true);
    expect(
      onboardingRedirectNeeded({ pathname: "/app/citation", projects: [], activeProjectId: null }),
    ).toBe(true);
  });
  it("keeps the previously exempt paths (consent, setup, connect, team pages, workspace root)", () => {
    for (const p of [
      "/app/onboarding",
      "/app/connect",
      "/app/setup",
      "/app/collaborators",
      "/app/conversations",
      "/app",
      "/app/",
    ]) {
      expect(ONBOARDING_EXEMPT_PATHS).toContain(p);
      expect(onboardingRedirectNeeded({ pathname: p, projects: [], activeProjectId: null })).toBe(
        false,
      );
    }
  });
});

describe("post-signup routing from pricing", () => {
  const input = {
    pathname: "/app",
    searchStr: "?plan=growth&market=se",
    isOwner: false,
    projects: [],
    activeProjectId: null,
  };
  it("keeps plan and display market on the first setup, regardless of the exempt home", () => {
    for (const projects of [[], [incomplete]])
      expect(signupDestination({ ...input, projects })).toEqual({
        to: "/app/onboarding",
        search: { plan: "growth", market: "se" },
      });
  });
  it("sends a returning account to review, with no price or market override", () => {
    const billing = { to: "/app/billing", search: { plan: "growth" } };
    expect(signupDestination({ ...input, pathname: "/app/", projects: [complete] })).toEqual(
      billing,
    );
    expect(signupDestination({ ...input, isOwner: true })).toEqual(billing);
    expect(
      signupDestination({ ...input, projects: [complete], searchStr: "?plan=freePreview" }),
    ).toBeNull();
  });
  it("never intercepts the plain workspace, scoped links, or invalid plans", () => {
    for (const searchStr of [
      "",
      "?plan=unknown",
      "?owner=O&project=P&plan=growth",
      "?conversation=new&plan=pro",
    ])
      expect(signupDestination({ ...input, searchStr })).toBeNull();
    expect(signupDestination({ ...input, pathname: "/app/citation-review" })).toBeNull();
  });
});

describe("a plan interrupted by required setup", () => {
  const origin = "https://fixture.invalid";
  // Preserve the order used in the authenticated layout. No providers or workspace calls.
  function afterLogin(path: string, projects: Project[] = [], isOwner = false) {
    const { pathname, search: searchStr } = new URL(path, origin);
    const input = { pathname, searchStr, projects, activeProjectId: null, isOwner };
    return (
      signupDestination(input) ??
      (!isOwner && onboardingRedirectNeeded(input)
        ? { to: "/app/onboarding", search: copyTaskSetup(pathname, searchStr) }
        : null)
    );
  }

  it.each(["starter", "growth", "pro", "agency"])(
    "keeps %s as interest through signup, password and both provider callbacks in all five regions",
    async (plan) => {
      for (const market of ["pl", "se", "dk", "uk", "eu"]) {
        const interest = parseSignupInterest({ plan, market });
        const path = postSignupPath(undefined, interest);
        const firstSetup = { to: "/app/onboarding", search: { plan, market } };
        expect(afterLogin(path)).toEqual(firstSetup);
        expect(afterLogin(path, [complete])).toEqual({ to: "/app/billing", search: { plan } });
        const billing = "/app/billing?plan=" + plan + "&market=" + market;
        const target = postSignupPath(billing, null);
        expect(afterLogin(new URL(target, origin).href)).toEqual(firstSetup);
        expect(afterLogin(target, [incomplete])).toEqual(firstSetup);
        for (const provider of ["google", "apple"] as const) {
          let callback = "";
          await startOAuthSignIn(provider, { origin, redirect: target }, async (_, options) => {
            callback = options.redirect_uri;
            return { redirected: true };
          });
          expect(afterLogin(redirectFromAuthUrl(callback))).toEqual(firstSetup);
        }
      }
    },
  );

  it("preserves only the audit billing offer's paid plan and never redirects a ready user back to billing", () => {
    const link = "/app/billing?plan=agency";
    expect(afterLogin(link)).toEqual({ to: "/app/onboarding", search: { plan: "agency" } });
    expect(afterLogin(link, [complete])).toBeNull();
    expect(afterLogin(link, [], true)).toBeNull();
    expect(
      afterLogin(
        "/app/billing/?plan=pro&market=se&currency=usd&checkout=success&site=private&copyFix=areaMissing",
      ),
    ).toEqual({
      to: "/app/onboarding",
      search: { plan: "pro", market: "se" },
    });
  });

  it("drops invalid and duplicate fields independently and never invents a billing country", () => {
    for (const suffix of ["&market=us", "&market=eu&market=uk", "&market=US&currency=USD"]) {
      expect(afterLogin("/app/billing?plan=starter" + suffix)).toEqual({
        to: "/app/onboarding",
        search: { plan: "starter" },
      });
    }
    for (const search of [
      "?plan=starter&plan=starter",
      "?plan=pro&plan=agency",
      "?plan=unknown",
      "?plan=freePreview&market=se",
      "?market=uk",
      "?plan=starter&owner=p",
    ]) {
      expect(afterLogin("/app/billing" + search)).toEqual({ to: "/app/onboarding", search: {} });
    }
    expect(afterLogin("/app?plan=growth&plan=agency", [complete])).toBeNull();
    expect(afterLogin("/app?plan=freePreview&market=se")).toEqual({
      to: "/app/onboarding",
      search: { plan: "freePreview", market: "se" },
    });
  });

  it("keeps the existing scoped task and reviewer flows separate from billing interest", () => {
    const interest = parseSignupInterest({ plan: "pro", market: "pl" });
    const task = "/app/plan?view=discover&copyFix=areaMissing&plan=agency";
    expect(afterLogin(postSignupPath(task, interest))).toEqual({
      to: "/app/onboarding",
      search: { copyFix: "areaMissing" },
    });
    for (const path of [
      "/app/citation-review?owner=synthetic&project=p",
      "/app/connect?req=example",
      "/app?owner=o&project=p&plan=agency",
    ]) {
      expect(afterLogin(postSignupPath(path, interest))).toBeNull();
    }
    expect(afterLogin("/app/billing/history?plan=growth")).toEqual({
      to: "/app/onboarding",
      search: {},
    });
  });
});
