import type { ProviderModel } from "@joko/core";
import { groupKey, type ProviderGroupKey, type ProviderGroupMember } from "@joko/store";
import type { ProviderSharingDirectoryPort, ProviderSharingRecipient } from "./provider-sharing-ports.js";
import type { ProviderGroupQuota, ProviderGroupQuotaReader } from "./provider-group-quota.js";
import type { LocalOpenAiAccountIdentity } from "./local-openai-pool.js";
import { ACP_ENGINE_KIND } from "./extension-acp-adapter.js";

export type PluginModelState = Omit<import("@joko/contracts").ProviderPluginModelState, "$typeName">;

export interface ProviderGroupDirectorySource extends ProviderGroupKey {
  readonly openAiAccount?: (modelId: string) => LocalOpenAiAccountIdentity | undefined;
  readonly key: string; readonly kind: ProviderGroupMember["kind"]; readonly nodeId: string; readonly displayName: string;
  readonly nativeBackendId: string;
  readonly nativeBackendInstanceGeneration?: number;
  readonly controllerDeviceId?: string;
  readonly remoteGroup?: boolean;
  readonly providerName: string; readonly agentKind: string; readonly available: boolean; readonly remotelyEnabled: boolean;
  readonly models: readonly ProviderModel[]; readonly brand?: string; readonly accessKind?: string;
  /** Private, controller-scoped equality proof for an owned subscription. */
  readonly subscriptionSourceKey?: string;
  readonly received?: ProviderGroupMember["received"];
  /** Exact live registry/route/grant generation, checked again at admission. */
  readonly assertCurrent: () => void;
}

export function providerGroupDefaultMember(source: ProviderGroupDirectorySource): ProviderGroupMember {
  return { key: source.key, kind: source.kind, backendId: source.backendId, nativeBackendId: source.nativeBackendId,
    providerId: source.providerId, nodeId: source.nodeId, displayName: source.displayName, capacity: 4, unlimitedCapacity: true, weight: 1,
    paused: false, ...(source.received === undefined ? {} : { received: source.received }) };
}

