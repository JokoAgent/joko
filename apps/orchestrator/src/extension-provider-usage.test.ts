import { expect, it, vi } from "vitest";
import type { SessionDescriptor } from "@joko/core";
import { ExtensionProviderUsage } from "./extension-provider-usage.js";
import type { ProviderAccountBalanceProvider } from "./provider-account-balance.js";
import type { ProviderInfoServices } from "./extension-provider-info.js";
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
  const peekSubscription = vi.fn<ProviderInfoServices["peekSubscription"]>(() => account);
  const scriptUsage = new ScheduleScriptUsage({ nodeId: "home", ownerGeneration: () => "original", sources: () => [source],
    readAccountUsage: async () => account, group: (backendId, providerId) => ({ backendId, providerId, revision: 1n, cleanup: [] }),
    history: () => ({ self: [], direct: [], grouped: [], relays: [], recipients: [{ shareId: "private-share", memberId: "private-member" }] }),
    groupState: () => ({ running: 0, cooling: [] }) });
  const scriptDevices = new ScheduleScriptDevices({ groupCatalog: () => [], captureProviderScriptReader: () => { throw new Error("private-peer"); } });
  const origin = { connection: { deviceId: "controller" }, assertCurrent: vi.fn() };
  const quotaTask = vi.fn((id: string) => id === task.id ? task : undefined);
  const priceOverrides = vi.fn(() => [{ providerId: "provider", modelId: "model", agents: ["pi"],
    override: { values: { currencyCode: "CNY" as const, input: 20, output: 100 } } }]);
  const taskModels = { list: vi.fn(), binding: vi.fn() };
  const store = { snapshot: vi.fn(({ backendId, providerId }) => ({ backendId, providerId, revision: 1n, cleanup: [] })) };
  const insights = vi.fn();
  const peekBalance = vi.fn<ProviderAccountBalanceProvider["peek"]>();
  const peekEngine = vi.fn<ProviderInfoServices["peekEngine"]>();
  const api = new ExtensionProviderUsage({ priceOverrides, peekBalance, peekEngine, peekSubscription, groups: { scriptDevices, scriptUsage, store, taskModels, taskMember: () => undefined,
    sources: () => [source], ownerTaskQuota }, home: { insights }, quotaTask, captureOrigin: () => origin });
  const owner = { backendId: source.backendId, assertCurrent: vi.fn(), signal: new AbortController().signal,
    sourceSessionId: task.id, sourceInput: { id: "input", attemptId: "attempt", runId: "run" } };
  const call = (kind: string, args: object) => api.request(owner, { type: "provider-usage", kind, args });
  return { call, origin, source, task, quotaTask, ownerTaskQuota, scriptDevices, account, api, priceOverrides, owner, taskModels, store, insights, peekBalance, peekEngine, peekSubscription };
}

it("keeps a plugin engine's approved task observation separate from native and metered reads", async () => {
  const { call, source, task, ownerTaskQuota, peekBalance, peekEngine } = fixture();
  Object.assign(source, { accessKind: undefined, models: [{ modelId: task.modelId }] });
  const query = { providerId: "provider", sessionId: task.id };
  const observedAt = Date.now();
  peekEngine.mockReturnValueOnce({ reportsUsage: true, plan: "Max 5x", observedAt, windows: [
    { usedPercent: 20, windowMinutes: 300, scoped: false },
    { usedPercent: 17, windowMinutes: 10_080, scoped: true }
  ], balances: [{ currency: "USD", amount: "3.25" }] });
  expect(await call("inspectProvider", query)).toMatchObject({ result: { accessKind: "subscription", billingMode: "quota",
    plan: { type: "max", tier: "max_5x" }, quota: { status: "available", updatedAt: observedAt,
      windows: [{ id: "five_hour", remainingPercent: 80 }, { id: "scoped", remainingPercent: 83, scoped: true }],
      balances: [{ currency: "USD", remaining: 3.25 }] } } });
  expect(peekEngine).toHaveBeenCalledWith("installed", "provider", task.modelId, task.id);
  peekEngine.mockReturnValueOnce({ reportsUsage: true });
  expect(await call("inspectProvider", { providerId: "provider" })).toMatchObject({ result: {
    accessKind: "unknown", billingMode: "quota", plan: null, quota: { status: "unavailable", windows: [] }
  } });
  expect(peekBalance).not.toHaveBeenCalled();
  expect(ownerTaskQuota).not.toHaveBeenCalled();
});

