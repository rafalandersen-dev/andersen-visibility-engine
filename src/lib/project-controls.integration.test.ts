import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { createClient } from "@supabase/supabase-js";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { Database } from "@/integrations/supabase/types";
import { checkRateLimit, RATE_BUCKETS, sha256Hex } from "./oauth.server";
import { projectControls } from "./project-controls.server";

const db = new PGlite();
const origin = "https://project-controls.invalid";
const fixtureKey = "fixture-only-sdk-key";
beforeAll(async () => {
  await db.exec("CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;");
  for (const migration of [
    "20260707130000_oauth_server.sql",
    "20260708190000_oauth_rate_limits.sql",
  ]) {
    await db.exec(
      readFileSync(new URL("../../supabase/migrations/" + migration, import.meta.url), "utf8"),
    );
  }
}, 60_000);
afterAll(async () => {
  await db.close();
});

// Each instance gets an independent SDK client. Only the two exact local POSTs
// below are supported. There is no network fallback or SQL built from HTTP data.
function instance() {
  const client = createClient<Database>(origin, fixtureKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: {
      fetch: async (url, init) => {
        if (init?.method !== "POST" || typeof init.body !== "string")
          throw Error("Unexpected request");
        const body = JSON.parse(init.body);
        return db.transaction(async (tx) => {
          await tx.exec("SET LOCAL ROLE service_role");
          switch (String(url)) {
            case origin + "/rest/v1/rpc/bump_rate_limit": {
              expect(Object.keys(body).sort()).toEqual(["p_bucket", "p_key", "p_window_start"]);
              const { rows } = await tx.query<{ n: number }>(
                "SELECT public.bump_rate_limit(p_bucket => $1,p_key => $2,p_window_start => $3) AS n",
                [body.p_bucket, body.p_key, body.p_window_start],
              );
              return Response.json(rows[0].n);
            }
            case origin + "/rest/v1/oauth_audit_log": {
              expect(Object.keys(body).sort()).toEqual(["detail", "event"]);
              await tx.query(
                "INSERT INTO public.oauth_audit_log(event,detail) VALUES($1,$2::jsonb)",
                [body.event, JSON.stringify(body.detail)],
              );
              return new Response(null, { status: 201 });
            }
            default:
              throw Error("Unexpected endpoint");
          }
        });
      },
    },
  });
  return projectControls(client, new AbortController().signal);
}

const left = instance(),
  right = instance();
const address = "192.0.2.29",
  clientId = "fixture_app";
const tokenDigest = "ab".repeat(32);
const start = "2026-01-01T00:00:00.000Z";
it.each([
  [RATE_BUCKETS.mcpToken, tokenDigest, 120, 300],
  [RATE_BUCKETS.mcpAnon, "project:" + address, 30, 300],
  [RATE_BUCKETS.tokenIp, "project:token:" + address, 30, 3600],
  [RATE_BUCKETS.tokenClient, "project:token:" + clientId, 15, 3600],
] as const)(
  "shares $bucket across clients and resets only at the fixed window",
  async (bucket, identifier, limit, seconds) => {
    const key = await sha256Hex(bucket.saltPrefix + identifier);
    const end = Date.parse(start) + seconds * 1000;
    const check = (controls: typeof left, nowMs = end - 1) =>
      checkRateLimit(bucket, identifier, { bump: controls.bump, nowMs, failureMode: "deny" });
    // Even the same key and window in the legacy namespace must stay independent.
    await db.query(
      "INSERT INTO public.oauth_rate_limits(bucket,key,window_start,count) VALUES($1,$2,$3,41)",
      [bucket.bucket, key, start],
    );
    for (let n = 1; n < limit; n++) expect((await check(n % 2 ? left : right)).allowed).toBe(true);
    const pair = await Promise.all([check(left), check(right)]);
    expect(pair).toEqual(
      expect.arrayContaining([
        { allowed: true, shouldAudit: false, retryAfterSec: 1, windowStartIso: start },
        { allowed: false, shouldAudit: true, retryAfterSec: 1, windowStartIso: start },
      ]),
    );
    expect(await check(right)).toMatchObject({ allowed: false, shouldAudit: false });
    expect(await check(left, end)).toEqual({
      allowed: true,
      shouldAudit: false,
      retryAfterSec: seconds,
      windowStartIso: new Date(end).toISOString(),
    });
    const project = "project_" + bucket.bucket;
    const { rows } = await db.query(
      "SELECT bucket,key,window_start,count FROM public.oauth_rate_limits WHERE bucket IN ($1,$2) ORDER BY window_start,count",
      [bucket.bucket, project],
    );
    expect(rows).toEqual(
      expect.arrayContaining([
        { bucket: bucket.bucket, key, window_start: new Date(start), count: 41 },
        { bucket: project, key, window_start: new Date(start), count: limit + 2 },
        { bucket: project, key, window_start: new Date(end), count: 1 },
      ]),
    );
    expect(rows).toHaveLength(3);
  },
  30_000,
);

it("stores only the validated outcome for each channel without caller IDs or credentials", async () => {
  const mcp = { method: "tools/call", tool: "list_projects", outcome: "success" } as const;
  const oauth = { operation: "token", outcome: "limited" } as const;
  const owner = { action: "manage", result: "confirmed" } as const;
  await left.audit(mcp);
  await right.audit(oauth);
  await left.audit(owner);
  const { rows } = await db.query(
    "SELECT event,detail,user_id,client_id FROM public.oauth_audit_log ORDER BY event",
  );
  expect(rows).toEqual([
    { event: "project_mcp", detail: mcp, user_id: null, client_id: null },
    { event: "project_oauth", detail: oauth, user_id: null, client_id: null },
    { event: "project_owner", detail: owner, user_id: null, client_id: null },
  ]);
  const stored = JSON.stringify([
    rows,
    (await db.query("SELECT * FROM public.oauth_rate_limits")).rows,
  ]);
  for (const value of [address, clientId, tokenDigest, fixtureKey])
    expect(stored).not.toContain(value);
});
