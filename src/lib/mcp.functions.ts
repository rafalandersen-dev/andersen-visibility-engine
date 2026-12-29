/**
 * Claude Connector (MCP) v1 — auth-gated server functions for the token UI.
 * The server-only mcp module is lazy-imported per handler so its service-role
 * code never enters the client bundle. Plaintext tokens are returned ONCE (on
 * create) and never again.
 */
import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { z } from "zod";

export interface McpTokenMeta {
  id: string;
  label: string | null;
  createdAt: string;
  lastUsedAt: string | null;
}

export interface McpStatus {
  endpoint: string;
  toolNames: string[];
  tokens: McpTokenMeta[];
  /** Whether the OAuth connector surfaces are enabled on THIS deployment (server-only flag read at call time). */
  oauthEnabled: boolean;
}

const owner = z.object({ expectedOwnerId: z.string().uuid() });
function verifyOwner(
  context: { userId: string; claims: { sub?: string; is_anonymous?: boolean } },
  expected: string,
) {
  if (
    context.claims?.is_anonymous ||
    !expected ||
    context.userId !== expected ||
    context.claims?.sub !== expected
  )
    throw new Error("mcp_account_changed");
}

export const getMcpStatusFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: unknown) => owner.parse(input))
  .handler(async ({ context, data }): Promise<McpStatus> => {
    verifyOwner(context, data.expectedOwnerId);
    const { listTokens, mcpToolNames } = await import("./mcp.server");
    const { isOAuthEnabled } = await import("./oauth.server");
    const tokens = await listTokens(context.userId);
    return {
      endpoint: "https://milogrowth.com/api/mcp",
      toolNames: mcpToolNames(),
      tokens,
      oauthEnabled: isOAuthEnabled(),
    };
  });

export const createMcpTokenFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: unknown) =>
    owner.extend({ label: z.string().max(80).optional() }).parse(input),
  )
  .handler(async ({ data, context }): Promise<{ id: string; token: string }> => {
    verifyOwner(context, data.expectedOwnerId);
    const { createToken } = await import("./mcp.server");
    const { token, meta } = await createToken(context.userId, (data.label ?? "").trim());
    return { id: meta.id, token };
  });

export const revokeMcpTokenFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: unknown) => owner.extend({ id: z.string().uuid() }).parse(input))
  .handler(async ({ data, context }): Promise<{ success: boolean }> => {
    verifyOwner(context, data.expectedOwnerId);
    const { revokeToken } = await import("./mcp.server");
    await revokeToken(context.userId, data.id);
    return { success: true };
  });
