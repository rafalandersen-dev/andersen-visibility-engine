import { useSyncExternalStore } from "react";
import { readGuideStep } from "@/lib/setup-guide";

function listen(change: () => void) {
  window.addEventListener("hashchange", change);
  window.addEventListener("popstate", change);
  return () => {
    window.removeEventListener("hashchange", change);
    window.removeEventListener("popstate", change);
  };
}

const selected = () => readGuideStep(window.location.hash);
// A server request has no URL fragment. Keep first paint and hydration
// identical, then enable controls only for the actual client-side step.
export function useGuideStep() {
  const snapshot = useSyncExternalStore(listen, selected, () => 0);
  return { current: snapshot || 1, ready: snapshot !== 0 };
}
