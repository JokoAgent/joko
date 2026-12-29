import { z } from "zod";
import { RevisionConflictError, type OperationalStore } from "@joko/store";
import { DEFAULT_HOSTED_AGENT_LIMITS, validateHostedAgentLimits, type HostedAgentLimits } from "./hosted-agent-limits.js";

export const HOSTED_AGENT_SETTING_KEY = "settings.hosted_agents";
const id = z.string().min(1).max(512).refine(value => !/[\0\r\n]/u.test(value));
const epoch = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const reserve = z.number().int().min(0).max(99);
const schema = z.strictObject({ format: z.literal(1), remoteControlEnabled: z.boolean(), generation: epoch,
  providers: z.array(z.strictObject({ backendId: id, providerId: id, enabled: z.boolean(), generation: epoch,
    // A damaged override must never turn off a valid inherited floor.
    reservePercent: reserve.optional().catch(undefined),
    modelIds: z.array(id).max(4096).refine(ids => new Set(ids).size === ids.length).optional() })).max(10_000),
  limits: z.strictObject({ perDevice: z.number(), total: z.number(), ownerPerDevice: z.number().optional(), ownerTotal: z.number().optional() }).optional(),
  idleReleaseMinutes: z.number().int().min(0).max(120).optional(),
  providerIdleMinutes: z.number().int().min(0).max(1440).optional(),
  guestHomeRetention: z.strictObject({ enabled: z.boolean(), days: z.number().int().max(3650) })
    .refine(value => value.days >= 1 || !value.enabled && value.days === -1).optional() });
type Value = z.infer<typeof schema>;
export interface HostedAgentSettingsSnapshot { readonly revision: bigint; readonly value: Value }
export type HostedAgentSettingsUpdate =
  | { readonly kind: "remote_control"; readonly enabled: boolean }
  | { readonly kind: "provider"; readonly backendId: string; readonly providerId: string; readonly enabled: boolean }
  | { readonly kind: "provider_reserve"; readonly backendId: string; readonly providerId: string; readonly percent: number | undefined }
  | { readonly kind: "model_access"; readonly backendId: string; readonly providerId: string; readonly modelIds: readonly string[] | undefined }
  | { readonly kind: "limits" | "replace_limits"; readonly value: HostedAgentLimits }
  | { readonly kind: "idle_release"; readonly minutes: number }
  | { readonly kind: "provider_idle"; readonly minutes: number }
  | { readonly kind: "guest_home_retention"; readonly enabled: boolean; readonly days: number }
  | { readonly kind: "reset_limits" };

/** Node-owned opt-in. Sharing and per-Provider settings survive a temporary
 * pause; quotas apply only to new native runtimes, so lowering never kills one. */
