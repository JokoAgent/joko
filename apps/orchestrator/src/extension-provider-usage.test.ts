import { expect, it, vi } from "vitest";
import type { SessionDescriptor } from "@joko/core";
import { ExtensionProviderUsage } from "./extension-provider-usage.js";
import { quoteExtensionModels } from "./extension-model-prices.js";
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
  const priceOverrides = vi.fn(() => [{ providerId: "provider", modelId: "model", agents: ["pi"],
    override: { values: { currencyCode: "CNY" as const, input: 20, output: 100 } } }]);
  const api = new ExtensionProviderUsage({ priceOverrides, groups: { scriptDevices, scriptUsage, taskMember: () => undefined,
    sources: () => [source], ownerTaskQuota }, home: { insights: vi.fn() }, quotaTask, captureOrigin: () => origin });
  const owner = { backendId: source.backendId, assertCurrent: vi.fn(), signal: new AbortController().signal,
    sourceSessionId: task.id, sourceInput: { id: "input", attemptId: "attempt", runId: "run" } };
  const call = (kind: string, args: object) => api.request(owner, { type: "provider-usage", kind, args });
  return { call, origin, source, task, quotaTask, ownerTaskQuota, scriptDevices, account, api, priceOverrides, owner };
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

it("reads private price overrides only for the approved installation's original backend", async () => {
  const { api, priceOverrides, owner } = fixture();
  const prices = { type: "model-prices", args: { models: ["provider/model"] } };
  expect(await api.request(owner, prices)).toMatchObject({ ok: true, result: { capabilities: { userOverrides: true },
    quotes: [{ model: "provider/model", quotes: [{ currency: "CNY", source: "user-override", inputPerMtok: 20, outputPerMtok: 100 }] }] } });
  expect(priceOverrides).toHaveBeenCalledWith("installed");
  expect(await api.request(owner, { ...prices, backendId: "other" })).toEqual({ ok: false, errorCode: "INVALID_REQUEST" });
  owner.assertCurrent.mockImplementation(() => { throw new Error("expired"); });
  await expect(api.request(owner, prices)).rejects.toThrow("expired");
  expect(priceOverrides).toHaveBeenCalledTimes(1);
});

it("quotes public model prices with aliases, dated bands, independent fast and one-hour prices, and a bounded request", () => {
  const at = Date.parse("2026-12-29");
  const request = (models: unknown) => ({ type: "model-prices", args: { models } });
  const snapshot = quoteExtensionModels(request([" openai/chatgpt/gpt-5.5 ", "OPENAI/chatgpt/GPT-5.5", "anthropic/claude-opus-5-5-20260922",
    "google-gemini-api/gemini-helium", "unknown", null]), undefined, at);
  expect(snapshot).toMatchObject({ ok: true, result: { source: "model-registry", quotes: [
    { model: "openai/chatgpt/gpt-5.5", quotes: [{ source: "provider-reference", inputPerMtok: 5, inputTokenPriceBands: [
      { minInputTokens: 0, maxInputTokens: 272001, outputPerMtok: 30 }, { minInputTokens: 272001, maxInputTokens: null, outputPerMtok: 45 }
    ] }] },
    { quotes: [{ cacheCreate1hPerMtok: 8, priority: { cacheCreate1hPerMtok: 16 } }] },
    { quotes: [{ inputPerMtok: 1.5, priority: { inputPerMtok: 2.7 } }] },
    { model: "unknown", quotes: [] }
  ] } });
  expect(JSON.stringify(snapshot)).not.toMatch(/capabilities|user-override|baseUrl|https?:|endpoint|private-/u);
  expect(quoteExtensionModels(request(["anthropic/claude-opus-5-6"]), undefined, Date.parse("2026-12-20"))).toMatchObject({
    result: { quotes: [{ quotes: [] }] }
  });
  expect(quoteExtensionModels(request(Array(64).fill("unknown").concat("openai/gpt-5.5")))).toMatchObject({
    result: { quotes: [{ model: "unknown", quotes: [] }] }
  });
  expect(quoteExtensionModels(request("invalid"))).toEqual({ ok: false, errorCode: "INVALID_REQUEST" });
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
