import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { forecastInput } from "./schedule-forecast.contract";

export const previewScheduleFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((raw: unknown) => forecastInput.parse(raw))
  .handler(async ({ context, data }) => {
    const { setResponseHeader } = await import("@tanstack/react-start/server");
    setResponseHeader("Cache-Control", "private, no-store");
    if (
      context.claims.sub !== context.userId ||
      context.claims.is_anonymous === true ||
      context.userId !== data.expectedUserId
    )
      return { status: "unavailable" } as const;
    const { readScheduleForecast } = await import("./schedule-forecast.server");
    return readScheduleForecast(context.userId, data);
  });
