import { useCallback, useEffect, useMemo, useState } from "react";
import { useAuth } from "@/lib/auth";
import { useStore, getWorkspaceSaveContext } from "@/lib/store";
import { getAuditAllowanceFn } from "@/lib/audit-allowance.functions";
import { auditAllowanceReceipt, type AuditAllowance } from "@/lib/audit-allowance.contract";

export type Snapshot = AuditAllowance | { status: "checking" | "running" };

// A reading is a hint for the current session. It can never authorize work.
export function auditState(snapshot: Snapshot) {
  if (snapshot.status !== "verified") return snapshot.status;
  if (snapshot.cap === -1) return "unlimited";
  if (!snapshot.enforced) return "advisory";
  return snapshot.remaining === 0 ? "exhausted" : "available";
}

export function nextAuditReset(period: string) {
  const start = new Date(period + "-01T00:00:00Z");
  start.setUTCMonth(start.getUTCMonth() + 1);
  return start;
}

export function currentAuditSnapshot(value: unknown, now = new Date()): AuditAllowance {
  const parsed = auditAllowanceReceipt.safeParse(value);
  if (
    !parsed.success ||
    parsed.data.status !== "verified" ||
    parsed.data.usagePeriod !== now.toISOString().slice(0, 7)
  )
    return { status: "unavailable" };
  return parsed.data;
}

// Timers are advisory. A sleeping tab also refreshes on visibility or focus.
export function scheduleAuditRefresh(expiresAtSeconds: number, refresh: () => void): () => void {
  const start = new Date();
  const nextMonth = nextAuditReset(start.toISOString().slice(0, 7)).getTime();
  const expiry = Number.isFinite(expiresAtSeconds) ? expiresAtSeconds * 1000 : start.getTime();
  const deadline = Math.min(expiry, nextMonth);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let done = false;
  function arm() {
    // Recheck the clock after a correction. No single delay spans a long month.
    timer = setTimeout(wake, Math.max(0, Math.min(deadline - Date.now(), 300000)));
  }
  function wake() {
    timer = undefined;
    if (done) return;
    if (Date.now() < deadline) return arm();
    done = true;
    refresh();
  }
  arm();
  return () => {
    done = true;
    clearTimeout(timer);
  };
}

export function useAuditAllowance(hasProject: boolean, running: boolean) {
  const { loading, session, user, isCurrentSession } = useAuth();
  const workspaceUser = useStore((s) => (s.hydrated ? s.userId : null));
  const epoch = useStore(() => getWorkspaceSaveContext().epoch);
  const ctx = getWorkspaceSaveContext();
  const expires = session?.expires_at ?? 0;
  const expectedUserId =
    hasProject &&
    !loading &&
    user &&
    !user.is_anonymous &&
    session?.user.id === user.id &&
    workspaceUser === user.id &&
    ctx.hydrated &&
    ctx.userId === user.id &&
    ctx.epoch === epoch &&
    Number.isSafeInteger(expires) &&
    expires * 1000 > Date.now() &&
    isCurrentSession()
      ? user.id
      : null;
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision((v) => v + 1), []);
  // A stable session identity keeps old reads out of a newly mounted account.
  const scope = useMemo(
    () =>
      session && expectedUserId && !running && isCurrentSession()
        ? Symbol([epoch, expires, revision].join("."))
        : null,
    [session, expectedUserId, revision, running, epoch, expires, isCurrentSession],
  );
  const [reading, setReading] = useState<{ scope: symbol; snapshot: AuditAllowance } | null>(null);
  const snapshot: Snapshot = running
    ? { status: "running" }
    : !expectedUserId
      ? { status: "checking" }
      : reading?.scope === scope
        ? reading.snapshot
        : { status: "checking" };

  useEffect(() => {
    if (!expectedUserId || running || !scope) return;
    const active = () => {
      const next = getWorkspaceSaveContext();
      return (
        next.hydrated &&
        next.epoch === epoch &&
        next.userId === expectedUserId &&
        isCurrentSession() &&
        expires * 1000 > Date.now()
      );
    };
    if (!active()) return;
    const controller = new AbortController();
    const { signal } = controller;
    const unavailable = () => {
      if (active()) setReading({ scope, snapshot: { status: "unavailable" } });
    };
    const timeout = setTimeout(() => {
      controller.abort();
      unavailable();
    }, 11500);
    void (async () => {
      try {
        const result = await getAuditAllowanceFn({ data: { expectedUserId }, signal });
        if (!signal.aborted && active())
          setReading({ scope, snapshot: currentAuditSnapshot(result) });
      } catch {
        if (!signal.aborted) unavailable();
      } finally {
        clearTimeout(timeout);
      }
    })();
    return () => {
      clearTimeout(timeout);
      controller.abort();
    };
  }, [expectedUserId, running, scope, epoch, expires, isCurrentSession]);

  useEffect(() => {
    if (!expectedUserId || running || !scope) return;
    const onFocus = () => {
      if (!document.hidden) refresh();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    const cancel = scheduleAuditRefresh(expires, refresh);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onFocus);
      cancel();
    };
  }, [expectedUserId, refresh, running, scope, expires]);

  const state = auditState(snapshot);
  return {
    snapshot,
    refresh,
    disabled:
      !expectedUserId || state === "checking" || state === "running" || state === "exhausted",
  };
}
