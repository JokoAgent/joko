import * as contract from "@joko/contracts";
import { redactSecrets } from "@joko/core";

import { isLocalScriptDevice, safeUsageId, type ProviderReadContext } from "./schedule-script-usage.js";

export const settingsMethods = [
  {
    method: "settings.list_provider_share_members",
    capability: "settings.read" as const,
    params: "{providerId?,device?}",
    description: "List local Provider share members owned by this host without usage polling or invitation secrets."
  },
  {
    method: "settings.get_provider_share_model_access",
    capability: "settings.read" as const,
    params: "{providerId,memberId,device?}",
    description: "Read allowed models for one local Provider share member."
  }
] as const;

export interface ScheduleScriptSettingsPorts {
  readonly nodeId: string;
  readonly listOwnedShares: () => readonly contract.ProviderSharingOwned[];
}

function capabilityError(code: string, message: string): Error {
  return Object.assign(new Error(redactSecrets(message).slice(0, 2_048)), { code });
}

export function safeMemberId(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u.test(value) || redactSecrets(value) !== value) {
    throw capabilityError("INVALID_ARGS", "A valid local memberId is required.");
  }
  return value;
}

/** Local-only read projection of Provider Sharing settings owned by this host. */
export class ScheduleScriptSettings {
  constructor(private readonly ports: ScheduleScriptSettingsPorts) {}

  /** Transport-only change preconditions. Never expose a share revision or
   * generation to a script or let a tool choose its own revision. */
  ownerMembers(context: ProviderReadContext) {
    context.signal.throwIfAborted();
    context.assertCurrent();
    const members = this.ports.listOwnedShares().flatMap(share => share.backendId === context.schedule.backendId &&
      (!context.providers || context.providers.has(share.providerId)) ? share.members.map(member => ({
        shareId: share.shareId, providerId: share.providerId, memberId: member.memberId, status: member.status,
        name: redactSecrets(member.person?.name ?? ""), shareRevision: share.revision, memberGeneration: member.generation
      })) : []);
    context.signal.throwIfAborted();
    context.assertCurrent();
    return members;
  }

  read(
    method: typeof settingsMethods[number]["method"],
    params: Readonly<Record<string, unknown>>,
    context: ProviderReadContext
  ) {
    context.signal.throwIfAborted();
    context.assertCurrent();
    const allowedKeys = method === "settings.list_provider_share_members"
      ? ["providerId", "device"]
      : ["providerId", "memberId", "device"];
    for (const key of Object.keys(params)) {
      if (!allowedKeys.includes(key)) {
        throw capabilityError("INVALID_ARGS", `Unsupported parameter: ${key}`);
      }
    }
    if (!isLocalScriptDevice(params["device"], this.ports.nodeId)) {
      throw capabilityError("INVALID_ARGS", "Provider share settings are limited to the local device.");
    }
    const rawProviderId = params["providerId"];
    if (rawProviderId === undefined) {
      if (method === "settings.get_provider_share_model_access") {
        throw capabilityError("INVALID_ARGS", "A valid local providerId is required.");
      }
    } else if (typeof rawProviderId !== "string" || !safeUsageId(rawProviderId)) {
      throw capabilityError("INVALID_ARGS", "A valid local providerId is required.");
    }
    const providerId = typeof rawProviderId === "string" ? rawProviderId : undefined;
    const { backendId } = context.schedule;
    let owned: readonly contract.ProviderSharingOwned[];
    try {
      owned = this.ports.listOwnedShares();
    } catch {
      context.assertCurrent();
      throw capabilityError("SETTINGS_UNAVAILABLE", "Local Provider sharing settings are unavailable.");
    }
    context.signal.throwIfAborted();
    context.assertCurrent();
    const scopedShares = owned.filter(
      (share) => share.backendId === backendId && (!context.providers || context.providers.has(share.providerId))
        && (providerId === undefined || share.providerId === providerId)
    );
    if (method === "settings.list_provider_share_members") {
      const members = scopedShares.flatMap((share) =>
        share.members.map((member) => ({
          shareId: share.shareId,
          providerId: share.providerId,
          memberId: member.memberId,
          name: redactSecrets(member.person?.name ?? ""),
          status: member.status
        }))
      );
      return { scope: "local", deviceId: "local", members };
    }
    const memberId = safeMemberId(params["memberId"]);
    for (const share of scopedShares) {
      const member = share.members.find((candidate) => candidate.memberId === memberId);
      if (member) {
        const models = contract.readRemoteModelAccess(member.modelAccess) ?? null;
        const providerModels = contract.readRemoteModelAccess(share.providerModelAccess) ?? null;
        return {
          scope: "local",
          deviceId: "local",
          shareId: share.shareId,
          providerId: share.providerId,
          memberId: member.memberId,
          models,
          providerModels,
          availableModels: share.availableModels.flatMap((model) =>
            model.key?.modelId && safeUsageId(model.key.modelId) ? [model.key.modelId] : []
          )
        };
      }
    }
    throw capabilityError("NOT_FOUND", "The requested local Provider share member is unavailable.");
  }
}
