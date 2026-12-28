import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MCP_RESOURCE_URL, pkceChallengeS256, sha256Hex } from "./oauth.server";
import type { Scalar } from "./project-access.server";
import { PROJECT_RESOURCE_URL, projectAccessHash } from "./project-request.server";
import {
  exchangeProjectToken,
  newProjectCode,
  projectCodeHash,
  projectRefreshHash,
  type ProjectExchangeInput,
} from "./project-exchange.server";

const forbidden = vi.hoisted(() =>
  vi.fn(() => {
    throw Error("Unexpected external call");
  }),
);
vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: { from: forbidden, rpc: forbidden },
}));

const now = () => Date.parse("2026-12-28T15:00:00Z");
const base = {
  client_id: "sample_app",
  resource: PROJECT_RESOURCE_URL,
} as const;
const clientRequest = () =>
  ({
    ...base,
    grant_type: "authorization_code",
    code: newProjectCode(),
    code_verifier: "a.~_-".repeat(12),
    redirect_uri: "https://client.example/return",
  }) satisfies ProjectExchangeInput;
const refresh = (value: string) => ({
  ...base,
  grant_type: "refresh_token",
  refresh_token: value,
});
const online = "milo.projects.read milo.content.read";
const scope = online + " offline_access";
const expiresAt = "2026-12-28T16:01:02.984321+01:00";
const granted = { scope, expiresAt };
const denied = { status: 400, body: { error: "invalid_grant" } };
const unavailable = { status: 503, body: { error: "temporarily_unavailable" } };
const statement = "SELECT pilot_bound.exchange($1,$2,$3,$4,$5,$6,$7,$8)";
const one = vi.fn<Scalar>();
const exchange = (data: unknown) => exchangeProjectToken(data, one, now);
beforeEach(() => {
  vi.stubGlobal("fetch", forbidden);
  forbidden.mockClear();
  one.mockReset().mockResolvedValue(granted);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  expect(forbidden).not.toHaveBeenCalled();
});

