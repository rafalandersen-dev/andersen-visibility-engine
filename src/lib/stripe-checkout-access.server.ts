/** Live checkout preflight. The authenticated caller supplies the user ID.
 * The Stripe subscription read and the atomic projection still own their checks. */
import { z } from "zod";
import { checkoutGrantProtected } from "./onboarding-continuity";

const user = z.string().uuid();
const entitlement = z
  .object({
    provider: z.enum(["stripe", "paddle", "manual", "none"]),
    status: z.enum([
      "freePreview",
      "checkoutPending",
      "active",
      "pastDue",
      "cancelled",
      "manualBeta",
      "manualComped",
    ]),
  })
  .strict();

type CheckoutAccess =
  { ok: true } | { ok: false; reason: "checkout_access_conflict" | "checkout_access_unknown" };

/** Select just the two columns used by stripe_apply_subscription_projection's
 * protected-row predicate. Expiry can change effective access without making
 * that row replaceable. A read failure must never masquerade as an absent row. */
export async function checkStripeCheckoutAccess(userId: string): Promise<CheckoutAccess> {
  const unavailable = { ok: false, reason: "checkout_access_unknown" } as const;
  if (!user.safeParse(userId).success) return unavailable;
  try {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data, error } = await supabaseAdmin
      .from("entitlements")
      .select("provider,status")
      .eq("user_id", userId)
      .maybeSingle();
    if (error !== null) return unavailable;
    if (data === null) return { ok: true };
    const row = entitlement.safeParse(data);
    if (!row.success) return unavailable;
    return checkoutGrantProtected(row.data)
      ? { ok: false, reason: "checkout_access_conflict" }
      : { ok: true };
  } catch {
    return unavailable;
  }
}
