import { createClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";
import { projectRpc } from "./project-rpc.server";
import { ownerOperation } from "./project-owner.server";
import {
  projectEndpoint,
  PROJECT_AUTHORIZATION_URL,
  PROJECT_TOKEN_URL,
  type ProjectEndpointEvent,
} from "./project-endpoint.server";
import { projectManagementService } from "./project-management.server";
import { PGlite } from "@electric-sql/pglite";
import { randomUUID } from "node:crypto";
import { beforeAll, afterAll, it, expect, vi } from "vitest";
import {
  isolatedInputs,
  isolatedDesign,
  isolatedRollback,
  PROJECT_RESOURCE,
} from "../../scripts/mcp-project-lifecycle/isolated-design.mjs";
import { beginProjectRequest, finishProjectRequest } from "./project-authorization.server";
import { exchangeProjectToken } from "./project-exchange.server";
import { handleProjectRequest, PROJECT_RESOURCE_URL } from "./project-request.server";
import { projectConsentService, type Scalar, type ProjectAudit } from "./project-access.server";
import { projectRecordService } from "./project-record.server";
import { pkceChallengeS256, MCP_RESOURCE_URL, sha256Hex } from "./oauth.server";

const unexpected = vi.hoisted(() =>
  vi.fn(() => {
    throw Error("No external calls");
  }),
);
vi.mock("./workspace.server", () => ({
  readWorkspaceRow: unexpected,
  mutateWorkspace: unexpected,
}));
vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: { from: unexpected, rpc: unexpected },
}));

const db = new PGlite();
const owner = randomUUID(),
  other = randomUUID(),
  client = "sample_app";
const url = "https://client.example/callback?theme=light";
const state = "abc%2F&example=1";
const scope = "milo.projects.read milo.content.read offline_access";
const verifier = "pkce_example_".repeat(4);
const resource = PROJECT_RESOURCE_URL;
const base = { client_id: client, resource } as const;
const direct: Scalar = async (sql, params) => {
  const { rows } = await db.query<Record<string, unknown>>(sql, [...params]);
  if (rows.length !== 1 || Object.keys(rows[0]).length !== 1) throw Error("Receipt");
  return Object.values(rows[0])[0];
};
const service = () =>
  db.exec("RESET ROLE;SET ROLE service_role;SET request.jwt.claim.role='service_role'");
const root = () => db.exec("RESET ROLE");

// Use the installed SDK but keep transport entirely in memory. Resolve requests
// by the fixture catalogue and the argument names received over JSON. Neither
// request data nor an arbitrary client-supplied identifier ever enters SQL.
const procedures = new Map<string, { sql: string; names: string[] }>();
const used = new Set<string>();
const serviceUrl = "https://project-fixture.invalid";
const sdk = createClient<Database>(serviceUrl, "local-fixture", {
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  global: {
    fetch: async (url, init) => {
      const target = String(url);
      const method = procedures.get(target);
      if (!method || init?.method !== "POST" || typeof init.body !== "string")
        throw Error("Unexpected RPC");
      const args = JSON.parse(init.body);
      expect(Object.keys(args).sort()).toEqual([...method.names].sort());
      used.add(target);
      const data = await direct(
        method.sql,
        method.names.map((key) => args[key]),
      );
      return Response.json(data);
    },
  },
});
const one = projectRpc(sdk, new AbortController().signal);
async function verifyProcedures() {
  const { rows } = await db.query<{ name: string; names: string[]; restricted: boolean }>(`
    SELECT proname AS name, proargnames AS names,
      (NOT prosecdef AND pronargdefaults=0 AND
      NOT has_function_privilege('anon',oid,'EXECUTE') AND
      NOT has_function_privilege('authenticated',oid,'EXECUTE') AND
      has_function_privilege('service_role',oid,'EXECUTE')) AS restricted
    FROM pg_proc WHERE pronamespace='public'::regnamespace AND proname ~ '^pilot_project_'
  `);
  expect(rows).toHaveLength(15);
  for (const { name, names, restricted } of rows) {
    expect(restricted).toBe(true);
    if (!/^pilot_project_[a-z_]+$/.test(name) || !names.every((key) => /^p_[a-z_]+$/.test(key)))
      throw Error("Invalid procedure");
    const named = names.map((key, i) => key + " => $" + (i + 1)).join(",");
    procedures.set(serviceUrl + "/rest/v1/rpc/" + name, {
      sql: "SELECT public." + name + "(" + named + ")",
      names,
    });
  }
  expect(procedures.size).toBe(rows.length);
  for (const role of ["anon", "authenticated"]) {
    await db.exec("SET ROLE " + role);
    await expect(
      direct("SELECT public.pilot_project_resolve($1)", ["a".repeat(64)]),
    ).rejects.toThrow(/permission denied/);
    await root();
  }
}
const consent = projectConsentService(one),
  records = projectRecordService(one);
