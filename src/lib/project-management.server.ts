import { z } from "zod";
import { clientId, keyId, reviewedScopes } from "./mcp-reviewed.server";
import type { Scalar } from "./project-access.server";
import { projectRecordService } from "./project-record.server";

const uuid = z
  .string()
  .uuid()
  .refine((value) => value === value.toLowerCase());
const label = z
  .string()
  .min(1)
  .max(200)
  .refine((value) => value === value.trim() && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value));
const instant = z
  .string()
  .datetime({ offset: true })
  .refine((value) => Number.isFinite(Date.parse(value)));
const scope = z
  .string()
  .refine((value) => value.length <= 128 && reviewedScopes.safeParse(value.split(" ")).success);

const connectionsQuery = z
  .object({
    expectedOwnerId: uuid,
    after: uuid.nullable(),
    limit: z.number().int().min(1).max(50),
  })
  .strict();
const ticketsQuery = connectionsQuery.extend({ grantId: uuid });
const target = z.object({ expectedOwnerId: uuid, grantId: uuid }).strict();
const withdraw = target.extend({ ticket: uuid, action: z.literal("withdraw") });
const decision = z.discriminatedUnion("action", [
  target.extend({ action: z.literal("revoke") }),
  withdraw,
]);

// Open decisions can be expired or suspended. They remain visible for removal
// and are never proof that an app has a usable token or current read permission.
const connection = z
  .object({
    grantId: uuid,
    projectId: keyId,
    name: label,
    clientId,
    clientName: label,
    scope,
    grantUntil: instant,
  })
  .strict();
const ticket = z
  .object({
    ticket: uuid,
    collection: z.enum(["content", "opportunities", "authorityOpportunities"]),
    key: keyId,
    decideUntil: instant,
    approved: z.boolean(),
  })
  .strict();
const envelope = z
  .object({ ownerId: uuid, after: uuid.nullable(), next: uuid.nullable() })
  .strict();
const connectionsPage = envelope.extend({ connections: z.array(connection).max(50) });
const ticketsPage = envelope.extend({ grantId: uuid, tickets: z.array(ticket).max(50) });

export type ProjectConnectionsQuery = z.infer<typeof connectionsQuery>;
export type ProjectTicketsQuery = z.infer<typeof ticketsQuery>;
export type ProjectManagementDecision = z.infer<typeof decision>;
export type ProjectConnection = z.infer<typeof connection>;
export type ProjectTicket = z.infer<typeof ticket>;
type OwnerPage<T> = Omit<T, "ownerId"> & { expectedOwnerId: string };
export type ProjectConnectionsPage = OwnerPage<z.infer<typeof connectionsPage>>;
export type ProjectTicketsPage = OwnerPage<z.infer<typeof ticketsPage>>;

// Canonical UUIDs sort in the database's byte order. A continuation must
// point to the last displayed item of a full, strictly ascending page.
function matchesPage(
  query: ProjectConnectionsQuery,
  page: z.infer<typeof envelope>,
  ids: string[],
) {
  return (
    page.ownerId === query.expectedOwnerId &&
    page.after === query.after &&
    ids.length <= query.limit &&
    ids.every((id, i) => id > (i === 0 ? (query.after ?? "") : ids[i - 1])) &&
    (page.next === null || (ids.length === query.limit && page.next === ids.at(-1)))
  );
}

async function guarded<T>(
  signal: AbortSignal | undefined,
  call: () => Promise<T | null>,
): Promise<T | null> {
  if (signal?.aborted) return null;
  try {
    const result = await call();
    return signal?.aborted ? null : result;
  } catch {
    // Includes lock conflicts and indeterminate commits. Never retry a write
    // or expose a database exception to the owner screen.
    return null;
  }
}

/** Isolated owner adapter. The caller must supply owner independently from
 * a verified session. The form's expectedOwnerId is only a stale-page check. */
export function projectManagementService(one: Scalar) {
  const records = projectRecordService(one);
  return {
    connections(owner: string, input: unknown, signal?: AbortSignal) {
      return guarded<ProjectConnectionsPage>(signal, async () => {
        const query = connectionsQuery.safeParse(input);
        if (!query.success || query.data.expectedOwnerId !== owner) return null;
        const { after, limit } = query.data;
        const page = connectionsPage.safeParse(
          await one("SELECT pilot_bound.connections($1,$2,$3)", [owner, after, limit]),
        );
        if (
          !page.success ||
          !matchesPage(
            query.data,
            page.data,
            page.data.connections.map((row) => row.grantId),
          )
        )
          return null;
        const { ownerId, ...rest } = page.data;
        return { expectedOwnerId: ownerId, ...rest };
      });
    },
    tickets(owner: string, input: unknown, signal?: AbortSignal) {
      return guarded<ProjectTicketsPage>(signal, async () => {
        const query = ticketsQuery.safeParse(input);
        if (!query.success || query.data.expectedOwnerId !== owner) return null;
        const { grantId, after, limit } = query.data;
        const page = ticketsPage.safeParse(
          await one("SELECT pilot_bound.tickets($1,$2,$3,$4)", [owner, grantId, after, limit]),
        );
        if (
          !page.success ||
          page.data.grantId !== grantId ||
          !matchesPage(
            query.data,
            page.data,
            page.data.tickets.map((row) => row.ticket),
          )
        )
          return null;
        const { ownerId, ...rest } = page.data;
        const identities = new Set(rest.tickets.map((row) => row.collection + "/" + row.key));
        if (identities.size !== rest.tickets.length) return null;
        return { expectedOwnerId: ownerId, ...rest };
      });
    },
    decide(owner: string, input: unknown, signal?: AbortSignal) {
      return guarded<ProjectManagementDecision>(signal, async () => {
        const parsed = decision.safeParse(input);
        if (!parsed.success || parsed.data.expectedOwnerId !== owner) return null;
        const cmd = parsed.data;
        if (cmd.action === "withdraw") {
          const receipt = withdraw.safeParse(await records.decide(owner, { ...cmd }, signal));
          if (
            !receipt.success ||
            receipt.data.expectedOwnerId !== owner ||
            receipt.data.grantId !== cmd.grantId ||
            receipt.data.ticket !== cmd.ticket
          )
            return null;
        } else {
          const receipt = target.safeParse(
            await records.revoke(owner, { expectedOwnerId: owner, grantId: cmd.grantId }, signal),
          );
          if (
            !receipt.success ||
            receipt.data.expectedOwnerId !== owner ||
            receipt.data.grantId !== cmd.grantId
          )
            return null;
        }
        return cmd;
      });
    },
  };
}
