import { create, isMessage } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import type { ConnectionRecord, OperationalStore } from "@joko/store";
import type { DevicePeerOwner } from "./device-peer-owner.js";

type DesktopGroup = Extract<contract.ApplySetupSettingsGroupMutation["group"], { case: "autoUpdate" | "updateChannel" | "menubar" }>;
export function isDesktopSetupGroup(group: contract.ApplySetupSettingsGroupMutation["group"]): group is DesktopGroup {
  return group.case === "autoUpdate" || group.case === "updateChannel" || group.case === "menubar";
}

export async function desktopSetupSnapshot(peers: DevicePeerOwner, controller: ConnectionRecord, signal: AbortSignal,
  owner = peers.captureDesktopSetup(controller)): Promise<Partial<Pick<contract.SetupSettingsOverrides, "partial" | "autoUpdate" | "updateChannel" | "menubar">>> {
  if (!owner) return {};
  const capability = contract.DevicePeerCapabilityKind.DESKTOP_SETUP_SETTINGS;
  try {
    const response = await peers.dispatch(owner, { capability: "desktop_setup_settings", effectKind: "read_only", action: "readDesktopSetupSettings",
      signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]), payload: create(contract.DevicePeerCommandSchema, {
        capability, effect: contract.DevicePeerEffectKind.READ_ONLY, action: { case: "readDesktopSetupSettings", value: {} } }) });
    const result = response.outcome === "completed" ? response.value as contract.DevicePeerAgentResult["payload"] : undefined;
    if (result?.case !== "desktopSetupSettings" || !isMessage(result.value, contract.DevicePeerDesktopSetupSettingsResultSchema)) return { partial: true };
    const { autoUpdate, updateChannel, menubar, partial } = result.value, id = owner.identity.targetDeviceId;
    if ([autoUpdate, updateChannel, menubar].some(group => group && group.ownerDeviceId !== id)) return { partial: true };
    owner.assertCurrent(); signal.throwIfAborted();
    return { autoUpdate, updateChannel, menubar, ...(partial || !autoUpdate || !updateChannel ? { partial: true } : {}) };
  } catch { signal.throwIfAborted(); return { partial: true }; }
}

export async function applyDesktopSetup(options: { peers: DevicePeerOwner; store: OperationalStore; controller: ConnectionRecord;
  operationId: string; group: DesktopGroup; mutation: contract.OperationMutation; signal: AbortSignal; fence(): void; startedBodyHash?: string }) {
  const { peers, store, controller, operationId, group, mutation, signal } = options;
  const { ownerDeviceId } = group.value;
  if (!ownerDeviceId || ownerDeviceId.length > 256 || operationId.length > 256) {
    throw new ConnectError("Choose an explicit setting and its destination Desktop.", Code.InvalidArgument);
  }
  let fieldCount = 1;
  let actionGroup: contract.DevicePeerApplyDesktopSetupSettingAction["group"];
  if (group.case === "menubar") {
    try { fieldCount = Object.keys(contract.menubarSetupPatch(group.value)).length; }
    catch { throw new ConnectError("Choose supported menu bar preferences and resolved source identities.", Code.InvalidArgument); }
    actionGroup = { case: "menubar", value: group.value };
  } else {
    if (group.value.enabled === undefined) throw new ConnectError("Choose an explicit Desktop setting.", Code.InvalidArgument);
    actionGroup = { case: group.case, value: group.value.enabled };
  }
  const owner = peers.captureDesktopSetup(controller, ownerDeviceId);
  if (!owner) throw new ConnectError("The original managed Desktop is unavailable for settings.", Code.FailedPrecondition);
  const check = () => { options.fence(); owner.assertCurrent(); signal.throwIfAborted(); };
  check();
  let bodyHash = options.startedBodyHash;
  if (!bodyHash) {
    if (group.case === "menubar") {
      const current = await desktopSetupSnapshot(peers, controller, signal, owner);
      check();
      if (current.menubar?.ownerDeviceId !== ownerDeviceId) throw new ConnectError("The destination Desktop menu bar is unavailable.", Code.FailedPrecondition);
    }
    const claim = store.claimAuthorizedDeferredEffectOperation<{ accepted: boolean; setupSettingsGroup: { appliedFields: number; retainedFields: number } }>(
      controller.id, controller.authKeyDigest, { id: operationId, kind: "applySetupSettingsGroup", body: mutation }, check);
    if (!claim.claimed) return { operation: claim.operation, value: claim.value, replayed: true };
    bodyHash = claim.operation.bodyHash;
  }
  // Keep the original operation pending if the Desktop has committed but its
  // acknowledgement was lost. Only an explicit submission of its exact body resumes it.
  const revoked = new AbortController();
  const stop = store.subscribeOperationChanges(() => {
    try { check(); } catch { revoked.abort(); }
  });
  try {
    const result = await peers.dispatch(owner, { action: "applyDesktopSetupSetting", capability: "desktop_setup_settings", effectKind: "side_effect",
      signal: AbortSignal.any([signal, revoked.signal, AbortSignal.timeout(8_000)]), payload: create(contract.DevicePeerCommandSchema, {
        effect: contract.DevicePeerEffectKind.SIDE_EFFECT, capability: contract.DevicePeerCapabilityKind.DESKTOP_SETUP_SETTINGS,
        action: { case: "applyDesktopSetupSetting", value: { ownerDeviceId, operationId, connectionId: controller.id, group: actionGroup } }
      }) });
    check();
    const payload = result.outcome === "completed" ? result.value as contract.DevicePeerAgentResult["payload"] : undefined;
    if (payload?.case !== "desktopSetupSetting" || !isMessage(payload.value, contract.DevicePeerDesktopSetupSettingResultSchema)
      || payload.value.operationId !== operationId || payload.value.ownerDeviceId !== ownerDeviceId) {
      throw new ConnectError("The destination Desktop has not confirmed the original settings operation.", Code.Unavailable);
    }
    const { copied } = payload.value;
    const appliedFields = group.case === "menubar" ? payload.value.appliedFields : copied ? 1 : 0;
    const retainedFields = group.case === "menubar" ? payload.value.retainedFields : copied ? 0 : 1;
    if (appliedFields === undefined || retainedFields === undefined || appliedFields + retainedFields !== fieldCount) {
      throw new ConnectError("The destination Desktop has not confirmed the selected fields.", Code.Unavailable);
    }
    return store.completeAuthorizedDeferredEffectOperation(controller.id, controller.authKeyDigest, operationId, bodyHash, () => {
      check();
      return { accepted: true, setupSettingsGroup: { appliedFields, retainedFields } };
    });
  } finally { stop(); }
}
