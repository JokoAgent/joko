import { create } from "@bufbuild/protobuf";
import { AuthenticationState, CapabilitySupport, ProviderAccountUsageSnapshotSchema, ProviderDescriptorSchema, ProviderSharingInsightsSchema,
  ProviderSharingReceivedSchema, UsageHistorySchema, capabilityNames, type ProviderSharingReceived } from "@joko/contracts";
import { describe, expect, it } from "vitest";
import { mobileComputerUsage, mobileUsageTokenCard, type MobileComputerUsageSnapshot, type MobileUsageComputer } from "./mobile-computer-usage";

const now = Date.parse("2026-03-16T00:02:00Z");
const timestamp = (ms: number) => ({ seconds: BigInt(Math.floor(ms / 1000)), nanos: ms % 1000 * 1_000_000 });
const provider = create(ProviderDescriptorSchema, { backendId: "native", providerId: "provider", displayName: "Same plan",
  authenticationState: AuthenticationState.AUTHENTICATED, version: { generation: 1n, revision: { value: 3n } },
  capabilities: { schemaVersion: "joko.provider.v1", capabilities: [{ name: capabilityNames.providerAccountUsage, support: CapabilitySupport.SUPPORTED }] } });
function computer(profileId: string, ...receivedShares: ProviderSharingReceived[]): MobileUsageComputer {
  return { profileId, source: { key: profileId + ":original-owner-and-catalog", providers: [provider] }, receivedShares };
}
function snapshot(profileId: string, data: Partial<MobileComputerUsageSnapshot> = {}): MobileComputerUsageSnapshot {
  return { sourceKey: profileId + ":original-owner-and-catalog", receivedAt: now, ...data };
}
function history(ms: number, totalTokens: bigint, day = new Date(ms).toISOString().slice(0, 10)) {
  return create(UsageHistorySchema, { generatedAt: timestamp(ms), today: { usage: { totalTokens: 999n } }, days: [{ day, usage: { totalTokens } }] });
}
function grant(id: string) {
  return create(ProviderSharingReceivedSchema, { hostOrigin: "https://host.example", hostServerId: "host", shareId: "share",
    nativeBackendId: "native", providerId: "provider", backendId: "route-" + id, memberId: "member-" + id, joinId: "join-" + id,
    generation: 1n, accessRevision: 7n, state: "active", visibility: { quota: true, usage: true } });
}
function usage(providerId: string, observedAt: number, usedPercent: number) {
  return create(ProviderAccountUsageSnapshotSchema, { providerId, observedAt: timestamp(observedAt), primaryWindow: { usedPercent } });
}
function shared(grant: ProviderSharingReceived, observedAt: number, ...percentages: number[]) {
  return { grant, insights: create(ProviderSharingInsightsSchema, { quotaStatus: "ready", usageStatus: "ready", visibility: { quota: true, usage: true },
    days: [{ day: "2026-03-16", modelId: "private-member-model", inputTokens: 453n }],
    accounts: percentages.map(percent => ({ state: "ready", usage: usage("shared-provider", observedAt, percent) })) }) };
}

