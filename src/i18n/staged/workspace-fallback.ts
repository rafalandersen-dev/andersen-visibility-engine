import { premium } from "../premium";

// Staged languages only. The four active interface languages use their own
// localized copy. Keep the scope narrow so unrelated gaps still fail parity.
export const stagedWorkspace = {
  name: "Workspace",
  copy: Object.freeze(
    Object.fromEntries(
      Object.entries(premium.en).filter(
        ([key]) => key.startsWith("workspace.") || key.startsWith("flow."),
      ),
    ),
  ),
  namespaces: ["workspace", "flow"],
  sourceRevision: "2026-12-25 (English fallback)",
  sourceHash: "2496ea496e3ed42dbc946c9b1268662aaefebb706befdff4d6e44d7b95fe8a18",
} as const;