export class HostedAgentSettings {
  constructor(readonly store: OperationalStore) { this.snapshot(); }
  snapshot(): HostedAgentSettingsSnapshot {
    const row = this.store.findSetting<unknown>("service", "orchestrator", HOSTED_AGENT_SETTING_KEY);
    if (!row) return { revision: 0n, value: { format: 1, remoteControlEnabled: false, generation: 1, providers: [] } };
    const parsed = schema.safeParse(row.value);
    if (!parsed.success) throw new Error("Hosted Agent settings require current v1 data.");
    const value = parsed.data;
    if (new Set(value.providers.map(provider => JSON.stringify([provider.backendId, provider.providerId]))).size !== value.providers.length) throw new Error("Hosted Agent Provider settings conflict.");
    if (value.limits) validateHostedAgentLimits(value.limits);
    return { revision: row.revision, value };
  }
  limits(): HostedAgentLimits { return this.snapshot().value.limits ?? DEFAULT_HOSTED_AGENT_LIMITS; }
  idleReleaseMinutes(): number { return this.snapshot().value.idleReleaseMinutes ?? 0; }
  providerIdleMinutes(): number { return this.snapshot().value.providerIdleMinutes ?? 30; }
  guestHomeRetention(): { readonly enabled: boolean; readonly days: number } {
    return this.snapshot().value.guestHomeRetention ?? { enabled: false, days: -1 };
  }
  providerEnabled(backendId: string, providerId: string): boolean {
    const value = this.snapshot().value;
    return value.remoteControlEnabled && value.providers.some(provider => provider.backendId === backendId && provider.providerId === providerId && provider.enabled);
  }
  modelIds(backendId: string, providerId: string): readonly string[] | undefined {
    return this.snapshot().value.providers.find(provider => provider.backendId === backendId && provider.providerId === providerId)?.modelIds;
  }
  reservePercent(backendId: string, providerId: string): number | undefined {
    return this.snapshot().value.providers.find(provider => provider.backendId === backendId && provider.providerId === providerId)?.reservePercent;
  }
  allowsModel(backendId: string, providerId: string, modelId: string): boolean {
    const selected = this.modelIds(backendId, providerId); return selected === undefined || selected.includes(modelId);
  }
  captureComputer(): () => void {
    const captured = this.snapshot().value; if (!captured.remoteControlEnabled) throw new Error("Remote Agent invocation is disabled on this computer.");
    return () => { const current = this.snapshot().value;
      if (!current.remoteControlEnabled || current.generation !== captured.generation) throw new Error("Remote Agent permission changed on this computer."); };
  }
  captureProvider(backendId: string, providerId: string): () => void {
    const captured = this.snapshot().value.providers.find(provider => provider.backendId === backendId && provider.providerId === providerId);
    if (!captured?.enabled) throw new Error("Remote invocation is disabled for this Provider.");
    return () => { const current = this.snapshot().value.providers.find(provider => provider.backendId === backendId && provider.providerId === providerId);
      if (!current?.enabled || current.generation !== captured.generation) throw new Error("Remote Provider invocation permission changed."); };
  }
  update(update: HostedAgentSettingsUpdate, expectedRevision: bigint): HostedAgentSettingsSnapshot {
    return this.store.transaction(() => {
      const current = this.snapshot(); if (current.revision !== expectedRevision) throw new RevisionConflictError("Setting", HOSTED_AGENT_SETTING_KEY, expectedRevision, current.revision);
      let value: Value = current.value;
      switch (update.kind) {
        case "remote_control":
          if (typeof update.enabled !== "boolean") throw new Error("Remote invocation permission is invalid.");
          if (value.remoteControlEnabled !== update.enabled) value = { ...value, remoteControlEnabled: update.enabled, generation: nextGeneration(value.generation) };
          break;
        case "provider": {
          if (!id.safeParse(update.backendId).success || !id.safeParse(update.providerId).success || typeof update.enabled !== "boolean") throw new Error("Remote Provider permission is invalid.");
          if (update.enabled && !value.remoteControlEnabled) throw new Error("Enable remote control on this computer first.");
          const index = value.providers.findIndex(provider => provider.backendId === update.backendId && provider.providerId === update.providerId), prior = value.providers[index];
          if (prior?.enabled === update.enabled) break;
          const providers = [...value.providers], replacement = { ...prior, backendId: update.backendId, providerId: update.providerId, enabled: update.enabled, generation: nextGeneration(prior?.generation ?? 0) };
          if (index < 0) providers.push(replacement); else providers[index] = replacement;
          value = { ...value, providers }; break;
        }
        case "provider_reserve": {
          if (!id.safeParse(update.backendId).success || !id.safeParse(update.providerId).success
            || !reserve.optional().safeParse(update.percent).success) throw new Error("Remote Provider reserve is invalid.");
          const index = value.providers.findIndex(provider => provider.backendId === update.backendId && provider.providerId === update.providerId);
          const prior = value.providers[index];
          if (prior?.reservePercent === update.percent) break;
          const { reservePercent: _percent, ...base } = prior ?? { backendId: update.backendId, providerId: update.providerId, enabled: false, generation: 1 };
          // A reserve affects subsequent dispatches. It neither grants access nor retires the active conversation.
          const replacement = { ...base, ...(update.percent === undefined ? {} : { reservePercent: update.percent }) };
          const providers = [...value.providers]; if (index < 0) providers.push(replacement); else providers[index] = replacement;
          value = { ...value, providers }; break;
        }
        case "model_access": {
          if (!id.safeParse(update.backendId).success || !id.safeParse(update.providerId).success
            || update.modelIds !== undefined && (!Array.isArray(update.modelIds) || update.modelIds.length > 4096
              || update.modelIds.some(value => !id.safeParse(value).success) || new Set(update.modelIds).size !== update.modelIds.length)) throw new Error("Remote model selection is invalid.");
          const index = value.providers.findIndex(provider => provider.backendId === update.backendId && provider.providerId === update.providerId), prior = value.providers[index];
          if (JSON.stringify(prior?.modelIds) === JSON.stringify(update.modelIds)) break;
          const previous: Value["providers"][number] = prior ?? { backendId: update.backendId, providerId: update.providerId, enabled: false, generation: 0 };
          const { modelIds: _models, ...base } = previous;
          const replacement = { ...base, generation: nextGeneration(base.generation), ...(update.modelIds === undefined ? {} : { modelIds: [...update.modelIds] }) };
          const providers = [...value.providers]; if (index < 0) providers.push(replacement); else providers[index] = replacement;
          value = { ...value, providers }; break;
        }
        case "limits": {
          // A legacy controller only knows the common fields.
          const { perDevice, total, ownerPerDevice = value.limits?.ownerPerDevice, ownerTotal = value.limits?.ownerTotal } = update.value;
          value = { ...value, limits: validateHostedAgentLimits({ perDevice, total, ownerPerDevice, ownerTotal }) }; break;
        }
        case "replace_limits": value = { ...value, limits: validateHostedAgentLimits(update.value) }; break;
        case "idle_release": {
          if (!Number.isSafeInteger(update.minutes) || update.minutes < 0 || update.minutes > 120) throw new Error("Idle release must be whole minutes from 0 to 120.");
          value = { ...value, idleReleaseMinutes: update.minutes }; break;
        }
        case "provider_idle": {
          if (!Number.isSafeInteger(update.minutes) || update.minutes < 0 || update.minutes > 1440) throw new Error("Provider idle reclamation must be whole minutes from 0 to 1440.");
          value = { ...value, providerIdleMinutes: update.minutes }; break;
        }
        case "guest_home_retention": {
          value = { ...value, guestHomeRetention: { enabled: update.enabled, days: update.days } }; break;
        }
        case "reset_limits": { const { limits: _limits, ...rest } = value; value = rest; break; }
        default: throw new Error("Hosted Agent settings operation is invalid.");
      }
      if (JSON.stringify(value) === JSON.stringify(current.value)) return current;
      const row = this.store.setSetting("service", "orchestrator", HOSTED_AGENT_SETTING_KEY, schema.parse(value));
      return { revision: row.revision, value };
    });
  }
}
function nextGeneration(value: number): number { if (!Number.isSafeInteger(value) || value >= Number.MAX_SAFE_INTEGER) throw new Error("Remote invocation permission generation is exhausted."); return value + 1; }
