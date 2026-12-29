import { CapabilitySupport, readRemoteModelAccess, toRemoteModelAccess, type GetHostedAgentCatalogResponse, type HostedAgentSettings, type UpdateHostedAgentSettingsRequest } from "@joko/contracts";

export interface HostedAgentRunLimits {
  readonly perDevice: number;
  readonly total: number;
  readonly ownerPerDevice?: number | undefined;
  readonly ownerTotal?: number | undefined;
}
export interface HostedAgentSettingsView {
  readonly revision: bigint;
  readonly remoteControlEnabled: boolean;
  readonly providers: readonly { readonly backendId: string; readonly providerId: string; readonly enabled: boolean;
    readonly reservePercent?: number; readonly modelIds?: readonly string[] }[];
  readonly limits: HostedAgentRunLimits;
  readonly supportsOwnerLimits?: boolean;
  readonly limitsOverridden: boolean;
  readonly idleReleaseMinutes?: number;
  readonly providerIdleMinutes?: number;
  readonly guestHomeRetention?: { readonly enabled: boolean; readonly days: number };
  readonly usage?: { readonly total: number; readonly devices: number; readonly maximumDevice: number; readonly ownerTotal?: number };
}
export interface HostedAgentCatalogView {
  readonly backends: readonly { readonly backendId: string; readonly displayName: string;
    readonly nativeAdapterKind?: string; readonly hasEngineAccounts?: boolean;
    readonly providers: readonly { readonly providerId: string; readonly displayName: string; readonly connected: boolean; readonly modelCount: number;
      readonly accessKind?: string;
      readonly inheritedReservePercent?: number;
      readonly models?: readonly { readonly id: string; readonly name: string }[] }[] }[];
}
export type HostedAgentSettingsUpdate =
  | { readonly kind: "remoteControl"; readonly enabled: boolean }
  | { readonly kind: "provider"; readonly backendId: string; readonly providerId: string; readonly enabled: boolean }
  | { readonly kind: "providerReserve"; readonly backendId: string; readonly providerId: string; readonly percent: number | undefined }
  | { readonly kind: "modelAccess"; readonly backendId: string; readonly providerId: string; readonly modelIds: readonly string[] | undefined }
  | { readonly kind: "limits"; readonly perDevice: number; readonly total: number }
  | { readonly kind: "replaceLimits"; readonly limits: HostedAgentRunLimits }
  | { readonly kind: "resetLimits" }
  | { readonly kind: "idleRelease"; readonly minutes: number }
  | { readonly kind: "providerIdle"; readonly minutes: number }
  | { readonly kind: "guestHomeRetention"; readonly enabled: boolean; readonly days: number };