describe("Mobile computer usage snapshots", () => {
  it("chooses just one verified receipt for today, breaking ties by receipt time then roster order", () => {
    const a = { profileId: "a", day: "2026-03-16", receivedAt: now - 100, generatedAt: now - 1000, totalTokens: 71n };
    const b = { ...a, profileId: "b", receivedAt: now, totalTokens: 0n };
    expect(mobileUsageTokenCard([a, b, { ...b, profileId: "c", totalTokens: 150n }], now)).toBe(b);
    expect(mobileUsageTokenCard([b, { ...a, generatedAt: now - 200 }], now)?.profileId).toBe("a");
    expect(mobileUsageTokenCard([undefined, { ...b, receivedAt: now + 1 }, { ...b, day: "2026-03-15" },
      { ...b, generatedAt: now - 180_000 }, { ...b, generatedAt: now + 61_000 }], now)).toBeUndefined();
  });

  it("chooses one exact UTC ledger, not the largest count, an undated summary or a sum; keeps the selected source", () => {
    const computers = [computer("a"), computer("b"), computer("c")];
    const large = 9_007_199_254_740_999n;
    const cache = new Map([
      ["a", snapshot("a", { history: history(now - 1000, large) })],
      ["b", snapshot("b", { history: history(now, 0n) })],
      ["c", snapshot("c", { history: history(now - 180_000, 30n) })]
    ]);
    const result = mobileComputerUsage(computers, cache, now);
    expect(result.tokenCard).toEqual({ profileId: "b", day: "2026-03-16", generatedAt: now, receivedAt: now, totalTokens: 0n });
    expect(result.history).toContainEqual({ profileId: "c", state: "different-day", day: "2026-03-15" });
    expect(mobileComputerUsage(computers, cache, now, "a").tokenCard).toMatchObject({ profileId: "a", totalTokens: large });
    expect(mobileComputerUsage(computers, cache, now, "c").tokenCard).toBeUndefined();
    expect(mobileComputerUsage(computers, cache, now, "missing")).toEqual({ history: [], tokenCard: undefined, quotas: [] });
  });

  it("does not revive a removed, offline or replaced owner from cache; rejects duplicate or missing daily facts", () => {
    const duplicate = history(now, 33n);
    duplicate.days.push(...duplicate.days);
    const cached = snapshot("removed", { history: history(now, 123n), providers: [{ backendId: "native", providerId: "provider", usage: usage("provider", now, 10) }] });
    const result = mobileComputerUsage([{ profileId: "offline" }, computer("new-owner"), computer("duplicate"), computer("wrong-day")],
      new Map([["removed", cached], ["offline", { ...cached, sourceKey: "offline:original-owner-and-catalog" }], ["new-owner", cached],
        ["duplicate", snapshot("duplicate", { history: duplicate })], ["wrong-day", snapshot("wrong-day", { history: history(now, 40n, "2026-03-15") })]]), now);
    expect(result.history.map(row => [row.profileId, row.state])).toEqual([
      ["offline", "offline"], ["new-owner", "waiting"], ["duplicate", "waiting"], ["wrong-day", "waiting"]
    ]);
    expect(result.tokenCard).toBeUndefined();
    expect(result.quotas).toEqual([]);
  });

  it("keeps local lookalikes and different shares or hosts separate, even with identical provider IDs and limits", () => {
    const a = grant("a"), b = { ...grant("b"), shareId: "another" }, c = { ...grant("c"), hostServerId: "other-host" };
    const local = { backendId: "native", providerId: "provider", usage: usage("provider", now, 25) };
    const result = mobileComputerUsage([computer("a", a), computer("b", b), computer("c", c)], new Map([
      ["a", snapshot("a", { providers: [local], shared: [shared(a, now, 25)] })],
      ["b", snapshot("b", { providers: [local], shared: [shared(b, now, 25)] })],
      ["c", snapshot("c", { providers: [{ ...local, providerId: "wrong-route" }], shared: [shared(c, now, 25)] })]
    ]), now);
    expect(result.quotas.map(row => [row.profileId, row.shared])).toEqual([["a", false], ["b", false], ["a", true], ["b", true], ["c", true]]);
  });

  it("takes one intact freshest share across joins, without merging redacted accounts or exposing member days", () => {
    const a = grant("a"), b = { ...grant("b"), generation: 5n };
    const computers = [computer("a", a), computer("b", b)];
    const cache = new Map([
      ["a", snapshot("a", { shared: [shared(a, now - 400_000, 1, 2, 3)] })],
      ["b", snapshot("b", { receivedAt: now - 1000, shared: [shared(b, now - 2000, 30, 40)] })]
    ]);
    const result = mobileComputerUsage(computers, cache, now);
    expect(result.quotas).toHaveLength(1);
    expect(result.quotas[0]).toMatchObject({ profileId: "b", backendId: b.backendId, shared: true, stale: false });
    expect(result.quotas[0]!.accounts.map(account => account.usage?.primaryWindow?.usedPercent)).toEqual([30, 40]);
    expect(result.quotas[0]).not.toHaveProperty("days");
    expect(result.quotas[0]).not.toHaveProperty("insights");
    expect(result.tokenCard).toBeUndefined();
    expect(mobileComputerUsage(computers, cache, now, "a").quotas[0]).toMatchObject({ profileId: "a", stale: true });
  });

  it("fences stale joins, revoked visibility and a newer host decision seen on another computer", () => {
    const a = grant("a"), b = grant("b"), payload = shared(a, now, 25);
    const cache = new Map([["a", snapshot("a", { shared: [payload] })]]);
    for (const invalid of [{ state: "removed" }, { generation: 2n }, { accessRevision: 8n }, { memberId: "different" },
      { joinId: "other" }, { nativeBackendId: "other" }, { hostServerId: "" }, { visibility: undefined }]) {
      expect(mobileComputerUsage([computer("a", { ...a, ...invalid })], cache, now).quotas).toEqual([]);
    }
    const revoked = { ...b, accessRevision: 8n, visibility: { ...b.visibility!, quota: false } };
    expect(mobileComputerUsage([computer("a", a), computer("b", revoked)], cache, now, "a").quotas).toEqual([]);
    payload.insights = create(ProviderSharingInsightsSchema, { visibility: { quota: false, usage: true },
      quotaStatus: "disabled", usageStatus: "not_requested" });
    expect(mobileComputerUsage([computer("a", a)], cache, now).quotas).toEqual([]);
    cache.set("b", snapshot("b", { shared: [shared(b, now, 45)] }));
    expect(mobileComputerUsage([computer("a", a), computer("b", b)], cache, now, "b").quotas).toEqual([]);
  });
});
