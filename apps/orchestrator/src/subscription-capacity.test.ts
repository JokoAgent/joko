import { create } from "@bufbuild/protobuf";
import * as contract from "@joko/contracts";
import { OperationalStore, type UsageObservationResult } from "@joko/store";
import { describe, expect, it } from "vitest";
import { toGroupAccountUsage } from "./provider-group-wire.js";
import { SubscriptionCapacity } from "./subscription-capacity.js";
import { bookCapacity, estimateCapacity, observeCapacity, type CapacityWindow } from "./subscription-capacity-estimate.js";

const start = Date.parse("2026-03-01T00:00:00Z");
function usage(amount = 1): UsageObservationResult {
  return { changed: true, day: "2026-03-01", costMicros: amount * 1_000_000, costComplete: amount > 0, estimated: true,
    totalTokens: 100, inputTokens: 50, outputTokens: 10, cacheReadTokens: 30, cacheWriteTokens: 10 };
}
const observe = (window: CapacityWindow | undefined, used: number, elapsed: number, running = false, tracker = "original",
  reset = start + 300 * 60_000, minutes = 300) =>
  observeCapacity(window, { used, minutes, reset, at: start + elapsed, running, tracker, integer: true });

describe("subscription window estimates", () => {
  it("learns from the original account's local deltas, separates resets and never turns a partial price into USD", () => {
    let window = observe(undefined, 20, 0);
    window = observe(window, 35, 1000);
    expect(estimateCapacity(window, 35, start + 1000)).toMatchObject({ status: "warming", sampleCount: 0 });
    bookCapacity(window, start + 1200, start + 1000, usage(), "USD");
    window = observe(window, 39, 1300);
    expect(window.samples).toHaveLength(0);
    window = observe(window, 40, 1400);
    expect(estimateCapacity(window, 40, start + 1400)).toMatchObject({ status: "warming", sampleCount: 1, observedDeltaPercent: 5 });
    bookCapacity(window, start + 1500, start + 1400, usage(), "USD");
    window = observe(window, 45, 1600);
    expect(estimateCapacity(window, 45, start + 1600)).toMatchObject({ status: "ready", sampleCount: 2, fullUsd: 20,
      fullTokens: 2000, fullWeightedTokens: 2310, remainingUsd: 11, remainingTokens: 1100, cacheReadRatio: 0.3 });
    const reset = observe(window, 1, 2000, false, "original", start + 600 * 60_000);
    expect(estimateCapacity(reset, 1, start + 2000)).toMatchObject({ status: "ready", fullUsd: 20, currentWindowUsd: 0 });
    expect(observe(reset, 3, 1999)).toBe(reset);
    expect(observe(reset, 1, 2100, false, "original", start + 600 * 60_000, 10_080).samples).toHaveLength(0);
    expect(estimateCapacity(reset, 1, start + 46 * 86_400_000)).toMatchObject({ status: "warming", sampleCount: 0 });
    for (const [amount, currency] of [[0, "USD"], [1, "CNY"]] as const) {
      const partial = observe(undefined, 0, 0);
      bookCapacity(partial, start + 100, start, usage(), "USD");
      bookCapacity(partial, start + 200, start + 100, usage(amount), currency);
      const projection = estimateCapacity(observe(partial, 20, 300), 20, start + 300);
      expect(projection).toMatchObject({ status: "ready", fullTokens: 1000, remainingTokens: 800, fullWeightedTokens: 1155 });
      expect(projection.fullUsd).toBeUndefined();
    }
  });

  it("holds an open cut until active turns settle, apportions a crossing turn and drops unprovable restart state", () => {
    let window = observe(undefined, 0, 0);
    bookCapacity(window, start + 100, start, usage(), "USD");
    window = observe(window, 10, 200, true);
    expect(window.samples).toHaveLength(0);
    expect(window.split?.spend.usd).toBe(1);
    bookCapacity(window, start + 300, start + 100, usage(2), "USD");
    expect(window.split?.spend.usd).toBe(2);
    expect(window.spend.usd).toBe(1);
    const restarted = observe(window, 15, 400, false, "restarted");
    expect(restarted.samples).toHaveLength(0);
    expect(restarted.spend.usd).toBe(0);
    const completed = observe(window, 15, 400);
    expect(estimateCapacity(completed, 15, start + 400)).toMatchObject({ status: "ready", sampleCount: 2, fullUsd: 20,
      remainingUsd: 17, currentWindowUsd: 3 });
  });

  it("rejects outliers, retains at most 24 samples, and ignores stale readings and duplicate usage", () => {
    let window = observe(undefined, 0, 0);
    let elapsed = 0;
    for (let i = 0; i < 30; i++) {
      if (i % 5 === 0) window = observe(window, 0, ++elapsed);
      expect(bookCapacity(window, start + ++elapsed, start, usage(i === 29 ? 200 : 1), "USD")).toBe(true);
      const duplicate = { ...usage(), changed: false };
      expect(bookCapacity(window, start + elapsed, start, duplicate, "USD")).toBe(false);
      window = observe(window, 20 * (i % 5 + 1), ++elapsed);
    }
    expect(window.samples).toHaveLength(24);
    expect(estimateCapacity(window, 30, start + elapsed)).toMatchObject({ sampleCount: 23, fullUsd: 5, remainingUsd: 3.5 });
    expect(bookCapacity(window, start + 400 * 60_000, start, usage(), "USD")).toBe(false);
  });

  it("persists only opaque source keys and numeric windows, scopes models and discards a rotated or unproved source", async () => {
    const store = new OperationalStore(":memory:");
    let active = "private-original";
    const open = () => new SubscriptionCapacity({ store, ownerId: "owner", running: () => false, capture: async () => {
      const id = active;
      return id ? { fingerprint: id, assertCurrent() { if (id !== active) throw new Error("changed"); } } : undefined;
    } });
    const now = Date.now() + 100;
    const snapshot = (usedPercent: number) => ({ providerId: "provider", observedAt: now + usedPercent, planType: "private-plan",
      primaryWindow: { usedPercent, windowMinutes: 300 }, secondaryWindow: { usedPercent, windowMinutes: 10_080 },
      buckets: [{ id: "another-model", primaryWindow: { usedPercent, windowMinutes: 300 } }],
      modelWindows: [{ modelId: "private-model", displayName: "private", window: { usedPercent, windowMinutes: 300 } }] });
    let service = open();
    const read = (used: number) => service.read("backend", "provider", undefined, async () => snapshot(used));
    try {
      expect((await read(10))?.primaryWindow?.capacity?.status).toBe("warming");
      service.record({ backendId: "backend", providerId: "provider", modelId: "private-model", measuredAt: now + 15,
        startedAt: now + 10, usage: usage(), currency: "USD" });
      const next = (await read(30))!;
      expect(next.primaryWindow?.capacity?.fullUsd).toBe(5);
      expect(next.modelWindows?.[0]?.window.capacity?.fullUsd).toBe(5);
      expect(next.buckets?.[0]?.primaryWindow?.capacity?.status).toBe("warming");
      const observed = store.listSettings("service", "subscription-window-capacity");
      expect(service.inspect("backend", snapshot(30)).primaryWindow?.capacity?.fullUsd).toBe(5);
      expect(service.inspect("backend", snapshot(40)).primaryWindow?.capacity).toBeUndefined();
      expect(service.inspect("backend", snapshot(30)).primaryWindow?.capacity?.remainingUsd).toBe(3.5);
      expect(store.listSettings("service", "subscription-window-capacity")).toEqual(observed);
      expect(toGroupAccountUsage(next).primaryWindow?.capacity).toBeUndefined();
      expect(toGroupAccountUsage(next, true).secondaryWindow?.capacity?.remainingUsd).toBe(3.5);
      const guest = contract.projectProviderSharingInsights(create(contract.ProviderSharingInsightsSchema, {
        visibility: { quota: true }, quotaStatus: "ready", usageStatus: "disabled", accounts: [{ state: "ready", usage: toGroupAccountUsage(next, true) }]
      }));
      expect(guest.accounts[0]?.usage?.primaryWindow?.capacity).toBeUndefined();
      expect(guest.accounts[0]?.usage?.modelWindows[0]?.window?.capacity).toBeUndefined();
      expect(guest.accounts[0]?.usage?.primaryWindow?.usedPercent).toBe(30);
      expect(JSON.stringify(store.listSettings("service", "subscription-window-capacity").map(item => [item.key, item.value]))).not.toContain("private");
      service = open();
      expect((await read(30))?.primaryWindow?.capacity?.fullUsd).toBe(5);
      expect(await service.read("backend", "provider", undefined, async () => { active = "replacement"; return snapshot(50); })).toBeUndefined();
      expect((await read(50))?.primaryWindow?.capacity?.status).toBe("warming");
      active = "";
      expect((await read(60))?.primaryWindow?.capacity).toBeUndefined();
    } finally { store.close(); }
  });
});
