import { TransportFault, type RpcTransport, type RpcTransportHandlers } from "@joko/adapter-codex";
import { OperationalStore } from "@joko/store";
import { expect, it, vi } from "vitest";
import { EngineAccountUnavailable, ExtensionEngineAccountPool } from "./extension-engine-accounts.js";
import { readEngineAccountReceipt } from "./extension-engine-account-control.js";
import { ExtensionEngineAccountWorker, readEngineQuota } from "./extension-engine-account-worker.js";
import { readSharedEngineQuota } from "./extension-engine-shared-quota.js";
import { engineCapacityMinutes, SubscriptionCapacity } from "./subscription-capacity.js";
import { parseExtensionTaskEngines } from "./extension-surface-manifest.js";

it.each(["request", "close"] as const)("retries the original account worker cleanup on the next %s", async action => {
  const exits: RpcTransportHandlers["onExit"][] = [];
  const stopped = vi.fn(async () => {});
  const firstRelease = vi.fn<() => Promise<void>>().mockRejectedValueOnce(new Error("The original worker snapshot is busy.")).mockResolvedValue(undefined);
  const replacementRelease = vi.fn(async () => {});
  const launch = vi.fn(async () => {
    const release = exits.length === 0 ? firstRelease : replacementRelease;
    const transport: RpcTransport = { running: true, start: async handlers => { exits.push(handlers.onExit); },
      request: async (_method, _params, options) => { options?.beforeDispatch?.(); options?.onDispatch?.(); return { state: "signed-in" }; },
      notify: async () => {}, respond: async () => {}, respondError: async () => {}, close: stopped };
    return { transport, assertCurrent() {}, release };
  });
  const worker = new ExtensionEngineAccountWorker(launch);
  const signal = new AbortController().signal;
  const request = (expectedWorker?: symbol, dispatched?: (owner: symbol) => void) =>
    worker.request("accountStatus", {}, signal, () => {}, dispatched, expectedWorker);
  let original!: symbol;
  try {
    await request(undefined, owner => { original = owner; });
    const exit = new TransportFault("process_exited", "Fixture account worker exited.");
    await exits[0]!(exit);
    await expect(request()).rejects.toThrow("snapshot is busy");
    expect(launch).toHaveBeenCalledOnce();
    if (action === "request") {
      await expect(request(original)).rejects.toThrow("original account worker exited");
      await expect(request()).resolves.toEqual({ state: "signed-in" });
      await exits[0]!(exit);
      await expect(request()).resolves.toEqual({ state: "signed-in" });
      expect(launch).toHaveBeenCalledTimes(2);
      expect(replacementRelease).not.toHaveBeenCalled();
    } else await worker.close();
    expect(firstRelease).toHaveBeenCalledTimes(2);
    expect(stopped).toHaveBeenCalledOnce();
  } finally { await worker.close(); }
});

it("preserves supported login methods in newer account manifests without granting an unknown kind", () => {
  const engine = { id: "fixture", name: "Fixture", protocol: "acp", entry: "lib/task.mjs" };
  const accountWorker = { entry: "lib/accounts.mjs", methods: [
    { id: "device", label: "Future", kind: "future" }, { id: "1-key", label: "Key", kind: "secret", secretLabel: "Token" },
    { id: "browser", label: "Sign in", kind: "browser", secretLabel: "Ignored" }
  ] };
  expect(parseExtensionTaskEngines([{ ...engine, accountWorker }])[0]?.accountWorker?.methods).toEqual([
    { id: "1-key", label: "Key", kind: "secret", secretLabel: "Token" }, { id: "browser", label: "Sign in", kind: "browser" }]);
  expect(() => parseExtensionTaskEngines([{ ...engine, accountWorker: { ...accountWorker, methods: [...accountWorker.methods, accountWorker.methods[1]] } }]))
    .toThrow("unique");
});

it("keeps an old isolated login inaccessible after an engine is approved for original identity reads only", async () => {
  const store = new OperationalStore(":memory:");
  const backendId = "plugin-acp-" + "c".repeat(32), id = "account-" + "d".repeat(32), split = backendId + "-abcdef01";
  const launch = vi.fn(async () => { throw Error("No account worker available"); });
  const unused = () => { throw new Error("Unexpected credential access."); };
  const pool = new ExtensionEngineAccountPool({ store, backendId, authority: "new-grant", harnessId: "engine", engineName: "Engine",
    declaration: { entry: "worker.mjs", methods: [] }, directory: process.cwd(), assertCurrent() {}, onProvidersChanged() {},
    credentials: { createUploadTicket: unused, consumeServiceInput: unused, redactText: text => text }, worker: new ExtensionEngineAccountWorker(launch) });
  try {
    store.setSetting("backend", backendId, "plugin-acp.accounts.v1", { format: 1, strategy: "order", providers: [{ id: split, strategy: "order" }],
      accounts: [{ id: "default", paused: true }, { id, providerId: split, paused: false, identity: "Private login" }] });
    store.setSetting("session", "previous-task", "plugin-acp.account-binding.v1", { backendId, accountId: id, providerId: split });
    const signal = new AbortController().signal;
    expect(pool.providers().map(provider => provider.id)).toEqual([backendId]);
    await expect(pool.acquire("previous-task", "default", true, signal)).rejects.toBeInstanceOf(EngineAccountUnavailable);
    await expect(pool.observe(id)).rejects.toBeInstanceOf(EngineAccountUnavailable);
    await expect(pool.acquire("new-task", "default", false, signal, backendId)).resolves.toBeUndefined();
    expect(launch).not.toHaveBeenCalled();
    const publicView = await pool.view(false, undefined, signal);
    expect(publicView.accounts.map(row => row.id)).toEqual(["default"]);
    expect(publicView.methods).toEqual([]);
    expect(publicView.accounts[0]?.paused).toBe(false);
    expect(launch).toHaveBeenCalledOnce();
  } finally { await pool.close(); store.close(); }
});

