/**
 * Caller-facing Stripe lifecycle server functions.
 *
 * PAID ACTIVATION FOLLOWS THE LIVE CONFIGURATION (owner decision, 19 December
 * 2026). `config.modeFor` returns live only when the live account, restricted
 * key, webhook secret and prices are all configured; until then nothing here
 * reaches a live Stripe object. Allowlisted testers stay in test mode.
 *
 * Everything else is caller-scoped: the owner, the Stripe account, the mode,
 * the customer, the prices and the return URLs are resolved on the server from
 * the authenticated identity. Checkout compares the signed-in user, mode,
 * country and currency with the offer the browser displayed. None of these
 * expectations can choose an account, provider mode or price. Client-supplied
 * provider IDs and authority fields are rejected by the strict validator.
 *
 * Test mode is reachable only for an explicit, service-configured owner UUID
 * allowlist that is EMPTY by default, so a freshly deployed environment with no
 * live configuration has no reachable Stripe checkout at all.
 */
import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { z } from "zod";
// Type-only imports: this module stays free of server/node runtime imports so
// the client bundle keeps nothing but the validators above.
import type { PlanId } from "./billing";

// The database stores UUIDs case-insensitively. Stripe receives a literal key.
const checkoutId = z
  .string()
  .uuid()
  .refine((value) => value === value.toLowerCase());

/** Sellable plans only: freePreview is never checked out. */
export const stripeCheckoutInput = z
  .object({
    requestId: checkoutId,
    expectedUserId: z.string().uuid(),
    expectedMode: z.enum(["test", "live"]),
    expectedCountry: z.string().regex(/^[A-Z]{2}$/),
    planId: z.enum(["starter", "growth", "pro", "agency"]),
    seatQuantity: z.number().int().min(0).max(1000).optional(),
    currency: z.string().regex(/^[a-z]{3}$/),
    replacesRequestId: checkoutId.optional(),
  })
  .strict();
export const stripePortalInput = z.object({ requestId: z.string().uuid() }).strict();

/** UI-safe status: booleans and the hold reason only, never ids, keys, prices
 * or account configuration. */
export const getStripeLifecycleStatusFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { stripeLifecycleConfig } = await import("./stripe-lifecycle.server");
    const config = stripeLifecycleConfig();
    const mode = config.modeFor(String(context.userId));
    return {
      liveCheckoutHeld: mode !== "live",
      sandboxAvailable: mode === "test",
      checkoutAvailable: mode !== null,
      portalAvailable: mode !== null,
      message:
        mode === "live"
          ? "Stripe checkout is available."
          : mode === "test"
            ? "Stripe test checkout is available."
            : "New paid Stripe subscriptions are held pending payment setup, acceptance and release.",
    };
  });

export const createStripeLifecycleCheckoutFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: unknown) => stripeCheckoutInput.parse(input))
  .handler(async ({ data, context }) => {
    const userId = String(context.userId);
    if (userId !== data.expectedUserId)
      return { ok: false as const, reason: "checkout_context_changed" };
    const { stripeLifecycleConfig, createStripeLifecycleCheckout } =
      await import("./stripe-lifecycle.server");
    const mode = stripeLifecycleConfig().modeFor(userId);
    // The hold is applied BEFORE any provider or database access.
    if (mode === null) return { ok: false as const, reason: "held" };
    if (mode !== data.expectedMode)
      return { ok: false as const, reason: "checkout_context_changed" };
    const result = await createStripeLifecycleCheckout({
      userId,
      requestId: data.requestId,
      planId: data.planId as PlanId,
      seatQuantity: data.seatQuantity ?? 0,
      expectedCurrency: data.currency,
      expectedCountry: data.expectedCountry,
      replacesRequestId: data.replacesRequestId,
      mode,
    });
    return result.ok
      ? { ok: true as const, checkoutUrl: result.checkoutUrl, reused: result.reused }
      : { ok: false as const, reason: result.reason };
  });

export const createStripeLifecyclePortalFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: unknown) => stripePortalInput.parse(input))
  .handler(async ({ data, context }) => {
    const userId = String(context.userId);
    const { stripeLifecycleConfig, createStripeLifecyclePortal } =
      await import("./stripe-lifecycle.server");
    const mode = stripeLifecycleConfig().modeFor(userId);
    if (mode === null) return { ok: false as const, reason: "held" };
    const result = await createStripeLifecyclePortal({
      userId,
      requestId: data.requestId,
      mode,
    });
    return result.ok
      ? { ok: true as const, portalUrl: result.portalUrl }
      : { ok: false as const, reason: result.reason };
  });
