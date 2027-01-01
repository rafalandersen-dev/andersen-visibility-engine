// Wire-only lab: the actual Supabase/PostgREST client can reach only this injected
// transport. No database URL, account configuration, live credentials or jobs.
import { createClient } from "@supabase/supabase-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { savedAssetKey } from "@/lib/schedule-snapshot";
import type { ContentAsset, Project } from "@/lib/types";
import { commitBooking, usesAtomicBookings, type BookingInput } from "./booking-transaction.server";
import { publicationVersion } from "./publication-version";
import { buildActiveInternalPaths } from "./publish-targets";
vi.mock("@/integrations/supabase/client.server", () => ({
  get supabaseAdmin() {
    return client;
  },
}));

const origin = "https://booking-adapter.invalid";
const request = vi.fn<typeof fetch>();
const fixture = (url: string) =>
  createClient(url, "synthetic-fixture", {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { fetch: request },
  });
const client = fixture(origin);
const owner = "10000000-0000-4000-8000-000000000001";
const oldId = "10000000-0000-4000-8000-0000000000ab";
const newId = "10000000-0000-4000-8000-0000000000cd";
const lease = "10000000-0000-4000-8000-0000000000ef";
const slot = "2099-12-01T10:00:00.123456Z";
const offset = "2099-12-01T15:45:00.123456+05:45";
const otherTime = "2099-12-01T10:00:00.123457Z";
const pending = {
  id: newId,
  publish_at: offset,
  status: "pending",
  rev: 8,
  created_at: "2026-12-29T01:00:00Z",
  user_id: owner,
  asset_id: "a",
  project_id: "p",
  attempts: 0,
};
const cancelled = { ...pending, id: oldId, status: "cancelled" };
const changed = { message: "schedule_changed" };
const unconfirmed = { message: "schedule_unconfirmed" };

async function input(action: BookingInput["action"] = "manual"): Promise<BookingInput> {
  const prior =
    action === "automatic"
      ? null
      : {
          id: oldId,
          publishAt: slot,
          status: "pending" as const,
        };
  const project = {
    id: "p",
    name: "Synthetic fixture",
    websiteUrl: "https://site.invalid",
    publishMode: "manualLive",
    connectorType: "wordpress",
    wordpress: { siteUrl: "https://site.invalid" },
    autoScheduler: { enabled: true, mode: "auto_publish" },
  } as unknown as Project;
  const asset = {
    id: "a",
    projectId: project.id,
    title: "Test article",
    slug: "test-article",
    markdown: "Synthetic fixture text",
    status: "Approved",
    ...(prior
      ? {
          scheduledPublishQueueId: prior.id,
          scheduledPublishStatus: prior.status,
          scheduledPublishAt: prior.publishAt,
        }
      : { autoSchedulerPlannedAt: slot }),
  } as ContentAsset;
  return {
    owner,
    project,
    assetId: asset.id,
    content: [asset],
    rev: 7,
    prior,
    action,
    requested: action === "cancel" ? null : slot,
    lease: action === "automatic" ? lease : null,
    expectedHash:
      action === "cancel"
        ? null
        : (await publicationVersion(asset, project, buildActiveInternalPaths(project, [asset])))
            .hash,
    expectedAsset: await savedAssetKey(asset),
  };
}

beforeEach(() => {
  vi.stubEnv("MILO_BOOKING_MODE", "atomic-v1");
  request.mockReset().mockRejectedValue(new Error("unexpected second request"));
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("unconfigured transport")));
});
afterEach(() => {
  try {
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  }
});

// Assert outside fetch. PostgREST converts provider exceptions to failure replies,
// which would otherwise mask a bad request in a test expecting a refusal.
function oneWrite() {
  expect(request).toHaveBeenCalledOnce();
  const [url, init] = request.mock.calls[0];
  expect(String(url)).toBe(origin + "/rest/v1/rpc/commit_publication_booking_v1");
  expect(init?.method).toBe("POST");
  expect(init?.signal).toBeInstanceOf(AbortSignal);
  const headers = new Headers(init?.headers);
  expect(headers.get("content-profile")).toBe("public");
  expect(headers.has("x-retry-count")).toBe(false);
  return JSON.parse(String(init?.body)) as Record<string, unknown>;
}