describe("isolated project credential exchange", () => {
  it("uses only the dedicated resource and fresh, non-interchangeable credential types", async () => {
    expect(PROJECT_RESOURCE_URL).toBe("https://milogrowth.com/api/mcp/project");
    const input = clientRequest();
    const code = input.code;
    expect(code).toMatch(/^milo_project_code_[A-Za-z0-9_-]{43}$/);
    expect(newProjectCode()).not.toBe(code);
    const res = await exchange(input);
    if (res.status !== 200) throw Error("missing confirmed response");
    const { access_token: access, refresh_token: rotation } = res.body;
    expect(access).toMatch(/^milo_project_at_[A-Za-z0-9_-]{43}$/);
    expect(rotation).toMatch(/^milo_project_rt_[A-Za-z0-9_-]{43}$/);
    expect(res.body).toEqual({
      access_token: access,
      refresh_token: rotation,
      token_type: "Bearer",
      scope,
      expires_in: 62,
    });
    const hashes = [
      await projectCodeHash(code),
      await projectAccessHash(access),
      await projectRefreshHash(rotation!),
    ];
    expect(new Set(hashes).size).toBe(3);
    for (const [index, kind] of ["code", "access", "refresh"].entries()) {
      const raw = [code, access, rotation!][index];
      expect(hashes[index]).toBe(
        await sha256Hex(`milo:project:${kind}:v1\0${PROJECT_RESOURCE_URL}\0${raw}`),
      );
      expect(hashes[index]).not.toBe(await sha256Hex(raw));
      for (const [other, hash] of [
        projectCodeHash,
        projectAccessHash,
        projectRefreshHash,
      ].entries())
        if (other !== index) expect(await hash(raw)).toBeNull();
    }
    expect(one.mock.calls).toEqual([
      [
        statement,
        [
          base.client_id,
          input.grant_type,
          ...hashes,
          input.redirect_uri,
          await pkceChallengeS256(input.code_verifier),
          PROJECT_RESOURCE_URL,
        ],
      ],
    ]);
    const args = JSON.stringify(one.mock.calls);
    for (const literal of [code, input.code_verifier, access, rotation!])
      expect(args).not.toContain(literal);
  });

  it("keeps an online-only code online and uses the committed access deadline", async () => {
    one.mockResolvedValueOnce({
      scope: online,
      expiresAt: "2026-12-28T16:00:00Z",
    });
    const res = await exchange(clientRequest());
    expect(res).toEqual({
      status: 200,
      body: {
        access_token: expect.any(String),
        token_type: "Bearer",
        scope: online,
        expires_in: 3600,
      },
    });
    expect(one).toHaveBeenCalledOnce();
  });

  it("submits a single claim per attempt with the exact client, redirect and S256 verifier", async () => {
    const input = clientRequest();
    const digest = await projectCodeHash(input.code);
    const expected = await pkceChallengeS256(input.code_verifier);
    let spent = false;
    one.mockImplementation(
      async (sql, [client, kind, source, , , redirect, challenge, audience]) => {
        if (
          sql !== statement ||
          spent ||
          client !== input.client_id ||
          kind !== input.grant_type ||
          source !== digest ||
          redirect !== input.redirect_uri ||
          challenge !== expected ||
          audience !== base.resource
        )
          return null;
        spent = true;
        return granted;
      },
    );
    for (const patch of [
      { client_id: "other" },
      { redirect_uri: input.redirect_uri + "/different" },
      { code_verifier: "b".repeat(43) },
      { code: newProjectCode() },
    ])
      expect(await exchange({ ...input, ...patch })).toEqual(denied);
    const results = await Promise.all([exchange(input), exchange(input)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 400]);
    expect(one).toHaveBeenCalledTimes(6);
  });

  it("rotates both opaque values and leaves a rejected replay to the transaction", async () => {
    const issued = await exchange(clientRequest());
    if (issued.status !== 200 || !issued.body.refresh_token) throw Error("missing refresh");
    const first = issued.body.refresh_token;
    const source = await projectRefreshHash(first);
    one.mockClear().mockResolvedValueOnce(granted).mockResolvedValue(null);
    const rotated = await exchange(refresh(first));
    if (rotated.status !== 200 || !rotated.body.refresh_token) throw Error("rotation missing");
    expect(rotated.body.access_token).not.toBe(issued.body.access_token);
    expect(rotated.body.refresh_token).not.toBe(first);
    expect(one.mock.calls).toEqual([
      [
        statement,
        [
          base.client_id,
          "refresh_token",
          source,
          await projectAccessHash(rotated.body.access_token),
          await projectRefreshHash(rotated.body.refresh_token),
          null,
          null,
          base.resource,
        ],
      ],
    ]);
    expect(await exchange(refresh(first))).toEqual(denied);
    expect(one).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(one.mock.calls)).not.toContain(first);
  });

  it("rejects cross-channel credentials and untrusted fields before SQL", async () => {
    const good = clientRequest();
    const rotated = refresh("milo_project_rt_" + "A".repeat(43));
    for (const value of [good, rotated]) {
      for (const patch of [
        { resource: undefined },
        { resource: MCP_RESOURCE_URL },
        { resource: base.resource + "/" },
        { client_id: "two words" },
        { client_secret: "" },
        { scope },
        { scope: online },
        { scope: "milo.content.write" },
        { ownerId: "another" },
        { project_id: "x" },
        { id: 1 },
        { grant_id: "x" },
        { expires_in: 200 },
        { grant_type: "client_credentials" },
      ]) {
        expect((await exchange({ ...value, ...patch })).status).toBe(400);
      }
    }
    for (const patch of [
      { redirect_uri: "https://client.example/cb#fragment" },
      { redirect_uri: "http://example.test/" },
      { redirect_uri: "https://user:pass@client.example/cb" },
      { redirect_uri: " https://client.example/cb" },
      { refresh_token: rotated.refresh_token },
      { code_verifier: "b".repeat(42) },
      { code_verifier: "b".repeat(129) },
      { code_verifier: "!".repeat(50) },
      { code_verifier: undefined },
    ]) {
      expect((await exchange({ ...good, ...patch })).status).toBe(400);
    }
    for (const token of ["milo_mcp_", "milo_at_", "milo_rt_", "milo_project_at_", ""]) {
      const raw = token + "A".repeat(43);
      expect(await exchange({ ...good, code: raw })).toEqual(denied);
      expect(await exchange(refresh(raw))).toEqual(denied);
    }
    expect(await exchange(refresh(good.code))).toEqual(denied);
    expect(await exchange({ ...good, code: rotated.refresh_token })).toEqual(denied);
    expect((await exchange({ ...rotated, code_verifier: good.code_verifier })).status).toBe(400);
    expect(one).not.toHaveBeenCalled();
  });

  it("never exposes tokens on a malformed, expired or overlong database receipt", async () => {
    const input = clientRequest();
    for (const receipt of [
      undefined,
      true,
      {},
      { ...granted, ownerId: "other" },
      { ...granted, scope: "milo.projects.read milo.content.write" },
      { ...granted, scope: "milo.content.read" },
      { ...granted, scope: scope + " offline_access" },
      ...[
        "invalid",
        "2026-12-28T15:00:00Z",
        "2026-12-28T15:00:00.900Z",
        "2026-12-28T16:00:00.001Z",
      ].map((expiresAt) => ({ scope, expiresAt })),
    ]) {
      one.mockResolvedValueOnce(receipt);
      expect(await exchange(input)).toEqual(unavailable);
    }
    one.mockResolvedValueOnce({ ...granted, scope: online });
    expect(await exchange(refresh("milo_project_rt_" + "A".repeat(43)))).toEqual(unavailable);
    expect(await exchangeProjectToken(input, one, () => NaN)).toEqual(unavailable);
  });

  it("keeps uncertain commits terminal, unlogged and free of private errors", async () => {
    const logs = (["error", "warn", "log", "info", "debug"] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(() => {}),
    );
    const input = clientRequest();
    one.mockRejectedValueOnce(Error("private transaction detail " + input.code));
    expect(await exchange(input)).toEqual(unavailable);
    expect(one).toHaveBeenCalledOnce();
    expect((await exchange(clientRequest())).status).toBe(200);
    for (const log of logs) expect(log).not.toHaveBeenCalled();
  });
});
