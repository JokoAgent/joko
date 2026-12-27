import { createHash } from "node:crypto";
import type { OperationalStore } from "./operational-store.js";
import type { UsageLedgerDailyRecord, UsageTokenTotals } from "./types.js";
import { usageLocalDay } from "./provider-group-usage-store.js";
import { StoreError } from "./errors.js";

const SCOPE = "usage.local-split.v1";
function rowKey(row: UsageLedgerDailyRecord): string {
  return createHash("sha256").update(JSON.stringify([row.ownerId, row.sessionId, row.generation, row.backendId,
    row.providerId, row.modelId, row.day, row.currencyCode])).digest("hex");
}

export function ownerUsageTokens(row: Omit<UsageTokenTotals, "totalTokens">): number {
  const values = [row.inputTokens, row.outputTokens, row.cacheReadTokens, row.cacheWriteTokens];
  const sum = values.reduce((n, value) => n + value, 0);
  if (!Number.isSafeInteger(sum) || values.some(value => !Number.isSafeInteger(value) || value < 0)) {
    throw new StoreError("Invalid Provider token counters.");
  }
  return sum;
}

function localParts(store: OperationalStore, row: UsageLedgerDailyRecord): Record<string, number> | undefined {
  const first = usageLocalDay(row.firstMeasuredAt), last = usageLocalDay(row.lastMeasuredAt);
  const total = ownerUsageTokens(row);
  if (first === last) return { [first]: total };
  const split = store.findSetting<Record<string, number>>("service", SCOPE, rowKey(row))?.value;
  if (!split || typeof split !== "object" || Array.isArray(split)
    || Object.entries(split).some(([day, value]) => !/^\d{4}-\d{2}-\d{2}$/u.test(day)
      || day < first || day > last || !Number.isSafeInteger(value) || value < 0)
    || Object.values(split).reduce((sum, n) => sum + n, 0) !== total) return undefined;
  return split;
}

/** The main ledger stays in UTC. Only a bucket spanning local midnight needs
 * a breakdown. Record it in the same transaction before adding this delta. */
export function retainLocalUsageSplit(store: OperationalStore, prior: UsageLedgerDailyRecord, at: number, delta: UsageTokenTotals): void {
  const day = usageLocalDay(at);
  if (usageLocalDay(prior.firstMeasuredAt) === day && usageLocalDay(prior.lastMeasuredAt) === day) return;
  const split = localParts(store, prior);
  if (!split) return; // A legacy mixed bucket cannot be reconstructed.
  store.setSetting("service", SCOPE, rowKey(prior), { ...split, [day]: (split[day] ?? 0) + ownerUsageTokens(delta) });
}

export function localProviderOwnerTokens(store: OperationalStore, account: { ownerId: string; backendId: string; providerId: string },
  start: string, end: string): number {
  const utc = (day: string, offset: number) => new Date(Date.parse(day + "T00:00:00Z") + offset * 86_400_000).toISOString().slice(0, 10);
  let tokens = 0;
  for (const row of store.listUsageLedger({ ...account, fromDay: utc(start, -1), throughDay: utc(end, 1) })) {
    const first = usageLocalDay(row.firstMeasuredAt), last = usageLocalDay(row.lastMeasuredAt);
    if (last < start || first > end) continue;
    if (first >= start && last <= end) tokens += ownerUsageTokens(row);
    else {
      const split = localParts(store, row);
      if (!split) throw new StoreError("The Provider usage at local midnight is unavailable.");
      for (const [day, value] of Object.entries(split)) if (day >= start && day <= end) tokens += value;
    }
  }
  if (!Number.isSafeInteger(tokens)) throw new StoreError("Invalid Provider token total.");
  return tokens;
}
