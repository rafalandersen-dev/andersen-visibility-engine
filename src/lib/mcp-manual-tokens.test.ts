import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createToken, listTokens, revokeToken } from "./mcp.server";

const db = vi.hoisted(() => ({ from: vi.fn() }));
vi.mock("@/integrations/supabase/client.server", () => ({ supabaseAdmin: db }));

const owner = "00000000-0000-4000-8000-000000000001";
const id = "00000000-0000-4000-8000-000000000002";
const otherId = "00000000-0000-4000-8000-000000000003";
const now = "2026-12-29T10:00:00.000Z";
const internal = "synthetic-database-diagnostic";
const failure = { message: internal };
const active = {
  id,
  user_id: owner,
  label: "Test device",
  created_at: "2026-12-28T10:00:00.000Z",
  last_used_at: "2026-12-28T11:00:00.000Z",
  revoked_at: null,
  token_hash: "synthetic-only",
};

// Model both the query builder and its terminal responses. A write without
// .select().single() can settle successfully without proving a row changed.
function database(data: unknown, count: number | null = null, error: unknown = null) {
  const settle = async () => {
    if (error instanceof Error) throw error;
    return { data, count, error };
  };
  const query = {
    select: vi.fn().mockReturnThis(),
    insert: vi.fn().mockReturnThis(),
    update: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    is: vi.fn().mockReturnThis(),
    order: vi.fn(settle),
    single: vi.fn(settle),
    then: (resolve: (reply: unknown) => void, reject: (error: unknown) => void) =>
      settle().then(resolve, reject),
  };
  db.from.mockReturnValue(query);
  return query;
}

beforeEach(() => {
  db.from.mockReset();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(now));
  vi.stubGlobal("fetch", () => {
    throw Error("Unexpected transport");
  });
  // Neither mint real credentials nor record plaintext in mock calls.
  vi.stubGlobal("crypto", {
    getRandomValues: (bytes: Uint8Array) => bytes.fill(7),
    subtle: { digest: async () => new Uint8Array(32).fill(90).buffer },
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function expectSafeFailure(operation: Promise<unknown>) {
  const error = await operation.then(
    () => null,
    (reason: unknown) => reason,
  );
  expect(error instanceof Error).toBe(true);
  if (error instanceof Error) {
    expect(error.message.trim()).not.toBe("");
    expect(error.message.includes(internal)).toBe(false);
  }
}

describe("listTokens", () => {
  it("requests an exact count of the owner's active rows and returns only public metadata", async () => {
    const second = { ...active, id: otherId, label: null, last_used_at: null };
    const query = database([active, second], 2);
    await expect(listTokens(owner)).resolves.toStrictEqual([
      { id, label: active.label, createdAt: active.created_at, lastUsedAt: active.last_used_at },
      { id: otherId, label: null, createdAt: second.created_at, lastUsedAt: null },
    ]);
    expect(db.from.mock.calls).toEqual([["mcp_connections"]]);
    expect(query.select).toHaveBeenCalledWith(expect.any(String), { count: "exact" });
    expect(query.select.mock.calls[0][0]).not.toMatch(/\*|token_hash/);
    expect(query.eq.mock.calls).toEqual([["user_id", owner]]);
    expect(query.is.mock.calls).toEqual([["revoked_at", null]]);
    expect(query.order).toHaveBeenCalledWith("created_at", { ascending: false });
    expect(query.update).not.toHaveBeenCalled();
    expect(query.insert).not.toHaveBeenCalled();
  });

  it("accepts a confirmed empty list", async () => {
    database([], 0);
    await expect(listTokens(owner)).resolves.toEqual([]);
  });

  it.each([
    ["database error", [active], 1, failure],
    ["transport failure", null, null, Error(internal)],
    ["missing data", null, 0, null],
    ["unknown count", [active], null, null],
    ["truncated page", [active], 2, null],
    ["underreported count", [active], 0, null],
    ["duplicate IDs", [active, { ...active, label: "Copy" }], 2, null],
    ["revoked row", [{ ...active, revoked_at: now }], 1, null],
  ] as const)("fails closed on %s", async (_, data, count, error) => {
    database(data, count, error);
    await expectSafeFailure(listTokens(owner));
  });
});

describe("revokeToken", () => {
  it("updates only the owner's matching active ID and confirms exactly one revoked row", async () => {
    const query = database({ id, revoked_at: now });
    await revokeToken(owner, id);
    expect(db.from.mock.calls).toEqual([["mcp_connections"]]);
    expect(query.update.mock.calls).toEqual([[{ revoked_at: now }]]);
    expect(query.eq.mock.calls).toHaveLength(2);
    expect(query.eq).toHaveBeenCalledWith("user_id", owner);
    expect(query.eq).toHaveBeenCalledWith("id", id);
    expect(query.is.mock.calls).toEqual([["revoked_at", null]]);
    expect(query.select.mock.calls).toEqual([["id,revoked_at"]]);
    expect(query.single).toHaveBeenCalledOnce();
  });

  it.each([
    ["no row", null, null],
    ["different ID", { id: otherId, revoked_at: now }, null],
    ["still active", { id, revoked_at: null }, null],
    ["missing confirmation", { id }, null],
    ["database error", { id, revoked_at: now }, failure],
    ["transport failure", null, Error(internal)],
  ] as const)("does not announce success on %s", async (_, data, error) => {
    database(data, null, error);
    await expectSafeFailure(revokeToken(owner, id));
  });
});

describe("createToken", () => {
  it("stores only the digest and returns the confirmed row ID for immediate revocation", async () => {
    const query = database({ id });
    const { meta } = await createToken(owner, active.label);
    expect(meta).toStrictEqual({ id, label: active.label, createdAt: now, lastUsedAt: null });
    expect(db.from.mock.calls).toEqual([["mcp_connections"]]);
    expect(query.insert.mock.calls).toEqual([
      [{ user_id: owner, label: active.label, created_at: now, token_hash: "5a".repeat(32) }],
    ]);
    expect(query.select.mock.calls).toEqual([["id"]]);
    expect(query.single).toHaveBeenCalledOnce();
  });

  it.each([
    ["no row", null, null],
    ["absent ID", {}, null],
    ["empty ID", { id: "" }, null],
    ["database error", { id }, failure],
    ["transport failure", null, Error(internal)],
  ] as const)("withholds credentials on %s", async (_, data, error) => {
    database(data, null, error);
    await expectSafeFailure(createToken(owner, active.label));
  });
});
