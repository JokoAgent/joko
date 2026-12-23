import type { OperationalStore, ProviderGroupSnapshot, ScheduleRecord } from "@joko/store";
import { describe, expect, it, vi } from "vitest";
import { HostScheduleScriptCapabilityBroker } from "./schedule-script-capability-broker.js";
import { ScheduleScriptUsage, type ScheduleUsagePorts } from "./schedule-script-usage.js";
import type { SessionHost } from "./session-host.js";

function fixture() {
  const capabilities = ["usage.read"];
  const schedule = { id: "schedule", backendId: "pi", targetId: "project", createdAt: 1, executionSnapshot: {
    scheduler: { format: 1, silentWhenIdle: false, notify: { desktop: false }, executionMode: "script",
      scriptConfig: { command: "node probe.mjs", capabilities } }
  } } as unknown as ScheduleRecord;
  const store = {
    getTarget: () => ({ descriptor: { trusted: true } }),
    findSchedule: () => schedule, getSchedule: () => schedule,
    listUsageLedger: vi.fn(() => [{
      ownerId: "node", sessionId: "private-task", generation: 1, backendId: "pi", providerId: "sub", modelId: "model",
      day: "2026-03-08", inputTokens: 7, outputTokens: 2, totalTokens: 9, cacheReadTokens: 0, cacheWriteTokens: 0,
      costMicros: 3, currencyCode: "USD", costComplete: false, estimated: true, firstMeasuredAt: 10, lastMeasuredAt: 20, revision: 1n
    }])
  };
  const source = { kind: "local" as const, key: "key", nodeId: "node", backendId: "pi", providerId: "sub",
    subscriptionSourceKey: "private-fingerprint", accessKind: "subscription", available: true, assertCurrent: vi.fn() };
  const member = { kind: "local" as const, key: "key", nodeId: "node", backendId: "pi", nativeBackendId: "pi",
    providerId: "sub", displayName: "private-user@example.com", paused: true, weight: 5, capacity: 2 };
  const snapshot = { providerId: "sub", observedAt: 42, planType: "pro", primaryWindow: { usedPercent: 33, resetAt: 100 },
    account: "private-name", credentials: "private-credential", credits: { balance: "private-balance", observedAt: 42 },
    modelWindows: [{ modelId: "model", displayName: "private-name", window: { usedPercent: 81 } }] };
  const readAccountUsage = vi.fn<ScheduleUsagePorts["readAccountUsage"]>(async () => snapshot);
  const ports: ScheduleUsagePorts = {
    store, nodeId: "node", ownerGeneration: () => "generation", readAccountUsage,
    sources: () => [source, { ...source, backendId: "other", providerId: "another" },
      { ...source, kind: "device", providerId: "remote" }, { ...source, kind: "share", providerId: "guest" }],
    history: () => [],
    group: (backendId, providerId): ProviderGroupSnapshot => ({ backendId, providerId, revision: 1n, cleanup: [],
      ...(providerId === "group" ? { config: { strategy: "ordered", autoSwitch: false, members: [
        member, { ...member, kind: "device", providerId: "remote" }, { ...member, kind: "share", providerId: "guest" }
      ] } } : {})
    })
  };
  const broker = new HostScheduleScriptCapabilityBroker(store as unknown as OperationalStore, {} as SessionHost, new ScheduleScriptUsage(ports));
  const call = (method: string, params: Record<string, unknown> = {}, grant = true) => broker.call({
    id: "read", method, params
  }, grant ? new Set(["usage.read"] as const) : new Set(["sessions.dispatch"] as const), {
    schedule, signal: new AbortController().signal, runId: "run", assertCurrent() {}
  });
  return { call, source, ports, store, readAccountUsage, snapshot, capabilities };
}

