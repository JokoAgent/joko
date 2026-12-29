import type { SubscriptionCapacityEstimate } from "@joko/core";
import type { UsageObservationResult } from "@joko/store";

const retention = 45 * 86_400_000;
const resetTolerance = 10 * 60_000;
const required = 10;

interface Spend {
  usd: number;
  unpriced: boolean;
  tokens: number;
  cache: number;
  weighted: number;
}
interface Sample extends Spend { readonly at: number; readonly delta: number }
interface Boundary { readonly at: number; readonly used: number }
interface Split {
  readonly start: Boundary;
  readonly end: Boundary;
  readonly tracker: string;
  readonly spend: Spend;
}
export interface CapacityWindow {
  minutes: number;
  reset?: number;
  observedAt: number;
  lastBooking: number;
  high: number;
  start: Boundary;
  spend: Spend;
  split?: Split;
  samples: Sample[];
  windowUsd: number;
  windowTokens: number;
  integer: boolean;
}
export interface CapacityReading {
  readonly minutes: number;
  readonly used: number;
  readonly reset?: number;
  readonly at: number;
  readonly integer: boolean;
  readonly tracker: string;
  readonly running: boolean;
}
const empty = (): Spend => ({ usd: 0, unpriced: false, tokens: 0, cache: 0, weighted: 0 });

/** Book only the delta already admitted by the authoritative usage cursor.
 * A turn spanning an observation boundary contributes to both sides once. */
export function bookCapacity(window: CapacityWindow, measuredAt: number, startedAt: number, usage: UsageObservationResult, currency: string) {
  const baseline = window.split?.start ?? window.start;
  if (!usage.changed || measuredAt <= baseline.at || window.reset && measuredAt > window.reset + resetTolerance) return false;
  const usd = currency === "USD" && usage.costComplete && usage.costMicros > 0 ? usage.costMicros / 1e6 : 0;
  const weighted = usage.inputTokens + usage.outputTokens * 5 + usage.cacheReadTokens * 0.1 + usage.cacheWriteTokens * 1.25;
  if (!(usd > 0 || weighted > 0)) return false;
  const add = (spend: Spend, part: number) => {
    if (part <= 0) return;
    spend.usd += usd * part;
    spend.tokens += usage.totalTokens * part;
    spend.weighted += weighted * part;
    spend.cache += Math.min(usage.totalTokens, usage.cacheReadTokens) * part;
    spend.unpriced ||= usd === 0;
  };
  const from = Math.max(startedAt, baseline.at);
  const split = window.split;
  const before = !split ? 0 : measuredAt <= split.end.at ? 1 :
    from < split.end.at ? (split.end.at - from) / (measuredAt - from) : 0;
  if (split) add(split.spend, before);
  add(window.spend, 1 - before);
  window.windowUsd += usd;
  window.windowTokens += usage.totalTokens;
  window.lastBooking = Math.max(window.lastBooking, measuredAt);
  return true;
}

function samplesSince(samples: Sample[], at: number, integer: boolean) {
  return samples.filter(row => row.at >= at - retention && row.delta >= (integer ? 5 : 3)).slice(-24);
}

function sample(window: CapacityWindow, start: Boundary, end: Boundary, spend: Spend) {
  const delta = Number((end.used - start.used).toFixed(2));
  if (delta <= 0) return;
  const amount = spend.usd * 100 / delta;
  const usd = !spend.unpriced && amount >= 0.5 && amount <= 50_000 ? spend.usd : 0;
  if (!usd && !spend.weighted) return;
  window.samples = samplesSince([...window.samples, { ...spend, usd, at: end.at, delta }], window.observedAt, window.integer);
}

/** A percentage movement without local work advances the baseline, but
 * cannot teach the estimator about cost or token capacity. */
