import { clone, toBinary } from "@bufbuild/protobuf";
import { ProviderSharingInsightsSchema, type ProviderSharingInsights, type ProviderSharingBudgetStatus, type ProviderSharingTokenLimitStatus } from "./gen/joko/v1/provider_sharing_pb.js";
import type { ProviderAccountUsageSnapshot, ProviderAccountUsageWindow } from "./gen/joko/v1/model_pb.js";
import type { Timestamp } from "@bufbuild/protobuf/wkt";

export const PROVIDER_SHARING_INSIGHTS_MAX_BYTES = 512 * 1024;
const MAX_COUNT = BigInt(Number.MAX_SAFE_INTEGER);
export const MAX_PROVIDER_MEMBER_TOKENS = 1_000_000_000_000n;
const timestamp = (value: Timestamp | undefined) => value === undefined || value.nanos >= 0 && value.nanos < 1_000_000_000
  && Number.isFinite(Number(value.seconds) * 1000 + value.nanos / 1_000_000)
  && Math.abs(Number(value.seconds) * 1000 + value.nanos / 1_000_000) <= 8.64e15;
const window = (value: ProviderAccountUsageWindow | undefined) => value === undefined || Number.isFinite(value.usedPercent)
  && value.usedPercent >= 0 && value.usedPercent <= 100 && timestamp(value.resetAt)
  && (value.windowMinutes === undefined || value.windowMinutes > 0);
const day = (value: string) => /^\d{4}-\d{2}-\d{2}$/u.test(value) && Number.isFinite(Date.parse(`${value}T00:00:00Z`))
  && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
