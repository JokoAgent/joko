import type { ProviderAccountUsageSnapshot, ProviderAccountUsageWindow, SessionDescriptor } from "@joko/core";
import { z } from "zod";
import { ACP_ENGINE_KIND } from "./extension-acp-adapter.js";
import type { EngineProviderInfo } from "./extension-engine-accounts.js";
import type { ProviderAccountBalanceProvider } from "./provider-account-balance.js";
import type { ProviderGroupDirectorySource } from "./provider-group-directory.js";
import { PROVIDER_GROUP_QUOTA_MAX_AGE_MS, selectedModelBucket } from "./provider-group-quota.js";
import type { ProviderGroupRuntime } from "./provider-group-runtime.js";
import { fromGroupAccountUsage } from "./provider-group-wire.js";
import type { ProviderSharingHome } from "./provider-sharing-home.js";
import { isLocalScriptDevice, safeUsageId, type ProviderReadContext } from "./schedule-script-usage.js";
import type { TaskModelGroupSource } from "./task-model-groups.js";

export const inspectProviderArgs = z.strictObject({
  providerId: z.string().min(1).max(256).refine(safeUsageId),
  modelId: z.string().regex(/^[^\s\p{Cc}]{1,256}$/u).optional(),
  agentKind: z.string().min(1).max(256).refine(safeUsageId).optional(),
  sessionId: z.string().regex(/^[A-Za-z0-9_-]{1,256}$/u).optional(),
  device: z.string().regex(/^[A-Za-z0-9._:-]{1,256}$/u).optional()
});
type Query = z.infer<typeof inspectProviderArgs>;
type Topology = "local" | "device" | "shared" | "group";
export interface ProviderInfoServices {
  readonly groups: Pick<ProviderGroupRuntime, "scriptUsage" | "scriptDevices" | "taskMember" | "sources" | "ownerTaskQuota"> & {
    readonly store: Pick<ProviderGroupRuntime["store"], "snapshot">;
    readonly taskModels: Pick<ProviderGroupRuntime["taskModels"], "list" | "binding">;
  };
  readonly home: Pick<ProviderSharingHome, "insights">;
  readonly peekBalance: ProviderAccountBalanceProvider["peek"];
  peekSubscription(backendId: string, providerId: string): ProviderAccountUsageSnapshot | undefined;
  peekEngine(backendId: string, providerId: string, modelId?: string, sessionId?: string): EngineProviderInfo | undefined;
  quotaTask(id: string): SessionDescriptor | undefined;
}

function denied(): never { throw new Error("Provider information unavailable."); }

/** Expand logical slots without previewing a new selection, reserving quota,
 * or advancing the group's rotation. Ambiguous groups have no single plan. */
function groupSlots(groups: ProviderInfoServices["groups"], query: Query) {
  const view = groups.taskModels.list();
  const group = [...(view.config?.groups ?? []), ...view.automaticGroups].find(item => item.groupId === query.providerId);
  if (!group) return;
  const physical: TaskModelGroupSource[] = [];
  for (const candidate of group.candidates) {
    const ref = candidate.source;
    if (candidate.disabled || !ref) continue;
    if (!ref.providerRouteId) physical.push(ref);
    else {
      const row = view.sources.find(item => item.source?.providerRouteId === ref.providerRouteId && item.source?.modelId === ref.modelId);
      for (const member of row?.routeMembers ?? []) if (member.source) physical.push(member.source);
    }
  }
  return { revision: view.config?.revision, physical };
}

