// @vitest-environment jsdom
import { act } from "react";
import { createHash } from "node:crypto";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { create } from "@bufbuild/protobuf";
import { timestampFromMs } from "@bufbuild/protobuf/wkt";
import { GetReceivedProviderShareInsightsResponseSchema, ListProviderSharesResponseSchema } from "@joko/contracts";
import { Code, ConnectError } from "@connectrpc/connect";
import { capabilityNames, DEFAULT_MENUBAR_SETTINGS, ListTaskModelGroupsResponseSchema, PluginEngineAccountPoolSchema, projectMenubarSetup, type DesktopMenubarAction, type DesktopMenubarSnapshot, type MenubarSettings } from "@joko/contracts";
import type { AppController, ControllerState } from "./controller.js";
import { DEFAULT_UI_PREFERENCES } from "./local-state.js";
import { emptySnapshot, type ConnectionProfile, type PartnerProfileView, type ProviderRuntimeView, type SessionAttentionView, type SessionView,
  type UsageHistorySummaryView, type UsageHistoryView } from "./model.js";
import { desktopMenuBarProviderRouteCurrent, desktopMenuBarRouteCurrent, desktopMenuBarSourceKey, desktopMenuBarSources, projectDesktopMenuBar,
  readDesktopMenuBarUsage, useDesktopMenuBar, type DesktopMenuBarSource, type DesktopMenuBarUsage } from "./desktop-menu-bar.js";
import { pluginQuotaRoute, readDesktopPluginQuotas, retainUnreachablePluginQuotas } from "./desktop-menu-bar-plugin-usage.js";
import { QuotaPanel } from "./quota-tray.js";

const now = Date.parse("2026-10-25T08:00:00Z"), today = "2026-10-25";
const profile: ConnectionProfile = { id: "profile", serverId: "node", deviceId: "device", name: "Office", origin: "https://node.example" };
const task: SessionView = { id: "same-task", backendId: "unrelated-id", targetId: "target", name: "Task", state: "running", pinned: false,
  archived: false, generation: 3n, fastMode: false, permissionMode: "ask", planMode: false, updatedAt: now, activeRunStartedAt: now - 10_000 };
const provider: ProviderRuntimeView = { backendId: task.backendId, id: "same-provider", name: "Subscription", kind: "subscription",
  compatibility: "native", authenticationState: "authenticated", endpoint: "", ownerManaged: true,
  supportsLogin: false, loginMethods: [], supportsLogout: true, supportsRefresh: true, credentialSurfaces: [],
  capabilities: new Set([capabilityNames.providerAccountUsage]),
  accountUsage: { primaryWindow: { usedPercent: 80, windowMinutes: 300 }, secondaryWindow: { usedPercent: 90, windowMinutes: 10080 }, observedAt: now } };
function source(remote = false, backendName = "Unfamiliar Backend"): DesktopMenuBarSource {
  return { profile: remote ? { ...profile, id: "other-profile", serverId: "other-node", origin: "https://other.example" } : profile,
    selected: true, ...(remote ? { epoch: 8 } : { connectionGeneration: 4 }), snapshot: { ...emptySnapshot(), generation: 2n,
      providers: [provider], sessions: [task], backends: [{ id: task.backendId, name: backendName, version: "1", health: "healthy", capabilities: new Map() }] } };
}
function actionableSource(remote = false): DesktopMenuBarSource {
  const current = source(remote), backend = current.snapshot.backends[0]!;
  return { ...current, snapshot: { ...current.snapshot,
    backends: [{ ...backend, capabilities: new Map(["input.text", "model.switch"].map(name => [name, { name, supported: true, options: [] }])) }],
    models: [{ backendId: backend.id, providerId: provider.id, providerName: provider.name, modelId: "exact-model", name: "Exact model",
      available: true, supportsImages: false, inputModalities: ["text"], outputModalities: ["text"], supportsFast: false, efforts: [],
      contextWindow: 100, maximumOutputTokens: 10, inputCostMicrosPerMillion: 0, outputCostMicrosPerMillion: 0, currencyCode: "USD" }] } };
}
function summary(currency = "USD", cost = 2): UsageHistorySummaryView {
  const usage = { inputTokens: 50, outputTokens: 40, cacheReadTokens: 10, cacheWriteTokens: 0, totalTokens: 100, costMicros: cost * 1_000_000, currencyCode: currency };
  return { usage, currencyTotals: [{ currencyCode: currency, usage, costComplete: true, estimated: false }], costComplete: true, estimated: false };
}
function usage(currency = "USD", cost = 2): DesktopMenuBarUsage {
  const value = summary(currency, cost);
  const history: UsageHistoryView = { days: [{ day: today, ...value }], modelDaily: [{ day: today, backendId: task.backendId, providerId: provider.id, modelId: "model", ...value }],
    models: [], today: value, last30Days: value, currentStreakDays: 1, longestStreakDays: 1, todayAnomalous: false, generatedAt: now, estimated: false };
  return { history, tasks: [{ key: "group", sessionId: task.id, backendId: task.backendId, providerId: provider.id, modelId: "model", title: task.name,
    referenceAvailable: true, summary: value, measuredAt: now }] };
}
function state(sources = [source()]): ControllerState {
  const current = sources.find(source => source.epoch === undefined)!;
  return { ready: true, connectionState: "connected", connectionGeneration: current.connectionGeneration, profiles: sources.map(source => source.profile),
    activeProfile: current.profile, snapshot: current.snapshot, nativeTaskStatusLiveSources: sources.filter(source => source.epoch !== undefined).map(source => ({
      profile: source.profile, snapshot: source.snapshot, epoch: source.epoch!, partners: source.partners ?? [] })), machineCaches: [], machinePresenceByProfile: {},
    discoveredNodes: [], discoveryState: "idle", managedOrchestratorStatus: undefined, automaticConnectionAvailable: false,
    route: { kind: "session" }, preferences: DEFAULT_UI_PREFERENCES, systemLocale: "en", effectiveLocale: "en", extensionNotifications: [] };
}

it("reads every current task report page for the history's day and never continues a retired gateway", async () => {
  const value = usage(), api = { getUsageHistory: vi.fn(async () => value.history), getUsageReport: vi.fn(async (query: { pageToken?: string }) => ({
    entries: [{ ...value.tasks[0]!, key: query.pageToken || "first", sessionId: query.pageToken || "first" }], summary: summary(), totalGroups: 2, nextPageToken: query.pageToken ? "" : "page-two" })) };
  const result = await readDesktopMenuBarUsage(api, new AbortController().signal, () => true);
  expect(result.tasks).toHaveLength(2); expect(api.getUsageHistory).toHaveBeenCalledWith(90, undefined, undefined, expect.any(AbortSignal));
  expect(api.getUsageReport.mock.calls.map(([query]) => query)).toEqual([
    { group: "task", fromDay: today, throughDay: today, pageToken: "" }, { group: "task", fromDay: today, throughDay: today, pageToken: "page-two" }]);
  let current = true;
  api.getUsageHistory.mockImplementationOnce(async () => { current = false; return value.history; });
  await expect(readDesktopMenuBarUsage(api, new AbortController().signal, () => current)).rejects.toThrow("owner changed");
  expect(api.getUsageReport).toHaveBeenCalledTimes(2);
});

it("groups only live route members on the original device and never promotes a same-model candidate", async () => {
  const base = actionableSource(), backend = base.snapshot.backends[0]!, model = base.snapshot.models[0]!;
  const lender = { ...provider, backendId: "plugin-backend", id: "lender", name: "Other engine" };
  const full = { sourceKey: "private-full", backendId: provider.backendId, providerId: provider.id, modelId: model.modelId };
  const limited = { sourceKey: "private-partial", backendId: lender.backendId, providerId: lender.id, modelId: "wrapped/exact-model" };
  const route = create(ListTaskModelGroupsResponseSchema, { sources: [
    { source: full, available: true }, { source: limited, available: true },
    { source: { sourceKey: "provider-family/openai", providerRouteId: "provider-family/openai", modelId: "exact-model" },
      modelName: "Exact model", providerName: "private-identifier", available: true, routeMembers: [
        { source: limited, sameModelsOnly: true }, { source: full }, { source: limited, sameModelsOnly: true },
        { source: { ...limited, modelId: "unrelated" }, sameModelsOnly: true }
      ] }
  ] });
  const primary = { ...base, snapshot: { ...base.snapshot, providers: [provider, lender],
    backends: [backend, { ...backend, id: lender.backendId, name: "Engine" }],
    models: [model, { ...model, backendId: lender.backendId, providerId: lender.id, modelId: limited.modelId }] } };
  const value = usage();
  let current = true;
  const list = vi.fn(async (_signal?: AbortSignal) => route);
  const api = { getUsageHistory: vi.fn(async () => value.history), getUsageReport: vi.fn(async () => ({ entries: [], summary: summary(), totalGroups: 0, nextPageToken: "" })),
    providerGroupSettingsApi: () => ({ taskModels: { list } }) };
  const read = () => readDesktopMenuBarUsage(api, new AbortController().signal, () => current, primary.snapshot.providers, false);
  const reading = await read();
  const project = async (node: DesktopMenuBarSource, failed = false, original = reading) => projectDesktopMenuBar({
    sources: [node], settings: DEFAULT_MENUBAR_SETTINGS, locale: "en", now,
    readings: new Map([[desktopMenuBarSourceKey(primary), { value: original, failed }]])
  });
  const { view, providerRoutes } = await project(primary);
  const groups = (menu: typeof view) => Object.values(menu.details).flatMap(detail =>
    detail.facts.flatMap(fact => fact.label === "Same models only" ? [{ owner: detail.title, ...fact }] : []));
  expect(groups(view)).toEqual([{ owner: provider.name, label: "Same models only", value: lender.name, sub: model.name }]);
  expect(JSON.stringify(view)).not.toContain("private-");
  const action = Object.values(view.details).find(row => row.title === provider.name)?.action;
  expect(action?.kind === "new-task" && providerRoutes.get(action.providerId)?.backendId).toBe(provider.backendId);
  expect(groups((await project(primary, true)).view)).toEqual([]);
  expect(groups((await project({ ...primary, connectionGeneration: 5 })).view)).toEqual([]);
  expect(groups((await project({ ...primary, snapshot: { ...primary.snapshot, models: [model] } })).view)).toEqual([]);
  const catalog = reading.modelSources!;
  const routed = catalog[2]!, [partial, original] = routed.routeMembers;
  const withMembers = (...routeMembers: typeof routed.routeMembers) =>
    ({ ...reading, modelSources: [...catalog.slice(0, 2), { ...routed, routeMembers }] });
  expect(groups((await project(primary, false, withMembers(partial!))).view)).toEqual([]);
  expect(groups((await project(primary, false, { ...reading, modelSources: [{ ...catalog[0]!, paused: true }, ...catalog.slice(1)] })).view)).toEqual([]);
  const fullPeer = (await project(primary, false, withMembers(original!, { ...partial!, sameModelsOnly: false }))).view;
  expect(groups(fullPeer)).toEqual([]);
  expect(Object.values(fullPeer.details).flatMap(detail => detail.facts).filter(fact => fact.label === "Provider group"))
    .toEqual([{ label: "Provider group", value: lender.name, sub: model.name }]);
  const hidden = await projectDesktopMenuBar({ sources: [primary], locale: "en", now,
    settings: { ...DEFAULT_MENUBAR_SETTINGS, hidden: [view.sources.find(cell => cell.name === lender.name)!.id] },
    readings: new Map([[desktopMenuBarSourceKey(primary), { value: reading }]]) });
  expect(groups(hidden.view)).toEqual([]);
  const remote = { ...source(true), snapshot: primary.snapshot };
  const remoteMenu = await projectDesktopMenuBar({ sources: [base, remote], locale: "zh-CN", now,
    settings: { ...DEFAULT_MENUBAR_SETTINGS, scope: "all" },
    readings: new Map([[desktopMenuBarSourceKey(remote), { value: reading }]]) });
  const owners = Object.values(remoteMenu.view.details).filter(detail => detail.facts.some(fact => fact.label === "仅限同款模型"));
  expect(owners).toHaveLength(1);
  expect(owners[0]?.action).toEqual({ kind: "open-app" });
  list.mockRejectedValueOnce(new Error("Group access withdrawn"));
  expect(groups((await project(primary, false, await read())).view)).toEqual([]);
  list.mockImplementationOnce(async () => { current = false; return route; });
  await expect(read()).rejects.toThrow("owner changed");
});

