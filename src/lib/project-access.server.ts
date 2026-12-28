/**
 * Isolated service adapter. No route, database client or production flag supplies
 * these dependencies. Only a trusted service can resolve a credential or decide
 * on behalf of an authenticated owner. The database rechecks inside every read.
 */
import { PROJECT_RESOURCE_URL } from "./project-resource";
import { z } from "zod";
import { handleMcpMessage, TOOL_SCOPES } from "./mcp.server";
import { clientId, keyId, reviewedScopes } from "./mcp-reviewed.server";
import {
  RATE_BUCKETS,
  checkRateLimit,
  sha256Hex,
  validateRedirectUri,
  type RateLimitDeps,
} from "./oauth.server";

export type Scalar = (sql: string, params: readonly unknown[]) => Promise<unknown>;
const uuid = z.string().uuid();
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const instant = z.string().datetime({ offset: true });
const title = z
  .string()
  .min(1)
  .max(200)
  .refine((v) => v.trim() === v && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(v));
const scope = z.string().refine((v) => reviewedScopes.safeParse(v.split(" ")).success);
const display = z
  .object({
    handle: uuid,
    projectId: keyId,
    name: title,
    clientId,
    scope,
    expiresAt: instant,
    reviewUntil: instant,
    clientName: title,
    resource: z.literal(PROJECT_RESOURCE_URL),
    redirectUri: z.string().refine(validateRedirectUri),
  })
  .strict();
const selection = z
  .object({ expectedOwnerId: uuid, projectId: keyId, clientId, req: uuid })
  .strict();
const decision = z
  .object({
    expectedOwnerId: uuid,
    req: uuid,
    handle: uuid,
    reviewVersion: digest,
    decision: z.enum(["allow", "cancel"]),
  })
  .strict();
const resolved = z
  .object({ ownerId: uuid, projectId: keyId, clientId, grantId: uuid, scope })
  .strict();

async function displayReview(raw: unknown, ownerId: string, req: string, now: number) {
  const view = display.safeParse(raw);
  if (!view.success || !Number.isFinite(now)) return null;
  const { clientName, resource, redirectUri, ...candidate } = view.data;
  if (
    Date.parse(candidate.reviewUntil) <= now ||
    Date.parse(candidate.expiresAt) < Date.parse(candidate.reviewUntil)
  )
    return null;
  const reviewVersion = await sha256Hex(
    JSON.stringify([ownerId, req, clientName, resource, redirectUri, candidate]),
  );
  return {
    candidate,
    clientName,
    reviewVersion,
    expectedOwnerId: ownerId,
    req,
  };
}

// Owner, expiry and code hash come from trusted services. They are never
// accepted from the connector, tool arguments, or the owner form.
export function projectConsentService(one: Scalar, now: () => number = Date.now) {
  return {
    async prepare(owner: string, input: unknown, deadline: string, signal?: AbortSignal) {
      const sel = selection.safeParse(input);
      if (
        signal?.aborted ||
        !sel.success ||
        sel.data.expectedOwnerId !== owner ||
        !instant.safeParse(deadline).success
      )
        return null;
      const { projectId, clientId, req } = sel.data;
      const raw = await one("SELECT pilot_bound.prepare($1,$2,$3,$4,$5)", [
        owner,
        projectId,
        clientId,
        req,
        deadline,
      ]);
      const view = await displayReview(raw, owner, req, now());
      return !signal?.aborted &&
        view?.candidate.projectId === projectId &&
        view.candidate.clientId === clientId &&
        Date.parse(view.candidate.expiresAt) === Date.parse(deadline)
        ? view
        : null;
    },
    async decide(
      owner: string,
      input: unknown,
      issueCodeHash: () => Promise<string>,
      signal?: AbortSignal,
      expectedCallback?: { clientId: string; redirectUri: string },
    ) {
      if (signal?.aborted) return null;
      const parsed = decision.safeParse(input);
      if (!parsed.success || parsed.data.expectedOwnerId !== owner) return null;
      const { req, handle, reviewVersion, decision: action } = parsed.data;
      const raw = await one("SELECT pilot_bound.review($1,$2,$3)", [owner, req, handle]);
      if (expectedCallback) {
        const snapshot = display.safeParse(raw);
        if (
          !snapshot.success ||
          snapshot.data.clientId !== expectedCallback.clientId ||
          snapshot.data.redirectUri !== expectedCallback.redirectUri
        )
          return null;
      }
      const view = await displayReview(raw, owner, req, now());
      if (
        signal?.aborted ||
        !view ||
        view.candidate.handle !== handle ||
        view.reviewVersion !== reviewVersion
      )
        return null;
      if (action === "cancel") {
        return (await one("SELECT pilot_bound.deny($1,$2)", [owner, handle])) === true
          ? { decision: "cancel" as const }
          : null;
      }
      const code = digest.safeParse(await issueCodeHash());
      if (signal?.aborted || !code.success) return null;
      const grant = uuid.safeParse(
        await one("SELECT pilot_bound.approve($1,$2,$3,$4,$5,$6)", [
          owner,
          view.candidate.projectId,
          view.candidate.clientId,
          req,
          handle,
          code.data,
        ]),
      );
      return grant.success ? { decision: "allow" as const, grantId: grant.data } : null;
    },
  };
}

