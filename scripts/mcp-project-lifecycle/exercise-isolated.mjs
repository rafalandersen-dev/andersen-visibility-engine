import { PGlite } from "@electric-sql/pglite";
import assert from "node:assert/strict";
import {
  PROJECT_RESOURCE,
  isolatedInputs,
  isolatedDesign,
  isolatedRollback,
} from "./isolated-design.mjs";

// Executed in a brand new in-memory database. No accounts, network or secrets.
const db = new PGlite();
const owner = "00000000-0000-4000-8000-000000000001";
const client = "shared_app",
  redirect = "https://client.example/callback";
const scope = "milo.content.read milo.projects.read offline_access",
  challenge = "A".repeat(43);
const old = "https://milogrowth.com/api/mcp";
let n = 0;
const tag = () => (++n).toString(16).padStart(64, "0");
const legacyCode = tag(),
  legacyAccess = tag(),
  legacyRefresh = tag();
const exec = (sql) => db.exec(sql);
const one = async (s, params = []) => {
  const { rows } = await db.query(s, params);
  assert.equal(rows.length, 1);
  assert.equal(Object.keys(rows[0]).length, 1);
  return Object.values(rows[0])[0];
};
const service = () => exec("RESET ROLE; SET ROLE service_role");
const root = () => exec("RESET ROLE");
const legacyTables = [
  "clients",
  "authorization_requests",
  "authorization_codes",
  "consents",
  "tokens",
  "audit_log",
];
async function snapshot() {
  await root();
  const result = {};
  for (const name of legacyTables)
    result[name] = await one("SELECT jsonb_agg(t ORDER BY id) FROM public.oauth_" + name + " t");
  result.acl =
    await one(`SELECT jsonb_agg(jsonb_build_array(oid,relname,relacl,relrowsecurity) ORDER BY oid)
    FROM pg_class WHERE relnamespace='public'::regnamespace AND relname LIKE 'oauth_%'`);
  result.rotation = await one(`SELECT jsonb_build_array(oid,proacl,pg_get_functiondef(oid))
    FROM pg_proc WHERE oid='public.consume_refresh_token(text,timestamptz)'::regprocedure`);
  result.triggers = await one(`SELECT jsonb_agg(pg_get_triggerdef(oid) ORDER BY oid)
    FROM pg_trigger WHERE tgrelid='public.workspace_entities'::regclass`);
  return result;
}
async function legacyWorks(before, active) {
  const current = await snapshot();
  const { triggers, ...expected } = before;
  if (active) {
    // The project foreign key adds two internal triggers alongside the three explicit ones.
    assert.equal(current.triggers.length, triggers.length + 5);
    assert.deepEqual(current.triggers.slice(0, triggers.length), triggers);
  } else assert.deepEqual(current.triggers, triggers);
  delete current.triggers;
  assert.deepEqual(current, expected);
  await service();
  assert.equal(await one("SELECT access_token_hash FROM public.oauth_tokens"), legacyAccess);
  // Exercise the existing service write and rotation contracts without changing the markers.
  await exec("BEGIN");
  assert.equal(
    await one("UPDATE public.oauth_consents SET revoked_at=now() RETURNING scope"),
    scope,
  );
  assert.equal(
    await one("SELECT public.consume_refresh_token($1,clock_timestamp())", [legacyRefresh]),
    true,
  );
  await exec("ROLLBACK");
  for (const role of ["anon", "authenticated"]) {
    await exec("RESET ROLE; SET ROLE " + role);
    await assert.rejects(
      one("SELECT access_token_hash FROM public.oauth_tokens"),
      /permission denied/,
    );
    if (active)
      await assert.rejects(
        one("SELECT pilot_bound.resolve($1)", [legacyAccess]),
        /permission denied/,
      );
  }
  await root();
}
const request = (perms = scope, url = redirect, proof = challenge) =>
  one("SELECT pilot_bound.request($1,$2,$3,$4,$5)", [client, url, perms, proof, "test-state"]);
