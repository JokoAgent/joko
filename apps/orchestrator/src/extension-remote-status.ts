import { EXTENSION_HOST_UI_PERMISSION, EXTENSION_REMOTE_STATUS_PERMISSION, EXTENSION_LIVE_STATUS_PERMISSION,
  type ExtensionRemoteStatusBinding, type ExtensionRemoteStatusOwner } from "@joko/contracts";
import type { OperationalStore } from "@joko/store";
import type { ExtensionCatalogDescriptor } from "./extension-catalog.js";
import type { ExtensionHostUiContribution } from "./extension-surface-manifest.js";
import { localExtensionTaskViewSession } from "./extension-task-view-dispatcher.js";
import type { StatusWatch } from "./extension-status-subscriptions.js";

export function remoteStatusOwner(controllerDeviceId: string, value: ExtensionRemoteStatusBinding): ExtensionRemoteStatusOwner {
  return { controllerDeviceId, targetDeviceId: value.targetDeviceId,
    targetDeviceRevision: value.targetDeviceRevision.toString(), relationRevision: value.relationRevision.toString() };
}

/** A remote status is a control for a specific paired workspace on this node.
 * It never authorizes switching the task, opening a general task page, or
 * reading the history of another installed plugin's task. */
export function extensionControlSession(store: OperationalStore, sessionId: string, extension: ExtensionCatalogDescriptor,
  control: ExtensionHostUiContribution | undefined, remote: ExtensionRemoteStatusOwner | undefined, observing = false) {
  if (!remote) return localExtensionTaskViewSession(store, sessionId);
  const status = observing && control?.kind === "status" && !control.tool && !control.view;
  if (!control?.remoteSessions || control.kind !== "button" && !status || control.dynamicItems || control.options || control.inline
    || control.visible === false || control.position !== "statusbar" && control.position !== "statusbar.trailing"
    || !status && !(control.tool && !control.view || control.view && !control.tool && control.presentation === "popover")
    || !extension.hostUi?.capabilities?.includes("history")
    || !extension.installed || !extension.enabled || extension.permissions.some(item => item.required && !item.granted)
    || ![EXTENSION_HOST_UI_PERMISSION, EXTENSION_REMOTE_STATUS_PERMISSION].every(id =>
      extension.permissions.some(item => item.id === id && item.granted))) return;
  const session = store.findSession(sessionId)?.descriptor, binding = session?.remoteWorkspace;
  if (!session || session.hidden || session.archived || session.deletedAt !== undefined || session.derivationOrigin?.sideChat
    || session.worktree?.checkoutPending || store.findPendingSessionLifecycleCleanup(sessionId) || store.findCollaborationWorkerBySession(sessionId)
    || store.findSessionRuntimePolicy(sessionId)?.policy === "review_read_only" || binding?.kind !== "device_peer"
    || !binding.controllerDeviceId || !binding.targetDeviceId || binding.controllerDeviceId === binding.targetDeviceId
    || binding.controllerDeviceId !== remote.controllerDeviceId || binding.targetDeviceId !== remote.targetDeviceId) return;
  const target = store.getTarget(session.targetId).descriptor, peer = target.remoteWorkspace;
  if (!target.trusted || target.backendId !== session.backendId || peer?.kind !== "device_peer"
    || peer.controllerDeviceId !== binding.controllerDeviceId || peer.targetDeviceId !== binding.targetDeviceId
    || peer.workspaceRoot !== binding.workspaceRoot || store.getBackend(session.backendId).descriptor.adapterKind === "hosted") return;
  const controller = store.getDevice(binding.controllerDeviceId), device = store.getDevice(binding.targetDeviceId);
  const grant = store.getDeviceControlRelation(controller.id, device.id);
  if (controller.state !== "active" || device.state !== "active" || !device.remoteControlEnabled
    || device.kind !== "desktop" && device.kind !== "service" || !grant.outboundEnabled || !grant.inboundAllowed
    || grant.revision.toString() !== remote.relationRevision || device.revision.toString() !== remote.targetDeviceRevision) return;
  return session;
}

export function statusWatchControls(store: OperationalStore, extension: ExtensionCatalogDescriptor, input: StatusWatch) {
  const host = extension.hostUi;
  if (!host || !extension.runtime || host.extensionEntry !== extension.runtime.extensionEntry
    || extension.id !== input.extensionId || extension.revision !== input.revision || !extension.installed || !extension.enabled
    || !["ready", "not_required"].includes(extension.setup.state) || extension.owner.kind !== "resource"
    || ![EXTENSION_HOST_UI_PERMISSION, EXTENSION_LIVE_STATUS_PERMISSION].every(id => extension.permissions.some(item => item.id === id && item.granted))
    || extension.permissions.some(item => item.required && !item.granted)) throw new Error("Live status is not approved.");
  const ids = host.contributions.filter(item => item.liveStatus && (!input.remoteStatus || item.remoteSessions)).map(control => {
    const task = extensionControlSession(store, input.sessionId, extension, control, input.remoteStatus, true);
    if (!task || task.worktree?.checkoutPending || task.derivationOrigin?.sideChat
      || store.findCollaborationWorkerBySession(task.id) || store.findPendingSessionLifecycleCleanup(task.id)
      || !store.getTarget(task.targetId).descriptor.trusted
      || BigInt(task.binding.generation) !== input.generation || control.position !== "statusbar" && control.position !== "statusbar.trailing")
      throw new Error("The original live status is unavailable.");
    return control.id;
  });
  if (!ids.length) throw new Error("No live controls are approved here.");
  return ids;
}
