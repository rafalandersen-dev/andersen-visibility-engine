import type { PlanId } from "./billing";

type CheckoutAnswer = { ok: true; checkoutUrl: string } | { ok: false; reason: string };

/** Answers after which the server has released this attempt for good. Anything
 * else may still own an open Stripe session, so its id must be reused. */
const ENDED = new Set([
  "session_expired",
  "checkout_completed",
  "subscription_exists",
  "request_failed",
  "request_expired",
  "request_completed",
]);

/**
 * Start, or resume, one checkout attempt and return the server's answer.
 *
 * The server allows one open checkout per owner and recognises it only by its
 * request id. The id is therefore stored before the request is sent, so a
 * reload, a lost answer or coming back from Stripe resumes the same attempt.
 */
export async function startStripeCheckout(input: {
  userId: string;
  planId: PlanId;
  /** Lowercase currency of the price on screen. */
  currency: string;
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem">;
  newId: () => string;
  create: (request: {
    requestId: string;
    planId: PlanId;
    currency: string;
  }) => Promise<CheckoutAnswer>;
}): Promise<CheckoutAnswer> {
  const key = `milo-stripe-checkout:${input.userId}:${input.planId}:${input.currency}`;
  const requestId = input.storage.getItem(key) ?? input.newId();
  input.storage.setItem(key, requestId);
  const answer = await input.create({
    requestId,
    planId: input.planId,
    currency: input.currency,
  });
  if (!answer.ok && ENDED.has(answer.reason)) input.storage.removeItem(key);
  return answer;
}
