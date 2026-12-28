import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ProjectAccessReview } from "@/components/ProjectAccessReview";
import { confirmProjectDecision } from "./project-access.server";
import { PGlite } from "@electric-sql/pglite";
import { readFileSync, readdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { MCP_RESOURCE_URL, RATE_BUCKETS, pkceChallengeS256 } from "./oauth.server";
import {
  dispatchProjectAccess,
  projectConsentService,
  type Scalar,
  type ProjectAudit,
} from "./project-access.server";
import { handleMcpMessage, type McpGrant } from "./mcp.server";

const fallback = vi.hoisted(() =>
  vi.fn(() => {
    throw Error("unrestricted access");
  }),
);
vi.mock("./workspace.server", () => ({ readWorkspaceRow: fallback, mutateWorkspace: fallback }));
vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: { from: fallback, rpc: fallback },
}));

const db = new PGlite();
const owner = randomUUID(),
  other = randomUUID(),
  client = "demo_app";
const redirect = "https://client.example/callback";
const full = "milo.projects.read milo.content.read milo.authority.read offline_access";
const nowPlus = (s: number) => new Date(Date.now() + s * 1000).toISOString();
let serial = 0;
const tag = () => (++serial).toString(16).padStart(64, "0");
const challenge = () => pkceChallengeS256("test_verifier_".repeat(4));
const root = () => db.exec("RESET ROLE");
const serve = () =>
  db.exec("RESET ROLE; SET ROLE service_role; SET request.jwt.claim.role='service_role'");
const one: Scalar = async (sql, params) => {
  const { rows } = await db.query<Record<string, unknown>>(sql, [...params]);
  if (rows.length !== 1 || Object.keys(rows[0]).length !== 1) throw Error("scalar receipt missing");
  return Object.values(rows[0])[0];
};
const consent = projectConsentService(one);
const log: ProjectAudit[] = [];
const deps = {
  one,
  bump: vi.fn(async () => 1),
  audit: async (e: ProjectAudit) => {
    log.push(e);
  },
};
const msg = (name: string, args: unknown = {}) => ({
  id: 9,
  method: "tools/call",
  params: { name, arguments: args },
});
const call = (access: string, name: string, args: unknown = {}) =>
  dispatchProjectAccess(access, msg(name, args), deps);
const data = (r: unknown) =>
  JSON.parse((r as { result: { content: { text: string }[] } }).result.content[0].text);
const denied = { error: { code: -32002 } };
const script = (name: string) =>
  readFileSync("scripts/mcp-project-lifecycle/" + name + "-design.sql", "utf8");
