/** Settle only in the same editor that started the request. A route change,
 * including leaving and reopening the same article, retires this view. */
export async function finishEditorRemoval(step: {
  remove: () => Promise<{ deleted: boolean }>;
  current: () => boolean;
  clean: () => boolean;
  refresh: (mayApply: () => boolean) => Promise<boolean>;
  removed: () => boolean;
  leave: () => Promise<void>;
}): Promise<boolean> {
  const ready = () => step.current() && step.clean();
  if (!ready()) return false;
  const receipt = await step.remove();
  if (!step.current()) return false;
  if (receipt?.deleted !== true || !step.clean()) throw new Error("delete_unconfirmed");
  const refreshed = await step.refresh(ready);
  if (!step.current()) return false;
  if (!refreshed || !step.removed()) throw new Error("delete_unconfirmed");
  await step.leave();
  return true;
}
