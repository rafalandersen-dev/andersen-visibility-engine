/**
 * Claude.ai OAuth connector — Phase 3 consent server functions (auth-gated).
 *
 * These run only for an authenticated Milo user (requireSupabaseAuth →
 * context.userId). The server-only oauth module is lazy-imported per handler.
 * Consent fns are gated by MCP_OAUTH_ENABLED; with the flag off they behave as
 * if no pending request exists (production-neutral). Plaintext authorization
 * codes are only ever in the returned redirect URL — never logged.
 *
 * The connected-apps fns (getConnectedAppsFn / revokeConnectedAppFn) are
 * deliberately NOT flag-gated: after a rollback users must still be able to
 * see and revoke grants made while the connector was enabled.
 */
import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { z } from "zod";

export interface ConsentView {
  ok: boolean;
  reason?: string;
  clientName?: string;
  reviewVersion?: string;
  scopes?: { scope: string; label: string; kind: "read" | "offline" | "write" | "propose" }[];
}

const ownerInput = z.object({ expectedOwnerId: z.string().uuid() }).strict();
const requestInput = ownerInput.extend({ req: z.string().uuid() });
const decisionInput = requestInput.extend({ reviewVersion: z.string().regex(/^[0-9a-f]{64}$/) });

export const getConsentRequestFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: unknown) => requestInput.parse(input))
  .handler(async ({ data, context }): Promise<ConsentView> => {
    if (context.userId !== data.expectedOwnerId) return { ok: false, reason: "not_found" };
    const { reviewPendingConsent } = await import("./oauth-consent.server");
    const c = await reviewPendingConsent(data.req, context.userId);
    if (!c.ok) return { ok: false, reason: c.reason };
    const oauth = await import("./oauth.server");
    return {
      ok: true,
      clientName: c.clientName,
      reviewVersion: c.reviewVersion,
      scopes: oauth.scopeConsentItems(c.normalized.scope),
    };
  });

export const approveOAuthConsentFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: unknown) => decisionInput.parse(input))
  .handler(
    async ({ data, context }): Promise<{ ok: boolean; redirectUrl?: string; reason?: string }> => {
      if (context.userId !== data.expectedOwnerId) return { ok: false, reason: "not_found" };
      const { reviewPendingConsent } = await import("./oauth-consent.server");
      const c = await reviewPendingConsent(data.req, context.userId);
      if (!c.ok) return { ok: false, reason: c.reason };
      if (data.reviewVersion !== c.reviewVersion) return { ok: false, reason: "request_changed" };
      const oauth = await import("./oauth.server");

      const res = await oauth.issueAuthorizationCode(data.req, context.userId, {
        loadRequest: async () => c.request,
        consumeRequest: oauth.consumeAuthorizationRequest,
        insertCode: oauth.insertAuthorizationCode,
        generateCode: () => oauth.randomToken(),
        hash: oauth.sha256Hex,
        nowMs: Date.now(),
      });
      if (!res.ok) return { ok: false, reason: res.reason };

      await oauth.insertConsent(context.userId, c.normalized.clientId, c.normalized.scope);
      await oauth.logOAuthEvent("consent_granted", {
        clientId: c.normalized.clientId,
        userId: context.userId,
      });
      return { ok: true, redirectUrl: res.redirectUrl };
    },
  );

/** One connected-app card (display-safe fields only — see ConnectedAppView). */
export type { ConnectedAppView } from "./oauth.server";

export const getConnectedAppsFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: unknown) => ownerInput.parse(input))
  .handler(async ({ context, data }) => {
    if (context.userId !== data.expectedOwnerId) throw new Error("owner_changed");
    const oauth = await import("./oauth.server");
    // Not flag-gated (see module docstring): grants stay visible after rollback.
    return { apps: await oauth.listGrantsForUser(context.userId) };
  });

export const revokeConnectedAppFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: unknown) =>
    ownerInput.extend({ clientId: z.string().min(1).max(300) }).parse(input),
  )
  .handler(async ({ data, context }): Promise<{ ok: true }> => {
    if (context.userId !== data.expectedOwnerId) throw new Error("owner_changed");
    const oauth = await import("./oauth.server");
    // Scoped to the caller's own grants; a client_id the user has no grants
    // for is a safe no-op (no cross-user reach, no existence leak).
    await oauth.revokeGrantsForUserClient(context.userId, data.clientId, new Date().toISOString());
    await oauth.logOAuthEvent("revoked", {
      clientId: data.clientId,
      userId: context.userId,
      detail: { source: "connected_apps", client_id: data.clientId },
    });
    return { ok: true };
  });

export const denyOAuthConsentFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: unknown) => decisionInput.parse(input))
  .handler(
    async ({ data, context }): Promise<{ ok: boolean; redirectUrl?: string; reason?: string }> => {
      if (context.userId !== data.expectedOwnerId) return { ok: false, reason: "not_found" };
      const { reviewPendingConsent } = await import("./oauth-consent.server");
      const c = await reviewPendingConsent(data.req, context.userId);
      if (!c.ok) return { ok: false, reason: c.reason };
      if (data.reviewVersion !== c.reviewVersion) return { ok: false, reason: "request_changed" };
      const oauth = await import("./oauth.server");

      // Consume the request so it can never be approved after a denial.
      try {
        await oauth.consumeAuthorizationRequest(data.req);
      } catch (error) {
        if (error instanceof oauth.OAuthClaimError) return { ok: false, reason: error.reason };
        throw error;
      }
      await oauth.logOAuthEvent("consent_denied", {
        clientId: c.normalized.clientId,
        userId: context.userId,
      });
      return {
        ok: true,
        redirectUrl: oauth.buildDenyRedirect(c.normalized.redirectUri, c.normalized.state),
      };
    },
  );
