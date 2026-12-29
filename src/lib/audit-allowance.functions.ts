import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { auditAllowanceInput } from "./audit-allowance.contract";
export type { AuditAllowance } from "./audit-allowance.contract";

export const getAuditAllowanceFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((raw: unknown) => auditAllowanceInput.parse(raw))
  .handler(async ({ context, data }) => {
    const { setResponseHeader } = await import("@tanstack/react-start/server");
    setResponseHeader("Cache-Control", "private, no-store");
    if (
      context.claims.sub !== context.userId ||
      context.claims.is_anonymous === true ||
      context.userId !== data.expectedUserId
    )
      return { status: "unavailable" } as const;
    try {
      const { readAuditAllowance } = await import("./audit-allowance.server");
      return await readAuditAllowance(context.userId);
    } catch {
      return { status: "unavailable" } as const;
    }
  });
