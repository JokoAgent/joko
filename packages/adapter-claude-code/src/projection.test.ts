import { expect, it } from "vitest";
import { SafeProjection } from "./projection.js";

it("preserves an SDK invalid request as a deterministic failure for route selection", () => {
  const projection = new SafeProjection([]);
  for (const [result, assistantError] of [
    [{ subtype: "error_during_execution", is_error: true }, "invalid_request"],
    [{ subtype: "success", is_error: true, api_error_status: 400 }, "unknown"]
  ] as const) {
    expect(projection.result(result, undefined, assistantError).error).toMatchObject({ code: "INVALID_REQUEST", retryable: false });
  }
  expect(projection.result({ subtype: "success", is_error: true, result: "HTTP 400" }, undefined, "unknown").error?.code).toBe("CLAUDE_CODE_EXECUTION_FAILED");
});

it("keeps generation usage separate from normalized inclusive accounting and absent current observations", () => {
  const projection = new SafeProjection([]);
  const native = { inputTokens: 12, outputTokens: 6, cacheReadTokens: 1000, cacheWriteTokens: 200, totalTokens: 1218, cost: 0,
    nativeAccounting: { sourceId: "query", tokensComplete: false, costComplete: false, costEstimated: true } };
  const envelope = { subtype: "success", usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 1000, cache_creation_input_tokens: 200 }, duration_api_ms: 100,
    total_cost_usd: 2, modelUsage: { root: { inputTokens: 1000, outputTokens: 500, contextWindow: 200_000 } } };
  expect(projection.result(envelope, native)).toMatchObject({ usage: { totalTokens: 1218, cost: 0, contextWindow: 200_000 },
    messageUsage: { totalTokens: 1215, cost: 0 }, durationMs: 100 });
  expect(projection.result(envelope, undefined).usage).toBeUndefined();
});
