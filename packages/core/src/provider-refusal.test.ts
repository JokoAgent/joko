import { expect, it } from "vitest";
import { isProviderRefusalError, isProviderRefusalStop } from "./provider-refusal.js";

it.each([
  'API Error: 400 {"error":{"message":"Output blocked by content filtering policy"}}',
  "400: " + JSON.stringify({ message: JSON.stringify({ error: { code: "content_policy_violation" } }) }),
  'SDK API request failed: This request was flagged for possible cybersecurity risk. (HTTP 400, retry 1/2)',
  "Error: Opus 5.5's safeguards flagged this message. Details omitted.",
  'GoogleGenerativeAI Error: Candidate was blocked due to FinishReason.SAFETY',
  'Provider finish_reason: content_filter',
  'Response incomplete: content_filter',
  'Provider stopped with: GUARDRAIL_INTERVENED',
  '400 {"error":{"code":"1301","message":"系统检测到输入或生成内容可能包含不安全或敏感内容"}}',
  '{"choices":[{"content_filter_results":{"review":{"filtered":true}}}]}',
  '{"promptFeedback":{"blockReason":"SAFETY"}}',
  '{"candidates":[{"finishReason":"IMAGE_PROHIBITED_CONTENT"}]}'
])("recognizes the upstream refusal diagnostic %s", diagnostic => {
  expect(isProviderRefusalError(diagnostic)).toBe(true);
});

it.each([
  'Tool failed reading {"error":{"code":"content_policy_violation"}}',
  'Error: note about Output blocked by content filtering policy',
  '400 {"error":{"code":"invalid_request","request":{"stop_reason":"refusal"}}}',
  '{"choices":[{"finish_reason":"stop","content_filter_results":{"review":{"filtered":false}}}]}',
  '{"stop_details":{"category":"refusal"}}',
  'HTTP 429 Too Many Requests', 'Provider stopped with: OTHER', 'content_filter', 'Permission denied'
])("rejects unrelated diagnostics %s", diagnostic => {
  expect(isProviderRefusalError(diagnostic)).toBe(false);
});

it("distinguishes native stop codes from unstructured prose", () => {
  expect(isProviderRefusalStop(" content_FILTER ")).toBe(true);
  expect(isProviderRefusalStop("the content_filter field")).toBe(false);
  expect(isProviderRefusalStop("tool_use")).toBe(false);
});
