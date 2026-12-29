import { redactSecrets, type ProviderAccountUsageSnapshot, type ProviderAccountUsageWindow } from "@joko/core";
import type { ProviderGroupCooling, ProviderGroupMember, ProviderGroupSnapshot } from "@joko/store";

import type { ProviderGroupDirectorySource } from "./provider-group-directory.js";
import { providerUsageHistory, safeUsageId, type ProviderHistorySources } from "./provider-usage-history.js";
export { safeUsageId } from "./provider-usage-history.js";

export interface ProviderReadContext {
  readonly schedule: { readonly backendId: string };
  readonly signal: AbortSignal;
  /** Present only on the owning computer for an authorized Device read. */
  readonly providers?: ReadonlySet<string>;
  readonly includePartyIds?: boolean;
  readonly cachedQuotaOnly?: boolean;
  readonly controllerDeviceId?: string;
  assertCurrent(): void;
}

type Source = Pick<ProviderGroupDirectorySource, "key" | "kind" | "nodeId" | "backendId" | "providerId" |
  "accessKind" | "available" | "subscriptionSourceKey" | "assertCurrent">;

export interface ScheduleUsagePorts {
  readonly nodeId: string;
  ownerGeneration(): string;
  sources(): readonly Source[];
  group(backendId: string, providerId: string): ProviderGroupSnapshot;
  groupState(group: ProviderGroupSnapshot, member: ProviderGroupMember): {
    running: number; cooling: readonly ProviderGroupCooling[]; quota?: ProviderAccountUsageSnapshot;
  };
  history(group: ProviderGroupSnapshot, allowed: (providerId: string) => boolean): ProviderHistorySources;
  readAccountUsage(backendId: string, providerId: string, signal: AbortSignal): Promise<ProviderAccountUsageSnapshot | undefined>;
  peekAccountUsage?(backendId: string, providerId: string): ProviderAccountUsageSnapshot | undefined;
}

export const usageMethods = [
  { method: "usage.get_subscription_usage", capability: "usage.read", params: "{providerId?,device?}",
    description: "Read local subscription plans and quota windows for this Backend, without account identities." },
  { method: "usage.get_provider_usage_history", capability: "usage.read", params: "{providerId,device?}",
    description: "Read daily owner, relay and current share member usage. Identities require settings.read. When trimmed, coverageStart may be partial." },
  { method: "usage.get_provider_group", capability: "usage.read", params: "{providerId,device?}",
    description: "Read group settings, running counts, cooldowns and known account windows without refreshing. Missing quota is unknown." }
] as const;

export function isLocalScriptDevice(device: unknown, nodeId: string): boolean {
  return device === undefined || device === "local" || (nodeId.length > 0 && device === nodeId);
}

function quotaWindow(value: ProviderAccountUsageWindow | undefined) {
  if (!value || !Number.isFinite(value.usedPercent) || value.usedPercent < 0) return undefined;
  return { usedPercent: value.usedPercent,
    ...(Number.isSafeInteger(value.windowMinutes) ? { windowMinutes: value.windowMinutes } : {}),
    ...(Number.isSafeInteger(value.resetAt) ? { resetAt: value.resetAt } : {}) };
}

function accountUsage(value: ProviderAccountUsageSnapshot) {
  const planType = value.planType && /^[a-z][a-z0-9_-]{0,47}$/iu.test(value.planType) &&
    redactSecrets(value.planType) === value.planType ? value.planType : undefined;
  return {
    ...(planType ? { planType } : {}),
    ...(typeof value.limitReached === "boolean" ? { limitReached: value.limitReached } : {}),
    ...(Number.isSafeInteger(value.observedAt) ? { updatedAt: value.observedAt } : {}),
    primaryWindow: quotaWindow(value.primaryWindow), secondaryWindow: quotaWindow(value.secondaryWindow),
    modelWindows: value.modelWindows?.flatMap(row => {
      const window = quotaWindow(row.window);
      return row.modelId && safeUsageId(row.modelId) && window ? [{ modelId: row.modelId, window }] : [];
    })
  };
}

/** Local-only views. The Backend's existing quota reader owns account selection and refresh. */
export class ScheduleScriptUsage {
  constructor(private readonly ports: ScheduleUsagePorts) {}

  get nodeId(): string { return this.ports.nodeId; }

