import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, it, vi } from "vitest";
import { fetchHomepageViaPinnedHop } from "./client.server";
import { readAdmittedInspection, inspectionConfig } from "./inspection-client.server";
import { inspectionEvidenceFor } from "./inspection-reader.server";
import {
  INSPECTION_ORIGIN,
  INSPECTION_SERVICE,
  inspectionResource,
  inspectionRequest,
} from "./inspection-protocol";
import { createPinnedHopService } from "./service.server";
import { importHopKey, toBase64 } from "./protocol";
import type { PinnedResource } from "../homepage-fetch.server";

const address = "93.184.216.34";
const signal = () => AbortSignal.timeout(8000);
const deadline = () => performance.now() + 8000;
const fixture = {
  url: INSPECTION_ORIGIN + "/pricing",
  status: 200,
  body: "<title>Łódź</title>",
  headers: {
    "content-type": "text/html; charset=windows-1250",
    "x-robots-tag": "noindex, nofollow",
    "set-cookie": "fixture=unrelated",
    link: "fixture-link",
  },
  truncated: false,
  contentAccepted: true,
  observedAt: "2026-12-04T00:00:00Z",
} satisfies PinnedResource;

afterEach(() => vi.unstubAllEnvs());

it("identifies only exact authorized resources, purposes and company service configuration", () => {
  expect(inspectionResource(INSPECTION_ORIGIN + "/", "technical")).toBe("/");
  expect(inspectionResource(INSPECTION_ORIGIN + "/robots.txt", "technical")).toBeUndefined();
  for (const url of [
    INSPECTION_ORIGIN + "/pricing?source=other",
    INSPECTION_ORIGIN + "/login",
    INSPECTION_ORIGIN + "/admin",
    "https://other.example/pricing",
  ]) {
    expect(inspectionResource(url, "technical")).toBeUndefined();
  }
  expect(inspectionRequest.shape.resource.safeParse("/pricing").success).toBe(true);
  for (const resource of [
    "/login",
    "/admin",
    "/api",
    "/pricing?source=other",
    "https://other.example/pricing",
  ])
    expect(inspectionRequest.shape.resource.safeParse(resource).success).toBe(false);
  vi.stubEnv("MILO_PINNED_HOP_URL", INSPECTION_SERVICE);
  vi.stubEnv("MILO_PINNED_HOP_KEY", "unit-test-only");
  expect(inspectionConfig(INSPECTION_ORIGIN)?.endpoint).toBe(INSPECTION_SERVICE);
  expect(inspectionConfig("https://other.example")).toBeNull();
  vi.stubEnv("MILO_PINNED_HOP_URL", "https://other.example");
  expect(inspectionConfig(INSPECTION_ORIGIN)).toBeNull();
});

it("transfers only recognized evidence and keeps partial or unrepresentable reads honest", () => {
  expect(inspectionEvidenceFor(fixture)).toEqual({
    status: 200,
    media: "text/html",
    ranged: false,
    partial: false,
    directives: ["noindex", "nofollow"],
    bodyB64: toBase64(fixture.body),
  });
  expect(
    inspectionEvidenceFor({
      ...fixture,
      status: 206,
      truncated: true,
      headers: { ...fixture.headers, "content-range": "bytes 1-4/10" },
    }),
  ).toMatchObject({ status: 206, ranged: true, partial: true });
  expect(
    inspectionEvidenceFor({
      ...fixture,
      headers: { "content-type": "application/xml; charset=iso-8859-2" },
    }),
  ).toBeNull();
  expect(
    inspectionEvidenceFor({
      ...fixture,
      headers: { ...fixture.headers, "x-robots-tag": "otherbot: noindex" },
    }),
  ).toBeNull();
  expect(inspectionEvidenceFor({ ...fixture, status: 302 })).toBeNull();
});

it("keeps the existing signed homepage round trip and a distinct single-use inspection on one service", async () => {
  const key = await importHopKey(crypto.randomUUID());
  const inspection = vi.fn(async () => inspectionEvidenceFor(fixture));
  const hop = vi.fn(async () => ({
    kind: "response" as const,
    status: 200,
    headers: { "content-type": "text/html" },
    body: "homepage",
    contentAccepted: true,
    truncated: false,
  }));
  const service = createPinnedHopService({ key, inspection, hop });
  const server = createServer(service.handle);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const endpoint = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  let readRequest: Request | undefined;
  const config = {
    key,
    endpoint,
    resolve: async () => [{ address, family: 4 }],
    fetchImpl: (async (input, init) => {
      const req = new Request(input, init);
      if (req.url.endsWith("/read")) readRequest = req.clone();
      return fetch(req);
    }) satisfies typeof fetch,
  };
  try {
    expect(await fetchHomepageViaPinnedHop(INSPECTION_ORIGIN, config)).toMatchObject({
      code: "ok",
      html: "homepage",
    });
    const pending = vi.fn();
    const result = await readAdmittedInspection(
      config,
      "/pricing",
      address,
      signal(),
      deadline(),
      pending,
    );
    expect(result).toMatchObject({
      url: fixture.url,
      status: 200,
      body: fixture.body,
      headers: { "content-type": "text/html", "x-robots-tag": "noindex, nofollow" },
    });
    expect(Object.keys(result!.headers)).toEqual(["content-type", "x-robots-tag"]);
    expect(pending.mock.calls).toEqual([[true], [false]]);
    expect(inspection).toHaveBeenCalledWith(
      "/pricing",
      address,
      4,
      expect.any(AbortSignal),
      expect.any(Number),
    );
    expect(hop).toHaveBeenCalledOnce();
    expect((await fetch(readRequest!)).status).toBe(409);
    expect(inspection).toHaveBeenCalledOnce();
    const wrongKey = await importHopKey(crypto.randomUUID());
    await expect(
      readAdmittedInspection(
        { ...config, key: wrongKey },
        "/",
        address,
        signal(),
        deadline(),
        vi.fn(),
      ),
    ).rejects.toThrow();
    expect(inspection).toHaveBeenCalledOnce();
    // A reply lost after dispatch has an unknown remote outcome. Leave the slot
    // held until its normal expiry rather than releasing it prematurely.
    const uncertain = vi.fn();
    const lost = {
      ...config,
      fetchImpl: (async (input, init) => {
        if (String(input).endsWith("/read")) return new Response("{}", { status: 200 });
        return fetch(input, init);
      }) satisfies typeof fetch,
    };
    await expect(
      readAdmittedInspection(lost, "/", address, signal(), deadline(), uncertain),
    ).rejects.toThrow();
    expect(uncertain.mock.calls).toEqual([[true]]);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
