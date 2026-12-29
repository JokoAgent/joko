import { create } from "@bufbuild/protobuf";
import { currentSubscriptionQuotas, ProviderQuotaWeightSchema, subscriptionQuotaPool, subscriptionQuotaText,
  type QuotaCapacity, type SubscriptionQuotaAccount } from "@joko/contracts";
import { describe, expect, it } from "vitest";
import type { ProviderGroupDirectorySource } from "./provider-group-directory.js";
import { quotaSubscription, taskQuotaAccount } from "./task-model-group-quota.js";

const now = Date.UTC(2026, 11, 12), hour = 3600_000;
function account(identity: string, usedPercent: number, measured?: QuotaCapacity, plan?: string, scope?: string): SubscriptionQuotaAccount {
  return { identity, plan, family: "openai", scope, observedAt: now,
    windows: [{ usedPercent, measured, windowMinutes: 10080, resetAt: now + hour }] };
}

describe("task group capacity", () => {
  it("uses a measured account once and keeps scoped windows separate across routes", () => {
    const paid = account("one", 20, { fullUsd: 200 }, "pro");
    const basic = account("two", 80, { fullUsd: 50 }, "plus");
    const pool = subscriptionQuotaPool("study", [account("one", 99), paid, basic, basic], now)!;
    expect(pool).toMatchObject({ accountCount: 2, measuredCount: 2, calibratedCount: 2,
      availablePercent: 68, fullUsd: 250, remainingUsd: 170 });
    expect(subscriptionQuotaPool("study", [paid, { ...paid, scope: "other" }], now)?.accountCount).toBe(2);
    expect(subscriptionQuotaText(pool, "zh-CN", now)).toContain("2 个账户 · 可用 68%");
    expect(subscriptionQuotaText(pool, "en", now + hour)).toBeUndefined();
    expect(currentSubscriptionQuotas([pool, pool], "en", now).values.size).toBe(0);
    expect(JSON.stringify(pool)).not.toMatch(/one|two|plus|openai/);
  });

  it("calibrates a known tier in the same scope and never turns a prior into dollars", () => {
    const paid = account("one", 30, { fullUsd: 400, fullTokens: 400_000 }, "pro");
    const other = account("two", 100, undefined, "plus");
    const pool = subscriptionQuotaPool("group", [paid, other], now)!;
    expect(pool).toMatchObject({ accountCount: 2, measuredCount: 1, calibratedCount: 2,
      availablePercent: 67, fullUsd: 420, remainingUsd: 280, fullTokens: 420_000, usableTokens: 280_000 });
    expect(subscriptionQuotaText(pool, "en", now)).toContain("1/2 measured · ~$280 left this cycle");
    for (const unrelated of [{ ...other, family: "anthropic" }, { ...other, scope: "other" },
      { ...other, windows: [{ usedPercent: 100, windowMinutes: 1440 }] }, { ...other, plan: undefined }]) {
      const partial = subscriptionQuotaPool("group", [paid, unrelated], now)!;
      expect(partial.calibratedCount).toBe(1);
      expect(partial.fullUsd).toBeUndefined();
      expect(partial.remainingTokens).toBeUndefined();
      expect(subscriptionQuotaText({ ...partial, fullUsd: 99, remainingUsd: 33 }, "en", now)).not.toContain("$");
    }
  });

  it("uses token-only observations for weights without manufacturing a cash amount", () => {
    const pool = subscriptionQuotaPool("group", [account("one", 20, { fullWeightedTokens: 100, fullTokens: 120, fullUsd: 50 }),
      account("two", 80, { fullWeightedTokens: 200, fullTokens: 270 })], now)!;
    expect(pool).toMatchObject({ measuredCount: 2, availablePercent: 40, remainingTokens: 150, usableTokens: 150 });
    expect(pool.fullUsd).toBeUndefined();
    expect(pool.recovery[0]).toMatchObject({ atMs: now + hour, deltaPercent: 60, projectedPercent: 100, deltaTokens: 240 });
    expect(pool.recovery[0]?.deltaUsd).toBeUndefined();
  });

  it("keeps the cycle usable while one member can run and clusters only nearby reset times", () => {
    const locked = account("one", 60, { fullUsd: 100 }), active = account("two", 20, { fullUsd: 100 });
    const quota = subscriptionQuotaPool("group", [
      { ...locked, windows: [...locked.windows, { usedPercent: 100, windowMinutes: 300, resetAt: now + 60_000 }] },
      { ...active, windows: active.windows.map(window => ({ ...window, resetAt: now + hour + 20 * 60_000 })) }
    ], now)!;
    expect(quota).toMatchObject({ availablePercent: 60, cyclePercent: 60, shortBlocked: false, validUntilMs: now + 60_000 });
    expect(quota.recovery).toMatchObject([{ atMs: now + hour, deltaPercent: 40, deltaUsd: 80 }]);
    expect(subscriptionQuotaPool("group", [{ ...active, observedAt: now - 11 * 60_000 },
      { ...locked, windows: [{ usedPercent: 2, resetAt: now }] }, account("bad", NaN)], now)).toBeUndefined();
  });

  it("requires live authorized native routes, exact model buckets and unique out-of-band weights", () => {
    const source: ProviderGroupDirectorySource = { key: "key", backendId: "remote", nativeBackendId: "native", nodeId: "other",
      kind: "device", agentKind: "codex", providerId: "test", providerName: "test", displayName: "device", models: [],
      available: true, remotelyEnabled: true, accessKind: "subscription", subscriptionSourceKey: "4".repeat(64), assertCurrent() {} };
    for (const disabled of [{ ...source, available: false }, { ...source, remotelyEnabled: false },
      { ...source, accessKind: "api-key" }, { ...source, kind: "share" as const }, { ...source, remoteGroup: true }]) {
      expect(quotaSubscription(disabled)).toBe(false);
    }
    const primaryWindow = { usedPercent: 20, windowMinutes: 10080 };
    const usage = { providerId: "test", observedAt: now, primaryWindow,
      buckets: [{ id: "text", primaryWindow }, { id: "images", primaryWindow }] };
    const text = create(ProviderQuotaWeightSchema, { bucketId: "text", fullUsd: 15 });
    const images = create(ProviderQuotaWeightSchema, { bucketId: "images", fullUsd: 200 });
    const row = taskQuotaAccount(source, "text", { usage, weights: [text, images] }, now);
    expect(row?.windows).toMatchObject([{ usedPercent: 20, measured: { fullUsd: 15 } }]);
    expect(taskQuotaAccount(source, "text", { usage, weights: [text, text] }, now)?.windows[0]?.measured).toBeUndefined();
    expect(taskQuotaAccount(source, "text", { usage, weights: [images] }, now)?.windows[0]?.measured).toBeUndefined();
    expect(taskQuotaAccount(source, "audio", { usage, weights: [images] }, now)).toBeUndefined();
    expect(taskQuotaAccount(source, "text", { usage: { ...usage, providerId: "other" }, weights: [text] }, now)).toBeUndefined();
  });
});
