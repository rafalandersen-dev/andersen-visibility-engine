import { clientId } from "./mcp-reviewed.server";
import { checkRateLimit, RATE_BUCKETS, type RateLimitDeps } from "./oauth.server";
import type { Scalar } from "./project-access.server";
import { beginProjectRequest } from "./project-authorization.server";
import { exchangeProjectToken } from "./project-exchange.server";
import { PROJECT_AUTHORIZATION_URL, PROJECT_TOKEN_URL } from "./project-resource";
export { PROJECT_AUTHORIZATION_URL, PROJECT_TOKEN_URL };
const MAX_BYTES = 20000;
type Kind = "authorization" | "token";
export type ProjectEndpointEvent = {
  operation: Kind;
  outcome: "denied" | "limited" | "unavailable" | "accepted";
};
export type ProjectEndpointDeps = {
  one: Scalar;
  bump: RateLimitDeps["bump"];
  audit: (event: ProjectEndpointEvent) => Promise<void>;
  // Trusted host supplies the admission key. Never accept a client header.
  sourceKey: string;
  // A private host accepts only the client it configured, even if the registry is shared.
  requiredClient?: { id: string; callback: string };
  now?: () => number;
};

function answer(status: number, data: unknown, retry?: number) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      Pragma: "no-cache",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      ...(retry ? { "Retry-After": String(retry) } : {}),
    },
  });
}
const unavailable = () => answer(503, { error: "temporarily_unavailable" });

async function form(req: Request) {
  const header = req.headers.get("content-length");
  if (header !== null && (!/^\d{1,8}$/.test(header) || Number(header) > MAX_BYTES)) return null;
  const reader = req.body?.getReader();
  if (!reader) return null;
  const bytes = new Uint8Array(MAX_BYTES);
  let size = 0,
    stopped = false;
  const cancel = () => {
    stopped = true;
    void reader.cancel().catch(() => {});
  };
  const timer = setTimeout(cancel, 10000);
  req.signal.addEventListener("abort", cancel, { once: true });
  try {
    for (let i = 0; i < 4096; i++) {
      if (stopped || req.signal.aborted) return null;
      const chunk = await reader.read();
      if (stopped || req.signal.aborted) return null;
      if (chunk.done) {
        if (!size || (header !== null && Number(header) !== size)) return null;
        return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size));
      }
      if (size + chunk.value.byteLength > MAX_BYTES) return null;
      bytes.set(chunk.value, size);
      size += chunk.value.byteLength;
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    req.signal.removeEventListener("abort", cancel);
    cancel();
  }
}
function parse(raw: string) {
  if (!raw || /%(?![a-fA-F0-9]{2})/.test(raw)) return null;
  const fields = new URLSearchParams(raw);
  const seen = new Set<string>();
  for (const [key, value] of fields) {
    if (!/^[a-z_]+$/.test(key) || seen.has(key) || value.includes("\uFFFD")) return null;
    seen.add(key);
  }
  if (!clientId.safeParse(fields.get("client_id")).success) return null;
  return Object.fromEntries(fields.entries());
}

// Synthetic Request adapter only. The authorization result is an internal
// pending-request reference, never a successful grant or a provider redirect.
export async function projectEndpoint(kind: Kind, req: Request, deps: ProjectEndpointDeps) {
  const done = async (status: number, body: unknown, retry?: number) => {
    try {
      const outcome =
        status === 200
          ? "accepted"
          : status === 429
            ? "limited"
            : status >= 500
              ? "unavailable"
              : "denied";
      await deps.audit({ operation: kind, outcome });
      return req.signal.aborted ? unavailable() : answer(status, body, retry);
    } catch {
      return unavailable();
    }
  };
  const fail = (status = 400) => done(status, { error: "invalid_request" });
  try {
    if (kind !== "token" && kind !== "authorization") return unavailable();
    const token = kind === "token";
    const url = token ? PROJECT_TOKEN_URL : PROJECT_AUTHORIZATION_URL;
    if (token ? req.url !== url : !req.url.startsWith(url + "?") || req.url.includes("#"))
      return fail(404);
    if (req.method !== (token ? "POST" : "GET")) return fail(405);
    if (
      req.signal.aborted ||
      req.headers.has("authorization") ||
      req.headers.has("content-encoding")
    )
      return fail();
    if (!deps.sourceKey?.trim() || deps.sourceKey.length > 256)
      return done(503, { error: "temporarily_unavailable" });
    const limits = {
      bump: deps.bump,
      nowMs: (deps.now ?? Date.now)(),
      failureMode: "deny" as const,
    };
    const group = "project:" + kind + ":";
    const ip = await checkRateLimit(RATE_BUCKETS.tokenIp, group + deps.sourceKey, limits);
    if (!ip.allowed) return done(429, { error: "slow_down" }, ip.retryAfterSec);
    if (req.signal.aborted) return fail();
    if (
      token &&
      !/^application\/x-www-form-urlencoded(?:\s*;\s*charset\s*=\s*(?:"utf-8"|utf-8))?$/i.test(
        req.headers.get("content-type") ?? "",
      )
    )
      return fail(415);
    const raw = token ? await form(req) : req.url.slice(url.length + 1);
    if (!raw || raw.length > MAX_BYTES || req.signal.aborted) return fail();
    const params = parse(raw);
    if (!params) return fail();
    const expected = deps.requiredClient;
    if (
      expected &&
      (params.client_id !== expected.id ||
        (!(token && params.grant_type === "refresh_token") &&
          params.redirect_uri !== expected.callback))
    )
      return fail();
    const client = await checkRateLimit(RATE_BUCKETS.tokenClient, group + params.client_id, limits);
    if (!client.allowed) return done(429, { error: "slow_down" }, client.retryAfterSec);
    if (req.signal.aborted) return fail();
    const one: Scalar = (sql, values) => {
      req.signal.throwIfAborted();
      return deps.one(sql, values);
    };
    if (token) {
      const result = await exchangeProjectToken(params, one, deps.now);
      return done(result.status, result.body);
    }
    const result = await beginProjectRequest(params, one);
    return result ? done(200, result) : fail();
  } catch {
    return done(503, { error: "temporarily_unavailable" });
  }
}
