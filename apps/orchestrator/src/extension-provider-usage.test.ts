import { expect, it, vi } from "vitest";
import type { SessionDescriptor } from "@joko/core";
import { ExtensionProviderUsage } from "./extension-provider-usage.js";
import type { ProviderGroupDirectorySource } from "./provider-group-directory.js";
import { ScheduleScriptDevices } from "./schedule-script-device.js";
import { ScheduleScriptUsage } from "./schedule-script-usage.js";

function fixture() {
  const account = { observedAt: Date.now(), providerId: "provider", primaryWindow: { usedPercent: 12 },
    planType: "plus", accountId: "private-name", credentials: "private-credential" };
  const source: ProviderGroupDirectorySource = { key: "key", kind: "local", nodeId: "home", backendId: "installed",
    nativeBackendId: "installed", nativeBackendInstanceGeneration: 1, providerId: "provider", displayName: "private-device",
    agentKind: "native", providerName: "private-provider", models: [], accessKind: "subscription", available: true, remotelyEnabled: true,
    subscriptionSourceKey: "private-source", assertCurrent() {} };
  const task = { id: "task", backendId: source.backendId, providerId: source.providerId, modelId: "model",
    binding: { nativeSessionId: "private-task", generation: 1 } } as SessionDescriptor;
  const ownerTaskQuota = vi.fn(async () => account);
  const scriptUsage = new ScheduleScriptUsage({ nodeId: "home", ownerGeneration: () => "original", sources: () => [source],
    readAccountUsage: async () => account, group: (backendId, providerId) => ({ backendId, providerId, revision: 1n, cleanup: [] }),
    history: () => ({ self: [], direct: [], grouped: [], relays: [], recipients: [{ shareId: "private-share", memberId: "private-member" }] }),
    groupState: () => ({ running: 0, cooling: [] }) });
  const scriptDevices = new ScheduleScriptDevices({ groupCatalog: () => [], captureProviderScriptReader: () => { throw new Error("private-peer"); } });
  const origin = { connection: { deviceId: "controller" }, assertCurrent: vi.fn() };
  const quotaTask = vi.fn((id: string) => id === task.id ? task : undefined);
  const api = new ExtensionProviderUsage({ groups: { scriptDevices, scriptUsage, taskMember: () => undefined,
    sources: () => [source], ownerTaskQuota }, home: { insights: vi.fn() }, quotaTask, captureOrigin: () => origin });
  const owner = { backendId: source.backendId, assertCurrent: vi.fn(), signal: new AbortController().signal,
    sourceSessionId: task.id, sourceInput: { id: "input", attemptId: "attempt", runId: "run" } };
  const call = (kind: string, args: object) => api.request(owner, { type: "provider-usage", kind, args });
  return { call, origin, source, task, quotaTask, ownerTaskQuota, scriptDevices, account };
}

it("projects the four approved plugin reads without credentials, private identities or mutation privileges", async () => {
  const { call, ownerTaskQuota } = fixture();
  const selector = { providerId: "provider" };
  const reads = await Promise.all([call("getSubscriptionUsage", {}), call("getProviderUsageHistory", selector),
    call("getProviderGroup", selector), call("getSessionQuota", { sessionId: "task" })]);
  expect(reads).toMatchObject([
    { ok: true, result: { accounts: [{ providerId: "provider", planType: "plus", primaryWindow: { usedPercent: 12 } }] } },
    { ok: true, result: { members: [{ days: [] }] } }, { ok: true, result: { providerId: "provider", config: null } },
    { ok: true, result: { status: "available", windows: [{ kind: "primary", usedPercent: 12 }] } }
  ]);
  expect(JSON.stringify(reads)).not.toContain("private-");
  expect(await call("getSessionQuota", { sessionId: "guest" })).toEqual({ ok: true, result: { status: "unavailable" } });
  expect(ownerTaskQuota).toHaveBeenCalledTimes(1);
  for (const [kind, args] of [["listProviderShareMembers", {}], ["setProviderShareMemberStatus", selector],
    ["getProviderUsageHistory", { ...selector, includePartyIds: true }], ["getProviderGroup", { ...selector, backendId: "other" }],
    ["getSubscriptionUsage", { device: "peer\n" }], ["getSessionQuota", { ...selector, sessionId: "task" }]] as const) {
    expect(await call(kind, args)).toEqual({ ok: false, errorCode: "INVALID_REQUEST" });
  }
});

it("pins a paired plugin read to the original task controller and drops a late response on revocation", async () => {
  const { call, scriptDevices, origin, ownerTaskQuota, account, task } = fixture();
  const read = vi.spyOn(scriptDevices, "read");
  expect(await call("getProviderUsageHistory", { providerId: "provider", device: "peer" })).toEqual({ ok: false, errorCode: "UNAVAILABLE" });
  expect(read).toHaveBeenCalledWith("peer", "usage.get_provider_usage_history", "provider", undefined,
    expect.objectContaining({ schedule: { backendId: "installed" }, controllerDeviceId: "controller", includePartyIds: false }));
  ownerTaskQuota.mockImplementationOnce(async () => {
    origin.assertCurrent.mockImplementation(() => { throw new Error("revoked"); });
    return account;
  });
  await expect(call("getSessionQuota", { sessionId: task.id })).rejects.toThrow("revoked");
});

it("refuses plugin reads after a task becomes ineligible and hides quota on an account change", async () => {
  const { call, source, task, quotaTask, account, ownerTaskQuota } = fixture();
  ownerTaskQuota.mockImplementationOnce(async () => {
    Object.assign(source, { subscriptionSourceKey: "changed" }); return account;
  });
  expect(await call("getSessionQuota", { sessionId: task.id })).toEqual({ ok: true, result: { status: "unavailable" } });
  quotaTask.mockReturnValue(undefined);
  await expect(call("getSubscriptionUsage", {})).rejects.toThrow("source changed");
});
