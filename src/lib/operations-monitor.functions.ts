import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";

export const getOwnerOperationsFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    if (!context.userId) return null;
    try {
      const { ownerOperations } = await import("./operations-monitor.server");
      return await ownerOperations(context.userId);
    } catch {
      return null;
    }
  });
