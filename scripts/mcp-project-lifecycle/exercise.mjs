import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { readFileSync, readdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
const db = new PGlite();
const owner = "00000000-0000-4000-8000-000000000001";
const other = "00000000-0000-4000-8000-000000000002";
const client = "client_local";
const sql = async (s, params = []) => (await db.query(s, params)).rows;
const scalar = async (s, p = []) => Object.values((await sql(s, p))[0])[0];
const exec = (s) => db.exec(s);
const source = (prefix) => {
  const dir = fileURLToPath(new URL("../../supabase/migrations/", import.meta.url));
  const names = readdirSync(dir).filter((n) => n.startsWith(prefix));
  assert.equal(names.length, 1);
  return readFileSync(dir + names[0], "utf8");
};
const profile = (id, name = "Trial " + id) => ({
  id,
  name,
  websiteUrl: "https://example.com",
  businessName: "Studio " + id,
  description: "Original",
});
const service = () =>
  exec("RESET ROLE; SET ROLE service_role; SET request.jwt.claim.role='service_role'");
const asOwner = () =>
  exec(
    "RESET ROLE; SET ROLE authenticated; SET request.jwt.claim.role='authenticated'; SET request.uid='" +
      owner +
      "'",
  );
const root = () => exec("RESET ROLE; RESET request.uid; RESET request.jwt.claim.role;");
const insert = async (id, account = owner, data = profile(id)) =>
  sql(
    "INSERT INTO public.workspace_entities(user_id,collection,entity_id,data) VALUES($1,'projects',$2,$3)",
    [account, id, data],
  );
const erase = async (id) =>
  sql(
    "DELETE FROM public.workspace_entities WHERE user_id=$1 AND collection='projects' AND entity_id=$2",
    [owner, id],
  );
const update = async (id, data) =>
  sql(
    "UPDATE public.workspace_entities SET data=$3 WHERE user_id=$1 AND collection='projects' AND entity_id=$2",
    [owner, id, data],
  );
const batch = async (id, data, remove = false) =>
  scalar("SELECT public.apply_workspace_entity_batch($1,$2::jsonb,$3::jsonb,'{}'::jsonb,NULL)", [
    owner,
    JSON.stringify([{ collection: "projects", entity_id: id, ord: 0, data }]),
    JSON.stringify(remove ? [{ collection: "projects", entity_id: id }] : []),
  ]);
const prepare = async (id, opts = {}) => {
  const c = {
    account: owner,
    id,
    client,
    req: randomUUID(),
    until: new Date(Date.now() + 3600_000).toISOString(),
    ...opts,
  };
  c.handle = await scalar("SELECT pilot_life.prepare($1,$2,$3,$4,$5)", [
    c.account,
    c.id,
    c.client,
    c.req,
    c.until,
  ]);
  return c;
};
const approve = (c) =>
  scalar("SELECT pilot_life.approve($1,$2,$3,$4,$5)", [c.account, c.id, c.client, c.req, c.handle]);
const active = (c) =>
  scalar("SELECT pilot_life.active($1,$2,$3,$4)", [c.account, c.id, c.client, c.grant]);
const close = (account, id, grant) =>
  scalar("SELECT pilot_life.close($1,$2,$3)", [account, id, grant]);
const grant = async (id, opts = {}) => {
  const c = await prepare(id, opts);
  assert.ok(c.handle);
  c.grant = await approve(c);
  assert.ok(c.grant);
  assert.notEqual(c.grant, c.handle);
  assert.equal(await active(c), true);
  return c;
};
const no = async (c) => assert.equal(await active(c), false);
const denied = async (fn) => assert.rejects(fn, /permission denied/);
let count = 0;
const test = async (description, fn) => {
  await root();
  await fn();
  console.log("ok", ++count, description);
};
const oauth = async () =>
  sql(
    "SELECT to_jsonb(o) AS row FROM public.oauth_consents o UNION ALL SELECT to_jsonb(t) FROM public.oauth_tokens t ORDER BY 1",
  );
let stage = "auth stubs";
try {
  await exec(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
    CREATE SCHEMA auth;
    CREATE TABLE auth.users(id uuid PRIMARY KEY, deleted_at timestamptz, banned_until timestamptz);
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT nullif(current_setting('request.uid',true),'')::uuid $$;
    CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql AS $$ SELECT nullif(current_setting('request.jwt.claim.role',true),'') $$;
    CREATE FUNCTION public.has_role(uuid,text) RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
    CREATE FUNCTION public.tg_set_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.updated_at=now(); RETURN NEW; END $$;
    GRANT USAGE ON SCHEMA public,auth TO anon,authenticated,service_role;
    INSERT INTO auth.users(id) VALUES ('${owner}'),('${other}');`);
  for (const prefix of [
    "20260628183811",
    "20260707130000",
    "20260707140000",
    "20260708210000",
    "20260719160000",
    "20260726120000",
    "20260727100000",
    "20260730205423",
    "20260907230000",
    "20260907233000",
    "20260909140000",
    "20260909150000",
    "20260909160000",
    "20261114130000",
  ]) {
    stage = "input " + prefix;
    await exec(source(prefix));
  }
  stage = "local synthetic fixtures";
  await exec(`GRANT SELECT,INSERT,UPDATE,DELETE ON public.workspace_entities,public.workspace_meta TO authenticated;
    INSERT INTO public.workspace_meta(user_id) VALUES('${owner}'),('${other}');
    INSERT INTO public.oauth_consents(user_id,client_id,scope) VALUES('${owner}','client_local','milo.content.read');
    INSERT INTO public.oauth_tokens(user_id,client_id,access_token_hash,scope,access_expires_at)
      VALUES('${owner}','client_local','fixture-only','milo.content.read',now()+interval '1 hour');`);
  for (const id of [
    "one",
    "batch",
    "direct",
    "edit",
    "replace",
    "move",
    "revoked",
    "short",
    "draft",
    "rollback",
    "unwatched",
    "account",
  ])
    await insert(id);
  await insert("one", other);
  await insert("bad", owner, { id: "another", name: "bad id" });
  await sql(
    "INSERT INTO public.workspace_entities(user_id,collection,entity_id,data) VALUES ($1,'content','old',$2)",
    [owner, { id: "old", projectId: "batch", title: "Orphan" }],
  );
  const legacy = await oauth();
  const snapshot = () => scalar("SELECT public.read_workspace_bundle($1)", [owner]);
  const old = await snapshot();
  stage = "design";
  await exec(readFileSync(new URL("./lifecycle-design.sql", import.meta.url), "utf8"));
  stage = "tests";
  await test("no seed, backfill, workspace or OAuth rewrite", async () => {
    assert.deepEqual(await snapshot(), old);
    assert.deepEqual(await oauth(), legacy);
    for (const table of ["project", "choice"])
      assert.equal(await scalar("SELECT count(*)::int FROM pilot_life." + table), 0);
  });
  await test("only the service can invoke the four entry points, no direct data grants", async () => {
    for (const role of ["anon", "authenticated", "service_role"]) {
      await exec("RESET ROLE; SET ROLE " + role);
      for (const tab of ["project", "choice"]) {
        await denied(() => sql("SELECT * FROM pilot_life." + tab));
        await denied(() => sql("DELETE FROM pilot_life." + tab));
      }
      await denied(() => scalar("SELECT pilot_life.pin($1,'one')", [owner]));
      if (role !== "service_role") {
        const c = {
          account: owner,
          id: "one",
          client,
          req: randomUUID(),
          handle: randomUUID(),
          grant: randomUUID(),
        };
        await denied(() => prepare("one"));
        await denied(() => approve(c));
        await denied(() => active(c));
        await denied(() => close(owner, c.handle, false));
      }
    }
  });
  await test("invalid identity, missing project and unbounded expiry fail closed", async () => {
    await service();
    for (const [key, opts] of [
      ["bad", {}],
      ["none", {}],
      [".../bad", {}],
      ["one", { account: randomUUID() }],
      ["one", { client: " " }],
      ["one", { until: "infinity" }],
      ["one", { until: new Date(Date.now() - 10000) }],
      ["one", { until: new Date(Date.now() + 48 * 3600_000) }],
    ])
      assert.equal((await prepare(key, opts)).handle, null);
  });
  await test("selection cannot act as a grant or transfer between owners, clients, projects or requests", async () => {
    await service();
    const a = await prepare("one");
    assert.ok(a.handle);
    await no({ ...a, grant: a.handle });
    for (const mismatch of [
      { account: other },
      { client: "other" },
      { id: "batch" },
      { req: randomUUID() },
      { handle: randomUUID() },
    ])
      assert.equal(await approve({ ...a, ...mismatch }), null);
    assert.equal((await prepare("batch", { req: a.req })).handle, null);
    await root();
    // A rejected attempt must neither watch another project nor remove a prior watch.
    assert.deepEqual(
      await sql("SELECT project_id FROM pilot_life.project WHERE owner_id=$1", [owner]),
      [{ project_id: "one" }],
    );
    await service();
    a.grant = await approve(a);
    assert.ok(a.grant);
    assert.equal(await approve(a), null);
    assert.equal(await active(a), true);
    for (const mismatch of [
      { account: other },
      { client: "other" },
      { id: "batch" },
      { grant: randomUUID() },
    ])
      await no({ ...a, ...mismatch });
    await root();
    assert.deepEqual(await snapshot(), old);
    assert.deepEqual(await oauth(), legacy);
  });
  await test("denial is terminal, revocation only affects the owner's selected grant", async () => {
    await service();
    const denied = await prepare("revoked");
    assert.equal(await close(other, denied.handle, false), false);
    assert.equal(await close(owner, denied.handle, false), true);
    assert.equal(await approve(denied), null);
    const a = await grant("revoked");
    const b = await grant("revoked");
    assert.equal(await close(owner, a.handle, false), false);
    assert.equal(await close(other, a.grant, true), false);
    assert.equal(await active(a), true);
    assert.equal(await close(owner, a.grant, true), true);
    await no(a);
    assert.equal(await active(b), true);
    assert.equal(await close(owner, a.grant, true), false);
  });
  await test("clock expiry at approval and after granting, with no sliding extension", async () => {
    await service();
    const until = new Date(Date.now() + 1200).toISOString();
    const a = await grant("short", { until });
    const b = await prepare("short", { until });
    assert.ok(b.handle);
    await new Promise((resolve) => setTimeout(resolve, 1300));
    assert.equal(await approve(b), null);
    await no(a);
  });
  await test("suspension and soft deletion disable selection, approval and use", async () => {
    await service();
    const c = await grant("account"),
      a = await prepare("account");
    for (const state of [
      "banned_until=clock_timestamp()+interval '1 hour'",
      "deleted_at=clock_timestamp()",
    ]) {
      await root();
      await sql("UPDATE auth.users SET " + state + " WHERE id=$1", [owner]);
      await service();
      assert.equal((await prepare("account")).handle, null);
      assert.equal(await approve(a), null);
      await no(c);
      await root();
      await sql("UPDATE auth.users SET deleted_at=null,banned_until=null WHERE id=$1", [owner]);
    }
  });
  await test("same-ID replace in a real owner workspace batch invalidates old and pending access, leaves orphan inaccessible", async () => {
    await service();
    const a = await grant("batch"),
      b = await prepare("batch");
    await asOwner();
    assert.equal(Number(await batch("batch", profile("batch"), true)), 1);
    assert.equal(
      await scalar(
        "SELECT data->>'projectId' FROM workspace_entities WHERE collection='content' AND entity_id='old'",
      ),
      "batch",
    );
    await service();
    await no(a);
    assert.equal(await approve(b), null);
    assert.equal((await prepare("batch")).handle, null);
    await root();
    assert.equal(
      await scalar(
        "SELECT live_owner IS NULL FROM pilot_life.project WHERE owner_id=$1 AND project_id='batch'",
        [owner],
      ),
      true,
    );
  });
  await test("ordinary edits stay writable, non-identity updates rotate consent, distinct IDs remain independent", async () => {
    await service();
    const a = await grant("edit"),
      b = await prepare("edit"),
      peer = await grant("one");
    await asOwner();
    const doc = { ...profile("edit"), description: "Updated" };
    assert.equal(Number(await batch("edit", doc)), 2);
    assert.equal(
      await scalar(
        "SELECT data->>'description' FROM workspace_entities WHERE collection='projects' AND entity_id='edit'",
      ),
      "Updated",
    );
    await service();
    await no(a);
    assert.equal(await approve(b), null);
    assert.equal(await active(peer), true);
    const c = await grant("edit");
    await asOwner();
    assert.equal(Number(await batch("edit", doc)), 3);
    await service();
    assert.equal(await active(c), true);
    await asOwner();
    await update("edit", profile("edit"));
    await service();
    await no(a);
    await no(c);
  });
  await test("renaming with setup fields requires fresh consent and leaves a sibling usable", async () => {
    await insert("rename");
    await service();
    const old = await grant("rename"),
      pending = await prepare("rename"),
      peer = await grant("one");
    await asOwner();
    const edited = {
      ...profile("rename", "New label"),
      primaryContentLanguage: "en",
      additionalLanguages: ["da"],
    };
    await batch("rename", edited);
    await service();
    await no(old);
    assert.equal(await approve(pending), null);
    const fresh = await grant("rename");
    await asOwner();
    await batch("rename", edited);
    await service();
    assert.equal(await active(fresh), true);
    await asOwner();
    await batch("rename", profile("rename"));
    await service();
    await no(old);
    await no(fresh);
    assert.equal(await approve(pending), null);
    assert.equal(await active(peer), true);
    await grant("rename");
  });
  await test("a rename cannot hide replacement of the ID, business, site or a missing text field", async () => {
    const changes = [
      { id: "different" },
      { businessName: "Different" },
      { websiteUrl: "https://changed.example" },
      { name: null },
    ];
    for (const [i, change] of changes.entries()) {
      const key = "replacement_" + i;
      await root();
      await insert(key);
      await service();
      const old = await grant(key);
      await asOwner();
      await update(key, { ...profile(key, "New label"), ...change });
      await update(key, profile(key));
      await service();
      await no(old);
      assert.equal((await prepare(key)).handle, null);
    }
  });
  await test("invalid text temporarily blocks selection and correction always needs fresh consent", async () => {
    const key = "formatting";
    await insert(key);
    await service();
    for (const name of [
      "Trailing ",
      " Leading",
      "   ",
      "",
      "x".repeat(201),
      "control\ncharacter",
    ]) {
      const old = await grant(key),
        pending = await prepare(key);
      await asOwner();
      await batch(key, profile(key, name));
      await service();
      await no(old);
      assert.equal((await prepare(key)).handle, null);
      await asOwner();
      await batch(key, profile(key));
      await service();
      await no(old);
      assert.equal(await approve(pending), null);
      const fresh = await grant(key);
      assert.notEqual(fresh.grant, old.grant);
    }
  });
  await test("direct owner replacement then restoration cannot revive a watched identity", async () => {
    await service();
    const a = await grant("replace"),
      b = await prepare("replace");
    await asOwner();
    await update("replace", {
      ...profile("replace"),
      websiteUrl: "https://another.example.com",
    });
    await update("replace", profile("replace"));
    await service();
    await no(a);
    assert.equal(await approve(b), null);
    assert.equal((await prepare("replace")).handle, null);
  });
  await test("direct deletion and recreation retire the key even before the first approval", async () => {
    await service();
    const t = await prepare("draft");
    assert.ok(t.handle);
    const a = await grant("direct");
    await asOwner();
    for (const id of ["draft", "direct"]) {
      await erase(id);
      await insert(id);
    }
    await service();
    await no(a);
    assert.equal(await approve(t), null);
    for (const id of ["draft", "direct"]) assert.equal((await prepare(id)).handle, null);
  });
  await test("in-place key renaming then restoring is possible but never restores prior consent", async () => {
    await service();
    const c = await grant("move");
    await asOwner();
    await sql(
      "UPDATE workspace_entities SET entity_id='newKey' WHERE user_id=$1 AND collection='projects' AND entity_id='move'",
      [owner],
    );
    await sql(
      "UPDATE workspace_entities SET entity_id='move' WHERE user_id=$1 AND collection='projects' AND entity_id='newKey'",
      [owner],
    );
    await service();
    await no(c);
    assert.equal((await prepare("move")).handle, null);
  });
  await test("rolled-back deletion and rolled-back profile update leave old grant intact", async () => {
    await service();
    const c = await grant("rollback");
    await asOwner();
    await exec("BEGIN");
    await erase("rollback");
    await exec("ROLLBACK; BEGIN");
    await update("rollback", profile("rollback", "Transient"));
    await exec("ROLLBACK");
    await service();
    assert.equal(await active(c), true);
  });
  await test("ordinary unselected edits create no lifecycle and leave prior OAuth fixture unchanged", async () => {
    await asOwner();
    await update("unwatched", profile("unwatched", "Renamed"));
    await root();
    assert.equal(
      await scalar("SELECT count(*)::int FROM pilot_life.project WHERE project_id='unwatched'"),
      0,
    );
    assert.deepEqual(await oauth(), legacy);
  });
  await test("boundary: first enrollment cannot reconstruct a prior untracked replacement", async () => {
    await insert("before");
    await sql(
      "INSERT INTO workspace_entities(user_id,collection,entity_id,data) VALUES($1,'content','old2',$2)",
      [owner, { id: "old2", projectId: "before", title: "Untracked history" }],
    );
    await erase("before");
    await insert("before");
    await service();
    const c = await grant("before");
    await root();
    // Only the current project identity is in scope. This historical association
    // remains unknowable, so an issuer must NEVER generalize this to child reads.
    assert.equal(
      await scalar("SELECT purpose FROM pilot_life.choice WHERE grant_id=$1", [c.grant]),
      "project_identity_read",
    );
    assert.equal(
      await scalar(
        "SELECT count(*)::int FROM workspace_entities WHERE user_id=$1 AND data->>'projectId'='before'",
        [owner],
      ),
      1,
    );
  });
  if (process.argv.includes("--records")) {
    stage = "exact record tests";
    const { exerciseRecords } = await import("./exercise-records.mjs");
    await exerciseRecords({
      owner,
      other,
      client,
      sql,
      scalar,
      exec,
      service,
      asOwner,
      root,
      insert,
      erase,
      update,
      profile,
      grant,
      close,
      test,
      oauth,
      legacy,
    });
  }
  await test("account hard deletion clears only that owner's watches and choices", async () => {
    await service();
    const same = await grant("one", { account: other });
    const mine = await grant("one");
    await root();
    await sql("DELETE FROM auth.users WHERE id=$1", [other]);
    assert.equal(
      await scalar("SELECT count(*)::int FROM pilot_life.choice WHERE owner_id=$1", [other]),
      0,
    );
    assert.equal(
      await scalar("SELECT count(*)::int FROM pilot_life.project WHERE owner_id=$1", [other]),
      0,
    );
    await service();
    await no(same);
    assert.equal(await active(mine), true);
  });
  console.log(
    "PASS",
    count,
    "isolated lifecycle cases. PostgreSQL",
    await scalar("SHOW server_version"),
  );
} catch (e) {
  console.error(
    "FAILED at",
    stage,
    e.code,
    e.message,
    e.detail || "",
    e.where || "",
    e.stack?.split("\n").slice(1, 5).join("\n"),
  );
  process.exitCode = 1;
} finally {
  await db.close();
}
