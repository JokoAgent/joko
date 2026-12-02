import type { UsageSnapshot } from "@joko/core";
import type { JsonObject, JsonValue } from "./protocol.js";

export type CodexTokenCounts = Pick<UsageSnapshot, "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens" | "totalTokens">;
export const codexTokenKeys = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "totalTokens"] as const;

export function finiteToken(value: JsonValue | undefined): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

export function codexTokenCounts(native: JsonObject): CodexTokenCounts {
  const input = finiteToken(native["inputTokens"]);
  const outputTokens = finiteToken(native["outputTokens"]);
  const cacheReadTokens = finiteToken(native["cachedInputTokens"]);
  const cacheWriteTokens = finiteToken(native["cacheWriteInputTokens"]);
  return {
    inputTokens: Math.max(0, input - cacheReadTokens - cacheWriteTokens),
    outputTokens, cacheReadTokens, cacheWriteTokens,
    totalTokens: finiteToken(native["totalTokens"]) || input + outputTokens
  };
}
