import { create } from "@bufbuild/protobuf";
import { UsageHistorySchema } from "@joko/contracts";
import { describe, expect, it } from "vitest";
import { chooseUsageComputer, usageWeek, type UsageReading } from "./mobile-usage-choice";

const now = Date.parse("2026-03-16T13:00:00Z");
const day = 86_400_000;
const row = (key: string, tokens?: bigint, accounts = 1, receivedAt = now): UsageReading =>
  ({ key, accounts, tokens: tokens?.toString(), receivedAt });

describe("automatic usage source", () => {
  it("uses the last seven UTC dates once each, keeping only today's model buckets and exact large counts", () => {
    const ledger = create(UsageHistorySchema, { generatedAt: { seconds: BigInt(now / 1000) },
      days: Array.from({ length: 7 }, (_, index) => ({ day: "2026-03-" + (10 + index), usage: { totalTokens: 10n } })),
      modelDaily: [{ day: "2026-03-15" }, { day: "2026-03-16" }] });
    ledger.days[6]!.usage!.totalTokens = 9_007_199_254_740_999n;
    expect(usageWeek(ledger, now)).toMatchObject({ tokens: "9007199254741059", today: {
      days: [{ day: "2026-03-16" }], modelDaily: [{ day: "2026-03-16" }] } });
    expect(usageWeek(ledger, now + day)).toBeUndefined();
    expect(usageWeek(ledger, now - 60_001)).toBeUndefined();
    ledger.days[0]!.day = "2026-03-11";
    expect(usageWeek(ledger, now)).toBeUndefined();
    ledger.days.shift();
    expect(usageWeek(ledger, now)).toBeUndefined();
  });

  it("uses accounts within the exact 80% boundary, favors measured zero over missing, then usage and stable order", () => {
    const top = 50_000_000_000_000_005n, cutoff = 40_000_000_000_000_004n;
    const readings = [row("below", cutoff - 1n, 77), row("peak", top), row("near", cutoff, 2), row("mirror", cutoff, 2)];
    expect(chooseUsageComputer(undefined, readings, now)?.shown.key).toBe("near");
    expect(chooseUsageComputer(undefined, [...readings, row("more", top - 1n, 2)], now)?.shown.key).toBe("more");
    expect(chooseUsageComputer(undefined, [row("empty", undefined, 77), row("zero", 0n)], now)?.shown.key).toBe("zero");
  });

  it("counts a strictly busier challenger only once per local date, resets on recovery and switches on day three", () => {
    const observe = (index: number, tokens: bigint) => [row("usual", 80n, 1, now + day * index), row("other", tokens, 1, now + day * index)];
    let choice = chooseUsageComputer(undefined, observe(0, 0n), now)!.choice;
    for (const [index, amount, behind] of [[1, 101, 1], [1, 110, 1], [2, 100, 0], [3, 160, 1], [4, 101, 2], [5, 101, 0]] as const) {
      choice = chooseUsageComputer(choice, observe(index, BigInt(amount)), now + day * index)!.choice;
      expect(choice).toMatchObject({ key: index === 5 ? "other" : "usual", behindDays: behind });
    }
  });

  it("never displays a saved score as a live answer, and retires a preference more than seven days old", () => {
    const usual = chooseUsageComputer(undefined, [row("usual", 120n)], now)!.choice;
    expect(chooseUsageComputer(usual, [], now)).toBeUndefined();
    const fallback = [row("live", 30n, 1, now + 7 * day)];
    expect(chooseUsageComputer(usual, fallback, now + 7 * day)).toMatchObject({
      choice: { key: "usual", receivedAt: now }, shown: { key: "live" } });
    expect(chooseUsageComputer(usual, fallback, now + 7 * day + 1)?.choice.key).toBe("live");
  });
});
