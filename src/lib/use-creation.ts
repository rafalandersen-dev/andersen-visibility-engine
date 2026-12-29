import { useLayoutEffect, useRef, useState } from "react";
type Kind = "blank" | "generate";
type Status =
  | { phase: "idle" }
  | { phase: "creating" | "opening" | "failed" | "uncertain" | "checking"; kind: Kind }
  | { phase: "open_failed"; kind: Kind; id: string };
type Actions = {
  current: () => boolean;
  create: (kind: Kind) => Promise<{ id: string }>;
  open: (id: string) => Promise<void>;
  recent: () => Promise<void>;
  done: (kind: Kind | "recent") => void;
};
/** Creation and opening a retained result are distinct operations. A lost
 * response never schedules another generation. */
export function useCreation(actions: Actions) {
  const [status, setStatus] = useState<Status>({ phase: "idle" });
  const lifetime = useRef<object | null>(null);
  const locked = useRef(false);
  useLayoutEffect(() => {
    lifetime.current = {};
    locked.current = false;
    return () => {
      lifetime.current = null;
    };
  }, []);
  // A new auth event may invalidate the previous callback without changing
  // account, project or expiry. Role-only updates leave the old guard valid.
  const prior = useRef(actions.current);
  useLayoutEffect(() => {
    const retired = !prior.current();
    prior.current = actions.current;
    if (!retired || !actions.current()) return;
    lifetime.current = {};
    locked.current = false;
    setStatus((last) => {
      if (last.phase === "idle") return last;
      return last.kind === "generate"
        ? { phase: "uncertain", kind: "generate" }
        : { phase: "failed", kind: "blank" };
    });
  }, [actions]);
  const guarded = async (work: (live: () => boolean) => Promise<void>) => {
    if (locked.current || !lifetime.current || !actions.current()) return;
    locked.current = true;
    const token = lifetime.current;
    const live = () => token === lifetime.current && actions.current();
    try {
      await work(live);
    } finally {
      if (lifetime.current === token) locked.current = false;
    }
  };
  const openDraft = async (kind: Kind, id: string, live: () => boolean) => {
    setStatus({ phase: "opening", kind });
    try {
      await actions.open(id);
    } catch {
      if (live()) setStatus({ phase: "open_failed", kind, id });
      return;
    }
    if (live()) actions.done(kind);
  };
  const activate = (kind: Kind) =>
    guarded(async (live) => {
      if (status.phase === "open_failed") return;
      setStatus({ phase: "creating", kind });
      let id: string;
      try {
        ({ id } = await actions.create(kind));
        if (typeof id !== "string" || !id.trim()) throw new Error("missing_draft");
      } catch {
        if (live()) setStatus({ phase: kind === "generate" ? "uncertain" : "failed", kind });
        return;
      }
      if (live()) await openDraft(kind, id, live);
    });
  const retryOpen = () =>
    guarded(async (live) => {
      if (status.phase === "open_failed") await openDraft(status.kind, status.id, live);
    });
  const checkRecent = () =>
    guarded(async (live) => {
      if (status.phase !== "uncertain") return;
      setStatus({ phase: "checking", kind: status.kind });
      try {
        await actions.recent();
      } catch {
        if (live()) setStatus(status);
        return;
      }
      if (live()) actions.done("recent");
    });
  const clear = () => {
    if (locked.current || !lifetime.current || status.phase === "open_failed") return false;
    setStatus({ phase: "idle" });
    return true;
  };
  return { status, activate, retryOpen, checkRecent, clear, locked };
}
