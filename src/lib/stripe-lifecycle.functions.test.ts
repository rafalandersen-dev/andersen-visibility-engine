/**
 * Caller-facing Stripe lifecycle functions: authentication, the paid-activation
 * hold, the empty-by-default sandbox allowlist and strict input scoping.
 *
 * The server module is mocked here, so a passing test also proves these
 * handlers reach no provider and no database on the held paths.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  middlewares: [] as unknown[],
  config: vi.fn(),
  checkout: vi.fn(),
  portal: vi.fn(),
  fetch: vi.fn(),
}));
vi.mock("@/integrations/supabase/auth-middleware", () => ({
  requireSupabaseAuth: { __auth: true },
}));
vi.mock("@tanstack/react-start", () => ({
  createServerFn: () => {
    let validate = (x: unknown) => x;
    const builder = {
      middleware: (list: unknown[]) => {
        mocks.middlewares.push(...list);
        return builder;
      },
      inputValidator: (fn: typeof validate) => {
        validate = fn;
        return builder;
      },
      handler: (fn: (args: unknown) => unknown) => (args: { data?: unknown; context: unknown }) =>
        fn({ ...args, data: args.data === undefined ? undefined : validate(args.data) }),
    };
    return builder;
  },
}));
vi.mock("./stripe-lifecycle.server", () => ({
  stripeLifecycleConfig: mocks.config,
  createStripeLifecycleCheckout: mocks.checkout,
  createStripeLifecyclePortal: mocks.portal,
}));

import {
  createStripeLifecycleCheckoutFn,
  createStripeLifecyclePortalFn,
  getStripeLifecycleStatusFn,
  stripeCheckoutInput,
} from "./stripe-lifecycle.functions";

const OWNER = "00000000-0000-4000-8000-000000000001";
const OTHER = "00000000-0000-4000-8000-000000000002";
const REQUEST = "00000000-0000-4000-8000-0000000000aa";
const shown = { expectedUserId: OWNER, expectedCountry: "SE", expectedMode: "test" } as const;
const call = (fn: unknown, userId: string, data?: unknown) =>
  (fn as (args: unknown) => Promise<Record<string, unknown>>)({ context: { userId }, data });

const configFor = (owners: string[], ready = true, liveReady = false) => ({
  sandboxOwners: new Set(owners.map((owner) => owner.toLowerCase())),
  checkoutReady: () => ready,
  // The real rule is proven against the real configuration in
  // stripe-lifecycle.test.ts; this mirrors it for the endpoint wiring.
  modeFor: (userId: string) =>
    owners.includes(userId) && ready ? "test" : liveReady ? "live" : null,
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("fetch", mocks.fetch);
  mocks.config.mockReturnValue(configFor([OWNER]));
  mocks.checkout.mockResolvedValue({
    ok: true,
    checkoutUrl: "https://checkout.stripe.com/c/pay/cs_test_1",
    sessionId: "cs_test_1",
    reused: false,
  });
  mocks.portal.mockResolvedValue({ ok: true, portalUrl: "https://billing.stripe.com/p/x" });
});

describe("authentication and the activation hold", () => {
  it("puts the authenticated-session middleware on every endpoint", () => {
    expect(mocks.middlewares.length).toBe(3);
    for (const middleware of mocks.middlewares) expect(middleware).toEqual({ __auth: true });
  });

  it("reports the hold without leaking configuration", async () => {
    expect(await call(getStripeLifecycleStatusFn, OWNER)).toEqual({
      liveCheckoutHeld: true,
      sandboxAvailable: true,
      checkoutAvailable: true,
      portalAvailable: true,
      message: "Stripe test checkout is available.",
    });
    mocks.config.mockReturnValue(configFor([]));
    expect(await call(getStripeLifecycleStatusFn, OWNER)).toMatchObject({
      liveCheckoutHeld: true,
      sandboxAvailable: false,
      checkoutAvailable: false,
      portalAvailable: false,
      message: expect.stringContaining("held"),
    });
  });

  it("sends everyone but an allowlisted tester to live once live is configured", async () => {
    mocks.config.mockReturnValue(configFor([OWNER], true, true));
    const request = { requestId: REQUEST, planId: "pro", currency: "sek" };
    expect(await call(getStripeLifecycleStatusFn, OTHER)).toMatchObject({
      liveCheckoutHeld: false,
      message: "Stripe checkout is available.",
      sandboxAvailable: false,
      checkoutAvailable: true,
    });
    await call(createStripeLifecycleCheckoutFn, OTHER, {
      ...request,
      ...shown,
      expectedUserId: OTHER,
      expectedMode: "live",
    });
    expect(mocks.checkout).toHaveBeenLastCalledWith(
      expect.objectContaining({ userId: OTHER, mode: "live" }),
    );
    await call(createStripeLifecyclePortalFn, OTHER, { requestId: REQUEST });
    expect(mocks.portal).toHaveBeenLastCalledWith(expect.objectContaining({ mode: "live" }));
    // The tester keeps paying with test details.
    await call(createStripeLifecycleCheckoutFn, OWNER, { ...request, ...shown });
    expect(mocks.checkout).toHaveBeenLastCalledWith(
      expect.objectContaining({ userId: OWNER, mode: "test" }),
    );
  });

  it("refuses checkout for anyone outside the empty-by-default allowlist", async () => {
    mocks.config.mockReturnValue(configFor([]));
    expect(
      await call(createStripeLifecycleCheckoutFn, OWNER, {
        ...shown,
        requestId: REQUEST,
        planId: "pro",
        currency: "sek",
      }),
    ).toEqual({
      ok: false,
      reason: "held",
    });
    // An allowlisted OTHER owner does not help this caller.
    mocks.config.mockReturnValue(configFor([OTHER]));
    expect(
      await call(createStripeLifecycleCheckoutFn, OWNER, {
        ...shown,
        requestId: REQUEST,
        planId: "pro",
        currency: "sek",
      }),
    ).toEqual({
      ok: false,
      reason: "held",
    });
    // Allowlisted but test mode unconfigured: still held.
    mocks.config.mockReturnValue(configFor([OWNER], false));
    expect(
      await call(createStripeLifecycleCheckoutFn, OWNER, {
        ...shown,
        requestId: REQUEST,
        planId: "pro",
        currency: "sek",
      }),
    ).toEqual({
      ok: false,
      reason: "held",
    });
    expect(mocks.checkout).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("refuses portal access on the held path too", async () => {
    mocks.config.mockReturnValue(configFor([]));
    expect(await call(createStripeLifecyclePortalFn, OWNER, { requestId: REQUEST })).toEqual({
      ok: false,
      reason: "held",
    });
    expect(mocks.portal).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
});

describe("caller scoping", () => {
  it.each([
    [OWNER, "test", OTHER],
    [OWNER, "live", OWNER],
    [OTHER, "test", OTHER],
  ] as const)(
    "requires the displayed account %s and mode %s to match the caller %s",
    async (expectedUserId, expectedMode, authenticated) => {
      mocks.config.mockReturnValue(configFor([OWNER], true, true));
      const data = {
        ...shown,
        expectedUserId,
        expectedMode,
        requestId: REQUEST,
        planId: "starter",
        currency: "sek",
      };
      expect(await call(createStripeLifecycleCheckoutFn, authenticated, data)).toEqual({
        ok: false,
        reason: "checkout_context_changed",
      });
      expect(mocks.checkout).not.toHaveBeenCalled();
      expect(mocks.fetch).not.toHaveBeenCalled();
    },
  );
  it.each([
    { expectedCountry: "OTHER" },
    { expectedCountry: undefined },
    { expectedUserId: undefined },
    { expectedMode: undefined },
    { expectedMode: "sandbox" },
    { expectedCountry: "US " },
    { expectedUserId: "owner" },
  ])("refuses an incomplete or invalid display check %o", (override) => {
    const data = { ...shown, requestId: REQUEST, planId: "starter", currency: "sek", ...override };
    expect(() => call(createStripeLifecycleCheckoutFn, OWNER, data)).toThrow();
    expect(mocks.checkout).not.toHaveBeenCalled();
  });
  it("returns only the country hold from a saved US checkout, without a link", async () => {
    mocks.config.mockReturnValue(configFor([], true, true));
    mocks.checkout.mockResolvedValueOnce({
      ok: false,
      reason: "market_review_required",
    });
    expect(
      await call(createStripeLifecycleCheckoutFn, OWNER, {
        ...shown,
        expectedMode: "live",
        expectedCountry: "US",
        requestId: REQUEST,
        planId: "starter",
        currency: "eur",
      }),
    ).toEqual({ ok: false, reason: "market_review_required" });
    expect(mocks.checkout).toHaveBeenCalledExactlyOnceWith({
      mode: "live",
      userId: OWNER,
      requestId: REQUEST,
      planId: "starter",
      seatQuantity: 0,
      expectedCountry: "US",
      expectedCurrency: "eur",
      replacesRequestId: undefined,
    });
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
  it("uses the authenticated identity and a server-chosen test mode", async () => {
    expect(
      await call(createStripeLifecycleCheckoutFn, OWNER, {
        ...shown,
        requestId: REQUEST,
        planId: "pro",
        seatQuantity: 2,
        currency: "sek",
      }),
    ).toEqual({
      ok: true,
      checkoutUrl: "https://checkout.stripe.com/c/pay/cs_test_1",
      reused: false,
    });
    expect(mocks.checkout).toHaveBeenCalledExactlyOnceWith({
      userId: OWNER,
      requestId: REQUEST,
      planId: "pro",
      seatQuantity: 2,
      expectedCurrency: "sek",
      expectedCountry: "SE",
      mode: "test",
    });
    // The session id is not returned to the client; only the URL it must open.
    expect(
      Object.keys(
        await call(createStripeLifecycleCheckoutFn, OWNER, {
          ...shown,
          requestId: REQUEST,
          planId: "pro",
          currency: "sek",
        }),
      ),
    ).toEqual(["ok", "checkoutUrl", "reused"]);
  });

  it("passes a refusal reason through without inventing access", async () => {
    mocks.checkout.mockResolvedValue({ ok: false, reason: "subscription_exists" });
    expect(
      await call(createStripeLifecycleCheckoutFn, OWNER, {
        ...shown,
        requestId: REQUEST,
        planId: "pro",
        currency: "sek",
      }),
    ).toEqual({
      ok: false,
      reason: "subscription_exists",
    });
  });

  it("scopes the portal to the caller's own identity", async () => {
    expect(await call(createStripeLifecyclePortalFn, OWNER, { requestId: REQUEST })).toEqual({
      ok: true,
      portalUrl: "https://billing.stripe.com/p/x",
    });
    expect(mocks.portal).toHaveBeenCalledExactlyOnceWith({
      userId: OWNER,
      requestId: REQUEST,
      mode: "test",
    });
  });

  it.each([
    [
      "an injected price",
      { requestId: REQUEST, planId: "pro", priceId: "price_injected", currency: "sek" },
    ],
    [
      "an injected customer",
      { requestId: REQUEST, planId: "pro", customerId: "cus_other", currency: "sek" },
    ],
    ["an injected owner", { requestId: REQUEST, planId: "pro", userId: OTHER, currency: "sek" }],
    [
      "an injected account",
      { requestId: REQUEST, planId: "pro", accountId: "acct_other", currency: "sek" },
    ],
    ["an injected mode", { requestId: REQUEST, planId: "pro", mode: "live", currency: "sek" }],
    ["a free plan", { requestId: REQUEST, planId: "freePreview", currency: "sek" }],
    ["an unknown plan", { requestId: REQUEST, planId: "enterprise", currency: "sek" }],
    ["a missing plan", { requestId: REQUEST, currency: "sek" }],
    [
      "a noncanonical checkout",
      { requestId: REQUEST.toUpperCase(), planId: "pro", currency: "sek" },
    ],
    [
      "a noncanonical replacement",
      {
        requestId: REQUEST,
        replacesRequestId: REQUEST.toUpperCase(),
        planId: "pro",
        currency: "sek",
      },
    ],
    ["a non-uuid request", { requestId: "1", planId: "pro", currency: "sek" }],
    [
      "a negative seat count",
      { requestId: REQUEST, planId: "pro", seatQuantity: -1, currency: "sek" },
    ],
    [
      "a fractional seat count",
      { requestId: REQUEST, planId: "pro", seatQuantity: 1.5, currency: "sek" },
    ],
    [
      "an oversized seat count",
      { requestId: REQUEST, planId: "pro", seatQuantity: 1001, currency: "sek" },
    ],
    ["a missing currency", { requestId: REQUEST, planId: "pro" }],
    ["a malformed currency", { requestId: REQUEST, planId: "pro", currency: "SEK " }],
  ])("rejects %s before any server work", async (_label, data) => {
    expect(() => call(createStripeLifecycleCheckoutFn, OWNER, { ...shown, ...data })).toThrow();
    expect(mocks.checkout).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("rejects an injected customer on the portal endpoint as well", () => {
    expect(() =>
      call(createStripeLifecyclePortalFn, OWNER, { requestId: REQUEST, customerId: "cus_other" }),
    ).toThrow();
    expect(mocks.portal).not.toHaveBeenCalled();
  });

  it("keeps the checkout validator strict about its whole shape", () => {
    expect(
      stripeCheckoutInput.safeParse({
        ...shown,
        requestId: REQUEST,
        planId: "pro",
        currency: "sek",
      }).success,
    ).toBe(true);
    expect(stripeCheckoutInput.safeParse({}).success).toBe(false);
  });
});