it("refreshes only authenticated advertised account-usage routes and rechecks ownership before another refresh", async () => {
  const value = usage(); let current = true;
  const api = { getUsageHistory: vi.fn(async () => value.history), getUsageReport: vi.fn(async () => ({ entries: [], summary: summary(), totalGroups: 0, nextPageToken: "" })),
    refreshProviderAccountUsage: vi.fn(async (_backend: string, _provider: string) => undefined) };
  await readDesktopMenuBarUsage(api, new AbortController().signal, () => current, [provider,
    { ...provider, id: "no-capability", capabilities: new Set() }, { ...provider, id: "signed-out", authenticationState: "signedOut" }]);
  expect(api.refreshProviderAccountUsage.mock.calls).toEqual([[provider.backendId, provider.id]]);
  api.refreshProviderAccountUsage.mockImplementationOnce(async () => { current = false; });
  await expect(readDesktopMenuBarUsage(api, new AbortController().signal, () => current, [provider, { ...provider, id: "next" }])).rejects.toThrow("owner changed");
  expect(api.refreshProviderAccountUsage).toHaveBeenCalledTimes(2); expect(api.getUsageHistory).toHaveBeenCalledOnce();
});

it("groups router usage variants only under their original configured model and preserves an exact separate quote", async () => {
  const node = actionableSource(), base = node.snapshot.models[0]!;
  const model = (modelId: string, name: string) => ({ ...base, modelId, name });
  const local = { ...node, snapshot: { ...node.snapshot, models: [
    model("auto", "Local automatic"), model("openrouter/auto", "Auto Router"),
    model("openrouter/auto:online", "Explicit online"), model("openrouter/auto-code", "Auto Code"),
    { ...model("openrouter/free", "Another provider"), providerId: "another" }
  ] } };
  const value = usage();
  const ids = ["openrouter/auto", "openrouter/auto-fast", "openrouter/auto-high[1m]", "openrouter/auto:online",
    "openrouter/auto-code:online", "auto", "private/auto-fast", "openrouter/free:online"];
  const modelDaily = ids.map(modelId => ({ ...value.history.modelDaily[0]!, modelId }));
  const reading = { ...value, history: { ...value.history, modelDaily }, tasks: [
    { ...value.tasks[0]!, modelId: "openrouter/auto-fast" },
    { ...value.tasks[0]!, key: "archived", sessionId: "archived", title: "Archived", modelId: "openrouter/auto-code:online" }
  ] };
  const { view } = await projectDesktopMenuBar({ sources: [local], settings: DEFAULT_MENUBAR_SETTINGS, locale: "en", now,
    readings: new Map([[desktopMenuBarSourceKey(local), { value: reading }]]) });
  for (const period of ["7", "30", "90"] as const) {
    const models = view.usage.scopes.local.models[period];
    expect(models).toHaveLength(6);
    expect(models[0]).toMatchObject({ name: "Auto Router", tokens: 300, money: 6 });
    expect(models.slice(1).map(row => row.name)).toEqual(["Explicit online", "Auto Code", "Local automatic",
      "private/auto-fast", "openrouter/free:online"]);
  }
  expect(view.tasks.find(row => row.title === "Task")?.meta).toContain("Auto Router");
  expect(view.tasks.find(row => row.title === "Archived")?.meta).toContain("Auto Code");
  expect(view.usage.scopes.local.daily.at(-1)?.tokens).toEqual([800, 0, 0]);
  expect(modelDaily.map(row => row.modelId)).toEqual(ids);
});

it("limits learned Plans to visible local subscriptions and keeps signed-in remote capacity on its own detail", async () => {
  const make = (remote: boolean) => {
    const current = source(remote);
    const capacity = { status: "ready" as const, fullUsd: 200, remainingUsd: 0, fullTokens: 40_000_000, remainingTokens: 0,
    sampleCount: 4, observedDeltaPercent: 28, requiredDeltaPercent: 10, currentWindowUsd: 100, currentWindowTokens: 20_000_000,
    cacheReadRatio: 0.8, updatedAt: now };
    const accounts = [{ ...provider, name: remote ? "Remote plan" : "Local plan", accountUsage: {
      primaryWindow: { usedPercent: 20, windowMinutes: 300, capacity: { status: "warming" as const, sampleCount: 1, observedDeltaPercent: 4, requiredDeltaPercent: 10, currentWindowUsd: 3, currentWindowTokens: 1000, updatedAt: now } },
      secondaryWindow: { usedPercent: 100, windowMinutes: 10_080, capacity } } }];
    return { ...current, snapshot: { ...current.snapshot, providers: accounts } };
  };
  const sources = [make(false), make(true)], readings = new Map(sources.map(row => [desktopMenuBarSourceKey(row), { value: usage() }]));
  const project = (hidden: string[] = []) => projectDesktopMenuBar({ sources, readings, settings: { ...DEFAULT_MENUBAR_SETTINGS, hidden }, locale: "en", now });
  const { view } = await project();
  const local = view.sources.find(cell => cell.name === "Local plan")!;
  expect(view.usage.plans).toHaveLength(1);
  expect(view.usage.plans[0]).toMatchObject({ sourceId: local.id, value: "~$200", fraction: 0 });
  for (const cell of view.sources) {
    const facts = view.details[cell.id]!.facts.filter(fact => fact.detail);
    expect(facts).toHaveLength(1);
    expect(facts[0]).toMatchObject({ value: "~$200", sub: expect.stringContaining("~$0"), detail: expect.stringContaining("4 local samples") });
  }
  expect((await project([local.id])).view.usage.plans).toEqual([]);
});

it("presents the owning computer's tray projection and issues only the selected opaque task, account and preference actions", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("requestAnimationFrame", (paint: () => void) => { paint(); return 1; });
  vi.stubGlobal("cancelAnimationFrame", () => {});
  const sources = [source(false, "Zulu"), source(true, "Alpha")];
  const readings = new Map(sources.map(node => [desktopMenuBarSourceKey(node), { value: usage() }]));
  const { view } = await projectDesktopMenuBar({ sources, readings, settings: DEFAULT_MENUBAR_SETTINGS, locale: "en", now });
  const selected = view.sources[1]!, send = vi.fn();
  const element = document.body.appendChild(document.createElement("div"));
  root = createRoot(element);
  const render = async (version: number, next: typeof view) =>
    act(async () => root!.render(<QuotaPanel frame={{ revision: version, view: next, pinned: false }} send={send} />));
  await render(1, view);
  const click = async (text: string) => {
    const button = [...element.querySelectorAll("button")].find(item => item.getAttribute("aria-label") === text || item.textContent === text);
    expect(button, text).toBeDefined();
    await act(async () => button!.click());
  };
  expect(send).toHaveBeenCalledWith({ type: "painted", height: expect.any(Number) });
  expect(element.querySelectorAll(".source progress")).toHaveLength(2);
  await click(selected.accessibilityLabel);
  const action = element.querySelector<HTMLButtonElement>(".scroll button.link")!;
  expect(action.textContent).toBe(view.details[selected.id]!.actionLabel);
  await act(async () => action.click());
  expect(send).toHaveBeenCalledWith({ type: "detail-action", sourceId: selected.id });
  await click("Tasks");
  const taskButton = element.querySelector<HTMLButtonElement>(".scroll button")!;
  await act(async () => taskButton.click());
  expect(send).toHaveBeenCalledWith({ type: "open-session", sessionId: view.activities?.[0]?.sessionId ?? view.tasks[0]!.sessionId });
  await click("Usage");
  expect(element.textContent).toContain("API spending");
  expect(element.querySelectorAll("rect").length).toBeGreaterThan(0);
  await click("Plans");
  expect(element.textContent).toContain("No plan estimates");
  await render(2, { ...view, usage: { ...view.usage, plans: [{ name: selected.name, label: "Plan", value: "~$78", sub: "Weekly", fraction: 0.39, sourceId: selected.id }] } });
  expect(element.textContent).toContain("~$78");
  await click("Settings");
  await click("Hide " + selected.name);
  expect(send).toHaveBeenCalledWith({ type: "settings", patch: { hidden: [selected.id], shown: [] } });
  await click("Move up " + selected.name);
  expect(send).toHaveBeenCalledWith({ type: "settings", patch: { order: [selected.id, view.sources[0]!.id] } });
  await click("Manage devices");
  expect(send).toHaveBeenCalledWith({ type: "open-devices" });
  await click("Pin");
  expect(send).toHaveBeenCalledWith({ type: "pin" });
  await render(3, { ...view, gate: "connection" });
  expect(element.querySelector("nav")).toBeNull();
  expect(element.textContent).not.toContain(selected.name);
  expect(element.querySelector("[role=switch]")).toBeNull();
  expect(JSON.stringify(send.mock.calls)).not.toContain(task.id);
});

