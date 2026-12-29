// Account and selection are synthetic. No persistent workspace is connected.
import { fixture } from "./fixture.js";
export const getState = () => ({
  hydrated: true,
  userId: fixture.actorId,
  activeProjectId: fixture.projectId,
  projects: [{ id: fixture.projectId, appLanguage: fixture.locale }],
});
export const getWorkspaceSaveContext = () => ({
  hydrated: true,
  userId: fixture.actorId,
  epoch: 1,
});
export const getActiveProjectRevision = () => fixture.selectionRevision;
export function useStore(selector) {
  return selector(getState());
}