export function providerBudgetModelKey(id: string): string {
  return id.replace(/^(?:chatgpt|xai)\//u, "");
}
function validMemberTokenLimit(value: ProviderSharingTokenLimitStatus): boolean {
  const { usedTokens, limitTokens } = value;
  return day(value.windowStart) && day(value.windowEnd) && Date.parse(value.windowEnd) - Date.parse(value.windowStart) === 29 * 86400000
    && value.nextWindowAtMs > 0n && value.nextWindowAtMs <= 8640000000000000n
    && limitTokens !== undefined && limitTokens > 0n && limitTokens <= MAX_PROVIDER_MEMBER_TOKENS
    && (usedTokens === undefined || usedTokens >= 0n && usedTokens <= MAX_COUNT)
    && value.state === (usedTokens === undefined ? "unavailable" : usedTokens ? "recorded" : "empty")
    && value.blocked === (usedTokens === undefined || usedTokens >= limitTokens);
}
function validMemberBudget(value: ProviderSharingBudgetStatus): boolean {
  const identifier = (id: string) => !!id && id.length <= 512 && id.trim() === id && !/[\0\r\n]/u.test(id);
  const total = value.totalTokens;
  if (!value.enabled || !day(value.windowStart) || !day(value.windowEnd) || Date.parse(value.windowEnd) - Date.parse(value.windowStart) !== 6 * 86400000
    || value.nextWindowAtMs <= 0n || value.nextWindowAtMs > 8640000000000000n || value.rules.length > 32
    || total !== undefined && (total < 0n || total > MAX_COUNT)
    || value.state !== (total === undefined ? "unavailable" : total ? "recorded" : "empty")
    || value.recommendedModel && !identifier(value.recommendedModel)) return false;
  const ids = new Set<string>(), models = new Set<string>();
  let charged = 0n;
  for (const { rule, tokens, usedPercent, blocked, wouldBlock } of value.rules) {
    if (!rule || !identifier(rule.id) || !identifier(rule.modelId) || !Number.isInteger(rule.maxPercent) || rule.maxPercent < 1 || rule.maxPercent > 100) return false;
    const key = providerBudgetModelKey(rule.modelId);
    if (!key || ids.has(rule.id) || models.has(key) || (tokens === undefined) !== (total === undefined)
      || tokens !== undefined && tokens < 0n || blocked !== wouldBlock
      || blocked !== (rule.maxPercent < 100 && (total === undefined || total > 0n && tokens! * 100n >= total * BigInt(rule.maxPercent)))
      || blocked && providerBudgetModelKey(value.recommendedModel) === key) return false;
    if (total ? usedPercent === undefined || !Number.isFinite(usedPercent) || Math.abs(usedPercent - Number(tokens) / Number(total) * 100) > 1e-8 : usedPercent !== undefined) return false;
    charged += tokens ?? 0n;
    ids.add(rule.id);
    models.add(key);
  }
  return charged <= (total ?? 0n);
}
function validCredits(value: ProviderAccountUsageSnapshot["credits"]): boolean {
  return !value || timestamp(value.observedAt) && (value.balance?.length ?? 0) <= 128 &&
    (value.currencyCode === undefined || (value.currencyCode === "CNY" || value.currencyCode === "USD") &&
      value.balance !== undefined && /^\d+(?:\.\d+)?$/u.test(value.balance) && Number.isFinite(Number(value.balance)));
}
function account(value: ProviderAccountUsageSnapshot): boolean {
  return value.providerId.length <= 512 && value.observedAt !== undefined && timestamp(value.observedAt)
    && window(value.primaryWindow) && window(value.secondaryWindow) && value.buckets.length <= 32 && value.modelWindows.length <= 32
    && (!value.planType || value.planType.length <= 128)
    && validCredits(value.credits)
    && value.buckets.every(bucket => bucket.id.length <= 128 && (bucket.displayName?.length ?? 0) <= 128
      && window(bucket.primaryWindow) && window(bucket.secondaryWindow)
      && validCredits(bucket.credits))
    && value.modelWindows.every(scoped => scoped.displayName.length <= 128 && (scoped.modelId?.length ?? 0) <= 512 && window(scoped.window))
    && (!value.extraUsage || [value.extraUsage.usedPercent, value.extraUsage.usedCredits, value.extraUsage.monthlyLimit].every(number => number === undefined || Number.isFinite(number) && number >= 0)
      && (value.extraUsage.usedPercent === undefined || value.extraUsage.usedPercent <= 100))
    && (!value.resetCredits || timestamp(value.resetCredits.earliestExpiryAt));
}

/** Reject malformed peers, and discard data for capabilities that were revoked. */
export function projectProviderSharingInsights(input: ProviderSharingInsights): ProviderSharingInsights {
  const value = clone(ProviderSharingInsightsSchema, input);
  if (!value.visibility) throw new Error("Provider sharing visibility is missing.");
  if (value.memberBudget && !validMemberBudget(value.memberBudget)) throw new Error("Provider sharing member limits are invalid.");
  if (value.memberTokenLimit && !validMemberTokenLimit(value.memberTokenLimit)) throw new Error("Shared account token limit is invalid.");
  if (!value.visibility.quota) { value.accounts = []; value.quotaPartial = false; value.quotaStatus = "disabled"; }
  if (!value.visibility.usage) { value.days = []; value.usagePartial = false; value.coverageStart = ""; value.usageStatus = "disabled"; }
  if (!["disabled", "ready", "unavailable", "offline", "unsupported"].includes(value.quotaStatus)
    || !["disabled", "not_requested", "ready", "unavailable", "offline"].includes(value.usageStatus)
    || value.visibility.quota && value.quotaStatus === "disabled" || value.visibility.usage && value.usageStatus === "disabled"
    || value.accounts.length > 512 || value.days.length > 5000) throw new Error("Provider sharing insights are invalid.");
  if (value.quotaStatus !== "ready") value.accounts = [];
  else if (!value.accounts.length || value.accounts.some(row => !["ready", "unavailable", "offline", "unsupported", "unlimited"].includes(row.state)
    || row.state === "ready" && (!row.usage || !account(row.usage)) || row.state !== "ready" && row.usage)) throw new Error("Provider sharing quota is invalid.");
  for (const { usage } of value.accounts) if (usage) {
    // Sharing reported quota never grants the owner's locally learned spend.
    for (const row of [usage.primaryWindow, usage.secondaryWindow, ...usage.modelWindows.map(item => item.window),
      ...usage.buckets.flatMap(item => [item.primaryWindow, item.secondaryWindow])]) if (row) delete row.capacity;
  }
  if (value.usageStatus !== "ready") { value.days = []; value.coverageStart = ""; }
  else if (value.coverageStart && !day(value.coverageStart) || value.days.some(row => !day(row.day) || !row.modelId || row.modelId.length > 512
    || /[\0\r\n]/u.test(row.modelId) || ![row.turns, row.inputTokens, row.outputTokens, row.cacheReadTokens, row.cacheWriteTokens, row.costMicros].every(count => count >= 0n && count <= MAX_COUNT)
    || row.currencyCode !== "" && !/^[A-Z]{3}$/u.test(row.currencyCode))) throw new Error("Provider sharing usage is invalid.");
  if (toBinary(ProviderSharingInsightsSchema, value).byteLength > PROVIDER_SHARING_INSIGHTS_MAX_BYTES) throw new Error("Provider sharing insights exceed their display budget.");
  return value;
}