const prepare = (id) =>
  one("SELECT pilot_bound.prepare($1,'chosen',$2,$3,clock_timestamp()+interval '20 minutes')", [
    owner,
    client,
    id,
  ]);
const resolve = (access) => one("SELECT pilot_bound.resolve($1)", [access]);
const exchange = (source, access, refresh, rotate = false, audience = PROJECT_RESOURCE) =>
  one("SELECT pilot_bound.exchange($1,$2,$3,$4,$5,$6,$7,$8,$9)", [
    client,
    rotate ? "refresh_token" : "authorization_code",
    source,
    access,
    refresh,
    rotate ? null : redirect,
    rotate ? null : challenge,
    audience,
    scope,
  ]);
async function seed() {
  await exec(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
    CREATE SCHEMA auth;
    CREATE TABLE auth.users(id uuid PRIMARY KEY, deleted_at timestamptz, banned_until timestamptz);
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT nullif(current_setting('request.uid',true),'')::uuid $$;
    CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql AS $$ SELECT nullif(current_setting('request.jwt.claim.role',true),'') $$;
    CREATE FUNCTION public.has_role(uuid,text) RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
    CREATE FUNCTION public.tg_set_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.updated_at=now(); RETURN NEW; END $$;
    GRANT USAGE ON SCHEMA public,auth TO anon,authenticated,service_role;
    INSERT INTO auth.users(id) VALUES ('${owner}');`);
  for (const sql of isolatedInputs()) await exec(sql);
  await exec(`INSERT INTO public.workspace_meta(user_id) VALUES('${owner}');
    INSERT INTO public.workspace_entities (user_id,collection,entity_id,data)
    VALUES ('${owner}','projects','chosen','{"id":"chosen","name":"Example project"}'),
           ('${owner}','content','sample','{"id":"sample","projectId":"chosen","title":"Evidence","private":"hidden"}');
    SET ROLE service_role;
    INSERT INTO public.oauth_clients(client_id,client_name,redirect_uris)
      VALUES ('${client}','Shared application',ARRAY['${redirect}']);
    INSERT INTO public.oauth_authorization_requests(client_id,redirect_uri,scope,code_challenge,resource,expires_at)
      VALUES ('${client}','${redirect}','${scope}','${challenge}','${old}',now()+interval '10 minutes');
    INSERT INTO public.oauth_authorization_codes(code_hash,client_id,user_id,redirect_uri,scope,code_challenge,resource,expires_at)
      VALUES ('${legacyCode}','${client}','${owner}','${redirect}','${scope}','${challenge}','${old}',now()+interval '5 minutes');
    INSERT INTO public.oauth_tokens(user_id,client_id,access_token_hash,refresh_token_hash,scope,resource,access_expires_at,refresh_expires_at)
      VALUES ('${owner}','${client}','${legacyAccess}','${legacyRefresh}','${scope}','${old}',now()+interval '1 hour',now()+interval '1 day');
    INSERT INTO public.oauth_consents(user_id,client_id,scope) VALUES ('${owner}','${client}','${scope}');
    INSERT INTO public.oauth_audit_log(user_id,client_id,event) VALUES ('${owner}','${client}','legacy-marker');
    RESET ROLE;`);
  return snapshot();
}

try {
  const setup = isolatedDesign(),
    remove = isolatedRollback();
  assert.equal(isolatedDesign(), setup);
  assert.equal(isolatedRollback(), remove);
  const before = await seed();
  await legacyWorks(before, false);
  await assert.rejects(exec(setup), /disposable isolated fixture required/);
  await exec("ROLLBACK; SET pilot_disconnect.fixture='local-pglite'");
  await exec(setup);
  await legacyWorks(before, true);
  console.log("OK deterministic setup, missing marker denied, existing rows and grants intact");
  await service();
  for (const table of legacyTables.slice(1, 5))
    await assert.rejects(
      one("SELECT count(*) FROM pilot_oauth.oauth_" + table),
      /permission denied/,
    );
  await assert.rejects(
    one("SELECT pilot_bound.mint($1,$2,'authorization_code',$3,$4,$5,$6,$7)", [
      owner,
      client,
      legacyCode,
      tag(),
      tag(),
      redirect,
      challenge,
    ]),
    /permission denied/,
  );
  assert.equal(await prepare(before.authorization_requests[0].id), null);
  assert.equal(await resolve(legacyAccess), null);
  assert.equal(await exchange(legacyCode, tag(), tag()), null);
  assert.equal(await exchange(legacyRefresh, tag(), tag(), true), null);
  for (const bad of [
    null,
    "",
    "milo.content.read",
    scope + " milo.projects.read",
    scope + " milo.insights.read",
    scope + "  milo.authority.read",
  ])
    assert.equal(await request(bad), null);
  assert.equal(await request(scope, redirect + "/"), null);
  assert.equal(await request(scope, redirect, "short"), null);
  const id = await request();
  assert.ok(id);
  const review = await prepare(id);
  assert.equal(review.resource, PROJECT_RESOURCE);
  assert.equal(review.scope, scope);
  const code = tag(),
    access = tag(),
    refresh = tag();
  const grant = await one("SELECT pilot_bound.approve($1,'chosen',$2,$3,$4,$5)", [
    owner,
    client,
    id,
    review.handle,
    code,
  ]);
  assert.ok(grant);
  assert.equal(await exchange(code, access, refresh, false, old), null);
  assert.equal((await exchange(code, access, refresh)).scope, scope);
  assert.equal(await exchange(code, tag(), tag()), null);
  assert.equal((await resolve(access)).grantId, grant);
  assert.equal(
    await one("SELECT public.consume_refresh_token($1,clock_timestamp())", [refresh]),
    null,
  );
  const row = await one("SELECT pilot_bound.preview($1,$2,'content','sample')", [owner, grant]);
  assert.equal(
    await one("SELECT pilot_bound.decide($1,$2,$3,true)", [owner, grant, row.ticket]),
    true,
  );
  const next = tag(),
    rotated = tag();
  assert.equal((await exchange(refresh, next, rotated, true)).scope, scope);
  assert.equal(await resolve(access), null);
  const projection = await one(
    "SELECT pilot_bound.project_read($1,'chosen',$2,$3,$4,'get_content','sample')",
    [owner, client, grant, next],
  );
  assert.deepEqual(projection.content, [{ id: "sample", projectId: "chosen", title: "Evidence" }]);
  await one("SELECT pilot_bound.disconnect($1,$2)", [owner, client]);
  assert.equal(await resolve(next), null);
  assert.equal(await exchange(rotated, tag(), tag(), true), null);
  await legacyWorks(before, true);
  console.log(
    "OK project consent, exchange, audience, owner decision, projected read, refresh and disconnect",
  );
  await assert.rejects(
    exec("UPDATE pilot_oauth.oauth_tokens SET resource='" + old + "'"),
    /violates check constraint/,
  );
  await exec("CREATE VIEW public.test_dependency AS SELECT id FROM pilot_oauth.oauth_tokens");
  await assert.rejects(exec(remove), /other objects depend/);
  await exec("ROLLBACK; DROP VIEW public.test_dependency");
  await legacyWorks(before, true);
  await exec(remove);
  assert.equal(
    await one(
      "SELECT count(*)::int FROM pg_namespace WHERE nspname IN ('pilot_oauth','pilot_disconnect','pilot_life','pilot_bound')",
    ),
    0,
  );
  await legacyWorks(before, false);
  console.log(
    "OK rollback blocked external dependency, then removed only fixture objects, legacy writes and rotation preserved",
  );
} finally {
  await db.close();
}
