import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import type { Database } from "@/integrations/supabase/types";
import { OAUTH_BASE_URL, sha256Hex } from "./oauth.server";
import { clientId } from "./mcp-reviewed.server";
import type { Scalar } from "./project-access.server";
import { projectControls, projectRequestServices } from "./project-controls.server";
import {
  PROJECT_ISSUER_METADATA,
  PROJECT_METADATA,
  projectDiscovery,
} from "./project-discovery.server";
import { projectEndpoint } from "./project-endpoint.server";
import { projectCodeHash } from "./project-exchange.server";
import { handleProjectRequest } from "./project-request.server";
import {
  PROJECT_AUTHORIZATION_URL,
  PROJECT_RESOURCE_URL,
  PROJECT_TOKEN_URL,
} from "./project-resource";
import { projectRpc } from "./project-rpc.server";
import { createPrivateOwnerMiddleware } from "./project-owner-auth.server";
import { projectCallback } from "./project-authorization.server";

// Unmounted. All configuration is supplied by the deployment, never by an
// incoming header or form. The registry row and the URL are pinned separately.
const uuid = z.string().uuid();
const config = z
  .object({
    mode: z.enum(["active", "paused"]),
    ownerId: uuid,
    email: z.string().email().max(254),
    registrationId: uuid,
    clientId,
    callback: projectCallback.refine((s) => s.startsWith("https://")),
  })
  .strict();
type Policy = z.infer<typeof config>;
type Service = Pick<SupabaseClient<Database>, "from" | "rpc">;
const pending = z.object({ req: uuid, clientId }).strict();
const noStore = {
  "Cache-Control": "no-store",
  Pragma: "no-cache",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};
const disabled = () => new Response(null, { status: 404, headers: noStore });
const redirect = (location: string) =>
  new Response(null, { status: 303, headers: { ...noStore, Location: location } });
export const PRIVATE_REVIEW_URL = OAUTH_BASE_URL + "/app/project-access";

// This additional function exists only in the private model. A generic store
// cannot silently stand in for one constrained to a single owner and client.
// The DB also checks the binding in the transaction performing the operation.
async function admitted(db: Service, p: Policy, signal: AbortSignal, manage = false) {
  if (signal.aborted || (!manage && p.mode !== "active")) return false;
  try {
    const limit = AbortSignal.any([signal, AbortSignal.timeout(9000)]);
    const response = await (db as unknown as Pick<SupabaseClient, "rpc">)
      .rpc("pilot_project_trial", {
        p_owner: p.ownerId,
        p_registration: p.registrationId,
        p_client: p.clientId,
        p_callback: p.callback,
        p_email_tag: await sha256Hex(p.ownerId + ":" + p.email),
        p_manage: manage,
      })
      .abortSignal(limit)
      .retry(false);
    return (
      !limit.aborted && response.status === 200 && response.error === null && response.data === true
    );
  } catch {
    return false;
  }
}

// No caller-defined redirect and no fallback to account-wide endpoints.
// A fresh authorization only redirects to the local review with a request ID.
export async function privateConnector(
  request: Request,
  settings: unknown,
  db: Service,
  sourceKey: string,
) {
  const parsed = config.safeParse(settings);
  if (!parsed.success || parsed.data.mode !== "active" || request.signal.aborted) return disabled();
  const p = parsed.data;
  const services = projectRequestServices(db, request.signal, sourceKey);
  if (!services) return disabled();
  const { url, signal } = request;
  if (url === PROJECT_METADATA || url === PROJECT_ISSUER_METADATA) {
    const doc = projectDiscovery(request);
    if (doc.status !== 200) return doc;
    return (await admitted(db, p, signal)) ? doc : disabled();
  }
  let checked: Promise<boolean> | undefined;
  const one: Scalar = async (sql, params) => {
    if (!(await (checked ??= admitted(db, p, signal))) || signal.aborted)
      throw Error("Trial unavailable");
    const result = await services.one(sql, params);
    if (sql === "SELECT pilot_bound.resolve($1)" && result !== null) {
      const identity = z.object({ ownerId: z.literal(p.ownerId), clientId: z.literal(p.clientId) });
      if (!identity.safeParse(result).success) return null;
    }
    return result;
  };
  if (url === PROJECT_RESOURCE_URL) return handleProjectRequest(request, { ...services, one });
  const kind =
    url === PROJECT_TOKEN_URL
      ? "token"
      : url.startsWith(PROJECT_AUTHORIZATION_URL + "?")
        ? "authorization"
        : null;
  if (!kind) return disabled();
  const response = await projectEndpoint(kind, request, {
    ...services,
    one,
    requiredClient: { id: p.clientId, callback: p.callback },
  });
  if (kind === "token" || response.status !== 200) return response;
  const receipt = pending.safeParse(await response.json());
  if (!receipt.success || signal.aborted || receipt.data.clientId !== p.clientId) return disabled();
  return redirect(PRIVATE_REVIEW_URL + "?req=" + receipt.data.req);
}