async function setup() {
  await db.exec(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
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
    const files = readdirSync("supabase/migrations").filter((name) => name.startsWith(prefix));
    expect(files).toHaveLength(1);
    await db.exec(readFileSync("supabase/migrations/" + files[0], "utf8"));
  }
  await db.exec("SET pilot_disconnect.fixture='local-pglite'");
  for (const name of ["lifecycle", "record", "disconnect", "binding", "projection"])
    await db.exec(script(name));
  await db.exec(`INSERT INTO public.workspace_meta(user_id) VALUES('${owner}'),('${other}');
    INSERT INTO public.oauth_clients(client_id,client_name,redirect_uris)
    VALUES ('${client}','Example App',ARRAY['${redirect}']),('beta_app','Second App',ARRAY['${redirect}']);`);
  for (const who of [owner, other])
    for (const id of ["chosen", "unrelated"]) {
      await db.query(
        "INSERT INTO public.workspace_entities (user_id,collection,entity_id,data) VALUES ($1,'projects',$2,$3)",
        [
          who,
          id,
          {
            id,
            name: who === owner ? id : "foreign",
            businessName: "SENSITIVE",
            gscLite: { imports: ["PRIVATE"] },
          },
        ],
      );
    }
  for (const collection of ["content", "opportunities", "authorityOpportunities"])
    for (const key of ["show", "hidden"]) {
      await db.query(
        "INSERT INTO public.workspace_entities (user_id,collection,entity_id,data) VALUES ($1,$2,$3,$4)",
        [
          owner,
          collection,
          key,
          {
            id: key,
            projectId: "chosen",
            title: key === "show" ? "Example title" : "PRIVATE",
            markdown: "Reviewed body",
            link: "PRIVATE",
            metadata: { email: "PRIVATE" },
          },
        ],
      );
    }
}
beforeAll(setup, 60000);
afterAll(async () => {
  await db.close();
  expect(fallback).not.toHaveBeenCalled();
});
async function prepare(scope = full, projectId = "chosen", who = owner, app = client) {
  const req = randomUUID(),
    deadline = nowPlus(3600);
  await root();
  await db.query(
    "INSERT INTO public.oauth_authorization_requests(id,client_id,redirect_uri,scope,code_challenge,code_challenge_method,resource,state,expires_at) VALUES($1,$2,$3,$4,$5,'S256',$6,'private_state',$7)",
    [req, app, redirect, scope, await challenge(), MCP_RESOURCE_URL, nowPlus(600)],
  );
  await serve();
  const view = await consent.prepare(
    who,
    { req, expectedOwnerId: who, projectId, clientId: app },
    deadline,
  );
  return { req, view };
}
const approveData = (view: NonNullable<Awaited<ReturnType<typeof consent.prepare>>>) => ({
  expectedOwnerId: view.expectedOwnerId,
  req: view.req,
  handle: view.candidate.handle,
  reviewVersion: view.reviewVersion,
  decision: "allow",
});
async function issue(scope = full, who = owner, projectId = "chosen") {
  const { view } = await prepare(scope, projectId, who);
  expect(view).toBeTruthy();
  const code = tag(),
    access = tag(),
    refresh = scope.includes("offline_access") ? tag() : null;
  const approved = await consent.decide(who, approveData(view!), async () => code);
  if (approved?.decision !== "allow") throw Error("missing approval");
  const awaitChallenge = await challenge();
  const mint = (next: string) =>
    one("SELECT pilot_bound.mint($1,$2,'authorization_code',$3,$4,$5,$6,$7)", [
      who,
      client,
      code,
      next,
      refresh,
      redirect,
      awaitChallenge,
    ]);
  expect(await mint(access)).toBe(true);
  expect(await mint(tag())).toBe(false);
  return { access, refresh, grant: approved.grantId, view: view! };
}
async function preview(grant: string, collection = "content", id = "show") {
  const ids = [owner, "chosen", client, grant, collection, id];
  const info = (await one("SELECT pilot_life.preview_record($1,$2,$3,$4,$5,$6)", ids)) as {
    ticket: string;
    record: unknown;
  };
  return {
    info,
    decide: (allow: boolean) =>
      one("SELECT pilot_life.decide_record($1,$2,$3,$4,$5,$6,$7,$8)", [...ids, info.ticket, allow]),
  };
}
describe("project review through database, service and MCP", () => {
  it("binds the review to the active account and decision and never returns server-only metadata", async () => {
    const { view } = await prepare();
    expect(view).toMatchObject({
      expectedOwnerId: owner,
      clientName: "Example App",
      candidate: { projectId: "chosen", name: "chosen", clientId: client, scope: full },
    });
    expect(JSON.stringify(view)).not.toMatch(/PRIVATE|SENSITIVE|state|callback|challenge|resource/);
    const choice = approveData(view!);
    const emit = vi.fn(async () => tag());
    for (const entry of [
      { ...choice, expectedOwnerId: other },
      { ...choice, req: randomUUID() },
      { ...choice, handle: randomUUID() },
      { ...choice, reviewVersion: tag() },
      { ...choice, projectId: "unrelated" },
    ]) {
      expect(await consent.decide(owner, entry, emit)).toBeNull();
    }
    expect(await consent.decide(other, choice, emit)).toBeNull();
    expect(await consent.decide(owner, { ...choice, decision: "cancel" }, emit)).toEqual({
      decision: "cancel",
    });
    expect(await consent.decide(owner, choice, emit)).toBeNull();
    expect(emit).not.toHaveBeenCalled();
  });
  it("requires a fresh decision after the request changes", async () => {
    const { view, req } = await prepare();
    await root();
    await db.query("UPDATE public.oauth_authorization_requests SET state='changed' WHERE id=$1", [
      req,
    ]);
    await serve();
    const emit = vi.fn(async () => tag());
    expect(await consent.decide(owner, approveData(view!), emit)).toBeNull();
    expect(emit).not.toHaveBeenCalled();
  });
  it("rejects duplicated, write, unsupported and child-only scopes before presentation", async () => {
    for (const scope of [
      "milo.content.read",
      "milo.projects.read milo.projects.read",
      "milo.projects.read milo.content.write",
      "milo.projects.read milo.insights.read",
      "offline_access",
      "milo.content.publish",
    ])
      expect((await prepare(scope)).view).toBeNull();
  });
  it("exposes exactly five reviewed reads and never defaults to a whole project or another owner", async () => {
    const { access, grant } = await issue();
    const allowed = [
      "list_projects",
      "list_opportunities",
      "list_content",
      "get_content",
      "list_authority_opportunities",
    ];
    const list = (await dispatchProjectAccess(access, { id: 5, method: "tools/list" }, deps)) as {
      result: { tools: { name: string }[] };
    };
    expect(list.result.tools.map((t) => t.name)).toEqual(allowed);
    expect(data(await call(access, "list_projects"))).toEqual([{ id: "chosen", name: "chosen" }]);
    expect(data(await call(access, "list_content"))).toEqual([]);
    expect(await call(access, "get_content", { contentId: "show" })).toMatchObject(denied);
    for (const collection of ["content", "opportunities", "authorityOpportunities"]) {
      const review = await preview(grant, collection);
      expect(JSON.stringify(review.info.record)).not.toContain("PRIVATE");
      expect(await review.decide(true)).toBe(true);
      expect(await review.decide(false)).toBe(false);
    }
    for (const name of ["list_opportunities", "list_content", "list_authority_opportunities"])
      expect(data(await call(access, name))).toEqual([
        { id: "show", projectId: "chosen", title: "Example title" },
      ]);
    expect(data(await call(access, "get_content", { contentId: "show" }))).toEqual({
      id: "show",
      projectId: "chosen",
      title: "Example title",
      markdown: "Reviewed body",
    });
    for (const name of allowed)
      for (const projectId of ["unrelated", "", false, null, ["chosen"]])
        expect(await call(access, name, { projectId })).toMatchObject(denied);
    for (const name of [
      "get_latest_audit",
      "get_gsc_summary",
      "get_project_brief",
      "get_project_readiness",
      "publish_content",
      "create_content_draft",
      "list_pending_actions",
      "add_content_image",
      "PRIVATE",
    ])
      expect(await call(access, name)).toMatchObject(denied);
    expect(await call(access, "get_content", { contentId: "hidden" })).toMatchObject(denied);
    expect(await call(access, "list_projects", { ownerId: other })).toMatchObject(denied);
    const another = await issue();
    expect(data(await call(another.access, "list_content"))).toEqual([]);
    expect(
      data(await call((await issue("milo.projects.read", other)).access, "list_projects")),
    ).toEqual([{ id: "chosen", name: "foreign" }]);
    expect(JSON.stringify(log)).not.toMatch(/PRIVATE|Reviewed body|show|chosen|[0-9a-f]{64}/);
  });
  it("applies withdrawal and owner disconnect to active credentials and rejects stale refresh", async () => {
    const { access, grant, refresh } = await issue();
    const { info, decide } = await preview(grant);
    expect(await decide(true)).toBe(true);
    expect(data(await call(access, "list_content"))).toHaveLength(1);
    expect(await one("SELECT pilot_life.revoke_record($1,$2)", [other, info.ticket])).toBe(false);
    expect(await one("SELECT pilot_life.revoke_record($1,$2)", [owner, info.ticket])).toBe(true);
    expect(await call(access, "get_content", { contentId: "show" })).toMatchObject(denied);
    const rotated = tag(),
      next = tag();
    const refreshOnce = (key: string | null, access: string, next: string) =>
      one("SELECT pilot_bound.mint($1,$2,'refresh_token',$3,$4,$5,NULL,NULL)", [
        owner,
        client,
        key,
        access,
        next,
      ]);
    expect(await refreshOnce(refresh, rotated, next)).toBe(true);
    expect(await call(access, "list_projects")).toMatchObject(denied);
    expect(data(await call(rotated, "list_projects"))).toHaveLength(1);
    await one("SELECT pilot_bound.disconnect($1,$2)", [owner, client]);
    expect(await call(rotated, "list_projects")).toMatchObject(denied);
    expect(await refreshOnce(next, tag(), tag())).toBe(false);
    const fresh = await issue("milo.projects.read");
    expect(data(await call(fresh.access, "list_projects"))).toHaveLength(1);
    expect(await call(fresh.access, "list_content")).toMatchObject(denied);
    expect(await call(rotated, "list_projects")).toMatchObject(denied);
  });
});

