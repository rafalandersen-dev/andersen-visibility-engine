import { PGlite } from "@electric-sql/pglite";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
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
const one: Scalar = async (sql, params) => {
  const { rows } = await db.query<Record<string, unknown>>(sql, [...params]);
  if (rows.length !== 1 || Object.keys(rows[0]).length !== 1) throw Error("Receipt");
  return Object.values(rows[0])[0];
};
const service = () =>
  db.exec("RESET ROLE;SET ROLE service_role;SET request.jwt.claim.role='service_role'");
const root = () => db.exec("RESET ROLE");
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
async function review(permissions = scope) {
  const init = await beginProjectRequest(await ask(permissions), one);
  if (!init) throw Error("No authorization request");
  const view = await consent.prepare(
    owner,
    { ...init, expectedOwnerId: owner, projectId: "garden" },
    new Date(Date.now() + 1_800_000).toISOString(),
  );
  if (!view) throw Error("No project review");
  expect(JSON.stringify(view)).not.toContain(state);
  expect(JSON.stringify(view)).not.toContain(url);
  return {
    expectedOwnerId: owner,
    req: init.req,
    handle: view.candidate.handle,
    reviewVersion: view.reviewVersion,
    decision: "allow",
  };
}
async function allow(permissions = scope) {
  const command = await review(permissions);
  const completed = await finishProjectRequest(owner, command, one, fresh());
  if (!completed?.grantId) throw Error("Expected approval");
  expect(completed.receipt).toEqual(command);
  const destination = new URL(completed.returnTo);
  expect(destination.origin + destination.pathname).toBe("https://client.example/callback");
  expect(destination.searchParams.get("state")).toBe(state);
  expect(destination.searchParams.get("theme")).toBe("light");
  const code = destination.searchParams.get("code");
  if (!code) throw Error("Expected code");
  expect(JSON.stringify(completed.receipt)).not.toContain(code);
  expect(await finishProjectRequest(owner, command, one, fresh())).toBeNull();
  const exchange = {
    ...base,
    code,
    grant_type: "authorization_code",
    redirect_uri: url,
    code_verifier: verifier,
  };
  return {
    exchange,
    target: { grantId: completed.grantId, expectedOwnerId: owner },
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
    await one(
      "SELECT count(*)::int FROM public.oauth_tokens WHERE revoked_at IS NULL AND rotated_at IS NULL AND access_token_hash=$1",
      [await sha256Hex("fixture-legacy")],
    ),
  ).toBe(1);
  expect(await one("SELECT count(*)::int FROM public.oauth_tokens", [])).toBe(1);
  expect(await one("SELECT count(*)::int FROM public.oauth_authorization_requests", [])).toBe(0);
  expect(await one("SELECT count(*)::int FROM public.oauth_authorization_codes", [])).toBe(0);
  expect(await one("SELECT count(*)::int FROM public.oauth_consents", [])).toBe(0);
  expect(
    await one(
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
  await db.exec(isolatedDesign());
  await db.exec(readFileSync("scripts/mcp-project-lifecycle/return-design.sql", "utf8"));
  await service();
}, 60000);
afterAll(async () => {
  await db.close();
  expect(unexpected).not.toHaveBeenCalled();
});
it("keeps the existing credential store working and disallows cross-channel access", async () => {
  await unchanged();
  expect(await one("SELECT has_schema_privilege('service_role','pilot_oauth','USAGE')", [])).toBe(
    false,
  );
  expect(
    await one(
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
it("removes the isolated fixture without touching the old token or the project records", async () => {
  await root();
  await db.exec("DROP FUNCTION pilot_bound.return_context(uuid,uuid,uuid) RESTRICT");
  await db.exec(isolatedRollback());
  expect(await one("SELECT to_regnamespace('pilot_oauth') IS NULL", [])).toBe(true);
  expect(
    await one("SELECT count(*)::int FROM public.workspace_entities WHERE user_id=$1", [owner]),
  ).toBe(3);
  await service();
  await unchanged();
});
