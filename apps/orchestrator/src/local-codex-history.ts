import { join } from "node:path";
import type { LocalCodexHistory } from "@joko/adapter-codex";
import type { OperationalStore } from "@joko/store";

export function localCodexHistory(
  store: OperationalStore, backendId: string, generation: number, root: string
): LocalCodexHistory {
  return {
    accountsDirectory: join(root, "backend-runtime", backendId, "accounts"),
    capture(context, binding) {
      if (context.target.remoteWorkspace || context.hostedExecution || !binding.nativeSessionId) return;
      const current = () => {
        const session = store.findSession(context.sessionId)?.descriptor;
        if (!session || session.deletedAt !== undefined || session.archived || session.backendId !== backendId
          || context.backendInstanceGeneration !== generation || store.getBackend(backendId).descriptor.instanceGeneration !== generation
          || session.targetId !== context.target.id || session.binding.opaqueRef !== binding.opaqueRef
          || session.binding.nativeSessionId !== binding.nativeSessionId || session.binding.generation !== binding.generation
          || context.generation !== binding.generation) return false;
        const target = store.getTarget(session.targetId).descriptor;
        const owners = store.listNativeBindingOwners(backendId, binding.opaqueRef);
        return !target.remoteWorkspace && target.workspaceRoot === context.target.workspaceRoot
          && owners.length === 1 && owners[0] === context.sessionId;
      };
      if (!current()) return;
      const check = () => {
        if (!current()) throw new Error("The native history owner changed.");
      };
      return { check, completedTurn() { check(); return store.findCompletedCodexTurn(context.sessionId, binding.opaqueRef); } };
    }
  };
}
