import type { ProviderScriptUsageRow } from "@joko/contracts";
import { redactSecrets } from "@joko/core";
import { ProviderGroupUsageStore, usageLocalDay, type OperationalStore, type ProviderGroupKey, type ProviderGroupSnapshot, type ProviderGroupUsageRow } from "@joko/store";
import type { ProviderSharingRecipient } from "./provider-sharing-ports.js";

type UsageRow = ProviderGroupUsageRow | ReturnType<OperationalStore["listUsageLedger"]>[number];

export interface ProviderHistorySources {
  readonly self: readonly UsageRow[];
  readonly relays: readonly ProviderGroupUsageRow[];
  readonly direct: readonly ProviderGroupUsageRow[];
  readonly grouped: readonly ProviderGroupUsageRow[];
  readonly recipients: readonly Pick<ProviderSharingRecipient, "shareId" | "memberId">[];
}

export function ownerUsageHistorySources(store: OperationalStore, nodeId: string, groups: ProviderGroupUsageStore,
  recipients?: (group: ProviderGroupKey) => readonly ProviderSharingRecipient[]) {
  const owner = new ProviderGroupUsageStore(store, "provider-owner:" + nodeId);
  const direct = new ProviderGroupUsageStore(store, "provider-sharing:" + nodeId);
  const relays = new ProviderGroupUsageStore(store, "provider-relay:" + nodeId);
  return ({ backendId, providerId, config }: ProviderGroupSnapshot, allowed: (providerId: string) => boolean): ProviderHistorySources => {
    const group = { backendId, providerId };
    const grouped = groups.rows({ group, sharedModels: true })
      .filter(row => row.nodeId !== nodeId || row.backendId === backendId && allowed(row.providerId));
    // Both ledgers record hosted owner turns. Use the private outer selection
    // for those turns once. Ordinary grouped owner turns have partyId "owner".
    const local = config ? grouped.filter(row => row.partyId === "owner") :
      store.listUsageLedger({ ...group, ownerId: nodeId });
    return { self: [...local, ...owner.rows({ group, partyId: "owner" })], relays: relays.rows({ group }),
      direct: direct.rows({ group }), grouped: grouped.filter(row => row.partyId !== "owner" && row.partyId !== nodeId),
      recipients: recipients?.(group) ?? [] };
  };
}

export function safeUsageId(value: string): boolean {
  return /^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,255}$/u.test(value) && redactSecrets(value) === value;
}

function measurement(row: UsageRow) {
  return {
    day: row.day, ...(safeUsageId(row.modelId) ? { modelId: row.modelId } : {}),
    inputTokens: row.inputTokens, outputTokens: row.outputTokens, cacheReadTokens: row.cacheReadTokens,
    cacheWriteTokens: row.cacheWriteTokens, totalTokens: row.totalTokens,
    costMicros: row.costMicros, currencyCode: row.currencyCode, costComplete: row.costComplete, estimated: row.estimated,
    ...("turns" in row ? { turns: row.turns, tokensComplete: row.tokensComplete, lastAt: row.lastAt }
      : { firstAt: row.firstMeasuredAt, lastAt: row.lastMeasuredAt })
  };
}
type Measurement = Omit<ProviderScriptUsageRow, "$typeName" | "$unknown">;

function exact(a: number, b: number) {
  const sum = a + b;
  if (!Number.isSafeInteger(sum)) throw new Error("Provider usage exceeds exact capacity.");
  return sum;
}

function party(rows: readonly UsageRow[]) {
  const days = new Map<string, Measurement>();
  let lastUsedAt: number | undefined;
  for (const raw of rows) {
    const row: Measurement = measurement(raw);
    lastUsedAt = Math.max(lastUsedAt ?? 0, row.lastAt);
    const key = JSON.stringify([row.day, row.modelId, row.currencyCode]);
    const previous = days.get(key);
    if (!previous) { days.set(key, row); continue; }
    for (const metric of ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "totalTokens", "costMicros"] as const) {
      previous[metric] = exact(previous[metric], row[metric]);
    }
    previous.costComplete &&= row.costComplete;
    previous.estimated ||= row.estimated;
    previous.lastAt = Math.max(previous.lastAt, row.lastAt);
    if (previous.turns !== undefined && row.turns !== undefined) {
      previous.turns = exact(previous.turns, row.turns);
      previous.tokensComplete &&= row.tokensComplete;
    } else {
      // Session ledger rows lack a turn count. A partial count is misleading.
      delete previous.turns;
      delete previous.tokensComplete;
    }
    if (previous.firstAt !== undefined && row.firstAt !== undefined) previous.firstAt = Math.min(previous.firstAt, row.firstAt);
    else delete previous.firstAt;
  }
  return { ...(lastUsedAt === undefined ? {} : { lastUsedAt }), days: [...days.values()].sort(
    (a, b) => b.day.localeCompare(a.day) || b.lastAt - a.lastAt) };
}

/** Only owner-authorized projections enter the script or native helper frame.
 * The member ledger uses share/member IDs, while grouped calls use the native
 * member key. Never substitute a person's name or a historical guest grant. */
export function providerUsageHistory(providerId: string, rows: ProviderHistorySources, includePartyIds: boolean, now: number) {
  const relayRows = new Map<string, UsageRow[]>();
  for (const row of rows.relays) {
    const values = relayRows.get(row.partyId) ?? [];
    values.push(row);
    relayRows.set(row.partyId, values);
  }
  const relays = [...relayRows].map(([deviceId, values]) => ({
    ...(includePartyIds && safeUsageId(deviceId) ? { deviceId } : {}), ...party(values)
  })).sort((a, b) => (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0));
  const members = rows.recipients.map(({ shareId, memberId }) => {
    const direct = rows.direct.filter(row => row.partyId === memberId && row.memberKey === shareId);
    const grouped = rows.recipients.filter(item => item.memberId === memberId).length === 1
      ? rows.grouped.filter(row => row.partyId === memberId) : [];
    return { ...(includePartyIds && safeUsageId(shareId) && safeUsageId(memberId) ? { shareId, memberId } : {}),
      ...party([...direct, ...grouped]) };
  });
  const self = party(rows.self);
  const history = { providerId, todayKey: usageLocalDay(now), coverageStart: null as string | null, self, relays, members };
  const parties = [self, ...relays, ...members];
  const ordered = parties.flatMap(({ days }) => days.map(row => ({ row, days })))
    .sort((a, b) => b.row.day.localeCompare(a.row.day));
  for (const { days } of parties) days.length = 0;
  // Keep the newest days globally. Reserve space for the broker envelope
  // and paired route. The oldest included day can itself be incomplete.
  let room = 240 * 1024 - Buffer.byteLength(JSON.stringify(history));
  if (room < 0) throw new Error("Provider usage exceeds frame capacity.");
  let count = 0;
  for (const { row, days } of ordered) {
    room -= Buffer.byteLength(JSON.stringify(row)) + 1;
    if (room < 0 || count === 5000) {
      if (!count) throw new Error("Provider usage exceeds frame capacity.");
      history.coverageStart = ordered[count - 1]!.row.day;
      break;
    }
    days.push(row);
    count++;
  }
  return history;
}
