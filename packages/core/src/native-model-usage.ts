import type { NativeModelUsage, NativeRequestPrice, NativeUsageRequest, UsageSnapshot } from "./types.js";

const counters = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "totalTokens"] as const;
const fields = new Set<string>(["modelId", ...counters, "cost", "tokensComplete", "costComplete"]);
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const integer = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

type TokenCounts = Pick<UsageSnapshot, typeof counters[number]>;

// A partition uses the same convention for cache tokens as its enclosing observation.
function matchesNativeTotal(part: TokenCounts, owner: TokenCounts): boolean {
  const separateCache = owner.totalTokens === owner.inputTokens + owner.outputTokens + owner.cacheReadTokens + owner.cacheWriteTokens;
  return part.totalTokens === part.inputTokens + part.outputTokens + (separateCache ? part.cacheReadTokens + part.cacheWriteTokens : 0);
}

/** A bounded partition of native totals. Missing portions keep an unknown model;
 * they can never be assigned to the user's selected model by inference. */
export function parseNativeModelUsage(value: unknown, total: UsageSnapshot): readonly NativeModelUsage[] | undefined {
  if (!Array.isArray(value) || value.length > 256) return undefined;
  const seen = new Set<string>(), sums = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0 };
  const result: NativeModelUsage[] = []; let costMicros = 0;
  for (const row of value) {
    if (!record(row) || Object.keys(row).some(key => !fields.has(key)) || typeof row["modelId"] !== "string"
      || !row["modelId"] || row["modelId"].length > 512 || /[\u0000-\u0020\u007f]/u.test(row["modelId"]) || seen.has(row["modelId"])
      || counters.some(key => !integer(row[key])) || typeof row["cost"] !== "number" || !Number.isFinite(row["cost"]) || row["cost"] < 0
      || typeof row["tokensComplete"] !== "boolean" || typeof row["costComplete"] !== "boolean") return undefined;
    const item = row as unknown as NativeModelUsage;
    if (!matchesNativeTotal(item, total)) return undefined;
    for (const key of counters) { sums[key] += item[key]; if (!integer(sums[key]) || sums[key] > total[key]) return undefined; }
    costMicros += Math.round(item.cost * 1_000_000);
    if (!integer(costMicros) || costMicros > Math.round(total.cost * 1_000_000)) return undefined;
    seen.add(item.modelId);
    result.push({ modelId: item.modelId, inputTokens: item.inputTokens, outputTokens: item.outputTokens, cacheReadTokens: item.cacheReadTokens,
      cacheWriteTokens: item.cacheWriteTokens, totalTokens: item.totalTokens, cost: item.cost, tokensComplete: item.tokensComplete, costComplete: item.costComplete });
  }
  return result;
}

const rateFields = ["input", "output", "cacheRead", "cacheWrite"] as const;

export function parseNativeRequestPrice(value: unknown): NativeRequestPrice | undefined {
  if (!record(value) || Object.keys(value).some(key => key !== "cost" && key !== "currencyCode")
    || (value["currencyCode"] !== "USD" && value["currencyCode"] !== "CNY") || !record(value["cost"])) return undefined;
  const raw = value["cost"];
  if (Object.keys(raw).some(key => !rateFields.some(field => field === key))) return undefined;
  const cost: Partial<Record<typeof rateFields[number], number>> = {};
  for (const key of rateFields) {
    const rate = raw[key];
    if (rate === undefined) continue;
    if (typeof rate !== "number" || !Number.isFinite(rate) || rate < 0 || rate * 1_000_000 > Number.MAX_SAFE_INTEGER) return undefined;
    cost[key] = rate;
  }
  return Object.keys(cost).length ? { currencyCode: value["currencyCode"], cost } : undefined;
}

const requestFields = new Set<string>(["referencePrice", "requestId", "modelId", ...counters, "fastMode", "requestedAt", "cacheWrite1hTokens"]);

/** Request portions must remain a subset of their actual model's cumulative counters. */
export function parseNativeUsageRequests(value: unknown, models: readonly NativeModelUsage[]): readonly NativeUsageRequest[] | undefined {
  if (!Array.isArray(value) || value.length > 4096) return undefined;
  const seen = new Set<string>(), sums = new Map<string, Record<typeof counters[number], number>>();
  const result: NativeUsageRequest[] = [];
  for (const row of value) {
    if (!record(row) || Object.keys(row).some(key => !requestFields.has(key)) || typeof row["requestId"] !== "string"
      || !row["requestId"] || row["requestId"].length > 512 || /[\u0000-\u0020\u007f]/u.test(row["requestId"]) || seen.has(row["requestId"])
      || typeof row["modelId"] !== "string" || counters.some(key => !integer(row[key]))
      || typeof row["fastMode"] !== "boolean" || !integer(row["requestedAt"]) || row["requestedAt"] > 8_640_000_000_000_000
      || row["cacheWrite1hTokens"] !== undefined && (!integer(row["cacheWrite1hTokens"]) || row["cacheWrite1hTokens"] > (row["cacheWriteTokens"] as number))) return undefined;
    const referencePrice = parseNativeRequestPrice(row["referencePrice"]);
    if (row["referencePrice"] !== undefined && referencePrice === undefined) return undefined;
    const item = row as unknown as NativeUsageRequest, model = models.find(model => model.modelId === item.modelId);
    if (!model || !matchesNativeTotal(item, model)
      || !integer(item.inputTokens + item.cacheReadTokens + item.cacheWriteTokens)) return undefined;
    const sum = sums.get(item.modelId) ?? { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0 };
    for (const key of counters) { sum[key] += item[key]; if (!integer(sum[key]) || sum[key] > model[key]) return undefined; }
    sums.set(item.modelId, sum); seen.add(item.requestId);
    result.push({ requestId: item.requestId, modelId: item.modelId, inputTokens: item.inputTokens, outputTokens: item.outputTokens,
      cacheReadTokens: item.cacheReadTokens, cacheWriteTokens: item.cacheWriteTokens, totalTokens: item.totalTokens,
      fastMode: item.fastMode, requestedAt: item.requestedAt,
      ...(referencePrice === undefined ? {} : { referencePrice }),
      ...(item.cacheWrite1hTokens === undefined ? {} : { cacheWrite1hTokens: item.cacheWrite1hTokens }) });
  }
  return result;
}