it("binds a sign-in receipt to the submitting connection, backend and exact provider", () => {
  const store = new OperationalStore(":memory:");
  try {
    const owner = store.createConnection({ id: "original", name: "Original", authKeyDigest: "original-digest" });
    const backendId = "engine", providerId = "engine-abcdef01", id = "split-login";
    store.claimAuthorizedDeferredEffectOperation(owner.id, owner.authKeyDigest, {
      id, kind: "managePluginEngineAccount", body: { backendId, providerId, action: "login" }
    }, () => {});
    const { bodyHash } = store.getOperation(id);
    expect(readEngineAccountReceipt(store, owner, backendId, id)).toBeUndefined();
    expect(readEngineAccountReceipt(store, owner, backendId, id, backendId)).toBeUndefined();
    expect(readEngineAccountReceipt(store, owner, backendId, id, providerId, bodyHash)).toMatchObject({ operationId: id, state: "pending" });
    expect(() => readEngineAccountReceipt(store, owner, backendId, id, providerId, "another-selection")).toThrow("different account inputs");
    expect(() => readEngineAccountReceipt(store, { ...owner, id: "other" }, backendId, id, providerId)).toThrow("unavailable");
    expect(() => readEngineAccountReceipt(store, owner, "other", id, providerId)).toThrow("unavailable");
  } finally { store.close(); }
});

function probeFixture(withCapacity = false) {
  const store = new OperationalStore(":memory:"), backendId = "plugin-acp-" + "c".repeat(32);
  const unused = () => { throw new Error("Unexpected engine process or credential access."); };
  const worker = new ExtensionEngineAccountWorker(unused);
  const request = vi.spyOn(worker, "request");
  const capacity = withCapacity ? new SubscriptionCapacity({ store, ownerId: "owner", running: () => false, capture: async () => undefined }) : undefined;
  const pool = new ExtensionEngineAccountPool({ store, backendId, capacity, authority: "grant", harnessId: "engine", engineName: "Engine",
    declaration: { entry: "worker.mjs", reportsUsage: true, methods: [{ id: "browser", kind: "browser", label: "Sign in" }] },
    directory: process.cwd(), assertCurrent() {}, onProvidersChanged() {},
    credentials: { createUploadTicket: unused, consumeServiceInput: unused, redactText: text => text }, worker });
  vi.spyOn(pool, "directory").mockImplementation(async id => id === "default" ? undefined : id);
  return { pool, request, store, backendId, close: async () => { await pool.close(); store.close(); } };
}

it("refreshes only the original account's usage and keeps the selected provider and status intact", async () => {
  const { pool, request, backendId, close } = probeFixture();
  const chosen = "account-" + "a".repeat(32), outside = "account-" + "b".repeat(32), separate = `${backendId}-abcdef01`;
  const signal = new AbortController().signal;
  const onChanged = vi.fn();
  const stop = pool.onChanged(onChanged);
  try {
    pool.save([{ id: "default", paused: false }, { id: chosen, paused: false }, { id: outside, paused: false, providerId: separate }],
      { strategy: "order", providers: [{ id: separate, strategy: "order" }] });
    request.mockImplementation(async (method, params) => {
      const directory = typeof params === "object" && params !== null && "accountDir" in params ? params.accountDir : undefined;
      if (method === "usage") return directory === undefined ? quota : null;
      return status(directory === chosen ? "Chosen identity" : "Original identity");
    });
    const before = await pool.view(false, undefined, signal, backendId);
    expect(before.canRefreshUsage).toBe(true);
    expect(before.accounts[1]).toMatchObject({ id: chosen, identity: "Chosen identity", state: "signed-in", quota: undefined });
    request.mockClear().mockResolvedValueOnce({ ...quota, windows: [{ label: "Plan", remainingPercent: 71 }] });
    onChanged.mockClear();

    const after = await pool.view(false, undefined, signal, backendId, undefined, { kind: "refreshUsage", accountId: chosen });
    expect(request.mock.calls.map(([method, params]) => [method, params])).toEqual([["usage", { harnessId: "engine", accountDir: chosen }]]);
    expect(after.revision).toBe(before.revision);
    expect(after.accounts[0]).toEqual(before.accounts[0]);
    expect(after.accounts[1]).toMatchObject({ id: chosen, identity: "Chosen identity", state: "signed-in", quota: { windows: [{ remainingPercent: 71 }] } });
    expect(onChanged).toHaveBeenCalledExactlyOnceWith("usage");
    expect(await pool.view(false, undefined, signal, backendId, undefined, { kind: "cached" })).toEqual(after);
    await expect(pool.view(false, undefined, signal, backendId, undefined, { kind: "refreshUsage", accountId: outside })).rejects.toBeInstanceOf(EngineAccountUnavailable);
    expect(request).toHaveBeenCalledOnce();
  } finally { stop(); await close(); }
});

