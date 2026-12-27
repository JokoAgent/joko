import type { UsageHistory } from "@joko/contracts";
import type { MobileConnectionProfile } from "./connection-storage";
import { mobileUsageTimestamp } from "./mobile-account-usage";

const dayMs = 86_400_000;

export function usageComputerKey(profile: MobileConnectionProfile): string {
  return JSON.stringify([profile.profileId, profile.serverId, profile.deviceId, profile.connectionId, profile.origin,
    profile.entryId, profile.endpointPublicKey, profile.transportKind ?? "https"]);
}

/** Only an intact week on this owner's UTC ledger can be compared. */
export function usageWeek(history: UsageHistory | undefined, now: number) {
  const generated = mobileUsageTimestamp(history?.generatedAt);
  const midnight = new Date(now).setUTCHours(0, 0, 0, 0);
  if (!history || history.days.length !== 7 || generated === undefined || generated < midnight
    || generated >= midnight + dayMs || generated > now + 60_000) return;
  const dates = new Set(Array.from({ length: 7 }, (_, index) => new Date(midnight - index * dayMs).toISOString().slice(0, 10)));
  let total = 0n;
  for (const { day, usage } of history.days) {
    if (!dates.delete(day) || typeof usage?.totalTokens !== "bigint" || usage.totalTokens < 0n) return;
    total += usage.totalTokens;
  }
  const today = new Date(now).toISOString().slice(0, 10);
  return { tokens: total.toString(), today: { ...history, days: history.days.filter(row => row.day === today),
    modelDaily: history.modelDaily.filter(row => row.day === today) } };
}

export interface UsageReading {
  readonly key: string;
  readonly accounts: number;
  readonly tokens?: string;
  readonly receivedAt: number;
}

export interface UsageChoice extends UsageReading {
  readonly checkedOn: number;
  readonly behindDays: number;
}

export function readUsageChoice(value: unknown, profiles: readonly MobileConnectionProfile[]): UsageChoice | undefined {
  const row = value as UsageChoice | null;
  if (!row || typeof row !== "object" || !profiles.some(profile => usageComputerKey(profile) === row.key)
    || !Number.isSafeInteger(row.accounts) || row.accounts < 0 || !Number.isSafeInteger(row.receivedAt) || row.receivedAt <= 0
    || !Number.isInteger(row.checkedOn) || row.checkedOn < 19700101 || row.checkedOn > 99991231
    || !Number.isInteger(row.behindDays) || row.behindDays < 0 || row.behindDays > 2
    || row.tokens !== undefined && (typeof row.tokens !== "string" || !/^(?:0|[1-9][0-9]{0,21})$/.test(row.tokens))) return;
  return { key: row.key, receivedAt: row.receivedAt, accounts: row.accounts, tokens: row.tokens,
    checkedOn: row.checkedOn, behindDays: row.behindDays };
}

const total = (row: UsageReading) => BigInt(row.tokens ?? 0);

function bestUsageReading(rows: readonly UsageReading[]): UsageReading | undefined {
  const measured = rows.filter(row => row.tokens !== undefined);
  const candidates = measured.length ? measured : rows;
  const peak = candidates.reduce((max, row) => total(row) > max ? total(row) : max, 0n);
  let best: UsageReading | undefined;
  for (const row of candidates) {
    if (total(row) * 5n < peak * 4n) continue;
    if (!best || row.accounts > best.accounts || row.accounts === best.accounts && total(row) > total(best)) best = row;
  }
  return best;
}

/** The saved score can stabilize a preference during an outage. Only a live answer may be displayed. */
export function chooseUsageComputer(previous: UsageChoice | undefined, readings: readonly UsageReading[], now: number) {
  const date = new Date(now);
  const today = date.getFullYear() * 10_000 + (date.getMonth() + 1) * 100 + date.getDate();
  const prior = previous && previous.receivedAt <= now && now - previous.receivedAt <= 7 * dayMs ? previous : undefined;
  const current = readings.find(row => row.key === prior?.key);
  const best = bestUsageReading(readings);
  if (!best) return;
  const baseline = current ?? prior;
  let usual = baseline ?? best;
  let behindDays = prior?.behindDays ?? 0;
  if (prior && baseline && prior.checkedOn < today) {
    const busier = bestUsageReading(readings.filter(row => row.key !== prior.key && total(row) * 4n > total(baseline) * 5n));
    behindDays = busier ? behindDays + 1 : 0;
    if (busier && behindDays === 3) {
      usual = busier;
      behindDays = 0;
    }
  }
  // Do not advance the count if the local clock rolls back or several reads finish on the same day.
  const choice: UsageChoice = { key: usual.key, tokens: usual.tokens, accounts: usual.accounts, receivedAt: usual.receivedAt,
    checkedOn: Math.max(today, prior?.checkedOn ?? 0), behindDays };
  return { choice, shown: readings.find(row => row.key === choice.key) ?? best };
}
