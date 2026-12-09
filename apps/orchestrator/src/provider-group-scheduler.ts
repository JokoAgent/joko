import type { ProviderGroupStrategy } from "@joko/store";
export type { ProviderGroupStrategy } from "@joko/store";

export interface ProviderGroupCandidate {
  readonly id: string;
  readonly available: boolean;
  readonly paused: boolean;
  readonly running: number;
  readonly capacity: number;
  readonly weight: number;
  readonly usagePercent?: number | null;
  /** Only a not-yet-exhausted quota window supplies a future reset time. */
  readonly weeklyResetAt?: number | null;
  readonly fiveHourResetAt?: number | null;
  readonly urgency?: number | null;
  readonly fiveHourTight?: boolean;
  readonly fiveHourLeft?: number;
  readonly headroom?: number;
}

export function providerGroupShortWindowTight(quota: { fiveHourLeft?: number; fiveHourTight?: boolean }, running: number): boolean {
  // A group owner may already have counted leases that have not reached this controller.
  return quota.fiveHourTight === true || typeof quota.fiveHourLeft === "number" && Number.isFinite(quota.fiveHourLeft)
    && quota.fiveHourLeft >= 0 && quota.fiveHourLeft <= 100 && quota.fiveHourLeft / (Math.max(0, running) + 1) <= 15;
}

function eligibleMembers(members: readonly ProviderGroupCandidate[], exclude?: ReadonlySet<string>) {
  return members.filter(member => member.available && !member.paused && !exclude?.has(member.id));
}

export function providerGroupMembersFull(members: readonly ProviderGroupCandidate[], exclude?: ReadonlySet<string>): boolean {
  const eligible = eligibleMembers(members, exclude);
  return eligible.length > 0 && eligible.every(member => member.running >= member.capacity);
}

export function selectProviderGroupMember(
  members: readonly ProviderGroupCandidate[],
  strategy: ProviderGroupStrategy,
  options: { readonly exclude?: ReadonlySet<string>; readonly lastPicked?: string;
    /** A caller publishes these scores only after it accepts this selection. */
    readonly weightScores?: Map<string, number>; readonly now: number; readonly keepUnknownQuota?: boolean }
): string | undefined {
  const open = eligibleMembers(members, options.exclude).filter(member => member.running < member.capacity);
  if (!open.length) return;
  const candidates = strategy === "least_busy" ? byQuota(open, options.keepUnknownQuota === true) : open;
  switch (strategy) {
    // Same-provider computers supply no independent price to the selection, so costs tie in list order.
    case "lowest_cost":
    case "ordered": return candidates[0]!.id;
    case "drain":
    case "round_robin": {
      if (strategy === "drain" && candidates.some(member => member.id === options.lastPicked)) return options.lastPicked;
      const lastIndex = options.lastPicked ? members.findIndex(member => member.id === options.lastPicked) : -1;
      return (candidates.find(member => members.indexOf(member) > lastIndex) ?? candidates[0])!.id;
    }
    case "most_headroom": {
      const known = candidates.filter(member => member.headroom !== undefined && Number.isFinite(member.headroom));
      return known.length ? known.reduce((best, member) => member.headroom! > best.headroom! ? member : best).id : candidates[0]!.id;
    }
    case "weighted": {
      const scores = options.weightScores ?? new Map<string, number>();
      let total = 0, highest = -Infinity, selected = candidates[0]!.id;
      for (const member of candidates) {
        const weight = Math.max(1, member.weight), score = (scores.get(member.id) ?? 0) + weight;
        scores.set(member.id, score); total += weight;
        if (score > highest) { highest = score; selected = member.id; }
      }
      scores.set(selected, highest - total);
      return selected;
    }
    case "least_busy": {
      const lastIndex = options.lastPicked ? members.findIndex(member => member.id === options.lastPicked) : -1;
      return leastBusy(candidates, members, lastIndex).id;
    }
  }
}

function byQuota(candidates: readonly ProviderGroupCandidate[], keepUnknown: boolean): readonly ProviderGroupCandidate[] {
  const roomy = candidates.filter(member => !providerGroupShortWindowTight(member, member.running)), pool = roomy.length ? roomy : candidates;
  const hasUrgency = (member: ProviderGroupCandidate) => typeof member.urgency === "number" && Number.isFinite(member.urgency) && member.urgency >= 0;
  const known = pool.filter(hasUrgency);
  if (!known.length) return pool;
  const highest = Math.max(...known.map(member => member.urgency!));
  return pool.filter(member => hasUrgency(member) ? member.urgency! >= highest * 0.9 : keepUnknown);
}

function leastBusy(
  candidates: readonly ProviderGroupCandidate[],
  allMembers: readonly ProviderGroupCandidate[],
  lastIndex: number
): ProviderGroupCandidate {
  const minRunning = Math.min(...candidates.map(member => member.running));
  const tied = candidates.filter(member => member.running === minRunning);
  if (lastIndex >= 0 && tied.length > 1) {
    return tied.find(member => allMembers.indexOf(member) > lastIndex) ?? tied[0]!;
  }
  return tied[0]!;
}