it("rejects original-account usage after its visible assignment changes during the worker read", async () => {
  const { pool, request, backendId, close } = probeFixture();
  const chosen = "account-" + "a".repeat(32), separate = `${backendId}-abcdef01`;
  const signal = new AbortController().signal;
  let release!: () => void;
  const reading = new Promise<void>(resolve => { release = resolve; });
  try {
    pool.save([{ id: "default", paused: false }, { id: chosen, paused: false }]);
    request.mockImplementation(async method => method === "usage" ? null : status("Current account"));
    await pool.view(false, undefined, signal, backendId);
    request.mockClear().mockImplementationOnce(async () => { await reading; return quota; });
    const pending = pool.view(false, undefined, signal, backendId, undefined, { kind: "refreshUsage", accountId: chosen });
    const rejected = expect(pending).rejects.toThrow("The engine accounts changed while reading them.");
    await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
    pool.save([{ id: "default", paused: false }, { id: chosen, paused: false, providerId: separate }],
      { strategy: "order", providers: [{ id: separate, strategy: "order" }] });
    release();
    await rejected;
    const changed = await pool.view(false, undefined, signal, separate, undefined, { kind: "cached" });
    expect(changed.accounts).toEqual([expect.objectContaining({ id: chosen, quota: undefined })]);
    expect(request).toHaveBeenCalledOnce();
  } finally { release(); await close(); }
});

it("keeps a shared account probe running when either observer cancels", async () => {
  const { pool, request, close } = probeFixture();
  const original = new AbortController(), second = new AbortController(), surviving = new AbortController();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  request.mockImplementation(async (method, _params, signal) => {
    if (method !== "accountStatus") return quota;
    await gate;
    signal.throwIfAborted();
    return status("Original");
  });
  const start = () => expect(request.mock.calls.filter(([method]) => method === "accountStatus")).toHaveLength(1);
  const one = expect(pool.observe("default", true, undefined, original.signal)).rejects.toMatchObject({ name: "AbortError" });
  try {
    await vi.waitFor(start);
    const two = expect(pool.observe("default", true, undefined, second.signal)).rejects.toMatchObject({ name: "AbortError" });
    const pending = pool.observe("default", false, undefined, surviving.signal);
    second.abort(); original.abort();
    await Promise.all([one, two]);
    release();
    await expect(pending).resolves.toMatchObject({ status: { identity: "Original" } });
    start();
  } finally { release(); await close(); }
});

it("refuses a paused pinned account before starting its worker probe", async () => {
  const { pool, store, backendId, request, close } = probeFixture();
  try {
    pool.save([{ id: "default", paused: true }]);
    store.setSetting("session", "pinned-task", "plugin-acp.account-binding.v1", { backendId, accountId: "default", providerId: backendId });
    await expect(pool.acquire("pinned-task", "alpha", true, new AbortController().signal)).rejects.toBeInstanceOf(EngineAccountUnavailable);
    expect(request).not.toHaveBeenCalled();
  } finally { await close(); }
});
const status = (name: string) => ({ state: "signed-in", identity: { name }, fingerprint: name });
const quota = { updatedAt: 123000, windows: [{ label: "Plan", remainingPercent: 43 }] };

it("keeps a learned plugin quota period only for an exact period or a named group suffix", async () => {
  const raw = ["Hourly", "本週", "daily", "每月", "5 HOURS", "组 · 90 分钟", "Group · 7 days", "2wk",
    "12 monthly", "Group - 5h", "10 minutes remaining", "0 h", "527041 m", "Plan"].map(label => ({ label, remainingPercent: 70 }));
  const parsed = readEngineQuota({ updatedAt: 123000, windows: [...raw, { label: "Weekly", remainingPercent: 80, windowMinutes: 45 }] }, value => value);
  expect(parsed?.windows?.map(engineCapacityMinutes)).toEqual([60, 10080, 1440, 43200, 300, 90, 10080, 20160,
    undefined, undefined, undefined, undefined, undefined, undefined, 45]);
  const balanceOnly = { updatedAt: 123000, balances: [{ currency: "USD", amount: "12.0000" }] };
  expect(readEngineQuota(balanceOnly, value => value)).toEqual(balanceOnly);
  expect(readEngineQuota({ ...balanceOnly, windows: [{ label: "Weekly", remainingPercent: 30, windowMinutes: 0 }] }, value => value)).toBeUndefined();
  const { pool, request, backendId, close } = probeFixture(true);
  const signal = new AbortController().signal;
  request.mockImplementation(async (method): ReturnType<RpcTransport["request"]> => method === "usage"
    ? { updatedAt: Date.now(), windows: [{ label: "Weekly", remainingPercent: 31 },
      { label: "Opus · 5h", remainingPercent: 12 },
      { label: "Private · daily", remainingPercent: 40, models: ["private"] }] } : status("original"));
  try {
    const windows = (await pool.view(true, undefined, signal)).accounts[0]!.quota!.windows;
    expect(windows).toMatchObject([{ windowMinutes: 10080, capacity: { status: "warming" } },
      { windowMinutes: 300, capacity: { status: "warming" } }, { windowMinutes: 1440, capacity: { status: "warming" } }]);
    const inspected = pool.peekProviderInfo(backendId, "alpha")?.windows;
    expect(inspected).toMatchObject([{ usedPercent: 69 }]);
    expect(inspected?.[0]?.windowMinutes).toBeUndefined();
    const [shared] = await readSharedEngineQuota(pool, backendId, signal, { cachedOnly: true, modelId: "opus" });
    expect(shared?.usage?.buckets.map(row => row.primaryWindow?.usedPercent)).toEqual([69, 88]);
    expect(shared?.usage?.buckets.map(row => row.primaryWindow?.windowMinutes)).toEqual([undefined, undefined]);
    expect(shared?.usage?.buckets.every(row => row.primaryWindow?.capacity === undefined)).toBe(true);
  } finally { await close(); }
});