describe("refusing partial, ambiguous and withdrawn access", () => {
  it("rechecks inside the projection if a disconnect lands after token resolution", async () => {
    const { access } = await issue();
    const between: Scalar = async (sql, params) => {
      const value = await one(sql, params);
      if (sql.includes(".resolve(")) {
        expect(value).toBeTruthy();
        await one("SELECT pilot_bound.disconnect($1,$2)", [owner, client]);
      }
      return value;
    };
    expect(
      await dispatchProjectAccess(access, msg("list_projects"), { ...deps, one: between }),
    ).toMatchObject(denied);
    expect(log.at(-1)).toEqual({ method: "tools/call", tool: "list_projects", outcome: "denied" });
  });
  it("unreviewed changes and delete/reinsert invalidate individual record decisions", async () => {
    const { access, grant } = await issue();
    const review = await preview(grant);
    expect(await review.decide(true)).toBe(true);
    expect(data(await call(access, "get_content", { contentId: "show" })).title).toBe(
      "Example title",
    );
    await root();
    await db.query(
      "UPDATE public.workspace_entities SET data=data||'{\"title\":\"PRIVATE new version\"}' WHERE user_id=$1 AND collection='content' AND entity_id='show'",
      [owner],
    );
    await serve();
    expect(await call(access, "get_content", { contentId: "show" })).toMatchObject(denied);
    const changed = await preview(grant);
    expect(await changed.decide(true)).toBe(true);
    await root();
    const removed = await db.query(
      "DELETE FROM public.workspace_entities WHERE user_id=$1 AND collection='content' AND entity_id='show' RETURNING data",
      [owner],
    );
    await db.query(
      "INSERT INTO public.workspace_entities(user_id,collection,entity_id,data) VALUES($1,'content','show',$2)",
      [owner, (removed.rows[0] as { data: unknown }).data],
    );
    await serve();
    expect(data(await call(access, "list_content"))).toEqual([]);
    expect(await call(access, "get_content", { contentId: "show" })).toMatchObject(denied);
  });
  it("does not give a new generation rights to the old project's records", async () => {
    const { access } = await issue("milo.projects.read", owner, "unrelated");
    await root();
    await db.query(
      "UPDATE public.workspace_entities SET data=data||'{\"name\":\"Replacement\"}' WHERE user_id=$1 AND collection='projects' AND entity_id='unrelated'",
      [owner],
    );
    await serve();
    expect(await call(access, "list_projects")).toMatchObject(denied);
    expect((await prepare("milo.projects.read", "unrelated")).view).toBeNull();
  });
  it("refuses other owners and clients even when they know the two selected IDs", async () => {
    const { access, grant } = await issue();
    for (const [who, app, p, g, k] of [
      [other, client, "chosen", grant, access],
      [owner, "beta_app", "chosen", grant, access],
      [owner, client, "unrelated", grant, access],
      [owner, client, "chosen", randomUUID(), access],
      [owner, client, "chosen", grant, tag()],
    ]) {
      expect(
        await one("SELECT pilot_bound.project_read($1,$2,$3,$4,$5,'list_projects',NULL)", [
          who,
          p,
          app,
          g,
          k,
        ]),
      ).toBeNull();
    }
    await root();
    await db.query(
      "UPDATE public.oauth_clients SET disabled_at=clock_timestamp() WHERE client_id=$1",
      [client],
    );
    await serve();
    expect(await call(access, "list_projects")).toMatchObject(denied);
    await root();
    await db.query("UPDATE public.oauth_clients SET disabled_at=NULL WHERE client_id=$1", [client]);
    await serve();
  });
  it("checks the existing rate cap before a read, refuses ambiguous counters and requires audit", async () => {
    const { access } = await issue();
    const read = vi.fn(one);
    const counted = vi.fn(async () => RATE_BUCKETS.mcpToken.limit + 1);
    const invoke = () =>
      dispatchProjectAccess(access, msg("list_projects"), { ...deps, one: read, bump: counted });
    expect(await invoke()).toMatchObject({ error: { code: -32003 } });
    expect(log.at(-1)?.outcome).toBe("limited");
    expect(JSON.stringify(counted.mock.calls)).not.toContain(access);
    for (const count of [NaN, 0, -1, 1.5]) {
      counted.mockResolvedValueOnce(count);
      expect(await invoke()).toMatchObject(denied);
    }
    expect(read).not.toHaveBeenCalled();
    counted.mockResolvedValueOnce(RATE_BUCKETS.mcpToken.limit);
    expect(data(await invoke())).toEqual([{ id: "chosen", name: "chosen" }]);
    expect(read).toHaveBeenCalledTimes(2);
    expect(
      await dispatchProjectAccess(access, msg("list_projects"), {
        ...deps,
        audit: async () => {
          throw Error("PRIVATE");
        },
      }),
    ).toMatchObject(denied);
    await dispatchProjectAccess(access, { method: "PRIVATE", params: { name: "PRIVATE" } }, deps);
    expect(JSON.stringify(log)).not.toMatch(/PRIVATE|[0-9a-f]{64}/);
  });
  it("never resolves a malformed credential or falls through on a missing scope or hook", async () => {
    const read = vi.fn(one);
    for (const access of ["", " ", tag().toUpperCase() + "Y", "x".repeat(64)])
      expect(
        await dispatchProjectAccess(access, msg("list_projects"), { ...deps, one: read }),
      ).toMatchObject(denied);
    expect(read).not.toHaveBeenCalled();
    const bound: McpGrant = {
      userId: owner,
      clientId: client,
      projectId: "chosen",
      projectGrantId: randomUUID(),
      scopes: ["milo.projects.read"],
      writeEnabled: true,
    };
    const reader = vi.fn(async () => {
      throw Error("PRIVATE");
    });
    for (const patch of [
      { projectId: null },
      { userId: other + " " },
      { projectGrantId: undefined },
      { clientId: undefined },
      { scopes: null },
      { scopes: ["milo.content.read"] },
      { scopes: ["milo.projects.read", "milo.content.write"] },
    ]) {
      expect(
        await handleMcpMessage({ ...bound, ...patch }, msg("list_projects"), {
          readProjectGrant: reader,
        }),
      ).toMatchObject(denied);
    }
    expect(reader).not.toHaveBeenCalled();
    expect(await handleMcpMessage(bound, msg("list_projects"))).toMatchObject(denied);
    expect(
      await handleMcpMessage(bound, msg("list_projects"), { readProjectGrant: reader }),
    ).toMatchObject(denied);
  });
  it("rejects broader projections, aliases, duplicates, malformed arrays and unreviewed content fields", async () => {
    const { access } = await issue();
    const project = { id: "chosen", name: "Selected" };
    const row = { projectId: "chosen", id: "id", title: "Sample" };
    const snapshot = {
      projects: [project],
      content: [row],
      opportunities: [],
      audits: [],
      services: [],
      authorityOpportunities: [],
    };
    for (const patch of [
      { projects: [] },
      { projects: [project, project] },
      { projects: [{ ...project, id: "wrong" }] },
      { projects: [{ ...project, gscLite: {} }] },
      { content: [row, row] },
      { content: [{ ...row, projectId: "other" }] },
      { services: [row] },
      { content: [{ ...row, markdown: "PRIVATE" }] },
      { content: null },
      { content: [{ ...row, title: {} }] },
      { unrelated: "PRIVATE" },
    ]) {
      const poisoned: Scalar = async (sql, params) =>
        sql.includes("project_read") ? { ...snapshot, ...patch } : one(sql, params);
      const result = await dispatchProjectAccess(access, msg("list_content"), {
        ...deps,
        one: poisoned,
      });
      expect(result).toMatchObject(denied);
      expect(JSON.stringify(result)).not.toContain("PRIVATE");
    }
  });
  it("will not expose older legacy read helpers to the connector role", async () => {
    await serve();
    for (const sql of [
      "SELECT * FROM pilot_bound.review",
      "SELECT pilot_life.active(NULL,NULL,NULL,NULL)",
      "SELECT pilot_life.read_record(NULL,NULL,NULL,NULL,NULL,NULL,NULL)",
      "SELECT pilot_disconnect.prepare(NULL,NULL,NULL)",
      "SELECT * FROM public.oauth_tokens",
    ]) {
      await expect(db.query(sql)).rejects.toThrow(/permission denied/);
    }
  });
});

