import { z } from "zod";
import { PROJECT_RESOURCE_URL } from "./project-resource";
import { clientId, reviewedScopes } from "./mcp-reviewed.server";
import { projectConsentService, type Scalar } from "./project-access.server";
import { newProjectCode, projectCodeHash } from "./project-exchange.server";
import { validateRedirectUri } from "./oauth.server";

const uuid = z.string().uuid();
const audience = z.literal(PROJECT_RESOURCE_URL);
const state = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[!-~]+$/);
export const projectCallback = z
  .string()
  .min(1)
  .max(2048)
  .refine((raw) => {
    if (!validateRedirectUri(raw) || /[\\#\s\p{Cc}]/u.test(raw)) return false;
    const url = new URL(raw);
    if (url.username || url.password || url.href !== raw) return false;
    for (const name of ["code", "state", "error", "error_description", "iss"])
      if (url.searchParams.has(name)) return false;
    return true;
  });
const request = z
  .object({
    client_id: clientId,
    response_type: z.literal("code"),
    redirect_uri: projectCallback,
    scope: z
      .string()
      .max(128)
      .refine((s) => reviewedScopes.safeParse(s.split(" ")).success),
    code_challenge_method: z.literal("S256"),
    code_challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    state,
    resource: audience,
  })
  .strict();
const context = z
  .object({
    req: uuid,
    handle: uuid,
    clientId,
    redirectUri: projectCallback,
    resource: audience,
    state,
  })
  .strict();
const decision = z
  .object({
    expectedOwnerId: uuid,
    req: uuid,
    handle: uuid,
    reviewVersion: z.string().regex(/^[a-f0-9]{64}$/),
    decision: z.enum(["allow", "cancel"]),
  })
  .strict();

// Isolated server contract. No public registration, authorization route,
// browser session, cookie, request log or outbound redirect.
export async function beginProjectRequest(input: unknown, one: Scalar) {
  const parsed = request.safeParse(input);
  if (!parsed.success) return null;
  const p = parsed.data;
  try {
    const req = uuid.safeParse(
      await one("SELECT pilot_bound.request($1,$2,$3,$4,$5)", [
        p.client_id,
        p.redirect_uri,
        p.scope,
        p.code_challenge,
        p.state,
      ]),
    );
    return req.success ? { req: req.data, clientId: p.client_id } : null;
  } catch {
    return null;
  }
}

// The authenticated host supplies the owner independently. Only the receipt
// may go to the review component. The return target contains a one-use code
// and is reserved for the host's no-store redirect. Never log the result.
export async function finishProjectRequest(
  owner: string,
  input: unknown,
  one: Scalar,
  signal: AbortSignal,
) {
  const parsed = decision.safeParse(input);
  if (signal.aborted || !parsed.success || parsed.data.expectedOwnerId !== owner) return null;
  const cmd = parsed.data;
  try {
    const received = context.safeParse(
      await one("SELECT pilot_bound.return_context($1,$2,$3)", [owner, cmd.req, cmd.handle]),
    );
    if (
      signal.aborted ||
      !received.success ||
      received.data.req !== cmd.req ||
      received.data.handle !== cmd.handle
    )
      return null;
    const target = new URL(received.data.redirectUri);
    let code: string | undefined;
    const outcome = await projectConsentService(one).decide(
      owner,
      cmd,
      async () => {
        code = newProjectCode();
        const digest = await projectCodeHash(code);
        if (!digest) throw Error("No project code");
        return digest;
      },
      signal,
      received.data,
    );
    if (signal.aborted || !outcome || outcome.decision !== cmd.decision) return null;
    if (outcome.decision === "allow") {
      if (!code) return null;
      target.searchParams.set("code", code);
    } else target.searchParams.set("error", "access_denied");
    target.searchParams.set("state", received.data.state);
    return {
      receipt: cmd,
      returnTo: target.href,
      grantId: outcome.decision === "allow" ? outcome.grantId : null,
    };
  } catch {
    return null;
  }
}