it("keeps a learned plugin quota on the same account and out of shared usage", async () => {
  const { pool, request, backendId, close } = probeFixture(true);
  const signal = new AbortController().signal;
  let used = 10, id = "first";
  request.mockImplementation(async method => method === "usage"
    ? { updatedAt: Date.now() + used, windows: [{ label: "Plan", windowMinutes: 300, remainingPercent: 100 - used },
      { label: "Opus", windowMinutes: 300, remainingPercent: 100 - used }] }
    : status(id));
  const view = async () => (await pool.view(true, undefined, signal)).accounts[0]!.quota!.windows![0]!;
  try {
    expect((await view()).capacity?.status).toBe("warming");
    const startedAt = Date.now();
    pool.options.capacity!.record({ backendId, providerId: backendId, accountId: "default", modelId: "alpha",
      measuredAt: startedAt + 15, startedAt, currency: "USD", usage: { changed: true, inputTokens: 10, outputTokens: 10,
        cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 20, day: "2026-12-29", costMicros: 1_000_000, costComplete: true, estimated: true } });
    used = 30;
    expect((await view()).capacity).toMatchObject({ status: "ready", fullUsd: 5, remainingUsd: 3.5 });
    expect(pool.peekProviderInfo(backendId, "alpha")?.windows?.[0]?.capacity).toMatchObject({ status: "ready", fullUsd: 5, remainingUsd: 3.5 });
    expect(pool.peekProviderInfo(backendId, "opus")?.windows?.[1]?.capacity).toMatchObject({ status: "warming", sampleCount: 0 });
    expect((await readSharedEngineQuota(pool, backendId, signal))[0]?.usage?.primaryWindow?.capacity).toBeUndefined();
    id = "replacement";
    expect((await view()).capacity?.fullUsd).toBeUndefined();
    expect(pool.peekProviderInfo(backendId, "alpha")?.windows?.[0]?.capacity?.fullUsd).toBeUndefined();
  } finally { await close(); }
});

it("inspects only the bound or unique engine account's cached quota without starting a worker or rotating a selection", async () => {
  const { pool, request, store, backendId, close } = probeFixture();
  const chosen = "account-" + "7".repeat(32);
  const accounts = [{ id: "default", paused: false }, { id: chosen, paused: false }];
  const at = Date.now();
  try {
    pool.save(accounts);
    store.upsertBackend({ id: backendId, displayName: "Engine", version: "test", health: "healthy", adapterKind: "fixture", instanceGeneration: 0,
      installationState: "installed", authenticationState: "authenticated", capabilities: new Map(), models: [], tools: [], diagnostics: [] });
    store.upsertTarget({ id: "project", backendId, displayName: "Project", workspaceRoot: process.cwd(), managed: false, trusted: true });
    store.createSession({ id: "task", backendId, targetId: "project", title: "task", binding: { opaqueRef: "task", generation: 1 },
      pinned: false, archived: false, permissionMode: "ask", planMode: false, fastMode: false, createdAt: 1, updatedAt: 1 });
    store.setSetting("session", "task", "plugin-acp.account-binding.v1", { backendId, accountId: chosen });
    request.mockImplementation(async (method, params): ReturnType<RpcTransport["request"]> => {
      const selected = typeof params === "object" && params !== null && "accountDir" in params && params.accountDir === chosen;
      if (method !== "usage") return { ...status(selected ? "private-selected" : "private-original"), plan: selected ? "plus" : "free" };
      return { updatedAt: at, windows: [
        { label: "private-name", remainingPercent: selected ? 60 : 90, windowMinutes: 300 },
        { label: "private-model", models: ["alpha"], remainingPercent: 50, windowMinutes: 10_080 },
        { label: "private-other", models: ["beta"], remainingPercent: 40, windowMinutes: 10_080 },
        { label: "Opus", remainingPercent: 40, windowMinutes: 10_080 }
      ] };
    });
    expect(pool.peekProviderInfo(backendId, "alpha", "task")).toEqual({ reportsUsage: true });
    expect(request).not.toHaveBeenCalled();
    await pool.view(false, undefined, new AbortController().signal);
    request.mockClear();
    expect(pool.peekProviderInfo(backendId, "alpha")).toEqual({ reportsUsage: true });
    const info = pool.peekProviderInfo(backendId, "alpha", "task");
    expect(info).toMatchObject({ plan: "plus", observedAt: at, windows: [
      { usedPercent: 40, windowMinutes: 300, scoped: false },
      { usedPercent: 50, windowMinutes: 10_080, scoped: true }
    ] });
    expect(JSON.stringify(info)).not.toMatch(/private-|account-|fingerprint|identity/u);
    pool.save(accounts.map(account => ({ ...account, paused: account.id === chosen })));
    expect(pool.peekProviderInfo(backendId, "alpha")?.plan).toBe("free");
    expect(pool.peekProviderInfo(backendId, "alpha", "task")?.plan).toBe("plus");
    pool.invalidate(chosen);
    expect(pool.peekProviderInfo(backendId, "alpha", "task")).toEqual({ reportsUsage: true });
    expect(request).not.toHaveBeenCalled();
  } finally { await close(); }
});

