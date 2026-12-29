import type { ProviderAccountUsageBucket, ProviderAccountUsageSnapshot, ProviderAccountUsageWindow } from "@joko/core";
import type { ProviderGroupMember } from "@joko/store";

export interface ProviderGroupQuota {
  readonly limited: boolean; readonly resetAt?: number; readonly usagePercent?: number;
  readonly weeklyResetAt?: number; readonly fiveHourResetAt?: number;
  readonly urgency?: number; readonly fiveHourTight?: boolean; readonly fiveHourLeft?: number;
  readonly headroom?: number;
  /** Unlike pacing, a reserve protects every applicable live window, including its final hour. */
  readonly minWindowLeft?: number;
  readonly reserveWindows?: readonly { readonly left: number; readonly resetAt?: number }[];
  readonly pacingWindow?: { readonly usedPercent: number; readonly windowMs: number; readonly resetAt?: number };
}
export const PROVIDER_GROUP_QUOTA_MAX_AGE_MS = 10 * 60_000;
export const PROVIDER_GROUP_REBALANCE_MIN_GAIN = 15;
export function belowQuotaReserve(quota: Pick<ProviderGroupQuota, "headroom" | "minWindowLeft">, percent: number | undefined): boolean {
  return percent !== undefined && percent > 0 && Math.min(quota.minWindowLeft ?? Infinity, quota.headroom ?? Infinity) <= percent;
}
/** Core windows are Unix milliseconds. Unknown and expired windows do not
 * become zero-percent windows, and exhaustion is checked before balancing. */
