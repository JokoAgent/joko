import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { expect, it } from "vitest";
import { ProviderSharingInsightsSchema, ProviderSharingOwnerTokenLimitSchema, ProviderSharingService, type ProviderSharingInsights } from "./gen/joko/v1/provider_sharing_pb.js";
import { projectProviderSharingInsights } from "./provider-sharing-insights.js";

it("keeps all v1 owner token limit fields binary compatible across separate read and write responses", () => {
  const { getProviderShareOwnerTokenLimit: read, setProviderShareOwnerTokenLimit: write } = ProviderSharingService.method;
  expect(read.output.typeName).not.toBe(write.output.typeName);
  for (const limit of [undefined, 1_000_000_000_000n]) {
    const status = create(ProviderSharingOwnerTokenLimitSchema, { account: { backendId: "native", providerId: "source",
      backendInstanceGeneration: 7n }, revision: 9n, state: "recorded", windowStart: "2026-03-01", windowEnd: "2026-03-31",
      nextWindowAtMs: 1774998000000n, usedTokens: 0n, limitTokens: limit, blocked: true });
    const data = toBinary(ProviderSharingOwnerTokenLimitSchema, status);
    for (const output of [read.output, write.output]) {
      const current = fromBinary(output, data);
      expect(current).toEqual({ ...status, $typeName: output.typeName });
      expect(fromBinary(ProviderSharingOwnerTokenLimitSchema, toBinary(output, current))).toEqual(status);
    }
  }
});

function original() {
  return create(ProviderSharingInsightsSchema, {
    visibility: { quota: false, usage: false }, usageStatus: "ready", quotaStatus: "ready",
    coverageStart: "2026-03-01", accounts: [{ state: "unlimited" }],
    days: [{ day: "2026-03-08", modelId: "private", inputTokens: 100n }],
    memberBudget: { state: "recorded", enabled: true, windowStart: "2026-03-02", windowEnd: "2026-03-08",
      nextWindowAtMs: BigInt(Date.parse("2026-03-09T04:00:00Z")), totalTokens: 100n, recommendedModel: "small",
      rules: [{ rule: { id: "original", modelId: "chatgpt/large", maxPercent: 35 },
        tokens: 35n, usedPercent: 35, blocked: true, wouldBlock: true }] }
  });
}

function received(input: ProviderSharingInsights) {
  return fromBinary(ProviderSharingInsightsSchema, toBinary(ProviderSharingInsightsSchema, input));
}

it("keeps a shared currency separate from the amount and never discloses a hidden model window", () => {
  const project = (balance: string, currencyCode: string, quota = true) => projectProviderSharingInsights(received(create(
    ProviderSharingInsightsSchema, { visibility: { quota }, usageStatus: "disabled", quotaStatus: "ready",
      accounts: [{ state: "ready", usage: { providerId: "shared-provider", observedAt: { seconds: 2n },
        credits: { balance, currencyCode }, buckets: [{ id: "window-1", scoped: true, primaryWindow: { usedPercent: 35 } }] } }]
    })));
  expect(project("40.50", "CNY").accounts[0]?.usage).toMatchObject({
    credits: { balance: "40.50", currencyCode: "CNY" }, buckets: [{ scoped: true, primaryWindow: { usedPercent: 35 } }]
  });
  expect(project("0", "USD").accounts[0]?.usage?.credits?.balance).toBe("0");
  expect(project("40.50", "CNY", false).accounts).toEqual([]);
  for (const [amount, code] of [["40.50 CNY", "CNY"], ["1", "private-name"], ["-4", "USD"], ["", "USD"]] as const)
    expect(() => project(amount, code)).toThrow("quota is invalid");
});

it("publishes only a valid active 30-day limit even with usage details disabled", () => {
  const source = original();
  const limit = { state: "recorded", windowStart: "2026-02-07", windowEnd: "2026-03-08",
    nextWindowAtMs: 1773028800000n, usedTokens: 10n, limitTokens: 10n, blocked: true };
  const project = (change: Partial<typeof limit>) => projectProviderSharingInsights(received(create(ProviderSharingInsightsSchema,
    { visibility: source.visibility, days: source.days, memberBudget: source.memberBudget, memberTokenLimit: { ...limit, ...change } })));
  expect(project({})).toMatchObject({ days: [], accounts: [], memberTokenLimit: limit });
  expect(project({ state: "empty", usedTokens: 0n, blocked: false }).memberTokenLimit?.usedTokens).toBe(0n);
  expect(project({ state: "unavailable", usedTokens: undefined }).memberTokenLimit?.blocked).toBe(true);
  for (const change of [{ windowStart: "2026-02-08" }, { windowEnd: "2026-02-30" }, { blocked: false }, { usedTokens: undefined },
    { usedTokens: BigInt(Number.MAX_SAFE_INTEGER) + 1n }, { limitTokens: undefined }, { limitTokens: 0n },
    { limitTokens: 1_000_000_000_001n, blocked: false }, { state: "unavailable", usedTokens: undefined, blocked: false }]) {
    expect(() => project(change)).toThrow(/token limit/u);
  }
});

it("keeps the original member's limit at equality without publishing hidden usage or changing the wire receipt", () => {
  const wire = received(original());
  const view = projectProviderSharingInsights(wire);
  expect(view).toMatchObject({ accounts: [], quotaStatus: "disabled", days: [], coverageStart: "", usageStatus: "disabled",
    memberBudget: { recommendedModel: "small", rules: [{ tokens: 35n, usedPercent: 35, blocked: true }] } });
  expect(wire.days[0]?.modelId).toBe("private");
  expect(wire.accounts).toHaveLength(1);
  view.memberBudget!.rules[0]!.rule!.maxPercent = 100;
  expect(wire.memberBudget!.rules[0]!.rule!.maxPercent).toBe(35);
});

it("distinguishes empty from unavailable usage and never pauses a 100% rule", () => {
  for (const available of [true, false]) {
    const input = original(), status = input.memberBudget!, row = status.rules[0]!;
    status.state = available ? "empty" : "unavailable";
    status.totalTokens = row.tokens = available ? 0n : undefined;
    row.usedPercent = undefined;
    row.blocked = row.wouldBlock = !available;
    expect(projectProviderSharingInsights(received(input)).memberBudget).toEqual(status);
    row.rule!.maxPercent = 100;
    row.blocked = row.wouldBlock = false;
    expect(projectProviderSharingInsights(received(input)).memberBudget).toEqual(status);
  }
});

it.each(["draft", "missing rule", "alias duplicate", "wrong ratio", "overcharged", "paused recommendation", "short window", "false admission"])(
  "rejects a conflicting member limit from a peer (%s)", conflict => {
    const input = original(), status = input.memberBudget!, row = status.rules[0]!;
    switch (conflict) {
      case "draft": status.enabled = false; break;
      case "missing rule": row.rule = undefined; break;
      case "alias duplicate": status.rules.push({ ...row, rule: { ...row.rule!, id: "another", modelId: "large" } }); break;
      case "wrong ratio": row.usedPercent = 34.99; break;
      case "overcharged": status.rules.push({ ...row, rule: { ...row.rule!, id: "second", modelId: "medium" }, tokens: 66n, usedPercent: 66 }); break;
      case "paused recommendation": status.recommendedModel = "large"; break;
      case "short window": status.windowStart = "2026-03-03"; break;
      case "false admission": row.blocked = row.wouldBlock = false; break;
    }
    expect(() => projectProviderSharingInsights(received(input))).toThrow("member limits are invalid");
  }
);
