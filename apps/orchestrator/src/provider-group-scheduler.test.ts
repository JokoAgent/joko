import { fromBinary } from "@bufbuild/protobuf";
import { ProviderGroupQuotaSchema } from "@joko/contracts";
import { expect, it } from "vitest";
import { ProviderGroupLeases } from "./provider-group-leases.js";
import { selectProviderGroupMember, type ProviderGroupCandidate, type ProviderGroupStrategy } from "./provider-group-scheduler.js";

const now = 1_700_000_000_000;
const member = (id: string, patch: Partial<ProviderGroupCandidate> = {}): ProviderGroupCandidate => ({ id, available: true, paused: false, running: 0, capacity: 4, weight: 1, ...patch });
const strategies: ProviderGroupStrategy[] = ["least_busy", "round_robin", "ordered", "weighted", "lowest_cost", "most_headroom", "drain"];

it("keeps a legacy peer's short-window signal when the remaining percentage is absent", () => {
  const pick = (bytes: number[]) => {
    const quota = fromBinary(ProviderGroupQuotaSchema, Uint8Array.from(bytes));
    expect(quota.fiveHourLeft).toBeUndefined();
    return selectProviderGroupMember([member("peer", quota), member("other")], "least_busy", { now });
  };
  expect(pick([0x38, 0x01])).toBe("other");
  expect(pick([])).toBe("peer");
});

it("keeps the new member at capacity when an older assignment reports the same session", () => {
  const leases = new ProviderGroupLeases(() => now);
  const previous = { sessionId: "controller/task", memberKey: "a", backendId: "pi", providerId: "first" };
  const next = { ...previous, memberKey: "b", providerId: "second" };
  leases.report("controller", 1n, [previous]);
  leases.reserve(next);
  const pick = () => selectProviderGroupMember([member("b", { capacity: 1, running: leases.count("b") })], "ordered", { now });
  expect(pick()).toBeUndefined();
  leases.report("controller", 2n, [previous]);
  expect(pick()).toBeUndefined();
  leases.report("controller", 3n, [next]);
  expect(leases.count("b")).toBe(1);
  leases.report("controller", 4n, []);
  expect(pick()).toBe("b");
});

it("uses the highest credible remaining-quota pace for automatic scheduling and honors an explicit strategy", () => {
  const candidates = [member("unknown"), member("fresh", { urgency: 1 }), member("nearly-full", { urgency: 12, fiveHourTight: true }),
    member("expiring", { urgency: 4 })];
  expect(selectProviderGroupMember(candidates, "least_busy", { now })).toBe("expiring");
  for (const strategy of ["ordered", "round_robin", "weighted"] as const) {
    expect(selectProviderGroupMember(candidates, strategy, { now })).toBe("unknown");
  }
});

it("uses the ten-percent urgency band and avoids tight short windows only when another account can accept", () => {
  expect(selectProviderGroupMember([member("outside", { urgency: 1.79 }), member("highest", { urgency: 2 })], "least_busy", { now })).toBe("highest");
  expect(selectProviderGroupMember([member("at-edge", { urgency: 1.8 }), member("highest", { urgency: 2 })], "least_busy", { now })).toBe("at-edge");
  expect(selectProviderGroupMember([member("unknown"), member("known", { urgency: 0.01 })], "least_busy", { now })).toBe("known");
  expect(selectProviderGroupMember([member("tight", { urgency: 5, fiveHourTight: true }), member("unknown")], "least_busy", { now })).toBe("unknown");
  expect(selectProviderGroupMember([member("tight", { urgency: 5, fiveHourTight: true })], "least_busy", { now })).toBe("tight");
  expect(selectProviderGroupMember([member("invalid", { urgency: Number.NaN }), member("unobserved")], "least_busy", { now })).toBe("invalid");
});

it("keeps the original member order for rotation and applies configured weights to eligible members", () => {
  const candidates = [member("a", { weight: 1 }), member("excluded"), member("b", { weight: 3 })];
  expect(selectProviderGroupMember(candidates, "round_robin", { now, lastPicked: "excluded", exclude: new Set(["excluded"]) })).toBe("b");
  expect(selectProviderGroupMember(candidates, "round_robin", { now, lastPicked: "b", exclude: new Set(["excluded"]) })).toBe("a");
  const weightScores = new Map<string, number>();
  const weighted = [candidates[2]!, member("busy", { weight: 99, running: 4 }), member("paused", { paused: true, weight: 99 }), candidates[0]!];
  expect(Array.from({ length: 8 }, () => selectProviderGroupMember(weighted, "weighted", { now, weightScores }))).toEqual(["b", "b", "a", "b", "b", "b", "a", "b"]);
  expect([...weightScores]).toEqual([["b", 0], ["a", 0]]);
});

it("withholds saturated members after checking availability, pause and exclusion", () => {
  const candidates = [member("paused", { paused: true }), member("offline", { available: false }), member("excluded"),
    member("busy", { running: 8, capacity: 4 }), member("less-busy", { running: 4, capacity: 1 })];
  for (const strategy of strategies) expect(selectProviderGroupMember(candidates, strategy, { now, exclude: new Set(["excluded"]) })).toBeUndefined();
  expect(selectProviderGroupMember(candidates.slice(0, 3), "least_busy", { now, exclude: new Set(["excluded"]) })).toBeUndefined();
});

it("uses the last admitted computer for drain and compares only reported headroom with stable ties", () => {
  const candidates = [member("first"), member("previous", { headroom: 45 }), member("next", { headroom: 75 }), member("last", { headroom: 75 })];
  expect(selectProviderGroupMember(candidates, "drain", { now, lastPicked: "previous" })).toBe("previous");
  expect(selectProviderGroupMember(candidates, "drain", { now, lastPicked: "previous", exclude: new Set(["previous"]) })).toBe("next");
  expect(selectProviderGroupMember(candidates, "drain", { now, lastPicked: "last", exclude: new Set(["last"]) })).toBe("first");
  expect(selectProviderGroupMember(candidates, "most_headroom", { now })).toBe("next");
  expect(selectProviderGroupMember([member("first"), member("second")], "most_headroom", { now })).toBe("first");
  expect(selectProviderGroupMember(candidates, "lowest_cost", { now })).toBe("first");
});

it("rotates tied idle members in least_busy using lastPicked while still preferring strictly lower running counts", () => {
  const idle = [member("a"), member("b"), member("c")];
  expect(selectProviderGroupMember(idle, "least_busy", { now })).toBe("a");
  expect(selectProviderGroupMember(idle, "least_busy", { now, lastPicked: "a" })).toBe("b");
  expect(selectProviderGroupMember(idle, "least_busy", { now, lastPicked: "b" })).toBe("c");
  expect(selectProviderGroupMember(idle, "least_busy", { now, lastPicked: "c" })).toBe("a");
  expect(selectProviderGroupMember([member("a", { running: 1 }), member("b", { running: 0 }), member("c", { running: 1 })], "least_busy", { now, lastPicked: "b" })).toBe("b");
});