export function providerGroupQuota(snapshot: ProviderAccountUsageSnapshot | undefined, providerId: string, modelId: string, now: number): ProviderGroupQuota {
  if (!snapshot || snapshot.providerId !== providerId || !Number.isFinite(snapshot.observedAt) || snapshot.observedAt <= 0
    || now - snapshot.observedAt > PROVIDER_GROUP_QUOTA_MAX_AGE_MS || snapshot.observedAt - now > 60_000) return { limited: false };
  const current = (window: ProviderAccountUsageWindow | undefined): ProviderAccountUsageWindow | undefined => window && Number.isFinite(window.usedPercent) && window.usedPercent >= 0
    && (window.resetAt === undefined || Number.isFinite(window.resetAt) && window.resetAt > now) ? { ...window, usedPercent: Math.min(window.usedPercent, 100) } : undefined;
  const exactBucket = selectedModelBucket(snapshot.buckets, modelId, now);
  // A model-specific native bucket must not be replaced by another model's
  // apparently fresh quota. Unmapped buckets remain unknown for scheduling.
  if (snapshot.buckets?.length && !exactBucket) return { limited: false };
  const selected = exactBucket ?? snapshot;
  const all = [selected.primaryWindow, selected.secondaryWindow];
  const fiveRaw = all.find(window => window?.windowMinutes !== undefined && window.windowMinutes > 0 && window.windowMinutes <= 300);
  const five = current(fiveRaw);
  const long = all.filter((window): window is ProviderAccountUsageWindow => window !== undefined && window.windowMinutes !== undefined && Number.isFinite(window.windowMinutes) && window.windowMinutes > 300);
  const weekly = current(long[0]);
  // Model IDs come from the selected member catalog. A logical/display match is
  // supplied by the directory; unrelated family windows must not deny a model.
  const family = subscriptionModelFamily(modelId);
  const scopedRaw = snapshot.modelWindows?.find(window => window.modelId === modelId)
    ?? (family ? snapshot.modelWindows?.find(window => (subscriptionModelFamily(window.modelId) ?? (window.displayName.trim().toLowerCase().includes(family) ? family : undefined)) === family) : undefined);
  const scoped = current(scopedRaw?.window);
  const windows = [...all.map(current), scoped].filter((window): window is ProviderAccountUsageWindow => window !== undefined);
  const longWindows = windows.filter(window => (window.windowMinutes ?? (window === scoped && family ? 10_080 : 0)) > 300);
  const headroomWindows = longWindows.length ? longWindows : windows;
  const shortRemaining = windows.filter(window => window.windowMinutes !== undefined && window.windowMinutes > 0 && window.windowMinutes <= 300
    && (window.resetAt === undefined || window.resetAt - now > 60 * 60_000)).map(window => 100 - window.usedPercent);
  const exhausted = windows.filter(window => window.usedPercent >= 100);
  const resetAt = exhausted.flatMap(window => window.resetAt === undefined ? [] : [window.resetAt]);
  const rawWindows = [...all, scopedRaw?.window].filter((window): window is ProviderAccountUsageWindow => window !== undefined);
  const allReset = rawWindows.length > 0 && rawWindows.every(window => window.resetAt !== undefined && Number.isFinite(window.resetAt) && window.resetAt <= now);
  const limited = exhausted.length > 0 || selected.limitReached === true && !allReset;
  const pacedRaw = long.length ? [...long, ...(scopedRaw ? [scopedRaw.window] : [])] : all.filter((window): window is ProviderAccountUsageWindow => window !== undefined);
  const paced = pacedRaw.map(window => {
    const observed = current(window), minutes = window.windowMinutes ?? (window === scopedRaw?.window && family ? 7 * 24 * 60 : undefined);
    if (!observed || minutes === undefined || !Number.isFinite(minutes) || minutes <= 0) return undefined;
    const pacingWindow = { usedPercent: observed.usedPercent, windowMs: minutes * 60_000, ...(observed.resetAt === undefined ? {} : { resetAt: observed.resetAt }) };
    const urgency = quotaUrgency(pacingWindow, now);
    return urgency === undefined ? undefined : { pacingWindow, urgency };
  });
  const pace = paced.length && paced.every(value => value !== undefined)
    ? paced.reduce((slowest, candidate) => candidate!.urgency < slowest!.urgency ? candidate : slowest) : undefined;
  return { limited, ...(resetAt.length ? { resetAt: Math.max(...resetAt) } : {}),
    ...(windows.length ? { minWindowLeft: Math.min(...windows.map(window => 100 - window.usedPercent)),
      reserveWindows: windows.map(window => ({ left: 100 - window.usedPercent, resetAt: window.resetAt })) } : {}),
    ...(headroomWindows.length ? { headroom: Math.min(...headroomWindows.map(window => 100 - window.usedPercent)) } : {}),
    ...(pace ? { usagePercent: pace.pacingWindow.usedPercent, urgency: pace.urgency, pacingWindow: pace.pacingWindow } : {}),
    fiveHourTight: shortRemaining.some(value => value <= 15),
    ...(shortRemaining.length ? { fiveHourLeft: Math.min(...shortRemaining) } : {}),
    ...(weekly?.resetAt !== undefined && weekly.usedPercent < 100 ? { weeklyResetAt: weekly.resetAt } : {}),
    ...(five?.resetAt !== undefined && five.usedPercent < 100 ? { fiveHourResetAt: five.resetAt } : {}) };
}
export function selectedModelBucket(buckets: readonly ProviderAccountUsageBucket[] | undefined, modelId: string, now: number): ProviderAccountUsageBucket | undefined {
  const token = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/gu, "");
  const candidates = (buckets ?? []).filter(bucket => {
    const windows = [bucket.primaryWindow, bucket.secondaryWindow].filter((window): window is ProviderAccountUsageWindow => window !== undefined);
    return !["__proto__", "constructor", "prototype"].includes(bucket.id) && !(windows.length > 0 && windows.every(window => window.resetAt !== undefined
      && Number.isFinite(window.resetAt) && window.resetAt > 0 && window.resetAt + 24 * 60 * 60_000 < now));
  });
  const exact = candidates.find(bucket => bucket.id === modelId); if (exact) return exact;
  const model = token(modelId);
  let best: ProviderAccountUsageBucket | undefined, length = 0;
  for (const candidate of candidates) {
    const name = token(candidate.displayName ?? "");
    if (name && name === model) return candidate;
    if (name && model.includes(name) && name.length > length) { best = candidate; length = name.length; }
  }
  return best ?? candidates.find(bucket => bucket.id === "codex") ?? candidates.find(bucket => bucket.id === "__default__");
}
export function quotaTimeLeftPercent(window: NonNullable<ProviderGroupQuota["pacingWindow"]>, now: number): number | undefined {
  if (!Number.isFinite(window.usedPercent) || window.usedPercent < 0 || window.usedPercent > 100 || !Number.isFinite(window.windowMs) || window.windowMs <= 0) return undefined;
  if (window.resetAt === undefined) return window.usedPercent === 0 ? 100 : undefined;
  const remaining = window.resetAt - now;
  return Number.isFinite(remaining) && remaining > 0 ? Math.min(100, remaining / window.windowMs * 100) : undefined;
}
export function quotaUrgency(window: NonNullable<ProviderGroupQuota["pacingWindow"]>, now: number): number | undefined {
  const time = quotaTimeLeftPercent(window, now); return time === undefined ? undefined : (100 - window.usedPercent) / time;
}
export function providerGroupRebalanceTarget(current: ProviderGroupQuota, candidates: readonly { readonly key: string; readonly quota: ProviderGroupQuota }[], now: number): string | undefined {
  const from = current.pacingWindow === undefined ? undefined : quotaUrgency(current.pacingWindow, now);
  if (from === undefined || current.limited) return undefined;
  let best: { readonly key: string; readonly urgency: number; readonly time: number } | undefined;
  for (const candidate of candidates) {
    if (candidate.quota.limited || candidate.quota.fiveHourTight || !candidate.quota.pacingWindow) continue;
    const urgency = quotaUrgency(candidate.quota.pacingWindow, now), time = quotaTimeLeftPercent(candidate.quota.pacingWindow, now);
    if (urgency !== undefined && time !== undefined && (!best || urgency > best.urgency)) best = { key: candidate.key, urgency, time };
  }
  return best && best.urgency > from && (best.urgency - from) * best.time >= PROVIDER_GROUP_REBALANCE_MIN_GAIN ? best.key : undefined;
}
export function subscriptionModelFamily(value: string | undefined): string | undefined {
  const model = (value ?? "").trim().toLowerCase().replace(/\[[^\]]*\]$/u, "");
  return ["fable", "mythos", "opus", "sonnet", "haiku"].find(family => model.includes(family));
}
export interface ProviderGroupQuotaReaderOptions {
  readonly readLocal: (member: ProviderGroupMember, signal: AbortSignal) => Promise<ProviderAccountUsageSnapshot | undefined>;
  readonly readRemote: (member: ProviderGroupMember, signal: AbortSignal) => Promise<ProviderAccountUsageSnapshot | undefined>;
  readonly now?: () => number;
}
/** Remote reads have one bounded wait and one shared in-flight request. A
 * received share never exposes another person's private subscription usage. */