it("maps actual Backend names, opaque node/task identities, quota and local/selected histories without guessing Backend IDs", async () => {
  const first = source(false, "Zulu"), second = source(true, "Alpha"), sources = [first, second];
  const readings = new Map(sources.map(source => [desktopMenuBarSourceKey(source), { value: usage() }]));
  const projected = await projectDesktopMenuBar({ sources, readings, settings: DEFAULT_MENUBAR_SETTINGS, locale: "en", now });
  expect(projected.view.tasks.map(task => task.harness).sort()).toEqual(["first", "second"]);
  expect(projected.view.strings["harness.first"]).toBe("Alpha"); expect(projected.view.strings["harness.second"]).toBe("Zulu");
  expect(new Set(projected.view.tasks.map(task => task.sessionId)).size).toBe(2);
  expect(projected.view.sources).toHaveLength(2); expect(projected.view.sources[0]?.value).toBe("10");
  expect(projected.view.sources.map(row => row.name)).toEqual(["Subscription", "Subscription · Office"]);
  const peerId = projected.view.sources[1]!.id;
  expect(projected.view.details[peerId]).toMatchObject({ title: "Subscription · Office", action: { kind: "open-app" } });
  expect(projected.view.manage.find(row => row.id === peerId)?.title).toBe("Subscription · Office");
  expect(projected.view.sources.every(source => source.logoSvg === "joko:mark" && source.id.startsWith("menu-source:"))).toBe(true);
  expect(Object.values(projected.view.details).every(detail => detail.action.kind === "open-app")).toBe(true);
  expect(projected.view.usage.scopes.local.daily.at(-1)?.money).toEqual([0, 2, 0]);
  expect(projected.view.usage.scopes.all.daily.at(-1)?.money).toEqual([2, 2, 0]);
  expect(projected.view.activities).toHaveLength(2);
  expect(projected.routes.size).toBe(4);
  const restarted = { ...first, snapshot: { ...first.snapshot, generation: 9n } };
  const next = await projectDesktopMenuBar({ sources: [restarted], readings: new Map(), settings: DEFAULT_MENUBAR_SETTINGS, locale: "en", now });
  expect(next.view.sources[0]?.id).toBe(projected.view.sources[0]?.id);
  expect(next.view.tasks[0]?.sessionId).not.toBe(projected.view.tasks.find(task => projected.routes.get(task.sessionId)?.source === first)?.sessionId);
  const local = await projectDesktopMenuBar({ sources, readings, settings: { ...DEFAULT_MENUBAR_SETTINGS, scope: "local" }, locale: "en", now });
  expect(local.view.tasks).toHaveLength(1); expect(local.view.sources).toHaveLength(1);
});

it.each(["local", "device", "share"] as const)("announces both live Claude windows for a single authenticated %s source", async kind => {
  const node = actionableSource(), model = node.snapshot.models[0]!;
  const identity = { kind, nativeAdapterKind: "claude-agent-sdk-stdio", groupMemberCount: 0, grouped: false,
    displayName: "Original", nodeId: "private-node", nodeName: "Computer" };
  const project = async (locale: string, source = identity, current = provider) => {
    const owner = { ...node, snapshot: { ...node.snapshot, providers: [current], models: [{ ...model, source }] } };
    const { view } = await projectDesktopMenuBar({ sources: [owner], readings: new Map(), settings: DEFAULT_MENUBAR_SETTINGS, locale, now });
    return view.sources[0]!;
  };
  const cell = await project("en");
  expect(cell).toMatchObject({ name: "Subscription", value: "10", fill: 0.1 });
  expect(cell.accessibilityLabel).toBe("Subscription, 5-hour, 20% left, Weekly, 10% left");
  expect((await project("zh-CN")).accessibilityLabel).toBe("Subscription，5 小时 剩余 20%，本周 剩余 10%");
  for (const other of [{ ...identity, groupMemberCount: 2 }, { ...identity, grouped: true }, { ...identity, nativeAdapterKind: "codex" }]) {
    expect((await project("en", other)).accessibilityLabel).toBe("Subscription, 10% left");
  }
  const expired = { ...provider, accountUsage: { ...provider.accountUsage!, primaryWindow: { ...provider.accountUsage!.primaryWindow!, resetAt: now } } };
  expect((await project("en", identity, expired)).accessibilityLabel).toBe("Subscription, 10% left");
  expect((await project("en", identity, { ...provider, authenticationState: "unknown" })).accessibilityLabel).toBe("Subscription, 10% left");
  expect((await project("en", identity, { ...provider, capabilities: new Set() })).accessibilityLabel).toBe("Subscription, 10% left");
});

it("reads only authorized anonymous shared quota and forecasts the entire pool without exporting grants", async () => {
  const base = actionableSource(), backendId = "shared-provider-" + "a".repeat(32);
  const shared = { ...provider, backendId, accountUsage: undefined, authenticationState: "notRequired" as const, capabilities: new Set<string>() };
  const node = { ...base, snapshot: { ...base.snapshot, providers: [shared], backends: [{ ...base.snapshot.backends[0]!, id: backendId }],
    models: [{ ...base.snapshot.models[0]!, backendId, source: { kind: "share" as const, nativeAdapterKind: "claude-agent-sdk-stdio",
      groupMemberCount: 0, grouped: false, displayName: "Shared", nodeId: "private-node", nodeName: "Office" } }] } };
  const grant = { joinId: "private-join", shareId: "private-share", memberId: "private-member", generation: 1n,
    backendId, providerId: shared.id, accessRevision: 7n, state: "active", visibility: { quota: true } };
  const directory = (value = grant) => create(ListProviderSharesResponseSchema, { received: [value] });
  const account = (planType: string, short: number, week: number, reset: number) => ({ state: "ready", usage: {
    providerId: "shared-provider", planType, observedAt: timestampFromMs(now),
    primaryWindow: { usedPercent: short, windowMinutes: 300, resetAt: timestampFromMs(now + reset * 60_000) },
    secondaryWindow: { usedPercent: week, windowMinutes: 10_080, resetAt: timestampFromMs(now + 48 * 3_600_000) }
  } });
  const list = vi.fn(async () => directory());
  const readings = (accounts: ReturnType<typeof account>[], quotaPartial = false) => create(GetReceivedProviderShareInsightsResponseSchema, {
    insights: { visibility: { quota: true }, quotaStatus: "ready", usageStatus: "disabled", accounts, quotaPartial }
  });
  const insights = vi.fn(async () => readings([account("private-plan", 80, 90, 15)]));
  const api = { providerSharingApi: () => ({ list, insights }), getUsageHistory: async () => usage().history,
    getUsageReport: async () => ({ entries: [], summary: summary(), totalGroups: 0, nextPageToken: "" }) };
  const signal = new AbortController().signal;
  const project = async (failed = false) => {
    const value = await readDesktopMenuBarUsage(api, signal, () => true, [shared], false);
    const { view } = await projectDesktopMenuBar({ sources: [node], now, locale: "en", settings: DEFAULT_MENUBAR_SETTINGS,
      readings: new Map([[desktopMenuBarSourceKey(node), { value, failed }]]) });
    expect(JSON.stringify(view)).not.toMatch(/private-|shared-provider-/u);
    const cell = view.sources[0]!;
    return { cell, detail: view.details[cell.id]! };
  };
  const single = await project();
  expect(insights).toHaveBeenCalledExactlyOnceWith(grant.joinId, false, signal);
  expect(single.cell.accessibilityLabel).toBe("Subscription, 5-hour, 20% left, Weekly, 10% left");
  const members = [account("pro", 100, 40, 15), account("max", 100, 88, 85)];
  insights.mockResolvedValueOnce(readings(members));
  const pool = await project();
  expect(pool.cell).toMatchObject({ value: "0", fill: 0 });
  expect(pool.cell.accessibilityLabel).not.toContain("Weekly");
  expect(pool.detail.facts).toContainEqual(expect.objectContaining({ label: "Next recovery", value: "+20%", sub: "15m" }));
  insights.mockResolvedValueOnce(readings([account("pro", 30, 40, 15), members[1]!]));
  expect((await project()).cell.value).toBe("20");
  const first = account("pro", 20, 90, 15), second = account("max", 25, 90, 60);
  first.usage.secondaryWindow.resetAt = timestampFromMs(now + 60 * 60_000);
  second.usage.secondaryWindow.resetAt = timestampFromMs(now + 90 * 60_000);
  insights.mockResolvedValueOnce(readings([first, second]));
  expect((await project()).detail.facts).toContainEqual(expect.objectContaining({ label: "Next recovery", value: "+90%" }));
  insights.mockResolvedValueOnce(readings([account("pro", 0, 40, -1), { ...second, state: "offline" }]));
  expect((await project()).cell.fill).toBeNull();
  insights.mockResolvedValueOnce(readings([{ ...first, usage: { ...first.usage, providerId: "foreign" } }]));
  expect((await project()).cell.fill).toBeNull();
  insights.mockResolvedValueOnce(readings(members, true));
  expect((await project()).cell.fill).toBeNull();
  list.mockResolvedValueOnce(directory()).mockResolvedValueOnce(directory({ ...grant, accessRevision: 8n }));
  expect((await project()).cell.fill).toBeNull();
  insights.mockRejectedValueOnce(new ConnectError("revoked", Code.PermissionDenied));
  expect((await project()).cell.fill).toBeNull();
  expect((await project(true)).cell.fill).toBeNull();
  insights.mockClear();
  for (const row of [{ ...grant, state: "paused" }, { ...grant, providerId: "other" }, { ...grant, visibility: { quota: false } }]) {
    list.mockResolvedValueOnce(directory(row));
    expect((await project()).cell.fill).toBeNull();
  }
  expect(insights).not.toHaveBeenCalled();
});

