import { PGlite } from "@electric-sql/pglite";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const db = new PGlite();
const sql = (name) => readFileSync(new URL(name, import.meta.url), "utf8");
const migrations = [
  "20260707130000_oauth_server.sql",
  "20260707140000_oauth_authorization_requests.sql",
  "20260708210000_refresh_tokens.sql",
];
const owner = "00000000-0000-4000-8000-000000000001";
const other = "00000000-0000-4000-8000-000000000002";
const redirect = "https://client.example/callback";
const audience = "https://milogrowth.com/api/mcp";
const scope = "milo.projects.read offline_access";
let next = 0;
// Fixed-format synthetic identifiers, never real access material.
const tag = () => (++next).toString(16).padStart(64, "0");
const scalar = async (text, args = [], conn = db) =>
  Object.values((await conn.query(text, args)).rows[0])[0];
const fixture = async (fn) => {
  await db.exec("RESET ROLE");
  try {
    return await fn();
  } finally {
    await db.exec("SET ROLE service_role");
  }
};
const register = async (client) =>
  fixture(() =>
    db.query(
      "INSERT INTO public.oauth_clients(client_id,redirect_uris) VALUES ($1,ARRAY[$2::text])",
      [client, redirect],
    ),
  );
const request = async (client, account = owner, permissions = scope) => {
  const id = await fixture(() =>
    scalar(
      `INSERT INTO public.oauth_authorization_requests
      (client_id,redirect_uri,scope,code_challenge,resource,expires_at)
      VALUES($1,$2,$3,'sample-challenge',$4,clock_timestamp()+interval '10 minutes') RETURNING id`,
      [client, redirect, permissions, audience],
    ),
  );
  const generation = await prepare(account, client, id);
  assert.ok(generation);
  return { account, client, id, generation, code: tag() };
};
const prepare = (account, client, id) =>
  scalar("SELECT pilot_disconnect.prepare($1,$2,$3)", [account, client, id]);
const approve = (r) => (tx) =>
  scalar(
    "SELECT pilot_disconnect.approve($1,$2,$3,$4,$5)",
    [r.account, r.client, r.id, r.generation, r.code],
    tx,
  );
const disconnect =
  (client, account = owner) =>
  (tx) =>
    scalar("SELECT pilot_disconnect.disconnect($1,$2)", [account, client], tx);
const pair = () => ({ access: tag(), refresh: tag() });
const exchange =
  (r, output, refresh = null, challenge = "sample-challenge") =>
  (tx) =>
    scalar(
      "SELECT pilot_disconnect.mint($1,$2,$3,$4,$5,$6,$7,$8)",
      [
        r.account,
        r.client,
        refresh ? "refresh_token" : "authorization_code",
        refresh ?? r.code,
        output.access,
        output.refresh,
        refresh ? null : redirect,
        refresh ? null : challenge,
      ],
      tx,
    );
const approved = async (client, account = owner, permissions = scope) => {
  const r = await request(client, account, permissions);
  assert.equal(await approve(r)(), true);
  return r;
};
const state = async (client, account = owner) =>
  (
    await db.query(
      `SELECT
    (SELECT count(*)::int FROM public.oauth_authorization_codes
       WHERE user_id=$1 AND client_id=$2 AND consumed_at IS NULL) AS codes,
    (SELECT count(*)::int FROM public.oauth_tokens
       WHERE user_id=$1 AND client_id=$2 AND revoked_at IS NULL) AS tokens,
    (SELECT count(*)::int FROM public.oauth_consents
       WHERE user_id=$1 AND client_id=$2 AND revoked_at IS NULL) AS consents`,
      [account, client],
    )
  ).rows[0];
const closed = { codes: 0, tokens: 0, consents: 0 };

// Freeze a transaction after its operation, queue the other operation, then
// permit commit. Each permutation starts with the same pre-read identifiers.
// PGlite queues the second statement on one connection. No timing sleeps.
async function ordered(first, second) {
  const ready = Promise.withResolvers();
  const queued = Promise.withResolvers();
  const events = [];
  const firstCommit = db.transaction(async (tx) => {
    const value = await first(tx);
    events.push("first staged");
    ready.resolve();
    await queued.promise;
    events.push("release first");
    return value;
  });
  await Promise.race([ready.promise, firstCommit]);
  const nextCommit = second(db).then((value) => {
    events.push("second finished");
    return value;
  });
  events.push("second submitted");
  queued.resolve();
  const result = await Promise.all([firstCommit, nextCommit]);
  assert.deepEqual(events, [
    "first staged",
    "second submitted",
    "release first",
    "second finished",
  ]);
  return result;
}
let count = 0;
async function test(label, fn) {
  const client = "local-" + (count + 1);
  await register(client);
  await fn(client);
  console.log("ok", ++count, label);
}

