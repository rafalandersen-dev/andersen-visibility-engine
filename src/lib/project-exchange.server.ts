/**
 * Isolated service adapter for synthetic credentials. No HTTP route or live store.
 * Only the trusted, private exchange transaction can resolve the source owner,
 * match the registered client, claim the code or rotate a refresh family.
 */
import { z } from "zod";
import { clientId, reviewedScopes } from "./mcp-reviewed.server";
import {
  ACCESS_TOKEN_TTL_MS,
  pkceChallengeS256,
  randomToken,
  sha256Hex,
  validateRedirectUri,
} from "./oauth.server";
import type { Scalar } from "./project-access.server";
import {
  PROJECT_ACCESS_PREFIX,
  PROJECT_RESOURCE_URL,
  projectAccessHash,
} from "./project-request.server";

export const PROJECT_CODE_PREFIX = "milo_project_code_";
export const PROJECT_REFRESH_PREFIX = "milo_project_rt_";

export function newProjectCode() {
  return randomToken(PROJECT_CODE_PREFIX);
}

async function digest(kind: "code" | "refresh", value: string): Promise<string | null> {
  const prefix = kind === "code" ? PROJECT_CODE_PREFIX : PROJECT_REFRESH_PREFIX;
  if (
    typeof value !== "string" ||
    !value.startsWith(prefix) ||
    !/^[A-Za-z0-9_-]{43}$/.test(value.slice(prefix.length))
  )
    return null;
  return sha256Hex(`milo:project:${kind}:v1\0${PROJECT_RESOURCE_URL}\0${value}`);
}
export const projectCodeHash = (code: string) => digest("code", code);
export const projectRefreshHash = (refresh: string) => digest("refresh", refresh);

const client = z
  .object({
    client_id: clientId,
    resource: z.literal(PROJECT_RESOURCE_URL),
  })
  .strict();
const request = z.discriminatedUnion("grant_type", [
  client.extend({
    grant_type: z.literal("authorization_code"),
    code: z.string().max(128),
    code_verifier: z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/),
    redirect_uri: z
      .string()
      .max(2048)
      .refine((uri) => {
        if (!validateRedirectUri(uri) || /[\s\\#\p{Cc}]/u.test(uri)) return false;
        const parsed = new URL(uri);
        return !parsed.username && !parsed.password;
      }),
  }),
  client.extend({
    grant_type: z.literal("refresh_token"),
    refresh_token: z.string().max(128),
  }),
]);
export type ProjectExchangeInput = z.infer<typeof request>;
const receipt = z
  .object({
    scope: z
      .string()
      .max(128)
      .refine((value) => reviewedScopes.safeParse(value.split(" ")).success),
    expiresAt: z.string().datetime({ offset: true }),
  })
  .strict();

export type ProjectExchangeResult =
  | {
      status: 200;
      body: {
        access_token: string;
        token_type: "Bearer";
        expires_in: number;
        scope: string;
        refresh_token?: string;
      };
    }
  | { status: 400; body: { error: "invalid_grant" | "invalid_request" } }
  | { status: 503; body: { error: "temporarily_unavailable" } };

const unavailable = (): ProjectExchangeResult => ({
  status: 503,
  body: { error: "temporarily_unavailable" },
});

/** One call, no automatic retry. A denied replay can commit a family revocation.
 * Return plaintext to the caller only on a confirmed, usable receipt. */
export async function exchangeProjectToken(
  input: unknown,
  one: Scalar,
  now: () => number = Date.now,
): Promise<ProjectExchangeResult> {
  try {
    const parsed = request.safeParse(input);
    if (!parsed.success) return { status: 400, body: { error: "invalid_request" } };
    const value = parsed.data;
    const source =
      value.grant_type === "authorization_code"
        ? await projectCodeHash(value.code)
        : await projectRefreshHash(value.refresh_token);
    if (!source) return { status: 400, body: { error: "invalid_grant" } };
    const access = randomToken(PROJECT_ACCESS_PREFIX);
    const refresh = randomToken(PROJECT_REFRESH_PREFIX);
    const [accessHash, refreshHash, challenge] = await Promise.all([
      projectAccessHash(access),
      projectRefreshHash(refresh),
      value.grant_type === "authorization_code" ? pkceChallengeS256(value.code_verifier) : null,
    ]);
    if (!accessHash || !refreshHash || refreshHash === source) return unavailable();

    // A fresh refresh digest is supplied on both paths. The transaction ignores it
    // for an online-only code. No caller-supplied owner, project, scope or expiry.
    const raw = await one("SELECT pilot_bound.exchange($1,$2,$3,$4,$5,$6,$7,$8)", [
      value.client_id,
      value.grant_type,
      source,
      accessHash,
      refreshHash,
      value.grant_type === "authorization_code" ? value.redirect_uri : null,
      challenge,
      PROJECT_RESOURCE_URL,
    ]);
    if (raw === null) return { status: 400, body: { error: "invalid_grant" } };
    const confirmed = receipt.safeParse(raw);
    if (!confirmed.success) return unavailable();
    const { scope, expiresAt } = confirmed.data;
    const remaining = Date.parse(expiresAt) - now();
    if (!Number.isFinite(remaining) || remaining < 1000 || remaining > ACCESS_TOKEN_TTL_MS)
      return unavailable();
    const offline = scope.split(" ").includes("offline_access");
    if (value.grant_type === "refresh_token" && !offline) return unavailable();
    return {
      status: 200,
      body: {
        access_token: access,
        token_type: "Bearer",
        scope,
        expires_in: Math.floor(remaining / 1000),
        ...(offline ? { refresh_token: refresh } : {}),
      },
    };
  } catch {
    // Includes uncertain commits. Never log inputs, database errors or token material.
    return unavailable();
  }
}