describe("booking acknowledgements at the Supabase boundary", () => {
  it.each([undefined, "legacy"] as const)(
    "keeps %s in legacy mode without contacting the new RPC",
    async (mode) => {
      vi.stubEnv("MILO_BOOKING_MODE", mode);
      expect(usesAtomicBookings()).toBe(false);
      await expect(commitBooking(await input())).rejects.toMatchObject(changed);
      expect(request).not.toHaveBeenCalled();
    },
  );
  it.each(["", "atomic", "V1", " atomic-v1"])("refuses unknown booking mode %j", async (mode) => {
    vi.stubEnv("MILO_BOOKING_MODE", mode);
    expect(() => usesAtomicBookings()).toThrow("booking_mode_invalid");
    await expect(commitBooking(await input())).rejects.toThrow("booking_mode_invalid");
    expect(request).not.toHaveBeenCalled();
  });
  it("refuses a different reviewed publication hash before sending", async () => {
    await expect(
      commitBooking({ ...(await input()), expectedHash: "b".repeat(64) }),
    ).rejects.toMatchObject(changed);
    expect(request).not.toHaveBeenCalled();
  });
  it.each(["manual", "automatic", "cancel"] as const)(
    "accepts only a confirmed %s result, preserving microseconds at a non-hour offset",
    async (action) => {
      const args = await input(action);
      const receipt = action === "cancel" ? cancelled : pending;
      request.mockResolvedValueOnce(Response.json(receipt));
      await expect(commitBooking(args)).resolves.toEqual(receipt);
      expect(oneWrite()).toEqual({
        owner_id: owner,
        action,
        project: "p",
        article: "a",
        expected: 7,
        saved: args.content[0],
        prior_id: args.prior?.id ?? null,
        prior_at: args.prior?.publishAt ?? null,
        prior_state: args.prior?.status ?? null,
        requested: args.requested,
        lease: args.lease,
        destination: null,
        version_hash: action === "cancel" ? null : expect.stringMatching(/^[a-f0-9]{64}$/),
      });
    },
  );
  it.each(["manual", "cancel"] as const)(
    "rejects an incorrect prior ID locally for %s",
    async (action) => {
      const args = await input(action);
      args.prior = { ...args.prior!, id: newId };
      await expect(commitBooking(args)).rejects.toMatchObject(changed);
      expect(request).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["reused prior ID", "manual", { ...pending, id: oldId }],
    ["prior ID with different letter case", "manual", { ...pending, id: oldId.toUpperCase() }],
    ["wrong cancelled ID", "cancel", { ...cancelled, id: newId }],
    ["cancel still pending", "cancel", { ...cancelled, status: "pending" }],
    ["cancel at the wrong instant", "cancel", { ...cancelled, publish_at: otherTime }],
    ["unadvanced cancellation revision", "cancel", { ...cancelled, rev: 7 }],
    ["wrong automatic ID", "automatic", { ...pending, id: null }],
    ["unconfirmed automatic row", "automatic", { ...pending, status: "review_required" }],
  ] as const)("refuses %s without sending again", async (_issue, action, reply) => {
    request.mockResolvedValueOnce(Response.json(reply));
    await expect(commitBooking(await input(action))).rejects.toMatchObject(unconfirmed);
    oneWrite();
  });

  it("compares the receipt with the new time rather than the previous one", async () => {
    const args = await input();
    args.requested = otherTime;
    request.mockResolvedValueOnce(Response.json(pending));
    await expect(commitBooking(args)).rejects.toMatchObject(unconfirmed);
    expect(oneWrite()).toMatchObject({ requested: otherTime, prior_at: slot });
  });

  it.each([
    { user_id: undefined },
    { user_id: oldId },
    { project_id: undefined },
    { project_id: "other" },
    { asset_id: undefined },
    { asset_id: "other" },
    { attempts: undefined },
    { attempts: 1 },
    { attempts: -1 },
    { attempts: "0" },
    { created_at: undefined },
    { created_at: "invalid" },
    { created_at: "2026-02-29T00:00:00Z" },
    { id: undefined },
    { id: "not-a-uuid" },
    { id: "00000000-0000-0000-0000-000000000000" },
    { id: "10000000-0000-4000-0000-0000000000cd" },
    { publish_at: undefined },
    { publish_at: otherTime },
    { publish_at: "2099-12-01T10:00:00.123Z" },
    { publish_at: "2099-12-01T10:00:00.1234560Z" },
    { publish_at: "2099-12-01T10:00:00.123456" },
    { publish_at: "2099-12-01T10:00:00.123456+00:01" },
    { publish_at: "2099-02-29T10:00:00.123456Z" },
    { rev: undefined },
    { rev: "8" },
    { rev: 7 },
    { rev: 9 },
    { rev: 8.5 },
    { status: undefined },
    { status: "published" },
    { status: "cancelled" },
    { status: "review_required" },
    { error: { message: "private diagnostics" } },
  ])("rejects an inconsistent or incomplete 200 receipt %#", async (patch) => {
    request.mockResolvedValueOnce(Response.json({ ...pending, ...patch }));
    await expect(commitBooking(await input())).rejects.toMatchObject(unconfirmed);
    oneWrite();
  });

  it.each([
    ["missing", () => new Response(null)],
    ["null", () => Response.json(null)],
    ["array", () => Response.json([pending])],
    ["duplicate rows", () => Response.json([pending, pending])],
    ["unexpected envelope", () => Response.json({ data: pending, error: null })],
    ["malformed JSON", () => new Response('{"status":"pend')],
    ["login page", () => new Response("<html>sign in</html>")],
    ["created", () => Response.json(pending, { status: 201 })],
    ["accepted", () => Response.json(pending, { status: 202 })],
    ["empty success", () => new Response(null, { status: 204 })],
    ["partial content", () => Response.json(pending, { status: 206 })],
    ["empty 404", () => new Response(null, { status: 404 })],
    ["404 list", () => Response.json([], { status: 404 })],
  ] as const)("never derives a receipt from a %s response", async (_label, reply) => {
    request.mockResolvedValueOnce(reply());
    await expect(commitBooking(await input())).rejects.toMatchObject(unconfirmed);
    oneWrite();
  });
});

