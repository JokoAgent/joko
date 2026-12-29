import { create } from "@bufbuild/protobuf";
import { ProviderSharingQuotaAccountSchema, type ProviderSharingQuotaAccount } from "@joko/contracts";
import type { ExtensionEngineAccountPool } from "./extension-engine-accounts.js";
import { engineWindowApplies, labelHasModelScope } from "./extension-engine-account-routing.js";
import { toProtoTimestamp } from "./proto-mapper.js";

/** Project only numeric quota and the declared window label for an opted-in recipient. */
export async function readSharedEngineQuota(pool: ExtensionEngineAccountPool | undefined, providerId: string, signal: AbortSignal,
  options?: { readonly cachedOnly: boolean; readonly modelId?: string }): Promise<ProviderSharingQuotaAccount[]> {
  const unavailable = () => create(ProviderSharingQuotaAccountSchema, { state: "unavailable" });
  if (!pool?.options.declaration.reportsUsage) return [create(ProviderSharingQuotaAccountSchema, { state: "unsupported" })];
  const accounts = await pool.shareableQuotas(providerId, signal, options);
  if (!accounts.length) return [unavailable()];
  const now = Date.now();
  return accounts.map(quota => {
    if (!quota) return unavailable();
    const observedAt = toProtoTimestamp(quota.updatedAt);
    const buckets = (quota.windows ?? []).filter(window => (window.resetsAt === undefined || window.resetsAt > now) &&
      (!options?.cachedOnly || engineWindowApplies(window, options.modelId))).map((window, index) => ({
      id: `window-${index + 1}`, displayName: window.label, scoped: window.models !== undefined || labelHasModelScope(window.label),
      primaryWindow: { usedPercent: 100 - window.remainingPercent,
        windowMinutes: window.windowMinutes, resetAt: window.resetsAt === undefined ? undefined : toProtoTimestamp(window.resetsAt) }
    }));
    const balance = quota.balances?.find(row => row.currency === "USD" || row.currency === "CNY");
    if (!buckets.length && !balance) return unavailable();
    return create(ProviderSharingQuotaAccountSchema, { state: "ready", usage: { providerId: "shared-provider", observedAt, buckets,
      primaryWindow: buckets[0]?.primaryWindow, secondaryWindow: buckets[1]?.primaryWindow,
      credits: balance ? { balance: balance.amount, currencyCode: balance.currency, observedAt } : undefined } });
  });
}
