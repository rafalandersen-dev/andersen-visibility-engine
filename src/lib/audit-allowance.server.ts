import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { AI_USAGE_LOOKUP_TIMEOUT_MS, usageLimitEnforced, usagePeriod } from "./ai-usage.server";
import { auditAllowanceReceipt, type AuditAllowance } from "./audit-allowance.contract";
import { readUsageCapacity, type CapacityReader } from "./generation-capacity.server";

const unavailable = { status: "unavailable" } as const;

/** Count audit claims, including failed attempts. Supplier holds and task outcomes
 * are independent. A snapshot cannot grant or deny an audit. */
export async function readAuditAllowance(userId: string): Promise<AuditAllowance> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const snapshot = await Promise.race([
      readUsageCapacity(
        userId,
        "audit",
        new Date(),
        supabaseAdmin as unknown as CapacityReader,
        controller.signal,
      ),
      new Promise<typeof unavailable>((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          resolve(unavailable);
        }, AI_USAGE_LOOKUP_TIMEOUT_MS);
      }),
    ]);
    if (snapshot.status !== "verified" || snapshot.usagePeriod !== usagePeriod())
      return unavailable;
    return auditAllowanceReceipt.parse({ ...snapshot, enforced: usageLimitEnforced() });
  } catch {
    return unavailable;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
