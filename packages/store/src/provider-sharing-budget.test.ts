import { expect, it } from "vitest";
import { OperationalStore } from "./operational-store.js";
import { ProviderGroupUsageStore, usageLocalDay } from "./provider-group-usage-store.js";
import { validateProviderSharingBudget, type ProviderSharingBudget } from "./provider-sharing-store.js";

it("keeps local midnight distinct from UTC rollup across the DST change and settlement replay", () => {
  const database = new OperationalStore(":memory:");
  try {
    const ledger = new ProviderGroupUsageStore(database, "provider-sharing:node");
    const group = { backendId: "native", providerId: "provider" };
    const attribution = { group, ...group, partyId: "member", memberKey: "share", partyName: "Member", nodeId: "node", nodeName: "Host", agentKind: "native", modelId: "model" };
    const record = (at: number, tokens: number, partyId = "member") => {
      const id = String(at);
      ledger.capture(id, [{ ...attribution, partyId }]);
      const summary = { inputTokens: tokens, outputTokens: 2, totalTokens: tokens + 2, cacheReadTokens: 0, cacheWriteTokens: 0,
        costMicros: 0, estimated: false, tokensComplete: true, costComplete: false };
      expect(ledger.finish(id, summary, at)).toBe(true);
      expect(ledger.finish(id, summary, at)).toBe(false);
    };
    const start = new Date(2026, 2, 8).getTime(), end = new Date(2026, 2, 15).getTime();
    if (process.env["TZ"] === "America/New_York") expect(end - start).toBe(167 * 3600000);
    record(start - 1, 200);
    record(start, 5);
    record(start + 1, 500, "stranger");
    record(end - 1, 10);
    record(end, 50);
    const reloaded = new ProviderGroupUsageStore(database, "provider-sharing:node");
    const window = { start: usageLocalDay(start), end: usageLocalDay(end - 1) };
    expect(window).toEqual({ start: "2026-03-08", end: "2026-03-14" });
    const inWindow = reloaded.rows({ group, memberWindow: window, partyId: "member" });
    expect(inWindow.map(row => row.inputTokens).sort((a, b) => a - b)).toEqual([5, 10]);
    const utc = reloaded.rows({ group, partyId: "member" });
    expect(utc.reduce((sum, row) => sum + row.inputTokens, 0)).toBe(265);
    expect(new Set(utc.map(row => row.day)).size).toBe(utc.length);
    if (process.env["TZ"] === "America/New_York") expect(utc.map(row => row.inputTokens).sort((a, b) => a - b)).toEqual([60, 205]);
    const mirror = new ProviderGroupUsageStore(database, "mirror");
    mirror.replaceReported("node", 1n, "2026-03-01", reloaded.localRows("2026-03-01"));
    expect(mirror.rows({ group, memberWindow: window })).toEqual([]);
    expect(mirror.rows({ group, partyId: "member" })).toHaveLength(utc.length);
  } finally { database.close(); }
});

it("bounds member rules, rejects duplicate rule identities, bridge aliases and non-integer percentages", () => {
  const rule = { id: "original", modelId: "model", maxPercent: 1 };
  const policy: ProviderSharingBudget = { basis: "member-input-output-7d", enabled: false, recommendedModel: "", rules: [rule] };
  const rules = Array.from({ length: 32 }, (_, index) => ({ id: String(index), modelId: "model-" + index, maxPercent: 100 }));
  expect(() => validateProviderSharingBudget({ ...policy, rules })).not.toThrow();
  for (const invalid of [[...rules, rule], [rule, { ...rule, modelId: "other" }], [rule, { ...rule, id: "other", modelId: "chatgpt/model" }],
    [rule, { ...rule, id: "other", modelId: "xai/model" }], ...[0, 0.1, 101, NaN].map(maxPercent => [{ ...rule, maxPercent }])]) {
    expect(() => validateProviderSharingBudget({ ...policy, rules: invalid })).toThrow();
  }
});