it("folds only matching live owner subscription quotas, preserving the local action and independent usage", async () => {
  const active = actionableSource(), paired = actionableSource(true);
  const device = { ...active.snapshot.models[0]!, backendId: "private-paired-route", source: {
    kind: "device" as const, displayName: "Remote", nodeId: paired.profile.serverId, nodeName: "Office",
    nativeAdapterKind: "codex", groupMemberCount: 0, grouped: false } };
  const local = { ...active, snapshot: { ...active.snapshot, models: [...active.snapshot.models, device],
    backends: [{ ...active.snapshot.backends[0]!, instanceGeneration: 3 }] } };
  const remote = { ...paired, snapshot: { ...paired.snapshot, backends: [{ ...paired.snapshot.backends[0]!, instanceGeneration: 5 }] } };
  const common = { providerId: provider.id, nativeBackendId: provider.backendId };
  const list = vi.fn(async (_signal?: AbortSignal, include?: boolean) => create(ListTaskModelGroupsResponseSchema, {
    subscriptionPools: include ? [{ routes: [
      { ...common, nodeId: active.profile.serverId, backendId: provider.backendId, instanceGeneration: 3n },
      { ...common, nodeId: paired.profile.serverId, backendId: device.backendId, instanceGeneration: 5n }
    ] }] : []
  }));
  const api = { getUsageHistory: vi.fn(async () => usage().history),
    getUsageReport: vi.fn(async () => ({ entries: [], summary: summary(), totalGroups: 0, nextPageToken: "" })),
    providerGroupSettingsApi: () => ({ taskModels: { list } }) };
  const reading = await readDesktopMenuBarUsage(api, new AbortController().signal, () => true, local.snapshot.providers, false);
  expect(list.mock.calls[0]?.[1]).toBe(true);
  const project = (value: DesktopMenuBarUsage = reading, other: DesktopMenuBarSource = remote, failed = false, primary: DesktopMenuBarSource = local) =>
    projectDesktopMenuBar({ sources: [other, primary], locale: "en", now, settings: { ...DEFAULT_MENUBAR_SETTINGS, scope: "all" },
      readings: new Map([[desktopMenuBarSourceKey(primary), { value }], [desktopMenuBarSourceKey(other), { value: usage(), failed }]]) });
  const result = await project();
  expect(result.view.sources).toHaveLength(1);
  expect([...result.providerRoutes.values()].map(route => route.source.profile.id)).toEqual([active.profile.id]);
  expect(result.view.tasks).toHaveLength(2);
  expect(JSON.stringify(result.view)).not.toContain(device.backendId);
  expect((await project(usage())).view.sources).toHaveLength(2);
  expect((await project({ ...reading, accountRefreshFailed: true })).view.sources).toHaveLength(2);
  expect((await project(reading, remote, true)).view.sources).toHaveLength(2);
  expect((await project(reading, remote, false, active)).view.sources).toHaveLength(2);
  expect((await project(reading, { ...remote, snapshot: { ...remote.snapshot,
    backends: [{ ...remote.snapshot.backends[0]!, instanceGeneration: 6 }] } })).view.sources).toHaveLength(2);
  expect((await project(reading, { ...remote, profile: { ...remote.profile, serverId: "different-service" } })).view.sources).toHaveLength(2);
});

it("keeps menu preferences for the same service and source across pairings, while actions remain bound to the current connection", async () => {
  const node = actionableSource(), paired: DesktopMenuBarSource = { ...node, profile: { ...node.profile, id: "another-profile", deviceId: "other-desktop",
    origin: "https://new-address.example" }, snapshot: { ...node.snapshot, generation: 5n } };
  const project = (source: DesktopMenuBarSource, settings = DEFAULT_MENUBAR_SETTINGS) => projectDesktopMenuBar({
    sources: [source], settings, readings: new Map([[desktopMenuBarSourceKey(source), { value: usage() }]]), locale: "en", now });
  const a = await project(node), b = await project(paired), alias = a.sourcePreferenceAliases[0]!, next = b.sourcePreferenceAliases[0]!;
  expect(alias.preferenceId).toMatch(/^menu-preference:[0-9a-f]{64}$/);
  expect(next.preferenceId).toBe(alias.preferenceId); expect(next.localId).not.toBe(alias.localId);
  expect([...a.providerRoutes.keys()]).not.toEqual([...b.providerRoutes.keys()]);
  const withOther = { ...paired, snapshot: { ...paired.snapshot, providers: [...paired.snapshot.providers, { ...provider, id: "another-visible-source" }] } };
  const hidden = await project(withOther, { ...DEFAULT_MENUBAR_SETTINGS, hidden: [alias.preferenceId] });
  expect(hidden.view.settings.hidden).toEqual([next.localId]);
  expect(hidden.view.manage.find(row => row.id === next.localId)?.hidden).toBe(true);
  expect(hidden.view.sources).toHaveLength(1); expect(hidden.view.sources[0]?.id).not.toBe(next.localId);
  for (const other of [{ ...paired, profile: { ...paired.profile, serverId: "different-service" } },
    { ...paired, snapshot: { ...paired.snapshot, providers: [{ ...provider, id: "different-provider" }] } },
    { ...paired, snapshot: { ...paired.snapshot, providers: [{ ...provider, backendId: "different-backend" }] } }]) {
    const changed = await project(other, { ...DEFAULT_MENUBAR_SETTINGS, hidden: [alias.preferenceId] });
    expect(changed.sourcePreferenceAliases[0]?.preferenceId).not.toBe(alias.preferenceId);
    expect(changed.view.sources).toHaveLength(1);
  }
});

it("projects only allowed plugin accounts from their own devices and keeps the original observation only across a transient quota read", async () => {
  const capabilities = new Set([capabilityNames.providerEngineAccounts, capabilityNames.providerEngineAccountUsage]);
  const original = { ...provider, id: "original", capabilities }, separate = { ...original, id: "account-provider", name: "Sensitive login alias" };
  const noUsage = { ...original, id: "login-only", capabilities: new Set([capabilityNames.providerEngineAccounts]) };
  const providers = [separate, original, noUsage];
  const quota = { observedAt: timestampFromMs(now - 3_600_000), windows: [
    { label: "Quota A", remainingPercent: 37, resetsAt: timestampFromMs(now + 3_600_000) },
    { label: "Expired", remainingPercent: 0, resetsAt: timestampFromMs(now - 1) }
  ], balances: [{ currency: "EUR", amount: "12.34" }, { currency: "JPY", amount: "240" }] };
  const read = vi.fn(async (backendId: string, _refresh: boolean, _signal: AbortSignal, _sessionId?: string, providerId?: string) =>
    create(PluginEngineAccountPoolSchema, { backendId, providerId: providerId ?? original.id, authority: "private-grant", methods: [{ id: "private-method" }],
      accounts: [{ id: providerId === separate.id ? "private-extra-slot" : "private-primary-slot", identity: "member@example.test", plan: "Plan", state: "limited",
        running: 1, quota: providerId === separate.id ? { ...quota, windows: [] } : quota },
      ...["signed-out", "identity-mismatch", "verification-required", "unknown"].map(state => ({ id: state, state, identity: "excluded-identity", quota })),
      { id: "paused", paused: true, state: "signed-in", identity: "excluded-identity", quota }] }));
  const abort = new AbortController().signal;
  const localQuotas = await readDesktopPluginQuotas({ read }, providers, true, false, abort, () => undefined);
  const remoteQuotas = await readDesktopPluginQuotas({ read }, providers, false, true, abort, () => undefined);
  expect(read.mock.calls.map(call => [call[1], call[4]])).toEqual([[true, separate.id], [true, original.id], [false, undefined]]);
  const nodes = [source(), source(true)].map(node => ({ ...node, snapshot: { ...node.snapshot, providers } }));
  const readings = new Map(nodes.map((node, index) => [desktopMenuBarSourceKey(node), { value: { ...usage(), pluginQuotas: index === 0 ? localQuotas : remoteQuotas } }]));
  const project = (privacy: boolean) => projectDesktopMenuBar({ sources: nodes, readings, settings: { ...DEFAULT_MENUBAR_SETTINGS, privacy }, locale: "en", now });
  const { view, sourcePreferenceAliases } = await project(false);
  expect(new Set(sourcePreferenceAliases.map(row => row.preferenceId)).size).toBe(3);
  expect(JSON.stringify(sourcePreferenceAliases)).not.toMatch(/private-|member@/u);
  expect(view.sources.map(item => item.value).sort()).toEqual(["37", "37", "€12.34"].sort());
  expect(new Set(view.sources.map(item => item.id)).size).toBe(3);
  expect(view.sources.filter(item => item.active)).toHaveLength(2);
  const details = Object.values(view.details);
  expect(details.every(item => item.facts.some(fact => fact.value.includes("12.34")) && item.facts.some(fact => fact.value.includes("240")))).toBe(true);
  expect(details.filter(item => item.bigUnit === "%").every(item => item.bigCaption.includes("Quota A"))).toBe(true);
  expect(details.filter(item => item.action.kind === "open-app" && item.facts.some(fact => fact.label === "Computer" && fact.value === nodes[1]!.profile.name))).toHaveLength(1);
  expect(JSON.stringify(view)).not.toMatch(/private-|Expired|excluded-identity|Sensitive login alias/u);
  expect(JSON.stringify((await project(true)).view)).not.toContain("member@example.test");
  read.mockRejectedValueOnce(new ConnectError("network", Code.Unavailable));
  const failure = await readDesktopPluginQuotas({ read }, providers, true, true, abort, () => undefined);
  expect(retainUnreachablePluginQuotas(failure, remoteQuotas).byRoute.get(pluginQuotaRoute(provider.backendId))?.accounts[0]?.updatedAtMs).toBe(now - 3_600_000);
  read.mockRejectedValueOnce(new ConnectError("scope", Code.PermissionDenied));
  const denied = await readDesktopPluginQuotas({ read }, providers, true, true, abort, () => undefined);
  expect(retainUnreachablePluginQuotas(denied, remoteQuotas).byRoute.size).toBe(0);
  const revoked = await readDesktopPluginQuotas(undefined, providers, true, true, abort, () => undefined);
  expect(retainUnreachablePluginQuotas(revoked, remoteQuotas).byRoute.size).toBe(0);
  read.mockResolvedValueOnce(create(PluginEngineAccountPoolSchema, { backendId: provider.backendId, providerId: original.id,
    accounts: [{ id: "original-token", original: true, state: "unknown", identity: "unused identity", quota },
      { id: "forgotten account", identity: "private account", quota }] }));
  const usageOnly = await readDesktopPluginQuotas({ read }, providers, false, true, abort, () => undefined);
  expect(usageOnly.byRoute.get(pluginQuotaRoute(provider.backendId))?.accounts).toMatchObject([{ id: "original-token", account: null, plan: null }]);
});