it("reads only cached metered values for the same local route without refreshing or disclosing private billing data", async () => {
  const { call, source, ownerTaskQuota, peekBalance } = fixture();
  Object.assign(source, { accessKind: "apiKey" });
  const query = { providerId: "provider" };
  expect(await call("inspectProvider", query)).toMatchObject({ result: { accessKind: "api", billingMode: "metered", quota: null } });
  const observedAt = Date.now();
  const row = { currency: "CNY", totalBalance: "78.5", grantedBalance: "60", toppedUpBalance: "18.5" };
  peekBalance.mockReturnValueOnce({ observedAt, stale: true, snapshot: { kind: "deepseek", isAvailable: true,
    balances: [row, { ...row, currency: "private-name" }, { ...row, totalBalance: "-1", currency: "USD" }] } });
  const response = await call("inspectProvider", query);
  expect(response).toMatchObject({ result: { plan: null, quota: { status: "stale", updatedAt: observedAt, windows: [], balances: [
    { currency: "CNY", remaining: 78.5, total: null, resetsAt: null },
    { currency: "USD", remaining: null, total: null, resetsAt: null }
  ] } } });
  expect(JSON.stringify(response)).not.toMatch(/grantedBalance|toppedUpBalance|private-name|isAvailable|dashboardUrl/u);
  Object.assign(source, { accessKind: "customEndpoint" });
  peekBalance.mockReturnValueOnce({ observedAt, stale: false, snapshot: { kind: "zhipu", noPlan: false,
    level: "private-name", fiveHour: { usedPercent: 0 }, weekly: { usedPercent: 45 } } });
  expect(await call("inspectProvider", query)).toMatchObject({ result: { plan: null, quota: { status: "available", windows: [
    { id: "five_hour", remainingPercent: 100 }, { id: "seven_day", remainingPercent: 55 }
  ] } } });
  expect(peekBalance).toHaveBeenCalledWith("installed", "provider");
  expect(ownerTaskQuota).not.toHaveBeenCalled();
  Object.assign(source, { accessKind: "subscription" });
  await call("inspectProvider", query);
  expect(peekBalance).toHaveBeenCalledTimes(3);
});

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

it("inspects only the selected account's public plan, model windows, balances and freshness", async () => {
  const { call, source, task, ownerTaskQuota, account, peekSubscription } = fixture();
  Object.assign(source, { models: [{ modelId: "model" }] });
  Object.assign(account, {
    buckets: [
      { id: "model", primaryWindow: { usedPercent: 33, windowMinutes: 300 }, secondaryWindow: { usedPercent: 99, windowMinutes: 10080 } },
      { id: "other", primaryWindow: { usedPercent: 66, windowMinutes: 300 } }
    ],
    modelWindows: [{ modelId: "model", displayName: "private-name", window: { windowMinutes: 120, usedPercent: 90 } }],
    credits: { balance: "4.5", observedAt: account.observedAt }
  });
  const args = { providerId: "provider", sessionId: task.id, modelId: "model" };
  const result = await call("inspectProvider", args);
  expect(result).toMatchObject({ ok: true, result: { providerId: "provider", connected: true, topology: "local",
    accessKind: "subscription", billingMode: "subscription", plan: { label: "Plus", type: "plus", tier: null },
    quota: { status: "available", balances: [{ currency: "credits", remaining: 4.5 }], windows: [
      { id: "five_hour", remainingPercent: 67 }, { id: "seven_day", remainingPercent: 1 }, { id: "scoped", remainingPercent: 10, scoped: true }
    ] } } });
  expect(JSON.stringify(result)).not.toMatch(/private-|sourceKey|nodeId|accountId|backendId|nativeSessionId/u);
  expect(await call("inspectProvider", { ...args, sessionId: "guest" })).toEqual({ ok: false, errorCode: "UNAVAILABLE" });
  expect(await call("inspectProvider", { ...args, modelId: "other" })).toEqual({ ok: false, errorCode: "UNAVAILABLE" });
  expect(peekSubscription).toHaveBeenCalledExactlyOnceWith("installed", "provider");
  peekSubscription.mockReturnValueOnce(undefined);
  expect(await call("inspectProvider", args)).toMatchObject({ result: { plan: null, quota: { status: "unavailable" } } });
  Object.assign(account, { planType: "private-account", observedAt: Date.now() - 3_600_000 });
  expect(await call("inspectProvider", args)).toMatchObject({ result: { plan: null, quota: { status: "stale" } } });
  peekSubscription.mockImplementationOnce(() => { Object.assign(source, { subscriptionSourceKey: "changed" }); return account; });
  expect(await call("inspectProvider", args)).toEqual({ ok: false, errorCode: "UNAVAILABLE" });
  expect(ownerTaskQuota).not.toHaveBeenCalled();
});

