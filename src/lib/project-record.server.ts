import { z } from "zod";
import { clientId, keyId } from "./mcp-reviewed.server";
import type { Scalar } from "./project-access.server";

// Owner service for the isolated fixture. The owner is supplied by the
// authenticated caller, never by a connector or by the review payload alone.
const uuid = z.string().uuid();
const label = z
  .string()
  .min(1)
  .max(200)
  .refine((v) => v.trim() === v && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(v));
const collection = z.enum(["content", "opportunities", "authorityOpportunities"]);
const target = z.object({ expectedOwnerId: uuid, grantId: uuid }).strict();
const selection = target.extend({ collection, key: keyId });
const decision = target.extend({ ticket: uuid, action: z.enum(["share", "decline", "withdraw"]) });
const instant = z
  .string()
  .datetime({ offset: true })
  .refine((v) => Number.isFinite(Date.parse(v)));
const record = z
  .object({
    id: keyId,
    projectId: keyId,
    title: z
      .string()
      .min(1)
      .max(8000)
      .refine((v) => !!v.trim() && [...v].length <= 4000),
    markdown: z
      .string()
      .max(100000)
      .refine((v) => new TextEncoder().encode(v).length <= 100000)
      .optional(),
  })
  .strict();
const candidate = z
  .object({
    ticket: uuid,
    grantId: uuid,
    projectId: keyId,
    name: label,
    clientId,
    clientName: label,
    collection,
    scope: z.enum(["milo.content.read", "milo.authority.read"]),
    record,
    decideUntil: instant,
    grantUntil: instant,
  })
  .strict();

export function projectRecordService(one: Scalar, now: () => number = Date.now) {
  return {
    async preview(owner: string, input: unknown, signal?: AbortSignal) {
      const parsed = selection.safeParse(input);
      if (!parsed.success || parsed.data.expectedOwnerId !== owner || signal?.aborted) return null;
      const { grantId, collection, key } = parsed.data;
      const result = candidate.safeParse(
        await one("SELECT pilot_bound.preview($1,$2,$3,$4)", [owner, grantId, collection, key]),
      );
      if (!result.success || signal?.aborted) return null;
      const view = result.data;
      const time = now(),
        until = Date.parse(view.grantUntil),
        deadline = Date.parse(view.decideUntil);
      const required =
        collection === "authorityOpportunities" ? "milo.authority.read" : "milo.content.read";
      if (
        view.grantId !== grantId ||
        view.collection !== collection ||
        view.record.id !== key ||
        view.record.projectId !== view.projectId ||
        view.scope !== required ||
        (collection !== "content" && view.record.markdown !== undefined) ||
        !Number.isFinite(time) ||
        deadline <= time ||
        deadline > time + 600000 ||
        until > time + 86400000 ||
        deadline > until
      )
        return null;
      return view;
    },
    async decide(owner: string, input: unknown, signal?: AbortSignal) {
      const parsed = decision.safeParse(input);
      if (!parsed.success || parsed.data.expectedOwnerId !== owner || signal?.aborted) return null;
      const { grantId, ticket, action } = parsed.data;
      const accepted =
        action === "withdraw"
          ? await one("SELECT pilot_bound.withdraw($1,$2,$3)", [owner, grantId, ticket])
          : await one("SELECT pilot_bound.decide($1,$2,$3,$4)", [
              owner,
              grantId,
              ticket,
              action === "share",
            ]);
      return accepted === true && !signal?.aborted ? parsed.data : null;
    },
    async revoke(owner: string, input: unknown, signal?: AbortSignal) {
      const parsed = target.safeParse(input);
      if (!parsed.success || parsed.data.expectedOwnerId !== owner || signal?.aborted) return null;
      const ok = await one("SELECT pilot_bound.revoke($1,$2)", [owner, parsed.data.grantId]);
      return ok === true && !signal?.aborted ? parsed.data : null;
    },
  };
}
