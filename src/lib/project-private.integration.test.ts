import { PROJECT_METADATA } from "./project-discovery.server";
import { projectAccessHash } from "./project-request.server";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { createClient } from "@supabase/supabase-js";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { Database } from "@/integrations/supabase/types";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { isolatedInputs } from "../../scripts/mcp-project-lifecycle/isolated-design.mjs";
import {
  privateDesign,
  privateRollback,
} from "../../scripts/mcp-project-lifecycle/private-design.mjs";
import { pkceChallengeS256, sha256Hex } from "./oauth.server";
import {
  PROJECT_RESOURCE_URL,
  PROJECT_AUTHORIZATION_URL,
  PROJECT_TOKEN_URL,
} from "./project-resource";
import { PRIVATE_REVIEW_URL, privateConnector, privateOwner } from "./project-private.server";

const mock = vi.hoisted(() => ({
  request: vi.fn(),
  claims: vi.fn(),
  user: vi.fn(),
  network: vi.fn(),
}));
vi.mock("@tanstack/react-start/server", () => ({ getRequest: mock.request }));
vi.mock("@supabase/supabase-js", async (original) => {
  const sdk = await original<typeof import("@supabase/supabase-js")>();
  return {
    ...sdk,
    createClient: (
      origin: string,
      key: string,
      options: Parameters<typeof sdk.createClient>[2],
    ) => {
      if (origin === "https://auth.example.invalid")
        return { auth: { getClaims: mock.claims, getUser: mock.user } };
      if (origin !== "https://storage.example.invalid" || !options?.global?.fetch)
        throw Error("No outbound clients");
      return sdk.createClient(origin, key, options);
    },
  };
});

const db = new PGlite();
const owner = randomUUID(),
  other = randomUUID(),
  app = randomUUID(),
  secondApp = randomUUID();
const email = "reviewer@studio.example";
const client = "trial_app";
const url = "https://client.example/callback?theme=light";
const otherUrl = "https://client.example/other";
const settings = {
  mode: "active",
  ownerId: owner,
  email,
  registrationId: app,
  clientId: client,
  callback: url,
};
const paused = { ...settings, mode: "paused" };
const resource = PROJECT_RESOURCE_URL;
const verifier = "pkce_example_".repeat(4);
const state = "abc%2F&example=1";
const scope = "milo.projects.read milo.content.read offline_access";
const base = { client_id: client, resource };
const expectedOwnerId = owner;
const root = () => db.exec("RESET ROLE");
const serve = () => db.exec("SET ROLE service_role");
const scalar = async (sql: string, params: unknown[] = []) => {
  const { rows } = await db.query<Record<string, unknown>>(sql, params);
  if (rows.length !== 1 || Object.keys(rows[0]).length !== 1) throw Error("Missing receipt");
  return Object.values(rows[0])[0];
};
const targets = new Map<string, { sql: string; names: string[] }>();
const api = "https://storage.example.invalid/rest/v1/";
const calls: string[] = [];
let loseAudit = false;
const service = createClient<Database>("https://storage.example.invalid", "local-fixture", {
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  global: {
    fetch: async (address, init) => {
      const to = String(address);
      if (init?.method !== "POST" || typeof init.body !== "string") throw Error("No other methods");
      calls.push(to);
      const body = JSON.parse(init.body);
      if (to === api + "rpc/bump_rate_limit")
        return Response.json(
          await scalar("SELECT public.bump_rate_limit($1,$2,$3)", [
            body.p_bucket,
            body.p_key,
            body.p_window_start,
          ]),
        );
      if (to === api + "oauth_audit_log") {
        if (loseAudit) return Response.json({ message: "unavailable" }, { status: 503 });
        await db.query("INSERT INTO public.oauth_audit_log(event,detail) VALUES($1,$2)", [
          body.event,
          body.detail,
        ]);
        return new Response(null, { status: 201 });
      }
      const method = targets.get(to);
      if (
        !method ||
        method.names.length !== Object.keys(body).length ||
        !method.names.every((key) => Object.hasOwn(body, key))
      )
        throw Error("Unexpected RPC");
      return Response.json(
        await scalar(
          method.sql,
          method.names.map((key) => body[key]),
        ),
      );
    },
  },
});

