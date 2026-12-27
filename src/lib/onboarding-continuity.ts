/**
 * Pure decisions for the onboarding to billing handoff and the first step after setup.
 * Nothing here reads storage, calls a server or grants anything: a plan is INTEREST until the
 * customer confirms it through the billing page's own protected checkout action.
 */
import { parseSignupInterest } from "./auth-redirect";
import type { PlanId } from "./billing";

export type PaidPlanId = Exclude<PlanId, "freePreview">;

/** A validated paid plan the visitor looked at before signing up. */
export function paidPlanInterest(plan: unknown): PaidPlanId | undefined {
  const found = parseSignupInterest({ plan })?.plan;
  return found && found !== "freePreview" ? found : undefined;
}

/** The handoff travels in this tab's own address, never in device storage. */
export function billingHandoffPlan(search: string): PaidPlanId | undefined {
  return paidPlanInterest(new URLSearchParams(search).get("plan"));
}

export type CheckoutMode = "loading" | "unavailable" | "held" | "test" | "live";

/**
 * `undefined` = the status read has not answered, `null` = it failed. Anything that is not an
 * unambiguous test or live answer is held: an odd payload never opens checkout.
 */
export function checkoutMode(
  status:
    | { checkoutAvailable?: unknown; sandboxAvailable?: unknown; liveCheckoutHeld?: unknown }
    | null
    | undefined,
): CheckoutMode {
  if (status === undefined) return "loading";
  if (status === null) return "unavailable";
  if (status.checkoutAvailable !== true) return "held";
  if (status.sandboxAvailable === true) return "test";
  return status.liveCheckoutHeld === false ? "live" : "held";
}

export type HandoffReview =
  | "loading"
  | "unavailable"
  | "held"
  | "current"
  | "paidAlready"
  | "needsCountry"
  | "unsavedCountry"
  | "ready";

/** Only "ready" may offer the continue control. Checkout charges the SAVED country. */
export function billingHandoffReview(input: {
  plan: PaidPlanId;
  summary: { planId: PlanId | null; access: "free" | "paid" | "unknown" } | null;
  summaryLoading: boolean;
  mode: CheckoutMode;
  savedCountry?: string;
  formCountry?: string;
}): HandoffReview {
  if (!input.summary) return input.summaryLoading ? "loading" : "unavailable";
  if (input.summary.planId === input.plan) return "current";
  if (input.summary.access === "paid") return "paidAlready";
  if (input.summary.access !== "free") return "unavailable";
  if (input.mode !== "test" && input.mode !== "live") return input.mode;
  if (!input.savedCountry) return "needsCountry";
  if (input.formCountry !== input.savedCountry) return "unsavedCountry";
  return "ready";
}

export type FirstStep =
  | { kind: "addService" }
  | { kind: "addWebsite" }
  | { kind: "describeAudience"; subject: string }
  | { kind: "connectSite"; subject: string };

function host(url: string): string {
  try {
    return new URL(url.startsWith("http") ? url : `https://${url}`).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

/** The first gap in what the customer actually entered. No result is invented. */
export function firstUsefulStep(
  project: { websiteUrl?: string; targetAudience?: string },
  services: { name: string; priority?: string }[],
): FirstStep {
  const named = services.filter((service) => service.name.trim());
  if (!named.length) return { kind: "addService" };
  const site = host(project.websiteUrl?.trim() ?? "");
  if (!site) return { kind: "addWebsite" };
  if (!project.targetAudience?.trim()) {
    const top = named.find((service) => service.priority === "High") ?? named[0];
    return { kind: "describeAudience", subject: top.name.trim() };
  }
  return { kind: "connectSite", subject: site };
}
