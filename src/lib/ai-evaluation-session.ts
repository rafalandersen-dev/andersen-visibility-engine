import type { AiEvaluationRating, AiEvaluationRun } from "./types";
import {
  addAiEvaluationRun,
  updateAiEvaluationRun,
  getState,
  getActiveProjectRevision,
  getWorkspaceSaveContext,
  saveWorkspaceNow,
} from "./store";
import { isSessionClosing, ProducerSessionError, runOwnedProducer } from "./producer-session";
import {
  runModelComparison,
  type FrozenEvaluationInput,
  type EvaluationDeps,
} from "./ai-evaluation";

export type ComparisonScope = {
  userId: string;
  epoch: number;
  projectId: string;
  selection: number;
};

type Workspace = Pick<
  ReturnType<typeof getState>,
  "userId" | "hydrated" | "activeProjectId" | "projects"
>;

export function comparisonScope(
  userId: string | undefined,
  workspace: Workspace,
): ComparisonScope | null {
  const ctx = getWorkspaceSaveContext();
  if (
    !userId ||
    userId !== ctx.userId ||
    !ctx.hydrated ||
    !workspace.hydrated ||
    workspace.userId !== userId ||
    !workspace.activeProjectId ||
    workspace.projects.filter((p) => p.id === workspace.activeProjectId).length !== 1
  )
    return null;
  return {
    userId,
    epoch: ctx.epoch,
    projectId: workspace.activeProjectId,
    selection: getActiveProjectRevision(),
  };
}

export function isCurrentComparison(scope: ComparisonScope): boolean {
  const now = comparisonScope(scope.userId, getState());
  return (
    !!now &&
    now.epoch === scope.epoch &&
    now.projectId === scope.projectId &&
    now.selection === scope.selection
  );
}

function checkScope(scope: ComparisonScope, mounted: () => boolean) {
  if (!mounted() || !isCurrentComparison(scope)) throw new ProducerSessionError("stale_session");
  if (isSessionClosing()) throw new ProducerSessionError("signing_out");
}

type TaskAdapters = Omit<EvaluationDeps, "addRun" | "assertCurrent">;

// Keep both model calls and the local history write inside one producer.
// A request already on its way may finish. Never retry it after losing ownership.
export async function runWorkspaceComparison(
  scope: ComparisonScope,
  mounted: () => boolean,
  input: FrozenEvaluationInput,
  adapters: TaskAdapters,
) {
  checkScope(scope, mounted);
  if (
    input.project.id !== scope.projectId ||
    (input.opportunity && input.opportunity.projectId !== scope.projectId)
  ) {
    throw new ProducerSessionError("source_changed");
  }
  return runOwnedProducer("model-comparison:" + scope.projectId, "unretained", async (session) => {
    const assertCurrent = () => {
      session.check();
      checkScope(scope, mounted);
    };
    const bind =
      <T>(send: (data: Record<string, unknown>) => Promise<T>) =>
      (data: Record<string, unknown>) => {
        assertCurrent();
        return send({ ...data, expectedEvaluationOwnerId: scope.userId });
      };
    const result = await runModelComparison(input, {
      ...adapters,
      assertCurrent,
      generateContent: bind(adapters.generateContent),
      improveDraft: bind(adapters.improveDraft),
      evaluateQuality: bind(adapters.evaluateQuality),
      generateAuthority: bind(adapters.generateAuthority),
      addRun: (run) => {
        assertCurrent();
        if (
          run.projectId !== scope.projectId ||
          getState().aiEvaluationRuns.some((r) => r.id === run.id)
        ) {
          throw new ProducerSessionError("source_changed");
        }
        addAiEvaluationRun(run);
      },
    });
    assertCurrent();
    let saveUnconfirmed = false;
    if (result.kind === "recorded") {
      try {
        await saveWorkspaceNow();
      } catch {
        // Preserve the local result. A failed save must not restart either model.
        saveUnconfirmed = true;
      }
      assertCurrent();
      const rows = getState().aiEvaluationRuns.filter((r) => r.id === result.run.id);
      if (
        rows.length !== 1 ||
        rows[0].projectId !== scope.projectId ||
        rows[0].createdAt !== result.run.createdAt
      )
        throw new ProducerSessionError("source_changed");
    }
    return { result, saveUnconfirmed };
  });
}

type Feedback =
  | { notes: string }
  | {
      side: "existing" | "candidate";
      key: keyof AiEvaluationRating;
      value: number;
    };

export function changeComparisonFeedback(
  scope: ComparisonScope,
  mounted: () => boolean,
  run: AiEvaluationRun,
  change: Feedback,
): boolean {
  if (!mounted() || isSessionClosing() || !isCurrentComparison(scope)) return false;
  const matches = getState().aiEvaluationRuns.filter((r) => r.id === run.id);
  const current = matches[0];
  if (
    matches.length !== 1 ||
    current.projectId !== scope.projectId ||
    run.projectId !== scope.projectId ||
    current.createdAt !== run.createdAt ||
    current.taskType !== run.taskType
  )
    return false;
  if ("notes" in change) {
    updateAiEvaluationRun(current.id, { notes: change.notes });
  } else {
    const { side, key, value } = change;
    if (
      !Number.isInteger(value) ||
      value < 1 ||
      value > 5 ||
      (side === "existing" ? current.existingStatus : current.candidateStatus) !== "success"
    )
      return false;
    // A second click can arrive before the previous update renders.
    updateAiEvaluationRun(current.id, {
      ratings: {
        ...current.ratings,
        [side]: { ...current.ratings?.[side], [key]: value },
      },
    });
  }
  return true;
}
