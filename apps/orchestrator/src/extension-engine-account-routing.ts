import { z } from "zod";
import { selectProviderGroupMember, type ProviderGroupCandidate } from "./provider-group-scheduler.js";
import { quotaUrgency } from "./provider-group-quota.js";
import type { EngineQuota } from "./extension-engine-account-worker.js";

export const accountStrategy = z.enum(["expiring", "order", "rotate", "drain", "weighted", "cheapest", "headroom"]);
export type AccountStrategy = z.infer<typeof accountStrategy>;
export const separateProviderId = z.string().regex(/^plugin-acp-[a-f0-9]{32}-[a-f0-9]{8}$/u);
export const savedEngineProvider = z.strictObject({ id: separateProviderId, strategy: accountStrategy });
export type SavedEngineProvider = z.infer<typeof savedEngineProvider>;
export interface EnginePoolLayout { readonly strategy: AccountStrategy; readonly providers: readonly SavedEngineProvider[] }
type Member = ProviderGroupCandidate & { readonly headroom?: number };

export function eligibleEngineAccount(member: Member): boolean {
  return member.available && !member.paused && member.running < member.capacity;
}

export function engineAccountQuota(quota: EngineQuota | undefined, model: string | undefined, now: number, running: number) {
  const live = (quota?.windows ?? []).filter(row => (!row.models || model !== undefined && row.models.includes(model))
    && (row.resetsAt === undefined || row.resetsAt > now));
  const timed = live.filter(row => row.windowMinutes !== undefined);
  const long = timed.filter(row => row.windowMinutes! > 300), paced = long.length ? long : timed;
  const urgency = paced.map(row => quotaUrgency({ usedPercent: 100 - row.remainingPercent, resetAt: row.resetsAt, windowMs: row.windowMinutes! * 60_000 }, now));
  return { limited: live.some(row => row.remainingPercent === 0),
    headroom: paced.length ? Math.min(...paced.map(row => row.remainingPercent)) : undefined,
    urgency: urgency.length && urgency.every(value => value !== undefined) ? Math.min(...urgency) : undefined,
    fiveHourTight: timed.some(row => row.windowMinutes! <= 300 && (row.resetsAt === undefined || row.resetsAt - now > 60 * 60_000)
      && row.remainingPercent / (running + 1) <= 15) };
}

export function providerStrategy(layout: EnginePoolLayout, backendId: string, providerId: string): AccountStrategy {
  if (providerId === backendId) return layout.strategy;
  const provider = layout.providers.find(item => item.id === providerId);
  if (!provider || !provider.id.startsWith(`${backendId}-`)) throw new Error("The engine account provider is unavailable.");
  return provider.strategy;
}

/** Per-provider selection history is used only for fresh assignments. Restores
 * follow their persisted account even after that account was moved or merged. */
export class EngineAccountRouting {
  private readonly last = new Map<string, string>();
  private readonly scores = new Map<string, Map<string, number>>();

  pick(providerId: string, strategy: AccountStrategy, members: readonly Member[], now: number): string | undefined {
    const candidates = members.filter(eligibleEngineAccount);
    if (!candidates.length) return undefined;
    let winner: string;
    const last = this.last.get(providerId);
    if (strategy === "expiring") {
      winner = selectProviderGroupMember(candidates, "least_busy", { now })!;
    } else if (strategy === "weighted") {
      const scores = new Map(this.scores.get(providerId));
      for (const row of candidates) scores.set(row.id, (scores.get(row.id) ?? 0) + row.weight);
      winner = candidates.reduce((best, row) => scores.get(row.id)! > scores.get(best.id)! ? row : best).id;
      scores.set(winner, scores.get(winner)! - candidates.reduce((total, row) => total + row.weight, 0));
      this.scores.set(providerId, scores);
    } else if (strategy === "rotate" || strategy === "drain") {
      const lastIndex = members.findIndex(row => row.id === last);
      const next = candidates.find(row => members.indexOf(row) > lastIndex) ?? candidates[0]!;
      winner = strategy === "drain" ? (candidates.find(row => row.id === last) ?? next).id : next.id;
    } else if (strategy === "headroom") {
      winner = candidates.reduce((best, row) => (row.headroom ?? -1) > (best.headroom ?? -1) ? row : best).id;
    } else {
      // Accounts in this engine run the same provider model and have the same price.
      winner = candidates[0]!.id;
    }
    this.last.set(providerId, winner);
    return winner;
  }
}