async function projectPluginWindows(windows: Array<{
  label: string; remainingPercent: number; windowMinutes?: number; resetsAt?: ReturnType<typeof timestampFromMs>; models?: { ids: string[] };
}>, engine?: string, remote = false) {
  const base = source(remote, engine), providers = [{ ...provider,
    capabilities: new Set([capabilityNames.providerEngineAccountUsage, capabilityNames.providerEngineAccounts]) }];
  const node = { ...base, snapshot: { ...base.snapshot, providers } };
  const read = async () => create(PluginEngineAccountPoolSchema, { backendId: provider.backendId, providerId: provider.id,
    accounts: [{ id: "original", original: true, quota: { windows } }] });
  const pluginQuotas = await readDesktopPluginQuotas({ read }, providers, false, remote, new AbortController().signal, () => {});
  const { view } = await projectDesktopMenuBar({ sources: [node], settings: DEFAULT_MENUBAR_SETTINGS, locale: "en", now,
    readings: new Map([[desktopMenuBarSourceKey(node), { value: { ...usage(), pluginQuotas } }]]) });
  const cell = view.sources[0]!;
  return { cell, detail: view.details[cell.id]!, lowest: view.statusTextByMode.lowest };
}

it.each([false, true])("orders only the short and weekly slots on Antigravity account details (remote=%s)", async remote => {
  const resetsAt = timestampFromMs(now + 3_600_000);
  const windows = [
    { label: "Blue • Weekly", remainingPercent: 41, resetsAt },
    { label: "Other", remainingPercent: 84, windowMinutes: 361, resetsAt },
    { label: "Green · 5h", remainingPercent: 8, resetsAt },
    { label: "Day", remainingPercent: 90, windowMinutes: 1440, resetsAt },
    { label: "Cycle", remainingPercent: 50, windowMinutes: 8 * 1440, resetsAt },
    { label: "Burst", remainingPercent: 10, windowMinutes: 360, resetsAt }
  ];
  const ordered = await projectPluginWindows(windows, "Antigravity", remote);
  expect(ordered.detail.legend.map(row => row.label)).toEqual([
    "Green · 5h 8%", "Other 84%", "Burst 10%", "Day 90%", "Blue • Weekly 41%", "Cycle 50%"
  ]);
  expect(ordered.detail.rings.map(ring => Math.round(ring.fraction * 100))).toEqual([8, 84, 10, 90, 41, 50]);
  expect(ordered.detail.facts[0]?.label).toContain("Green · 5h");
  expect(ordered.cell.value).toBe("41");
  expect(ordered.detail.bigCaption).toBe("Blue • Weekly left");
  const original = await projectPluginWindows(windows, "Not Antigravity", remote);
  expect(original.detail.legend.map(row => row.label)).toEqual(windows.map(row => row.label + " " + row.remainingPercent + "%"));
  expect(original.lowest).toBe(ordered.lowest);
  expect(ordered.detail.action.kind).toBe("open-app");
});

it("uses explicit periods ahead of names in detail slots and never invents them for unknown windows", async () => {
  const rows = [
    { label: "Pool | 5h", remainingPercent: 73, windowMinutes: 8640 },
    { label: "Quota", remainingPercent: 60 },
    { label: "Pool | weekly", remainingPercent: 12, windowMinutes: 300 }
  ];
  const { detail } = await projectPluginWindows(rows, "Antigravity");
  expect(detail.legend.map(item => item.label)).toEqual(["Pool | weekly 12%", "Quota 60%", "Pool | 5h 73%"]);
  const only = await projectPluginWindows(rows.slice(0, 2), "Antigravity");
  expect(only.detail.legend.map(item => item.label)).toEqual(["Pool | 5h 73%", "Quota 60%"]);
});

it("uses the plugin's reported window duration before its label, without inventing unknown periods", async () => {
  const cycle = { label: "Cycle", windowMinutes: 10_080, remainingPercent: 82, resetsAt: timestampFromMs(now + 3 * 86_400_000) };
  const burst = { label: "Burst", remainingPercent: 7, resetsAt: timestampFromMs(now + 3_600_000) };
  const available = await projectPluginWindows([{ ...burst, windowMinutes: 360 }, cycle]);
  expect(available.cell).toMatchObject({ value: "82", when: "Resets in 3d" });
  expect(available.detail.bigCaption).toBe("Cycle left");
  expect(available.lowest).toBe("82%");
  expect((await projectPluginWindows([{ ...burst, label: "5h", windowMinutes: 361 }, cycle])).cell.value).toBe("7");
  expect((await projectPluginWindows([{ ...burst, label: "5h" }, cycle])).cell.value).toBe("82");
  expect((await projectPluginWindows([burst, cycle])).cell.value).toBe("7");
  expect((await projectPluginWindows([{ ...burst, remainingPercent: 0, windowMinutes: 300 }, cycle])).cell)
    .toMatchObject({ value: "0", when: "Resets in 1h", level: "error" });
});

it("keeps a spent plugin window blocked even when a positive cycle rounds to zero", async () => {
  const burst = { label: "Burst", remainingPercent: 0, windowMinutes: 300, resetsAt: timestampFromMs(now + 3_600_000) };
  const cycle = { label: "Cycle", remainingPercent: 0.4, windowMinutes: 10_080, resetsAt: timestampFromMs(now + 3 * 86_400_000) };
  const blocked = await projectPluginWindows([cycle, burst]);
  expect(blocked.cell).toMatchObject({ value: "0", fill: 0, when: "Resets in 1h", level: "error", emphasized: false });
  expect(blocked.detail.bigCaption).toBe("Burst left");
  const depleted = await projectPluginWindows([{ ...cycle, remainingPercent: 0 }, burst]);
  expect(depleted.cell.when).toBe("Resets in 3d");
  expect(depleted.detail.bigCaption).toBe("Cycle left");
});

it("evaluates overlapping plugin model pools with shared cycles without exposing model selectors", async () => {
  const after = (hours: number) => timestampFromMs(now + hours * 3_600_000);
  const one = { label: "Atlas and Nova models · 5h", remainingPercent: 0, resetsAt: after(4), models: { ids: ["private-A", "private-B"] } };
  const other = { label: "Orbit · 5h", remainingPercent: 0, resetsAt: after(5), models: { ids: ["private-C"] } };
  const weekly = { label: "Atlas & Nova · 7d", remainingPercent: 0, resetsAt: after(1) };
  const shared = { label: "Weekly", remainingPercent: 80, resetsAt: after(72) };
  const result = await projectPluginWindows([one, other, weekly, shared]);
  expect(result.cell.when).toBe("Resets in 4h");
  expect(JSON.stringify(result)).not.toContain("private-");
  const overlap = await projectPluginWindows([one, other, { ...weekly, label: "7d", models: { ids: [" PRIVATE-c "] } }, shared]);
  expect(overlap.cell.when).toBe("Resets in 5h");
  const global = await projectPluginWindows([one, other, weekly, { ...shared, remainingPercent: 0 }]);
  expect(global.cell.when).toBe("Resets in 3d");
});

it.each([false, true])("ranks a depleted plugin cycle before another pool's short pause (reverse=%s)", async reverse => {
  const after = (hours: number) => timestampFromMs(now + hours * 3_600_000);
  const spent = { label: "Atlas · Burst", remainingPercent: 0, windowMinutes: 300 };
  const other = [
    { label: "ATLAS | Cycle", remainingPercent: 0, windowMinutes: 10_080, resetsAt: after(1) },
    { label: "Orbit · Burst", remainingPercent: 0, windowMinutes: 300, resetsAt: after(5) },
    { label: "Orbit · Cycle", remainingPercent: 75, windowMinutes: 10_080, resetsAt: after(72) }
  ];
  const ordered = <T,>(rows: T[]) => reverse ? rows.reverse() : rows;
  const known = await projectPluginWindows(ordered([{ ...spent, resetsAt: after(4) }, ...other]));
  expect(known.cell).toMatchObject({ value: "0", when: "Resets in 4h" });
  expect(known.detail.bigCaption).toBe("Atlas · Burst left");
  expect(known.detail.saySecondary).toBeTruthy();
  const unknown = await projectPluginWindows(ordered([spent, ...other]));
  expect(unknown.cell.when).toBe("");
  expect(unknown.detail.saySecondary).toBeNull();
  const expired = await projectPluginWindows(ordered([{ ...spent, resetsAt: after(0) }, ...other]));
  expect(expired.cell.when).toBe("Resets in 1h");
  expect(expired.detail.bigCaption).toBe("ATLAS | Cycle left");
});