function resolve(query: Query, { groups, quotaTask }: ProviderInfoServices, context: ProviderReadContext) {
  context.signal.throwIfAborted(); context.assertCurrent();
  const { providerId, device, modelId } = query;
  const backendId = context.schedule.backendId;
  const sources = groups.sources().filter(row => !query.agentKind || row.agentKind === query.agentKind);
  const task = query.sessionId && quotaTask(query.sessionId);
  if (query.sessionId && !task) return denied();
  const explicitPeer = device && !isLocalScriptDevice(device, groups.scriptUsage.nodeId)
    ? groups.scriptDevices.usageDevice(device, undefined, providerId, context) : undefined;
  let topology: Topology = "local", revision: bigint | undefined;
  let candidates: { source: ProviderGroupDirectorySource; modelId?: string }[] = [];
  const add = (matches: readonly ProviderGroupDirectorySource[], model?: string) => {
    for (const source of matches) {
      if (model && !source.models.some(row => row.modelId === model)) continue;
      if (!candidates.some(row => row.source.key === source.key && row.modelId === model)) candidates.push({ source, modelId: model });
    }
  };
  if (task) {
    const member = groups.taskMember(task.id), binding = groups.taskModels.binding(task.id);
    const route = member ?? task;
    const grouped = providerId === member?.group.providerId || providerId === binding?.groupId || providerId === binding?.effectiveGroupId;
    if (!grouped && providerId !== route.providerId || modelId && modelId !== route.modelId) return denied();
    if (grouped) topology = "group";
    add(sources.filter(row => row.backendId === route.backendId && row.providerId === route.providerId
      && (!member || row.key === member.memberKey && row.nodeId === member.nodeId)), route.modelId);
  } else if (explicitPeer) {
    add(sources.filter(row => row.kind === "device" && row.backendId === explicitPeer.backendId && row.providerId === providerId), modelId);
  } else {
    const direct = sources.filter(row => row.kind === "local" && row.backendId === backendId && row.providerId === providerId);
    const pool = groups.store.snapshot({ backendId, providerId });
    revision = pool.revision;
    if (pool.config) {
      topology = "group";
      for (const member of pool.config.members) if (!member.paused) add(sources.filter(row => row.key === member.key
        && row.backendId === member.backendId && row.providerId === member.providerId && row.available), modelId);
    } else if (direct.length) add(direct, modelId);
    else {
      const slots = groupSlots(groups, query);
      if (!slots) return denied();
      topology = "group"; revision = slots.revision;
      for (const ref of slots.physical) if (!modelId || modelId === providerId || modelId === ref.modelId)
        add(sources.filter(row => row.key === ref.sourceKey && row.backendId === ref.backendId && row.providerId === ref.providerId
          && row.available), ref.modelId);
    }
  }
  if (candidates.length !== 1) {
    if (topology !== "group" || task) return denied();
    return { topology, connected: candidates.length > 0 };
  }
  const { source, modelId: selected } = candidates[0]!;
  if (explicitPeer && explicitPeer.backendId !== source.backendId || device && !explicitPeer && source.kind !== "local") return denied();
  if (topology !== "group") topology = source.kind === "share" ? "shared" : source.kind;
  if (!source.available || source.kind !== "local" && !source.remotelyEnabled) return { topology, connected: false };
  source.assertCurrent();
  const peer = source.kind === "device" ? groups.scriptDevices.usageDevice(device, source.backendId, source.providerId, context) : undefined;
  const key = JSON.stringify([revision?.toString(), topology, selected, source.key, source.nodeId, source.backendId, source.providerId,
    source.controllerDeviceId, source.nativeBackendInstanceGeneration, source.subscriptionSourceKey, source.received, source.accessKind,
    source.kind, source.remoteGroup,
    peer?.deviceId, task && [task.createdAt, task.binding, task.targetId, task.providerId, task.modelId]]);
  return { topology, connected: true, source, selected, peer, key };
}

const plans = new Map([
  ["free", "Free"], ["go", "Go"], ["plus", "Plus"], ["pro", "Pro"], ["pro_lite", "Pro Lite"], ["prolite", "Pro Lite"],
  ["max", "Max"], ["max_5x", "Max 5×"], ["max_20x", "Max 20×"], ["team", "Team"], ["business", "Business"],
  ["enterprise", "Enterprise"], ["edu", "Edu"], ["basic", "Basic"], ["student", "Student"], ["pro_plus", "Pro Plus"],
  ["pro+", "Pro Plus"], ["personal", "Personal"], ["lite", "Lite"], ["standard", "Standard"], ["premium", "Premium"],
  ["self_serve_business_usage_based", "Self Serve Business Usage Based"], ["enterprise_cbp_usage_based", "Enterprise CBP Usage Based"]
]);

function planOf(name: string | undefined, agentKind: string) {
  const key = name?.trim().toLowerCase().replace(/[- ]/gu, "_").replace("×", "x");
  if (!key || !plans.has(key)) return null;
  return { label: plans.get(key), type: key.startsWith("max_") ? "max" : key === "pro_lite" ? "prolite" : key,
    tier: key.startsWith("max_") || agentKind === "claude-code" ? key : null };
}

interface MonetaryBalance { readonly currency: string; readonly amount: string }