describe("local Schedule usage reads", () => {
  it("requires a separate capability, rejects remote or extra parameters, and excludes private account data", async () => {
    const { call, readAccountUsage } = fixture();
    const method = "usage.get_subscription_usage";
    expect(await call("host.capabilities", {}, false)).toMatchObject({
      methods: expect.arrayContaining([expect.objectContaining({ method, available: false })])
    });
    await expect(call(method, {}, false)).rejects.toMatchObject({ code: "CAPABILITY_DENIED" });
    for (const device of ["peer", "Node", "node ", "", null]) {
      await expect(call(method, { device })).rejects.toMatchObject({ code: "INVALID_ARGS" });
    }
    await expect(call(method, { backendId: "other" })).rejects.toMatchObject({ code: "INVALID_ARGS" });
    expect(readAccountUsage).not.toHaveBeenCalled();
    const result = await call(method, { device: "local" });
    expect(result).toMatchObject({ scope: "local", accounts: [{ providerId: "sub", planType: "pro", updatedAt: 42,
      primaryWindow: { usedPercent: 33, resetAt: 100 }, modelWindows: [{ modelId: "model", window: { usedPercent: 81 } }] }] });
    expect(JSON.stringify(result)).not.toContain("private");
    expect(readAccountUsage).toHaveBeenCalledTimes(1);
    expect(readAccountUsage).toHaveBeenCalledWith("pi", "sub", expect.anything());
    await expect(call(method, { device: "node" })).resolves.toEqual(result);
    await expect(call(method, { device: "node" }, false)).rejects.toMatchObject({ code: "CAPABILITY_DENIED" });
    readAccountUsage.mockRejectedValueOnce(new Error("private-path"));
    expect(await call(method)).toEqual({ scope: "local", accounts: [{ providerId: "sub", unavailable: true }] });
  });

  it("stops a read on live permission withdrawal, source rotation, or group replacement", async () => {
    const { call, capabilities, readAccountUsage, source, snapshot, ports } = fixture();
    readAccountUsage.mockImplementationOnce(async () => { capabilities.length = 0; return snapshot; });
    await expect(call("usage.get_subscription_usage")).rejects.toMatchObject({ code: "CAPABILITY_DENIED" });
    capabilities.push("usage.read");
    readAccountUsage.mockImplementationOnce(async () => { ports.sources = () => [{ ...source, subscriptionSourceKey: "next" }]; return snapshot; });
    await expect(call("usage.get_subscription_usage")).rejects.toMatchObject({ code: "USAGE_UNAVAILABLE" });
    const previous = ports.group;
    readAccountUsage.mockImplementationOnce(async () => {
      ports.group = (backendId, providerId) => ({ ...previous(backendId, providerId), revision: 2n });
      return snapshot;
    });
    await expect(call("usage.get_provider_group", { providerId: "group" })).rejects.toMatchObject({ code: "USAGE_UNAVAILABLE" });
  });

  it("keeps historical coverage unknown, omits task identifiers and never queries remote members", async () => {
    const { call, store, readAccountUsage } = fixture();
    await expect(call("usage.get_provider_usage_history")).rejects.toMatchObject({ code: "INVALID_ARGS" });
    const result = await call("usage.get_provider_usage_history", { providerId: "sub" });
    expect(store.listUsageLedger).toHaveBeenCalledWith({ ownerId: "node", backendId: "pi", providerId: "sub" });
    expect(result).toMatchObject({ coverageStart: null, history: [{ totalTokens: 9, costComplete: false, estimated: true }] });
    expect(JSON.stringify(result)).not.toContain("private-task");
    expect(await call("usage.get_provider_usage_history", { providerId: "group" })).toMatchObject({ coverageStart: null, history: [] });
    const group = await call("usage.get_provider_group", { providerId: "group" });
    expect(group).toMatchObject({ config: { memberCount: 3, strategy: "ordered" }, members: [{ providerId: "sub", paused: true, capacity: 2 }] });
    expect(JSON.stringify(group)).not.toContain("private");
    expect(readAccountUsage).toHaveBeenCalledTimes(1);
  });
});
