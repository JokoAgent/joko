import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import * as contract from "@joko/contracts";
import type { OperationalStore, ProviderGroupSnapshot, ScheduleRecord } from "@joko/store";
import { describe, expect, it, vi } from "vitest";
import { HostScheduleScriptCapabilityBroker } from "./schedule-script-capability-broker.js";
import { ScheduleScriptUsage, type ScheduleUsagePorts } from "./schedule-script-usage.js";
import { ScheduleScriptSettings } from "./schedule-script-settings.js";
import { pairedProviderReader, ScheduleScriptDevices, serveProviderScriptRead } from "./schedule-script-device.js";
import { withProviderGroupPeerPort } from "./provider-group-peer.js";
import type { DevicePeerAuthority, DevicePeerOwner } from "./device-peer-owner.js";
import type { ProviderGroupConnectOptions } from "./provider-group-connect-service.js";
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
  return { call, source, ports, store, readAccountUsage, snapshot, capabilities, schedule };
}

function pairedFixture() {
  const f = fixture();
  f.capabilities.push("settings.read", "providers.paired.read");
  const permissions = new Set<contract.ScheduleScriptPermission>(["usage.read", "settings.read", "providers.paired.read"]);
  const settings = new ScheduleScriptSettings({ nodeId: "node", listOwnedShares: () => [
    create(contract.ProviderSharingOwnedSchema, {
      shareId: "share-1", backendId: "pi", providerId: "sub", providerName: "private-name", invitations: [{ linkId: "private-link" }],
      members: [{ memberId: "owner", person: { name: "One" }, homeServerId: "private-home", status: "active",
        modelAccess: contract.toRemoteModelAccess(["model"]) }], availableModels: [{ key: { modelId: "model" } }]
    }),
    create(contract.ProviderSharingOwnedSchema, {
      shareId: "private-share", backendId: "pi", providerId: "disabled", members: [{ memberId: "private-other" }]
    })
  ] });
  const usage = new ScheduleScriptUsage(f.ports);
  const sources = () => [{ ...f.source, nativeBackendInstanceGeneration: 7 },
    { ...f.source, key: "group", providerId: "group", nativeBackendInstanceGeneration: 7 }];
  const state = { allowed: true, current: true, available: true, guest: false, wrongResponse: false, generation: 7n };
  const check = () => { if (!state.current) throw new Error("private-retired"); };
  const assertRemoteAllowed = vi.fn(() => { if (!state.allowed) throw new Error("private-disabled"); });
  const service = withProviderGroupPeerPort({ invoke: async () => { throw new Error("No native fallback"); }, retire: async () => {} }, {
    readScriptProviders: (bytes, signal, guard) => serveProviderScriptRead({ usage, settings, sources, assertRemoteAllowed }, bytes, signal, guard)
  } as ProviderGroupConnectOptions);
  const authority: DevicePeerAuthority = { controllerDeviceId: "controller", capabilities: ["native_agents", "provider_script_read"],
    identity: { targetDeviceId: "peer", targetDeviceRevision: 1n, relationId: "relation", relationRevision: 1n, routeGeneration: 4 },
    assertCurrent: check };
  const dispatch = vi.fn<DevicePeerOwner["dispatch"]>(async (captured, input) => {
    const command = input.payload as contract.DevicePeerCommand;
    expect(captured).toBe(authority);
    expect(command).toMatchObject({ capability: contract.DevicePeerCapabilityKind.PROVIDER_SCRIPT_READ,
      effect: contract.DevicePeerEffectKind.READ_ONLY });
    if (command.action.case !== "invokeHostedAgent") throw new Error("Unexpected action");
    const { method, requestBytes } = command.action.value;
    let responseBytes = await service.invoke(method, requestBytes, input.signal!, { controllerDeviceId: captured.controllerDeviceId });
    if (state.wrongResponse) {
      const decoded = fromBinary(contract.ProviderScriptReadResponseSchema, responseBytes);
      decoded.nodeId = "wrong";
      responseBytes = toBinary(contract.ProviderScriptReadResponseSchema, decoded);
    }
    return { kind: "response", protocolVersion: 1, requestId: "id", targetDeviceId: "peer", routeGeneration: 4, outcome: "completed",
      value: { case: "hostedAgent", value: create(contract.DevicePeerHostedAgentResultSchema, { responseBytes }) } };
  });
  const devices = new ScheduleScriptDevices({
    groupCatalog: () => [{ backendId: "paired-pi", name: "private-machine", available: state.available,
      source: { backendId: "pi", controllerDeviceId: "controller", targetDeviceId: "peer" },
      ...(state.guest ? { received: { joinId: "join", shareId: "share", memberId: "member", generation: 1,
        hostServerId: "node", nativeBackendId: "pi", providerId: "sub" } } : {}),
      catalog: create(contract.HostedAgentBackendCatalogSchema, { nodeId: "node", backendId: "pi", instanceGeneration: state.generation,
        providers: ["sub", "group", "disabled"].map(providerId => ({ providerId, connected: true, remoteInvocationEnabled: providerId !== "disabled" })) }) }],
    captureProviderScriptReader: () => pairedProviderReader({ dispatch }, authority, check)
  });
  const local = new ScheduleScriptUsage({ ...f.ports, nodeId: "local-node", readAccountUsage: async () => { throw new Error("No local fallback"); } });
  const broker = new HostScheduleScriptCapabilityBroker(f.store as unknown as OperationalStore, {} as SessionHost,
    local, undefined, undefined, settings, undefined, devices);
  const send = (method: string, params: Record<string, unknown> = {}) => broker.call({ id: "read", method, params },
    permissions, { schedule: f.schedule, signal: new AbortController().signal, runId: "run", assertCurrent() {} });
  return { ...f, send, state, service, dispatch, permissions };
}