describe("a refusal is different from a lost reply", () => {
  it.each([
    { code: ["P0001"], message: "stale_revision" },
    { code: "P0001", message: ["stale_revision"] },
    { code: "P0001", message: "booking_changed", data: pending },
    { code: "P0001", message: "booking_changed", details: { private: "diagnostics" } },
    { code: "P0001", message: "booking_changed", hint: 77 },
  ])("holds a malformed or contradictory refusal %# without retry", async (reply) => {
    request.mockResolvedValueOnce(Response.json(reply, { status: 400 }));
    await expect(commitBooking(await input())).rejects.toMatchObject(unconfirmed);
    oneWrite();
  });
  it.each([
    [400, "P0001", "stale_revision", changed],
    [400, "40001", "publication_in_flight", { message: "publication_in_flight" }],
    [503, "40001", "publication_in_flight", unconfirmed],
    [400, "P0001", "publication_in_flight", unconfirmed],
    [403, "42501", "publication_asset_unavailable", changed],
    [429, "P0001", "stale_revision", unconfirmed],
    [400, "P0001", "unexpected diagnostic", unconfirmed],
    [403, "42501", "permission denied", unconfirmed],
    [429, "PGRST003", "too many requests", unconfirmed],
    [500, "P0001", "stale_revision", unconfirmed],
    [503, "PGRST001", "temporarily unavailable", unconfirmed],
  ] as const)(
    "maps HTTP %s / %s / %s to a safe error after a single POST",
    async (status, code, message, expected) => {
      request.mockResolvedValueOnce(
        Response.json(
          { code, message, details: "private diagnostics", hint: null },
          { status, headers: { "retry-after": "0" } },
        ),
      );
      await expect(commitBooking(await input())).rejects.toMatchObject(expected);
      oneWrite();
    },
  );
  it.each(["manual", "automatic", "cancel"] as const)(
    "an interrupted %s response never retries or attempts a repair",
    async (action) => {
      request.mockRejectedValueOnce(new TypeError("private connection details"));
      await expect(commitBooking(await input(action))).rejects.toMatchObject(unconfirmed);
      oneWrite();
    },
  );
  it("does not resend after receiving headers but losing the body", async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error("private stream details"));
      },
    });
    request.mockResolvedValueOnce(new Response(body, { status: 200 }));
    await expect(commitBooking(await input())).rejects.toMatchObject(unconfirmed);
    oneWrite();
  });

  it("bounds the write and treats a deadline during delivery as uncertain", async () => {
    const abort = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(abort.signal);
    request.mockImplementationOnce(async (_url, init) => {
      abort.abort(new DOMException("deadline", "TimeoutError"));
      init?.signal?.throwIfAborted();
      return Response.json(pending);
    });
    await expect(commitBooking(await input())).rejects.toMatchObject(unconfirmed);
    expect(timeout).toHaveBeenCalledWith(10_000);
    oneWrite();
    expect(request.mock.calls[0][1]?.signal?.aborted).toBe(true);
  });
});

it("stops a stale failure marker before automatic booking transport", async () => {
  const args = await input("automatic");
  const asset = args.content[0];
  asset.scheduledUpdateFailure = { queueId: oldId, publishAt: slot };
  args.expectedAsset = await savedAssetKey(asset);
  args.expectedHash = (
    await publicationVersion(asset, args.project, buildActiveInternalPaths(args.project, args.content))
  ).hash;
  await expect(commitBooking(args)).rejects.toMatchObject(changed);
  expect(request).not.toHaveBeenCalled();
});