it("notifies observers on native occupancy and cooling changes without waking them for an identical observation", async () => {
  const { pool, request, close } = probeFixture(), signal = new AbortController().signal;
  const listener = vi.fn(), stop = pool.onChanged(listener);
  pool.onChanged(() => { throw new Error("Discarded observer"); });
  request.mockImplementation(async method => method === "usage" ? quota : status("Original"));
  const view = async () => (await pool.view(false, undefined, signal)).accounts[0]!;
  try {
    expect(await view()).toMatchObject({ state: "signed-in", running: 0 });
    expect(listener).toHaveBeenCalledOnce(); listener.mockClear();
    await pool.view(true, undefined, signal);
    expect(listener).not.toHaveBeenCalled();
    const lease = (await pool.acquire("first-assignment", "alpha", false, signal))!;
    expect(listener).toHaveBeenCalled(); expect(await view()).toMatchObject({ running: 1 });
    listener.mockClear(); lease.cool({ kind: "usage-limit" });
    expect(listener).toHaveBeenCalledOnce(); expect(await view()).toMatchObject({ state: "limited" });
    listener.mockClear(); lease.idle(); lease.release();
    expect(listener).toHaveBeenCalledOnce(); expect(await view()).toMatchObject({ running: 0 });
    listener.mockClear(); pool.clearCooling("default");
    expect(listener).toHaveBeenCalledOnce(); expect(await view()).toMatchObject({ state: "signed-in" });
    stop(); listener.mockClear(); pool.invalidate("default"); await view();
    expect(listener).not.toHaveBeenCalled();
  } finally { stop(); await close(); }
});

it("rechecks the selected account after native verification and keeps other accounts on their cached observations", async () => {
  const { pool, request, backendId, close } = probeFixture(), signal = new AbortController().signal;
  const id = "account-" + "7".repeat(32), outside = "account-" + "8".repeat(32), split = backendId + "-abcdef01";
  let verified = false;
  request.mockImplementation(async (method, params): ReturnType<ExtensionEngineAccountWorker["request"]> => {
    if (typeof params !== "object" || Array.isArray(params)) throw new Error("Missing account request");
    const checking = params.accountDir === id && !verified;
    if (method === "usage") return checking ? null : quota;
    return checking ? { ...status("Bound"), verification: { url: "https://verify.example/identity" } } : status(params.accountDir ? "Bound" : "Original");
  });
  try {
    pool.save([{ id: "default", paused: false }, { id, paused: false }, { id: outside, providerId: split, paused: false }],
      { strategy: "order", providers: [{ id: split, strategy: "order" }] });
    expect((await pool.view(false, undefined, signal)).accounts[1]?.state).toBe("verification-required");
    request.mockClear(); verified = true;
    await expect(pool.view(false, undefined, signal, backendId, outside)).rejects.toThrow("selected engine account changed");
    expect(request).not.toHaveBeenCalled();
    const current = await pool.view(false, undefined, signal, backendId, id);
    expect(current.accounts[1]).toMatchObject({ state: "signed-in", quota: { windows: [{ remainingPercent: 43 }] } });
    expect(request.mock.calls.length).toBeGreaterThan(0);
    expect(request.mock.calls.every(([, params]) => typeof params === "object" && !Array.isArray(params) && params.accountDir === id)).toBe(true);
  } finally { await close(); }
});

it("keeps the plugin group continuation reserve on the tightest window and rechecks the bound account before dispatch", async () => {
  const { pool, request, backendId, close } = probeFixture(), signal = new AbortController().signal;
  const sibling = "account-" + "7".repeat(32);
  request.mockImplementation(async (method, params): ReturnType<ExtensionEngineAccountWorker["request"]> => {
    if (typeof params !== "object" || Array.isArray(params)) throw Error("Missing account parameters.");
    if (method === "accountStatus") return status(params.accountDir ? "Sibling" : "Original");
    return { updatedAt: Date.now(), windows: [
      { label: "Week", remainingPercent: 99, windowMinutes: 10_080 },
      { label: "Day", remainingPercent: params.accountDir ? 31 : 30, models: ["alpha"], windowMinutes: 300 },
      { label: "Other", remainingPercent: 0, models: ["beta"], windowMinutes: 300 }
    ] };
  });
  try {
    pool.save([{ id: "default", paused: false }, { id: sibling, paused: false }], { strategy: "order", providers: [] });
    expect(await pool.providerGroupModel(backendId, "alpha", signal)).toMatchObject({ minWindowLeft: 31, headroom: 99 });
    const lease = (await pool.acquire("reserved", "alpha", false, signal, backendId, undefined, undefined, 30))!;
    expect(lease.id).toBe(sibling);
    lease.idle();
    await expect(lease.startPrompt("alpha", signal, 31)).rejects.toBeInstanceOf(EngineAccountUnavailable);
    await lease.startPrompt("alpha", signal, 30);
    expect(() => lease.assertDispatchable("alpha", 31)).toThrow(EngineAccountUnavailable);
    expect(() => lease.assertDispatchable("alpha", 30)).not.toThrow();
    lease.release();
    await expect(pool.acquire("blocked", "alpha", false, signal, backendId, undefined, undefined, 31)).rejects.toBeInstanceOf(EngineAccountUnavailable);
  } finally { await close(); }
});

it("requires fresh timed quota for the exact plugin group continuation model and never exports account details", async () => {
  const { pool, request, backendId, close } = probeFixture(), signal = new AbortController().signal;
  let mode: "valid" | "stale" | "failed" | "exhausted" | "unknown" | "logged-out" = "valid";
  request.mockImplementation(async (method): ReturnType<ExtensionEngineAccountWorker["request"]> => {
    if (method === "accountStatus") return mode === "logged-out" ? { state: "signed-out" } : status("Private identity");
    if (mode === "failed") throw Error("The live quota read failed");
    return { updatedAt: Date.now() - (mode === "stale" ? 11 * 60_000 : 0), windows: [
      { label: "Private name", models: ["alpha"], remainingPercent: mode === "exhausted" ? 0 : 53,
        ...(mode !== "unknown" && { windowMinutes: 300 }) },
      { label: "Expired", remainingPercent: 0, resetsAt: Date.now() - 10_000 }
    ] };
  });
  const read = (model = "alpha") => pool.providerGroupModel(backendId, model, signal);
  try {
    const ready = await read();
    expect(ready).toMatchObject({ usesAccounts: true, exhausted: false, headroom: 53 });
    expect(JSON.stringify(ready)).not.toContain("Private");
    mode = "failed";
    expect((await read())?.headroom).toBeUndefined();
    mode = "valid";
    expect((await read("beta"))?.headroom).toBeUndefined();
    mode = "unknown";
    expect((await read())?.headroom).toBeUndefined();
    mode = "stale";
    expect((await read())?.headroom).toBeUndefined();
    mode = "exhausted";
    expect((await read())?.exhausted).toBe(true);
    mode = "logged-out";
    expect((await read())?.exhausted).toBe(true);
    expect(await pool.providerGroupModel(backendId + "-abcdef01", "alpha", signal)).toBeUndefined();
  } finally { await close(); }
});

