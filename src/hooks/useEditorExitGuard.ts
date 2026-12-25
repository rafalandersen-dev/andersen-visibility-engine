import { useBlocker } from "@tanstack/react-router";
import { useEffect } from "react";

const projectSwitchEvent = "milo:before-project-switch";

/** Project selection changes the store directly, without a router transition. */
export function confirmEditorProjectSwitch(): boolean {
  return window.dispatchEvent(new Event(projectSwitchEvent, { cancelable: true }));
}

type EditorSearch = { id?: unknown; project?: unknown; owner?: unknown };

export function useEditorExitGuard(isDirty: boolean, message: string): void {
  useBlocker({
    disabled: !isDirty,
    enableBeforeUnload: isDirty,
    shouldBlockFn: ({ current, next }) => {
      const from = current.search as EditorSearch;
      const to = next.search as EditorSearch;
      const leaving =
        current.pathname !== next.pathname ||
        from.id !== to.id ||
        from.project !== to.project ||
        from.owner !== to.owner;
      return leaving && !window.confirm(message);
    },
  });

  useEffect(() => {
    if (!isDirty) return;
    const onSwitch = (event: Event) => {
      if (!window.confirm(message)) event.preventDefault();
    };
    window.addEventListener(projectSwitchEvent, onSwitch);
    return () => window.removeEventListener(projectSwitchEvent, onSwitch);
  }, [isDirty, message]);
}
