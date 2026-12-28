import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";

// Loaded only by exercise.mjs --records after the original lifecycle fixture.
// Simulated owner operations and connector reads both cross the service-only SQL boundary.
export async function exerciseRecords({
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
}) {
  const scopes = {
    content: "milo.content.read",
    services: "milo.projects.read",
    opportunities: "milo.content.read",
    audits: "milo.insights.read",
    authorityOpportunities: "milo.authority.read",
  };
  const doc = (id, projectId = "p", more = {}) => ({
    id,
    projectId,
    title: "Reviewed " + id,
    markdown: "Body " + id,
    privateNotes: "Never send this",
    ...more,
  });
  const put = (id, data = doc(id), collection = "content", who = owner) =>
    sql("INSERT INTO workspace_entities(user_id,collection,entity_id,data) VALUES ($1,$2,$3,$4)", [
      who,
      collection,
      id,
      data,
    ]);
  const remove = (id, collection = "content") =>
    sql("DELETE FROM workspace_entities WHERE user_id=$1 AND collection=$2 AND entity_id=$3", [
      owner,
      collection,
      id,
    ]);
  const replace = (id, data) =>
    sql(
      "UPDATE workspace_entities SET data=$3 WHERE user_id=$1 AND collection='content' AND entity_id=$2",
      [owner, id, data],
    );
  const args = (g, id, kind) => [g.account, g.id, g.client, g.grant, kind, id];
  const preview = (g, id, kind = "content") =>
    scalar("SELECT pilot_life.preview_record($1,$2,$3,$4,$5,$6)", args(g, id, kind));
  const decide = (g, id, ticket, include, kind = "content") =>
    scalar("SELECT pilot_life.decide_record($1,$2,$3,$4,$5,$6,$7,$8)", [
      ...args(g, id, kind),
      ticket,
      include,
    ]);
  const read = (g, id, kind = "content", scope = scopes[kind]) =>
    scalar("SELECT pilot_life.read_record($1,$2,$3,$4,$5,$6,$7)", [...args(g, id, kind), scope]);
  const revoke = (g, ticket) =>
    scalar("SELECT pilot_life.revoke_record($1,$2)", [g.account, ticket]);
  const approve = async (g, id, kind = "content") => {
    const v = await preview(g, id, kind);
    assert.ok(v?.ticket, "owner preview must resolve one current record");
    assert.equal(v.projectId, g.id);
    assert.equal(v.clientId, g.client);
    assert.equal(v.collection, kind);
    assert.equal(v.scope, scopes[kind]);
    assert.ok(Date.parse(v.decideUntil) <= Date.parse(v.grantUntil));
    assert.equal(await read(g, id, kind), null);
    assert.equal(await decide(g, id, v.ticket, true, kind), true);
    assert.deepEqual(await read(g, id, kind), v.record);
    return v;
  };

  await root();
  for (const name of ["p", "q", "recycle", "retire", "change", "lapsed"]) await insert(name);
  await insert("p", other);
  for (const key of [
    "a",
    "b",
    "pending",
    "edit",
    "recreate",
    "move",
    "version",
    "dup",
    "roll",
    "closed",
  ])
    await put(key);
  await put("a", doc("a", "p", { title: "Different owner's record" }), "content", other);
  await put("foreign", doc("foreign", "q"));
  await put("orphan", doc("orphan", "recycle"));
  // This child survives a project deletion that predates first enrollment.
  await erase("recycle");
  await insert("recycle");
  for (const project of ["retire", "change", "lapsed"]) await put(project, doc(project, project));
  const src = () =>
    sql("SELECT entity_id,collection,data FROM workspace_entities WHERE user_id=$1 ORDER BY 1,2", [
      owner,
    ]);
  const before = await src();
  await exec(readFileSync(new URL("./record-design.sql", import.meta.url), "utf8"));
  await test("record setup has no customer backfill or legacy changes and only service entry points", async () => {
    assert.deepEqual(await src(), before);
    assert.deepEqual(await oauth(), legacy);
    assert.equal(await scalar("SELECT count(*)::int FROM pilot_life.record_choice"), 0);
    for (const role of ["anon", "authenticated", "service_role"]) {
      await exec("RESET ROLE; SET ROLE " + role);
      const g = { id: "p", client, account: owner, grant: randomUUID() };
      const denied = (fn) => assert.rejects(fn, /permission denied/);
      await denied(() => sql("SELECT * FROM pilot_life.record_choice"));
      await denied(() => sql("DELETE FROM pilot_life.record_choice"));
      await denied(() =>
        sql("SELECT * FROM pilot_life.record_snapshot($1,$2,$3,$4,$5,$6)", args(g, "a", "content")),
      );
      if (role !== "service_role") {
        await denied(() => preview(g, "a"));
        await denied(() => decide(g, "a", randomUUID(), true));
        await denied(() => read(g, "a"));
        await denied(() => revoke(g, randomUUID()));
      }
    }
  });

  await test("an old orphan is invisible until the owner explicitly approves the exact reviewed projection", async () => {
    await service();
    const g = await grant("recycle");
    assert.equal(await read(g, "orphan"), null);
    const v = await approve(g, "orphan");
    assert.deepEqual(v.record, {
      id: "orphan",
      projectId: "recycle",
      title: "Reviewed orphan",
      markdown: "Body orphan",
    });
    assert.equal(await decide(g, "orphan", v.ticket, true), false);
    assert.equal(await preview(g, "orphan"), null);
    await root();
    const stored = await scalar(
      "SELECT to_jsonb(r)::text FROM pilot_life.record_choice r WHERE ticket=$1",
      [v.ticket],
    );
    assert.doesNotMatch(stored, /Reviewed orphan|Body orphan|privateNotes|Never send this/);
    assert.deepEqual(await src(), before);
  });

  await test("one ticket, one record, one owner, one matching client grant and one scope", async () => {
    await service();
    const g = await grant("p");
    const g2 = await grant("p");
    const q = await grant("q");
    const same = await grant("p", { account: other });
    const v = await preview(g, "a");
    assert.ok(v?.ticket);
    assert.equal(await decide(g, "a", v.ticket, null), false);
    assert.equal(await decide(g, "b", v.ticket, true), false);
    assert.equal(await decide(g, "a", v.ticket, true, "opportunities"), false);
    const denied = [
      g2,
      same,
      q,
      { ...g, client: "another" },
      { ...g, account: other },
      { ...g, id: "q" },
      { ...g, grant: randomUUID() },
    ];
    for (const bad of denied) assert.equal(await decide(bad, "a", v.ticket, true), false);
    assert.equal(await decide(g, "a", v.ticket, true), true);
    for (const bad of denied) assert.equal(await read(bad, "a"), null);
    for (const scope of ["milo.projects.read", "milo.content.write", "offline_access", "*", null])
      assert.equal(await read(g, "a", "content", scope), null);
    assert.equal(await read(g, "b"), null);
    assert.equal(await read(g, "a", "opportunities"), null);
    assert.equal(await preview(g, "foreign"), null);
    assert.equal(await read(g, "foreign"), null);
    assert.equal((await read(g, "a")).title, "Reviewed a");
    assert.equal((await approve(same, "a")).record.title, "Different owner's record");
    assert.equal((await approve(q, "foreign")).record.title, "Reviewed foreign");
  });

  await test("five separate collection decisions disclose only explicit scalar allowlists", async () => {
    const fields = {
      content: { title: "A", markdown: "Text" },
      opportunities: { title: "B" },
      authorityOpportunities: { title: "C" },
      services: { name: "Garden", description: "Trees" },
      audits: { summary: "Overview" },
    };
    for (const [kind, selected] of Object.entries(fields))
      await put(
        "shared",
        { id: "shared", projectId: "p", ...selected, hidden: { title: "Secret" } },
        kind,
      );
    await service();
    const g = await grant("p");
    for (const [kind, selected] of Object.entries(fields)) {
      assert.equal(await read(g, "shared", kind), null);
      const v = await approve(g, "shared", kind);
      assert.deepEqual(v.record, { id: "shared", projectId: "p", ...selected });
    }
    for (const kind of ["projects", "calendar", "secret", "*", ""])
      assert.equal(await preview(g, "shared", kind), null);
    for (const id of ["*", "../a", "", null]) assert.equal(await preview(g, id), null);
  });

  await test("denial cannot be replayed and a withdrawn record remains private without affecting peers", async () => {
    await service();
    const g = await grant("p");
    const pending = await preview(g, "a");
    assert.equal(await decide(g, "a", pending.ticket, false), true);
    assert.equal(await decide(g, "a", pending.ticket, true), false);
    assert.equal(await read(g, "a"), null);
    const a = await approve(g, "a");
    const b = await approve(g, "b");
    assert.equal(await revoke({ ...g, account: other }, a.ticket), false);
    assert.deepEqual(await read(g, "a"), a.record);
    assert.equal(await revoke(g, a.ticket), true);
    assert.equal(await read(g, "a"), null);
    assert.equal(await decide(g, "a", a.ticket, true), false);
    assert.deepEqual(await read(g, "b"), b.record);
    assert.equal(await close(owner, g.grant, true), true);
    assert.equal(await read(g, "b"), null);
    assert.equal(await preview(g, "a"), null);
  });

  await test("malformed, mismatched and ambiguous child/project keys stay unavailable", async () => {
    await put("wrong", doc("somewhere"));
    await put("badType", doc("badType", 30));
    await put("123", doc(123));
    await put("nested", doc("nested", "p", { title: { foo: "bar" } }));
    await put("oversize", doc("oversize", "p", { markdown: "x".repeat(100001) }));
    await service();
    const g = await grant("p");
    for (const bad of ["wrong", "somewhere", "badType", "123", "nested", "oversize"])
      assert.equal(await preview(g, bad), null);
    await approve(g, "dup");
    await root();
    await put("shadow", doc("dup", "q"));
    await service();
    assert.equal(await read(g, "dup"), null);
    assert.equal(await preview(await grant("p"), "dup"), null);
    await root();
    await remove("shadow");
    await insert("shadowProject", owner, profile("p"));
    await service();
    assert.equal(await read(g, "dup"), null);
    assert.equal(await preview(g, "b"), null);
    await root();
    await erase("shadowProject");
  });

  await test("metadata edits before consent and replacement followed by restoration require fresh owner review", async () => {
    await service();
    const g = await grant("p");
    const pending = await preview(g, "pending");
    await approve(g, "edit");
    await approve(g, "version");
    await asOwner();
    await replace("pending", doc("pending", "p", { privateNotes: "changed" }));
    await replace("edit", doc("edit", "p", { title: "Replaced" }));
    await replace("edit", doc("edit"));
    await replace("version", doc("version"));
    await service();
    assert.equal(await decide(g, "pending", pending.ticket, true), false);
    for (const key of ["pending", "edit", "version"]) assert.equal(await read(g, key), null);
    await approve(g, "edit");
  });

  await test("same-key child recreation in the real batch RPC and a move-and-back cannot inherit permission", async () => {
    await service();
    const g = await grant("p");
    const v = await approve(g, "recreate");
    await approve(g, "move");
    await asOwner();
    await scalar("SELECT apply_workspace_entity_batch($1,$2,$3,'{}',NULL)", [
      owner,
      JSON.stringify([{ collection: "content", entity_id: "recreate", data: doc("recreate") }]),
      JSON.stringify([{ collection: "content", entity_id: "recreate" }]),
    ]);
    await replace("move", doc("move", "q"));
    await replace("move", doc("move"));
    await service();
    assert.equal(await read(g, "recreate"), null);
    assert.equal(await read(g, "move"), null);
    assert.equal(await decide(g, "recreate", v.ticket, true), false);
    assert.notEqual((await approve(g, "recreate")).ticket, v.ticket);
  });

  await test("a project edit, new generation and project delete/reinsert never transfer record approvals", async () => {
    await service();
    const a = await grant("retire"),
      b = await grant("change");
    await approve(a, "retire");
    await approve(b, "change");
    await asOwner();
    await erase("retire");
    await insert("retire");
    await update("change", { ...profile("change"), description: "New" });
    await service();
    assert.equal(await read(a, "retire"), null);
    assert.equal(await read(b, "change"), null);
    const fresh = await grant("change");
    assert.equal(await read(fresh, "change"), null);
    await approve(fresh, "change");
  });

  await test("a mismatched source or reviewed-view digest cannot pass either boundary", async () => {
    await service();
    const g = await grant("p");
    const a = await approve(g, "a");
    const b = await preview(g, "b");
    await root();
    // Fault injection in the disposable fixture, inaccessible to the service.
    await sql(
      "UPDATE pilot_life.record_choice SET version_hash=sha256('wrong version'::bytea) WHERE ticket IN ($1,$2)",
      [a.ticket, b.ticket],
    );
    await service();
    assert.equal(await read(g, "a"), null);
    assert.equal(await decide(g, "b", b.ticket, true), false);
  });

  await test("a rolled-back workspace delete restores the same reviewed row", async () => {
    await service();
    const g = await grant("p");
    const v = await approve(g, "roll");
    await asOwner();
    await exec("BEGIN");
    await remove("roll");
    await exec("ROLLBACK");
    await service();
    assert.deepEqual(await read(g, "roll"), v.record);
  });

  await test("expired owner-review ticket and expired client grant are both denied", async () => {
    await service();
    const normal = await grant("p");
    const v = await preview(normal, "closed");
    await root();
    // Age just this synthetic review deadline without waiting ten minutes.
    await sql(
      "UPDATE pilot_life.record_choice SET decide_until=clock_timestamp()-interval '1 second' WHERE ticket=$1",
      [v.ticket],
    );
    await service();
    assert.equal(await decide(normal, "closed", v.ticket, true), false);
    const g = await grant("lapsed", { until: new Date(Date.now() + 1200).toISOString() });
    await approve(g, "lapsed");
    await new Promise((resolve) => setTimeout(resolve, 1300));
    assert.equal(await read(g, "lapsed"), null);
    assert.equal(await preview(g, "lapsed"), null);
    await root();
    assert.deepEqual(await oauth(), legacy);
  });
}
