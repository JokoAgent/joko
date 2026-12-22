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