export class ProviderGroupQuotaReader {
  readonly #pending = new Map<string, Promise<ProviderAccountUsageSnapshot | undefined>>();
  constructor(readonly options: ProviderGroupQuotaReaderOptions) {}
  async read(member: ProviderGroupMember, modelId: string, signal: AbortSignal): Promise<ProviderGroupQuota> {
    signal.throwIfAborted();
    if (member.kind === "share") return { limited: false };
    // A peer catalog identifies the route, while its account may be replaced
    // under that route. Share active reads only and obtain new completed data.
    const key = JSON.stringify([member.kind, member.nodeId, member.nativeBackendId, member.backendId, member.providerId]);
    let pending = this.#pending.get(key);
    if (!pending) {
      const timeout = AbortSignal.timeout(1_500);
      pending = Promise.race([
        (member.kind === "local" ? this.options.readLocal : this.options.readRemote)(member, timeout),
        new Promise<undefined>(resolve => timeout.addEventListener("abort", () => resolve(undefined), { once: true }))
      ]).catch(() => undefined).finally(() => { if (this.#pending.get(key) === pending) this.#pending.delete(key); });
      this.#pending.set(key, pending);
    }
    const snapshot = await pending; signal.throwIfAborted(); return providerGroupQuota(snapshot, member.providerId, modelId, this.options.now?.() ?? Date.now());
  }
}
