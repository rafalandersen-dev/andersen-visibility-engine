import { describe, expect, it, vi } from "vitest";
import { PROJECT_RESOURCE_URL } from "./project-resource";
import {
  PROJECT_AUTHORIZATION_URL,
  PROJECT_TOKEN_URL,
  projectEndpoint,
  type ProjectEndpointEvent,
} from "./project-endpoint.server";

const input = {
  client_id: "sample",
  redirect_uri: "https://app.example/callback",
  code_challenge: "a".repeat(43),
  code_challenge_method: "S256",
  state: "never_log_me",
  scope: "milo.projects.read",
  response_type: "code",
  resource: PROJECT_RESOURCE_URL,
};
const query = new URLSearchParams(input).toString();
const start = (suffix = "") => new Request(PROJECT_AUTHORIZATION_URL + "?" + query + suffix);
const form = (
  body = "client_id=sample",
  type = "application/x-www-form-urlencoded",
  extra: Record<string, string> = {},
) =>
  new Request(PROJECT_TOKEN_URL, {
    method: "POST",
    body,
    headers: { "Content-Type": type, ...extra },
  });
const fixture = () => ({
  sourceKey: "trusted-peer",
  one: vi.fn(
    async (_sql: string, _params: readonly unknown[]) => "10000000-0000-4000-8000-000000000001",
  ),
  bump: vi.fn(async (_bucket: string, _key: string, _time: string) => 1),
  audit: vi.fn(async (_event: ProjectEndpointEvent) => {}),
  now: () => Date.parse("2026-12-28T13:00:00Z"),
});
describe("project endpoint admission", () => {
  it("applies the 30-request source limit before reading or resolving the code", async () => {
    const d = fixture();
    d.bump.mockResolvedValue(31);
    const req = form();
    const res = await projectEndpoint("token", req, d);
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("3600");
    expect(req.bodyUsed).toBe(false);
    expect(d.bump).toHaveBeenCalledTimes(1);
    expect(d.one).not.toHaveBeenCalled();
    expect(d.audit).toHaveBeenCalledWith({ operation: "token", outcome: "limited" });
  });
  it("checks source and client ceilings independently and never logs the incoming request", async () => {
    const d = fixture();
    d.bump.mockResolvedValueOnce(30).mockResolvedValueOnce(15);
    const res = await projectEndpoint("authorization", start(), d);
    expect(res.status).toBe(200);
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("cache-control")).toBe("no-store");
    d.bump.mockResolvedValueOnce(30).mockResolvedValueOnce(16);
    expect((await projectEndpoint("authorization", start(), d)).status).toBe(429);
    expect(d.one).toHaveBeenCalledTimes(1);
    const events = d.audit.mock.calls.map(([e]) => e.outcome);
    expect(events).toEqual(["accepted", "limited"]);
    expect(JSON.stringify([...d.bump.mock.calls, ...d.audit.mock.calls])).not.toMatch(
      /never_log_me|trusted-peer|sample|app\.example/,
    );
  });
  it("returns no result if admission or the outcome log is unavailable", async () => {
    const d = fixture();
    d.bump
      .mockResolvedValueOnce(0)
      .mockResolvedValueOnce(1)
      .mockRejectedValueOnce(Error("test-only"));
    for (let i = 0; i < 2; i++) {
      const res = await projectEndpoint("authorization", start(), d);
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ error: "temporarily_unavailable" });
    }
    expect(d.one).not.toHaveBeenCalled();
    d.audit.mockRejectedValueOnce(Error("test-only"));
    const res = await projectEndpoint("authorization", start(), d);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "temporarily_unavailable" });
    expect(d.one).toHaveBeenCalledTimes(1);
  });
  it("rejects duplicated, malformed, oversized and misrouted fields before any database call", async () => {
    const d = fixture();
    for (const suffix of [
      "&scope=x",
      "&%73tate=y",
      "&extra=x",
      "&client_id=other",
      "&state=%zz",
      "&ownerId=sample",
      "&foo=" + "x".repeat(20000),
    ])
      expect((await projectEndpoint("authorization", start(suffix), d)).status).toBe(400);
    for (const req of [
      form("client_id=x&client_id=y"),
      form("client_id=sample&grant_type=refresh_token&refresh_token=bad%xy"),
      form("client_id=sample&code=" + "s".repeat(20001)),
      form("client_id=a", undefined, { "content-length": "123" }),
      form("client_id=a", undefined, { "content-encoding": "gzip" }),
      form("client_id=a", undefined, { Authorization: "Bearer invalid" }),
    ])
      expect((await projectEndpoint("token", req, d)).status).toBe(400);
    expect((await projectEndpoint("token", form("{}", "application/json"), d)).status).toBe(415);
    expect((await projectEndpoint("token", new Request(PROJECT_TOKEN_URL), d)).status).toBe(405);
    expect(
      (await projectEndpoint("token", new Request(PROJECT_TOKEN_URL + "?code=unused"), d)).status,
    ).toBe(404);
    expect(
      (await projectEndpoint("authorization", new Request(PROJECT_RESOURCE_URL + "?" + query), d))
        .status,
    ).toBe(404);
    expect(d.one).not.toHaveBeenCalled();
  });
  it("allows cancellation while a request body is unavailable", async () => {
    const d = fixture();
    const ctl = new AbortController();
    let notify!: () => void;
    const ready = new Promise<void>((resolve) => {
      notify = resolve;
    });
    const stream = new ReadableStream<Uint8Array>(
      {
        pull() {
          notify();
        },
      },
      { highWaterMark: 0 },
    );
    const options: RequestInit & { duplex: "half" } = {
      method: "POST",
      body: stream,
      duplex: "half",
      signal: ctl.signal,
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
    };
    const res = projectEndpoint("token", new Request(PROJECT_TOKEN_URL, options), d);
    await ready;
    ctl.abort();
    expect((await res).status).toBe(503);
    expect(d.one).not.toHaveBeenCalled();
  });
});