it.each([false, true])("keeps pooled menu labels distinct on the original device and Provider (privacy=%s)", async privacy => {
  const current = source(), peer = source(true, "Atlas");
  const providers = ["first", "second"].map(id => ({ ...provider, id, backendId: "private-" + id, name: "Sensitive login alias",
    capabilities: new Set([capabilityNames.providerEngineAccounts, capabilityNames.providerEngineAccountUsage]) }));
  const local = { ...current, snapshot: { ...current.snapshot, providers: [] } };
  const remote = { ...peer, snapshot: { ...peer.snapshot, providers,
    backends: providers.map(row => ({ ...peer.snapshot.backends[0]!, id: row.backendId, name: "Atlas" })) } };
  const account = (id: string, plan: string, remainingPercent: number, identity = "alex@example.test") => ({
    id: "private-" + id, identity, plan, state: "signed-in", quota: { windows: [{ label: "Monthly", remainingPercent }] }
  });
  const pool = [account("work", "Team", 90), account("office", "Team", 61), account("home", "Basic", 20),
    account("guest", "Basic", 12, "mira@example.test"), account("no-name", "Plus", 10, "")];
  const project = async (reversed: boolean, missingBackend = false, alias?: string) => {
    const read = async (backendId: string) => {
      const { id } = providers.find(row => row.backendId === backendId)!;
      return create(PluginEngineAccountPoolSchema, { backendId, providerId: id, methods: [{ id: "login" }],
        accounts: id === "first" ? (reversed ? [...pool].reverse() : pool) : [account("work", "Gold", 30)] });
    };
    const pluginQuotas = await readDesktopPluginQuotas({ read }, providers, false, true, new AbortController().signal, () => {});
    const owner = missingBackend ? { ...remote, snapshot: { ...remote.snapshot, backends: [] } }
      : alias ? { ...remote, snapshot: { ...remote.snapshot, backends: remote.snapshot.backends.map(row => ({ ...row, name: alias })) } } : remote;
    return (await projectDesktopMenuBar({ sources: [local, owner], settings: { ...DEFAULT_MENUBAR_SETTINGS, privacy }, locale: "en", now,
      readings: new Map([[desktopMenuBarSourceKey(remote), { value: { ...usage(), pluginQuotas } }]]) })).view;
  };
  const view = await project(false), reordered = await project(true);
  const handle = privacy ? "a•••x" : "alex", other = privacy ? "m•••a" : "mira";
  expect(view.sources.map(row => row.name).sort()).toEqual([
    `Team 1 · ${handle} · Office`, `Team 2 · ${handle} · Office`, `Basic · ${handle} · Office`,
    `${other} · Office`, "Atlas · Office", `${handle} · Office`
  ].sort());
  expect(view.headlinePrimary).toBe(`${view.sources.find(row => row.value === "90")!.name} has the most left.`);
  for (const { id, name } of view.sources) {
    expect(view.manage.find(row => row.id === id)?.title).toBe(name);
    expect(view.details[id]).toMatchObject({ title: name, action: { kind: "open-app" } });
    expect(reordered.sources.find(row => row.id === id)?.name).toBe(name);
  }
  expect(JSON.stringify(view)).not.toMatch(/private-|Sensitive login alias/u);
  if (privacy) expect(JSON.stringify(view)).not.toMatch(/alex|mira/u);
  expect(view.sources.find(row => row.value === "10")?.accessibilityLabel).toBe("Atlas · Office, 10% left");
  const missing = await project(false, true);
  expect(missing.sources.find(row => row.value === "10")?.name).toBe("Subscription · Office");
  const aliased = await project(false, false, "owner@example.test");
  expect(aliased.sources.find(row => row.value === "10")?.name).toBe("Subscription · Office");
  expect(JSON.stringify(aliased)).not.toContain("owner@example.test");
  expect(JSON.stringify(missing)).not.toMatch(/private-|Sensitive login alias/u);
});

it("keeps identically named account slots on distinct Providers separate and leaves Provider-less legacy slot IDs unresolved", async () => {
  const base = source(), providers = ["plugin-one", "plugin-two"].map(id => ({
    ...provider, id, capabilities: new Set([capabilityNames.providerEngineAccountUsage, capabilityNames.providerEngineAccounts])
  }));
  const node = { ...base, snapshot: { ...base.snapshot, providers } };
  const read = async (backendId: string, _refresh: boolean, _signal: AbortSignal, _session?: string, providerId?: string) =>
    create(PluginEngineAccountPoolSchema, { backendId, providerId, accounts: [{ id: "same-slot", original: true, state: "signed-in",
      quota: { observedAt: timestampFromMs(now), windows: [{ label: "Daily", remainingPercent: 45 }] } }] });
  const quotas = await readDesktopPluginQuotas({ read }, providers, false, false, new AbortController().signal, () => {});
  const { sourcePreferenceAliases: rows, view } = await projectDesktopMenuBar({ sources: [node], settings: DEFAULT_MENUBAR_SETTINGS, locale: "en", now,
    readings: new Map([[desktopMenuBarSourceKey(node), { value: { ...usage(), pluginQuotas: quotas } }]]) });
  expect(new Set(rows.map(row => row.preferenceId)).size).toBe(2); expect(new Set(view.manage.map(row => row.id)).size).toBe(2);
  const old = "menu-source:" + createHash("sha256").update(JSON.stringify(["source", profile.id, profile.serverId, profile.deviceId,
    profile.origin, provider.backendId, "engine-account", "same-slot"])).digest("hex");
  expect(projectMenubarSetup("device", { order: [old] }, rows.slice(0, 1)).order).toMatchObject({ ids: [], unavailableCount: 1 });
  expect(projectMenubarSetup("device", { order: rows.map(row => row.localId) }, rows).order).toMatchObject({
    ids: rows.map(row => row.preferenceId), unavailableCount: 0 });
});

it("shows live and unread task activity independently of usage, with exact owner routes and private summaries", async () => {
  const cursor = { generation: 2n, sequence: 10n, opaqueToken: "attention-cursor" };
  const attention = (kind: SessionAttentionView["kind"], updatedAt: number, unread = true): SessionAttentionView => ({
    kind, updatedAt, unread, subjectCursor: cursor, attentionCursor: cursor, readThroughCursor: { ...cursor, sequence: unread ? 9n : 10n }
  });
  const waiting: SessionView = { ...task, id: "question", name: "Original question task", state: "waiting" };
  const permitted: SessionView = { ...task, id: "permission", name: "Approval task", state: "waiting" };
  const completed: SessionView = { ...task, id: "done", name: "Original completed task", state: "idle", attention: attention("done", now - 5_000) };
  const local = source();
  const primary = { ...local, snapshot: { ...local.snapshot,
    sessions: [task, waiting, permitted, completed,
      { ...completed, id: "read", name: "Already read", attention: attention("done", now, false) },
      { ...completed, id: "expired", name: "Expired", state: "error" as const, attention: attention("error", now - 4 * 60 * 60 * 1_000) },
      { ...completed, id: "archived", name: "Archived", archived: true }],
    interactions: [
      { id: "original-question", sessionId: waiting.id, generation: waiting.generation, kind: "question" as const, createdAt: now,
        title: "Choose a destination", message: "Original question summary", fields: [], options: [], planSteps: [] },
      { id: "original-permission", sessionId: permitted.id, generation: permitted.generation, kind: "permission" as const, createdAt: now,
        title: "Approve operation", message: "Original permission summary", fields: [], options: [], planSteps: [] }
    ], timelineBySession: new Map([[completed.id, [{ id: "final", sequence: 1n, kind: "assistant" as const, createdAt: now - 5_000, text: "Original terminal summary" }]]])
  } };
  const partner: PartnerProfileView = { id: "partner", revision: 1n, profileVersion: 1n, displayName: "Remote partner", description: "", avatar: "nightfall",
    lifecycle: "active", initializationState: "ready", invitationStage: "ready", homeTargetId: "home", canonicalSessionId: task.id, templateId: "general",
    identitySource: "private", capabilities: { modelChain: [], permissionMode: "ask", planMode: false }, usesDirectoryDefaults: true, createdAt: 1, updatedAt: now,
    activity: { partnerId: "partner", unreadReplyCount: 1, latestReplyAt: now, latestReplyPreview: "Original partner reply", artifactCount: 0,
      activeDelegationCount: 0, readThroughCursor: 0n, readUpdatedAt: now } };
  const remote = source(true), paired = { ...remote, partners: [partner], snapshot: { ...remote.snapshot, sessions: [{ ...task, state: "idle" as const }] } };
  const input = { sources: [primary, paired], readings: new Map(), settings: DEFAULT_MENUBAR_SETTINGS, locale: "en", now };
  const result = await projectDesktopMenuBar(input);
  expect(result.view.attentionCount).toBe(4);
  expect(result.view.activities).toHaveLength(5);
  expect(result.view.activities).toEqual(expect.arrayContaining([
    expect.objectContaining({ phase: "interaction", preview: "Original question summary", attention: true }),
    expect.objectContaining({ phase: "completed", preview: "Original terminal summary", attention: true }),
    expect.objectContaining({ phase: "completed", preview: "Original partner reply", attention: true }),
    expect.objectContaining({ phase: "running", attention: false })
  ]));
  expect(result.view.tasks.some(entry => entry.title === completed.name)).toBe(false);
  const pairedRoute = result.routes.get(result.view.activities!.find(entry => entry.preview === "Original partner reply")!.sessionId)!;
  expect(pairedRoute).toMatchObject({ sessionId: task.id, activity: true, partnerId: partner.id });
  expect(desktopMenuBarRouteCurrent(pairedRoute, state([primary, paired]))).toBe(true);
  expect(desktopMenuBarRouteCurrent(pairedRoute, state([primary, { ...paired, partners: [] }]))).toBe(false);
  expect(desktopMenuBarRouteCurrent(pairedRoute, state([primary, { ...paired, epoch: 9 }]))).toBe(false);
  const focused = await projectDesktopMenuBar({ ...input, visibleLocalSessionId: waiting.id });
  expect(focused.view.attentionCount).toBe(3);
  expect(focused.view.activities?.some(entry => entry.preview === "Original question summary")).toBe(false);
  expect((await projectDesktopMenuBar({ ...input, visibleLocalSessionId: permitted.id })).view.attentionCount).toBe(4);
  const privateView = (await projectDesktopMenuBar({ ...input, settings: { ...input.settings, privacy: true } })).view;
  expect(privateView.activities?.every(entry => entry.title === "Private task" && entry.preview === entry.status)).toBe(true);
  expect(JSON.stringify(privateView.activities)).not.toContain("Original");
  const disconnected = await projectDesktopMenuBar({ ...input, sources: [] });
  expect(disconnected.view.activities).toBeUndefined();
  expect(disconnected.routes.size).toBe(0);
});

it("does not add different currencies and marks unavailable or stale evidence in both languages", async () => {
  const first = source(), second = source(true), sources = [first, second];
  for (const locale of ["en", "zh-CN"]) {
    const readings = new Map([[desktopMenuBarSourceKey(first), { value: usage("USD") }], [desktopMenuBarSourceKey(second), { value: usage("CNY", 100), failed: true }]]);
    const projected = await projectDesktopMenuBar({ sources, readings, settings: DEFAULT_MENUBAR_SETTINGS, locale, now });
    expect(projected.view.moneySymbol).toBe(""); expect(projected.view.statusTextByMode.today).toBeNull();
    expect(projected.view.usage.scopes.all.daily.at(-1)?.money).toEqual([0, 0, 0]);
    expect(projected.view.usage.scopes.all.note).toContain(locale === "en" ? "different currencies" : "多币种");
    expect(projected.view.usage.scopes.all.note).toContain(locale === "en" ? "last successful read" : "上次成功读取");
  }
});