it("publishes only current anonymous quota for accounts still serving the granted Provider after a probe", async () => {
  const { pool, request, backendId, close } = probeFixture(), signal = new AbortController().signal;
  const [active, moved, loggedOut, changed] = ["1", "2", "3", "4"].map(number => "account-" + number.repeat(32)) as [string, string, string, string];
  const split = backendId + "-abcdef01", layout = { strategy: "order" as const, providers: [{ id: split, strategy: "order" as const }] };
  const accounts = [{ id: "default", paused: true }, ...[active, moved, loggedOut, changed].map(id => ({ id, paused: false }))];
  pool.save(accounts, layout); pool.identities.expectRelogin(changed, "Expected identity");
  let markStarted!: () => void, finish!: () => void;
  const started = new Promise<void>(resolve => { markStarted = resolve; }), gate = new Promise<void>(resolve => { finish = resolve; });
  request.mockImplementation(async (method, params): ReturnType<ExtensionEngineAccountWorker["request"]> => {
    if (typeof params !== "object" || Array.isArray(params) || !params.accountDir) throw Error("Unexpected account probe.");
    if (method === "accountStatus") return params.accountDir === loggedOut ? { state: "signed-out" } : status("Private identity");
    if (params.accountDir === moved) { markStarted(); await gate; }
    return { updatedAt: 123000, windows: [{ label: "Expired", remainingPercent: 15, resetsAt: 100 },
      { label: "Monthly", remainingPercent: 42, models: ["private.model"] }], balances: [{ currency: "EUR", amount: "750" }, { currency: "CNY", amount: "40.50" }] };
  });
  try {
    expect(await readSharedEngineQuota(pool, backendId, signal, { cachedOnly: true })).toMatchObject([{ state: "unavailable" }]);
    expect(request).not.toHaveBeenCalled();
    const reading = readSharedEngineQuota(pool, backendId, signal);
    await started; pool.save(accounts.map(row => row.id === moved ? { ...row, providerId: split } : row), layout); finish();
    const views = await reading;
    request.mockClear();
    expect(await readSharedEngineQuota(pool, backendId, signal, { cachedOnly: true })).toEqual(views);
    expect(request).not.toHaveBeenCalled();
    expect(views).toMatchObject([{ state: "ready", usage: { providerId: "shared-provider", buckets: [{ id: "window-1", displayName: "Monthly", primaryWindow: { usedPercent: 58 } }],
      credits: { balance: "40.50", currencyCode: "CNY" } } }]);
    const allowed = await readSharedEngineQuota(pool, backendId, signal, { cachedOnly: true, modelId: "private.model" });
    expect(allowed[0]?.usage?.buckets).toMatchObject([{ scoped: true, primaryWindow: { usedPercent: 58 } }]);
    const different = await readSharedEngineQuota(pool, backendId, signal, { cachedOnly: true, modelId: "other.model" });
    expect(different[0]?.usage?.buckets).toEqual([]);
    expect(different[0]?.usage?.credits).toMatchObject({ balance: "40.50", currencyCode: "CNY" });
    expect(request).not.toHaveBeenCalled();
    const publicText = JSON.stringify(views, (_, value) => typeof value === "bigint" ? value.toString() : value);
    for (const privateValue of [backendId, active, moved, "Private identity", "private.model", "Expired", "EUR", "750"]) expect(publicText).not.toContain(privateValue);
    pool.save(accounts.map(row => ({ ...row, paused: true })), layout);
    expect(await readSharedEngineQuota(pool, backendId, signal)).toMatchObject([{ state: "unavailable" }]);
    expect(await readSharedEngineQuota(undefined, backendId, signal)).toMatchObject([{ state: "unsupported" }]);
  } finally { finish(); await close(); }
});

it("reports only a same-provider replacement for a remote native task and leaves the next assignment unconsumed", async () => {
  const { pool, request, backendId, store, close } = probeFixture(), signal = new AbortController().signal;
  const first = "account-" + "7".repeat(32), second = "account-" + "8".repeat(32), split = backendId + "-abcdef01";
  const layout = { strategy: "rotate" as const, providers: [{ id: split, strategy: "order" as const }] };
  const primary = { id: "default", paused: false }, a = { id: first, paused: false }, b = { id: second, paused: false };
  request.mockImplementation(async (method, params) => {
    if (typeof params !== "object" || Array.isArray(params)) throw Error("Missing account parameters.");
    if (method === "usage") return params.accountDir ? quota : { updatedAt: 1, windows: [{ label: "Scoped", models: ["alpha"], remainingPercent: 0 }] };
    return status(typeof params.accountDir === "string" ? params.accountDir : "original");
  });
  try {
    pool.save([primary, a, b], layout);
    for (let i = 0; i < 2; i++) expect(await pool.readHostedAccountState("task", backendId, "alpha", signal))
      .toEqual({ number: 1, disabled: false, blocked: true, available: true });
    expect(await pool.readHostedAccountState("task", backendId, "beta", signal)).toEqual({ number: 1, disabled: false, blocked: false, available: false });
    const lease = await pool.acquire("new-task", "alpha", false, signal, backendId);
    expect(lease?.id).toBe(first); lease!.release();
    store.setSetting("session", "task", "plugin-acp.account-binding.v1", { backendId, providerId: backendId, accountId: first });
    pool.save([primary, { ...a, paused: true, providerId: split }, { ...b, providerId: split }], layout);
    expect(await pool.readHostedAccountState("task", backendId, "alpha", signal)).toEqual({ number: 1, disabled: true, blocked: false, available: false });
    expect(await pool.readHostedAccountState("task", split, "alpha", signal)).toBe(null);
    pool.save([primary, b], layout);
    expect(await pool.readHostedAccountState("task", backendId, "alpha", signal)).toEqual({ number: 0, disabled: true, blocked: false, available: true });
  } finally { await close(); }
});

