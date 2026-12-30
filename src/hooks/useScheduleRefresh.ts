import { useSyncExternalStore } from "react";
import {
  getWorkspaceSaveContext,
  hasUnsavedWorkspaceChanges,
  reloadWorkspaceForUser,
} from "@/lib/store";

// A queue write can succeed while the read-back fails. Keep this warning across
// Plan/Editor navigation for the affected session. A retry only reads.
const listeners = new Set<() => void>();
function subscribe(notify: () => void) {
  listeners.add(notify);
  return () => {
    listeners.delete(notify);
  };
}
let pending: ReturnType<typeof getWorkspaceSaveContext> | null = null;
let newest = 0;
function notify() {
  for (const listener of listeners) listener();
}
export function useScheduleRefresh() {
  const context = getWorkspaceSaveContext();
  const stale = useSyncExternalStore(
    subscribe,
    () => pending?.epoch === context.epoch && pending?.userId === context.userId,
    () => false,
  );
  async function refresh(mayApply?: () => boolean) {
    const current = () => {
      const active = getWorkspaceSaveContext();
      return context.epoch === active.epoch && active.hydrated && active.userId === context.userId;
    };
    if (!context.userId || !current()) return false;
    const request = ++newest;
    const result =
      hasUnsavedWorkspaceChanges() || (mayApply && !mayApply())
        ? "unsaved"
        : await reloadWorkspaceForUser(context.userId, { mayApply });
    if (!current() || request !== newest) return false;
    pending = result === "applied" ? null : context;
    notify();
    if (pending) return false;
    return true;
  }
  return { stale, refresh };
}
