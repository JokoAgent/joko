import { redactSecrets, type ProviderAccountUsageSnapshot, type ProviderAccountUsageWindow } from "@joko/core";
import type { OperationalStore, ProviderGroupSnapshot, ProviderGroupUsageRow } from "@joko/store";

import type { ProviderGroupDirectorySource } from "./provider-group-directory.js";

export interface ProviderReadContext {
  readonly schedule: { readonly backendId: string };
  readonly signal: AbortSignal;
  /** Present only on the owning computer for an authorized Device read. */
  readonly providers?: ReadonlySet<string>;
  assertCurrent(): void;
}

type Source = Pick<ProviderGroupDirectorySource, "key" | "kind" | "nodeId" | "backendId" | "providerId" |
  "accessKind" | "available" | "subscriptionSourceKey" | "assertCurrent">;

export interface ScheduleUsagePorts {
  readonly nodeId: string;
  readonly store: Pick<OperationalStore, "listUsageLedger">;
  ownerGeneration(): string;
  sources(): readonly Source[];
  group(backendId: string, providerId: string): ProviderGroupSnapshot;
  history(backendId: string, providerId: string): readonly ProviderGroupUsageRow[];
  readAccountUsage(backendId: string, providerId: string, signal: AbortSignal): Promise<ProviderAccountUsageSnapshot | undefined>;
}

export const usageMethods = [
  { method: "usage.get_subscription_usage", capability: "usage.read", params: "{providerId?,device?}",
    description: "Read local subscription plans and quota windows for this Backend, without account identities." },
  { method: "usage.get_provider_usage_history", capability: "usage.read", params: "{providerId,device?}",
    description: "Read local usage records. Missing measurements are unknown." },
  { method: "usage.get_provider_group", capability: "usage.read", params: "{providerId,device?}",
    description: "Read local group policy and local members' known quotas without contacting other devices." }
] as const;

export function isLocalScriptDevice(device: unknown, nodeId: string): boolean {
  return device === undefined || device === "local" || (nodeId.length > 0 && device === nodeId);
}

export function safeUsageId(value: string): boolean {
  return /^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,255}$/u.test(value) && redactSecrets(value) === value;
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
      const currentSources = local();
      for (const source of observed) {
        source.assertCurrent();
        const current = currentSources.find(candidate => candidate.key === source.key && candidate.providerId === source.providerId);
        if (!current?.available || current.subscriptionSourceKey !== source.subscriptionSourceKey ||
          current.accessKind !== source.accessKind) throw new Error("Usage source changed.");
      }
    };
    const read = async (source: Source) => {
      guard();
      if (!source.available) return { providerId: source.providerId, unavailable: true };
      source.assertCurrent();
      let snapshot: ProviderAccountUsageSnapshot | undefined;
      try { snapshot = await this.ports.readAccountUsage(backendId, source.providerId, context.signal); }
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
      for (const member of group.config?.members ?? []) {
        if (member.kind !== "local" || member.nodeId !== this.ports.nodeId || member.backendId !== backendId ||
          !safeUsageId(member.providerId) || !allowed(member.providerId)) continue;
        const source = sources.find(item => item.key === member.key && item.providerId === member.providerId);
        const account = source ? await read(source) : { providerId: member.providerId, unavailable: true };
        members.push({ ...account, paused: member.paused, capacity: member.capacity, weight: member.weight,
          unlimitedCapacity: member.unlimitedCapacity === true });
      }
      verify();
      if (this.ports.group(backendId, providerId).revision !== group.revision) throw new Error("Provider group changed.");
      return { scope: "local", providerId, members, config: group.config ? {
        strategy: group.config.strategy, autoSwitch: group.config.autoSwitch, memberCount: context.providers ? members.length : group.config.members.length
      } : null };
    }
    const rows = group.config
      ? this.ports.history(backendId, providerId).filter(row => row.nodeId === this.ports.nodeId && row.backendId === backendId && allowed(row.providerId))
      : this.ports.store.listUsageLedger({ ownerId: this.ports.nodeId, backendId, providerId });
    const history = rows.map(row => ({
      day: row.day, ...(safeUsageId(row.modelId) ? { modelId: row.modelId } : {}),
      inputTokens: row.inputTokens, outputTokens: row.outputTokens, cacheReadTokens: row.cacheReadTokens,
      cacheWriteTokens: row.cacheWriteTokens, totalTokens: row.totalTokens,
      costMicros: row.costMicros, currencyCode: row.currencyCode, costComplete: row.costComplete, estimated: row.estimated,
      ...("turns" in row ? { turns: row.turns, tokensComplete: row.tokensComplete, lastAt: row.lastAt }
        : { firstAt: row.firstMeasuredAt, lastAt: row.lastMeasuredAt })
    })).sort((a, b) => a.day.localeCompare(b.day) || a.lastAt - b.lastAt);
    guard();
    // An earliest measurement does not establish complete historical coverage.
    return { scope: "local", providerId, coverageStart: null, history };
  }
}
