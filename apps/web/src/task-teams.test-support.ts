import type { LocalState } from "./local-state.js";

// Controller fixtures have no saved teams. A write must use a real, profile-bound LocalState.
export const emptyTaskTeams: LocalState["taskTeams"] = () => ({
  read: async () => undefined,
  save: async () => { throw new Error("Unexpected team draft save"); },
  remove: async () => { throw new Error("Unexpected team draft removal"); },
  observe: () => () => undefined
});