const logs: ProjectAudit[] = [];
const deps = {
  one,
  bump: async () => 1,
  audit: async (e: ProjectAudit) => {
    logs.push(e);
  },
};
const ask = async (permissions = scope) => ({
  ...base,
  scope: permissions,
  response_type: "code",
  redirect_uri: url,
  state,
  code_challenge_method: "S256",
  code_challenge: await pkceChallengeS256(verifier),
});
const fresh = () => new AbortController().signal;
async function review(permissions = scope, account: string = owner) {
  const init = await beginProjectRequest(await ask(permissions), one);
  if (!init) throw Error("No authorization request");
  const view = await consent.prepare(
    account,
    { ...init, expectedOwnerId: account, projectId: "garden" },
    new Date(Date.now() + 1_800_000).toISOString(),
  );
  if (!view) throw Error("No project review");
  expect(JSON.stringify(view)).not.toContain(state);
  expect(JSON.stringify(view)).not.toContain(url);
  return {
    expectedOwnerId: account,
    req: init.req,
    handle: view.candidate.handle,
    reviewVersion: view.reviewVersion,
    decision: "allow",
  };
}
async function allow(permissions = scope, account: string = owner) {
  const command = await review(permissions, account);
  const completed = await finishProjectRequest(account, command, one, fresh());
  if (!completed?.grantId) throw Error("Expected approval");
  expect(completed.receipt).toEqual(command);
  const destination = new URL(completed.returnTo);
  expect(destination.origin + destination.pathname).toBe("https://client.example/callback");
  expect(destination.searchParams.get("state")).toBe(state);
  expect(destination.searchParams.get("theme")).toBe("light");
  const code = destination.searchParams.get("code");
  if (!code) throw Error("Expected code");
  expect(JSON.stringify(completed.receipt)).not.toContain(code);
  expect(await finishProjectRequest(account, command, one, fresh())).toBeNull();
  const exchange = {
    ...base,
    code,
    grant_type: "authorization_code",
    redirect_uri: url,
    code_verifier: verifier,
  };
  return {
    exchange,
    target: { grantId: completed.grantId, expectedOwnerId: account },
  };
}
const post = (
  token: string,
  name = "list_projects",
  args: Record<string, string> = {},
  audience: string = resource,
) =>
  handleProjectRequest(
    new Request(audience, {
      method: "POST",
      headers: {
        authorization: "Bearer " + token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        method: "tools/call",
        id: 1,
        params: { name, arguments: args },
      }),
    }),
    deps,
  );
