import { z } from "zod";

// Compare with the active session to reject stale UI. Never use this as the query identity.
export const auditAllowanceInput = z.object({ expectedUserId: z.string().uuid() }).strict();
const count = z.number().int().min(0).max(2_147_483_647);
const limit = z.union([count, z.literal(-1)]);
export const auditAllowanceReceipt = z.union([
  z.object({ status: z.literal("unavailable") }).strict(),
  z
    .object({
      status: z.literal("verified"),
      usagePeriod: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
      cap: limit,
      used: count,
      remaining: limit,
      enforced: z.boolean(),
    })
    .strict()
    .refine(
      ({ cap, used, remaining }) => remaining === (cap === -1 ? -1 : Math.max(0, cap - used)),
    ),
]);
export type AuditAllowance = z.infer<typeof auditAllowanceReceipt>;
