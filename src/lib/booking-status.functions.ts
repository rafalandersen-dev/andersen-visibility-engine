import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { bookingStatusInputSchema, type BookingStatus } from "./booking-status";

export const inspectBookingStatusFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: unknown) => {
    const parsed = bookingStatusInputSchema.safeParse(input);
    if (!parsed.success) throw new Error("booking_unconfirmed");
    return parsed.data;
  })
  .handler(async ({ data, context }): Promise<BookingStatus> => {
    const { inspectBookingStatus } = await import("./booking-status.server");
    return inspectBookingStatus(context.userId, data);
  });