beforeAll(async () => {
  await db.exec(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
    CREATE SCHEMA auth;
    CREATE TABLE auth.users(id uuid PRIMARY KEY, email text, email_confirmed_at timestamptz, deleted_at timestamptz,banned_until timestamptz);
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT nullif(current_setting('request.uid',true),'')::uuid $$;
    CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql AS $$ SELECT nullif(current_setting('request.jwt.claim.role',true),'') $$;
    CREATE FUNCTION public.has_role(uuid,text) RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
    CREATE FUNCTION public.tg_set_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.updated_at=now(); RETURN NEW; END $$;
    GRANT USAGE ON SCHEMA public,auth TO anon,authenticated,service_role;`);
  for (const sql of isolatedInputs()) await db.exec(sql);
  await db.exec(readFileSync("supabase/migrations/20260708190000_oauth_rate_limits.sql", "utf8"));
  for (const id of [owner, other]) {
    await db.query("INSERT INTO auth.users(id,email,email_confirmed_at) VALUES($1,$2,now())", [
      id,
      id === owner ? email : "other@studio.example",
    ]);
    await db.query("INSERT INTO public.workspace_meta(user_id) VALUES($1)", [id]);
    await db.query(
      `INSERT INTO public.workspace_entities (user_id,collection,entity_id,data)
       VALUES ($1,'projects','garden','{"id":"garden","name":"Garden"}'),
       ($1,'content','guide','{"id":"guide","projectId":"garden","title":"Studio","markdown":"Example content","private":"NEVER"}')`,
      [id],
    );
  }
  await db.query(
    `INSERT INTO public.oauth_clients(id,client_id,client_name,redirect_uris)
    VALUES($1,$2,'Example App',ARRAY[$3,$4]),($5,'second_app','Example App',ARRAY[$3])`,
    [app, client, url, otherUrl, secondApp],
  );
  await db.exec("SET pilot_disconnect.fixture='local-pglite'");
  await db.exec(privateDesign());
  const { rows } = await db.query<{ name: string; names: string[]; restricted: boolean }>(`
    SELECT proname AS name, proargnames AS names,NOT prosecdef AND
      NOT has_function_privilege('anon',oid,'EXECUTE') AND
      NOT has_function_privilege('authenticated',oid,'EXECUTE') AND
      has_function_privilege('service_role',oid,'EXECUTE') AS restricted
    FROM pg_proc WHERE pronamespace='public'::regnamespace AND proname ~ '^pilot_project_'
  `);
  expect(rows).toHaveLength(16);
  for (const { name, names, restricted } of rows) {
    expect(restricted).toBe(true);
    if (!/^pilot_project_[a-z_]+$/.test(name) || !names.every((key) => /^p_[a-z_]+$/.test(key)))
      throw Error("Invalid procedure");
    const named = names.map((key, i) => key + " => $" + (i + 1)).join(",");
    targets.set(api + "rpc/" + name, { sql: "SELECT public." + name + "(" + named + ")", names });
  }
  expect(targets.size).toBe(16);
}, 60000);
beforeEach(async () => {
  await db.exec("BEGIN;SET LOCAL request.jwt.claim.role='service_role'");
  await serve();
  loseAudit = false;
  calls.length = 0;
  vi.stubGlobal("fetch", mock.network.mockRejectedValue(Error("Network disabled")));
  vi.stubEnv("SUPABASE_URL", "https://auth.example.invalid");
  vi.stubEnv("SUPABASE_PUBLISHABLE_KEY", "synthetic");
  mock.claims.mockResolvedValue({
    data: {
      claims: {
        sub: owner,
        email,
        role: "authenticated",
        aud: "authenticated",
        is_anonymous: false,
        session_id: randomUUID(),
        exp: Math.floor(Date.now() / 1000) + 600,
      },
    },
    error: null,
  });
  mock.user.mockResolvedValue({
    data: {
      user: {
        id: owner,
        email,
        email_confirmed_at: "2020-05-01T10:00:00Z",
        identities: [
          { user_id: owner, provider: "email", identity_data: { email, email_verified: true } },
        ],
      },
    },
    error: null,
  });
});
afterEach(async () => {
  await db.exec("ROLLBACK;RESET ROLE");
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  expect(mock.network).not.toHaveBeenCalled();
  vi.clearAllMocks();
});
afterAll(async () => {
  try {
    await db.exec(privateRollback());
    expect(
      await scalar(
        "SELECT count(*)::int FROM pg_proc WHERE pronamespace='public'::regnamespace AND proname ~ '^pilot_project_'",
      ),
    ).toBe(0);
    expect(await scalar("SELECT count(*)::int FROM public.oauth_clients")).toBe(2);
  } finally {
    await db.close();
  }
});
const configure = async (registration = app, cb = url, address = email) => {
  await root();
  const result = await scalar("SELECT pilot_bound.configure_trial($1,$2,$3,$4,$5)", [
    owner,
    registration,
    client,
    cb,
    await sha256Hex(owner + ":" + address),
  ]);
  await serve();
  return result;
};
const send = (req: Request, policy: unknown = settings) =>
  privateConnector(req, policy, service, "fixture");
const start = async (change: Record<string, string> = {}, policy: unknown = settings) =>
  send(
    new Request(
      PROJECT_AUTHORIZATION_URL +
        "?" +
        new URLSearchParams({
          ...base,
          scope,
          response_type: "code",
          redirect_uri: url,
          state,
          code_challenge_method: "S256",
          code_challenge: await pkceChallengeS256(verifier),
          ...change,
        }),
    ),
    policy,
  );
const redeem = (code: string, policy: unknown = settings) =>
  send(
    new Request(PROJECT_TOKEN_URL, {
      method: "POST",
      body: new URLSearchParams({
        ...base,
        code,
        redirect_uri: url,
        grant_type: "authorization_code",
        code_verifier: verifier,
      }),
    }),
    policy,
  );
const read = (
  access: string,
  name = "list_projects",
  args: Record<string, string> = {},
  policy: unknown = settings,
) =>
  send(
    new Request(resource, {
      method: "POST",
      headers: { authorization: "Bearer " + access, "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    }),
    policy,
  );
const extract = async (response: Response) =>
  JSON.parse((await response.json()).result.content[0].text);
type Ctx = { projectOwner: (kind: string, input: unknown) => Promise<unknown> };
type Layer = {
  options: {
    middleware?: unknown[];
    server: (call: {
      context: Partial<Ctx>;
      next: (added: { context: Partial<Ctx> }) => Promise<unknown>;
    }) => Promise<unknown>;
  };
};
async function action(
  kind: string,
  input: unknown,
  deliver?: (response: Response) => Promise<void>,
  policy: unknown = settings,
) {
  const request = new Request(PRIVATE_REVIEW_URL, {
    method: "POST",
    headers: {
      origin: "https://milogrowth.com",
      authorization: "Bearer synthetic.owner.token",
      "sec-fetch-site": "same-origin",
    },
  });
  mock.request.mockReturnValue(request);
  const boundary = privateOwner(policy, service, request.signal, deliver) as unknown as Layer;
  expect(boundary.options.middleware).toEqual([requireSupabaseAuth]);
  const chain = [requireSupabaseAuth as unknown as Layer, boundary];
  const next = async (i: number, context: Partial<Ctx>): Promise<unknown> => {
    if (i === chain.length) return context.projectOwner!(kind, input);
    return chain[i].options.server({
      context,
      next: (extra) => next(i + 1, { ...context, ...extra.context }),
    });
  };
  return next(0, {});
}
async function requestId() {
  const response = await start();
  expect(response.status).toBe(303);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  const dest = new URL(response.headers.get("location")!);
  expect(dest.origin + dest.pathname).toBe(PRIVATE_REVIEW_URL);
  expect([...dest.searchParams.keys()]).toEqual(["req"]);
  return dest.searchParams.get("req")!;
}
const selection = (req: string) => ({
  req,
  expectedOwnerId,
  projectId: "garden",
  clientId: client,
});
async function review() {
  const req = await requestId();
  const view = (await action("prepare", selection(req))) as {
    candidate: { handle: string };
    reviewVersion: string;
  };
  expect(view).toMatchObject({
    req,
    candidate: { projectId: "garden", name: "Garden", clientId: client },
  });
  expect(JSON.stringify(view)).not.toContain(url);
  return {
    req,
    expectedOwnerId,
    handle: view.candidate.handle,
    reviewVersion: view.reviewVersion,
    decision: "allow",
  };
}
async function issue() {
  const command = await review();
  const result: Response[] = [];
  const deliver = async (r: Response) => {
    result.push(r);
  };
  expect(await action("finish", command, deliver)).toEqual(command);
  expect(await action("finish", command, deliver)).toBeNull();
  expect(result).toHaveLength(1);
  expect(result[0].status).toBe(303);
  expect(result[0].headers.get("referrer-policy")).toBe("no-referrer");
  expect(result[0].headers.get("cache-control")).toBe("no-store");
  const target = new URL(result[0].headers.get("location")!);
  expect(target.origin + target.pathname).toBe("https://client.example/callback");
  expect(target.searchParams.get("theme")).toBe("light");
  expect(target.searchParams.get("state")).toBe(state);
  const code = target.searchParams.get("code")!;
  expect(code).toMatch(/^milo_project_code_/);
  const response = await redeem(code);
  expect(response.status).toBe(200);
  expect((await redeem(code)).status).toBe(400);
  const { access_token, refresh_token } = await response.json();
  const list = (await action("connections", { expectedOwnerId, limit: 10, after: null })) as {
    connections: { grantId: string }[];
  };
  expect(list.connections).toHaveLength(1);
  return {
    access: access_token as string,
    refresh: refresh_token as string,
    target: { expectedOwnerId, grantId: list.connections[0].grantId },
  };
}

it("starts closed, admits one configuration and refuses another registered app, callback and owner", async () => {
  expect((await start()).status).toBe(400);
  expect(await configure(secondApp)).toBe(false);
  expect(await configure(app, "https://invalid.example/callback")).toBe(false);
  expect(await configure()).toBe(true);
  expect(await configure()).toBe(false);
  expect(await configure(app, otherUrl)).toBe(false);
  for (const policy of [
    undefined,
    null,
    {},
    { ...settings, mode: "unknown" },
    { ...settings, email: "" },
    { ...settings, callback: "http://localhost/cb" },
    { ...settings, callback: url + "&code=preloaded" },
  ]) {
    expect(
      (
        await privateConnector(
          new Request(resource, { method: "POST" }),
          policy,
          service,
          "fixture",
        )
      ).status,
    ).toBe(404);
    expect(privateOwner(policy, service, new AbortController().signal)).toBeNull();
  }
  expect((await start({ client_id: "second_app" })).status).toBe(400);
  expect((await start({ redirect_uri: otherUrl })).status).toBe(400);
  for (const bad of [
    { ownerId: other },
    { registrationId: secondApp },
    { clientId: "second_app" },
    { callback: otherUrl },
  ]) {
    expect(
      (
        await start(
          { client_id: bad.clientId ?? client, redirect_uri: bad.callback ?? url },
          { ...settings, ...bad },
        )
      ).status,
    ).toBe(400);
  }
  expect(calls.filter((s) => s === api + "rpc/pilot_project_request")).toHaveLength(0);
  const req = await requestId();
  expect(await action("prepare", { ...selection(req), expectedOwnerId: other })).toBeNull();
  expect(await action("prepare", { ...selection(req), clientId: "second_app" })).toBeNull();
  await expect(
    action("prepare", selection(req), undefined, { ...settings, email: "another@studio.example" }),
  ).rejects.toThrow("Unauthorized");
  expect(calls.filter((s) => s === api + "rpc/pilot_project_prepare")).toHaveLength(0);
  expect(await action("prepare", selection(req))).toBeTruthy();
  await root();
  expect(await scalar("SELECT count(*)::int FROM pilot_oauth.oauth_authorization_requests")).toBe(
    1,
  );
  expect(
    await scalar(
      "SELECT count(*)::int FROM pilot_disconnect.pair WHERE owner_id<>$1 OR client_id<>$2",
      [owner, client],
    ),
  ).toBe(0);
});
it("checks discovery, authorization, exchange, an exact record and withdrawal with new work paused", async () => {
  expect(await configure()).toBe(true);
  const denied = await send(new Request(resource, { method: "POST" }));
  expect(denied.status).toBe(401);
  const metadata = denied.headers.get("www-authenticate")!.match(/resource_metadata="([^"]+)"/)![1];
  expect((await (await send(new Request(metadata))).json()).resource).toBe(resource);
  const { access, refresh, target } = await issue();
  expect(await extract(await read(access))).toEqual([{ id: "garden", name: "Garden" }]);
  expect(await extract(await read(access, "list_content"))).toEqual([]);
  const item = (await action("preview", { ...target, collection: "content", key: "guide" })) as {
    ticket: string;
  };
  const share = { ...target, action: "share", ticket: item.ticket };
  expect(await action("record", share)).toEqual(share);
  expect(await extract(await read(access, "get_content", { contentId: "guide" }))).toEqual({
    id: "guide",
    projectId: "garden",
    title: "Studio",
    markdown: "Example content",
  });
  expect((await (await read(access, "publish_content")).json()).error.code).toBe(-32002);
  expect((await read(access, "list_projects", {}, paused)).status).toBe(404);
  expect((await start({}, paused)).status).toBe(404);
  expect(await action("record", share, undefined, paused)).toBeNull();
  const withdraw = { ...share, action: "withdraw" };
  expect(await action("manage", withdraw, undefined, paused)).toEqual(withdraw);
  expect(await extract(await read(access, "list_content"))).toEqual([]);
  const stop = { ...target, action: "revoke" };
  expect(await action("manage", stop, undefined, paused)).toEqual(stop);
  expect((await read(access)).status).toBe(401);
  await root();
  const audit = JSON.stringify((await db.query("SELECT * FROM public.oauth_audit_log")).rows);
  for (const secret of [access, refresh, email, owner, client, app, url, state, "Studio", "guide"])
    expect(audit.includes(secret)).toBe(false);
});
it("keeps a cancellation on the approved callback, with no code and no second delivery", async () => {
  expect(await configure()).toBe(true);
  const command = { ...(await review()), decision: "cancel" };
  const delivery = vi.fn(async (_r: Response) => {});
  expect(await action("finish", command, delivery)).toEqual(command);
  expect(await action("finish", command, delivery)).toBeNull();
  expect(delivery).toHaveBeenCalledTimes(1);
  const dest = new URL(delivery.mock.calls[0][0].headers.get("location")!);
  expect(dest.searchParams.get("error")).toBe("access_denied");
  expect(dest.searchParams.has("code")).toBe(false);
  expect(dest.searchParams.get("state")).toBe(state);
  await root();
  expect(
    await scalar(
      "SELECT state IS NULL AND return_digest=sha256(convert_to($1,'UTF8')) FROM pilot_oauth.oauth_authorization_requests WHERE consumed_at IS NOT NULL",
      [state],
    ),
  ).toBe(true);
  expect(await scalar("SELECT count(*)::int FROM pilot_oauth.oauth_authorization_codes")).toBe(0);
});
it("withholds the redirect when audit delivery fails, without replaying the transaction", async () => {
  expect(await configure()).toBe(true);
  const command = await review();
  const deliver = vi.fn(async () => {});
  loseAudit = true;
  expect(await action("finish", command, deliver)).toBeNull();
  loseAudit = false;
  expect(await action("finish", command, deliver)).toBeNull();
  expect(deliver).not.toHaveBeenCalled();
  expect(calls.filter((s) => s === api + "rpc/pilot_project_approve")).toHaveLength(1);
  await root();
  expect(await scalar("SELECT count(*)::int FROM pilot_oauth.oauth_authorization_codes")).toBe(1);
  expect(await scalar("SELECT count(*)::int FROM pilot_oauth.oauth_tokens")).toBe(0);
});
it("blocks a disabled app while the owner can still revoke", async () => {
  expect(await configure()).toBe(true);
  const { access, target } = await issue();
  await root();
  await db.query("UPDATE public.oauth_clients SET disabled_at=now() WHERE id=$1", [app]);
  await serve();
  expect((await read(access)).status).not.toBe(200);
  expect((await start()).status).toBe(400);
  const revoke = { ...target, action: "revoke" };
  expect(await action("manage", revoke)).toEqual(revoke);
  await root();
  await db.query("UPDATE public.oauth_clients SET disabled_at=NULL WHERE id=$1", [app]);
  await serve();
  expect((await read(access)).status).toBe(401);
});
it("never restores the trial after a client is removed and recreated with identical identifiers", async () => {
  expect(await configure()).toBe(true);
  const { access } = await issue();
  await root();
  await db.query("DELETE FROM public.oauth_clients WHERE id=$1", [app]);
  await db.query(
    "INSERT INTO public.oauth_clients(id,client_id,client_name,redirect_uris) VALUES ($1,$2,'Example App',ARRAY[$3])",
    [app, client, url],
  );
  await serve();
  expect(await configure()).toBe(false);
  expect((await read(access)).status).not.toBe(200);
  expect((await start()).status).toBe(400);
  expect(
    await scalar("SELECT public.pilot_project_resolve($1)", [await projectAccessHash(access)]),
  ).toBeNull();
});
it("does not re-open the trial after a permanent owner deletion and ID reuse", async () => {
  expect(await configure()).toBe(true);
  const { access } = await issue();
  await root();
  await db.query("DELETE FROM auth.users WHERE id=$1", [owner]);
  await db.query("INSERT INTO auth.users(id) VALUES($1)", [owner]);
  expect(await scalar("SELECT count(*)::int FROM pilot_oauth.oauth_tokens")).toBe(0);
  await serve();
  expect(await configure()).toBe(false);
  expect((await read(access)).status).not.toBe(200);
  expect((await start()).status).toBe(400);
});

it("rechecks the approved scopes after review and before redeeming a returned code", async () => {
  expect(await configure()).toBe(true);
  const command = await review();
  const narrow = async (value: string | null) => {
    await root();
    await db.query("UPDATE public.oauth_clients SET scope=$1 WHERE id=$2", [value, app]);
    await serve();
  };
  await narrow("milo.projects.read");
  const noReturn = vi.fn(async () => {});
  expect(await action("finish", command, noReturn)).toBeNull();
  expect(noReturn).not.toHaveBeenCalled();
  await root();
  expect(await scalar("SELECT count(*)::int FROM pilot_oauth.oauth_authorization_codes")).toBe(0);
  await narrow(scope);
  const fresh = await review();
  const receipts: Response[] = [];
  expect(
    await action("finish", fresh, async (r) => {
      receipts.push(r);
    }),
  ).toEqual(fresh);
  expect(receipts).toHaveLength(1);
  const code = new URL(receipts[0].headers.get("location")!).searchParams.get("code")!;
  await narrow("milo.projects.read");
  expect((await redeem(code)).status).toBe(400);
  await root();
  expect(await scalar("SELECT count(*)::int FROM pilot_oauth.oauth_tokens")).toBe(0);
});

it("refuses an old access token and a refresh when the pinned callback is removed", async () => {
  expect(await configure()).toBe(true);
  const { access, refresh, target } = await issue();
  await root();
  await db.query("UPDATE public.oauth_clients SET redirect_uris=ARRAY[$1::text] WHERE id=$2", [
    otherUrl,
    app,
  ]);
  await serve();
  expect((await read(access)).status).not.toBe(200);
  expect(
    await scalar("SELECT public.pilot_project_resolve($1)", [await projectAccessHash(access)]),
  ).toBeNull();
  const response = await send(
    new Request(PROJECT_TOKEN_URL, {
      method: "POST",
      body: new URLSearchParams({ ...base, grant_type: "refresh_token", refresh_token: refresh }),
    }),
  );
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ error: "temporarily_unavailable" });
  expect(calls.filter((s) => s === api + "rpc/pilot_project_exchange")).toHaveLength(2);
  const revoke = { ...target, action: "revoke" };
  expect(await action("manage", revoke)).toEqual(revoke);
  await root();
  expect(await scalar("SELECT count(*)::int FROM pilot_oauth.oauth_tokens")).toBe(1);
});

it("requires the same confirmed address at configuration, discovery and use", async () => {
  const metadata = async (policy: unknown = settings) =>
    (await send(new Request(PROJECT_METADATA), policy)).status;
  expect(await metadata()).toBe(404);
  expect(await configure(app, url, "another@studio.example")).toBe(false);
  expect(await configure()).toBe(true);
  expect(await metadata({ ...settings, email: "another@studio.example" })).toBe(404);
  expect(await metadata()).toBe(200);
  const { access } = await issue();
  const hash = await projectAccessHash(access);
  for (const [address, confirmed] of [
    ["different@studio.example", true],
    [email, false],
    [null, true],
  ] as const) {
    await root();
    await db.query(
      "UPDATE auth.users SET email=$2,email_confirmed_at=CASE WHEN $3::boolean THEN now() END WHERE id=$1",
      [owner, address, confirmed],
    );
    await serve();
    expect(await metadata()).toBe(404);
    expect((await read(access)).status).not.toBe(200);
    expect(await scalar("SELECT public.pilot_project_resolve($1)", [hash])).toBeNull();
    expect((await start()).status).toBe(400);
  }
});

const cleanup = (limit: number | null) =>
  scalar("SELECT pilot_bound.expire_unclaimed($1)", [limit]);
const requests = "pilot_oauth.oauth_authorization_requests";
const redeemRefresh = (refresh: string) =>
  send(
    new Request(PROJECT_TOKEN_URL, {
      method: "POST",
      body: new URLSearchParams({ ...base, grant_type: "refresh_token", refresh_token: refresh }),
    }),
  );

it("validates the cleanup cap and limits cleanup to the fixture administrator", async () => {
  await root();
  expect(
    await scalar(`SELECT count(*)::int FROM pg_roles WHERE rolname IN ('anon','authenticated','service_role')
    AND has_function_privilege(oid,'pilot_bound.expire_unclaimed(integer)','EXECUTE')`),
  ).toBe(0);
  for (const cap of [null, 0, -1, 101, 2147483647]) {
    await db.exec("SAVEPOINT invalid");
    await expect(cleanup(cap)).rejects.toMatchObject({ code: "22023" });
    await db.exec("ROLLBACK TO invalid;RELEASE invalid");
  }
  expect(await cleanup(100)).toBe(0);
});

it("removes the oldest unclaimed rows first, supports rollback and preserves each exclusion", async () => {
  expect(await configure()).toBe(true);
  const recent = await requestId();
  const expired: string[] = [];
  for (let i = 0; i < 3; i++) expired.push(await requestId());
  const used = await requestId();
  const held = await requestId();
  const chosen = await review();
  const reviewed = await review();
  await root();
  for (const [i, id] of [...expired, used, held, chosen.req, reviewed.req].entries())
    await db.query(
      `UPDATE ${requests} SET created_at=now()-interval '2 hours',
         expires_at=now()-interval '1 hour'+$2::int*interval '1 minute' WHERE id=$1`,
      [id, i],
    );
  await db.query(`UPDATE ${requests} SET consumed_at=now()-interval '61 minutes' WHERE id=$1`, [
    used,
  ]);
  await db.query(`UPDATE ${requests} SET review_owner=$1 WHERE id=$2`, [owner, held]);
  // Simulate incomplete historical rows, exercising each independent check.
  await db.query(`UPDATE ${requests} SET review_owner=NULL WHERE id IN ($1,$2)`, [
    chosen.req,
    reviewed.req,
  ]);
  await db.query("DELETE FROM pilot_bound.review WHERE request_id=$1", [chosen.req]);
  await db.query("UPDATE pilot_life.choice SET request_id=gen_random_uuid() WHERE request_id=$1", [
    reviewed.req,
  ]);
  const ids = async () =>
    (await db.query<{ id: string }>(`SELECT id FROM ${requests} ORDER BY id`)).rows.map(
      (r) => r.id,
    );
  const protectedIds = [recent, used, held, chosen.req, reviewed.req];
  const snapshot = await ids();
  expect(snapshot).toEqual([...protectedIds, ...expired].sort());
  await db.exec("SAVEPOINT rehearsal");
  expect(await cleanup(1)).toBe(1);
  expect(await ids()).toEqual(snapshot.filter((id) => id !== expired[0]));
  await db.exec("ROLLBACK TO rehearsal;RELEASE rehearsal");
  expect(await ids()).toEqual(snapshot);
  expect(await cleanup(2)).toBe(2);
  expect(await ids()).toEqual([...protectedIds, expired[2]].sort());
  expect(await cleanup(100)).toBe(1);
  expect(await cleanup(100)).toBe(0);
  expect(await ids()).toEqual(protectedIds.sort());
});

it("erases the raw state on approval, keeping refresh rotation and replay detection after cleanup", async () => {
  expect(await configure()).toBe(true);
  const { access, refresh } = await issue();
  const unused = await requestId();
  await root();
  const evidence = async () =>
    await scalar(
      `SELECT count(*)::int FROM ${requests} r JOIN pilot_bound.review b ON b.request_id=r.id
    WHERE r.consumed_at IS NOT NULL AND r.state IS NULL AND r.return_digest=b.state_digest
    AND r.return_digest=sha256(convert_to($1,'UTF8'))`,
      [state],
    );
  expect(await evidence()).toBe(1);
  await db.query(
    `UPDATE ${requests} SET created_at=now()-interval '1 hour',expires_at=now()-interval '50 minutes' WHERE id=$1`,
    [unused],
  );
  expect(await cleanup(10)).toBe(1);
  expect(await evidence()).toBe(1);
  await serve();
  expect((await read(access)).status).toBe(200);
  const next = await redeemRefresh(refresh);
  expect(next.status).toBe(200);
  const token = (await next.json()).access_token;
  expect((await read(token)).status).toBe(200);
  await root();
  expect(await cleanup(10)).toBe(0);
  await serve();
  expect((await redeemRefresh(refresh)).status).toBe(400);
  expect((await read(token)).status).toBe(401);
});

it("withholds the callback when state changes before approval, and blocks damaged receipts after exchange", async () => {
  expect(await configure()).toBe(true);
  const command = await review();
  await root();
  await db.query(`UPDATE ${requests} SET state='replacement' WHERE id=$1`, [command.req]);
  await serve();
  const noReturn = vi.fn(async () => {});
  expect(await action("finish", command, noReturn)).toBeNull();
  expect(noReturn).not.toHaveBeenCalled();
  const { access } = await issue();
  const hash = await projectAccessHash(access);
  for (const patch of [
    "state='replacement'",
    "return_digest=NULL",
    "return_digest=sha256('wrong'::bytea)",
  ]) {
    await root();
    await db.exec("SAVEPOINT damaged");
    await db.exec(`UPDATE ${requests} SET ${patch} WHERE consumed_at IS NOT NULL`);
    await serve();
    expect(await scalar("SELECT public.pilot_project_resolve($1)", [hash])).toBeNull();
    await root();
    await db.exec("ROLLBACK TO damaged;RELEASE damaged");
  }
  await serve();
  expect((await read(access)).status).toBe(200);
});
it("redacts only timed-out undecided reviews and preserves the grant and the next pending decision", async () => {
  expect(await configure()).toBe(true);
  const { access } = await issue();
  const expired = await review();
  const fresh = await review();
  await root();
  expect(
    await scalar(`SELECT count(*)::int FROM pg_roles WHERE rolname IN ('anon','authenticated','service_role')
    AND has_function_privilege(oid,'pilot_bound.redact_abandoned(integer)','EXECUTE')`),
  ).toBe(0);
  const sweep = () => scalar("SELECT pilot_bound.redact_abandoned(10)");
  expect(await sweep()).toBe(0);
  const then = "now()-interval '10 minutes'";
  await db.query(
    `UPDATE ${requests} SET created_at=now()-interval '20 minutes',expires_at=${then} WHERE id=$1`,
    [expired.req],
  );
  await db.query(
    `UPDATE pilot_bound.review SET request_created=now()-interval '20 minutes',request_expires=${then},review_until=${then} WHERE request_id=$1`,
    [expired.req],
  );
  expect(await sweep()).toBe(0);
  await db.query(`UPDATE pilot_life.choice SET handle_until=${then} WHERE request_id=$1`, [
    expired.req,
  ]);
  expect(await cleanup(100)).toBe(0);
  expect(await sweep()).toBe(1);
  expect(await sweep()).toBe(0);
  expect(
    await scalar(
      `SELECT state IS NULL AND return_digest=sha256(convert_to($2,'UTF8')) AND consumed_at IS NULL FROM ${requests} WHERE id=$1`,
      [expired.req, state],
    ),
  ).toBe(true);
  expect(await scalar(`SELECT state FROM ${requests} WHERE id=$1`, [fresh.req])).toBe(state);
  expect(await scalar("SELECT count(*)::int FROM pilot_bound.review")).toBe(3);
  await serve();
  const delivery = vi.fn(async () => {});
  expect(await action("finish", expired, delivery)).toBeNull();
  expect(delivery).not.toHaveBeenCalled();
  expect(await action("finish", fresh, delivery)).toEqual(fresh);
  expect(delivery).toHaveBeenCalledTimes(1);
  expect((await read(access)).status).toBe(200);
});
