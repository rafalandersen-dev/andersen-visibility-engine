import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";
import type { Scalar } from "./project-access.server";

// Internal service statements are exact lookup keys. Never forward SQL, take a
// procedure from a request, or expose a general-purpose query RPC.
const argumentsByOperation = {
  request: ["client", "redirect", "scope", "challenge", "state"],
  prepare: ["owner", "project", "client", "request", "until"],
  review: ["owner", "request", "handle"],
  return_context: ["owner", "request", "handle"],
  approve: ["owner", "project", "client", "request", "handle", "code_hash"],
  deny: ["owner", "handle"],
  exchange: [
    "client",
    "kind",
    "source_hash",
    "access_hash",
    "refresh_hash",
    "redirect",
    "challenge",
    "resource",
  ],
  resolve: ["access_hash"],
  project_read: ["owner", "project", "client", "grant", "access_hash", "tool", "content_id"],
  preview: ["owner", "grant", "collection", "key"],
  decide: ["owner", "grant", "ticket", "include"],
  withdraw: ["owner", "grant", "ticket"],
  revoke: ["owner", "grant"],
  connections: ["owner", "after", "limit"],
  tickets: ["owner", "grant", "after", "limit"],
} as const;

const operations = new Map<string, { method: string; keys: readonly string[] }>(
  Object.entries(argumentsByOperation).map(
    ([name, keys]) =>
      [
        `SELECT pilot_bound.${name}(${keys.map((_, i) => "$" + (i + 1)).join(",")})`,
        { method: "pilot_project_" + name, keys },
      ] as const,
  ),
);

function valid(key: string, value: unknown) {
  if (value === null)
    return ["after", "content_id", "redirect", "challenge", "state"].includes(key);
  if (key === "include") return typeof value === "boolean";
  if (key === "limit")
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= 50;
  return typeof value === "string";
}

// Supply the service client only after the host has verified the caller. The
// disposable schema is deliberately absent from production's generated types.
// One call is one transaction. Abort or transport failure leaves its outcome
// unknown, so never retry or switch to the account-wide connector.
export function projectRpc(
  client: Pick<SupabaseClient<Database>, "rpc">,
  signal: AbortSignal,
): Scalar {
  const service = client as unknown as Pick<SupabaseClient, "rpc">;
  return async (sql, params) => {
    try {
      const op = operations.get(sql);
      if (
        !op ||
        signal.aborted ||
        !Array.isArray(params) ||
        params.length !== op.keys.length ||
        !op.keys.every((key, i) => Object.hasOwn(params, i) && valid(key, params[i]))
      )
        throw Error();
      const args = Object.fromEntries(op.keys.map((key, i) => ["p_" + key, params[i]]));
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(9000)]);
      const result = await service.rpc(op.method, args).abortSignal(deadline).retry(false);
      if (
        deadline.aborted ||
        result.status !== 200 ||
        result.error !== null ||
        result.data === undefined
      )
        throw Error();
      return result.data;
    } catch {
      // Do not surface the provider response, SQL, arguments or credential hashes.
      throw Error("Project operation unavailable");
    }
  };
}