describe("paired Provider script reads", () => {
  it("uses the owner-only binary port for all five views without exporting credentials, invitations or private identities", async () => {
    const { send, service, dispatch } = pairedFixture();
    expect(service.supportsProviderScriptRead).toBe(true);
    expect(await send("host.capabilities")).toMatchObject({ pairedProviderDevices: ["peer"] });
    const device = "peer", providerId = "sub";
    const views = [
      await send("usage.get_subscription_usage", { device }),
      await send("usage.get_provider_usage_history", { device, providerId }),
      await send("usage.get_provider_group", { device, providerId: "group" }),
      await send("settings.list_provider_share_members", { device }),
      await send("settings.get_provider_share_model_access", { device, providerId, memberId: "owner" })
    ];
    expect(views).toMatchObject([
      { scope: "device", deviceId: device, accounts: [{ providerId, planType: "pro", primaryWindow: { usedPercent: 33 } }] },
      { providerId, coverageStart: null, history: [{ totalTokens: 9, cacheReadTokens: 0, costComplete: false }] },
      { config: { memberCount: 1, autoSwitch: false }, members: [{ providerId, paused: true, capacity: 2 }] },
      { members: [{ memberId: "owner", name: "One", status: "active" }] },
      { memberId: "owner", models: ["model"], providerModels: null, availableModels: ["model"] }
    ]);
    expect(JSON.stringify(views)).not.toContain("private");
    expect(dispatch).toHaveBeenCalledTimes(5);
    await service.retire();
    await expect(send("usage.get_subscription_usage", { device })).rejects.toMatchObject({ code: "DEVICE_UNAVAILABLE" });
  });

  it("requires the original read grant and paired opt-in and rejects invalid selectors before transport", async () => {
    const { send, permissions, dispatch } = pairedFixture();
    const method = "usage.get_subscription_usage", device = "peer";
    permissions.delete("providers.paired.read");
    expect(await send("host.capabilities")).not.toHaveProperty("pairedProviderDevices");
    await expect(send(method, { device })).rejects.toMatchObject({ code: "CAPABILITY_DENIED" });
    permissions.add("providers.paired.read");
    permissions.delete("usage.read");
    await expect(send(method, { device })).rejects.toMatchObject({ code: "CAPABILITY_DENIED" });
    permissions.add("usage.read");
    await expect(send(method, { device, backendId: "pi" })).rejects.toMatchObject({ code: "INVALID_ARGS" });
    await expect(send(method, { device: "peer " })).rejects.toMatchObject({ code: "DEVICE_UNAVAILABLE" });
    await expect(send(method, { device, providerId: "disabled" })).rejects.toMatchObject({ code: "DEVICE_UNAVAILABLE" });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it.each(["guest", "offline", "generation", "disabled", "foreign", "route", "account", "provider", "permission"])(
    "rejects a changed or unavailable source (%s) without falling back to another device", async change => {
      const { state, send, dispatch, capabilities, source, readAccountUsage, snapshot } = pairedFixture();
      if (change === "guest") state.guest = true;
      if (change === "offline") state.available = false;
      if (change === "generation") state.generation++;
      if (change === "disabled") state.allowed = false;
      if (change === "foreign") state.wrongResponse = true;
      readAccountUsage.mockImplementationOnce(async () => {
        if (change === "route") state.current = false;
        if (change === "account") source.subscriptionSourceKey = "replacement";
        if (change === "provider") state.allowed = false;
        if (change === "permission") capabilities.pop();
        return snapshot;
      });
      await expect(send("usage.get_subscription_usage", { device: "peer" })).rejects.toMatchObject({
        code: change === "permission" ? "CAPABILITY_DENIED" : "DEVICE_UNAVAILABLE"
      });
      if (["guest", "offline"].includes(change)) expect(dispatch).not.toHaveBeenCalled();
      expect(readAccountUsage).toHaveBeenCalledTimes(["guest", "offline", "disabled", "generation"].includes(change) ? 0 : 1);
    });
});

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
