export type FreshExportOutcome = "saved" | "changed" | "failed" | "cancelled" | "busy";

export function createFreshExport<T>() {
  type Token = { why: "cancelled" | "failed" | null; stop: (why: "cancelled" | "failed") => void };
  let active: Token | null = null;

  async function run(input: {
    current: () => boolean;
    read: () => Promise<T>;
    matches: (fresh: T) => boolean;
    save: (fresh: T, current: () => boolean) => void;
    timeoutMs?: number;
  }): Promise<FreshExportOutcome> {
    if (active) return "busy";

    const token: Token = { why: null, stop: () => undefined };
    const interrupted = new Promise<"cancelled" | "failed">((resolve) => {
      token.stop = (why) => {
        if (token.why === null) token.why = why;
        resolve(token.why);
      };
    });
    active = token;
    const timeoutMs =
      typeof input.timeoutMs === "number" && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0
        ? input.timeoutMs
        : 12_000;
    // A throttled event loop can let a late read resolve before its timeout callback.
    const started = Date.now();
    const owned = () => {
      if (active !== token || token.why !== null) return false;
      const elapsed = Date.now() - started;
      if (elapsed < 0 || elapsed >= timeoutMs) {
        token.stop("failed");
        return false;
      }
      return true;
    };
    const live = () => owned() && input.current() === true && owned();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      timer = setTimeout(() => token.stop("failed"), timeoutMs);
      if (!live()) return token.why ?? "changed";
      const reading = (async () => input.read())().then(
        (value) => ({ ok: true as const, value }),
        () => ({ ok: false as const }),
      );
      const result = await Promise.race([reading, interrupted]);
      if (typeof result === "string") return result;
      if (!live()) return token.why ?? "changed";
      if (!result.ok) return "failed";
      if (input.matches(result.value) !== true) return token.why ?? "changed";
      if (!live()) return token.why ?? "changed";
      input.save(result.value, live);
      return token.why ?? "saved";
    } catch {
      return token.why ?? "failed";
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (active === token) active = null;
    }
  }

  function cancel(): void {
    const token = active;
    if (!token) return;
    active = null;
    token.stop("cancelled");
  }
  return { run, cancel };
}
