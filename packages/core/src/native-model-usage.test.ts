import { expect, it } from "vitest";
import { parseNativeRequestPrice, parseNativeUsageRequests } from "./native-model-usage.js";

const tokens = { modelId: "actual", inputTokens: 7, outputTokens: 6, cacheReadTokens: 1, cacheWriteTokens: 0, totalTokens: 14 };
const models = [{ ...tokens, cost: 0, tokensComplete: true, costComplete: false }];
const request = { ...tokens, requestId: "request", requestedAt: 123, fastMode: false };

it("preserves explicit zero and missing engine rates without trusting a mutable snapshot", () => {
  const price = { currencyCode: "CNY", cost: { input: 0, output: 1.5 } };
  const captured = parseNativeUsageRequests([{ ...request, referencePrice: price }], models);
  price.cost.output = 7;
  expect(captured).toStrictEqual([{ ...request, referencePrice: { currencyCode: "CNY", cost: { input: 0, output: 1.5 } } }]);
  expect(parseNativeUsageRequests([request], models)).toStrictEqual([request]);
});

it("rejects malformed, oversized and unrelated engine quotes", () => {
  for (const referencePrice of [
    { currencyCode: "EUR", cost: { input: 1 } }, { currencyCode: "USD", cost: {} },
    { currencyCode: "USD", cost: { input: 1, unknown: 1 } }, { currencyCode: "CNY", cost: { output: 1 }, extra: "route" },
    ...[-1, NaN, Infinity, Number.MAX_SAFE_INTEGER, "free", null].map(input => ({ currencyCode: "USD", cost: { input, output: 7 } }))
  ]) {
    expect(parseNativeRequestPrice(referencePrice)).toBeUndefined();
    expect(parseNativeUsageRequests([{ ...request, referencePrice }], models)).toBeUndefined();
  }
});
