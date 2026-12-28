import { z } from "zod";
import { instantKey } from "./schedule-instant";

const scopeId = z.string().refine((value) => !!value.trim());
const slot = z
  .object({
    id: z.string().uuid(),
    publishAt: z.string().refine((value) => instantKey(value) !== null),
  })
  .strict();

export const bookingStatusInputSchema = z
  .object({
    projectId: scopeId,
    assetId: scopeId,
    rev: z.number().int().safe().nonnegative(),
    savedAssetKey: z.string().regex(/^[a-f0-9]{64}$/),
    previous: slot.optional(),
  })
  .strict();

export const bookingStatusSchema = z
  .object({
    active: slot
      .extend({ status: z.enum(["pending", "publishing", "review_required"]) })
      .nullable(),
    previous: z.enum(["cancelled", "other", "unknown"]),
    mirror: z.enum(["matched", "legacy", "missing", "conflict", "empty"]),
  })
  .strict()
  .refine(({ active, mirror }) =>
    active ? mirror !== "empty" : mirror === "empty" || mirror === "conflict",
  );

export type BookingStatusInput = z.infer<typeof bookingStatusInputSchema>;
export type BookingStatus = z.infer<typeof bookingStatusSchema>;