export interface ProviderGroupMemberStatus {
  readonly member: ProviderGroupMember; readonly available: boolean; readonly reachable: boolean;
  readonly localAccountKind?: LocalOpenAiAccountIdentity["kind"];
  readonly model?: ProviderModel; readonly quota: ProviderGroupQuota; readonly running: number;
  readonly reason?: "offline" | "paused" | "model" | "authorization" | "quota" | "cooling";
  readonly assertCurrent: (signal?: AbortSignal) => void;
}
export interface ProviderGroupDirectoryOptions {
  readonly sources: () => readonly ProviderGroupDirectorySource[];
  readonly modelEnabled?: (backendId: string, providerId: string, modelId: string) => boolean;
  readonly refresh?: (signal: AbortSignal) => Promise<void>;
  readonly quotas: ProviderGroupQuotaReader;
  readonly readPluginModel?: (member: ProviderGroupMember, modelId: string, signal: AbortSignal) => Promise<PluginModelState | undefined>;
  readonly running: (source: ProviderGroupDirectorySource) => number;
  readonly sharing?: ProviderSharingDirectoryPort;
  /** Captures the owning account incarnation; late directory reads are discarded. */
  readonly ownerGeneration: () => string;
}
export interface ProviderGroupDirectoryRequest {
  readonly localAccounts?: boolean;
  /** Manual continuation requires a live, model-specific quota window. */
  readonly pluginSwitch?: boolean;
  /** Existing native bindings keep their adopted route when an owner disables new work. */
  readonly newAssignment?: boolean;
  readonly agentKind: string; readonly modelId: string; readonly logicalModelId?: string;
  readonly ownTask: boolean; readonly recipient?: ProviderSharingRecipient; readonly fresh?: boolean;
}
export class ProviderGroupDirectory {
  constructor(readonly options: ProviderGroupDirectoryOptions) {}
  sources(): readonly ProviderGroupDirectorySource[] { return this.options.sources(); }
  sourceForMember(member: ProviderGroupMember): ProviderGroupDirectorySource | undefined {
    return this.sources().find(source => source.key === member.key && source.backendId === member.backendId
      && source.providerId === member.providerId && source.nodeId === member.nodeId);
  }
  modelEnabled(source: ProviderGroupKey, modelId: string): boolean {
    return this.options.modelEnabled?.(source.backendId, source.providerId, modelId) !== false;
  }
  candidates(group: ProviderGroupKey): readonly ProviderGroupDirectorySource[] {
    const sources = this.sources(), anchor = sources.find(source => groupKey(source) === groupKey(group));
    if (!anchor || anchor.kind !== "local") return [];
    return sources.filter(source => source.agentKind === anchor.agentKind && sameProvider(anchor, source)
      && (source.agentKind !== ACP_ENGINE_KIND || source.kind === "local" || source.kind === "device"));
  }
  async refresh(signal: AbortSignal): Promise<void> {
    const generation = this.options.ownerGeneration(); await this.options.refresh?.(signal);
    signal.throwIfAborted(); if (generation !== this.options.ownerGeneration()) throw new Error("Provider group owner changed.");
  }
  async pluginModel(member: ProviderGroupMember, modelId: string, signal: AbortSignal): Promise<PluginModelState | undefined> {
    const source = this.sourceForMember(member), generation = this.options.ownerGeneration();
    if (!source?.available || source.agentKind !== ACP_ENGINE_KIND || source.kind === "share" || member.kind !== source.kind
      || source.nativeBackendId !== member.nativeBackendId || source.remoteGroup || source.kind === "device" && !source.remotelyEnabled
      || !source.models.some(model => model.modelId === modelId)) return undefined;
    signal.throwIfAborted(); source.assertCurrent();
    const state = await this.options.readPluginModel?.(member, modelId, signal);
    signal.throwIfAborted(); source.assertCurrent();
    if (generation !== this.options.ownerGeneration()) throw new Error("Provider group owner changed.");
    return state;
  }
  async read(member: ProviderGroupMember, request: ProviderGroupDirectoryRequest, signal: AbortSignal): Promise<ProviderGroupMemberStatus> {
    signal.throwIfAborted(); const generation = this.options.ownerGeneration();
    const source = this.sourceForMember(member);
    const unavailable = (reason: ProviderGroupMemberStatus["reason"], reachable = source?.available ?? false): ProviderGroupMemberStatus => ({
      member, available: false, reachable, quota: { limited: false }, running: 0, ...(reason ? { reason } : {}), assertCurrent: () => { throw new Error("Provider group member is unavailable."); } });
    if (!source || !source.available) return unavailable("offline", false);
    if (source.agentKind === ACP_ENGINE_KIND && ((source.kind !== "local" && source.kind !== "device") || !request.ownTask)) return unavailable("model");
    if (source.agentKind !== request.agentKind || source.kind !== "local" && !source.remotelyEnabled) return unavailable("model");
    if (member.paused && !(member.kind === "local" && request.ownTask)) return unavailable("paused");
    const model = source.models.find(model => model.modelId === request.modelId)
      ?? (request.localAccounts || request.logicalModelId === undefined ? undefined : source.models.find(model => (model.logicalId ?? model.modelId) === request.logicalModelId));
    if (!model) return unavailable("model");
    const account = request.localAccounts ? source.openAiAccount?.(model.modelId) : undefined;
    if (request.localAccounts && (!account || !request.ownTask || source.kind !== "local")) return unavailable("authorization");
    const assertCurrent = (active = signal) => {
      active.throwIfAborted(); if (generation !== this.options.ownerGeneration()) throw new Error("Provider group owner changed.");
      source.assertCurrent();
      if (request.newAssignment && !this.modelEnabled(source, model.modelId)) throw new Error("Provider group model route is disabled.");
      if (account) {
        const current = source.openAiAccount?.(model.modelId);
        if (current?.generation !== account.generation || current.retryAt !== account.retryAt) throw new Error("Local OpenAI credential or cooldown changed.");
      }
      if (source.kind === "share") {
        if (!member.received || !this.options.sharing) throw new Error("Provider share authority is unavailable.");
        this.options.sharing.assertReceived(member.received);
        if (request.recipient) {
          const permission = this.options.sharing.canRelayToRecipient(member.received, request.recipient);
          if (!permission.approved) throw new Error("Provider reshare was not approved."); permission.assertCurrent();
        }
      }
    };
    try { assertCurrent(); } catch { return unavailable("authorization"); }
    if (request.pluginSwitch) {
      if (!request.ownTask || member.paused || model.modelId !== request.modelId) return unavailable("model");
      const state = await this.pluginModel(member, model.modelId, signal).catch(() => undefined);
      assertCurrent();
      if (!state || state.exhausted || state.headroom === undefined || !Number.isFinite(state.headroom)
        || state.headroom <= 0 || state.headroom > 100 || state.urgency !== undefined && !Number.isFinite(state.urgency)) return unavailable("quota");
      return { member, available: true, reachable: true, model, running: this.options.running(source), assertCurrent,
        quota: { limited: false, headroom: state.headroom, minWindowLeft: state.minWindowLeft, urgency: state.urgency, fiveHourTight: state.fiveHourTight } };
    }
    const observed = await this.options.quotas.read(member, model.modelId, signal);
    assertCurrent();
    const quota = account?.retryAt === undefined ? observed : {
      ...observed, limited: true, resetAt: Math.max(account.retryAt, observed.resetAt ?? 0)
    };
    const available = !quota.limited || account?.kind === "subscription";
    return { member, available, reachable: true, model, quota, running: this.options.running(source),
      ...(account && { localAccountKind: account.kind }), ...(!available ? { reason: "quota" as const } : {}), assertCurrent };
  }
  async members(members: readonly ProviderGroupMember[], request: ProviderGroupDirectoryRequest, signal: AbortSignal): Promise<readonly ProviderGroupMemberStatus[]> {
    const complete = new Map<string, ProviderGroupMemberStatus>();
    const all = Promise.all(members.map(async member => {
      const value = await this.read(member, request, signal); complete.set(member.key, value); return value;
    }));
    // Return early only when at least one member can actually accept the turn.
    // If all completed reads say unavailable, slow nodes still get their chance.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([all, new Promise<void>(resolve => { timer = setTimeout(resolve, 3000); timer.unref(); })]);
      if (complete.size !== members.length && [...complete.values()].some(member => member.available && !member.quota.limited)) {
        void all.catch(() => {}); return members.flatMap(member => { const value = complete.get(member.key); return value ? [value] : []; });
      }
      return await all;
    } finally { if (timer) clearTimeout(timer); }
  }
}
/** Identity metadata proves official brands; custom connections match ID or
 * normalized names. Native Backend IDs never decide account equivalence. */
export function sameProvider(a: Pick<ProviderGroupDirectorySource, "providerId" | "providerName" | "brand">, b: Pick<ProviderGroupDirectorySource, "providerId" | "providerName" | "brand">): boolean {
  const brandA = a.brand ?? officialBrand(a.providerId), brandB = b.brand ?? officialBrand(b.providerId);
  if (brandA || brandB) return brandA !== undefined && brandA === brandB;
  return a.providerId === b.providerId || normalize(a.providerName) !== "" && normalize(a.providerName) === normalize(b.providerName);
}
function normalize(value: string): string { return value.trim().replace(/\s+/gu, " ").toLowerCase(); }
function officialBrand(id: string): string | undefined {
  const fixed = ["anthropic", "openai", "xai", "gemini", "xd"], account = /^([a-z0-9_]+(?:-[a-z0-9_]+)*?)-[0-9a-f]{8}$/u.exec(id)?.[1];
  return fixed.includes(id) ? id : account && fixed.includes(account) ? account : undefined;
}
