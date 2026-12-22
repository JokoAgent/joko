import type { AdapterEventMetadata, UsageSnapshot } from "@joko/core";
import { expect, it } from "vitest";
import { HostedTurnUsage } from "./hosted-turn-usage.js";

const pi: AdapterEventMetadata = { namespace: "pi", fields: { usageTokensComplete: true },
  pi: { rpcEventType: "message_end", payload: { case: "messageLifecycle", value: { kind: "message_end",
    nativeMessageId: "", nativeEntryId: "", parentEntryId: "", role: "assistant", contentIndex: 0 } } } };
const usage = { inputTokens: 7, outputTokens: 3, totalTokens: 14, cacheReadTokens: 3, cacheWriteTokens: 1, cost: 0.02 };
const assistant = { type: "message_complete", role: "assistant", blocks: [], usage } as const;

it("keeps a partial Pi exchange unconfirmed and excludes unrelated messages and cached input", () => {
  const turn = new HostedTurnUsage("original");
  turn.observe({ ...assistant, role: "user" }, pi);
  turn.observe(assistant);
  expect(turn.result()).toBeUndefined();
  turn.observe(assistant, pi);
  expect(turn.result(undefined, false)).toMatchObject({ ...usage, nativeAccounting: { tokensComplete: false } });
  expect(turn.result()).toMatchObject({ ...usage, nativeAccounting: { tokensComplete: true, costComplete: false } });
  turn.observe(assistant, { ...pi, fields: {} });
  turn.observe({ ...assistant, usage: undefined }, pi);
  expect(turn.result()).toMatchObject({ ...usage, nativeAccounting: { tokensComplete: false } });
});

it("uses native cumulative accounting once when supplied", () => {
  const turn = new HostedTurnUsage("another");
  const totals: UsageSnapshot = { ...usage, inputTokens: 97, totalTokens: 104,
    nativeAccounting: { sourceId: "native", tokensComplete: true, costComplete: true, costEstimated: false } };
  turn.observe(assistant, pi);
  expect(turn.result(totals)).toBe(totals);
});

it("charges only closed thread requests, ignoring replay and assistant projections of the same counters", () => {
  const turn = new HostedTurnUsage("codex");
  const first = { ...usage, inputTokens: 97, totalTokens: 104, lastRequestTokens: usage };
  const second = { ...first, inputTokens: 104, outputTokens: 6, cacheReadTokens: 6, cacheWriteTokens: 2, totalTokens: 118 };
  for (const snapshot of [first, first, second, first]) {
    turn.observe({ type: "usage", usage: snapshot });
    turn.observe({ ...assistant, usage: snapshot });
  }
  expect(turn.result(second)).toMatchObject({ inputTokens: 14, outputTokens: 6, cacheReadTokens: 6, cacheWriteTokens: 2,
    totalTokens: 28, cost: 0, nativeAccounting: { tokensComplete: true, costComplete: false } });
  turn.observe({ type: "usage", usage: { ...usage, inputTokens: 110, totalTokens: 124 } });
  expect(turn.result()).toMatchObject({ nativeAccounting: { tokensComplete: false } });
});
