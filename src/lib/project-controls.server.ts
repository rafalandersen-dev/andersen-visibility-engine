import { projectRpc } from "./project-rpc.server";
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import type { Database } from "@/integrations/supabase/types";
import { RATE_BUCKETS, type RateLimitDeps } from "./oauth.server";
import { TOOL_SCOPES } from "./mcp.server";
import type { ProjectAudit } from "./project-access.server";
import type { ProjectEndpointEvent } from "./project-endpoint.server";
import type { ownerOperation } from "./project-owner.server";

type OwnerEvent = Parameters<Parameters<typeof ownerOperation>[2]["audit"]>[0];
const windows = new Map<string, number>(
  [RATE_BUCKETS.tokenIp, RATE_BUCKETS.tokenClient, RATE_BUCKETS.mcpAnon, RATE_BUCKETS.mcpToken].map(
    (b) => [b.bucket, b.windowSec * 1000],
  ),
);
const event = z.union([
  z
    .object({
      method: z.enum(["tools/call", "tools/list", "other"]),
      tool: z
        .string()
        .refine((name) => Object.hasOwn(TOOL_SCOPES, name))
        .nullable(),
      outcome: z.enum(["success", "denied", "limited", "unavailable"]),
    })
    .strict()
    .refine((e) => e.method === "tools/call" || e.tool === null),
  z
    .object({
      operation: z.enum(["authorization", "token"]),
      outcome: z.enum(["denied", "limited", "unavailable", "accepted"]),
    })
    .strict(),
  z
    .object({
      action: z.enum([
        "prepare",
        "finish",
        "preview",
        "record",
        "connections",
        "tickets",
        "manage",
      ]),
      result: z.enum(["confirmed", "unconfirmed"]),
    })
    .strict(),
]);

// Use the existing atomic counter with a separate bucket namespace and no
// opportunistic cleanup. Digests come from checkRateLimit. Never store a raw
// source, bearer or grant. A counter acknowledgement is mandatory.
export function projectControls(
  client: Pick<SupabaseClient<Database>, "from" | "rpc">,
  signal: AbortSignal,
) {
  const bump: RateLimitDeps["bump"] = async (bucket, key, start) => {
    try {
      const size = windows.get(bucket);
      const time = Date.parse(start);
      if (
        !size ||
        typeof key !== "string" ||
        !/^[a-f0-9]{64}$/.test(key) ||
        !Number.isSafeInteger(time) ||
        time % size !== 0 ||
        new Date(time).toISOString() !== start ||
        signal.aborted
      )
        throw Error();
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(9000)]);
      const result = await client
        .rpc("bump_rate_limit", {
          p_bucket: "project_" + bucket,
          p_key: key,
          p_window_start: start,
        })
        .abortSignal(deadline)
        .retry(false);
      if (
        deadline.aborted ||
        result.status !== 200 ||
        result.error !== null ||
        typeof result.data !== "number" ||
        !Number.isSafeInteger(result.data) ||
        result.data < 1 ||
        result.data > 2147483647
      )
        throw Error();
      return result.data;
    } catch {
      throw Error("Project limit unavailable");
    }
  };

  // Record only fixed operation names and outcomes. Client cancellation can
  // follow a committed action, so allow its audit a separate bounded deadline.
  async function audit(input: ProjectAudit | ProjectEndpointEvent | OwnerEvent) {
    try {
      const detail = event.parse(input);
      const category =
        "method" in detail
          ? "project_mcp"
          : "operation" in detail
            ? "project_oauth"
            : "project_owner";
      const deadline = AbortSignal.timeout(9000);
      const result = await client
        .from("oauth_audit_log")
        .insert({ event: category, detail })
        .abortSignal(deadline)
        .retry(false);
      if (deadline.aborted || result.status !== 201 || result.error !== null) throw Error();
    } catch {
      throw Error("Project audit unconfirmed");
    }
  }
  return { bump, audit };
}

// The host derives this key independently from a trusted network boundary.
// Caller-supplied headers, account IDs and credentials are not admission keys.
export function projectRequestServices(
  client: Pick<SupabaseClient<Database>, "from" | "rpc">,
  signal: AbortSignal,
  sourceKey: string,
) {
  if (signal.aborted || typeof sourceKey !== "string" || !/^[!-~]{1,256}$/.test(sourceKey))
    return null;
  return { sourceKey, one: projectRpc(client, signal), ...projectControls(client, signal) };
}