export function observeCapacity(prior: CapacityWindow | undefined, input: CapacityReading): CapacityWindow {
  const { minutes, reset, at, tracker, running, integer } = input;
  if (prior && at < Math.max(prior.observedAt, prior.lastBooking)) return prior;
  const used = Math.max(0, Math.min(100, input.used)), point = { at, used };
  const previous = prior?.reset;
  const sameReset = previous !== undefined && reset !== undefined && Math.abs(reset - previous) <= resetTolerance;
  const newLength = prior && Math.max(prior.minutes, minutes) > 2 * Math.min(prior.minutes, minutes);
  const samples = prior && !newLength ? samplesSince(prior.samples, at, integer) : [];
  const rollover = prior && (used < prior.high - (sameReset ? 2 : 0.5)
    || (previous !== undefined && reset !== undefined ? !sameReset : at - prior.start.at > Math.max(minutes, prior.minutes, 60) * 60_000));
  if (!prior || newLength || rollover) return {
    minutes, reset, observedAt: at, lastBooking: 0, high: used, start: point, spend: empty(), samples,
    windowUsd: 0, windowTokens: 0, integer
  };
  const window = { ...prior, high: Math.max(prior.high, used), observedAt: at, reset: reset ?? previous, minutes, samples, integer };
  if (window.split) {
    const split = window.split;
    if (split.tracker !== tracker) {
      // The process that knew which turns overlapped this cut is gone.
      delete window.split;
      window.start = point; window.spend = empty();
      return window;
    }
    if (running) return window;
    sample(window, split.start, split.end, split.spend);
    delete window.split;
  }
  const paid = window.spend.usd > 0 || window.spend.weighted > 0;
  const threshold = paid && integer ? 5 : 3;
  if (used - window.start.used < threshold * (running ? 2 : 1) || running && !paid) return window;
  if (running) window.split = { start: window.start, end: point, tracker, spend: window.spend };
  else sample(window, window.start, point, window.spend);
  window.start = point;
  window.spend = empty();
  return window;
}

function robustTotal(samples: Sample[], metric: "usd" | "weighted") {
  const valid = samples.filter(row => row[metric] > 0).map(row => ({ row, value: 100 * row[metric] / row.delta }))
    .sort((a, b) => a.value - b.value);
  if (!valid.length) return;
  const deltas = valid.map(item => item.row.delta).sort((a, b) => a - b);
  const quantile = (fraction: number, cap = Infinity) => {
    let remaining = deltas.reduce((sum, value) => sum + Math.min(cap, value), 0) * fraction;
    for (const point of valid) {
      remaining -= Math.min(cap, point.row.delta);
      if (remaining <= 0) return point.value;
    }
    return valid[valid.length - 1]!.value;
  };
  const upper = quantile(0.75, deltas[Math.floor((deltas.length - 1) / 2)]);
  const median = quantile(0.5);
  const reference = median > 2 * upper ? median : upper;
  const kept = valid.filter(item => item.value >= reference / 2 && item.value <= reference * 2);
  const delta = kept.reduce((sum, item) => sum + item.row.delta, 0);
  const total = kept.reduce((sum, item) => sum + item.row[metric], 0);
  const tokens = kept.reduce((sum, item) => sum + item.row.tokens, 0);
  return { delta, count: kept.length, full: 100 * total / delta, tokens: Math.round(100 * tokens / delta),
    ready: delta >= required && (kept.length >= 2 || delta >= 20) };
}

export function estimateCapacity(window: CapacityWindow, used: number, now: number): SubscriptionCapacityEstimate {
  const samples = samplesSince(window.samples, now, window.integer);
  const money = robustTotal(samples, "usd"), weights = robustTotal(samples, "weighted");
  const basis = money?.ready ? money : weights?.ready ? weights : (weights?.delta ?? 0) > (money?.delta ?? 0) ? weights : money;
  const base = { observedDeltaPercent: Number((basis?.delta ?? 0).toFixed(1)), requiredDeltaPercent: required,
    sampleCount: basis?.count ?? 0, currentWindowUsd: window.windowUsd, currentWindowTokens: window.windowTokens,
    updatedAt: Math.max(window.observedAt, window.lastBooking) };
  if (!basis?.ready) return { ...base, status: "warming" };
  const remaining = Math.min(1, Math.max(0, 1 - used / 100));
  const tokens = samples.reduce((sum, row) => sum + row.tokens, 0);
  const cache = samples.reduce((sum, row) => sum + row.cache, 0);
  return { ...base, status: "ready",
    ...(money?.ready ? { fullUsd: money.full, remainingUsd: money.full * remaining } : {}),
    ...(weights?.ready ? { fullWeightedTokens: Math.round(weights.full), remainingWeightedTokens: Math.round(Math.round(weights.full) * remaining) } : {}),
    ...(basis.tokens > 0 ? { fullTokens: basis.tokens, remainingTokens: Math.round(basis.tokens * remaining) } : {}),
    ...(tokens ? { cacheReadRatio: Math.max(0, Math.min(1, cache / tokens)) } : {}) };
}
