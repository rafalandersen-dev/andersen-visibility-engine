import { beforeEach, describe, it, expect, vi } from "vitest";
import { useScheduleRefresh } from "./useScheduleRefresh";
const fake = vi.hoisted(() => ({ epoch: 0, dirty: false, reload: vi.fn() }));
vi.mock("react", () => ({
  useSyncExternalStore: (_subscribe: unknown, read: () => boolean) => read(),
}));
vi.mock("@/lib/store", () => ({
  getWorkspaceSaveContext: () => ({ userId: "one", epoch: fake.epoch, hydrated: true }),
  hasUnsavedWorkspaceChanges: () => fake.dirty,
  reloadWorkspaceForUser: fake.reload,
}));
describe("schedule read-back", () => {
  beforeEach(() => {
    fake.epoch++;
    fake.dirty = false;
    fake.reload.mockReset();
  });
  it.each(["unsaved", "unavailable", "skipped"])(
    "keeps a failed %s read visible until a successful retry",
    async (result) => {
      fake.reload.mockResolvedValueOnce(result).mockResolvedValueOnce("applied");
      expect(await useScheduleRefresh().refresh()).toBe(false);
      expect(useScheduleRefresh().stale).toBe(true);
      expect(await useScheduleRefresh().refresh()).toBe(true);
      expect(useScheduleRefresh().stale).toBe(false);
    },
  );
  it("does not reload over pending edits", async () => {
    fake.dirty = true;
    expect(await useScheduleRefresh().refresh()).toBe(false);
    expect(fake.reload).not.toHaveBeenCalled();
    expect(useScheduleRefresh().stale).toBe(true);
  });
  it("does not transfer results to a replacement session", async () => {
    const before = useScheduleRefresh();
    fake.reload.mockImplementation(() => {
      fake.epoch++;
      return "applied";
    });
    expect(await before.refresh()).toBe(false);
    expect(useScheduleRefresh().stale).toBe(false);
    expect(await before.refresh()).toBe(false);
    expect(fake.reload).toHaveBeenCalledTimes(1);
  });
});
