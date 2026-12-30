import { onboardingWebsiteHost } from "./onboarding-continuity";
import { getState, getWorkspaceSaveContext, subscribeWorkspaceSaveStatus } from "./store";

// One short-lived draft in this tab. Navigation, logging, persistent storage
// and the saved comparison never receive it.
const lifetime = 30_000;
let pending:
  | {
      ownerId: string;
      projectId: string;
      epoch: number;
      values: string[];
      expires: number;
      cancel: () => void;
    }
  | undefined;

export function currentComparisonScope(ownerId: string, projectId: string, epoch: number) {
  const session = getWorkspaceSaveContext();
  const state = getState();
  return (
    !!ownerId &&
    !!projectId &&
    session.hydrated &&
    session.userId === ownerId &&
    session.epoch === epoch &&
    state.hydrated &&
    state.userId === ownerId &&
    state.activeProjectId === projectId &&
    state.projects.filter((p) => p.id === projectId).length === 1
  );
}

export function stageSetupComparison(
  ownerId: string,
  projectId: string,
  epoch: number,
  values: string[],
): () => void {
  pending?.cancel();
  if (
    typeof window === "undefined" ||
    !Array.isArray(values) ||
    !currentComparisonScope(ownerId, projectId, epoch)
  )
    return () => {};
  const inputs = [0, 1, 2].map((i) => (onboardingWebsiteHost(values[i]) ? values[i].trim() : ""));
  if (!inputs.some(Boolean)) return () => {};

  const cancel = () => {
    if (pending?.cancel !== cancel) return;
    pending = undefined;
    clearTimeout(timer);
    unsubscribe();
    window.removeEventListener("pagehide", cancel);
  };
  const timer = setTimeout(cancel, lifetime);
  const unsubscribe = subscribeWorkspaceSaveStatus(() => {
    if (!currentComparisonScope(ownerId, projectId, epoch)) cancel();
  });
  window.addEventListener("pagehide", cancel, { once: true });
  pending = { ownerId, projectId, epoch, values: inputs, expires: Date.now() + lifetime, cancel };
  return cancel;
}

/** Consume on committed mount only. Even a mismatched reader invalidates the draft. */
export function takeSetupComparison(ownerId: string, projectId: string, epoch: number) {
  const draft = pending;
  if (!draft) return;
  draft.cancel();
  if (
    draft.expires > Date.now() &&
    draft.ownerId === ownerId &&
    draft.projectId === projectId &&
    draft.epoch === epoch &&
    currentComparisonScope(ownerId, projectId, epoch)
  )
    return draft.values;
}