function usageView(snapshot: ProviderAccountUsageSnapshot | undefined, model: string | undefined, now: number,
  amounts?: readonly MonetaryBalance[], expired = false, engineWindows?: EngineProviderInfo["windows"]) {
  const bucket = model ? selectedModelBucket(snapshot?.buckets, model, now) : undefined;
  const account = bucket ?? snapshot;
  const credits = account?.credits ?? snapshot?.credits;
  const updatedAt = snapshot?.observedAt && Number.isSafeInteger(snapshot.observedAt) && snapshot.observedAt > 0 ? snapshot.observedAt : null;
  const windows: { id: string; updatedAt: number | null; label: null; windowMinutes: number; usedPercent: number;
    remainingPercent: number; resetsAt: number | null; scoped?: boolean }[] = [];
  const append = (kind: string, value?: ProviderAccountUsageWindow) => {
    if (!value || !Number.isFinite(value.usedPercent) || !value.windowMinutes || !Number.isFinite(value.windowMinutes) || value.windowMinutes <= 0) return;
    const usedPercent = Math.min(100, Math.max(0, value.usedPercent));
    const id = kind === "scoped" ? kind : value.windowMinutes === 300 ? "five_hour" : value.windowMinutes === 10080 ? "seven_day" : kind;
    const count = windows.filter(row => row.id === id || row.id.startsWith(id + ":")).length;
    windows.push({ id: count ? id + ":" + (count + 1) : id, label: null, usedPercent, remainingPercent: 100 - usedPercent,
      windowMinutes: value.windowMinutes, updatedAt, resetsAt: value.resetAt && Number.isSafeInteger(value.resetAt) && value.resetAt > 0 ? value.resetAt : null,
      ...(kind === "scoped" ? { scoped: true } : {}),
      ...(value.capacity && { capacity: { status: value.capacity.status, fullUsd: value.capacity.fullUsd ?? null,
        remainingUsd: value.capacity.remainingUsd ?? null, observedDeltaPercent: value.capacity.observedDeltaPercent,
        requiredDeltaPercent: value.capacity.requiredDeltaPercent } }) });
  };
  append("primary", account?.primaryWindow); append("secondary", account?.secondaryWindow);
  for (const row of snapshot?.modelWindows ?? []) if (!model || row.modelId === model) append("scoped", row.window);
  for (const row of engineWindows ?? []) append(row.scoped ? "scoped" : "session", row);
  windows.sort((a, b) => Number(!!a.scoped) - Number(!!b.scoped) || a.windowMinutes - b.windowMinutes);
  const balance = credits?.balance;
  const balances = (amounts ?? []).flatMap(({ currency, amount }) => {
    if (!/^[a-z]{3}$/iu.test(currency)) return [];
    const remaining = /^\d+(?:\.\d+)?$/u.test(amount) && Number.isFinite(Number(amount)) ? Number(amount) : null;
    return [{ currency, remaining, total: null, resetsAt: null }];
  });
  if (balance && /^\d+(?:\.\d+)?$/u.test(balance) && Number.isFinite(Number(balance)))
    balances.push({ currency: "credits", remaining: Number(balance), total: null, resetsAt: null });
  const stale = expired || updatedAt === null || updatedAt > now || now - updatedAt >= PROVIDER_GROUP_QUOTA_MAX_AGE_MS ||
    windows.some(item => item.resetsAt !== null && item.resetsAt <= now);
  return { updatedAt, windows, ...(balances.length ? { balances } : {}), status: credits?.unlimited ? "unlimited"
    : !windows.length && !balances.length ? "unavailable" : stale ? "stale" : "available" };
}