it("reports an unassigned task without probing an account and fences a legacy read across a native account change", async () => {
  const { pool, request, backendId, store, close } = probeFixture(), signal = new AbortController().signal;
  const alias = "account-" + "3".repeat(32);
  pool.save([{ id: "default", paused: false }, { id: alias, paused: false }]);
  store.upsertBackend({ id: backendId, displayName: "Engine", version: "test", health: "healthy", adapterKind: "fixture", instanceGeneration: 0,
    installationState: "installed", authenticationState: "authenticated", capabilities: new Map(), models: [], tools: [], diagnostics: [] });
  store.upsertTarget({ id: "project", backendId, displayName: "Project", workspaceRoot: process.cwd(), managed: false, trusted: true });
  for (const [id, nativeSessionId] of [["draft", undefined], ["legacy", "original-native-session"]] as const) {
    store.createSession({ id, backendId, targetId: "project", title: id, binding: { opaqueRef: id, generation: 1, nativeSessionId },
      pinned: false, archived: false, permissionMode: "ask", planMode: false, fastMode: false, createdAt: 1, updatedAt: 1 });
  }
  let markStarted!: () => void, finish!: () => void;
  const started = new Promise<void>(resolve => { markStarted = resolve; }), gate = new Promise<void>(resolve => { finish = resolve; });
  let hold = false;
  request.mockImplementation(async (method, params) => {
    if (method === "usage") return quota;
    if (typeof params !== "object" || Array.isArray(params)) throw new Error("Missing account parameters.");
    if (params.accountDir === alias) return status("Replacement");
    if (hold) { markStarted(); await gate; }
    return status("Original");
  });
  try {
    expect(await pool.view(true, "draft", signal)).toMatchObject({ boundAccountId: undefined, accounts: [] });
    expect(request).not.toHaveBeenCalled();
    expect(await pool.view(true, "legacy", signal)).toMatchObject({ boundAccountId: "default", accounts: [{ identity: "Original" }] });
    hold = true;
    const reading = pool.view(true, "legacy", signal);
    await started;
    const replacement = await pool.acquire("legacy", "alpha", false, signal, backendId, new Set(["default"]));
    expect(replacement?.id).toBe(alias); replacement!.release();
    finish();
    await expect(reading).rejects.toThrow("task's engine account changed");
    expect(await pool.view(true, "legacy", signal)).toMatchObject({ boundAccountId: alias, accounts: [{ identity: "Replacement" }] });
  } finally { finish(); await close(); }
});

it("retries the only native account after a remembered refusal and still respects current quota", async () => {
  const { pool, request, close } = probeFixture(), signal = new AbortController().signal;
  let exhausted = false;
  request.mockImplementation(async method => method === "accountStatus" ? status("Original")
    : exhausted ? { ...quota, windows: [{ label: "Plan", remainingPercent: 0 }] } : quota);
  const fresh = (id: string) => pool.acquire(id, "alpha", false, signal);
  try {
    const first = await fresh("first");
    first!.cool({ kind: "overloaded" }); first!.release();
    const retry = await fresh("retry");
    expect(retry?.id).toBe("default"); retry!.release();
    pool.save([...pool.settings().accounts, { id: "account-" + "2".repeat(32), paused: true }]);
    await expect(fresh("multiple")).rejects.toBeInstanceOf(EngineAccountUnavailable);
    pool.save([{ id: "default", paused: false }]);
    exhausted = true; pool.invalidate("default");
    await expect(fresh("exhausted")).rejects.toBeInstanceOf(EngineAccountUnavailable);
  } finally { await close(); }
});

it("counts a duplicate native identity once within its provider and keeps a detached provider's capacity independent", async () => {
  const { pool, request, backendId, close } = probeFixture(), signal = new AbortController().signal;
  const alias = "account-" + "2".repeat(32), detached = backendId + "-abcd1234";
  const accounts = [{ id: "default", paused: false, limit: 1 }, { id: alias, paused: false, limit: 1 }];
  request.mockImplementation(async method => method === "accountStatus" ? status("Same owner") : quota);
  pool.save(accounts);
  try {
    const first = await pool.acquire("first", "alpha", false, signal);
    expect(first?.id).toBe("default");
    await expect(pool.acquire("same-provider", "alpha", false, signal)).rejects.toBeInstanceOf(EngineAccountUnavailable);
    pool.save([accounts[0]!, { ...accounts[1]!, providerId: detached }], { strategy: "order", providers: [{ id: detached, strategy: "order" }] });
    const separate = await pool.acquire("detached", "alpha", false, signal, detached);
    expect(separate?.id).toBe(alias);
    await expect(pool.acquire("full-detached", "alpha", false, signal, detached)).rejects.toBeInstanceOf(EngineAccountUnavailable);
    first!.release(); separate!.release();
  } finally { await close(); }
});

