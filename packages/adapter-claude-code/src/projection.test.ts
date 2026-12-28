import { expect, it } from "vitest";
import { SafeProjection } from "./projection.js";

it("keeps the original Claude model denial distinct from credential, rate and parameter errors", () => {
  const projection = new SafeProjection([]);
  const denied = "Access to Anthropic models is not allowed for this account.";
  for (const [status, category, detail, code] of [
    [400, "invalid_request", denied, "CLAUDE_CODE_MODEL_ACCESS_DENIED"],
    [403, "authentication_failed", "User not allowed to access model private", "CLAUDE_CODE_MODEL_ACCESS_DENIED"],
    [undefined, "api_error", 'API Error: 403 {"error":{"code":"user_model_access_denied"}}', "CLAUDE_CODE_MODEL_ACCESS_DENIED"],
    [undefined, "authentication_failed", 'API Error: 400 {"error":{"message":"' + denied + '"}}', "CLAUDE_CODE_MODEL_ACCESS_DENIED"],
    [400, "invalid_request", "max_tokens is too large", "INVALID_REQUEST"],
    [401, "authentication_failed", "API Error: 403 " + denied, "CLAUDE_CODE_AUTHENTICATION_FAILED"],
    [403, "authentication_failed", "Invalid API key", "CLAUDE_CODE_AUTHENTICATION_FAILED"],
    [429, "rate_limit", denied, "CLAUDE_CODE_PROVIDER_UNAVAILABLE"],
    [undefined, "unknown", "API Error: 429 " + denied, "CLAUDE_CODE_EXECUTION_FAILED"]
  ] as const) {
    const outcome = projection.result({ subtype: "error_during_execution", is_error: true, api_error_status: status },
      undefined, category, detail);
    expect(outcome.error?.code).toBe(code);
    expect(JSON.stringify(outcome)).not.toContain("private");
  }
});

it("preserves an SDK invalid request as a deterministic failure for route selection", () => {
  const projection = new SafeProjection([]);
  for (const [result, assistantError] of [
    [{ subtype: "error_during_execution", is_error: true }, "invalid_request"],
    [{ subtype: "success", is_error: true, api_error_status: 400 }, "unknown"],
    [{ subtype: "success", is_error: true, result: "API Error: 400" }, "unknown"],
    [{ subtype: "success", is_error: true, result: "  API Error: 400: Bad Request" }, "api_error"],
    [{ subtype: "error_during_execution", is_error: true, errors: ["API Error: 400 {\"type\":\"error\",\"error\":{\"param\":\"context_length\"}}"] }, undefined]
  ] as const) {
    expect(projection.result(result, undefined, assistantError).error).toMatchObject({ code: "INVALID_REQUEST", retryable: false });
  }
  expect(projection.result({ subtype: "success", is_error: true, result: "HTTP 400" }, undefined, "unknown").error?.code).toBe("CLAUDE_CODE_EXECUTION_FAILED");
  expect(projection.result({ subtype: "success", is_error: true, result: "API Error: 4000" }, undefined, "unknown").error?.code).toBe("CLAUDE_CODE_EXECUTION_FAILED");
});

it("detects prompt context overflow before generic 400/invalid_request mapping and keeps max_output_tokens distinct", () => {
  const projection = new SafeProjection([]);
  for (const [result, assistantError, assistantErrorText] of [
    [
      { subtype: "error_during_execution", is_error: true, result: "API Error: 400 {\"error\":{\"message\":\"prompt is too long: 210000 tokens > 200000 maximum\"}}" },
      "invalid_request",
      undefined
    ],
    [
      { subtype: "success", is_error: true, api_error_status: 400, result: "API Error: 400 {\"error\":{\"code\":\"context_length\",\"message\":\"Context window exceeded\"}}" },
      "unknown",
      undefined
    ],
    [
      { subtype: "success", is_error: true, errors: ["{\"error\":{\"type\":\"context_length\"}}"] },
      "unknown",
      undefined
    ],
    [
      { subtype: "error_during_execution", is_error: true },
      "invalid_request",
      "API Error: 400 {\"error\":{\"type\":\"exceed_context_size_error\",\"message\":\"request (12000 tokens) exceeds the available context size (8192 tokens)\"}}"
    ],
    [
      { subtype: "success", is_error: true, result: "request (9000 tokens) exceeds the available context size (4096 tokens)" },
      "unknown",
      undefined
    ]
  ] as const) {
    expect(projection.result(result, undefined, assistantError, assistantErrorText).error).toMatchObject({
      code: "CLAUDE_CODE_CONTEXT_LIMIT",
      retryable: false
    });
  }

  expect(projection.result({ subtype: "error_during_execution", terminal_reason: "max_output_tokens", is_error: true }, undefined).error).toMatchObject({
    code: "OUTPUT_LIMIT",
    retryable: false
  });
  expect(projection.result({ subtype: "error_during_execution", is_error: true }, undefined, "max_output_tokens").error).toMatchObject({
    code: "OUTPUT_LIMIT",
    retryable: false
  });
  expect(projection.result({
    subtype: "success",
    is_error: true,
    result: "API Error: 400 {\"error\":{\"message\":\"max_output_tokens exceeds the limit of 8192\"}}"
  }, undefined, "unknown").error).toMatchObject({
    code: "INVALID_REQUEST",
    retryable: false
  });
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
