import { PermissionMode as WireMode } from "@joko/contracts";
import type { PermissionMode } from "@joko/core";
import { operationBodyHash, type OperationalStore } from "@joko/store";
import type { SessionHost } from "./session-host.js";
import { SessionHelperError } from "./session-helper-error.js";
import { peerReviews } from "./session-helper-peer-review.js";
import type { PeerTaskOrigin } from "./task-control-peer.js";
import type { HelperRuntimePatch } from "./task-control-runtime.js";

const modes = ["ask", "acceptEdits", "auto", "bypassPermissions"] as const;
export const runtimePermissionModes = modes;
const wire = { ask: WireMode.ASK, acceptEdits: WireMode.ACCEPT_EDITS, auto: WireMode.AUTO,
  bypassPermissions: WireMode.BYPASS_PERMISSIONS } as const;
export const permissionModeWire = (mode: PermissionMode) => wire[mode];
export const permissionModeFromWire = (mode?: WireMode) => modes.find(value => wire[value] === mode);
export const raisesPermission = (before: PermissionMode, after: PermissionMode) => modes.indexOf(after) > modes.indexOf(before);

export type RuntimePermissionApproval = (request: {
  sessionId: string; queueId: string; connectionId: string; generation: number;
  before: PermissionMode; after: PermissionMode; assertCurrent: () => void;
}, signal?: AbortSignal) => Promise<boolean>;

const stale = () => new SessionHelperError("PRECONDITION_FAILED", "Review the original task and its permissions again.");
const reviews = peerReviews<string>(stale);
type PermissionHost = Pick<SessionHost, "getSessionRuntimeControl">
  & Partial<Pick<SessionHost, "isOwnerInboxToolTask" | "hasLocalAgentVisibleRuntime" | "applyApprovedRuntimePermission">>;

/** A permission decision covers one original task and policy. The existing
 * native owner retains the right to reject before any route is changed. */
export function prepareRuntimePermission(store: OperationalStore, host: PermissionHost, sessionId: string, generation: number,
  mode: PermissionMode, check: () => void) {
  check();
  const task = store.getSession(sessionId).descriptor;
  const backend = store.getBackend(task.backendId).descriptor;
  const before = task.permissionMode;
  const targetRevision = store.getTarget(task.targetId).revision;
  const assertCurrent = () => {
    check();
    const stored = store.getSession(sessionId), current = stored.descriptor;
    if (!host.isOwnerInboxToolTask?.(stored) || current.archived || current.deletedAt !== undefined || current.planMode
      || current.remoteWorkspace || host.hasLocalAgentVisibleRuntime?.(sessionId) || !host.applyApprovedRuntimePermission) {
      throw new SessionHelperError("UNSUPPORTED_CAPABILITY", "This task's permission mode is controlled by its original owner.");
    }
    if (current.permissionMode !== before || current.backendId !== backend.id || current.binding.generation !== task.binding.generation
      || current.createdAt !== task.createdAt || current.targetId !== task.targetId || store.getTarget(task.targetId).revision !== targetRevision
      || store.getBackend(backend.id).descriptor.instanceGeneration !== backend.instanceGeneration) throw stale();
  };
  assertCurrent();
  if (host.getSessionRuntimeControl(sessionId).generation !== generation) {
    throw new SessionHelperError("CONFLICT", "The task runtime changed. Read the current generation.");
  }
  const capability = backend.capabilities.get("permission.modes");
  if (mode !== before && (!capability?.supported || !capability.options?.includes(mode)
    || !backend.capabilities.get("permission.change")?.supported)) {
    throw new SessionHelperError("UNSUPPORTED_CAPABILITY", "This Backend does not support the requested task permission.");
  }
  const proof = operationBodyHash({ sessionId, generation, before, backend: backend.id, native: task.binding.generation,
    backendGeneration: backend.instanceGeneration, createdAt: task.createdAt, target: task.targetId, targetRevision: String(targetRevision) });
  return { before, proof, assertCurrent };
}

export function reviewPeerRuntimePermission(origin: PeerTaskOrigin, id: string, generation: number,
  patch: HelperRuntimePatch, proof: string, token?: string) {
  const { route, controllerDeviceId, serverId } = origin;
  if (!route || route.aborted || !controllerDeviceId || !serverId) throw stale();
  const key = operationBodyHash({ controllerDeviceId, serverId, id, generation, patch });
  if (!token) return reviews.remember(route, key, proof);
  if (reviews.consume(route, key, token) !== proof) throw stale();
}