it("renders an actual review and returns only a confirmed receipt to the owner", async () => {
  const { view } = await prepare();
  expect(view).toBeTruthy();
  const issueHash = vi.fn(async () => tag());
  const html = renderToStaticMarkup(
    createElement(ProjectAccessReview, {
      ...view!,
      currentUserId: owner,
      email: "owner@example.test",
      locale: "en",
      onDecision: (cmd, signal) => confirmProjectDecision(one, owner, cmd, issueHash, signal),
    }),
  );
  expect(html).toContain("Example App");
  expect(html).toContain("chosen");
  expect(html).toContain("Allow read access");
  for (const hidden of [
    view!.candidate.handle,
    view!.reviewVersion,
    client + "-private",
    redirect,
    "PRIVATE",
    view!.req,
    owner,
  ])
    expect(html).not.toContain(hidden);
  const choice = approveData(view!);
  const controller = new AbortController();
  expect(await confirmProjectDecision(one, other, choice, issueHash, controller.signal)).toBeNull();
  expect(issueHash).not.toHaveBeenCalled();
  expect(
    await confirmProjectDecision(
      one,
      owner,
      choice,
      async () => {
        controller.abort();
        return tag();
      },
      controller.signal,
    ),
  ).toBeNull();
  const second = new AbortController();
  expect(await confirmProjectDecision(one, owner, choice, issueHash, second.signal)).toEqual(
    choice,
  );
  expect(await confirmProjectDecision(one, owner, choice, issueHash, second.signal)).toBeNull();
  expect(issueHash).toHaveBeenCalledTimes(1);
});
