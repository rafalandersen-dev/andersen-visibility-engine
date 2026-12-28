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
const identity = z.object({
  userId: uuid,
  claims: z.object({
    sub: uuid,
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
          active.session_id === verified.session_id
        );
      };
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
        if (operation !== "finish" || !host.complete) return null;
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