it("does not choose an account for an ambiguous model group or a hidden share", async () => {
  const { call, source, task, ownerTaskQuota, taskModels, insights } = fixture();
  Object.assign(source, { models: [{ modelId: "first" }, { modelId: "second" }] });
  const candidates = ["first", "second"].map(modelId => ({ source: { sourceKey: source.key, backendId: source.backendId,
    providerId: source.providerId, modelId }, disabled: false }));
  taskModels.list.mockReturnValue({ config: { revision: 1n, groups: [{ groupId: "models", candidates }] }, automaticGroups: [] });
  expect(await call("inspectProvider", { providerId: "models" })).toMatchObject({ result: {
    topology: "group", connected: true, billingMode: "unknown", quota: null
  } });
  expect(ownerTaskQuota).not.toHaveBeenCalled();
  expect(await call("inspectProvider", { providerId: "models", modelId: "first" })).toMatchObject({ result: {
    topology: "group", connected: true, plan: { type: "plus" }
  } });
  Object.assign(source, { kind: "share", received: { joinId: "private-join" }, models: [{ modelId: "model" }] });
  const query = { sessionId: task.id, providerId: task.providerId };
  const quota = { quotaStatus: "ready", accounts: [{ state: "unlimited" }] };
  for (const hidden of [{ visibility: { quota: false } }, { visibility: { quota: true }, quotaPartial: true },
    { visibility: { quota: true }, accounts: [...quota.accounts, ...quota.accounts] }]) {
    insights.mockResolvedValueOnce({ ...quota, ...hidden });
    expect(await call("inspectProvider", query)).toMatchObject({ result: {
      topology: "shared", plan: null, quota: { status: "unavailable", windows: [] }
    } });
  }
  insights.mockResolvedValueOnce({ ...quota, visibility: { quota: true } });
  expect(await call("inspectProvider", query)).toMatchObject({ result: { quota: { status: "unlimited" } } });
  expect(insights).toHaveBeenCalledWith("private-join", false, expect.objectContaining({ deviceId: "controller" }),
    { singleAccountOnly: true, cachedQuotaOnly: true });
  expect(ownerTaskQuota).not.toHaveBeenCalled();
});

it("reports every granted shared engine window for the selected model and only its declared monetary balance", async () => {
  const { call, source, task, ownerTaskQuota, insights } = fixture();
  Object.assign(source, { kind: "share", agentKind: "plugin-acp", received: { joinId: "private-join" }, models: [{ modelId: task.modelId }] });
  const observedAt = { seconds: BigInt(Math.floor(Date.now() / 1000)), nanos: 0 };
  const buckets = [300, 10_080, 120].map((windowMinutes, index) => ({ id: `window-${index}`, scoped: index === 2,
    displayName: "private-model", primaryWindow: { usedPercent: index * 10, windowMinutes } }));
  insights.mockResolvedValue({ visibility: { quota: true }, quotaStatus: "ready", accounts: [{ state: "ready", usage: {
    providerId: "shared-provider", observedAt, buckets, primaryWindow: buckets[0]?.primaryWindow,
    secondaryWindow: buckets[1]?.primaryWindow, credits: { balance: "40.50", currencyCode: "CNY", observedAt }, modelWindows: []
  } }] });
  const result = await call("inspectProvider", { sessionId: task.id, providerId: task.providerId });
  expect(result).toMatchObject({ ok: true, result: { topology: "shared", plan: null, quota: { status: "available", windows: [
    { id: "five_hour", remainingPercent: 100 }, { id: "seven_day", remainingPercent: 90 }, { id: "scoped", remainingPercent: 80 }
  ], balances: [{ currency: "CNY", remaining: 40.5 }] } } });
  expect(JSON.stringify(result)).not.toContain("private-");
  expect(insights).toHaveBeenCalledWith("private-join", false, expect.anything(),
    { singleAccountOnly: true, cachedQuotaOnly: true, quotaModelId: task.modelId });
  expect(ownerTaskQuota).not.toHaveBeenCalled();
});

it("keeps a shared group's single account out of task and plugin quota before and after the membership read", async () => {
  const { call, source, task, ownerTaskQuota, insights } = fixture();
  Object.assign(source, { kind: "share", remoteGroup: true, received: { joinId: "private-join" }, models: [{ modelId: task.modelId }] });
  const ready = { visibility: { quota: true }, quotaStatus: "ready", accounts: [{ state: "unlimited" }] };
  insights.mockResolvedValue(ready);
  const inspect = () => call("inspectProvider", { sessionId: task.id, providerId: task.providerId });
  const quota = () => call("getSessionQuota", { sessionId: task.id });
  const unavailable = { result: { topology: "shared", plan: null, quota: { status: "unavailable", windows: [] } } };
  expect(await inspect()).toMatchObject(unavailable);
  expect(await quota()).toMatchObject({ result: { status: "unavailable" } });
  expect(insights).not.toHaveBeenCalled();
  Object.assign(source, { remoteGroup: false });
  expect(await inspect()).toMatchObject({ result: { quota: { status: "unlimited" } } });
  expect(await quota()).toMatchObject({ result: { status: "unlimited", source: "shared" } });
  insights.mockImplementationOnce(async () => {
    Object.assign(source, { remoteGroup: true });
    return ready;
  });
  expect(await inspect()).toEqual({ ok: false, errorCode: "UNAVAILABLE" });
  expect(await inspect()).toMatchObject(unavailable);
  expect(await quota()).toMatchObject({ result: { status: "unavailable" } });
  expect(insights).toHaveBeenCalledTimes(3);
  expect(ownerTaskQuota).not.toHaveBeenCalled();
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