// Only this receipt can be sent to the review screen. Never echo a submitted
// decision as successful without a matching, committed server result.
export async function confirmProjectDecision(
  one: Scalar,
  authenticatedOwner: string,
  input: unknown,
  issueCodeHash: () => Promise<string>,
  signal: AbortSignal,
) {
  const cmd = decision.safeParse(input);
  if (!cmd.success || signal.aborted || authenticatedOwner !== cmd.data.expectedOwnerId)
    return null;
  const outcome = await projectConsentService(one).decide(
    authenticatedOwner,
    cmd.data,
    issueCodeHash,
    signal,
  );
  return !signal.aborted && outcome?.decision === cmd.data.decision ? cmd.data : null;
}

type Message = Parameters<typeof handleMcpMessage>[1];
export type ProjectAudit = {
  method: "tools/call" | "tools/list" | "other";
  tool: string | null;
  outcome: "success" | "denied" | "limited" | "unavailable";
};
export type ProjectAccessDeps = {
  one: Scalar;
  bump: RateLimitDeps["bump"];
  audit: (event: ProjectAudit) => Promise<void>;
  now?: () => number;
};

// One invocation per parsed MCP message, even inside a batch. There is no
// unbound token fallback here. Use only with a dedicated credential channel.
export async function dispatchProjectAccess(
  accessHash: string,
  msg: Message,
  deps: ProjectAccessDeps,
) {
  const method = msg.method === "tools/list" || msg.method === "tools/call" ? msg.method : "other";
  const name = msg.params?.name;
  const tool =
    method === "tools/call" && typeof name === "string" && Object.hasOwn(TOOL_SCOPES, name)
      ? name
      : null;
  const event: ProjectAudit = { method, tool, outcome: "denied" };
  const fail = (code = -32002) => ({
    jsonrpc: "2.0",
    id: msg.id ?? null,
    error: { code, message: "Project access unavailable." },
  });
  let response: object | null = fail();
  try {
    if (digest.safeParse(accessHash).success) {
      const limit = await checkRateLimit(RATE_BUCKETS.mcpToken, accessHash, {
        bump: deps.bump,
        nowMs: (deps.now ?? Date.now)(),
        failureMode: "deny",
      });
      if (!limit.allowed) {
        event.outcome = "limited";
        response = fail(-32003);
      } else {
        const grant = resolved.safeParse(
          await deps.one("SELECT pilot_bound.resolve($1)", [accessHash]),
        );
        if (grant.success) {
          const { ownerId, clientId, projectId, grantId, scope } = grant.data;
          response = await handleMcpMessage(
            {
              userId: ownerId,
              clientId,
              projectId,
              projectGrantId: grantId,
              scopes: scope.split(" "),
              writeEnabled: false,
            },
            msg,
            {
              readProjectGrant: async (read) => {
                if (
                  read.ownerId !== ownerId ||
                  read.clientId !== clientId ||
                  read.projectId !== projectId ||
                  read.grantId !== grantId ||
                  !scope.split(" ").includes(read.scope)
                )
                  return null;
                return deps.one("SELECT pilot_bound.project_read($1,$2,$3,$4,$5,$6,$7)", [
                  ownerId,
                  projectId,
                  clientId,
                  grantId,
                  accessHash,
                  read.tool,
                  read.contentId ?? null,
                ]);
              },
            },
          );
          if (response === null || !("error" in response)) event.outcome = "success";
        }
      }
    }
  } catch {
    event.outcome = "unavailable";
    response = fail();
  }
  try {
    await deps.audit(event);
  } catch {
    return fail();
  }
  return response;
}