  async read(method: typeof usageMethods[number]["method"], providerId: string | undefined, context: ProviderReadContext) {
    const { backendId } = context.schedule;
    const generation = this.ports.ownerGeneration();
    const guard = () => {
      context.signal.throwIfAborted();
      context.assertCurrent();
      if (this.ports.ownerGeneration() !== generation) throw new Error("Usage authority changed.");
    };
    const allowed = (id: string) => !context.providers || context.providers.has(id);
    if (providerId && !allowed(providerId)) throw new Error("Provider unavailable.");
    const local = () => this.ports.sources().filter(source => allowed(source.providerId) && source.kind === "local" && source.nodeId === this.ports.nodeId &&
      source.backendId === backendId && safeUsageId(source.providerId));
    guard();
    const sources = local();
    const observed: Source[] = [];
    const verify = () => {
      guard();
      const currentSources = this.ports.sources();
      for (const source of observed) {
        source.assertCurrent();
        const current = currentSources.find(candidate => candidate.key === source.key && candidate.providerId === source.providerId &&
          candidate.kind === source.kind && candidate.nodeId === source.nodeId && candidate.backendId === source.backendId);
        if (!current?.available || current.subscriptionSourceKey !== source.subscriptionSourceKey ||
          current.accessKind !== source.accessKind) throw new Error("Usage source changed.");
      }
    };
    const read = async (source: Source) => {
      guard();
      if (!source.available) return { providerId: source.providerId, unavailable: true };
      source.assertCurrent();
      let snapshot: ProviderAccountUsageSnapshot | undefined;
      try {
        snapshot = context.cachedQuotaOnly ? this.ports.peekAccountUsage?.(backendId, source.providerId)
          : await this.ports.readAccountUsage(backendId, source.providerId, context.signal);
      }
      catch { /* An account error may contain private credentials or paths. */ }
      observed.push(source);
      verify();
      if (snapshot?.providerId !== source.providerId) return { providerId: source.providerId, unavailable: true };
      return { providerId: source.providerId, unavailable: false, ...accountUsage(snapshot) };
    };
    if (method === "usage.get_subscription_usage") {
      const accounts = [];
      for (const source of sources) {
        if (source.accessKind === "subscription" && (!providerId || providerId === source.providerId)) accounts.push(await read(source));
      }
      verify();
      return { scope: "local", accounts };
    }
    if (!providerId) throw new Error("A Provider is required.");
    const group = this.ports.group(backendId, providerId);
    if (group.ownerNodeId && group.ownerNodeId !== this.ports.nodeId ||
      !group.config && !sources.some(source => source.providerId === providerId)) throw new Error("Local Provider unavailable.");
    if (method === "usage.get_provider_group") {
      const members = [];
      const directory = this.ports.sources();
      for (const member of group.config?.members ?? []) {
        const local = member.kind === "local";
        // A paired read terminates at the selected computer; it cannot gain
        // visibility of a third computer's Provider or a received share.
        if (context.providers && !local || local && (member.nodeId !== this.ports.nodeId || member.backendId !== backendId ||
          !safeUsageId(member.providerId) || !allowed(member.providerId))) continue;
        const source = directory.find(item => item.key === member.key && item.providerId === member.providerId &&
          item.kind === member.kind && item.nodeId === member.nodeId && item.backendId === member.backendId);
        if (source?.available) { source.assertCurrent(); observed.push(source); }
        const state = this.ports.groupState(group, member);
        const snapshot = source?.available && local ? state.quota : undefined;
        const quota = snapshot?.providerId === member.providerId
          ? { providerId: member.providerId, unavailable: false, ...accountUsage(snapshot) } : undefined;
        const cooling = state.cooling.filter(row => row.memberKey === member.key).map(({ cause, until, modelId }) =>
          ({ cause, until, ...(local && modelId && safeUsageId(modelId) ? { modelId } : {}) }));
        members.push({ kind: member.kind, ...(local ? { providerId: member.providerId } : {}), unavailable: !source?.available,
          paused: member.paused, ...(member.capacity === null ? {} : { capacity: member.capacity }), weight: member.weight,
          running: state.running, cooling, ...(quota ? { quota } : {}) });
      }
      verify();
      if (this.ports.group(backendId, providerId).revision !== group.revision) throw new Error("Provider group changed.");
      return { scope: "local", providerId, members, config: group.config ? {
        strategy: group.config.strategy, autoSwitch: group.config.autoSwitch, memberCount: context.providers ? members.length : group.config.members.length
      } : null };
    }
    const history = providerUsageHistory(providerId, this.ports.history(group, allowed), context.includePartyIds === true, Date.now());
    verify();
    if (this.ports.group(backendId, providerId).revision !== group.revision) throw new Error("Provider group changed.");
    return { scope: "local", ...history };
  }
}
