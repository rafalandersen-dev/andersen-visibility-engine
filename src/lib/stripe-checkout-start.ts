import type { PlanId } from "./billing";

type CheckoutAnswer = { ok: true; checkoutUrl: string } | { ok: false; reason: string };

/** Answers after which the server has released this attempt for good. Anything
 * else may still own an open Stripe session, so its id must be reused. */
const ENDED = new Set([
  "session_expired",
  "checkout_completed",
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
 *
 * Choosing another plan or currency names the attempt this browser opened
 * last, so the server can expire that one first.
 * shortcut: an attempt opened in another browser is not known here and still
 * blocks until Stripe expires it; upgrade when the server can find it itself.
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
    replacesRequestId?: string;
  }) => Promise<CheckoutAnswer>;
}): Promise<CheckoutAnswer> {
  const prefix = `milo-stripe-checkout:${input.userId}:`;
  const key = `${prefix}${input.planId}:${input.currency}`;
  // Normalize both sides of a pre-upgrade replacement before validation.
  const requestId = (input.storage.getItem(key) ?? input.newId()).toLowerCase();
  input.storage.setItem(key, requestId);
  // Where this browser's open attempt is stored, when it is not this one.
  const lastKey = prefix + "last";
  const earlierKey = input.storage.getItem(lastKey);
  const earlier =
    earlierKey?.startsWith(prefix) && earlierKey !== lastKey && earlierKey !== key
      ? input.storage.getItem(earlierKey)
      : null;
  // Keep the first attempt discoverable even if Stripe opened it and the
  // response never reached the browser. Preserve a known earlier session
  // until the replacement succeeds.
  if (!earlier) input.storage.setItem(lastKey, key);
  const answer = await input.create({
    requestId,
    planId: input.planId,
    currency: input.currency,
    ...(earlier ? { replacesRequestId: earlier.toLowerCase() } : {}),
  });
  if (answer.ok) {
    // The earlier attempt was expired to open this one; its id is spent.
    if (earlier && earlierKey && input.storage.getItem(earlierKey) === earlier)
      input.storage.removeItem(earlierKey);
    if (input.storage.getItem(key) === requestId) input.storage.setItem(lastKey, key);
  } else if (ENDED.has(answer.reason) && input.storage.getItem(key) === requestId) {
    input.storage.removeItem(key);
    if (input.storage.getItem(lastKey) === key) input.storage.removeItem(lastKey);
  }
  return answer;
}

/**
 * What to tell a customer who has just come back from a paid Stripe checkout,
 * as message keys, or null when this page load is not such a return.
 *
 * The address only says Stripe sent them back; it proves no payment. So the
 * plan is called verified only when the billing summary says so.
 */
export function checkoutReturnMessages(search: string, verifiedStripePaid: boolean) {
  if (new URLSearchParams(search).get("stripe") !== "returned") return null;
  return verifiedStripePaid
    ? ["billingScreen.commercial.operation.verifiedApplied"]
    : ["billingScreen.commercial.operation.applied", "billingScreen.commercial.operation.pending"];
}
