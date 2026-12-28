/**
 * Isolated Request/Response fixture. No route, outbound fetch, live store or
 * legacy resolver. The synthetic request URL, access digest and SQL audience
 * all pin the dedicated project audience. No header can change its origin.
 */
import { PROJECT_CHALLENGE } from "./project-discovery.server";
import { z } from "zod";
import { clientId, keyId, reviewedScopes } from "./mcp-reviewed.server";
import { dispatchMcpPayload, McpRequestError, readMcpPayload } from "./mcp-transport.server";
import { checkRateLimit, RATE_BUCKETS, sha256Hex } from "./oauth.server";
import {
  dispatchProjectAccess,
  type ProjectAccessDeps,
  type ProjectAudit,
} from "./project-access.server";

import { PROJECT_RESOURCE_URL } from "./project-resource";
export { PROJECT_RESOURCE_URL };
export const PROJECT_ACCESS_PREFIX = "milo_project_at_";

/** Both the fixture issuer and reader must use this domain-separated digest.
 * A legacy lookup hashes the raw bearer, which must never match our stored row. */
export async function projectAccessHash(token: string): Promise<string | null> {
  if (
    typeof token !== "string" ||
    !token.startsWith(PROJECT_ACCESS_PREFIX) ||
    !/^[A-Za-z0-9_-]{43}$/.test(token.slice(PROJECT_ACCESS_PREFIX.length))
  )
    return null;
  return sha256Hex("milo:project:access:v1\0" + PROJECT_RESOURCE_URL + "\0" + token);
}

export interface ProjectRequestDeps extends ProjectAccessDeps {
  /** Optional network identifier supplied by a trusted host. Omitted fixtures
   * share one admission limit. Never take this value from a caller header. */
  sourceKey?: string;
}

const resolve = "SELECT pilot_bound.resolve($1)";
const projectRead = "SELECT pilot_bound.project_read($1,$2,$3,$4,$5,$6,$7)";
const binding = z
  .object({
    ownerId: z.string().uuid(),
    projectId: keyId,
    clientId,
    grantId: z.string().uuid(),
    scope: z
      .string()
      .max(128)
      .refine((s) => reviewedScopes.safeParse(s.split(" ")).success),
  })
  .strict();

const message = z
  .object({
    jsonrpc: z.literal("2.0"),
    id: z.union([z.number().int().safe(), z.string().min(1).max(128)]).optional(),
    method: z.enum([
      "initialize",
      "ping",
      "notifications/initialized",
      "notifications/cancelled",
      "tools/list",
      "tools/call",
    ]),
    params: z.record(z.unknown()).optional(),
  })
  .strict()
  .refine((m) => m.method.startsWith("notifications/") === (m.id === undefined));

function reply(status: number, body: unknown = null, headers: Record<string, string> = {}) {
  return new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: {
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...(body === null ? {} : { "Content-Type": "application/json" }),
      ...headers,
    },
  });
}

export async function handleProjectRequest(
  request: Request,
  deps: ProjectRequestDeps,
): Promise<Response> {
  const reject = async (
    status: number,
    outcome: ProjectAudit["outcome"] = "denied",
    headers?: Record<string, string>,
  ) => {
    try {
      await deps.audit({ method: "other", tool: null, outcome });
      return reply(status, null, headers);
    } catch {
      return reply(503);
    }
  };
  const unauthorized = () => reject(401, "denied", { "WWW-Authenticate": PROJECT_CHALLENGE });
  if (request.url !== PROJECT_RESOURCE_URL) return reject(404);
  if (request.method !== "POST") return reject(405, "denied", { Allow: "POST" });
  if (request.signal.aborted) return reject(408);
  try {
    // Separate admission from the per-message token budget in dispatchProjectAccess.
    const limit = await checkRateLimit(
      RATE_BUCKETS.mcpAnon,
      "project:" + (deps.sourceKey || "shared"),
      {
        bump: deps.bump,
        nowMs: (deps.now ?? Date.now)(),
        failureMode: "deny",
      },
    );
    if (!limit.allowed)
      return reject(429, "limited", {
        "Retry-After": String(limit.retryAfterSec),
      });
    const bearer = /^Bearer +([^\s,]+)$/i.exec(request.headers.get("authorization") ?? "");
    const hash = await projectAccessHash(bearer?.[1] ?? "");
    if (!hash) return unauthorized();
    const initial = binding.safeParse(await deps.one(resolve, [hash]));
    if (!initial.success) return unauthorized();
    if (request.signal.aborted) return reject(408);
    if (
      !/^application\/json(?:\s*;\s*charset\s*=\s*(?:"utf-8"|utf-8))?$/i.test(
        request.headers.get("content-type") ?? "",
      )
    )
      return reject(415);
    const payload = await readMcpPayload(request, { allowImageUpload: false });
    const messages = Array.isArray(payload) ? payload : [payload];
    if (!messages.every((entry) => message.safeParse(entry).success)) return reject(400);

    let auditFailed = false;
    const scoped: ProjectAccessDeps = {
      bump: deps.bump,
      now: deps.now,
      audit: async (event) => {
        try {
          await deps.audit(event);
        } catch {
          auditFailed = true;
          throw Error("Audit unavailable");
        }
      },
      one: async (sql, params) => {
        if (request.signal.aborted || auditFailed) throw Error("Request stopped");
        const first = initial.data;
        if (
          sql === projectRead &&
          params.length === 7 &&
          params[0] === first.ownerId &&
          params[1] === first.projectId &&
          params[2] === first.clientId &&
          params[3] === first.grantId &&
          params[4] === hash
        )
          return deps.one(sql, params);
        if (sql !== resolve || params.length !== 1 || params[0] !== hash) return null;
        // The pre-body lookup never authorizes a read. Resolve every message and
        // reject even a valid replacement grant under the original credential.
        const current = binding.safeParse(await deps.one(sql, params));
        if (!current.success) return null;
        const grant = current.data;
        return first.ownerId === grant.ownerId &&
          first.clientId === grant.clientId &&
          first.projectId === grant.projectId &&
          first.grantId === grant.grantId &&
          first.scope === grant.scope
          ? grant
          : null;
      },
    };
    const result = await dispatchMcpPayload(
      payload,
      async (entry) => {
        if (request.signal.aborted || auditFailed) return null;
        return dispatchProjectAccess(hash, entry, scoped);
      },
      async () => {
        /* dispatchProjectAccess already awaits one sanitized event per message. */
      },
    );
    if (auditFailed) return reply(503);
    if (request.signal.aborted) return reject(408);
    return result === null ? reply(202) : reply(200, result);
  } catch (error) {
    if (error instanceof McpRequestError) return reject(error.status);
    return reject(503, "unavailable");
  }
}
