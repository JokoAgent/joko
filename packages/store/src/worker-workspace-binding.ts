import { isAbsolute } from "node:path";
import type { SessionDescriptor } from "@joko/core";
import { StoreError } from "./errors.js";
import type { OperationalStore } from "./operational-store.js";

export const WORKER_WORKSPACE_BINDING_KEY = "collaboration.worker-workspace";

export interface WorkerWorkspaceBinding {
  readonly format: 1;
  readonly owner?: "side_chat";
  readonly targetId: string;
  readonly workspaceId: string;
  readonly path: string;
  readonly projectRoot: string;
  readonly targetRoot: string;
  readonly selectedDirectory?: string;
  readonly inheritedSessionId?: string;
  readonly inheritedWorktreeLeaseId?: string;
}

export function readWorkerWorkspaceBinding(store: Pick<OperationalStore, "findSetting" | "findSession">, sessionId: string): WorkerWorkspaceBinding | undefined {
  const row = store.findSetting<WorkerWorkspaceBinding>("service", sessionId, WORKER_WORKSPACE_BINDING_KEY)?.value;
  if (row === undefined) return undefined;
  if (row.format !== 1 || !row.targetId || !row.workspaceId || !isAbsolute(row.path) || !isAbsolute(row.projectRoot) || !isAbsolute(row.targetRoot)
    || row.selectedDirectory !== undefined && (typeof row.selectedDirectory !== "string" || !isAbsolute(row.selectedDirectory))) {
    throw new StoreError("The worker workspace binding is invalid.");
  }
  if (row.owner !== undefined) {
    const session = store.findSession(sessionId)?.descriptor;
    if (row.owner !== "side_chat" || session?.derivationOrigin?.sideChat !== true
      || session.derivationOrigin.sourceSessionId !== row.inheritedSessionId || session.targetId !== row.targetId) {
      throw new StoreError("The side chat workspace reference lost its original owner.");
    }
  }
  return row;
}

/** Match only the persisted execution-Worker directory. The host checks its actual filesystem identity at each native effect. */
export function runtimeHandoffWorkspaceRoot(store: OperationalStore, session: SessionDescriptor): string {
  const target = store.getTarget(session.targetId).descriptor;
  const original = session.worktree?.path ?? target.workspaceRoot;
  if (!store.findSetting("service", session.id, "paired-worker-execution-v1")) return original;
  const binding = readWorkerWorkspaceBinding(store, session.id);
  if (!binding) return original;
  if (binding.owner !== undefined || binding.targetId !== target.id || binding.targetRoot !== target.workspaceRoot
    || !target.trusted || target.remoteWorkspace || session.remoteWorkspace || store.sessionCreationServiceKind(session.id) !== "collaboration") {
    throw new StoreError("The Worker handoff lost its original project directory.");
  }
  return binding.path;
}