export async function inspectExtensionProvider(query: Query, services: ProviderInfoServices, context: ProviderReadContext) {
  const { groups, home } = services;
  const route = resolve(query, services, context);
  const identity = { ok: true, providerId: query.providerId, topology: route.topology, connected: route.connected };
  const source = route.source;
  if (!source) return { ...identity, at: new Date().toISOString(), accessKind: "unknown", billingMode: "unknown", plan: null, quota: null };
  const engine = source.kind === "local" ? services.peekEngine(source.backendId, source.providerId, route.selected, query.sessionId) : undefined;
  let engineWindows = engine?.windows;
  let snapshot: ProviderAccountUsageSnapshot | undefined, unlimited = false;
  let amounts: readonly MonetaryBalance[] | undefined, expired = false;
  if (source.kind === "share") {
    if (!source.received) return denied();
    const view = source.remoteGroup ? undefined : await home.insights(source.received.joinId, false, {
      deviceId: context.controllerDeviceId ?? groups.scriptUsage.nodeId, signal: context.signal, assertCurrent: context.assertCurrent
    }, { singleAccountOnly: true, cachedQuotaOnly: true,
      ...(source.agentKind === ACP_ENGINE_KIND && route.selected && { quotaModelId: route.selected }) });
    if (view?.visibility?.quota && view.quotaStatus === "ready" && !view.quotaPartial && view.accounts.length === 1) {
      const account = view.accounts[0]!;
      unlimited = account.state === "unlimited";
      if (account.state === "ready" && account.usage) {
        const usage = fromGroupAccountUsage(account.usage, { includeBuckets: true });
        if (usage) {
          const { balance, currencyCode } = account.usage.credits ?? {};
          if (currencyCode && balance) amounts = [{ currency: currencyCode, amount: balance }];
          const credits = currencyCode ? undefined : { balance, observedAt: usage.observedAt };
          if (source.agentKind === ACP_ENGINE_KIND) {
            snapshot = { observedAt: usage.observedAt, providerId: usage.providerId, credits };
            // The issuer filtered by the authorized model and withheld all
            // model lists. Its first two buckets also appear in the summary.
            engineWindows = account.usage.buckets.flatMap((bucket, index) => {
              const window = usage.buckets?.[index]?.primaryWindow;
              return window ? [{ ...window, scoped: bucket.scoped === true }] : [];
            });
          } else snapshot = { ...usage, credits };
        }
      }
    }
  } else if (route.peer) {
    const account = await groups.scriptDevices.usageAccount(route.peer.deviceId, source.providerId, context);
    if (account && !account.unavailable && account.providerId === source.providerId) snapshot = {
      providerId: source.providerId, observedAt: account.updatedAt ?? 0, planType: account.planType,
      primaryWindow: account.primaryWindow, secondaryWindow: account.secondaryWindow,
      modelWindows: account.modelWindows.flatMap(row => row.window ? [{ modelId: row.modelId, displayName: "", window: row.window }] : [])
    };
  } else if (engine) {
    snapshot = { providerId: source.providerId, observedAt: engine.observedAt ?? 0, planType: engine.plan };
    amounts = engine.balances;
    expired = !!engine.stale;
  } else if (source.kind === "local" && (source.accessKind === "apiKey" || source.accessKind === "customEndpoint")) {
    const cached = services.peekBalance(source.backendId, source.providerId);
    if (cached) {
      expired = cached.stale;
      const { observedAt, snapshot: account } = cached;
      snapshot = { providerId: source.providerId, observedAt };
      if (account.kind === "deepseek") amounts = account.balances.map(row => ({ currency: row.currency, amount: row.totalBalance }));
      else if (!account.noPlan) snapshot = { ...snapshot,
        primaryWindow: account.fiveHour && { ...account.fiveHour, windowMinutes: 300 },
        secondaryWindow: account.weekly && { ...account.weekly, windowMinutes: 10_080 } };
    }
  } else {
    snapshot = services.peekSubscription(source.backendId, source.providerId);
    if (snapshot && snapshot.providerId !== source.providerId) return denied();
  }
  source.assertCurrent();
  if (resolve(query, services, context).key !== route.key) return denied();
  const now = Date.now(), quota = usageView(snapshot, route.selected, now, amounts, expired, engineWindows);
  const shared = source.kind === "share";
  const accessKind = shared ? quota.balances ? "managed" : quota.windows.length ? "subscription" : "unknown"
    : engine ? engine.plan ? "subscription" : "unknown"
    : source.accessKind === "subscription" ? "subscription" : source.accessKind === "managed" ? "managed"
    : source.accessKind === "apiKey" || source.accessKind === "customEndpoint" ? "api" : "unknown";
  const billingMode = engine ? engine.reportsUsage || engine.observedAt ? "quota" : "unknown"
    : shared || accessKind === "managed" ? "quota" : accessKind === "subscription" ? "subscription"
    : accessKind === "api" ? "metered" : quota.status === "unavailable" ? "unknown" : "quota";
  return { ...identity, at: new Date(now).toISOString(), accessKind, billingMode,
    plan: shared ? null : planOf(snapshot?.planType, source.agentKind),
    quota: unlimited ? { ...quota, status: "unlimited" } : quota.status !== "unavailable" || billingMode === "subscription" || billingMode === "quota" ? quota : null };
}