it("uses the chosen original currency bucket and treats a recorded zero separately from an absent bucket", async () => {
  const first = source(), second = source(true), sources = [first, second];
  const project = async (choice: MenubarSettings["currency"], foreign = 100, nodes = sources) => {
    const readings = new Map([[desktopMenuBarSourceKey(first), { value: usage("USD", 2) }], [desktopMenuBarSourceKey(second), { value: usage("CNY", foreign) }]]);
    return (await projectDesktopMenuBar({ sources: nodes, readings, settings: { ...DEFAULT_MENUBAR_SETTINGS, currency: choice }, locale: "en", now })).view;
  };
  const usd = await project("USD"), cny = await project("CNY"), zero = await project("CNY", 0), absent = await project("CNY", 0, [first]);
  expect([usd.moneySymbol, cny.moneySymbol, zero.moneySymbol, absent.moneySymbol]).toEqual(["$", "¥", "¥", ""]);
  const total = (row: typeof usd) => row.usage.scopes.all.daily.at(-1)?.money.reduce((sum, value) => sum + value, 0);
  expect([total(usd), total(cny), total(zero)]).toEqual([2, 100, 0]);
  expect(zero.usage.scopes.all.note).not.toContain("No amounts"); expect(absent.usage.scopes.all.note).toContain("No amounts were recorded in CNY");
  expect((await project("auto", 0, [second])).moneySymbol).toBe("¥");
});

it.each([
  { hasCredits: false, unlimited: false, reserve: false },
  { hasCredits: true, unlimited: false, reserve: true },
  { hasCredits: undefined, unlimited: false, reserve: true },
  { hasCredits: false, unlimited: true, reserve: true }
])("projects only usable credits after quota exhaustion ($hasCredits, unlimited=$unlimited)", async ({ hasCredits, unlimited, reserve }) => {
  const initial = source();
  const accountUsage: ProviderRuntimeView["accountUsage"] = { observedAt: now,
    buckets: [{ id: "codex", primaryWindow: { usedPercent: 100, windowMinutes: 300, resetAt: now + 60_000 } }],
    credits: { balance: "4.25", hasCredits, unlimited } };
  const current = { ...initial, snapshot: { ...initial.snapshot, providers: [{ ...provider, accountUsage }] } };
  const { view } = await projectDesktopMenuBar({ sources: [current], readings: new Map(), settings: DEFAULT_MENUBAR_SETTINGS, locale: "en", now });
  expect(view.sources[0]).toMatchObject({ reserve, value: reserve ? null : "0", valueLabel: reserve ? "credits" : null });
  const credit = Object.values(view.details)[0]?.facts.find(fact => fact.label === "Extra credits");
  if (!reserve) expect(credit).toMatchObject({ value: "0", sub: "No extra credits" });
  else expect(credit?.sub).not.toBe("No extra credits");
});

it("shows cycle capacity until a short window blocks and counts down to the last exhausted window", async () => {
  const initial = source();
  const read = async (shortUsed: number, cycleUsed: number, shortReset?: number) => {
    const accountUsage = { observedAt: now,
      primaryWindow: { usedPercent: shortUsed, windowMinutes: 300, ...(shortReset === undefined ? {} : { resetAt: shortReset }) },
      secondaryWindow: { usedPercent: cycleUsed, windowMinutes: 10_080, resetAt: now + 3 * 86_400_000 } };
    const current = { ...initial, snapshot: { ...initial.snapshot, providers: [{ ...provider, accountUsage }] } };
    const { view } = await projectDesktopMenuBar({ sources: [current], readings: new Map(), settings: DEFAULT_MENUBAR_SETTINGS, locale: "en", now });
    return { cell: view.sources[0]!, detail: Object.values(view.details)[0]! };
  };
  const shortReset = now + 3_600_000;
  expect((await read(95, 10, shortReset)).cell.value).toBe("90");
  expect((await read(100, 10, shortReset)).cell).toMatchObject({ value: "0", when: expect.stringContaining("1h") });
  const both = await read(100, 100, shortReset);
  expect(both.cell.when).toContain("3d");
  expect(both.detail.saySecondary).toBeTruthy();
  const unknown = await read(100, 100);
  expect(unknown.cell.when).toBe("");
  expect(unknown.detail.saySecondary).toBeNull();
});

it("retires expired local and selected-node quota windows in the native menu bar projection", async () => {
  const initial = source();
  const remote = source(true);
  const resetAt = now + 5000;
  const localProvider = { ...provider, name: "Local subscription" };
  const remoteProvider = { ...provider, name: "Remote subscription" };
  const localWindow = { usedPercent: 100, windowMinutes: 300, resetAt };
  const remoteWindow = { usedPercent: 10, windowMinutes: 10_080, resetAt };
  const withProviders = (owner: DesktopMenuBarSource, providers: ProviderRuntimeView[]): DesktopMenuBarSource =>
    ({ ...owner, snapshot: { ...owner.snapshot, providers } });
  const local = withProviders(initial, [{ ...localProvider, accountUsage: { observedAt: now, primaryWindow: localWindow,
    modelWindows: [{ modelId: "exact", displayName: "Old scoped window", window: localWindow }] } }]);
  const peer = withProviders(remote, [{ ...remoteProvider, accountUsage: { observedAt: now, buckets: [{ id: "codex", secondaryWindow: remoteWindow }] } }]);
  const publish = async (sources: readonly DesktopMenuBarSource[], time: number) => (await projectDesktopMenuBar({ sources,
    readings: new Map([[desktopMenuBarSourceKey(local), { value: { ...usage(), accountRefreshFailed: true } }]]),
    settings: DEFAULT_MENUBAR_SETTINGS, locale: "en", now: time })).view;

  const before = await publish([local, peer], resetAt - 1);
  expect(before.sources).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: "Local subscription", value: "0", fill: 0 }),
    expect.objectContaining({ value: "90", emphasized: true })
  ]));
  const expired = await publish([local, peer], resetAt);
  expect(expired.sources).toHaveLength(2);
  for (const row of expired.sources) expect(row).toMatchObject({ value: null, fill: null, emphasized: false, reserve: false, when: "No data yet" });
  expect(expired.statusTextByMode.lowest).toBeNull();
  expect(expired.headlinePrimary).toBe("Quota not read yet.");
  expect(expired.headlineAlert).toBe(false);
  expect(expired.usage.scopes.local.note).toContain("original observation times");
  expect(Object.values(expired.details).every(detail => detail.bigValue === "—" && detail.legend.length === 0)).toBe(true);
  expect(expired.manage.every(row => row.value === "—" && row.subtitle.endsWith(" · —"))).toBe(true);

  const partial = withProviders(initial, [{ ...localProvider, accountUsage: { ...local.snapshot.providers[0]!.accountUsage!,
    secondaryWindow: { usedPercent: 75, windowMinutes: 10_080 } } }]);
  const remaining = await publish([partial, peer], resetAt + 1);
  expect(remaining.sources.find(row => row.name === "Local subscription")).toMatchObject({ value: "25", emphasized: true });
  const detail = Object.values(remaining.details).find(item => item.title === "Local subscription");
  expect(detail?.bigValue).toBe("25");
  expect(JSON.stringify(detail)).not.toContain("Old scoped window");

  const refreshed = withProviders(initial, [{ ...localProvider, accountUsage: { observedAt: resetAt + 1,
    primaryWindow: { ...localWindow, usedPercent: 2, resetAt: resetAt + 1000 } } }]);
  const recovered = await publish([refreshed, peer], resetAt + 1);
  expect(recovered.sources.find(row => row.name === "Local subscription")).toMatchObject({ value: "98", emphasized: true });
  expect(recovered.statusTextByMode.lowest).toBe("98%");
});

it("uses the Codex account bucket for the native menu bar's remaining quota and new task action", async () => {
  const initial = actionableSource();
  const codex = { kind: "local", displayName: "Codex account", nodeId: "", nodeName: "", nativeAdapterKind: "codex",
    groupMemberCount: 0, grouped: false } as const;
  const regular = { ...initial.snapshot.models[0]!, source: codex };
  const spark = { ...regular, modelId: "gpt-5.3-codex-spark", name: "Codex Spark" };
  const base = { usedPercent: 100, windowMinutes: 10_080, resetAt: now + 60_000 };
  const special = { id: "spark-limit", displayName: "GPT-5.3-Codex-Spark", secondaryWindow: { ...base, usedPercent: 10 } };
  const generic = { id: "codex", secondaryWindow: base };
  const legacy = { id: "__default__", secondaryWindow: { ...base, usedPercent: 50 } };
  const project = async (buckets: NonNullable<NonNullable<ProviderRuntimeView["accountUsage"]>["buckets"]>,
    models: DesktopMenuBarSource["snapshot"]["models"] = [regular, spark]) => {
    const source = { ...initial, snapshot: { ...initial.snapshot, models, providers: [{ ...provider, accountUsage: { observedAt: now,
      secondaryWindow: special.secondaryWindow, buckets } }] } };
    return { source, ...await projectDesktopMenuBar({ sources: [source], readings: new Map(), settings: DEFAULT_MENUBAR_SETTINGS, locale: "en", now }) };
  };
  const both = await project([special, legacy, generic]);
  expect(both.view.sources).toHaveLength(1);
  expect(both.view.sources[0]).toMatchObject({ value: "0", emphasized: false });
  expect(both.view.headlinePrimary).toBe("Everything is used up.");
  const [actionId, route] = [...both.providerRoutes][0]!;
  expect(both.view.details[both.view.sources[0]!.id]?.action).toEqual({ kind: "new-task", providerId: actionId });
  expect(route.modelId).toBe(regular.modelId);
  expect(desktopMenuBarProviderRouteCurrent(route, state([both.source]))).toBe(true);
  const changed = { ...both.source, snapshot: { ...both.source.snapshot, models: [spark] } };
  expect(desktopMenuBarProviderRouteCurrent(route, state([changed]))).toBe(false);
  const signedOut = { ...both.source, snapshot: { ...both.source.snapshot, providers: [{ ...provider, authenticationState: "signedOut" as const }] } };
  expect(desktopMenuBarProviderRouteCurrent(route, state([signedOut]))).toBe(false);

  const onlyModel = await project([{ ...special, displayName: undefined }], [spark]);
  expect(onlyModel.view.sources).toHaveLength(1);
  expect(onlyModel.view.sources[0]).toMatchObject({ id: both.view.sources[0]!.id, value: null, emphasized: false });
  expect(onlyModel.view.headlinePrimary).toBe("Quota not read yet.");
  const fallback = await project([legacy]);
  expect(fallback.view.sources[0]).toMatchObject({ id: both.view.sources[0]!.id, value: "50", emphasized: true });
  const retired = await project([{ ...generic, secondaryWindow: { ...base, resetAt: now - 86_401_000 } }, legacy, special]);
  expect(retired.view.sources[0]).toMatchObject({ value: "50", emphasized: true });
  expect((await project([])).view.sources[0]).toMatchObject({ value: "90", emphasized: true });
  const nonCodex = await project([generic, special], [{ ...regular, source: { ...codex, nativeAdapterKind: "pi" } }]);
  expect(nonCodex.view.sources.map(row => row.value).sort()).toEqual(["0", "90"]);
});

