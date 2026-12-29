import type { SubscriptionCapacityEstimate } from "./gen/joko/v1/model_pb.js";

/** Only validated, public numeric observations can enter the display projection. */
export type SubscriptionCapacityView = Readonly<Omit<SubscriptionCapacityEstimate, "$typeName" | "$unknown" | "updatedAt" | "status"> & {
  status: "warming" | "ready";
  updatedAt: number;
}>;

export function readSubscriptionCapacity(input?: SubscriptionCapacityEstimate): SubscriptionCapacityView | undefined {
  if (!input?.updatedAt) return;
  const { status, sampleCount, observedDeltaPercent, requiredDeltaPercent, currentWindowUsd, currentWindowTokens,
    fullUsd, remainingUsd, fullTokens, remainingTokens, fullWeightedTokens, remainingWeightedTokens, cacheReadRatio } = input;
  const updatedAt = Number(input.updatedAt.seconds) * 1000 + Math.floor(input.updatedAt.nanos / 1e6);
  if (!Number.isSafeInteger(updatedAt) || updatedAt <= 0 || updatedAt > 8.64e15 || input.updatedAt.nanos < 0 || input.updatedAt.nanos >= 1e9
    || !Number.isSafeInteger(sampleCount) || sampleCount < 0
    || ![observedDeltaPercent, requiredDeltaPercent, currentWindowUsd, currentWindowTokens].every(value => Number.isFinite(value) && value >= 0)
    || requiredDeltaPercent <= 0 || status !== "warming" && status !== "ready") return;
  const base = { sampleCount, observedDeltaPercent, requiredDeltaPercent, currentWindowUsd, currentWindowTokens, updatedAt };
  if (status === "warming") return { ...base, status };
  if (!sampleCount || fullUsd === undefined && fullTokens === undefined
    || cacheReadRatio !== undefined && (!Number.isFinite(cacheReadRatio) || cacheReadRatio < 0 || cacheReadRatio > 1)) return;
  for (const [full, remaining] of [[fullUsd, remainingUsd], [fullTokens, remainingTokens], [fullWeightedTokens, remainingWeightedTokens]]) {
    if (full !== undefined && (!Number.isFinite(full) || full <= 0)
      || remaining !== undefined && (!Number.isFinite(remaining) || remaining < 0 || full === undefined || remaining > full)) return;
  }
  return { ...base, status, fullUsd, remainingUsd, fullTokens, remainingTokens, fullWeightedTokens, remainingWeightedTokens, cacheReadRatio };
}

export function capacityTokens(n: number) {
  if (n < 1000) return n === 0 ? "0" : "<1k";
  const [scale, unit] = n >= 999_500_000 ? [1e9, "B"] : n >= 999_500 ? [1e6, "M"] : [1e3, "k"];
  const count = n / scale;
  return String(Number(count.toFixed(count >= 100 ? 0 : 1))) + unit;
}

export function capacityDollars(n: number, locale: string) {
  if (n === 0) return "~$0";
  const compact = n >= 10_000;
  const digits = n < 1 ? 2 : n < 10 || compact && n < 100_000 ? 1 : 0;
  const amount = new Intl.NumberFormat(locale, { maximumFractionDigits: digits, minimumFractionDigits: compact ? 0 : digits });
  return "~$" + amount.format(compact ? n / 1000 : n) + (compact ? "k" : "");
}

export function subscriptionCapacityText(capacity: SubscriptionCapacityView, locale: string) {
  const zh = locale.startsWith("zh"), round = (n: number) => new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(n);
  const delta = round(capacity.observedDeltaPercent), target = round(capacity.requiredDeltaPercent);
  if (capacity.status === "warming") return {
    value: zh ? "正在学习" : "Learning",
    sub: zh ? `已观测 ${delta}% / 目标 ${target}%` : `${delta}% of ${target}% observed`,
    detail: zh ? `本机需观测到 ${target}% 的额度变化才能估算容量。` : `This computer needs to observe a ${target}% quota change before estimating capacity.`
  };
  const full = capacity.fullUsd === undefined ? undefined : capacityDollars(capacity.fullUsd, locale);
  const count = capacity.fullTokens === undefined ? undefined : "~" + capacityTokens(capacity.fullTokens) + " tokens";
  const left = capacity.remainingUsd !== undefined ? capacityDollars(capacity.remainingUsd, locale)
    : capacity.remainingTokens !== undefined ? "~" + capacityTokens(capacity.remainingTokens) + " tokens" : undefined;
  const samples = round(capacity.sampleCount);
  const cache = capacity.cacheReadRatio === undefined ? undefined : round(capacity.cacheReadRatio * 100) + "%";
  const detail = zh ? `根据本机 ${samples} 次采样估算，额度变化 ${delta}%${cache ? "，缓存读取占 " + cache : ""}。`
    : `Estimated from ${samples} local ${capacity.sampleCount === 1 ? "sample" : "samples"}, ${delta}% quota change${cache ? ", " + cache + " cache reads" : ""}.`;
  return { value: full ?? count!, sub: [left && (zh ? "剩余 " + left : left + " left"), full && count].filter(Boolean).join(" · "), detail };
}
