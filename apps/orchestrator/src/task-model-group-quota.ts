import { create } from "@bufbuild/protobuf";
import { ProviderQuotaWeightSchema, type ProviderQuotaWeight, type QuotaCapacity,
  type SubscriptionQuotaAccount, type SubscriptionQuotaWindow } from "@joko/contracts";
import type { ProviderAccountUsageSnapshot, ProviderAccountUsageWindow } from "@joko/core";
import { validSubscriptionFingerprint } from "./paired-subscription-catalog.js";
import type { ProviderGroupDirectorySource } from "./provider-group-directory.js";
import { selectedModelBucket, subscriptionModelFamily } from "./provider-group-quota.js";
import { ACP_ENGINE_KIND } from "./extension-acp-adapter.js";

export interface TaskQuotaObservation {
  readonly usage: ProviderAccountUsageSnapshot;
  readonly weights?: readonly ProviderQuotaWeight[];
}

export function quotaSubscription(source: ProviderGroupDirectorySource): boolean {
  return source.available && (source.kind === "local" || source.kind === "device" && source.remotelyEnabled)
    && !source.remoteGroup && !source.received && source.agentKind !== ACP_ENGINE_KIND
    && (source.accessKind === "subscription" || source.accessKind === "oauth");
}

function measured(value?: QuotaCapacity): QuotaCapacity | undefined {
  if (!value) return;
  const { fullTokens, fullWeightedTokens, fullUsd } = value;
  if (fullUsd === undefined && fullWeightedTokens === undefined ||
    [fullTokens, fullWeightedTokens, fullUsd].some(n => n !== undefined && (!Number.isFinite(n) || n <= 0 || n > Number.MAX_SAFE_INTEGER))) return;
  return { fullTokens, fullWeightedTokens, fullUsd };
}

/** A same-owner peer needs only full-window magnitudes. Source observations stay local. */
export function quotaWeights(usage: ProviderAccountUsageSnapshot) {
  const values: ProviderQuotaWeight[] = [];
  const append = (window: ProviderAccountUsageWindow | undefined, secondary: boolean, bucketId?: string, modelId?: string) => {
    const amounts = window?.capacity?.status === "ready" && measured(window.capacity);
    if (amounts) values.push(create(ProviderQuotaWeightSchema, { bucketId, modelId, secondary, ...amounts }));
  };
  append(usage.primaryWindow, false);
  append(usage.secondaryWindow, true);
  for (const bucket of usage.buckets ?? []) if (bucket.id) {
    append(bucket.primaryWindow, false, bucket.id);
    append(bucket.secondaryWindow, true, bucket.id);
  }
  for (const row of usage.modelWindows ?? []) if (row.modelId) append(row.window, false, undefined, row.modelId);
  return values;
}

export function taskQuotaAccount(source: ProviderGroupDirectorySource, modelId: string, observation: TaskQuotaObservation,
  now: number): SubscriptionQuotaAccount | undefined {
  const { usage, weights } = observation;
  if (!quotaSubscription(source) || source.providerId !== usage.providerId || (usage.buckets?.length ?? 0) > 256
    || (usage.modelWindows?.length ?? 0) > 256 || (weights?.length ?? 0) > 770) return;
  const bucket = selectedModelBucket(usage.buckets, modelId, now);
  if (usage.buckets?.length && (!bucket || usage.buckets.filter(item => item.id === bucket.id).length !== 1)) return;
  const current = bucket ?? usage;
  const windows: SubscriptionQuotaWindow[] = [];
  const collect = (window: ProviderAccountUsageWindow | undefined, secondary: boolean, bucketId?: string, modelId?: string) => {
    if (!window) return;
    const matches = weights?.filter(row => row.bucketId === bucketId && row.modelId === modelId && row.secondary === secondary);
    const capacity = source.kind === "local" ? window.capacity?.status === "ready" ? measured(window.capacity) : undefined
      : matches?.length === 1 ? measured(matches[0]) : undefined;
    windows.push({ usedPercent: window.usedPercent, windowMinutes: window.windowMinutes, resetAt: window.resetAt, measured: capacity });
  };
  collect(current.primaryWindow, false, bucket?.id);
  collect(current.secondaryWindow, true, bucket?.id);
  const family = subscriptionModelFamily(modelId);
  const exact = usage.modelWindows?.filter(item => item.modelId === modelId);
  const scopes = exact?.length ? exact : family ? usage.modelWindows?.filter(item =>
    subscriptionModelFamily(item.modelId) === family || !item.modelId && item.displayName.toLowerCase().includes(family)) : undefined;
  if (scopes && scopes.length > 1) return;
  const scope = scopes?.[0];
  if (scope && !scope.modelId) windows.push({ usedPercent: scope.window.usedPercent, windowMinutes: scope.window.windowMinutes, resetAt: scope.window.resetAt });
  else if (scope) collect(scope.window, false, undefined, scope.modelId);
  // A positive quota observation cannot override an explicit active block.
  if (current.limitReached && !windows.some(row => row.usedPercent === 100 && (row.resetAt === undefined || row.resetAt > now))) return;
  const proof = source.subscriptionSourceKey;
  const identity = proof && validSubscriptionFingerprint(proof) ? "account:" + proof : "route:" + source.key;
  return { identity, family: source.brand ?? source.agentKind, scope: JSON.stringify([bucket?.id, scope?.modelId ?? scope?.displayName]),
    plan: bucket?.planType ?? usage.planType, observedAt: usage.observedAt, windows };
}