it("offers the exact admitted local Provider model, keeps layout IDs stable and retires action IDs with their authority", async () => {
  const initial = actionableSource(), remote = actionableSource(true), local = { ...initial, snapshot: { ...initial.snapshot,
    providers: [{ ...provider, accountUsage: { ...provider.accountUsage!, resetCredits: { availableCount: 2, earliestExpiryAt: now + 86_400_000 } } }] } };
  const projected = await projectDesktopMenuBar({ sources: [local, remote], readings: new Map(), settings: DEFAULT_MENUBAR_SETTINGS, locale: "en", now });
  expect(projected.providerRoutes.size).toBe(1);
  const [id, route] = [...projected.providerRoutes][0]!;
  expect(route).toMatchObject({ backendId: task.backendId, providerId: provider.id, modelId: "exact-model" });
  const detail = Object.values(projected.view.details).find(value => value.action.kind === "new-task")!;
  expect(detail.action).toEqual({ kind: "new-task", providerId: id });
  expect(detail.facts).toContainEqual(expect.objectContaining({ label: "Usage limit resets", value: "2 resets" }));
  expect(Object.values(projected.view.details).filter(value => value.action.kind === "open-app")).toHaveLength(1);
  const owner = state([local, remote]);
  expect(desktopMenuBarProviderRouteCurrent(route, owner)).toBe(true);
  expect(desktopMenuBarProviderRouteCurrent(route, { ...owner, connectionGeneration: 99 })).toBe(false);
  expect(desktopMenuBarProviderRouteCurrent(route, { ...owner, snapshot: { ...owner.snapshot, generation: 99n } })).toBe(false);
  expect(desktopMenuBarProviderRouteCurrent(route, { ...owner, snapshot: { ...owner.snapshot, models: [] } })).toBe(false);
  const restarted = { ...local, snapshot: { ...local.snapshot, generation: 99n } };
  const next = await projectDesktopMenuBar({ sources: [restarted], readings: new Map(), settings: DEFAULT_MENUBAR_SETTINGS, locale: "en", now });
  expect(next.view.manage[0]?.id).toBe(projected.view.manage.find(row => row.id === detail.id)?.id);
  expect([...next.providerRoutes.keys()]).not.toContain(id);
  for (const snapshot of [{ ...local.snapshot, models: [] }, { ...local.snapshot, backends: [{ ...local.snapshot.backends[0]!, capabilities: new Map() }] }]) {
    const disabled = await projectDesktopMenuBar({ sources: [{ ...local, snapshot }], readings: new Map(), settings: DEFAULT_MENUBAR_SETTINGS, locale: "en", now });
    expect(disabled.providerRoutes.size).toBe(0); expect(Object.values(disabled.view.details).every(value => value.action.kind === "open-app")).toBe(true);
  }
});

it("bounds a large Provider catalog to the native node and byte budgets and reports omitted rows", async () => {
  const initial = source(), snapshot = { ...initial.snapshot, providers: Array.from({ length: 550 }, (_, index) => ({ ...provider, id: `provider-${index}`, name: "x".repeat(4096) })) };
  const result = await projectDesktopMenuBar({ sources: [{ ...initial, snapshot }], readings: new Map(), settings: DEFAULT_MENUBAR_SETTINGS, locale: "en", now });
  let nodes = 0;
  const visit = (value: unknown): void => { nodes++; if (typeof value === "string") expect(value.length).toBeLessThanOrEqual(4096);
    if (value && typeof value === "object") { if (Array.isArray(value)) expect(value.length).toBeLessThanOrEqual(500); Object.values(value).forEach(visit); } };
  visit(result.view);
  expect(nodes).toBeLessThan(40_000); expect(JSON.stringify(result.view).length).toBeLessThan(512_000);
  expect(result.view.usage.scopes.all.note).toContain("display budget");
});

it("accepts only current saved identities and live route generations, never offline machine caches", async () => {
  const sources = [source(), source(true)], controller = state(sources), sourceRows = desktopMenuBarSources(controller);
  expect(sourceRows).toHaveLength(2);
  const result = await projectDesktopMenuBar({ sources, readings: new Map(), settings: DEFAULT_MENUBAR_SETTINGS, locale: "en", now });
  const route = [...result.routes.values()].find(route => route.source.epoch === undefined)!;
  expect(desktopMenuBarRouteCurrent(route, controller)).toBe(true);
  expect(desktopMenuBarRouteCurrent(route, { ...controller, connectionGeneration: 99 })).toBe(false);
  expect(desktopMenuBarRouteCurrent(route, { ...controller, snapshot: { ...controller.snapshot, sessions: [{ ...task, generation: 99n }] } })).toBe(false);
  expect(desktopMenuBarSources({ ...controller, connectionState: "offline" })).toEqual([]);
  expect(desktopMenuBarSources({ ...controller, profiles: [profile, { ...sources[1]!.profile, origin: "https://replaced.example" }] })).toHaveLength(1);
});

let root: Root | undefined;
afterEach(async () => { if (root) await act(async () => root!.unmount()); root = undefined; document.body.replaceChildren(); Reflect.deleteProperty(window, "jokoDesktop"); vi.unstubAllGlobals(); });
function Harness({ controller, owns = true }: { controller: AppController; owns?: boolean }) { useDesktopMenuBar(controller, owns); return null; }
function nativeFixture() {
  let action!: (value: DesktopMenubarAction) => void, settings!: (value: MenubarSettings) => void;
  const api = { get: vi.fn(async () => ({ available: true, enabled: true, settings: DEFAULT_MENUBAR_SETTINGS })),
    publish: vi.fn<(value: DesktopMenubarSnapshot) => Promise<void>>().mockResolvedValue(undefined),
    onSettings: vi.fn((value: typeof settings) => { settings = value; return vi.fn(); }),
    onAction: vi.fn((value: typeof action) => { action = value; return vi.fn(); }) };
  const notify = vi.fn(async () => undefined);
  Object.defineProperty(window, "jokoDesktop", { configurable: true, value: { capabilities: ["native.menuBar", "notifications.session"], menuBar: api, notify } });
  return { api, notify, act: (value: DesktopMenubarAction) => action(value), settings: (value: MenubarSettings) => settings(value) };
}
it("publishes from the main window, ignores stale native actions and preserves an in-flight usage read across event snapshots", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const native = nativeFixture(); let finish!: (value: DesktopMenuBarUsage) => void;
  const read = vi.fn<NonNullable<AppController["readDesktopMenuBarUsage"]>>(() => new Promise<DesktopMenuBarUsage>(resolve => { finish = resolve; })), navigate = vi.fn(), openMachineSession = vi.fn();
  let controller = { state: state(), readDesktopMenuBarUsage: read, navigate, openMachineSession } as unknown as AppController;
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root!.render(<Harness controller={controller} />));
  expect(read).toHaveBeenCalledOnce(); const originalSignal = read.mock.calls[0]![1] as AbortSignal;
  controller = { ...controller, state: { ...controller.state, snapshot: { ...controller.state.snapshot, revision: 10n } },
    readDesktopMenuBarUsage: (...args) => read(...args) };
  await act(async () => root!.render(<Harness controller={controller} />));
  expect(originalSignal.aborted).toBe(false); expect(read).toHaveBeenCalledOnce();
  await act(async () => finish(usage()));
  await vi.waitFor(() => expect(native.api.publish).toHaveBeenCalled());
  const snapshot = native.api.publish.mock.calls.at(-1)![0], id = snapshot.view.tasks[0]!.sessionId;
  await act(async () => native.act({ type: "open-session", id })); expect(navigate).toHaveBeenCalledOnce();
  await act(async () => native.act({ type: "low-alert" })); expect(native.notify).toHaveBeenCalledOnce();
  controller = { ...controller, state: { ...controller.state, connectionGeneration: 99,
    preferences: { ...controller.state.preferences, sessionNotificationsEnabled: false } } };
  await act(async () => root!.render(<Harness controller={controller} />));
  await act(async () => { native.act({ type: "open-session", id }); native.act({ type: "low-alert" }); });
  expect(navigate).toHaveBeenCalledOnce(); expect(native.notify).toHaveBeenCalledOnce();
  await act(async () => root!.render(<Harness controller={controller} owns={false} />));
  const count = native.api.publish.mock.calls.length;
  await act(async () => finish(usage())); expect(native.api.publish).toHaveBeenCalledTimes(count);
});

it("refreshes on native request and seeds only the latest local Provider action through guarded navigation", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const native = nativeFixture(), local = actionableSource(), read = vi.fn<NonNullable<AppController["readDesktopMenuBarUsage"]>>(async () => usage()), navigate = vi.fn();
  let controller = { state: state([local]), readDesktopMenuBarUsage: read, navigate } as unknown as AppController;
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root!.render(<Harness controller={controller} />));
  await vi.waitFor(() => expect(native.api.publish.mock.calls.at(-1)?.[0].view.details).toBeDefined());
  const action = Object.values(native.api.publish.mock.calls.at(-1)![0].view.details).find(detail => detail.action.kind === "new-task")!.action;
  if (action.kind !== "new-task") throw new Error("Missing new task action");
  await act(async () => native.act({ type: "new-task", id: action.providerId }));
  expect(navigate).toHaveBeenCalledWith({ kind: "newSession", initialModel: expect.objectContaining({ backendId: task.backendId,
    providerId: provider.id, modelId: "exact-model", connectionGeneration: 4, snapshotGeneration: "2" }) }, { replace: true, isCurrent: expect.any(Function) });
  const guard = navigate.mock.calls[0]![1].isCurrent as () => boolean;
  expect(guard()).toBe(true); expect(read.mock.calls[0]![2]).toBe(true);
  await act(async () => native.act({ type: "refresh" }));
  expect(read.mock.calls.at(-1)![2]).toBe(true); expect(read).toHaveBeenCalledTimes(2);
  controller = { ...controller, state: { ...controller.state, snapshot: { ...controller.state.snapshot, generation: 88n } } };
  await act(async () => root!.render(<Harness controller={controller} />));
  expect(guard()).toBe(false);
  await act(async () => native.act({ type: "new-task", id: action.providerId }));
  expect(navigate).toHaveBeenCalledOnce();
});
