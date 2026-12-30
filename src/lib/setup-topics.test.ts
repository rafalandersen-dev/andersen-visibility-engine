import { afterEach, describe, expect, it, vi } from "vitest";
import { withTopicSlot, requestSetupTopics } from "./setup-topics";

function setup() {
  const valid = { projectId: "chosen", id: "fresh", status: "suggested" };
  return {
    projectId: "chosen",
    authorized: true,
    current: vi.fn(() => true),
    pending: vi.fn(() => false),
    generate: vi.fn(async (id: string) => [{ ...valid, projectId: id }]),
    confirmed: vi.fn((ids: readonly string[]) => ids.length > 0),
  };
}
describe("one deliberate discovery request", () => {
  it.each(["declined", "blank", "changed", "unknown", "waiting"] as const)(
    "does not generate for %s",
    async (cause) => {
      const a = setup();
      if (cause === "declined") a.authorized = false;
      if (cause === "blank") a.projectId = " ";
      if (cause === "changed") a.current.mockReturnValue(false);
      if (cause === "unknown")
        a.pending.mockImplementation(() => {
          throw Error("saved state not confirmed");
        });
      if (cause === "waiting") a.pending.mockReturnValue(true);
      expect(await requestSetupTopics(a)).toBe(
        cause === "declined" ? "declined" : cause === "waiting" ? "existing" : "changed",
      );
      expect(a.generate).not.toHaveBeenCalled();
      expect(a.confirmed).not.toHaveBeenCalled();
    },
  );
  const row = { id: "new", projectId: "chosen", status: "suggested" };
  it.each([
    { rows: [] },
    { rows: [row, row] },
    { rows: [{ ...row, id: " " }] },
    { rows: [{ ...row, projectId: "other" }] },
    { rows: [{ ...row, status: "accepted" }] },
    { rows: [{ ...row, status: "dismissed" }] },
  ])("rejects a malformed batch %#", async ({ rows }) => {
    const a = setup();
    a.generate.mockResolvedValue(rows);
    expect(await requestSetupTopics(a)).toBe("uncertain");
    expect(a.generate).toHaveBeenCalledOnce();
    expect(a.confirmed).not.toHaveBeenCalled();
  });
  it.each(["provider", "save", "different ids", "source", "stale after confirmation"] as const)(
    "does not retry after %s",
    async (phase) => {
      const a = setup();
      if (phase === "provider") a.generate.mockRejectedValue(new Error("lost reply"));
      if (phase === "save")
        a.confirmed.mockImplementation(() => {
          throw Error("unconfirmed");
        });
      if (phase === "different ids") a.confirmed.mockReturnValue(false);
      if (phase === "source") a.current.mockReturnValueOnce(true).mockReturnValue(false);
      if (phase === "stale after confirmation")
        a.confirmed.mockImplementation(() => {
          a.current.mockReturnValue(false);
          return true;
        });
      expect(await requestSetupTopics(a)).toBe("uncertain");
      expect(a.generate).toHaveBeenCalledExactlyOnceWith("chosen");
      if (phase === "source") expect(a.confirmed).not.toHaveBeenCalled();
    },
  );
  it("only reports success after verifying the exact selected batch", async () => {
    const a = setup();
    a.generate.mockResolvedValue([row, { ...row, id: "second" }]);
    expect(await requestSetupTopics(a)).toBe("saved");
    expect(a.generate).toHaveBeenCalledExactlyOnceWith("chosen");
    expect(a.confirmed).toHaveBeenCalledExactlyOnceWith(["new", "second"]);
    expect(a.generate).toHaveBeenCalledBefore(a.confirmed);
  });
});
describe("cooperating setup tabs", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });
  it("never queues a second request for the same project and owner", async () => {
    const busy = new Set<string>();
    const acquire = vi.fn(
      async (
        key: string,
        options: unknown,
        callback: (lock: object | null) => Promise<unknown>,
      ) => {
        expect(options).toEqual({ mode: "exclusive", ifAvailable: true });
        if (busy.has(key)) return callback(null);
        busy.add(key);
        try {
          return await callback({});
        } finally {
          busy.delete(key);
        }
      },
    );
    vi.stubGlobal("navigator", { locks: { request: acquire } });
    let release!: () => void;
    const pending = new Promise<void>((r) => {
      release = r;
    });
    const attempt = vi.fn(async () => {
      await pending;
      return "saved";
    });
    const occupied = withTopicSlot("owner", "chosen", attempt);
    await expect(withTopicSlot("owner", "chosen", attempt)).rejects.toThrow(
      "topic_slot_unavailable",
    );
    expect(attempt).toHaveBeenCalledOnce();
    await expect(withTopicSlot("owner", "other", async () => "free")).resolves.toBe("free");
    await expect(withTopicSlot("another", "chosen", async () => "free")).resolves.toBe("free");
    release();
    await expect(occupied).resolves.toBe("saved");
    expect(attempt).toHaveBeenCalledOnce();
    expect(busy.size).toBe(0);
  });
});