const extract = async (resp: Response) => JSON.parse((await resp.json()).result.content[0].text);
const unchanged = async () => {
  expect(
    await direct(
      "SELECT count(*)::int FROM public.oauth_tokens WHERE revoked_at IS NULL AND rotated_at IS NULL AND access_token_hash=$1",
      [await sha256Hex("fixture-legacy")],
    ),
  ).toBe(1);
  expect(await direct("SELECT count(*)::int FROM public.oauth_tokens", [])).toBe(1);
  expect(await direct("SELECT count(*)::int FROM public.oauth_authorization_requests", [])).toBe(0);
  expect(await direct("SELECT count(*)::int FROM public.oauth_authorization_codes", [])).toBe(0);
  expect(await direct("SELECT count(*)::int FROM public.oauth_consents", [])).toBe(0);
  expect(
    await direct(
      "SELECT has_function_privilege('service_role','public.consume_refresh_token(text,timestamptz)','EXECUTE')",
      [],
    ),
  ).toBe(true);
};
beforeAll(async () => {
  expect(resource).toBe(PROJECT_RESOURCE);
  expect(resource).not.toBe(MCP_RESOURCE_URL);
  await db.exec(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
    CREATE SCHEMA auth;
    CREATE TABLE auth.users(id uuid PRIMARY KEY, deleted_at timestamptz,banned_until timestamptz);
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT nullif(current_setting('request.uid',true),'')::uuid $$;
    CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql AS $$ SELECT nullif(current_setting('request.jwt.claim.role',true),'') $$;
    CREATE FUNCTION public.has_role(uuid,text) RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
    CREATE FUNCTION public.tg_set_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.updated_at=now(); RETURN NEW; END $$;
    GRANT USAGE ON SCHEMA public,auth TO anon,authenticated,service_role;
    INSERT INTO auth.users(id) VALUES('${owner}'),('${other}');`);
  for (const sql of isolatedInputs()) await db.exec(sql);
  await db.query("INSERT INTO public.workspace_meta(user_id) VALUES($1)", [owner]);
  await db.query(
    "INSERT INTO public.oauth_clients(client_id,client_name,redirect_uris) VALUES ($1,'Example App',ARRAY[$2])",
    [client, url],
  );
  await db.query(
    `INSERT INTO public.oauth_tokens (user_id,client_id,scope,resource,access_token_hash,access_expires_at)
     VALUES($1,$2,'milo.projects.read',$3,$4,clock_timestamp()+interval '1 hour')`,
    [owner, client, MCP_RESOURCE_URL, await sha256Hex("fixture-legacy")],
  );
  await db.query(
    `INSERT INTO public.workspace_entities (user_id,collection,entity_id,data)
    VALUES ($1,'projects','garden','{"id":"garden","name":"Garden"}'),
    ($1,'projects','other','{"id":"other","name":"Hidden"}'),
    ($1,'content','guide','{"id":"guide","projectId":"garden","title":"Studio","markdown":"Example content","private":"NEVER"}')`,
    [owner],
  );
  await service();
  await unchanged();
  await root();
  await db.exec("SET pilot_disconnect.fixture='local-pglite'");
  // A pre-existing overload would make a named request ambiguous. Reject
  // it without replacing the pre-existing function or installing the triggers.
  await db.exec(
    "CREATE FUNCTION public.pilot_project_resolve(int) RETURNS int LANGUAGE sql AS $$ SELECT 41 $$",
  );
  await expect(db.exec(isolatedDesign())).rejects.toThrow(/RPC name already in use/);
  await db.exec("ROLLBACK");
  expect(await direct("SELECT public.pilot_project_resolve(1)", [])).toBe(41);
  expect(await direct("SELECT to_regnamespace('pilot_oauth') IS NULL", [])).toBe(true);
  await db.exec("DROP FUNCTION public.pilot_project_resolve(int) RESTRICT");
  await db.exec(isolatedDesign());
  await verifyProcedures();
  await service();
}, 60000);
afterAll(async () => {
  await db.close();
  expect(unexpected).not.toHaveBeenCalled();
});
it("keeps the existing credential store working and disallows cross-channel access", async () => {
  await unchanged();
  expect(
    await direct("SELECT has_schema_privilege('service_role','pilot_oauth','USAGE')", []),
  ).toBe(false);
  expect(
    await direct(
      "SELECT has_function_privilege('service_role','pilot_bound.mint(uuid,text,text,text,text,text,text,text)','EXECUTE')",
      [],
    ),
  ).toBe(false);
  expect((await post("fixture-legacy")).status).toBe(401);
  const input = await ask();
  for (const bad of [
    { resource: MCP_RESOURCE_URL },
    { client_id: "other" },
    { redirect_uri: url + "&code=foo" },
    { redirect_uri: "https://other.example/callback" },
    { state: "" },
    { scope: "milo.content.read" },
    { scope: scope + " milo.projects.read" },
    { scope: scope + " milo.content.write" },
    { code_challenge_method: "plain" },
    { owner },
  ])
    expect(await beginProjectRequest({ ...input, ...bad }, one)).toBeNull();
});
it("denies mismatched, stale or cancelled callbacks without an authorization code", async () => {
  const cmd = await review();
  expect(await finishProjectRequest(other, cmd, one, fresh())).toBeNull();
  expect(
    await finishProjectRequest(other, { ...cmd, expectedOwnerId: other }, one, fresh()),
  ).toBeNull();
  expect(await finishProjectRequest(owner, { ...cmd, redirectUri: url }, one, fresh())).toBeNull();
  expect(await finishProjectRequest(owner, cmd, one, AbortSignal.abort())).toBeNull();
  for (const change of [
    { clientId: "another" },
    { redirectUri: "https://other.example/callback" },
  ]) {
    const different: Scalar = async (sql, params) => {
      const result = await one(sql, params);
      return sql.includes("return_context") ? { ...(result as object), ...change } : result;
    };
    expect(await finishProjectRequest(owner, cmd, different, fresh())).toBeNull();
  }
  const cancel = { ...cmd, decision: "cancel" };
  const result = await finishProjectRequest(owner, cancel, one, fresh());
  expect(result?.receipt).toEqual(cancel);
  const back = new URL(result!.returnTo);
  expect(back.searchParams.get("state")).toBe(state);
  expect(back.searchParams.has("code")).toBe(false);
  expect(back.searchParams.get("error")).toBe("access_denied");
  expect(await finishProjectRequest(owner, cmd, one, fresh())).toBeNull();
  const altered = await review();
  await root();
  await db.query(
    "UPDATE pilot_oauth.oauth_authorization_requests SET state='replacement' WHERE id=$1",
    [altered.req],
  );
  await service();
  expect(await finishProjectRequest(owner, altered, one, fresh())).toBeNull();
});
it("runs a complete requested, approved, exchanged, read, rotated and revoked connection", async () => {
  const { exchange, target } = await allow();
  for (const bad of [
    { resource: MCP_RESOURCE_URL },
    { client_id: "other" },
    { code_verifier: "z".repeat(43) },
    { redirect_uri: "https://other.example/" },
  ])
    expect((await exchangeProjectToken({ ...exchange, ...bad }, one)).status).toBe(400);
  const result = await exchangeProjectToken(exchange, one);
  expect(result.status).toBe(200);
  if (result.status !== 200) throw Error("No successful exchange");
  expect((await exchangeProjectToken(exchange, one)).status).toBe(400);
  const { access_token: access, refresh_token: refresh } = result.body;
  expect(refresh).toBeTruthy();
  expect(result.body.scope).toBe(scope);
  expect(result.body.expires_in).toBeGreaterThan(0);
  expect(result.body.expires_in).toBeLessThanOrEqual(1800);
  expect((await post(access, "list_projects", {}, MCP_RESOURCE_URL)).status).toBe(404);
  expect(await extract(await post(access))).toEqual([{ id: "garden", name: "Garden" }]);
  expect(await extract(await post(access, "list_content"))).toEqual([]);
  const view = await records.preview(owner, {
    ...target,
    collection: "content",
    key: "guide",
  });
  if (!view) throw Error("Missing record");
  const share = { ...target, ticket: view.ticket, action: "share" };
  expect(await records.decide(owner, share)).toEqual(share);
  expect(await extract(await post(access, "get_content", { contentId: "guide" }))).toEqual(
    view.record,
  );
  expect((await (await post(access, "publish_content")).json()).error.code).toBe(-32002);
  expect(
    (await (await post(access, "list_content", { projectId: "other" })).json()).error.code,
  ).toBe(-32002);
  const again = await exchangeProjectToken(
    { ...base, grant_type: "refresh_token", refresh_token: refresh },
    one,
  );
  if (again.status !== 200) throw Error("Expected rotation");
  expect(again.body.refresh_token).not.toEqual(refresh);
  expect((await post(access)).status).toBe(401);
  expect(await extract(await post(again.body.access_token, "list_content"))).toHaveLength(1);
  expect(await records.revoke(owner, target)).toEqual(target);
  expect((await post(again.body.access_token)).status).toBe(401);
  expect(
    (
      await exchangeProjectToken(
        {
          ...base,
          grant_type: "refresh_token",
          refresh_token: again.body.refresh_token,
        },
        one,
      )
    ).status,
  ).toBe(400);
  expect(JSON.stringify(logs)).not.toMatch(
    /Example content|garden|guide|NEVER|milo_project_|[a-f0-9]{64}/,
  );
  await unchanged();
});
it("keeps read-only online grants separate from replayed offline credentials", async () => {
  const a = await allow(),
    b = await allow("milo.projects.read");
  const offline = await exchangeProjectToken(a.exchange, one);
  const online = await exchangeProjectToken(b.exchange, one);
  if (offline.status !== 200 || online.status !== 200) throw Error("Need two initial receipts");
  expect(online.body).not.toHaveProperty("refresh_token");
  const flip = {
    ...base,
    grant_type: "refresh_token",
    refresh_token: offline.body.refresh_token,
  };
  const next = await exchangeProjectToken(flip, one);
  if (next.status !== 200) throw Error("Missing replacement");
  expect((await exchangeProjectToken(flip, one)).status).toBe(400);
  expect((await post(next.body.access_token)).status).toBe(401);
  expect(await extract(await post(online.body.access_token))).toEqual([
    { id: "garden", name: "Garden" },
  ]);
  expect((await (await post(online.body.access_token, "list_content")).json()).error.code).toBe(
    -32002,
  );
  expect(await records.revoke(owner, b.target)).toEqual(b.target);
});
it("reopens two grants independently and withdraws a single ticket after the original review closes", async () => {
  const a = await allow(),
    b = await allow();
  const first = await exchangeProjectToken(a.exchange, one),
    second = await exchangeProjectToken(b.exchange, one);
  if (first.status !== 200 || second.status !== 200) throw Error("Missing grant");
  for (const target of [a.target, b.target]) {
    const view = await records.preview(owner, { ...target, collection: "content", key: "guide" });
    if (!view) throw Error("No preview");
    const action = { ...target, action: "share", ticket: view.ticket };
    expect(await records.decide(owner, action)).toEqual(action);
  }
  const manage = projectManagementService(one);
  const request = { expectedOwnerId: owner, limit: 1, after: null };
  expect(await manage.connections(other, request)).toBeNull();
  expect(
    (await manage.connections(other, { ...request, expectedOwnerId: other }))?.connections,
  ).toEqual([]);
  const found = new Set<string>();
  let cursor: string | null = null;
  for (let page = 0; page < 20; page++) {
    const view = await manage.connections(owner, { ...request, after: cursor });
    if (!view) throw Error("Missing connections");
    expect(view.connections.length).toBeLessThanOrEqual(1);
    for (const row of view.connections) {
      expect(found.has(row.grantId)).toBe(false);
      found.add(row.grantId);
    }
    if (!view.next) break;
    cursor = view.next;
  }
  expect(found.has(a.target.grantId) && found.has(b.target.grantId)).toBe(true);
  const page = await manage.tickets(owner, { ...request, ...a.target });
  if (!page) throw Error("No ticket list");
  expect(page.tickets).toHaveLength(1);
  expect(page.tickets[0]).toMatchObject({ key: "guide", collection: "content", approved: true });
  expect(JSON.stringify(page)).not.toMatch(
    /Example content|Studio|NEVER|milo_project_|[a-f0-9]{64}/,
  );
  const withdraw = { ...a.target, action: "withdraw", ticket: page.tickets[0].ticket };
  expect(await manage.decide(owner, { ...withdraw, ...b.target })).toBeNull();
  expect(await manage.decide(owner, withdraw)).toEqual(withdraw);
  expect(await manage.decide(owner, withdraw)).toBeNull();
  expect((await manage.tickets(owner, { ...request, ...a.target }))?.tickets).toEqual([]);
  expect(await extract(await post(first.body.access_token, "list_content"))).toEqual([]);
  expect(await extract(await post(second.body.access_token, "list_content"))).toHaveLength(1);
  const pending = await records.preview(owner, {
    ...a.target,
    collection: "content",
    key: "guide",
  });
  const p = await manage.tickets(owner, { ...request, ...a.target });
  expect(p?.tickets[0]).toMatchObject({ ticket: pending?.ticket, approved: false });
  const cancel = { ...withdraw, ticket: pending?.ticket };
  expect(await manage.decide(owner, cancel)).toEqual(cancel);
  expect(await records.decide(owner, { ...cancel, action: "share" })).toBeNull();
  const revoke = { ...a.target, action: "revoke" };
  expect(await manage.decide(owner, revoke)).toEqual(revoke);
  expect((await post(first.body.access_token)).status).toBe(401);
  expect(await manage.tickets(owner, { ...request, ...a.target })).toBeNull();
  expect((await post(second.body.access_token)).status).toBe(200);
  expect(await manage.decide(owner, { ...revoke, ...b.target })).toEqual({
    ...revoke,
    ...b.target,
  });
  await unchanged();
});
it("meters a pending request, code exchange and refresh without recording credentials", async () => {
  const events: ProjectEndpointEvent[] = [];
  const counters = vi.fn(async (_bucket: string, _key: string, _time: string) => 1);
  const endpoint = {
    one,
    bump: counters,
    sourceKey: "fixture-network",
    audit: async (e: ProjectEndpointEvent) => {
      events.push(e);
    },
  };
  const request = await projectEndpoint(
    "authorization",
    new Request(PROJECT_AUTHORIZATION_URL + "?" + new URLSearchParams(await ask())),
    endpoint,
  );
  expect(request.status).toBe(200);
  const init = await request.json();
  expect(Object.keys(init).sort()).toEqual(["clientId", "req"]);
  const view = await consent.prepare(
    owner,
    { ...init, expectedOwnerId: owner, projectId: "garden" },
    new Date(Date.now() + 1_800_000).toISOString(),
  );
  if (!view) throw Error("No preview");
  const completion = await finishProjectRequest(
    owner,
    {
      expectedOwnerId: owner,
      req: init.req,
      handle: view.candidate.handle,
      reviewVersion: view.reviewVersion,
      decision: "allow",
    },
    one,
    fresh(),
  );
  if (!completion) throw Error("No receipt");
  const code = new URL(completion.returnTo).searchParams.get("code")!;
  const swap = (params: Record<string, string>) =>
    projectEndpoint(
      "token",
      new Request(PROJECT_TOKEN_URL, {
        method: "POST",
        body: new URLSearchParams({ ...base, ...params }),
      }),
      endpoint,
    );
  const result = await swap({
    code,
    code_verifier: verifier,
    redirect_uri: url,
    grant_type: "authorization_code",
  });
  expect(result.headers.get("cache-control")).toBe("no-store");
  expect(result.status).toBe(200);
  const minted = await result.json();
  const rotated = await swap({ grant_type: "refresh_token", refresh_token: minted.refresh_token });
  expect(rotated.status).toBe(200);
  expect((await post(minted.access_token)).status).toBe(401);
  expect(await extract(await post((await rotated.json()).access_token))).toEqual([
    { id: "garden", name: "Garden" },
  ]);
  expect(events.map((e) => e.outcome)).toEqual(["accepted", "accepted", "accepted"]);
  expect(counters.mock.calls.map((c) => c[0])).toEqual([
    "token_ip",
    "token_client",
    "token_ip",
    "token_client",
    "token_ip",
    "token_client",
  ]);
  expect(JSON.stringify([events, counters.mock.calls])).not.toMatch(
    /sample_app|fixture-network|milo_project_|pkce_example|client.example/,
  );
  expect(
    await records.revoke(owner, { expectedOwnerId: owner, grantId: completion.grantId }),
  ).toBeTruthy();
  await unchanged();
});

it("guards owner decisions separately from connector requests and keeps withdrawal available during rollback", async () => {
  const actions: unknown[] = [];
  const request = new Request("https://milogrowth.com/review", {
    method: "POST",
    headers: { origin: "https://milogrowth.com", "sec-fetch-site": "same-origin" },
  });
  const host = {
    request,
    context: { userId: owner },
    acceptingNewGrants: true,
    one: vi.fn(one),
    audit: async (e: unknown) => {
      actions.push(e);
    },
  };
  const init = await beginProjectRequest(await ask(), one);
  const selection = { ...init, expectedOwnerId: owner, projectId: "garden" };
  const otherOrigin = new Request(request, { headers: { origin: "https://other.example" } });
  const otherSite = new Request(request, {
    headers: { origin: "https://milogrowth.com", "sec-fetch-site": "cross-site" },
  });
  for (const change of [
    { request: otherOrigin },
    { request: otherSite },
    { context: { userId: other } },
    { context: null },
    { acceptingNewGrants: false },
  ])
    expect(await ownerOperation("prepare", selection, { ...host, ...change })).toBeNull();
  expect(
    await ownerOperation("manage", { ...selection, grantId: randomUUID(), action: "allow" }, host),
  ).toBeNull();
  expect(host.one).not.toHaveBeenCalled();
  const view = await ownerOperation("prepare", selection, host);
  if (!view || !("candidate" in view)) throw Error("No review");
  const cmd = {
    expectedOwnerId: owner,
    req: view.req,
    handle: view.candidate.handle,
    reviewVersion: view.reviewVersion,
    decision: "allow",
  };
  expect(await ownerOperation("finish", cmd, { ...host, context: { userId: other } })).toBeNull();
  const accepted = await ownerOperation("finish", cmd, host);
  if (!accepted || !("returnTo" in accepted) || !accepted.grantId) throw Error("Approval missing");
  const target = { expectedOwnerId: owner, grantId: accepted.grantId };
  const issued = await exchangeProjectToken(
    {
      ...base,
      grant_type: "authorization_code",
      code: new URL(accepted.returnTo).searchParams.get("code"),
      redirect_uri: url,
      code_verifier: verifier,
    },
    one,
  );
  if (issued.status !== 200) throw Error("Code rejected");
  const item = await ownerOperation(
    "preview",
    { ...target, collection: "content", key: "guide" },
    host,
  );
  if (!item || !("record" in item)) throw Error("No item");
  const decision = { ...target, action: "share", ticket: item.ticket };
  expect(await ownerOperation("record", decision, host)).toEqual(decision);
  const off = { ...host, acceptingNewGrants: false };
  expect(await ownerOperation("record", decision, off)).toBeNull();
  const page = { expectedOwnerId: owner, after: null, limit: 10 };
  expect(await ownerOperation("connections", page, off)).toBeTruthy();
  expect(await ownerOperation("tickets", { ...target, ...page }, off)).toBeTruthy();
  const withdraw = { ...decision, action: "withdraw" };
  expect(await ownerOperation("manage", withdraw, off)).toEqual(withdraw);
  expect(await extract(await post(issued.body.access_token, "list_content"))).toEqual([]);
  const revoke = { ...target, action: "revoke" };
  expect(await ownerOperation("manage", revoke, off)).toEqual(revoke);
  expect((await post(issued.body.access_token)).status).toBe(401);
  expect(JSON.stringify(actions)).not.toMatch(/sample_app|guide|garden|milo_project_|[a-f0-9]{8}-/);
  await unchanged();
});

it("requires fresh project and record decisions after a rename, including a return to the original label", async () => {
  const changeName = async (name: string) => {
    await root();
    await db.exec(
      `SET ROLE authenticated; SET request.jwt.claim.role='authenticated'; SET request.uid='${owner}'`,
    );
    try {
      const row = {
        collection: "projects",
        entity_id: "garden",
        ord: 0,
        data: { id: "garden", name },
      };
      await direct(
        "SELECT public.apply_workspace_entity_batch($1,$2::jsonb,'[]'::jsonb,'{}'::jsonb,NULL)",
        [owner, JSON.stringify([row])],
      );
    } finally {
      await db.exec("RESET ROLE; RESET request.uid");
      await service();
    }
  };
  const connect = async (name: string) => {
    const { target, exchange } = await allow();
    const minted = await exchangeProjectToken(exchange, one);
    if (minted.status !== 200) throw Error("No credential");
    const { access_token: access, refresh_token: refresh } = minted.body;
    expect(await extract(await post(access))).toEqual([{ id: "garden", name }]);
    expect(await extract(await post(access, "list_content"))).toEqual([]);
    const read = () => post(access, "get_content", { contentId: "guide" });
    expect((await (await read()).json()).error.code).toBe(-32002);
    const item = await records.preview(owner, { ...target, collection: "content", key: "guide" });
    if (!item) throw Error("No preview");
    expect(item.name).toBe(name);
    const share = { ...target, action: "share", ticket: item.ticket };
    expect(await records.decide(owner, share)).toEqual(share);
    expect(await extract(await read())).toEqual(item.record);
    return { access, refresh, read, target };
  };
  const original = await connect("Garden");
  const pending = await review();
  const unspent = await allow();
  const waiting = await allow();
  expect((await exchangeProjectToken(waiting.exchange, one)).status).toBe(200);
  const ticket = await records.preview(owner, {
    ...waiting.target,
    collection: "content",
    key: "guide",
  });
  if (!ticket) throw Error("No pending ticket");
  const checkOld = async () => {
    expect((await post(original.access)).status).toBe(401);
    expect((await original.read()).status).toBe(401);
    expect(await finishProjectRequest(owner, pending, one, fresh())).toBeNull();
    expect((await exchangeProjectToken(unspent.exchange, one)).status).toBe(400);
    expect(
      (
        await exchangeProjectToken(
          { ...base, grant_type: "refresh_token", refresh_token: original.refresh },
          one,
        )
      ).status,
    ).toBe(400);
    expect(
      await records.decide(owner, { ...waiting.target, action: "share", ticket: ticket.ticket }),
    ).toBeNull();
  };
  await changeName("Garden Studio");
  await checkOld();
  const second = await connect("Garden Studio");
  await changeName("Garden");
  await checkOld();
  expect((await second.read()).status).toBe(401);
  const current = await connect("Garden");
  for (const prior of [original, unspent, waiting, second]) {
    expect(prior.target.grantId).not.toBe(current.target.grantId);
    expect(await records.revoke(owner, prior.target)).toEqual(prior.target);
    expect((await extract(await current.read())).id).toBe("guide");
  }
  expect(await records.revoke(owner, current.target)).toEqual(current.target);
  await unchanged();
});

it("removes only a permanently deleted owner's private receipts and leaves other requests alone", async () => {
  const sibling = await allow();
  const valid = await exchangeProjectToken(sibling.exchange, one);
  if (valid.status !== 200) throw Error("No sibling token");
  const siblingActive = async () => {
    expect(await extract(await post(valid.body.access_token))).toEqual([
      { id: "garden", name: "Garden" },
    ]);
    await unchanged();
  };
  await root();
  await db.query("INSERT INTO public.workspace_meta(user_id) VALUES($1)", [other]);
  await db.query(
    `INSERT INTO public.workspace_entities (user_id,collection,entity_id,data)
    VALUES ($1,'projects','garden','{"id":"garden","name":"Other"}'),
    ($1,'content','guide','{"id":"guide","projectId":"garden","title":"Other guide"}')`,
    [other],
  );
  await service();
  const selected = await allow(scope, other);
  const minted = await exchangeProjectToken(selected.exchange, one);
  if (minted.status !== 200) throw Error("No other token");
  const item = await records.preview(other, {
    ...selected.target,
    collection: "content",
    key: "guide",
  });
  if (!item) throw Error("No record");
  const approval = { ...selected.target, action: "share", ticket: item.ticket };
  expect(await records.decide(other, approval)).toEqual(approval);
  const read = () => post(minted.body.access_token, "get_content", { contentId: "guide" });
  expect((await extract(await read())).title).toBe("Other guide");
  const waiting = await review(scope, other);
  const unspent = await allow(scope, other);
  const unclaimed = await beginProjectRequest(await ask(), one);
  if (!unclaimed) throw Error("Missing unclaimed request");
  const current = async () => {
    await root();
    const counts = await direct(
      `SELECT jsonb_build_array(
      (SELECT count(*) FROM pilot_disconnect.pair WHERE owner_id=$1),
      (SELECT count(*) FROM pilot_oauth.oauth_authorization_requests WHERE review_owner=$1),
      (SELECT count(*) FROM pilot_oauth.oauth_authorization_codes WHERE user_id=$1),
      (SELECT count(*) FROM pilot_oauth.oauth_consents WHERE user_id=$1),
      (SELECT count(*) FROM pilot_oauth.oauth_tokens WHERE user_id=$1),
      (SELECT count(*) FROM pilot_bound.review WHERE owner_id=$1),
      (SELECT count(*) FROM pilot_bound.issued WHERE grant_id=$2),
      (SELECT count(*) FROM pilot_life.record_choice WHERE owner_id=$1),
      (SELECT count(*) FROM pilot_life.choice WHERE owner_id=$1),
      (SELECT count(*) FROM pilot_life.project WHERE owner_id=$1))`,
      [other, selected.target.grantId],
    );
    expect(
      await direct(
        "SELECT review_owner IS NULL FROM pilot_oauth.oauth_authorization_requests WHERE id=$1",
        [unclaimed.req],
      ),
    ).toBe(true);
    await service();
    return counts;
  };
  const full = [1, 3, 2, 2, 1, 3, 1, 1, 3, 1];
  expect(await current()).toEqual(full);
  const erase = async () => {
    await root();
    await db.query("DELETE FROM auth.users WHERE id=$1", [other]);
    await service();
  };
  await db.exec("BEGIN");
  await erase();
  expect(await current()).toEqual(full.map(() => 0));
  await db.exec("ROLLBACK");
  expect(await current()).toEqual(full);
  expect((await extract(await read())).title).toBe("Other guide");
  await erase();
  expect(await current()).toEqual(full.map(() => 0));
  await siblingActive();
  expect((await read()).status).toBe(401);
  expect((await exchangeProjectToken(unspent.exchange, one)).status).toBe(400);
  expect(
    (
      await exchangeProjectToken(
        { ...base, grant_type: "refresh_token", refresh_token: minted.body.refresh_token },
        one,
      )
    ).status,
  ).toBe(400);
  expect(await finishProjectRequest(other, waiting, one, fresh())).toBeNull();
  await root();
  await db.query("INSERT INTO auth.users(id) VALUES($1)", [other]);
  await service();
  expect((await read()).status).toBe(401);
  const select = (req: string) =>
    consent.prepare(
      owner,
      { clientId: client, req, expectedOwnerId: owner, projectId: "garden" },
      new Date(Date.now() + 1_800_000).toISOString(),
    );
  expect(await select(waiting.req)).toBeNull();
  expect(await select(unclaimed.req)).toBeTruthy();
  await siblingActive();
  expect(await records.revoke(owner, sibling.target)).toEqual(sibling.target);
});

it("blocks suspended sessions and preserves an explicit revocation after reinstatement", async () => {
  const a = await allow(),
    b = await allow();
  const first = await exchangeProjectToken(a.exchange, one),
    second = await exchangeProjectToken(b.exchange, one);
  if (first.status !== 200 || second.status !== 200) throw Error("Missing grants");
  const pending = await review();
  await root();
  await db.query("UPDATE auth.users SET banned_until=now()+interval '1 hour' WHERE id=$1", [owner]);
  await service();
  expect((await post(first.body.access_token)).status).toBe(401);
  expect((await post(second.body.access_token)).status).toBe(401);
  expect(await finishProjectRequest(owner, pending, one, fresh())).toBeNull();
  expect(await records.revoke(owner, a.target)).toEqual(a.target);
  await root();
  await db.query("UPDATE auth.users SET banned_until=NULL WHERE id=$1", [owner]);
  await service();
  expect((await post(first.body.access_token)).status).toBe(401);
  expect((await post(second.body.access_token)).status).toBe(200);
  expect(await records.revoke(owner, b.target)).toEqual(b.target);
  await unchanged();
});

it("retains the owner controls and current read when a dependency blocks teardown", async () => {
  const choice = await allow();
  const minted = await exchangeProjectToken(choice.exchange, one);
  if (minted.status !== 200) throw Error("No credential");
  const reviews = projectManagementService(one);
  const page = { expectedOwnerId: owner, limit: 50, after: null };
  const known = await reviews.connections(owner, page);
  expect(known?.connections.some((c) => c.grantId === choice.target.grantId)).toBe(true);
  const before = await review();
  await root();
  await db.exec("CREATE VIEW public.fixture_dependency AS SELECT id FROM pilot_oauth.oauth_tokens");
  await expect(db.exec(isolatedRollback())).rejects.toThrow(/other objects depend/);
  await db.exec("ROLLBACK");
  await service();
  expect(await reviews.connections(owner, page)).toEqual(known);
  expect((await reviews.tickets(owner, { ...choice.target, ...page }))?.tickets).toEqual([]);
  const cancellation = await finishProjectRequest(
    owner,
    { ...before, decision: "cancel" },
    one,
    fresh(),
  );
  expect(cancellation?.receipt.decision).toBe("cancel");
  expect(await extract(await post(minted.body.access_token))).toEqual([
    { id: "garden", name: "Garden" },
  ]);
  const remove = { ...choice.target, action: "revoke" };
  expect(await reviews.decide(owner, remove)).toEqual(remove);
  expect((await post(minted.body.access_token)).status).toBe(401);
  await unchanged();
  await root();
  await db.exec("DROP VIEW public.fixture_dependency RESTRICT");
  await service();
});

it("keeps all service methods intact when an RPC dependency blocks removal", async () => {
  await root();
  await db.exec(
    "CREATE VIEW public.rpc_dependency AS SELECT public.pilot_project_review(NULL,NULL,NULL) AS sample",
  );
  await expect(db.exec(isolatedRollback())).rejects.toThrow(/other objects depend/);
  await db.exec("ROLLBACK");
  await verifyProcedures();
  await db.exec("DROP VIEW public.rpc_dependency RESTRICT");
  await service();
  const choice = await allow();
  expect(await records.revoke(owner, choice.target)).toEqual(choice.target);
  await unchanged();
});

it("removes the isolated fixture without touching the old token or the project records", async () => {
  await root();
  expect(used).toEqual(new Set(procedures.keys()));
  await db.exec(isolatedRollback());
  expect(
    await direct(
      "SELECT count(*)::int FROM pg_proc WHERE pronamespace='public'::regnamespace AND proname ~ '^pilot_project_'",
      [],
    ),
  ).toBe(0);
  expect(await direct("SELECT to_regnamespace('pilot_oauth') IS NULL", [])).toBe(true);
  expect(
    await direct("SELECT count(*)::int FROM public.workspace_entities WHERE user_id=$1", [owner]),
  ).toBe(3);
  await service();
  await unchanged();
});