try {
  await db.exec("CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;");
  for (const name of migrations) await db.exec(sql("../../supabase/migrations/" + name));
  await db.exec("SET pilot_disconnect.fixture = 'local-pglite'");
  await db.exec(sql("./disconnect-design.sql"));
  await db.exec("SET ROLE service_role");

  await test("only the service can use the four operations, old split writes are blocked", async (client) => {
    for (const role of ["anon", "authenticated"]) {
      await db.exec("RESET ROLE; SET ROLE " + role);
      await assert.rejects(disconnect(client), /permission denied/);
    }
    await db.exec("RESET ROLE; SET ROLE service_role");
    assert.equal(
      await scalar(`SELECT count(*)::int FROM pg_proc
      WHERE pronamespace = 'pilot_disconnect'::regnamespace
        AND has_function_privilege('service_role',oid,'EXECUTE')`),
      4,
    );
    await assert.rejects(db.query("SELECT * FROM pilot_disconnect.pair"), /permission denied/);
    await assert.rejects(
      db.query("SELECT public.consume_refresh_token('sample',now())"),
      /permission denied/,
    );
    for (const table of [
      "oauth_tokens",
      "oauth_consents",
      "oauth_authorization_codes",
      "oauth_authorization_requests",
    ]) {
      await assert.rejects(db.query("DELETE FROM public." + table), /permission denied/);
    }
  });

  for (const kind of ["approval", "code", "refresh"]) {
    for (const disconnectFirst of [true, false]) {
      await test(
        kind + (disconnectFirst ? " loses to disconnect" : " commits before disconnect"),
        async (client) => {
          const r = await request(client);
          if (kind !== "approval") assert.equal(await approve(r)(), true);
          const firstPair = pair();
          if (kind === "refresh") assert.equal(await exchange(r, firstPair)(), true);
          const mint =
            kind === "approval"
              ? approve(r)
              : exchange(r, pair(), kind === "refresh" ? firstPair.refresh : null);
          const close = disconnect(client);
          const result = disconnectFirst ? await ordered(close, mint) : await ordered(mint, close);
          assert.equal(result[disconnectFirst ? 1 : 0], !disconnectFirst);
          assert.deepEqual(await state(client), closed);
          assert.equal(await mint(), false);
          assert.deepEqual(await state(client), closed);
        },
      );
    }
  }

  await test("old pending requests cannot reopen access, new approval permits only a new family", async (client) => {
    const old = await approved(client);
    const existing = pair();
    assert.equal(await exchange(old, existing)(), true);
    const unused = await approved(client);
    const waiting = await request(client);
    await disconnect(client)();
    await disconnect(client)();
    assert.deepEqual(await state(client), closed);
    assert.equal(await prepare(owner, client, waiting.id), null);
    // On a millisecond clock a subsequent transaction can share the cutoff.
    // Prove exact equality is denied, then observe a later database tick before
    // issuing a new request. No backdating or retries of a denied operation.
    const boundary = await fixture(() =>
      scalar(
        `INSERT INTO public.oauth_authorization_requests
         (client_id,redirect_uri,scope,code_challenge,resource,created_at,expires_at)
       SELECT $1,$2,$3,'sample-challenge',$4,cutoff,cutoff+interval '10 minutes'
       FROM pilot_disconnect.pair WHERE owner_id=$5 AND client_id=$1 RETURNING id`,
        [client, redirect, scope, audience, owner],
      ),
    );
    assert.ok(boundary);
    assert.equal(await prepare(owner, client, boundary), null);
    await fixture(async () => {
      const deadline = performance.now() + 2000;
      while (
        !(await scalar(
          "SELECT clock_timestamp() > cutoff FROM pilot_disconnect.pair WHERE owner_id=$1 AND client_id=$2",
          [owner, client],
        ))
      ) {
        assert.ok(performance.now() < deadline, "Fixture clock did not advance");
      }
    });
    const fresh = await request(client);
    assert.notEqual(fresh.generation, waiting.generation);
    assert.equal(await approve({ ...fresh, generation: waiting.generation })(), false);
    assert.equal(await approve({ ...waiting, generation: fresh.generation })(), false);
    assert.equal(await approve(fresh)(), true);
    const authorized = pair();
    assert.equal(await exchange(fresh, authorized)(), true);
    assert.equal(await exchange(unused, pair())(), false);
    assert.equal(await exchange(old, pair(), existing.refresh)(), false);
    assert.deepEqual(await state(client), { codes: 0, tokens: 1, consents: 1 });
    assert.equal(await exchange(fresh, pair(), authorized.refresh)(), true);
  });

  await test("unspent legacy code without a consent receipt is retired, other clients and owners survive", async (client) => {
    const sibling = client + "-sibling";
    await register(sibling);
    const a = await approved(client);
    await fixture(() => db.query("DELETE FROM public.oauth_consents WHERE client_id=$1", [client]));
    const b = await approved(client, other);
    const c = await approved(sibling);
    await disconnect(client)();
    assert.equal(await exchange(a, pair())(), false);
    assert.equal(await exchange(b, pair())(), true);
    assert.equal(await exchange(c, pair())(), true);
    assert.deepEqual(await state(client), closed);
  });

  await test("one decision wins and disconnect never consumes a different owner's pending request", async (client) => {
    const pending = await request(client);
    const secondGeneration = await prepare(other, client, pending.id);
    assert.ok(secondGeneration);
    await disconnect(client)();
    assert.equal(await approve(pending)(), false);
    const otherRequest = { ...pending, account: other, generation: secondGeneration };
    assert.deepEqual(
      await ordered(approve(otherRequest), approve({ ...otherRequest, code: tag() })),
      [true, false],
    );
    assert.deepEqual(await state(client), closed);
    assert.deepEqual(await state(client, other), { codes: 1, tokens: 0, consents: 1 });
  });

  await test("failed insert rolls back request, consent, code claim and rotation", async (client) => {
    const original = await approved(client);
    const first = pair();
    assert.equal(await exchange(original, first)(), true);
    const retry = await request(client);
    await assert.rejects(approve({ ...retry, code: original.code }), /duplicate key/);
    assert.deepEqual(await state(client), { codes: 0, tokens: 1, consents: 1 });
    assert.equal(await approve(retry)(), true);
    await assert.rejects(exchange(retry, first), /duplicate key/);
    assert.equal(await exchange(retry, pair())(), true);
    await assert.rejects(exchange(original, first, first.refresh), /duplicate key/);
    assert.equal(await exchange(original, pair(), first.refresh)(), true);
  });

  await test("a failed disconnect rolls back the full operation", async (client) => {
    const a = await approved(client);
    const b = await approved(client);
    assert.equal(await exchange(a, pair())(), true);
    const waiting = await request(client);
    await fixture(() =>
      db.exec(`CREATE FUNCTION public.test_fault() RETURNS trigger LANGUAGE plpgsql
      AS $$ BEGIN RAISE EXCEPTION 'fixture fault'; END $$;
      CREATE TRIGGER test_fault BEFORE UPDATE ON public.oauth_consents
      FOR EACH ROW EXECUTE FUNCTION public.test_fault();`),
    );
    await assert.rejects(disconnect(client), /fixture fault/);
    await fixture(() =>
      db.exec(
        "DROP TRIGGER test_fault ON public.oauth_consents; DROP FUNCTION public.test_fault()",
      ),
    );
    assert.deepEqual(await state(client), { codes: 1, tokens: 1, consents: 2 });
    assert.equal(await approve(waiting)(), true);
    assert.equal(await exchange(b, pair())(), true);
  });

  await test("repeat code claim fails, refresh replay retires only its family", async (client) => {
    const a = await approved(client);
    const b = await approved(client);
    const first = pair();
    assert.deepEqual(await ordered(exchange(a, first), exchange(a, pair())), [true, false]);
    assert.equal(await exchange(b, pair())(), true);
    assert.equal(await exchange({ ...a, account: other }, pair(), first.refresh)(), false);
    assert.deepEqual(
      await ordered(exchange(a, pair(), first.refresh), exchange(a, pair(), first.refresh)),
      [true, false],
    );
    assert.deepEqual(await state(client), { codes: 0, tokens: 1, consents: 2 });
  });

  await test("wrong challenge, changed owner, disabled client, expired code and refresh fail closed", async (client) => {
    const r = await approved(client);
    assert.equal(await exchange(r, pair(), null, "wrong")(), false);
    assert.equal(await exchange({ ...r, account: other }, pair())(), false);
    await fixture(() =>
      db.query("UPDATE public.oauth_clients SET disabled_at=now() WHERE client_id=$1", [client]),
    );
    assert.equal(await exchange(r, pair())(), false);
    await fixture(() =>
      db.query("UPDATE public.oauth_clients SET disabled_at=NULL WHERE client_id=$1", [client]),
    );
    const first = pair();
    assert.equal(await exchange(r, first)(), true);
    const code = await approved(client);
    await fixture(() =>
      db.query("UPDATE public.oauth_authorization_codes SET expires_at=now() WHERE client_id=$1", [
        client,
      ]),
    );
    await fixture(() =>
      db.query("UPDATE public.oauth_tokens SET refresh_expires_at=now() WHERE client_id=$1", [
        client,
      ]),
    );
    assert.equal(await exchange(code, pair())(), false);
    assert.equal(await exchange(r, pair(), first.refresh)(), false);
  });

  await test("no offline scope means no refresh or family", async (client) => {
    const r = await approved(client, owner, "milo.content.read");
    assert.equal(await exchange(r, pair())(), false);
    const out = { access: tag(), refresh: null };
    assert.equal(await exchange(r, out)(), true);
    assert.equal(
      await scalar(
        `SELECT refresh_family_id IS NULL AND refresh_token_hash IS NULL
      AND refresh_expires_at IS NULL AND scope='milo.content.read'
      FROM public.oauth_tokens WHERE access_token_hash=$1`,
        [out.access],
      ),
      true,
    );
  });
  console.log(
    "Passed",
    count,
    "isolated lifecycle checks using",
    migrations.length,
    "repository migrations.",
  );
} catch (error) {
  console.error("After", count, "checks:", error.message, error.where ?? "");
  process.exitCode = 1;
} finally {
  await db.close();
}
