import { createMiddleware } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { OAUTH_BASE_URL } from "./oauth.server";
import { ownerOperation } from "./project-owner.server";

type Host = Pick<Parameters<typeof ownerOperation>[2], "one" | "audit" | "acceptingNewGrants"> & {
  /** Server-side handoff only. Never log the destination or serialize it to a component. */
  complete?: (destination: string, signal: AbortSignal) => Promise<void>;
};

const uuid = z.string().uuid();
const authenticated = z.literal("authenticated");
const configuredOwner = z.object({ ownerId: uuid, email: z.string().email().max(254) }).strict();
type PrivateOwner = z.infer<typeof configuredOwner>;
const confirmation = z
  .string()
  .datetime({ offset: true })
  .refine((value) => Number.isFinite(Date.parse(value)));
const account = z.object({
  id: uuid,
  email: z.string().email(),
  email_confirmed_at: confirmation,
  identities: z.array(z.unknown()),
  is_anonymous: z.literal(false).optional(),
  deleted_at: z.null().optional(),
  banned_until: confirmation.nullish(),
});
const verifiedIdentity = z.object({
  user_id: uuid,
  provider: z.string().trim().min(1),
  identity_data: z.object({ email: z.string().email(), email_verified: z.literal(true) }),
});

// A retained confirmation timestamp can survive an address change. Require a
// matching provider identity for the current email, never editable user metadata.
function confirmedAccount(raw: unknown, policy: PrivateOwner) {
  const result = account.safeParse(raw);
  if (!result.success) return false;
  const user = result.data;
  if (
    user.id !== policy.ownerId ||
    user.email !== policy.email ||
    Date.parse(user.email_confirmed_at) > Date.now() ||
    (user.banned_until && Date.parse(user.banned_until) > Date.now())
  )
    return false;
  return user.identities.some((value) => {
    const row = verifiedIdentity.safeParse(value);
    return (
      row.success &&
      row.data.user_id === policy.ownerId &&
      row.data.identity_data.email === policy.email
    );
  });
}

const identity = z.object({
  userId: uuid,
  claims: z.object({
    sub: uuid,
    email: z.unknown().optional(),
    email_verified: z.unknown().optional(),
    session_id: uuid,
    role: authenticated,
    aud: z.union([authenticated, z.tuple([authenticated])]),
    is_anonymous: z.literal(false),
    exp: z.number().int().positive(),
  }),
});

// Only inspect the context that requireSupabaseAuth supplies after getClaims.
// No credentials, identity or callback addresses are accepted from the form.
function session(context: unknown) {
  const parsed = identity.safeParse(context);
  if (!parsed.success) return null;
  const { userId, claims } = parsed.data;
  return claims.sub === userId && claims.exp > Date.now() / 1000 ? claims : null;
}

function allowedRequest(request: Request) {
  try {
    const url = new URL(request.url);
    return (
      request.method === "POST" &&
      request.signal.aborted === false &&
      url.origin === OAUTH_BASE_URL &&
      !url.username &&
      !url.password &&
      !url.hash &&
      !["owner", "ownerId", "userId", "expectedOwnerId", "returnTo"].some((name) =>
        url.searchParams.has(name),
      ) &&
      request.headers.get("origin") === OAUTH_BASE_URL &&
      (!request.headers.has("sec-fetch-site") ||
        request.headers.get("sec-fetch-site") === "same-origin")
    );
  } catch {
    return false;
  }
}

/** Unmounted function middleware. The host supplies the database and audit adapters.
 * The request-bound callable stays in server context and expires when next returns. */
export function createProjectOwnerMiddleware(host: Host) {
  return ownerMiddleware(host, "general");
}

/** Supply only a server-configured business identity. An invalid policy prevents construction. */
export function createPrivateOwnerMiddleware(
  host: Host,
  identity: { ownerId: string; email: string },
) {
  const policy = configuredOwner.safeParse(identity);
  if (!policy.success) throw new Error("Invalid private owner configuration");
  return ownerMiddleware(host, policy.data);
}

function ownerMiddleware(host: Host, policy: "general" | PrivateOwner) {
  return createMiddleware({ type: "function" })
    .middleware([requireSupabaseAuth])
    .server(async ({ context, next }) => {
      const request = getRequest();
      const verified = session(context);
      if (!verified || !allowedRequest(request)) throw new Error("Unauthorized");
      let open = true;
      const current = () => {
        const active = session(context);
        return (
          open &&
          allowedRequest(request) &&
          active?.sub === verified.sub &&
          active.session_id === verified.session_id &&
          (policy === "general" ||
            (active.sub === policy.ownerId &&
              active.email === policy.email &&
              (active.email_verified === undefined || active.email_verified === true)))
        );
      };
      // getClaims verifies a signed snapshot. For the private policy, use the
      // same request-scoped Supabase client to check the current account too.
      const confirmed = async () => {
        if (!current()) return false;
        if (policy === "general") return true;
        try {
          const { data, error } = await context.supabase.auth.getUser();
          return !error && current() && confirmedAccount(data.user, policy);
        } catch {
          return false;
        }
      };
      if (policy !== "general" && !(await confirmed())) throw new Error("Unauthorized");
      const projectOwner = async (operation: unknown, input: unknown) => {
        if (
          !current() ||
          !input ||
          typeof input !== "object" ||
          Array.isArray(input) ||
          !("expectedOwnerId" in input) ||
          input.expectedOwnerId !== verified.sub ||
          "owner" in input ||
          "ownerId" in input ||
          "userId" in input ||
          "returnTo" in input ||
          (policy !== "general" &&
            ("email" in input || "identity" in input || "claims" in input)) ||
          (operation === "finish" && typeof host.complete !== "function")
        )
          return null;
        const result = await ownerOperation(operation, input, {
          request,
          context,
          acceptingNewGrants: host.acceptingNewGrants,
          audit: host.audit,
          one: async (sql, params) => {
            if (!current()) throw new Error("Stale owner");
            return host.one(sql, params);
          },
        });
        if (!result || !current()) return null;
        if (!("returnTo" in result)) return operation === "finish" ? null : result;
        if (operation !== "finish" || !host.complete || !(await confirmed()) || !current())
          return null;
        try {
          await host.complete(result.returnTo, request.signal);
          return current() ? result.receipt : null;
        } catch {
          // A completion can already have committed. Never retry or expose its URL.
          return null;
        }
      };
      try {
        return await next({ context: { projectOwner } });
      } finally {
        open = false;
      }
    });
}
