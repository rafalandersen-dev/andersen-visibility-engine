import {
  PROJECT_ACCESS_PREFIX,
  projectAccessHash,
  handleProjectRequest,
} from "./project-request.server";
import { ProjectAccessChooser } from "@/components/ProjectAccessChooser";
import { ProjectRecordReview } from "@/components/ProjectRecordReview";
import { projectRecordService } from "./project-record.server";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ProjectAccessReview } from "@/components/ProjectAccessReview";
import { confirmProjectDecision } from "./project-access.server";
import { PGlite } from "@electric-sql/pglite";
import { readFileSync, readdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PROJECT_RESOURCE_URL } from "./project-resource";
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
vi.mock("./workspace.server", () => ({
  readWorkspaceRow: fallback,
  mutateWorkspace: fallback,
}));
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
  readFileSync("scripts/mcp-project-lifecycle/" + name + "-design.sql", "utf8").replaceAll(
    "'" + MCP_RESOURCE_URL + "'",
    "'" + PROJECT_RESOURCE_URL + "'",
  );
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
  for (const name of ["lifecycle", "record", "disconnect", "binding", "projection", "owner"])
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
    [req, app, redirect, scope, await challenge(), PROJECT_RESOURCE_URL, nowPlus(600)],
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
async function issue(scope = full, who = owner, projectId = "chosen", accessHash?: string) {
  const { view } = await prepare(scope, projectId, who);
  expect(view).toBeTruthy();
  const code = tag(),
    access = accessHash ?? tag(),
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
const records = projectRecordService(one);
async function preview(grant: string, collection = "content", id = "show") {
  const target = {
    expectedOwnerId: owner,
    grantId: grant,
    collection,
    key: id,
  };
  const info = await records.preview(owner, target);
  if (!info) throw Error("missing record preview");
  const base = { expectedOwnerId: owner, grantId: grant, ticket: info.ticket };
  return {
    info,
    base,
    decide: async (allow: boolean) =>
      !!(await records.decide(owner, {
        ...base,
        action: allow ? "share" : "decline",
      })),
  };
}
describe("project review through database, service and MCP", () => {
  it("binds the review to the active account and decision and never returns server-only metadata", async () => {
    const { view } = await prepare();
    expect(view).toMatchObject({
      expectedOwnerId: owner,
      clientName: "Example App",
      candidate: {
        projectId: "chosen",
        name: "chosen",
        clientId: client,
        scope: full,
      },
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
  it("binds the project chooser, preview and record receipt to one authenticated owner", async () => {
    const { view, req } = await prepare();
    expect(view).toBeTruthy();
    const context = {
      currentUserId: owner,
      expectedOwnerId: owner,
      email: "owner@example.test",
      locale: "en" as const,
    };
    const chooser = renderToStaticMarkup(
      createElement(ProjectAccessChooser, {
        ...context,
        req,
        clientId: client,
        projects: [{ id: "chosen", name: "chosen" }],
        onPrepare: (cmd, signal) => consent.prepare(owner, cmd, nowPlus(3600), signal),
        onDecision: (cmd, signal) =>
          confirmProjectDecision(one, owner, cmd, async () => tag(), signal),
      }),
    );
    expect(chooser).toContain("Choose a project");
    expect(chooser).toContain("chosen");
    expect(chooser).not.toContain("Allow read access");
    expect(chooser).not.toContain(req);
    const signal = AbortSignal.abort();
    const never = vi.fn(async () => null);
    expect(
      await projectConsentService(never).prepare(
        owner,
        { req, clientId: client, expectedOwnerId: owner, projectId: "chosen" },
        nowPlus(3600),
        signal,
      ),
    ).toBeNull();
    expect(never).not.toHaveBeenCalled();
    const { grant, access } = await issue();
    const { info, base } = await preview(grant);
    const html = renderToStaticMarkup(
      createElement(ProjectRecordReview, {
        ...context,
        candidate: info,
        onDecision: (cmd, signal) => records.decide(owner, cmd, signal),
      }),
    );
    for (const shown of [
      "Review one record",
      "Example title",
      "Reviewed body",
      "Share this record",
      "Example App",
    ])
      expect(html).toContain(shown);
    for (const hidden of [owner, req, info.ticket, grant, access, "PRIVATE", redirect])
      expect(html).not.toContain(hidden);
    expect(await records.decide(owner, { ...base, action: "share" }, signal)).toBeNull();
    expect(data(await call(access, "list_content"))).toEqual([]);
    const command = { ...base, action: "share" };
    expect(await records.decide(owner, command)).toEqual(command);
    expect(data(await call(access, "get_content", { contentId: "show" }))).toEqual(info.record);
    expect(await records.decide(owner, command)).toBeNull();
    const withdrawal = { ...base, action: "withdraw" };
    expect(await records.decide(owner, withdrawal)).toEqual(withdrawal);
    expect(await call(access, "get_content", { contentId: "show" })).toMatchObject(denied);
  });
  it("rolls back a 51st inclusion and keeps every prior inclusion readable", async () => {
    const { access, grant } = await issue();
    await root();
    await db.query(
      `INSERT INTO public.workspace_entities (user_id,collection,entity_id,data)
       SELECT $1,'content','cap_'||i,jsonb_build_object('id','cap_'||i,'projectId','chosen','title','Title '||i)
       FROM generate_series(1,51) i`,
      [owner],
    );
    await serve();
    for (let i = 1; i <= 50; i++)
      expect(await (await preview(grant, "content", "cap_" + i)).decide(true)).toBe(true);
    const initial = data(await call(access, "list_content"));
    expect(initial).toHaveLength(50);
    const over = await preview(grant, "content", "cap_51");
    expect(await over.decide(true)).toBe(false);
    expect(data(await call(access, "list_content"))).toEqual(initial);
    expect(await call(access, "get_content", { contentId: "cap_51" })).toMatchObject(denied);
    expect(await over.decide(false)).toBe(true);
  }, 30000);
  it("admits a project HTTP request and rechecks the grant after a mid-batch revocation", async () => {
    const token = PROJECT_ACCESS_PREFIX + "s".repeat(43);
    const digest = await projectAccessHash(token);
    expect(digest).toMatch(/^[a-f0-9]{64}$/);
    const { grant, access } = await issue(full, owner, "chosen", digest!);
    const p = await preview(grant);
    expect(await p.decide(true)).toBe(true);
    const get = {
      jsonrpc: "2.0",
      ...msg("get_content", { contentId: "show" }),
    };
    const post = (auth: string, body: unknown) =>
      new Request(PROJECT_RESOURCE_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer " + auth,
        },
        body: JSON.stringify(body),
      });
    const fake = await handleProjectRequest(post(access, get), deps);
    expect(fake.status).toBe(401);
    const issued = await handleProjectRequest(
      post(token, [
        get,
        {
          ...get,
          id: 10,
          params: { name: "publish_content", arguments: { contentId: "show" } },
        },
      ]),
      deps,
    );
    expect(issued.status).toBe(200);
    const pair = await issued.json();
    expect(data(pair[0])).toEqual(p.info.record);
    expect(pair[1]).toMatchObject(denied);
    let count = 0;
    const events: ProjectAudit[] = [];
    const res = await handleProjectRequest(post(token, [get, { ...get, id: 10 }]), {
      ...deps,
      audit: async (event) => {
        events.push(event);
        if (++count === 1) {
          const target = { expectedOwnerId: owner, grantId: grant };
          expect(await records.revoke(owner, target)).toEqual(target);
        }
      },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(data(body[0])).toEqual(p.info.record);
    expect(body[1]).toMatchObject({ ...denied, id: 10 });
    expect(events.map((e) => e.outcome)).toEqual(["success", "denied"]);
    expect(JSON.stringify(events)).not.toMatch(
      /PRIVATE|Reviewed body|show|chosen|milo_project_at_|[0-9a-f]{64}/,
    );
    expect((await handleProjectRequest(post(token, get), deps)).status).toBe(401);
  });
  it("applies withdrawal and owner disconnect to active credentials and rejects stale refresh", async () => {
    const { access, grant, refresh } = await issue();
    const { info, decide } = await preview(grant);
    expect(await decide(true)).toBe(true);
    expect(data(await call(access, "list_content"))).toHaveLength(1);
    expect(await one("SELECT pilot_bound.withdraw($1,$2,$3)", [other, grant, info.ticket])).toBe(
      false,
    );
    expect(await one("SELECT pilot_bound.withdraw($1,$2,$3)", [owner, grant, info.ticket])).toBe(
      true,
    );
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
      await dispatchProjectAccess(access, msg("list_projects"), {
        ...deps,
        one: between,
      }),
    ).toMatchObject(denied);
    expect(log.at(-1)).toEqual({
      method: "tools/call",
      tool: "list_projects",
      outcome: "denied",
    });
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
  it("retires a project when its business identity changes alongside its display name", async () => {
    const { access } = await issue("milo.projects.read", owner, "unrelated");
    await root();
    await db.query(
      'UPDATE public.workspace_entities SET data=data||\'{"name":"Replacement","businessName":"New owner"}\' WHERE user_id=$1 AND collection=\'projects\' AND entity_id=\'unrelated\'',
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
      dispatchProjectAccess(access, msg("list_projects"), {
        ...deps,
        one: read,
        bump: counted,
      });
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
        await dispatchProjectAccess(access, msg("list_projects"), {
          ...deps,
          one: read,
        }),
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
      await handleMcpMessage(bound, msg("list_projects"), {
        readProjectGrant: reader,
      }),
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
      "SELECT pilot_life.preview_record(NULL,NULL,NULL,NULL,NULL,NULL)",
      "SELECT pilot_life.decide_record(NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL)",
      "SELECT pilot_life.revoke_record(NULL,NULL)",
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

describe("owner-only record and grant controls", () => {
  it("can close one grant without affecting another grant for the same app", async () => {
    const a = await issue();
    const b = await issue();
    const ar = await preview(a.grant);
    const br = await preview(b.grant);
    expect(await ar.decide(true)).toBe(true);
    expect(await br.decide(true)).toBe(true);
    const target = { expectedOwnerId: owner, grantId: a.grant };
    expect(await records.revoke(other, target)).toBeNull();
    expect(await records.revoke(other, { ...target, expectedOwnerId: other })).toBeNull();
    expect(data(await call(a.access, "list_content"))).toHaveLength(1);
    expect(await records.revoke(owner, target)).toEqual(target);
    expect(await call(a.access, "list_projects")).toMatchObject(denied);
    expect(
      await one("SELECT pilot_bound.mint($1,$2,'refresh_token',$3,$4,$5,NULL,NULL)", [
        owner,
        client,
        a.refresh,
        tag(),
        tag(),
      ]),
    ).toBe(false);
    expect(data(await call(b.access, "list_content"))).toHaveLength(1);
    expect(
      await records.decide(owner, {
        ...br.base,
        grantId: a.grant,
        action: "withdraw",
      }),
    ).toBeNull();
    expect(data(await call(b.access, "list_content"))).toHaveLength(1);
    expect(await records.decide(owner, { ...br.base, action: "withdraw" })).toEqual({
      ...br.base,
      action: "withdraw",
    });
    expect(data(await call(b.access, "list_content"))).toHaveLength(0);
  });
  it("rejects foreign, fabricated and out-of-scope previews, and a denied record cannot be reopened with its ticket", async () => {
    const a = await issue("milo.projects.read");
    const b = await issue();
    const target = {
      expectedOwnerId: owner,
      grantId: b.grant,
      key: "show",
      collection: "content",
    };
    expect(await records.preview(owner, { ...target, grantId: a.grant })).toBeNull();
    expect(await records.preview(other, target)).toBeNull();
    expect(await records.preview(other, { ...target, expectedOwnerId: other })).toBeNull();
    for (const patch of [
      { collection: "audits" },
      { collection: "services" },
      { key: "" },
      { key: "x".repeat(65) },
      { projectId: "unrelated" },
      { grantId: randomUUID() },
    ])
      expect(await records.preview(owner, { ...target, ...patch })).toBeNull();
    const p = await preview(b.grant);
    const action = { ...p.base, action: "share" };
    const stop = new AbortController();
    stop.abort();
    expect(await records.decide(owner, action, stop.signal)).toBeNull();
    expect(await records.decide(owner, { ...action, grantId: a.grant })).toBeNull();
    expect(await records.decide(owner, { ...action, record: { id: "extra" } })).toBeNull();
    expect(await p.decide(false)).toBe(true);
    expect(await p.decide(true)).toBe(false);
    expect(data(await call(b.access, "list_content"))).toEqual([]);
  });
  it("keeps owner withdrawal and revocation available while a client is disabled", async () => {
    const a = await issue();
    const p = await preview(a.grant);
    expect(await p.decide(true)).toBe(true);
    const pending = await preview(a.grant, "opportunities");
    await root();
    await db.query(
      "UPDATE public.oauth_clients SET disabled_at=clock_timestamp() WHERE client_id=$1",
      [client],
    );
    await serve();
    try {
      expect(await pending.decide(true)).toBe(false);
      expect(
        await records.preview(owner, {
          expectedOwnerId: owner,
          grantId: a.grant,
          collection: "content",
          key: "hidden",
        }),
      ).toBeNull();
      const cmd = { ...p.base, action: "withdraw" };
      expect(await records.decide(owner, cmd)).toEqual(cmd);
      const target = { expectedOwnerId: owner, grantId: a.grant };
      expect(await records.revoke(owner, target)).toEqual(target);
    } finally {
      await root();
      await db.query("UPDATE public.oauth_clients SET disabled_at=NULL WHERE client_id=$1", [
        client,
      ]);
      await serve();
    }
    expect(await call(a.access, "list_projects")).toMatchObject(denied);
  });
  it("does not grant access when the displayed projection is replaced before the owner confirms", async () => {
    const a = await issue();
    const p = await preview(a.grant, "opportunities");
    await root();
    await db.query(
      "UPDATE public.workspace_entities SET data=data||'{\"title\":\"Replacement\"}'::jsonb WHERE user_id=$1 AND collection='opportunities' AND entity_id='show'",
      [owner],
    );
    await serve();
    expect(await p.decide(true)).toBe(false);
    expect(data(await call(a.access, "list_opportunities"))).toEqual([]);
  });
});
