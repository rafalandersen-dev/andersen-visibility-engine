import { expect, it, vi } from "vitest";
import { finishEditorRemoval, requestedAfterRemoval } from "./editor-removal";

function editor() {
  let view = 1;
  let dirty = false;
  let answer!: (result: { deleted: boolean }) => void;
  const reply = new Promise<{ deleted: boolean }>((resolve) => { answer = resolve; });
  const step = {
    remove: vi.fn(() => reply),
    current: () => view === 1,
    clean: () => !dirty,
    refresh: vi.fn(async (mayApply: () => boolean) => mayApply()),
    removed: () => true,
    leave: vi.fn(async () => {}),
  };
  return {
    step,
    answer,
    navigate: () => { view++; },
    type: () => { dirty = true; },
  };
}

it.each(["other article", "back to first article", "unmount"])(
  "retires a delayed delete response after %s",
  async (reason) => {
    const e = editor();
    const result = finishEditorRemoval(e.step);
    e.navigate();
    if (reason === "back to first article") e.navigate();
    e.type();
    e.answer({ deleted: true });
    expect(await result).toBe(false);
    expect(e.step.remove).toHaveBeenCalledOnce();
    expect(e.step.refresh).not.toHaveBeenCalled();
    expect(e.step.leave).not.toHaveBeenCalled();
  },
);
it("leaves a new local edit alone while the reply is outstanding", async () => {
  const e = editor();
  const result = finishEditorRemoval(e.step);
  e.type();
  e.answer({ deleted: true });
  await expect(result).rejects.toThrow("delete_unconfirmed");
  expect(e.step.refresh).not.toHaveBeenCalled();
  expect(e.step.leave).not.toHaveBeenCalled();
});
it("rechecks the editor before applying a delayed refresh", async () => {
  const e = editor();
  e.step.refresh.mockImplementationOnce(async (mayApply) => {
    e.navigate();
    e.type();
    expect(mayApply()).toBe(false);
    return false;
  });
  const result = finishEditorRemoval(e.step);
  e.answer({ deleted: true });
  expect(await result).toBe(false);
  expect(e.step.leave).not.toHaveBeenCalled();
});
it("requires a fresh read proving the article was removed", async () => {
  const e = editor();
  const result = finishEditorRemoval({ ...e.step, removed: () => false });
  e.answer({ deleted: true });
  await expect(result).rejects.toThrow("delete_unconfirmed");
  expect(e.step.leave).not.toHaveBeenCalled();
});
it("navigates once after a matching confirmation and reload", async () => {
  const e = editor();
  const result = finishEditorRemoval(e.step);
  e.answer({ deleted: true });
  expect(await result).toBe(true);
  expect(e.step.leave).toHaveBeenCalledOnce();
  expect(e.step.refresh).toHaveBeenCalledOnce();
});

it("suppresses only the recovery request for the article being deleted", () => {
  expect(requestedAfterRemoval("A", "A")).toBeUndefined();
  expect(requestedAfterRemoval("B", "A")).toBe("B");
  expect(requestedAfterRemoval("A", undefined)).toBe("A");
  expect(requestedAfterRemoval(undefined, "A")).toBeUndefined();
});