it("stops sharing a directory's capacity after its native login signs out with the old fingerprint", async () => {
  const { pool, request, close } = probeFixture(), signal = new AbortController().signal;
  const active = "account-" + "7".repeat(32);
  let originalSignedIn = true;
  request.mockImplementation(async (method, params): ReturnType<ExtensionEngineAccountWorker["request"]> => {
    if (method === "usage") return null;
    if (typeof params !== "object" || Array.isArray(params)) throw new Error("Missing account request");
    const signedIn = originalSignedIn || params.accountDir === active;
    return { ...status("Account"), state: signedIn ? "signed-in" : "signed-out" };
  });
  try {
    pool.save([{ id: "default", paused: false, limit: 1 }, { id: active, paused: false, limit: 2 }]);
    const first = await pool.acquire("first", "alpha", false, signal);
    expect(first?.id).toBe("default");
    await expect(pool.acquire("full-same-login", "alpha", false, signal)).rejects.toBeInstanceOf(EngineAccountUnavailable);
    first!.release(); originalSignedIn = false;
    await pool.view(true, undefined, signal);
    const one = await pool.acquire("one", "alpha", false, signal);
    const two = await pool.acquire("two", "alpha", false, signal);
    expect([one?.id, two?.id]).toEqual([active, active]);
    await expect(pool.acquire("full-active-login", "alpha", false, signal)).rejects.toBeInstanceOf(EngineAccountUnavailable);
    one!.release(); two!.release();
  } finally { await close(); }
});

it("uses a ready account within two seconds and waits for the next individual probe if every ready account is full", async () => {
  const { pool, request, close } = probeFixture();
  const fast = "account-" + "1".repeat(32), slow = "account-" + "2".repeat(32), waiter = "account-" + "3".repeat(32);
  pool.save([{ id: fast, paused: false, limit: 1 }, { id: slow, paused: false }, { id: waiter, paused: false }]);
  const signal = new AbortController().signal;
  const releases = new Map<string, () => void>();
  request.mockImplementation(async (method, params) => {
    if (typeof params !== "object" || Array.isArray(params)) throw new Error("Missing account worker parameters.");
    const id = String(params["accountDir"]);
    if (method === "usage") return quota;
    if (id !== fast) await new Promise<void>(resolve => releases.set(id, resolve));
    return status(id);
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const first = pool.acquire("first", "default", false, signal);
    await vi.advanceTimersByTimeAsync(2000);
    const lease = await first;
    expect(lease?.id).toBe(fast);
    let finished = false;
    const second = pool.acquire("second", "default", false, signal).then(lease => { finished = true; return lease; });
    await vi.advanceTimersByTimeAsync(2000); expect(finished).toBe(false);
    releases.get(waiter)!(); const next = await second;
    expect(next?.id).toBe(waiter);
    expect(request.mock.calls.filter(([method]) => method === "accountStatus")).toHaveLength(3);
    releases.get(slow)!(); lease?.release(); next?.release();
  } finally { vi.useRealTimers(); await close(); }
});

it("retains a failed quota observation only for the same identity and refreshes the verification state once usage becomes readable", async () => {
  const { pool, request, close } = probeFixture(), signal = new AbortController().signal;
  let name = "Owner", needsVerification = true, available = false, failed = false;
  request.mockImplementation(async method => {
    if (method === "accountStatus") return { ...status(name), ...(needsVerification ? { verification: { url: "https://identity.example/verify" } } : {}) };
    if (failed) throw new Error("Quota probe unreachable");
    if (!available) return null;
    needsVerification = false; return quota;
  });
  try {
    const view = async () => (await pool.view(true, undefined, signal)).accounts[0]!;
    expect(await view()).toMatchObject({ state: "verification-required", quota: undefined });
    available = true;
    expect(await view()).toMatchObject({ state: "signed-in", quota: { observedAt: { seconds: 123n } } });
    failed = true;
    expect(await view()).toMatchObject({ state: "signed-in", quota: { observedAt: { seconds: 123n } } });
    name = "Different owner";
    expect(await view()).toMatchObject({ state: "signed-in", identity: name, quota: undefined });
  } finally { await close(); }
});

it("publishes the newer manual sign-in probe, shares the quota flight, and withholds probes during the original private login", async () => {
  const { pool, request, close } = probeFixture(), signal = new AbortController().signal;
  let finishStatus!: () => void, finishQuota!: () => void, statusReads = 0;
  request.mockImplementation(async method => {
    if (method === "usage") { await new Promise<void>(resolve => { finishQuota = resolve; }); return quota; }
    if (++statusReads === 1) { await new Promise<void>(resolve => { finishStatus = resolve; }); return status("Old"); }
    return status("New");
  });
  try {
    const original = pool.view(false, undefined, signal);
    await vi.waitFor(() => expect(finishStatus).toBeDefined());
    const manual = pool.view(true, undefined, signal);
    await vi.waitFor(() => expect(statusReads).toBe(2));
    finishQuota(); expect((await manual).accounts[0]?.identity).toBe("New");
    finishStatus(); expect((await original).accounts[0]?.identity).toBe("New");
    expect(request.mock.calls.filter(([method]) => method === "usage")).toHaveLength(1);
    pool.invalidate("default");
    pool.logins.set("private-login", { id: "private-login", connectionId: "owner", providerId: pool.options.backendId, accountId: "default", controller: new AbortController(), cancelled: false });
    expect((await pool.view(true, undefined, signal)).accounts[0]?.state).toBe("unknown");
    expect(statusReads).toBe(2);
  } finally { await close(); }
});
