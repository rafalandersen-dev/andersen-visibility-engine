import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFreshExport } from "./fresh-export";

type Evidence = { owner: string; project: string; answer: string };
const cached: Evidence = { owner: "owner-a", project: "project-a", answer: "old" };
const fresh = { ...cached, answer: "new" };

function pending() {
  let resolve!: (row: Evidence) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<Evidence>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function request() {
  return {
    current: vi.fn(() => true),
    read: vi.fn(async () => fresh),
    matches: vi.fn((row: Evidence) => row.owner === cached.owner && row.project === cached.project),
    save: vi.fn<(row: Evidence, current: () => boolean) => void>(),
  };
}

const fail = () => {
  throw new Error("Synthetic failure");
};

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("explicit fresh evidence exports", () => {
  it.each([-10, 12000, 15000])(
    "refuses an unsafe elapsed time even before the timer callback (%i)",
    async (elapsed) => {
      const controller = createFreshExport<Evidence>();
      const input = request();
      input.read.mockImplementationOnce(async () => {
        vi.setSystemTime(Date.now() + elapsed);
        return fresh;
      });
      expect(await controller.run(input)).toBe("failed");
      expect(input.save).not.toHaveBeenCalled();
    },
  );
  it("reads again for every click and saves the exact returned object with a live guard", async () => {
    const controller = createFreshExport<Evidence>();
    const input = request();
    const next = { ...fresh, answer: "newer" };
    input.read.mockResolvedValueOnce(fresh).mockResolvedValueOnce(next);
    input.save.mockImplementation((_row, current) => {
      expect(current()).toBe(true);
      input.current.mockReturnValue(false);
      expect(current()).toBe(false);
    });
    expect(input.read).not.toHaveBeenCalled();
    expect(await controller.run(input)).toBe("saved");
    input.current.mockReturnValue(true);
    expect(await controller.run(input)).toBe("saved");
    expect(input.read).toHaveBeenCalledTimes(2);
    expect(input.save).toHaveBeenCalledTimes(2);
    expect(input.save.mock.calls[0][0]).toBe(fresh);
    expect(input.save.mock.calls[1][0]).toBe(next);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops a stale click before reading anything", async () => {
    const input = request();
    input.current.mockReturnValue(false);
    expect(await createFreshExport<Evidence>().run(input)).toBe("changed");
    expect(input.read).not.toHaveBeenCalled();
    expect(input.save).not.toHaveBeenCalled();
  });

  it.each([{ owner: "owner-b" }, { project: "project-b" }])(
    "refuses a mismatched response %#",
    async (change) => {
      const input = request();
      input.read.mockResolvedValue({ ...fresh, ...change });
      expect(await createFreshExport<Evidence>().run(input)).toBe("changed");
      expect(input.save).not.toHaveBeenCalled();
    },
  );

  it("rejects a project switch and return while a read is pending", async () => {
    const gate = pending();
    const input = request();
    let revision = 1;
    input.current.mockImplementation(() => revision === 1);
    input.read.mockReturnValue(gate.promise);
    const run = createFreshExport<Evidence>().run(input);
    await vi.advanceTimersByTimeAsync(0);
    expect(input.read).toHaveBeenCalledOnce();
    revision += 2;
    gate.resolve(fresh);
    expect(await run).toBe("changed");
    expect(input.save).not.toHaveBeenCalled();
  });

  it("checks again immediately before saving if matching changed the active user", async () => {
    const input = request();
    input.matches.mockImplementation(() => {
      input.current.mockReturnValue(false);
      return true;
    });
    expect(await createFreshExport<Evidence>().run(input)).toBe("changed");
    expect(input.save).not.toHaveBeenCalled();
  });

  it("rejects concurrent clicks without reading or queueing another request", async () => {
    const controller = createFreshExport<Evidence>();
    const gate = pending();
    const first = request();
    const second = request();
    first.read.mockReturnValue(gate.promise);
    const run = controller.run(first);
    expect(await controller.run(second)).toBe("busy");
    gate.resolve(fresh);
    expect(await run).toBe("saved");
    await vi.runAllTimersAsync();
    expect(first.save).toHaveBeenCalledOnce();
    expect(second.read).not.toHaveBeenCalled();
    expect(second.save).not.toHaveBeenCalled();
  });

  it.each(["current", "read", "matches", "save"] as const)(
    "fails closed and releases after a synchronous %s exception",
    async (step) => {
      const controller = createFreshExport<Evidence>();
      const input = request();
      input[step].mockImplementation(fail);
      const result = await controller.run(input);
      if (step === "current" || step === "matches") expect(["changed", "failed"]).toContain(result);
      else expect(result).toBe("failed");
      if (step === "current") expect(input.read).not.toHaveBeenCalled();
      expect(input.save).toHaveBeenCalledTimes(step === "save" ? 1 : 0);
      expect(vi.getTimerCount()).toBe(0);
      expect(await controller.run(request())).toBe("saved");
    },
  );

  it("never substitutes a previous answer or retries after a read rejects", async () => {
    const controller = createFreshExport<Evidence>();
    const input = request();
    expect(await controller.run(input)).toBe("saved");
    input.read.mockRejectedValue(new Error("offline"));
    expect(await controller.run(input)).toBe("failed");
    await vi.runAllTimersAsync();
    expect(input.read).toHaveBeenCalledTimes(2);
    expect(input.save).toHaveBeenCalledOnce();
  });

  it.each([undefined, 35])(
    "expires at the exact deadline with timeoutMs=%s and ignores late success",
    async (timeoutMs) => {
      const controller = createFreshExport<Evidence>();
      const gate = pending();
      const input = request();
      input.read.mockReturnValue(gate.promise);
      const settled = vi.fn();
      void controller.run({ ...input, timeoutMs }).then(settled);
      await vi.advanceTimersByTimeAsync((timeoutMs ?? 12_000) - 1);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toHaveBeenCalledExactlyOnceWith("failed");
      expect(await controller.run(request())).toBe("saved");
      gate.resolve(fresh);
      await vi.runAllTimersAsync();
      expect(input.save).not.toHaveBeenCalled();
      expect(input.read).toHaveBeenCalledOnce();
    },
  );

  it.each(["resolve", "reject"])(
    "cancels immediately and isolates a late %s from a new pending run",
    async (outcome) => {
      const controller = createFreshExport<Evidence>();
      const old = pending();
      const next = pending();
      const first = request();
      const second = request();
      first.read.mockReturnValue(old.promise);
      second.read.mockReturnValue(next.promise);
      const settled = vi.fn();
      void controller.run(first).then(settled);
      await vi.advanceTimersByTimeAsync(0);
      expect(first.read).toHaveBeenCalledOnce();
      controller.cancel();
      controller.cancel();
      const secondRun = controller.run(second);
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toHaveBeenCalledExactlyOnceWith("cancelled");
      expect(second.read).toHaveBeenCalledOnce();
      if (outcome === "reject") old.reject(new Error("late rejection"));
      else old.resolve(fresh);
      await vi.advanceTimersByTimeAsync(0);
      expect(await controller.run(request())).toBe("busy");
      expect(first.save).not.toHaveBeenCalled();
      expect(second.save).not.toHaveBeenCalled();
      next.resolve(fresh);
      expect(await secondRun).toBe("saved");
      expect(second.save).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("settles cancellation without relying on a read, timeout, or later click", async () => {
    const controller = createFreshExport<Evidence>();
    const input = request();
    input.read.mockReturnValue(new Promise<Evidence>(() => {}));
    const settled = vi.fn();
    void controller.run(input).then(settled);
    await vi.advanceTimersByTimeAsync(0);
    expect(input.read).toHaveBeenCalledOnce();
    controller.cancel();
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toHaveBeenCalledExactlyOnceWith("cancelled");
    expect(input.save).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["current", "matches"] as const)(
    "respects cancellation inside the %s guard",
    async (step) => {
      const controller = createFreshExport<Evidence>();
      const input = request();
      input[step].mockImplementation(() => {
        controller.cancel();
        return true;
      });
      expect(await controller.run(input)).toBe("cancelled");
      expect(input.read).toHaveBeenCalledTimes(step === "current" ? 0 : 1);
      expect(input.save).not.toHaveBeenCalled();
      expect(await controller.run(request())).toBe("saved");
    },
  );

  it("invalidates the previous save guard even if the same user starts again", async () => {
    const controller = createFreshExport<Evidence>();
    const first = request();
    expect(await controller.run(first)).toBe("saved");
    const previousGuard = first.save.mock.calls[0][1];
    expect(previousGuard()).toBe(false);
    const second = request();
    second.save.mockImplementation((_row, current) => {
      expect(previousGuard()).toBe(false);
      expect(current()).toBe(true);
    });
    expect(await controller.run(second)).toBe("saved");
  });
});