export interface HostedAgentSettingsApi {
  getHostedAgentSettings(signal?: AbortSignal): Promise<HostedAgentSettingsView>;
  getHostedAgentCatalog(signal?: AbortSignal): Promise<HostedAgentCatalogView>;
  updateHostedAgentSettings(update: HostedAgentSettingsUpdate, expectedRevision: bigint, signal?: AbortSignal): Promise<HostedAgentSettingsView>;
}
export function projectHostedAgentSettings(value: HostedAgentSettings | undefined): HostedAgentSettingsView {
  if (!value || value.revision < 0n || !value.limits || !validRunLimits(value.limits)) throw new Error("Invalid hosted Agent settings.");
  const providers = value.providers.map(provider => {
    identity(provider.backendId); identity(provider.providerId);
    const modelIds = readRemoteModelAccess(provider.modelAccess);
    return { backendId: provider.backendId, providerId: provider.providerId, enabled: provider.enabled,
      ...(provider.reservePercent === undefined ? {} : { reservePercent: reservePercent(provider.reservePercent) }),
      ...(modelIds === undefined ? {} : { modelIds }) };
  });
  if (new Set(providers.map(provider => JSON.stringify([provider.backendId, provider.providerId]))).size !== providers.length) throw new Error("Invalid hosted Agent Providers.");
  if (value.usage && ![value.usage.total, value.usage.devices, value.usage.maximumDevice].every(number => Number.isSafeInteger(number) && number >= 0)) throw new Error("Invalid hosted Agent usage.");
  if (value.usage?.ownerTotal !== undefined && (!Number.isSafeInteger(value.usage.ownerTotal)
    || value.usage.ownerTotal < 0 || value.usage.ownerTotal > value.usage.total)) throw new Error("Invalid hosted Agent usage.");
  if (!Number.isSafeInteger(value.idleReleaseMinutes) || value.idleReleaseMinutes < 0 || value.idleReleaseMinutes > 120) throw new Error("Invalid native idle release threshold.");
  if (!Number.isSafeInteger(value.providerIdleMinutes) || value.providerIdleMinutes < 0 || value.providerIdleMinutes > 1440) throw new Error("Invalid Provider idle reclamation threshold.");
  if (value.guestHomeRetention) validateRetention(value.guestHomeRetention);
  return { revision: value.revision, remoteControlEnabled: value.remoteControlEnabled, providers, limits: copyLimits(value.limits),
    ...(value.supportsOwnerLimits ? { supportsOwnerLimits: true } : {}), idleReleaseMinutes: value.idleReleaseMinutes, providerIdleMinutes: value.providerIdleMinutes,
    ...(value.guestHomeRetention ? { guestHomeRetention: { enabled: value.guestHomeRetention.enabled, days: value.guestHomeRetention.days } } : {}),
    limitsOverridden: value.limitsOverridden, ...(value.usage ? { usage: { total: value.usage.total, devices: value.usage.devices, maximumDevice: value.usage.maximumDevice,
      ...(value.usage.ownerTotal !== undefined ? { ownerTotal: value.usage.ownerTotal } : {}) } } : {}) };
}
export function projectHostedAgentCatalog(value: GetHostedAgentCatalogResponse): HostedAgentCatalogView {
  if (value.format !== 1) throw new Error("Invalid hosted Agent catalog format.");
  const backendIds = new Set<string>();
  return { backends: value.backends.map(backend => {
    identity(backend.backendId); if (backendIds.has(backend.backendId)) throw new Error("Invalid hosted Agent catalog."); backendIds.add(backend.backendId);
    const providerIds = new Set<string>();
    return {
      backendId: backend.backendId,
      displayName: backend.displayName || backend.backendId,
      ...(backend.nativeAdapterKind ? { nativeAdapterKind: backend.nativeAdapterKind } : {}),
      ...(backend.capabilities.some((capability) => capability.name === "provider.engine_accounts" && capability.support === CapabilitySupport.SUPPORTED)
        ? { hasEngineAccounts: true }
        : {}),
      providers: backend.providers.map(provider => {
        identity(provider.providerId); if (providerIds.has(provider.providerId)) throw new Error("Invalid hosted Agent catalog."); providerIds.add(provider.providerId);
        const models = new Set<string>(), available = provider.manageableModels.length ? provider.manageableModels : provider.models;
        for (const model of available) {
          if (model.backendId !== backend.backendId || model.key?.providerId !== provider.providerId) throw new Error("Hosted Agent model ownership changed.");
          identity(model.key.modelId); if (models.has(model.key.modelId)) throw new Error("Invalid hosted Agent catalog."); models.add(model.key.modelId);
        }
        return {
          providerId: provider.providerId,
          displayName: provider.displayName || provider.providerId,
          connected: provider.connected,
          modelCount: provider.models.length,
          ...(provider.accessKind ? { accessKind: provider.accessKind } : {}),
          ...(provider.inheritedReservePercent === undefined ? {} : { inheritedReservePercent: reservePercent(provider.inheritedReservePercent) }),
          models: available.map(model => ({ id: model.key!.modelId, name: model.displayName || model.key!.modelId }))
        };
      })
    };
  }) };
}
export function hostedAgentSettingsMutation(update: HostedAgentSettingsUpdate): UpdateHostedAgentSettingsRequest["update"] {
  switch (update.kind) {
    case "remoteControl": return { case: "remoteControl", value: { $typeName: "joko.v1.HostedAgentRemoteControlPermission", enabled: update.enabled } };
    case "provider": identity(update.backendId); identity(update.providerId); return { case: "provider", value: {
      $typeName: "joko.v1.HostedAgentProviderPermission", backendId: update.backendId, providerId: update.providerId, enabled: update.enabled } };
    case "providerReserve": identity(update.backendId); identity(update.providerId); return { case: "providerReserve", value: {
      $typeName: "joko.v1.HostedAgentProviderReserve", backendId: update.backendId, providerId: update.providerId,
      ...(update.percent === undefined ? {} : { percent: reservePercent(update.percent) }) } };
    case "modelAccess": identity(update.backendId); identity(update.providerId); return { case: "modelAccess", value: {
      $typeName: "joko.v1.HostedAgentProviderModelAccess", backendId: update.backendId, providerId: update.providerId, access: toRemoteModelAccess(update.modelIds) } };
    case "limits": if (!validRunLimits(update)) throw new Error("Hosted Agent limits must be integers from 1 to 1000.");
      return { case: "limits", value: { $typeName: "joko.v1.HostedAgentLimits", perDevice: update.perDevice, total: update.total } };
    case "replaceLimits":
      if (!validRunLimits(update.limits)) throw new Error("Invalid hosted Agent limits.");
      return { case: "replaceLimits", value: { $typeName: "joko.v1.HostedAgentLimits", ...copyLimits(update.limits) } };
    case "resetLimits": return { case: "resetLimits", value: { $typeName: "joko.v1.HostedAgentResetLimits" } };
    case "idleRelease": if (!Number.isSafeInteger(update.minutes) || update.minutes < 0 || update.minutes > 120) throw new Error("Idle release must be whole minutes from 0 to 120.");
      return { case: "idleReleaseMinutes", value: update.minutes };
    case "providerIdle": if (!Number.isSafeInteger(update.minutes) || update.minutes < 0 || update.minutes > 1440) throw new Error("Provider idle reclamation must be whole minutes from 0 to 1440.");
      return { case: "providerIdleMinutes", value: update.minutes };
    case "guestHomeRetention": {
      validateRetention(update);
      return { case: "guestHomeRetention", value: { $typeName: "joko.v1.HostedAgentGuestHomeRetention", enabled: update.enabled, days: update.days } };
    }
  }
}
function validateRetention({ enabled, days }: { readonly enabled: boolean; readonly days: number }): void {
  if (typeof enabled !== "boolean" || !Number.isInteger(days) || days > 3650 || days < 1 && (enabled || days !== -1)) throw new Error("Invalid guest home retention.");
}
function copyLimits({ perDevice, total, ownerPerDevice, ownerTotal }: HostedAgentRunLimits): HostedAgentRunLimits {
  return { perDevice, total, ...(ownerPerDevice !== undefined ? { ownerPerDevice } : {}), ...(ownerTotal !== undefined ? { ownerTotal } : {}) };
}
export function validRunLimits({ perDevice, total, ownerPerDevice, ownerTotal }: HostedAgentRunLimits): boolean {
  return validLimit(perDevice) && validLimit(total) && perDevice <= total
    && (ownerTotal === undefined || validLimit(ownerTotal))
    && (ownerPerDevice === undefined || validLimit(ownerPerDevice) && ownerPerDevice <= (ownerTotal ?? total));
}
function validLimit(value: number): boolean { return Number.isSafeInteger(value) && value >= 1 && value <= 1_000; }
function reservePercent(value: number): number {
  if (!Number.isInteger(value) || value < 0 || value > 99) throw new Error("Invalid Provider quota reserve.");
  return value;
}
function identity(value: string): void { if (!value || value.length > 512 || /[\0\r\n]/u.test(value)) throw new Error("Invalid hosted Agent identity."); }