// Permit only the exact completion produced by finishProjectRequest. Rebuild
// the query in its canonical order so extra and duplicate fields are rejected.
async function completion(destination: string, callback: string) {
  const final = new URL(destination);
  const target = new URL(callback);
  const state = final.searchParams.get("state");
  if (!state || !/^[!-~]{1,512}$/.test(state)) return null;
  const code = final.searchParams.get("code");
  if (code && (await projectCodeHash(code))) target.searchParams.set("code", code);
  else if (final.searchParams.get("error") === "access_denied")
    target.searchParams.set("error", "access_denied");
  else return null;
  target.searchParams.set("state", state);
  return target.href === destination ? redirect(target.href) : null;
}

// Construct for one owner request. A trusted server navigation adapter handles
// the no-store redirect. Only the decision receipt reaches the review component.
// A pause stops all new reads, including token exchange, while keeping listings
// and permission reductions available through the verified owner channel.
export function privateOwner(
  settings: unknown,
  db: Service,
  signal: AbortSignal,
  deliver?: (response: Response, signal: AbortSignal) => Promise<void>,
) {
  const parsed = config.safeParse(settings);
  if (!parsed.success || signal.aborted) return null;
  const p = parsed.data;
  const rpc = projectRpc(db, signal);
  let completed = false;
  const one: Scalar = async (sql, args) => {
    const manage = management.has(sql);
    if (
      args[0] !== p.ownerId ||
      (sql === "SELECT pilot_bound.prepare($1,$2,$3,$4,$5)" && args[2] !== p.clientId) ||
      !(await admitted(db, p, signal, manage)) ||
      signal.aborted
    )
      throw Error("Trial unavailable");
    const value = await rpc(sql, args);
    if (bound.has(sql) && value !== null) {
      if (
        !z
          .object({ clientId: z.literal(p.clientId), redirectUri: z.literal(p.callback) })
          .safeParse(value).success
      )
        throw Error("Trial binding unavailable");
    }
    return value;
  };
  return createPrivateOwnerMiddleware(
    {
      one,
      audit: projectControls(db, signal).audit,
      acceptingNewGrants: p.mode === "active",
      complete: deliver
        ? async (destination, current) => {
            if (completed || signal.aborted || current.aborted) throw Error("Review expired");
            completed = true;
            const response = await completion(destination, p.callback);
            if (!response || !(await admitted(db, p, signal)) || current.aborted || signal.aborted)
              throw Error("Callback unavailable");
            await deliver(response, current);
          }
        : undefined,
    },
    { ownerId: p.ownerId, email: p.email },
  );
}
const management = new Set([
  "SELECT pilot_bound.connections($1,$2,$3)",
  "SELECT pilot_bound.tickets($1,$2,$3,$4)",
  "SELECT pilot_bound.withdraw($1,$2,$3)",
  "SELECT pilot_bound.revoke($1,$2)",
]);
const bound = new Set([
  "SELECT pilot_bound.prepare($1,$2,$3,$4,$5)",
  "SELECT pilot_bound.review($1,$2,$3)",
  "SELECT pilot_bound.return_context($1,$2,$3)",
]);
