export type SetupTopicsOutcome = "declined" | "changed" | "existing" | "uncertain" | "saved";

export async function requestSetupTopics(input: {
  projectId: string;
  authorized: boolean;
  current: () => boolean;
  pending: () => boolean;
  generate: (
    projectId: string,
  ) => Promise<ReadonlyArray<{ id: string; projectId: string; status: string }>>;
  confirmed: (ids: readonly string[]) => boolean;
}): Promise<SetupTopicsOutcome> {
  const { projectId } = input;
  if (input.authorized !== true) return "declined";

  // Existing or unconfirmed work must never initiate a new paid request.
  try {
    if (typeof projectId !== "string" || projectId.trim() === "") return "changed";
    if (input.current() !== true) return "changed";
    if (input.pending() !== false) return "existing";
  } catch {
    return "changed";
  }

  // The provider may already have consumed the credit. Never retry automatically.
  try {
    const rows = await input.generate(projectId);
    if (!Array.isArray(rows) || rows.length === 0 || !input.current()) return "uncertain";
    const ids: string[] = [];
    for (const row of rows) {
      if (
        typeof row !== "object" ||
        row === null ||
        typeof row.id !== "string" ||
        row.id.trim() === "" ||
        ids.includes(row.id) ||
        row.projectId !== projectId ||
        row.status !== "suggested"
      ) {
        return "uncertain";
      }
      ids.push(row.id);
    }
    if (input.confirmed(ids) !== true) return "uncertain";
    if (input.current() !== true) return "uncertain";
    return "saved";
  } catch {
    return "uncertain";
  }
}

// Use one non-queued lock for cooperating tabs on this browser origin.
// A stale tab must abandon the request rather than wait to spend a second credit.
export async function withTopicSlot<T>(
  ownerId: string,
  projectId: string,
  run: () => Promise<T>,
): Promise<T> {
  const unavailable = () => new Error("topic_slot_unavailable");
  if (
    typeof ownerId !== "string" ||
    typeof projectId !== "string" ||
    ownerId.trim() === "" ||
    projectId.trim() === "" ||
    typeof navigator === "undefined" ||
    typeof navigator.locks?.request !== "function"
  )
    throw unavailable();

  const name = `milo:setup-topics:${JSON.stringify([ownerId, projectId])}`;
  return navigator.locks.request(name, { mode: "exclusive", ifAvailable: true }, async (lock) => {
    if (!lock) throw unavailable();
    return run();
  });
}
