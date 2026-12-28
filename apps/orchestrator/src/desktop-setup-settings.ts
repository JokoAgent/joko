import { create, isMessage } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import type { ConnectionRecord, OperationalStore } from "@joko/store";
import type { DevicePeerOwner } from "./device-peer-owner.js";

type DesktopGroup = Extract<contract.ApplySetupSettingsGroupMutation["group"], { case: "autoUpdate" | "updateChannel" | "menubar" | "windowBehavior" | "appearance" | "rendererPreferences" | "keepAwake" | "screenshotTranslation" }>;
export function isDesktopSetupGroup(group: contract.ApplySetupSettingsGroupMutation["group"]): group is DesktopGroup {
  return group.case === "autoUpdate" || group.case === "updateChannel" || group.case === "menubar" || group.case === "windowBehavior" || group.case === "appearance" || group.case === "rendererPreferences" || group.case === "keepAwake" || group.case === "screenshotTranslation";
}

export async function desktopSetupSnapshot(peers: DevicePeerOwner, controller: ConnectionRecord, signal: AbortSignal,
  owner = peers.captureDesktopSetup(controller)): Promise<Partial<Pick<contract.SetupSettingsOverrides, "partial" | "remoteDesktopEnabled" | DesktopGroup["case"]>>> {
  if (!owner) return {};
  const capability = contract.DevicePeerCapabilityKind.DESKTOP_SETUP_SETTINGS;
  try {
    const response = await peers.dispatch(owner, { capability: "desktop_setup_settings", effectKind: "read_only", action: "readDesktopSetupSettings",
      signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]), payload: create(contract.DevicePeerCommandSchema, {
        capability, effect: contract.DevicePeerEffectKind.READ_ONLY, action: { case: "readDesktopSetupSettings", value: {} } }) });
    const result = response.outcome === "completed" ? response.value as contract.DevicePeerAgentResult["payload"] : undefined;
    if (result?.case !== "desktopSetupSettings" || !isMessage(result.value, contract.DevicePeerDesktopSetupSettingsResultSchema)) return { partial: true };
    const { autoUpdate, updateChannel, menubar, windowBehavior, appearance, rendererPreferences, keepAwake, screenshotTranslation, remoteDesktopEnabled, partial } = result.value, id = owner.identity.targetDeviceId;
    if ([autoUpdate, updateChannel, menubar, windowBehavior, appearance, rendererPreferences, keepAwake, screenshotTranslation].some(group => group && group.ownerDeviceId !== id)
      || keepAwake?.enabled === false || appearance && !contract.isDesktopAppearanceStoreId(appearance.clientStoreId)) return { partial: true };
    owner.assertCurrent(); signal.throwIfAborted();
    const unsupportedLanguage = screenshotTranslation?.targetLanguage !== undefined && !contract.isScreenshotLanguage(screenshotTranslation.targetLanguage);
    const observed = { autoUpdate, updateChannel, menubar, windowBehavior, keepAwake, remoteDesktopEnabled,
      screenshotTranslation: unsupportedLanguage ? undefined : screenshotTranslation };
    if (appearance && contract.desktopAppearanceFields.some(key => appearance[key] !== undefined && !contract.isDesktopAppearanceValue(key, appearance[key]))) {
      return { ...observed, partial: true };
    }
    if (rendererPreferences) {
      try { contract.decodeRendererPreferences(rendererPreferences); } catch { return { ...observed, appearance, partial: true }; }
    }
    return { ...observed, appearance, rendererPreferences, ...(partial || unsupportedLanguage || !autoUpdate || !updateChannel ? { partial: true } : {}) };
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
  if ((group.case === "rendererPreferences" || group.case === "keepAwake") && controller.deviceId !== ownerDeviceId) {
    throw new ConnectError("Review these application preferences on their receiving Desktop.", Code.PermissionDenied);
  }
  if (group.case === "screenshotTranslation") {
    if (!contract.isScreenshotLanguage(group.value.targetLanguage)) throw new ConnectError("Choose a supported screenshot translation target.", Code.InvalidArgument);
    actionGroup = group;
  } else if (group.case === "menubar" || group.case === "windowBehavior" || group.case === "appearance" || group.case === "rendererPreferences") {
    try { fieldCount = group.case === "rendererPreferences" ? contract.rendererPreferenceCount(contract.decodeRendererPreferences(group.value, true))
      : Object.keys(group.case === "menubar" ? contract.menubarSetupPatch(group.value) : group.case === "windowBehavior"
        ? contract.desktopWindowSetupPatch(group.value) : contract.desktopAppearanceSetupPatch(group.value)).length; }
    catch { throw new ConnectError("Choose supported native preferences for one destination.", Code.InvalidArgument); }
    actionGroup = group;
  } else {
    if (group.value.enabled === undefined || group.case === "keepAwake" && group.value.enabled !== true) throw new ConnectError("Choose an explicit Desktop setting.", Code.InvalidArgument);
    actionGroup = { case: group.case, value: group.value.enabled };
  }
  const owner = peers.captureDesktopSetup(controller, ownerDeviceId);
  if (!owner) throw new ConnectError("The original managed Desktop is unavailable for settings.", Code.FailedPrecondition);
  const check = () => { options.fence(); owner.assertCurrent(); signal.throwIfAborted(); };
  check();
  let bodyHash = options.startedBodyHash;
  if (!bodyHash && (group.case === "screenshotTranslation" || group.case === "menubar" || group.case === "windowBehavior" || group.case === "appearance" || group.case === "rendererPreferences" || group.case === "keepAwake")) {
    const current = await desktopSetupSnapshot(peers, controller, signal, owner);
    check();
    if (current[group.case]?.ownerDeviceId !== ownerDeviceId || group.case === "windowBehavior" &&
      contract.desktopWindowSetupFields.some(field => group.value[field] && !current.windowBehavior?.[field])
      || group.case === "appearance" && current.appearance?.clientStoreId !== group.value.clientStoreId
      || group.case === "rendererPreferences" && (current.rendererPreferences?.clientStoreId !== group.value.clientStoreId
        || group.value.appShortcuts && current.rendererPreferences.appShortcuts?.platform !== group.value.appShortcuts.platform)) {
      throw new ConnectError("The destination Desktop does not expose these native settings.", Code.FailedPrecondition);
    }
  }
  if (!bodyHash) {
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
    if (payload.value.rendererReviewRejected) {
      if (group.case !== "rendererPreferences" || copied || payload.value.appliedFields !== undefined || payload.value.retainedFields !== undefined) {
        throw new ConnectError("The destination Desktop returned an inconsistent review receipt.", Code.Unavailable);
      }
      check();
      store.failEffectOperation(operationId, bodyHash, new Error("The reviewing document confirmed no matching approval or prior receipt."));
      return { operation: store.getOperation<{ accepted: boolean; setupSettingsGroup: { appliedFields: number; retainedFields: number } }>(operationId),
        value: undefined, replayed: false };
    }
    const counted = group.case === "menubar" || group.case === "windowBehavior" || group.case === "appearance" || group.case === "rendererPreferences";
    const appliedFields = counted ? payload.value.appliedFields : copied ? 1 : 0;
    const retainedFields = counted ? payload.value.retainedFields : copied ? 0 : 1;
    if (appliedFields === undefined || retainedFields === undefined || appliedFields + retainedFields !== fieldCount) {
      throw new ConnectError("The destination Desktop has not confirmed the selected fields.", Code.Unavailable);
    }
    return store.completeAuthorizedDeferredEffectOperation(controller.id, controller.authKeyDigest, operationId, bodyHash, () => {
      check();
      return { accepted: true, setupSettingsGroup: { appliedFields, retainedFields } };
    });
  } finally { stop(); }
}
