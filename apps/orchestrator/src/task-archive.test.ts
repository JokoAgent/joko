import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { AppDefaultModelService, RendererSettingsService, rendererStateFromWire, rendererStateWire, rendererValueFromWire, type RendererSnapshot } from "@joko/contracts";
import { AppDefaultModelCoordinator } from "./app-default-model.js";
import { RendererSettingsCoordinator } from "./renderer-settings.js";
import { tmpdir } from "node:os";
import { create } from "@bufbuild/protobuf";
import { createClient, createRouterTransport, Code } from "@connectrpc/connect";
import { TaskActivityService, ControlTaskArchiveRequestSchema, PiSettingsPatchSchema, OperationService,
  type SetCodexCompactionPreferenceMutation } from "@joko/contracts";
import { OperationalStore, TaskShareStore } from "@joko/store";
import { FakeBackendAdapter, PI_LIKE_PROFILE } from "@joko/testkit";
import { expect, it, onTestFinished, vi } from "vitest";
import type { OrchestratorApplication } from "./application.js";
import { OperationalArtifactRepository } from "./artifact-repository.js";
import { ArtifactStore } from "./artifact-store.js";
import { ConnectionManager } from "./connection-manager.js";
import { createConnectServices } from "./connect-services.js";
import { SessionHost } from "./session-host.js";
import { SessionHelperToolBridgeProvider } from "./session-helper-tool-provider.js";
import { SessionHelperSettings } from "./session-helper-settings.js";
import { MakerMemoryController } from "./maker-memory.js";
import { readMemoryPreferences, type MemorySettingsProjection } from "./session-helper-memory-settings.js";
import { readSubagentPreferences, type HelperSubagents } from "./session-helper-subagents.js";
import { SubagentModelSettings } from "./subagent-model-settings.js";
import { commitPiSettings, readPiCompaction } from "./pi-runtime-settings.js";
import { commitNodeToggle, readNodeToggle } from "./node-toggle-settings.js";
import { MessageSearchEmbeddingCoordinator } from "./message-search-embedding.js";
import { LANGUAGE_TOOL_SETTING_KEY, languageToolsEnabled } from "./lsp-tool-bridge.js";
import { configuredSilentEncryptedRetry } from "./silent-encrypted-retry.js";
import { ToolPolicySettingsRepository } from "./tool-policy-settings.js";
import { RuntimeGovernanceSettingsRepository } from "./runtime-governance-settings.js";
import type { BridgeToolCallContext } from "./mcp-router.js";
import { TaskArchiveManager } from "./task-archive.js";
import { makeTestDirectory } from "./test-paths.js";

const DAY = 86_400_000;
const ready = { ready: true, draftSessionIds: [] };

async function fixture() {
  const directory = await makeTestDirectory(join(tmpdir(), "joko-archive-"));
  const adapter = new FakeBackendAdapter(PI_LIKE_PROFILE);
  const time = { now: Date.now() };
  const now = () => time.now;
  const store = new OperationalStore(join(directory, "store.db"), { now });
  const artifacts = new ArtifactStore({ rootDirectory: join(directory, "artifacts"),
    repository: new OperationalArtifactRepository(store), ingestRoots: [directory] });
  await artifacts.initialize();
  const host = new SessionHost(store, artifacts, [adapter]);
  await host.initialize();
  await host.registerTarget({ id: "target", backendId: adapter.id, displayName: "Workspace", workspaceRoot: directory, managed: false, trusted: true });
  const connections = new ConnectionManager(store, { now });
  const challenge = connections.issuePairing("owner", { id: "owner", defaultName: "Owner", kind: "web" });
  const who = connections.completePairing({ challengeId: challenge.id, code: challenge.code, connectionName: "owner" });
  const activity = connections.taskActivity;
  const warnings: unknown[] = [];
  const archive = new TaskArchiveManager({ store, host, activity, now, hasTerminal: id => id === "terminal",
    activePartner: id => id === "partner", warn: error => warnings.push(error) });
  const application = { config: { publicOrigin: "http://127.0.0.1:4318" }, store, connections, taskArchive: archive,
    artifacts, blobTransfers: {}, artifactRepository: {}, workspaces: {}, sessionHost: host, scheduler: {}, adapters: [], browserActivity: [],
    close: async () => {} } as unknown as OrchestratorApplication;
  const api = createClient(TaskActivityService, createRouterTransport(router =>
    router.service(TaskActivityService, createConnectServices(application).taskActivity)));
  const controller = new AbortController();
  const options = { headers: { authorization: `Bearer ${who.authKey}` }, signal: controller.signal };
  onTestFinished(async () => {
    controller.abort(); vi.useRealTimers();
    await archive.close(); activity.close(); await host.dispose(); store.close();
    expect(warnings).toEqual([]);
  });
  const add = (id: string, age = 8, pinned = false) => store.createSession({
    id, targetId: "target", backendId: adapter.id, title: id, binding: { opaqueRef: `native/${id}`, generation: 1 },
    pinned, archived: false, fastMode: false, planMode: false, permissionMode: "ask", createdAt: now() - DAY * age, updatedAt: now() - DAY * age
  });
  const tick = async (ms: number) => {
    time.now += ms;
    await vi.advanceTimersByTimeAsync(ms);
    await archive.settled();
  };
  const start = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const run = (requestId: string, action: Parameters<typeof create<typeof ControlTaskArchiveRequestSchema>>[1], revision = 0n) =>
    archive.control(who.connection, create(ControlTaskArchiveRequestSchema, { requestId, ...action, expectedRevision: revision }));
  const undo = (batchId: string, requestId: string) => run(requestId, { action: { case: "undoBatchId", value: batchId } });
  const change = (days: number, revision = 0n, enabled = true) => run(`update-${revision}`,
    { action: { case: "update", value: { enabled, days } } }, revision);
  const archived = (id: string) => store.getSession(id).descriptor.archived;
  return { store, host, adapter, application, time, archive, activity, api, controller, options, add, start, tick, now, who, undo, change, archived };
}

async function settingsFixture(pi?: ConstructorParameters<typeof SessionHelperSettings>[0]["pi"]) {
  const f = await fixture();
  f.add("origin", 0);
  const governance = new RuntimeGovernanceSettingsRepository({ store: f.store, now: f.now });
  const assertCurrent = vi.fn(() => {});
  const capture = vi.spyOn(f.host, "captureOwnerInputConnection").mockReturnValue({ connection: f.who.connection, assertCurrent });
  const approve = vi.fn<SessionHost["requestOwnerToolApproval"]>(async request => { request.assertCurrent(); return true; });
  const applyPriority = vi.fn(async (_priority: string, check: () => void) => check());
  const search = { current: undefined as MessageSearchEmbeddingCoordinator | undefined };
  const prediction = { current: undefined as { state(): { enabled: boolean; available: boolean; unavailableReason: string } } | undefined };
  const codex = { current: false, ready: false };
  const declarations = ["joko-document-tools-policy", "joko-remote-host-policy", "joko-collaboration-tools", "joko-contacts-tools"]
    .map(id => ({ id, displayName: "tool", description: "tool settings", productDefaultEnabled: id !== "joko-remote-host-policy" }));
  const policies = new ToolPolicySettingsRepository({ store: f.store, catalog: () => declarations });
  const project = vi.fn(async () => {});
  const memory = new MakerMemoryController({ store: f.store, onSettingsChanged: project });
  onTestFinished(() => memory.dispose());
  const memoryTarget = { memory, native: {} as MemorySettingsProjection["native"], hold: vi.fn(),
    refresh: vi.fn(async (_id: string) => false) };
  const subagents = { current: undefined as HelperSubagents | undefined };
  const rendererSettings = new RendererSettingsCoordinator(f.application.connections);
  const appSettings = new SessionHelperSettings({ store: f.store, governance, archive: () => f.archive, approve, applyPriority,
    databaseWarningChanged: () => f.activity.storageSettingsChanged(),
    rendererSettings, promptPrediction: () => prediction.current,
    subagents: () => subagents.current,
    memory: () => memoryTarget,
    locale: () => "en", pi, host: () => f.host, messageSearch: () => search.current, toolPolicies: () => policies,
    codex: () => codex.ready ? { isCurrent: () => codex.current } : undefined });
  const helper = new SessionHelperToolBridgeProvider({ store: f.store, host: () => f.host, appSettings, taskHistory: { serverId: "node:abc-3" } });
  const owner = (i: number) => ({
    sessionId: "origin", targetId: "target", generation: 1, localProductScope: true as const,
    inputQueueItem: { id: "queue", runId: "run", attemptId: "attempt" }, assertCurrent: vi.fn(), assertNativeRoot: vi.fn(),
    requestIdentity: i.toString(16).padStart(64, "0"), effectIdentity: i.toString(16).padStart(64, "a")
  });
  const call = async (name: string, args: Record<string, unknown>, context: BridgeToolCallContext = owner(0)) =>
    (await helper.callTool("call_tool", { name, args }, undefined, context)).structuredContent;
  return { ...f, governance, assertCurrent, capture, approve, applyPriority, owner, call, search, prediction, policies, declarations, codex, memoryTarget, project, subagents, rendererSettings };
}

it("discovers plugin settings on the original node without installing plugins or offering writes in plan mode", async () => {
  const f = await settingsFixture();
  const read = (input: Record<string, unknown>, context: BridgeToolCallContext = f.owner(1)) =>
    f.call("get_capabilities", { scope: "control", ...input }, context);
  expect(await read({ toolQuery: "打开设置" })).toMatchObject({ data: {
    items: expect.arrayContaining([expect.objectContaining({ capabilityId: "application.settings-navigation" })])
  } });
  expect(await read({ capabilityId: "application.settings-navigation" })).toMatchObject({ data: { control: {
    operations: [{ name: "get_settings_link" }, { name: "list_app_settings", call: { args: { name: "list_app_settings" } } }]
  } } });
  for (const term of ["插件设置", "plugin settings"]) {
    expect(await read({ toolQuery: term })).toMatchObject({ data: {
      items: expect.arrayContaining([expect.objectContaining({ capabilityId: "tools.plugin-settings", availability: "available" })])
    } });
  }
  const scope = { capabilityId: "tools.plugin-settings" };
  const list = { name: "list_app_settings", args: { query: "plugins." } };
  expect(await read(scope)).toMatchObject({ data: { control: { kind: "settings", operations: [
    { name: list.name, call: { tool: "call_tool", args: list } }, { name: "get_app_settings" },
    { name: "update_app_settings" }, { name: "reset_app_settings" }
  ] } } });
  expect(await f.call(list.name, list.args)).toMatchObject({ data: { sections: [] } });
  expect(await read({ ...scope, operation: "get_app_settings" })).toMatchObject({ data: { control: {
    operations: [{ read_only: true, inputSchema: expect.any(Object) }]
  } } });
  f.capture.mockReturnValue({ connection: f.who.connection, assertCurrent: f.assertCurrent, planMode: true });
  expect(await read(scope)).toMatchObject({ data: { control: { operations: [
    { name: "list_app_settings" }, { name: "get_app_settings" }
  ], missingOperations: ["update_app_settings", "reset_app_settings"] } } });
  const denied = await read(scope, { ...f.owner(2), localProductScope: undefined });
  expect(denied).toMatchObject({ data: { control: { availability: "unavailable_in_context", operations: [] } } });
  expect(JSON.stringify(denied)).not.toContain("inputSchema");
  expect(f.approve).not.toHaveBeenCalled();
});

it.each(["dedicated", "shared"])("fences application settings by connection, document, single approval and committed readback, including loss after dispatch (%s)", async mode => {
  const f = await settingsFixture();
  const connections = f.application.connections;
  const challenge = connections.issuePairing("other", { id: "other", defaultName: "Other", kind: "web" });
  const other = connections.completePairing({ challengeId: challenge.id, code: challenge.code, connectionName: "Other" });
  const foreign = { headers: { authorization: "Bearer " + other.authKey } };
  const appDefaultModels = new AppDefaultModelCoordinator(f.store, () => [], async () => {});
  const transport = createRouterTransport(router => {
    router.service(RendererSettingsService, f.rendererSettings.service());
    router.service(AppDefaultModelService, createConnectServices({ ...f.application, appDefaultModels, rendererSettings: f.rendererSettings }).appDefaultModel);
  });
  const client = createClient(RendererSettingsService, transport);
  const section = "appearance", documentId = randomUUID();
  const read = () => f.call("get_app_settings", { section });
  expect(await read()).toMatchObject({ errorCode: "HOST_NOT_READY" });
  const stream = mode === "shared"
    ? createClient(AppDefaultModelService, transport).watchAppDefaultModel({ uiOwnerId: randomUUID(), rendererDocumentId: documentId }, f.options)[Symbol.asyncIterator]()
    : client.watchRendererSettings({ documentId }, f.options)[Symbol.asyncIterator]();
  expect(await stream.next()).toMatchObject({ value: { requestId: "" } });
  expect(f.rendererSettings.available(f.who.connection.id)).toBe(true);
  expect(f.rendererSettings.available(other.connection.id)).toBe(false);
  const defaults = { uiSize: 14, codeSize: 14, terminalSize: null, windowZoom: 1, codeFamily: "", uiFamily: "", terminalFamily: "" };
  let state: RendererSnapshot = { revision: "initial", defaults, value: defaults };
  const claim = async () => {
    const message = (await stream.next()).value!;
    if (mode === "shared") expect(message).toMatchObject({ ready: false, requestId: "", rendererRequestId: expect.any(String) });
    const requestId = "rendererRequestId" in message ? message.rendererRequestId : message.requestId;
    const request = { documentId, requestId };
    await expect(client.claimRendererSettings(request, foreign)).rejects.toMatchObject({ code: Code.FailedPrecondition });
    await expect(client.claimRendererSettings({ ...request, documentId: randomUUID() }, f.options)).rejects.toMatchObject({ code: Code.FailedPrecondition });
    const result = await client.claimRendererSettings(request, f.options);
    await expect(client.claimRendererSettings(request, f.options)).rejects.toMatchObject({ code: Code.FailedPrecondition });
    expect(result.sessionId).toBe("origin");
    const reply = (data: RendererSnapshot) => client.replyRendererSettings({ ...request,
      result: { case: "state", value: rendererStateWire(section, data) } }, f.options);
    return { reply, write: result.write };
  };
  const sendRead = async () => {
    const { reply, write } = await claim();
    expect(write).toBeUndefined();
    expect((await reply(state)).accepted).toBe(true);
    await expect(reply(state)).rejects.toMatchObject({ code: Code.FailedPrecondition });
  };
  const initial = read();
  await sendRead();
  const result = await initial;
  expect(result).toMatchObject({ data: { scope: "original_client", canReset: true, revision: expect.stringMatching(/^[a-f0-9]{64}$/u) } });
  const expectedRevision = (result?.data as { revision: string }).revision;
  for (const patch of [{ wallpaper: "private" }, { uiFamily: "url(file:///path)" }, { uiSize: 11 }, { windowZoom: 1.15 }]) {
    const next = f.call("update_app_settings", { section, expectedRevision, patch }, f.owner(1));
    if ("uiFamily" in patch) await sendRead();
    expect(await next).toMatchObject({ errorCode: "INVALID_ARGS" });
  }
  expect(await f.call("reset_app_settings", { section: "preferences", expectedRevision }, f.owner(1))).toMatchObject({ errorCode: "INVALID_ARGS" });
  expect(f.approve).not.toHaveBeenCalled();
  const args = { section, expectedRevision, patch: { uiSize: 18 } };
  const allowed = f.call("update_app_settings", args, f.owner(2));
  await sendRead();
  const { write, reply } = await claim();
  expect(write?.interactionId).toBe(f.approve.mock.calls[0]![0].id);
  expect(rendererStateFromWire(section, write?.expected)).toEqual(state);
  state = { ...state, revision: randomUUID(), value: rendererValueFromWire(section, write?.requested) };
  expect((await reply(state)).accepted).toBe(true);
  const saved = await allowed;
  expect(saved).toMatchObject({ data: { approved: true, overrides: { uiSize: 18 }, replayed: false } });
  expect(await f.call("update_app_settings", args, f.owner(2))).toMatchObject({ data: { replayed: true } });
  expect(f.approve).toHaveBeenCalledTimes(1);
  const reset = { section, expectedRevision: (saved?.data as { revision: string }).revision };
  const interrupted = f.call("reset_app_settings", reset, f.owner(3));
  await sendRead();
  const pending = await claim();
  expect(pending.write?.reset).toBe(true);
  expect(rendererValueFromWire(section, pending.write?.requested)).toEqual(defaults);
  await expect(pending.reply(state)).rejects.toMatchObject({ code: Code.FailedPrecondition });
  expect(await interrupted).toMatchObject({ errorCode: "DELIVERY_UNKNOWN" });
  expect(await f.call("reset_app_settings", reset, f.owner(3))).toMatchObject({ ok: false });
  expect(f.approve).toHaveBeenCalledTimes(2);
  connections.revoke(f.who.connection.id);
  expect(f.rendererSettings.available(f.who.connection.id)).toBe(false);
  await stream.return?.();
});

it.each([false, true])("reviews a native wallpaper in its original window, replays its receipt and rejects an intervening replacement (Dock %s)", async dock => {
  const f = await settingsFixture();
  const transport = createRouterTransport(router => router.service(RendererSettingsService, f.rendererSettings.service()));
  const client = createClient(RendererSettingsService, transport), documentId = randomUUID();
  const stream = client.watchRendererSettings({ documentId }, f.options)[Symbol.asyncIterator]();
  expect(await stream.next()).toMatchObject({ value: { requestId: "" } });
  const section = "appearance", fonts = { uiSize: 14, codeSize: 14, terminalSize: null, windowZoom: 1, codeFamily: "", uiFamily: "", terminalFamily: "" };
  const defaults = { ...fonts, wallpaperId: "none" as const, wallpaperVisibility: null, wallpaperBlur: null, wallpaperOverlay: 0.2, wallpaperMotion: "static" as const,
    wallpaperPlaylistActive: false, ...(dock && { appIcon: "default" as const }) };
  let state: RendererSnapshot = { revision: "initial", value: fonts, defaults: fonts };
  const respond = async (change?: number) => {
    const request = { documentId, requestId: (await stream.next()).value!.requestId };
    const { write } = await client.claimRendererSettings(request, f.options);
    if (change !== undefined) {
      expect(rendererStateFromWire(section, write?.expected)).toEqual(state);
      state = { ...state, value: rendererValueFromWire(section, write?.requested), wallpaperRevision: change };
    } else expect(write).toBeUndefined();
    return client.replyRendererSettings({ ...request, result: { case: "state", value: rendererStateWire(section, state) } }, f.options);
  };
  const revision = async () => {
    const pending = f.call("get_app_settings", { section });
    await respond();
    return ((await pending)?.data as { revision: string }).revision;
  };
  const patch = { wallpaperVisibility: 0, wallpaperBlur: 20, wallpaperOverlay: 0.85, wallpaperMotion: "dynamic", ...(dock && { appIcon: "mark", wallpaperId: "aurora" }) };
  const unsupported = f.call("update_app_settings", { section, expectedRevision: await revision(), patch }, f.owner(1));
  await respond();
  expect(await unsupported).toMatchObject({ errorCode: "PRECONDITION_FAILED" });
  expect(f.approve).not.toHaveBeenCalled();
  state = { ...state, value: { ...defaults, wallpaperId: "custom", ...(dock && { wallpaperPlaylistActive: true }) }, defaults, wallpaperRevision: 7 };
  if (!dock) {
    const noDock = f.call("update_app_settings", { section, expectedRevision: await revision(), patch: { appIcon: "night" } }, f.owner(4));
    await respond();
    expect(await noDock).toMatchObject({ errorCode: "PRECONDITION_FAILED" });
    expect(f.approve).not.toHaveBeenCalled();
  }
  const args = { section, expectedRevision: await revision(), patch };
  const update = f.call("update_app_settings", args, f.owner(2));
  await respond();
  expect((await respond(8)).accepted).toBe(true);
  if (dock) {
    expect(state.value).toMatchObject({ wallpaperPlaylistActive: false, wallpaperId: "aurora" });
    expect(f.approve.mock.calls[0]?.[0]).toMatchObject({ summary: expect.stringContaining("stops playback") });
  }
  expect(await update).toMatchObject({ data: { approved: true, overrides: patch, replayed: false } });
  expect(await f.call("update_app_settings", args, f.owner(2))).toMatchObject({ data: { replayed: true } });
  expect(f.approve).toHaveBeenCalledTimes(1);
  const stale = f.call("reset_app_settings", { section, expectedRevision: await revision() }, f.owner(3));
  await respond();
  await expect(respond(10)).rejects.toMatchObject({ code: Code.FailedPrecondition });
  expect(await stale).toMatchObject({ errorCode: "DELIVERY_UNKNOWN" });
  await stream.return?.();
});

it("reviews Files and Home in the original document, rejects unadvertised controls and verifies present false on readback", async () => {
  const f = await settingsFixture();
  const transport = createRouterTransport(router => router.service(RendererSettingsService, f.rendererSettings.service()));
  const client = createClient(RendererSettingsService, transport), documentId = randomUUID();
  const stream = client.watchRendererSettings({ documentId }, f.options)[Symbol.asyncIterator]();
  expect(await stream.next()).toMatchObject({ value: { requestId: "" } });
  const section = "preferences";
  const base = { theme: "system", language: "en", notifications: true, sendShortcut: "smart", followUpBehavior: "queue",
    webLinks: "external", localLinks: "sidebar", streamFade: "on", messageNavigation: true,
    showIgnoredDirectories: false, worktreeModelNaming: false } as const;
  const defaults = { ...base, homeUsageDashboard: true };
  let state: RendererSnapshot = { revision: "initial", defaults: base, value: base };
  const reply = async (writing = false) => {
    const requestId = (await stream.next()).value!.requestId;
    const { write } = await client.claimRendererSettings({ documentId, requestId }, f.options);
    if (writing) {
      expect(rendererStateFromWire(section, write?.expected)).toEqual(state);
      state = { ...state, revision: randomUUID(), value: rendererValueFromWire(section, write?.requested) };
    } else expect(write).toBeUndefined();
    const response = await client.replyRendererSettings({ documentId, requestId,
      result: { case: "state", value: rendererStateWire(section, state) } }, f.options);
    expect(response.accepted).toBe(true);
  };
  const read = async () => {
    const request = f.call("get_app_settings", { section });
    await reply();
    return (await request)?.data as { revision: string };
  };
  const patch = { showIgnoredDirectories: true, homeUsageDashboard: false, worktreeModelNaming: true };
  try {
    const unpaired = await read();
    const unsupported = f.call("update_app_settings", { section, patch, expectedRevision: unpaired.revision }, f.owner(31));
    await reply();
    expect(await unsupported).toMatchObject({ errorCode: "PRECONDITION_FAILED" });
    expect(f.approve).not.toHaveBeenCalled();
    state = { revision: "initial", defaults, value: defaults };
    const expectedRevision = (await read()).revision;
    const change = { section, patch, expectedRevision };
    const allowed = f.call("update_app_settings", change, f.owner(32));
    await reply();
    await reply(true);
    expect(await allowed).toMatchObject({ data: { approved: true, overrides: patch, value: { ...base, ...patch }, replayed: false } });
    expect(await f.call("update_app_settings", change, f.owner(32))).toMatchObject({ data: { replayed: true } });
    expect(f.approve).toHaveBeenCalledOnce();
    expect(f.approve.mock.calls[0]?.[0].summary).toContain("2,000");
    expect(await read()).toMatchObject({ value: { ...base, ...patch } });
    expect(await f.call("list_app_settings", { query: "promptRecommendations" })).toMatchObject({ data: { sections: [] } });
    f.prediction.current = { state: () => ({ enabled: true, available: true, unavailableReason: "" }) };
    const active = await read();
    expect(active).toMatchObject({ value: { promptRecommendations: true }, nodeOwnedFields: ["promptRecommendations"] });
    const set = { section, expectedRevision: active.revision, patch: { promptRecommendations: false } };
    expect(await f.call("update_app_settings", { ...set, patch: { ...set.patch, theme: "light" } }, f.owner(33)))
      .toMatchObject({ errorCode: "INVALID_ARGS" });
    f.approve.mockResolvedValueOnce(false);
    const denied = f.call("update_app_settings", set, f.owner(34));
    await reply();
    expect(await denied).toMatchObject({ errorCode: "PERMISSION_DENIED" });
    const setting = () => f.store.findSetting("service", "orchestrator", "settings.prompt_recommendation");
    expect(setting()).toBeUndefined();
    const approved = f.call("update_app_settings", set, f.owner(35));
    await reply();
    await reply();
    const saved = await approved;
    expect(saved).toMatchObject({ data: { approved: true, replayed: false,
      overrides: { promptRecommendations: false }, value: { ...base, ...patch, promptRecommendations: false } } });
    expect(f.approve.mock.lastCall?.[0]).toMatchObject({ summary: expect.stringContaining("all connected clients") });
    const after = setting();
    expect(after?.value).toEqual({ enabled: false });
    expect(await f.call("update_app_settings", set, f.owner(35))).toMatchObject({ data: { replayed: true } });
    expect(setting()?.revision).toBe(after?.revision);
    const latest = await read();
    expect(latest.revision).toBe((saved?.data as { revision: string }).revision);
    const reset = await f.call("reset_app_settings", { section: "promptRecommendations", expectedRevision: String(after?.revision) }, f.owner(36));
    expect(reset).toMatchObject({ data: { approved: true, value: { enabled: true }, overrides: {} } });
    expect(setting()?.value).toEqual({});
    const stale = f.call("update_app_settings", { ...set, expectedRevision: latest.revision }, f.owner(37));
    await reply();
    expect(await stale).toMatchObject({ errorCode: "PRECONDITION_FAILED" });
    f.approve.mockImplementationOnce(async () => {
      f.store.setSetting("service", "orchestrator", "settings.prompt_recommendation", { enabled: false });
      f.store.setSetting("service", "orchestrator", "settings.prompt_recommendation", {});
      return true;
    });
    const restored = f.call("update_app_settings", { ...set, expectedRevision: (await read()).revision }, f.owner(38));
    await reply();
    await reply();
    expect(await restored).toMatchObject({ errorCode: "PRECONDITION_FAILED" });
    expect(setting()?.value).toEqual({});
  } finally { await stream.return?.(); }
});

it("reviews local Claude subagent sources and Codex routing together and fences the original catalog before committing either", async () => {
  const f = await settingsFixture(), section = "subagent-models";
  expect(await f.call("list_app_settings", { query: section })).toMatchObject({ data: { sections: [] } });
  const runtime = { applied: false, restartPending: false, unavailableReason: "", runtimeRevision: "native-a" };
  let groupRevision = 1n;
  const owner = new SubagentModelSettings({ store: f.store, smartRoutingState: id => id === "codex" ? runtime : undefined,
    groups: accepts => ({ revision: groupRevision, groups: [{ groupId: "short", effectiveGroupId: "short", name: "Local group",
      models: [{ backendId: "claude-code", providerId: "two", modelId: "shared" }].filter(accepts) }] }) });
  const base = f.store.getBackend(f.adapter.id).descriptor;
  const providers = ["one", "two"];
  const claudeCode = f.store.upsertBackend({
    ...base, id: "claude-code", adapterKind: "claude-agent-sdk-stdio", authenticationState: "authenticated", installationState: "installed",
    capabilities: new Map([["subagents.default_model", { key: "subagents.default_model", supported: true }]]),
    providers: providers.map(providerId => ({ providerId, displayName: providerId, api: "anthropic-messages",
      authenticationState: "authenticated", loginMethods: [], supportsLogin: false, supportsLogout: false, supportsRefresh: false,
      supportsModelRefresh: false })),
    models: providers.map(providerId => ({ ...base.models[0]!, providerId, modelId: "shared" }))
  }).descriptor;
  const codex = f.store.upsertBackend({
    ...base, id: "codex", adapterKind: "codex", installationState: "installed",
    capabilities: new Map([["subagents.smart_routing", { key: "subagents.smart_routing", supported: true }]])
  }).descriptor;
  const hold = vi.fn(), refresh = vi.fn(async () => { runtime.restartPending = true; });
  let visible = [...providers];
  const target: HelperSubagents = { owner, claudeCode, providerGeneration: 1, hold, refresh, localModels: () => ({
    captureDirect: () => () => {}, choices: [...visible, "remote"].map(provider => ({
      name: provider, source: provider, select: { agent_kind: claudeCode.id, provider_id: provider, model: "shared",
        provider_device_id: provider === "remote" ? "other-device" : "local" }
    }))
  }) };
  f.subagents.current = target;
  const request = () => ({ section, expectedRevision: readSubagentPreferences(f.store, target).revision });
  const read = await f.call("get_app_settings", { section });
  expect(read).toMatchObject({ data: { defaults: { claudeCode: null, claudeCodeProviderId: null } } });
  expect(read).not.toHaveProperty("data.patchSchema.properties.codexSmartSubagentRouting");
  target.codex = codex;
  const update = () => ({ ...request(), patch: { claudeCode: "shared", codexSmartSubagentRouting: true } });
  for (const patch of [{ claudeCode: "shared" }, { claudeCode: "shared", claudeCodeProviderId: "remote" }, { model: "unknown" }]) {
    expect(await f.call("update_app_settings", { ...request(), patch })).toMatchObject({ errorCode: "INVALID_ARGS" });
  }
  expect(f.approve).not.toHaveBeenCalled();
  visible = ["one"];
  f.approve.mockImplementationOnce(async () => { target.providerGeneration++; return true; });
  expect(await f.call("update_app_settings", update(), f.owner(1))).toMatchObject({ errorCode: "PRECONDITION_FAILED" });
  f.approve.mockImplementationOnce(async () => { visible = ["two"]; return true; });
  expect(await f.call("update_app_settings", update(), f.owner(2))).toMatchObject({ errorCode: "PRECONDITION_FAILED" });
  expect(owner.snapshot().every(row => row.revision === 0n)).toBe(true);
  expect(hold).not.toHaveBeenCalled();
  const saved = update();
  for (const replayed of [false, true]) {
    expect(await f.call("update_app_settings", saved, f.owner(3))).toMatchObject({
      ok: true, data: { value: { ...saved.patch, claudeCodeProviderId: "two" }, replayed,
        ...(!replayed && { liveProjection: "deferred", runtime: { codexRestartDeferred: true } }) }
    });
  }
  expect(f.approve.mock.calls.at(-1)?.[0].summary).toContain('"claudeCodeProviderId":"two"');
  expect(hold.mock.calls).toEqual([["codex"]]);
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(owner.resolve(claudeCode.id, "one")).toBe("shared");
  expect(owner.resolve(claudeCode.id, "unknown")).toBeUndefined();
  expect(await f.call("update_app_settings", { ...request(), patch: { claudeCode: null } }, f.owner(4))).toMatchObject({
    ok: true, data: { value: { claudeCode: null, claudeCodeProviderId: null, codexSmartSubagentRouting: true } }
  });
  expect(hold).toHaveBeenCalledTimes(1);
  refresh.mockImplementationOnce(async () => { runtime.restartPending = false; });
  expect(await f.call("reset_app_settings", request(), f.owner(5))).toMatchObject({
    ok: true, data: { value: { claudeCode: null, claudeCodeProviderId: null, codexSmartSubagentRouting: false },
      overrides: {}, liveProjection: "applied", runtime: { codexRestartDeferred: false } }
  });
  expect(owner.snapshot().find(row => row.backendId === "codex")?.smartRoutingCustomized).toBe(false);
  expect(hold).toHaveBeenCalledTimes(2);
  expect(read).toMatchObject({ data: { runtime: { claudeCodeGroups: [{ name: "Local group", claudeCode: "route:short" }] } } });
  for (const patch of [{ claudeCode: "route:unknown" }, { claudeCode: "route:short", claudeCodeProviderId: "two" }]) {
    expect(await f.call("update_app_settings", { ...request(), patch })).toMatchObject({ errorCode: "INVALID_ARGS" });
  }
  const group = () => ({ ...request(), patch: { claudeCode: "route:short" } });
  f.approve.mockImplementationOnce(async () => { groupRevision++; return true; });
  expect(await f.call("update_app_settings", group(), f.owner(6))).toMatchObject({ errorCode: "PRECONDITION_FAILED" });
  expect(await f.call("update_app_settings", group(), f.owner(7))).toMatchObject({
    ok: true, data: { value: { claudeCode: "route:short", claudeCodeProviderId: null } }
  });
  expect(owner.resolve(claudeCode.id, "one")).toBeUndefined();
  expect(owner.resolve(claudeCode.id, "two")).toBe("shared");
  expect(await f.call("reset_app_settings", request(), f.owner(8))).toMatchObject({
    ok: true, data: { value: { claudeCode: null, claudeCodeProviderId: null } }
  });
});

it("reviews the active memory switches together, suppresses conflicting native edits and never resets entries or unlisted Backends", async () => {
  const f = await settingsFixture(), section = "memory";
  const { memory, native, hold, refresh } = f.memoryTarget;
  const backend = (id: string, instanceGeneration: number, options: string[]) => f.store.upsertBackend({
    ...f.store.getBackend(f.adapter.id).descriptor, id, instanceGeneration,
    capabilities: new Map([["memory.native", { key: "memory.native", supported: true, options }]])
  }).descriptor;
  native.codex = backend("codex", 1, ["live_local"]);
  const entry = memory.personal.write({ name: "private", title: "Hidden text", kind: "user", description: "Personal",
    body: "Do not include this in a settings result." });
  memory.commitPreferences(memory.patchedSettings({ backendId: "pi-digest", backendEnabled: false }));
  const request = () => ({ section, expectedRevision: readMemoryPreferences(f.store, f.memoryTarget).revision });
  const initial = await f.call("get_app_settings", { section });
  expect(initial).toMatchObject({ data: { defaults: { maker: true, codex: true }, runtime: { maker: true }, overrides: {} } });
  expect(initial).not.toHaveProperty("data.patchSchema.properties.claudeCode");
  expect(JSON.stringify(initial)).not.toMatch(/pi-digest|Personal|Hidden text|Do not include/u);
  for (const patch of [{ maker: false, claudeCode: true }, { codex: false }, { maker: true, codex: true }, { pi: false },
    { maker: false, resetEntries: true }]) {
    expect(await f.call("update_app_settings", { ...request(), patch })).toMatchObject({ errorCode: "INVALID_ARGS" });
  }
  expect(f.approve).not.toHaveBeenCalled();
  native.claudeCode = backend("claude-code", 1, ["default_disabled"]);
  const update = () => ({ ...request(), patch: { maker: false, claudeCode: true, codex: false } });
  f.approve.mockImplementationOnce(async () => {
    const current = native.codex!;
    const successor = f.store.reserveBackendInstanceGeneration({ backendId: current.id, adapterKind: current.adapterKind });
    expect(f.store.publishBackendInstanceDescriptor({ descriptor: { ...current, instanceGeneration: successor.generation },
      expectedCurrentGeneration: current.instanceGeneration }).status).toBe("published");
    native.codex = f.store.getBackend(current.id).descriptor;
    return true;
  });
  expect(await f.call("update_app_settings", update(), f.owner(1))).toMatchObject({ errorCode: "PRECONDITION_FAILED" });
  expect(memory.available).toBe(true);
  expect(hold).not.toHaveBeenCalled();
  refresh.mockResolvedValueOnce(true);
  const saved = update();
  for (const replayed of [false, true]) {
    expect(await f.call("update_app_settings", saved, f.owner(2))).toMatchObject({
      ok: true, data: { value: saved.patch, runtime: { maker: false }, replayed, ...(!replayed && { liveProjection: "deferred" }) }
    });
  }
  expect(hold.mock.calls).toEqual([["codex"]]);
  expect(refresh.mock.calls).toEqual([["codex"]]);
  expect(hold.mock.invocationCallOrder[0]).toBeLessThan(f.project.mock.invocationCallOrder[0]!);
  expect(f.project).toHaveBeenCalledTimes(1);
  expect(memory.nativeEnabledForBackend("claude-code", false)).toBe(true);
  expect(memory.nativeEnabledForBackend("codex")).toBe(false);
  refresh.mockRejectedValueOnce(new Error("projection offline"));
  expect(await f.call("update_app_settings", { ...request(), patch: { codex: true } }, f.owner(3))).toMatchObject({
    ok: true, data: { value: { ...saved.patch, codex: true }, liveProjection: "partial" }
  });
  expect(memory.nativeEnabledForBackend("codex")).toBe(true);
  expect(await f.call("reset_app_settings", request(), f.owner(4))).toMatchObject({
    ok: true, data: { value: { maker: true, claudeCode: false, codex: true }, overrides: {}, liveProjection: "applied" }
  });
  expect(memory.nativeEnabledForBackend("codex")).toBe(false);
  expect(memory.personal.list()).toEqual([entry]);
  expect(memory.settings()).toEqual({ format: 1, makerEnabled: true, backendEnabled: { "pi-digest": false } });
  expect(JSON.stringify(f.approve.mock.calls)).not.toMatch(/pi-digest|Personal|Hidden text|Do not include/u);
});

it("rejects a reviewed memory patch after a settings client writes and restores defaults during approval", async () => {
  const f = await settingsFixture(), section = "memory";
  const services = createConnectServices({ ...f.application, makerMemory: f.memoryTarget.memory });
  const api = createClient(OperationService, createRouterTransport(router => router.service(OperationService, services.operation)));
  const submit = (operationId: string, restoreDefaults: boolean) => api.submitOperation({
    operationId, connectionId: f.who.connection.id, mutation: { payload: { case: "updateMemorySettings",
      value: restoreDefaults ? { restoreDefaults } : { patch: { makerEnabled: false } } } }
  }, f.options);
  const expectedRevision = readMemoryPreferences(f.store, f.memoryTarget).revision;
  f.approve.mockImplementationOnce(async () => { await submit("memory-save", false); await submit("memory-reset", true); return true; });
  expect(await f.call("update_app_settings", { section, expectedRevision, patch: { maker: false } }, f.owner(1)))
    .toMatchObject({ errorCode: "PRECONDITION_FAILED" });
  expect(readMemoryPreferences(f.store, f.memoryTarget).revision).not.toBe(expectedRevision);
  expect(f.memoryTarget.memory.settings()).toEqual({ format: 1, makerEnabled: true, backendEnabled: {} });
  expect(f.project).toHaveBeenCalledTimes(2);
});

it("shares the Codex compaction choice with the authenticated settings operation, including explicit false and replay", async () => {
  const f = await settingsFixture(), section = "codex-compaction";
  f.codex.ready = true;
  f.codex.current = true;
  let generation = 5;
  const services = createConnectServices({ ...f.application, codexCompactionOwner: () => ({
    backendId: "codex", backendInstanceGeneration: generation, isCurrent: () => true
  }) });
  const api = createClient(OperationService, createRouterTransport(router => router.service(OperationService, services.operation)));
  const submit = (operationId: string, value: Omit<SetCodexCompactionPreferenceMutation, "$typeName">) => api.submitOperation({
    operationId, connectionId: f.who.connection.id, mutation: { payload: { case: "setCodexCompactionPreference", value } }
  }, f.options);
  const write = { backendId: "codex", backendInstanceGeneration: 5n, expectedRevision: 0n, choice: { case: "enabled" as const, value: false } };
  await expect(submit("codex-invalid", { ...write, choice: { case: "restoreDefault", value: false } })).rejects.toMatchObject({ code: Code.InvalidArgument });
  await submit("codex-save", write);
  const saved = readNodeToggle(f.store, section);
  expect(saved.value.enabled).toBe(false);
  expect(await f.call("get_app_settings", { section })).toMatchObject({ data: { overrides: { enabled: false }, revision: saved.revision } });
  await submit("codex-save", write);
  expect(readNodeToggle(f.store, section).revision).toBe(saved.revision);
  await expect(submit("codex-stale", write)).rejects.toMatchObject({ code: Code.FailedPrecondition });
  generation++;
  const reset = { ...write, choice: { case: "restoreDefault" as const, value: true }, expectedRevision: BigInt(saved.revision) };
  await expect(submit("codex-replaced", reset)).rejects.toMatchObject({ code: Code.FailedPrecondition });
  await submit("codex-reset", { ...reset, backendInstanceGeneration: 6n });
  expect(readNodeToggle(f.store, section)).toMatchObject({ value: { enabled: true }, overrides: {} });
  expect(readNodeToggle(f.store, section).revision).not.toBe("0");
});

it("fences the Codex server compaction default on the approved native instance and leaves active threads intact", async () => {
  const f = await settingsFixture(), section = "codex-compaction";
  const active = vi.spyOn(f.host, "applyToActiveSessions");
  expect(await f.call("list_app_settings", { query: section })).toMatchObject({ data: { sections: [] } });
  f.codex.ready = true;
  const read = await f.call("get_app_settings", { section });
  expect(read).toMatchObject({ data: { value: { enabled: true }, overrides: {}, revision: "0" } });
  const request = { section, expectedRevision: "0", patch: { enabled: false } };
  expect(await f.call("update_app_settings", request, f.owner(1))).toMatchObject({ errorCode: "PRECONDITION_FAILED" });
  f.codex.current = true;
  for (const replayed of [false, true]) expect(await f.call("update_app_settings", request, f.owner(2))).toMatchObject({
    ok: true, data: { replayed, overrides: request.patch }
  });
  const saved = readNodeToggle(f.store, section);
  expect(saved.value.enabled).toBe(false);
  expect(await f.call("reset_app_settings", { section, expectedRevision: saved.revision }, f.owner(3))).toMatchObject({
    ok: true, data: { value: { enabled: true }, overrides: {} }
  });
  expect(f.approve).toHaveBeenCalledTimes(3);
  expect(active).not.toHaveBeenCalled();
});

it("reviews only registered built-in defaults and preserves project overrides and frozen task grants", async () => {
  const { call, policies, declarations, approve, owner } = await settingsFixture();
  const docs = "joko-document-tools-policy", ssh = "joko-remote-host-policy", collab = "joko-collaboration-tools";
  const section = "builtinTools";
  const update = () => ({ section, expectedRevision: policies.builtinDefaults().revision, patch: { docs: false, ssh: true } });
  const policy = (toolProviderId: string, enabled?: boolean, targetId?: string) =>
    policies.apply({ toolProviderId, targetId, enabled, reset: enabled === undefined });
  policy("joko-contacts-tools", false);
  policy(collab, false);
  policy(collab, true, "target");
  const before = policies.freezeSession("origin", "target");
  expect(before).toMatchObject({ [docs]: true, [ssh]: false, [collab]: true });
  const read = await call("get_app_settings", { section });
  expect(read).toMatchObject({ ok: true, data: { revision: update().expectedRevision, overrides: { collab: false },
    defaults: { collab: true, docs: true, ssh: false }, value: { collab: false, docs: true, ssh: false } } });
  expect(JSON.stringify(read)).not.toMatch(/target|contacts|workspaceRoot/u);
  for (const patch of [{ targetId: "target", docs: true }, { contacts: true }, { browser: true }, { collab: "true" }]) {
    expect(await call("update_app_settings", { ...update(), patch })).toMatchObject({ errorCode: "INVALID_ARGS" });
  }
  const removed = declarations.splice(1, 1)[0]!;
  const partial = await call("get_app_settings", { section });
  expect(partial).toMatchObject({ data: { patchSchema: { properties: { docs: { type: "boolean" } } } } });
  expect(partial).not.toHaveProperty("data.patchSchema.properties.ssh");
  expect(await call("update_app_settings", update())).toMatchObject({ errorCode: "INVALID_ARGS" });
  expect(approve).not.toHaveBeenCalled();
  declarations.push(removed);
  approve.mockImplementationOnce(async () => { policy(docs, false); policy(docs); return true; });
  expect(await call("update_app_settings", update(), owner(1))).toMatchObject({ errorCode: "PRECONDITION_FAILED" });
  expect(policies.builtinDefaults().overrides).toEqual({ collab: false });
  approve.mockImplementationOnce(async () => { declarations.pop(); return true; });
  expect(await call("update_app_settings", update(), owner(2))).toMatchObject({ errorCode: "PRECONDITION_FAILED" });
  declarations.push(removed);
  const request = update();
  for (const replayed of [false, true]) expect(await call("update_app_settings", request, owner(3))).toMatchObject({
    ok: true, data: { replayed, overrides: { docs: false, ssh: true, collab: false } }
  });
  expect(policies.freezeSession("origin", "target")).toEqual(before);
  expect(policies.freezeSession("new", "target")).toMatchObject({ [docs]: false, [ssh]: true, [collab]: true });
  expect(await call("reset_app_settings", { section, expectedRevision: update().expectedRevision }, owner(4))).toMatchObject({
    ok: true, data: { value: { docs: true, ssh: false, collab: true }, overrides: {} }
  });
  expect(policies.snapshot().find(row => row.toolProviderId === collab)?.targetSettings[0]?.projectOverride?.enabled).toBe(true);
  expect(policies.snapshot().find(row => row.toolProviderId === "joko-contacts-tools")?.userOverride?.enabled).toBe(false);
  expect(policies.enabledForSession("new", "target", docs)).toBe(false);
  expect(policies.enabledForSession("reset", "target", docs)).toBe(true);
  expect(approve).toHaveBeenCalledTimes(4);
});

it("reviews language tools on the original node without mutating existing agents or accepting target overrides", async () => {
  const f = await settingsFixture();
  const active = vi.spyOn(f.host, "applyToActiveSessions"), section = "lsp";
  const enabled = () => languageToolsEnabled(f.store.findSetting("service", "orchestrator", LANGUAGE_TOOL_SETTING_KEY)?.value);
  const request = { section, expectedRevision: "0", patch: { enabled: true } };
  expect(enabled()).toBe(false);
  expect(await f.call("get_app_settings", { section })).toMatchObject({ ok: true, data: { defaults: { enabled: false } } });
  expect(await f.call("update_app_settings", { ...request, patch: { enabled: true, targetId: "other" } })).toMatchObject({ errorCode: "INVALID_ARGS" });
  f.approve.mockResolvedValueOnce(false);
  expect(await f.call("update_app_settings", request, f.owner(1))).toMatchObject({ errorCode: "PERMISSION_DENIED" });
  expect(enabled()).toBe(false);
  expect(await f.call("update_app_settings", request, f.owner(2))).toMatchObject({ ok: true, data: { overrides: request.patch } });
  expect(enabled()).toBe(true);
  const expectedRevision = readNodeToggle(f.store, section).revision;
  expect(await f.call("reset_app_settings", { section, expectedRevision }, f.owner(3))).toMatchObject({
    ok: true, data: { overrides: {}, value: { enabled: false } }
  });
  expect(enabled()).toBe(false);
  expect(await f.call("update_app_settings", request, f.owner(4))).toMatchObject({ errorCode: "PRECONDITION_FAILED" });
  expect(f.approve).toHaveBeenCalledTimes(3);
  expect(active).not.toHaveBeenCalled();
});

it("reviews semantic indexing only on the same eligible embedding route and applies the saved value once", async () => {
  const f = await settingsFixture(), section = "chatEmbedding";
  const update = () => ({ section, expectedRevision: readNodeToggle(f.store, section).revision, patch: { enabled: false } });
  let generationId = "";
  const fetch = vi.fn<typeof globalThis.fetch>();
  const search = f.search.current = new MessageSearchEmbeddingCoordinator({ store: f.store, fetch, providers: {
    resolveOpenAiEmbeddingRoute: modelId => generationId ? { backendId: "backend", providerId: "provider", generationId, modelId,
      endpoint: "https://private.example", authorization: "private token", headers: {} } : undefined
  } });
  const apply = vi.spyOn(search, "setEnabled");
  expect(await f.call("list_app_settings", { query: section })).toMatchObject({ data: { sections: [] } });
  expect(await f.call("update_app_settings", update(), f.owner(1))).toMatchObject({ errorCode: "HOST_NOT_READY" });
  expect(f.approve).not.toHaveBeenCalled();
  generationId = "initial";
  const read = await f.call("get_app_settings", { section });
  expect(read).toMatchObject({ ok: true, data: { value: { enabled: true }, overrides: {}, effect: expect.stringContaining("task messages") } });
  expect(JSON.stringify(read)).not.toContain("private");
  f.approve.mockImplementationOnce(async () => { generationId = "replacement"; return true; });
  expect(await f.call("update_app_settings", update(), f.owner(2))).toMatchObject({ errorCode: "PRECONDITION_FAILED" });
  f.approve.mockImplementationOnce(async () => {
    commitNodeToggle(f.store, section, false); commitNodeToggle(f.store, section, undefined); return true;
  });
  expect(await f.call("update_app_settings", update(), f.owner(3))).toMatchObject({ errorCode: "PRECONDITION_FAILED" });
  expect(apply).not.toHaveBeenCalled();
  const request = update();
  for (const replayed of [false, true]) expect(await f.call("update_app_settings", request, f.owner(4))).toMatchObject({
    ok: true, data: { replayed, overrides: request.patch }
  });
  expect(apply).toHaveBeenCalledExactlyOnceWith(false);
  expect(search.configuredEnabled()).toBe(false);
  expect(await f.call("reset_app_settings", { section, expectedRevision: update().expectedRevision }, f.owner(5))).toMatchObject({
    ok: true, data: { value: { enabled: true }, liveProjection: "applied" }
  });
  expect(f.approve.mock.calls.at(-1)?.[0].summary).toContain("new task messages and search queries");
  expect(search.configuredEnabled()).toBe(true);
  expect(fetch).not.toHaveBeenCalled();
});

it("binds silent encrypted retry approval to the advertised Backends and reports a partial runtime update", async () => {
  const f = await settingsFixture(), section = "silentEncryptedRetry";
  const update = { section, expectedRevision: "0", patch: { enabled: false } };
  expect(await f.call("get_app_settings", { section })).toMatchObject({ errorCode: "HOST_NOT_READY" });
  const key = "context.silent_encrypted_retry", { descriptor } = f.store.getBackend(f.adapter.id);
  const capabilities = new Map(descriptor.capabilities).set(key, { key, supported: true });
  f.store.upsertBackend({ ...descriptor, capabilities });
  const configure = vi.fn(async (_enabled: boolean) => {});
  Object.assign(f.adapter, { configureSilentEncryptedRetry: configure });
  const active = vi.spyOn(f.host, "applyToActiveSessions");
  f.approve.mockImplementationOnce(async () => { f.store.upsertBackend(descriptor); return true; });
  expect(await f.call("update_app_settings", update, f.owner(1))).toMatchObject({ errorCode: "PRECONDITION_FAILED" });
  expect(configure).not.toHaveBeenCalled();
  expect(configuredSilentEncryptedRetry(f.store)).toBe(true);
  f.store.upsertBackend({ ...descriptor, capabilities });
  expect(await f.call("update_app_settings", update, f.owner(2))).toMatchObject({ ok: true, data: { liveProjection: "applied" } });
  expect(configure).toHaveBeenCalledExactlyOnceWith(false);
  expect(active).toHaveBeenCalledOnce();
  expect(configuredSilentEncryptedRetry(f.store)).toBe(false);
  configure.mockRejectedValueOnce(new Error("private diagnostic"));
  const expectedRevision = readNodeToggle(f.store, section).revision;
  const result = await f.call("reset_app_settings", { section, expectedRevision }, f.owner(3));
  expect(result).toMatchObject({ ok: true, data: { liveProjection: "partial", value: { enabled: true } } });
  expect(JSON.stringify(result)).not.toContain("private diagnostic");
  expect(configuredSilentEncryptedRetry(f.store)).toBe(true);
});

it("offers only settings pages on the original node and never places a credential or model-supplied device in a link", async () => {
  const f = await settingsFixture();
  const link = (args: Record<string, unknown>) => f.call("get_settings_link", args);
  expect(await link({})).toMatchObject({ ok: true, data: { pages: expect.arrayContaining(["providers", "voice", "messaging", "shortcuts"]) } });
  const url = "joko://settings-link/general?device=node%3Aabc-3&query=Git+%28safety%29";
  expect(await link({ page: "general", query: "Git (safety)" })).toMatchObject({ ok: true,
    data: { page: "general", deviceId: "node:abc-3", url, markdown: "[Open settings](" + url + ")" } });
  for (const args of [{ page: "general", query: "foo\nbar" }, { page: "providers", query: "Bearer abcdefghijklmnop" },
    { page: "general", deviceId: "other" }, { page: "desktop" }]) expect(await link(args)).toMatchObject({ errorCode: "INVALID_ARGS" });
  f.capture.mockImplementationOnce(() => { throw new Error("no owner"); });
  expect(await link({ page: "general" })).toMatchObject({ errorCode: "PERMISSION_DENIED" });
  expect(f.approve).not.toHaveBeenCalled();
});

it("reviews a bounded database warning with the original input, publishes once, and restores both defaults without revision ABA", async () => {
  const f = await settingsFixture(), section = "databaseWarning";
  const publish = vi.spyOn(f.activity, "storageSettingsChanged");
  const defaults = { disabled: false, thresholdGiB: 10 };
  expect(await f.call("list_app_settings", { query: "数据库大小" })).toMatchObject({
    ok: true, data: { sections: [{ section, requiresOwnerApproval: true, scope: "local_node" }] } });
  expect(await f.call("get_app_settings", { section })).toMatchObject({ ok: true, data: {
    defaults, value: defaults, overrides: {}, customizedKeys: [], revision: "0" } });
  const update = { section, expectedRevision: "0", patch: { thresholdGiB: 2.75, disabled: true } };
  for (const patch of [{}, { unknown: "lost" }, { disabled: 1 }, { thresholdGiB: 1025 }, { thresholdGiB: "2" }]) {
    expect(await f.call("update_app_settings", { ...update, patch })).toMatchObject({ errorCode: "INVALID_ARGS" });
  }
  expect(f.approve).not.toHaveBeenCalled();
  f.approve.mockResolvedValueOnce(false);
  for (let i = 0; i < 2; i++) expect(await f.call("update_app_settings", update, f.owner(1))).toMatchObject({ errorCode: "PERMISSION_DENIED" });
  expect(publish).not.toHaveBeenCalled();
  const saved = await f.call("update_app_settings", update, f.owner(2));
  expect(saved).toMatchObject({ ok: true, data: { approved: true, value: update.patch, overrides: update.patch, replayed: false } });
  expect(f.approve.mock.calls[1]![0]).toMatchObject({ queueId: "queue", connectionId: f.who.connection.id, risk: "high",
    tool: "update_app_settings", summary: expect.stringContaining('"thresholdGiB":2.75') });
  expect(await f.call("update_app_settings", update, f.owner(2))).toMatchObject({ ok: true, data: { replayed: true } });
  expect(publish).toHaveBeenCalledTimes(1); expect(f.approve).toHaveBeenCalledTimes(2);
  const changed = f.store.findSetting("service", "orchestrator", "settings.database_warning")!.revision;
  expect(await f.call("reset_app_settings", { section, expectedRevision: String(changed) }, f.owner(3))).toMatchObject({
    ok: true, data: { value: defaults, overrides: {}, approved: true } });
  expect(publish).toHaveBeenCalledTimes(2);
  expect(await f.call("update_app_settings", update, f.owner(4))).toMatchObject({ errorCode: "PRECONDITION_FAILED" });
  expect(f.approve).toHaveBeenCalledTimes(3);
});

it("discovers the owner node's archive policy, previews counts privately and changes the live scan after independent approvals", async () => {
  const f = await settingsFixture();
  f.add("private-idle-title");
  f.start();
  f.activity.open(f.who.connection, [], ready);
  const section = "task-management", args = { section };
  expect(await f.call("list_app_settings", { query: "归档" })).toMatchObject({
    ok: true, data: { sections: [{ section, requiresOwnerApproval: true, scope: "local_node" }] }
  });
  expect(await f.call("get_capabilities", { scope: "control", capabilityId: "tasks.auto-archive" })).toMatchObject({
    ok: true, data: { control: { availability: "available", settingsSchema: {
      server: "joko_session_helper", tool: "call_tool", args: { name: "get_app_settings", args }
    } } }
  });
  const read = await f.call("get_app_settings", args);
  expect(read).toMatchObject({ ok: true, data: { revision: "0", defaults: { enabled: true, days: 7 }, overrides: {},
    patchSchema: { properties: { days: { minimum: 1, maximum: 365 } } }, preview: { candidateCount: 1, protectionReady: true } } });
  expect(JSON.stringify(read)).not.toContain("private-idle-title");
  for (const patch of [{ days: 0 }, { days: 366 }, { enabled: "yes" }, { enabled: true, apiKey: "private" }, {}]) {
    expect(await f.call("update_app_settings", { section, expectedRevision: "0", patch })).toMatchObject({ errorCode: "INVALID_ARGS" });
  }
  expect(await f.call("get_app_settings", { section: "appearance" })).toMatchObject({ errorCode: "HOST_NOT_READY" });
  expect(await f.call("get_app_settings", { section: "appearance.private" })).toMatchObject({ errorCode: "INVALID_ARGS" });
  expect(f.approve).not.toHaveBeenCalled();
  const update = { section, expectedRevision: "0", patch: { enabled: false } };
  f.approve.mockResolvedValueOnce(false);
  for (let i = 0; i < 2; i++) expect(await f.call("update_app_settings", update, f.owner(1))).toMatchObject({ errorCode: "PERMISSION_DENIED" });
  expect(f.approve).toHaveBeenCalledTimes(1);
  expect(f.archive.state()).toMatchObject({ revision: 0n, settings: { enabled: true } });
  const saved = await f.call("update_app_settings", update, f.owner(2));
  const changed = f.archive.state().revision;
  expect(changed).toBeGreaterThan(0n);
  for (const replayed of [false, true]) expect(replayed ? await f.call("update_app_settings", update, f.owner(2)) : saved).toMatchObject({
    ok: true, data: { approved: true, revision: String(changed), value: { enabled: false, days: 7 }, replayed }
  });
  expect(f.approve).toHaveBeenCalledTimes(2);
  expect(f.approve.mock.calls[1]![0]).toMatchObject({ queueId: "queue", connectionId: f.who.connection.id, risk: "high",
    tool: "update_app_settings", summary: expect.stringContaining('Proposed {"enabled":false,"days":7}') });
  await f.tick(90_000);
  expect(f.archived("private-idle-title")).toBe(false);
  expect(await f.call("reset_app_settings", { section, expectedRevision: String(changed) }, f.owner(3))).toMatchObject({
    ok: true, data: { approved: true, revision: String(f.archive.state().revision), overrides: {}, value: { enabled: true, days: 7 } }
  });
  expect(f.archive.state().revision).toBeGreaterThan(changed);
  expect(f.approve).toHaveBeenCalledTimes(3);
  await f.tick(30_000);
  expect(f.archived("private-idle-title")).toBe(true);
});

it("keeps settings bound to the original native owner, exact request, plan, approval lifetime and reviewed revision", async () => {
  const f = await settingsFixture();
  const section = "goal-defaults", expectedRevision = String(f.governance.goalSnapshot().revision);
  const update = { section, expectedRevision, patch: { maximumTurns: 40 } };
  const { assertNativeRoot, localProductScope, inputQueueItem, sessionId, targetId, generation, assertCurrent } = f.owner(1);
  const base = { sessionId, targetId, generation, assertCurrent };
  expect(await f.call("get_app_settings", { section }, { ...base, localProductScope, inputQueueItem })).toMatchObject({ errorCode: "ROOT_REQUIRED" });
  for (const context of [{ ...base, assertNativeRoot, localProductScope }, { ...base, assertNativeRoot, inputQueueItem },
    { ...base, assertNativeRoot, inputQueueItem, localProductScope }]) {
    expect(await f.call("update_app_settings", update, context)).toMatchObject({ errorCode: "PERMISSION_DENIED" });
  }
  f.capture.mockReturnValue({ connection: f.who.connection, assertCurrent: f.assertCurrent, planMode: true });
  expect(await f.call("get_app_settings", { section })).toMatchObject({ ok: true, data: { canUpdate: false, canReset: false } });
  expect(await f.call("update_app_settings", update, f.owner(1))).toMatchObject({ errorCode: "PERMISSION_DENIED" });
  f.capture.mockReturnValue({ connection: f.who.connection, assertCurrent: f.assertCurrent });
  expect(f.approve).not.toHaveBeenCalled();
  f.approve.mockImplementationOnce(async () => {
    f.assertCurrent.mockImplementationOnce(() => { throw new Error("retired owner"); });
    return true;
  });
  expect(await f.call("update_app_settings", update, f.owner(2))).toMatchObject({ errorCode: "PERMISSION_DENIED" });
  expect(f.governance.goalSnapshot().value.maximumTurns).toBeNull();
  f.approve.mockImplementationOnce(async () => {
    f.governance.updateGoal({ maximumTurns: 30 });
    return true;
  });
  expect(await f.call("update_app_settings", update, f.owner(3))).toMatchObject({ errorCode: "PRECONDITION_FAILED" });
  expect(await f.call("update_app_settings", update, f.owner(4))).toMatchObject({ errorCode: "PRECONDITION_FAILED" });
  expect(f.governance.goalSnapshot().value.maximumTurns).toBe(30);
  expect(f.approve).toHaveBeenCalledTimes(2);
  const current = { ...update, expectedRevision: String(f.governance.goalSnapshot().revision) };
  f.approve.mockImplementationOnce(async () => {
    expect(await f.call("update_app_settings", current, f.owner(5))).toMatchObject({ errorCode: "REQUEST_PENDING" });
    return true;
  });
  expect(await f.call("update_app_settings", current, f.owner(5))).toMatchObject({ ok: true, data: { overrides: { maximumTurns: 40 } } });
  expect(await f.call("update_app_settings", { ...current, patch: { maximumTurns: 41 } }, f.owner(5))).toMatchObject({ ok: false });
  expect(f.governance.goalSnapshot().value.maximumTurns).toBe(40);
  expect(f.approve).toHaveBeenCalledTimes(3);
});

it("writes Git and command policy through the runtime repository and applies a process priority only once per receipt", async () => {
  const f = await settingsFixture();
  const update = { section: "agent-resources", expectedRevision: String(f.governance.agentResourceSnapshot().revision),
    patch: { processPriority: "low", capToolchainThreads: true, maxDelegationDepth: 0 } };
  for (const replayed of [false, true]) expect(await f.call("update_app_settings", update, f.owner(1))).toMatchObject({
    ok: true, data: { replayed, overrides: update.patch }
  });
  expect(f.applyPriority).toHaveBeenCalledExactlyOnceWith("low", expect.any(Function));
  expect(f.governance.agentResource()).toMatchObject(update.patch);
  const section = "agent-resources", expectedRevision = String(f.governance.agentResourceSnapshot().revision);
  expect(await f.call("get_app_settings", { section })).toMatchObject({ ok: true, data: {
    revision: expectedRevision, overrides: update.patch, value: { maxDelegationDepth: 0 }
  } });
  for (const maxDelegationDepth of [-1, 0.5, 17]) {
    expect(await f.call("update_app_settings", { section, expectedRevision, patch: { maxDelegationDepth } }, f.owner(3)))
      .toMatchObject({ ok: false });
  }
  expect(await f.call("update_app_settings", { section: "git-safety", expectedRevision: String(f.governance.gitSafetySnapshot().revision),
    patch: { mode: "all-projects" } }, f.owner(2))).toMatchObject({ ok: true, data: { value: { mode: "all-projects" } } });
  expect(f.governance.gitSafety().mode).toBe("all-projects");
  expect(f.approve).toHaveBeenCalledTimes(2);
});

it("keeps the worker permission override out of capacity reads, edits and resets and scopes Claude compaction separately", async () => {
  const f = await settingsFixture();
  const { governance, owner, call, approve } = f;
  const original = governance.updateCollaboration({ workerHardLimit: 10, defaultWorkerPermissionMode: "ask" });
  const section = "collaboration", expectedRevision = String(original.revision);
  const capacity = await call("get_app_settings", { section });
  expect(capacity).toMatchObject({ ok: true, data: { revision: expectedRevision, overrides: { workerHardLimit: 10 } } });
  expect(JSON.stringify(capacity)).not.toContain("defaultWorkerPermissionMode");
  for (const patch of [{ defaultWorkerPermissionMode: "bypassPermissions" }, { workerSoftLimit: 11 },
    { workerHardLimit: 4 }, { workerIdleReleaseMinutes: 121 }]) {
    expect(await call("update_app_settings", { section, expectedRevision, patch })).toMatchObject({ errorCode: "INVALID_ARGS" });
  }
  expect(approve).not.toHaveBeenCalled();
  const patch = { workerSoftLimit: 6, workerIdleReleaseMinutes: 7 };
  expect(await call("update_app_settings", { section, expectedRevision, patch }, owner(1))).toMatchObject({
    ok: true, data: { value: { ...patch, workerHardLimit: 10 } }
  });
  expect(governance.collaboration()).toMatchObject({ ...patch, workerHardLimit: 10, defaultWorkerPermissionMode: "ask" });
  const reset = await call("reset_app_settings", { section, expectedRevision: String(governance.collaborationSnapshot().revision) }, owner(2));
  expect(reset).toMatchObject({ ok: true, data: { value: { workerSoftLimit: 5, workerHardLimit: 8, workerIdleReleaseMinutes: 0 } } });
  expect(JSON.stringify(reset)).not.toContain("defaultWorkerPermissionMode");
  expect(governance.collaborationSnapshot().overrides).toEqual({ defaultWorkerPermissionMode: "ask" });
  const claude = () => ({ section: "claudeCompaction", expectedRevision: String(governance.compactionSnapshot().revision) });
  expect(await call("update_app_settings", { ...claude(), patch: { claudeCodeAutoCompactPct: 96 } })).toMatchObject({ errorCode: "INVALID_ARGS" });
  const threshold = { claudeCodeAutoCompactPct: 85 };
  expect(await call("update_app_settings", { ...claude(), patch: threshold }, owner(3))).toMatchObject({
    ok: true, data: { value: threshold, overrides: threshold }
  });
  expect(await call("reset_app_settings", claude(), owner(4))).toMatchObject({ ok: true, data: { value: { claudeCodeAutoCompactPct: 90 } } });
  expect(governance.compactionSnapshot().overrides).toEqual({});
  expect(approve).toHaveBeenCalledTimes(4);
});

it("fences Pi compaction on the original instance and blocks a changed then reset setting during approval", async () => {
  const refreshPiGeneration = vi.fn(async () => {}), applyToActiveSessions = vi.fn(async () => []);
  const backendId = "pi", section = "piCompaction", defaultThreshold = 88;
  let present = false, current = true;
  const f = await settingsFixture(() => present ? {
    host: { applyToActiveSessions }, backendId, defaultThreshold, refreshPiGeneration, isCurrent: () => current
  } : undefined);
  const status = () => f.call("get_capabilities", { scope: "control", capabilityId: "runtimes.pi-compaction" });
  const read = () => readPiCompaction(f.store, backendId, defaultThreshold);
  const save = (pct?: number) => commitPiSettings(f.store, create(PiSettingsPatchSchema, {
    backendId, autoCompactionThresholdPercent: pct, resetAutoCompactionThresholdPercent: pct === undefined
  }));
  expect(await status()).toMatchObject({ ok: true, data: { control: { availability: "unavailable_in_context", operations: [] } } });
  expect(await f.call("get_app_settings", { section })).toMatchObject({ errorCode: "HOST_NOT_READY" });
  present = true;
  expect(await status()).toMatchObject({ ok: true, data: { control: { availability: "available", settingsSchema: {
    args: { name: "get_app_settings", args: { section } }
  } } } });
  expect(await f.call("get_app_settings", { section })).toMatchObject({ ok: true, data: {
    value: { piAutoCompactPct: 88 }, defaults: { piAutoCompactPct: 88 }, revision: "0", overrides: {}
  } });
  for (const patch of [{ piAutoCompactPct: 49 }, { piAutoCompactPct: 96 }, { piAutoCompactPct: 70, autoRetry: true }, { backendId }]) {
    expect(await f.call("update_app_settings", { section, expectedRevision: "0", patch })).toMatchObject({ errorCode: "INVALID_ARGS" });
  }
  expect(f.approve).not.toHaveBeenCalled();
  const update = () => ({ section, expectedRevision: read().revision, patch: { piAutoCompactPct: 70 } });
  f.approve.mockImplementationOnce(async () => { save(69); save(); return true; });
  expect(await f.call("update_app_settings", update(), f.owner(1))).toMatchObject({ errorCode: "PRECONDITION_FAILED" });
  expect(read().revision).not.toBe("0");
  expect(read().value.piAutoCompactPct).toBe(88);
  f.approve.mockImplementationOnce(async () => { current = false; return true; });
  expect(await f.call("update_app_settings", update(), f.owner(2))).toMatchObject({ errorCode: "PRECONDITION_FAILED" });
  expect(refreshPiGeneration).not.toHaveBeenCalled();
  current = true;
  const request = update();
  refreshPiGeneration.mockRejectedValueOnce(new Error("private diagnostic"));
  const saved = await f.call("update_app_settings", request, f.owner(3));
  expect(saved).toMatchObject({ ok: true, data: { approved: true, value: request.patch, overrides: request.patch,
    liveProjection: "partial", replayed: false } });
  expect(JSON.stringify(saved)).not.toContain("private diagnostic");
  expect(await f.call("update_app_settings", request, f.owner(3))).toMatchObject({ ok: true, data: { replayed: true } });
  expect(refreshPiGeneration).toHaveBeenCalledOnce();
  expect(applyToActiveSessions).toHaveBeenCalledOnce();
  expect(await f.call("reset_app_settings", { section, expectedRevision: read().revision }, f.owner(4))).toMatchObject({
    ok: true, data: { value: { piAutoCompactPct: 88 }, liveProjection: "applied", overrides: {} }
  });
  expect(BigInt(read().revision)).toBeGreaterThan(BigInt(request.expectedRevision));
});

it("waits for all viewing owners and their private drafts, then archives only eligible ordinary tasks", async () => {
  const f = await fixture();
  for (const id of ["idle", "open", "local", "paired", "terminal", "busy", "shared", "goal"]) f.add(id);
  f.add("pinned", 9, true); f.add("recent", 6);
  f.store.createRun({ id: "busy-run", sessionId: "busy", state: "running", source: "user", createdAt: f.now() - DAY * 8 });
  f.store.createCollaborationGoal({ leadSessionId: "goal", expectedSessionGeneration: 1, title: "Check", objective: "Check project" });
  new TaskShareStore(f.store).create({ shareId: "share", sessionId: "shared", invitationSha256Hex: "3".repeat(64) });
  f.store.writeComposerDraft("paired", 0n, f.who.connection.deviceId, new Uint8Array([1]));
  const before = f.store.health().globalCursor;
  f.start();
  expect(await f.archive.preview(7, () => {})).toMatchObject({ protectionReady: false, candidateCount: 0 });
  const legacy = f.activity.open(f.who.connection, []);
  f.activity.open(f.who.connection, ["open"], { ready: true, draftSessionIds: ["local"] });
  await f.tick(90_000);
  expect(f.archive.state().lastCheckAtMs).toBeUndefined();
  expect(f.archived("idle")).toBe(false);
  legacy();
  expect(await f.archive.preview(7, () => {})).toMatchObject({ protectionReady: true, candidateCount: 1, keptCount: 9 });
  expect(await f.archive.preview(14, () => {})).toMatchObject({ protectionReady: true, candidateCount: 0, keptCount: 10 });
  await f.tick(29_999);
  expect(f.store.health().globalCursor).toBe(before);
  await f.tick(1);
  expect(f.archived("idle")).toBe(true);
  for (const id of ["open", "local", "paired", "terminal", "busy", "shared", "goal", "pinned", "recent"]) expect(f.archived(id), id).toBe(false);
  expect(f.archive.state()).toMatchObject({ settings: { enabled: true, days: 7 }, notice: { count: 1, remainingMs: 60_000 } });
  expect(f.store.findPendingSessionLifecycleCleanup("idle")).toBeUndefined();
});

it("keeps live snoozes through idle archive but honors the exact deadline, manual wake and accepted input", async () => {
  const f = await fixture();
  for (const id of ["indefinite", "future", "deadline", "expired", "woken", "sent", "late"]) f.add(id);
  const now = f.now();
  f.store.setSessionSnooze("indefinite", "indefinitely", now);
  f.store.setSessionSnooze("future", now + DAY, now);
  f.store.setSessionSnooze("deadline", now + 30_000, now);
  f.store.setSessionSnooze("expired", now - 1, now - 100);
  f.store.setSessionSnooze("woken", "indefinitely", now);
  f.store.setSessionSnooze("woken", "wake", now);
  f.store.setSessionSnooze("sent", "indefinitely", now - 100);
  f.store.wakeSessionAfterAcceptedInput("sent", now);
  f.store.wakeSessionAfterAcceptedInput("indefinite", now);
  const close = f.host.closeIfActive.bind(f.host);
  vi.spyOn(f.host, "closeIfActive").mockImplementation(async id => {
    await close(id);
    if (id === "late") f.store.setSessionSnooze(id, "indefinitely", f.now());
  });
  f.start(); f.activity.open(f.who.connection, [], ready);
  expect(await f.archive.preview(7, () => {})).toMatchObject({ candidateCount: 4, keptCount: 3 });
  await f.tick(29_999);
  expect(await f.archive.preview(7, () => {})).toMatchObject({ candidateCount: 4 });
  await f.tick(1);
  for (const id of ["deadline", "expired", "woken", "sent"]) expect(f.archived(id), id).toBe(true);
  for (const id of ["indefinite", "future", "late"]) expect(f.archived(id), id).toBe(false);
  expect(f.store.findPendingSessionLifecycleCleanup("late")).toBeUndefined();
  expect(f.archive.state().notice?.count).toBe(4);
});

it("checks again after native close and leaves no archive intent after a draft, new view or replacement", async () => {
  const f = await fixture();
  f.add("late-draft"); f.add("late-open"); f.add("late-title");
  const original = f.host.closeIfActive.bind(f.host);
  const close = vi.spyOn(f.host, "closeIfActive").mockImplementation(async id => {
    await original(id);
    if (id === "late-draft") f.store.writeComposerDraft(id, 0n, f.who.connection.deviceId, new Uint8Array([1]));
    if (id === "late-open") f.activity.open(f.who.connection, [id], ready);
    if (id === "late-title") f.store.updateSession(id, { title: "New title" });
  });
  f.start(); f.activity.open(f.who.connection, [], ready);
  await f.tick(30_000);
  expect(close).toHaveBeenCalledTimes(3);
  expect(f.archive.state().notice).toBeUndefined();
  for (const id of ["late-draft", "late-open", "late-title"]) {
    expect(f.archived(id)).toBe(false);
    expect(f.store.findPendingSessionLifecycleCleanup(id)).toBeUndefined();
  }
  expect(f.store.getSession("late-title").descriptor.title).toBe("New title");
});

it("undoes only unchanged archive stamps, replays a receipt once and forgets expired batches", async () => {
  const f = await fixture();
  f.add("first"); f.add("second"); f.add("later", 3);
  f.start(); f.activity.open(f.who.connection, [], ready);
  await f.tick(30_000);
  const notice = f.archive.state().notice!;
  expect(notice.count).toBe(2);
  const archivedAt = f.store.getSession("first").descriptor.updatedAt;
  f.store.updateSession("second", { archived: false, preserveActivityOnRestore: true });
  f.store.updateSession("second", { archived: true });
  await f.tick(59_999);
  expect(f.undo(notice.batchId, "undo-one").restored).toBe(1);
  expect(f.store.taskArchiveGuard("first").restoredAt).toBe(f.now());
  expect(f.store.getSession("first").descriptor.updatedAt).toBe(archivedAt);
  expect(f.archived("second")).toBe(true);
  const after = f.store.health().globalCursor;
  expect(f.undo(notice.batchId, "undo-one").restored).toBe(1);
  expect(f.store.health().globalCursor).toBe(after);
  expect(f.undo(notice.batchId, "undo-twice").restored).toBe(0);
  const unready = f.activity.open(f.who.connection, [], { ...ready, ready: false });
  f.change(2); await f.tick(60_000);
  expect(f.archived("later")).toBe(false);
  unready(); await f.tick(30_000);
  const expired = f.archive.state().notice!;
  expect(expired.count).toBe(1); expect(f.archived("later")).toBe(true);
  await f.tick(60_000);
  expect(f.archive.state().notice).toBeUndefined();
  expect(f.undo(expired.batchId, "late").restored).toBe(0);
  expect(f.archived("later")).toBe(true);
  await f.tick(DAY); expect(f.archived("first")).toBe(false);
  await f.tick(DAY); expect(f.archived("first")).toBe(true);
});

it("uses the partner limit only for a proven first handoff and restarts the full period on restoration", async () => {
  const f = await fixture();
  f.add("sender", 0);
  const createHandoff = async (operationId: string) => {
    const { value: { sessionId } } = await f.host.createServiceSession({ operationId, serviceKind: "session_handoff", targetId: "target",
      title: operationId, permissionMode: "ask", planMode: false, fastMode: false });
    const admission = f.host.enqueueServiceInput({ sessionId, source: "system", operationId: operationId + "-send", originSessionId: "sender",
      taskMessageOrigin: { senderSessionId: "sender", senderPartnerId: "partner", senderPartnerName: "Partner" },
      prompt: { text: "Check the plan", disposition: "prompt", images: [], files: [], mentions: [] } });
    await vi.waitFor(() => expect(f.store.getQueueItem(admission.value.queueItemId).state).toBe("completed"), { timeout: 5000 });
    return sessionId;
  };
  const bot = await createHandoff("partner-task");
  const adopted = await createHandoff("user-task");
  const direct = f.host.enqueueInput({ sessionId: adopted, connection: f.who.connection, operationId: "takeover",
    prompt: { text: "Continue", disposition: "prompt", images: [], files: [], mentions: [] } });
  await vi.waitFor(() => expect(f.store.getQueueItem(direct.value.queueItemId).state).toBe("completed"), { timeout: 5000 });
  expect(f.store.taskArchiveGuard(bot).partnerId).toBe("partner");
  expect(f.store.taskArchiveGuard(adopted).partnerId).toBeUndefined();
  f.time.now += 3 * DAY;
  f.start(); f.activity.open(f.who.connection, [], ready);
  await f.tick(30_000);
  expect(f.archived(bot)).toBe(true); expect(f.archived(adopted)).toBe(false);
  expect(f.undo(f.archive.state().notice!.batchId, "bring-back").restored).toBe(1);
  await f.tick(3 * DAY);
  expect(f.archived(bot)).toBe(false);
  expect(await f.archive.preview(7, () => {})).toMatchObject({ candidateCount: 0 });
  await f.tick(4 * DAY);
  expect(f.archived(bot)).toBe(true);
}, 20_000);

it("enforces owner credentials, generation, bounds and compare-and-set on the v1 stream and control service", async () => {
  const f = await fixture();
  f.add("old");
  const stream = f.api.watchTaskActivity({ viewedSessionIds: [], archiveProtection: ready }, f.options)[Symbol.asyncIterator]();
  const initial = (await stream.next()).value!.state!;
  const generation = initial.generation;
  expect(initial.taskArchive).toMatchObject({ revision: 0n, settings: { enabled: true, days: 7 } });
  const update = { generation, requestId: "archive-policy", expectedRevision: 0n, action: { case: "update" as const, value: { enabled: false, days: 34 } } };
  await expect(f.api.controlTaskArchive(update)).rejects.toMatchObject({ code: Code.Unauthenticated });
  await expect(f.api.controlTaskArchive({ ...update, generation: generation + 1n }, f.options)).rejects.toMatchObject({ code: Code.Aborted });
  for (const days of [0, 366]) {
    await expect(f.api.getTaskArchivePreview({ generation, days }, f.options)).rejects.toMatchObject({ code: Code.InvalidArgument });
    await expect(f.api.controlTaskArchive({ ...update, action: { case: "update", value: { enabled: true, days } } }, f.options))
      .rejects.toMatchObject({ code: Code.InvalidArgument });
  }
  expect(await f.api.getTaskArchivePreview({ generation, days: 7 }, f.options)).toMatchObject({ candidateCount: 1, keptCount: 0 });
  const saved = await f.api.controlTaskArchive(update, f.options);
  const revision = saved.state!.revision;
  expect(revision).toBeGreaterThan(0n);
  expect(saved.state?.settings).toMatchObject({ enabled: false, days: 34 });
  expect((await stream.next()).value!.state!.taskArchive).toMatchObject({ revision, settings: { enabled: false, days: 34 } });
  expect(f.store.findSetting("service", "task-management", "idle-archive")?.value).toEqual({ enabled: false, days: 34 });
  expect((await f.api.controlTaskArchive(update, f.options)).state?.revision).toBe(revision);
  await expect(f.api.controlTaskArchive({ ...update, requestId: "stale" }, f.options)).rejects.toMatchObject({ code: Code.Aborted });
  const reset = await f.api.controlTaskArchive({ generation, expectedRevision: revision, requestId: "reset",
    action: { case: "reset", value: true } }, f.options);
  expect(reset.state!.revision).toBeGreaterThan(revision);
  expect(reset.state?.settings).toMatchObject({ enabled: true, days: 7 });
  expect((await stream.next()).value!.state!.taskArchive?.revision).toBe(reset.state!.revision);
  f.controller.abort();
  await stream.return?.();
});

it("receives per-task safe skips via the real nested archive tool and never leaks skipped titles or drafts", async () => {
  const f = await fixture();
  for (const id of ["caller", "new", "old", "waiting", "busy", "drafted", "viewed", "previous", "deleted", "error", "adopted"]) f.add(id, 0);
  f.add("pinned", 50, true);
  const helper = new SessionHelperToolBridgeProvider({ store: f.store, host: () => f.host, taskArchive: () => f.archive, now: f.now });
  const call = (session_ids: string[], only_if_safe: unknown = true, name = "archive_sessions") =>
    helper.callTool("call_tool", { name, args: { session_ids, only_if_safe } }, undefined, { sessionId: "caller", targetId: "target", generation: 1 });
  f.store.updateSession("previous", { archived: true });
  f.store.updateSession("deleted", { archived: true, deletedAt: f.now() });
  f.store.updateSession("drafted", { title: "Do not disclose this private title" });
  f.store.writeComposerDraft("drafted", 0n, f.who.connection.deviceId, new Uint8Array([1]));
  f.store.createRun({ id: "busy-run", sessionId: "busy", state: "running", source: "user", createdAt: f.now() });
  f.store.createRun({ id: "queued-run", sessionId: "waiting", state: "queued", source: "user", createdAt: f.now() });
  const event = { targetId: "target", generation: 1, backendId: f.store.getSession("caller").descriptor.backendId,
    emittedAt: f.now(), traceId: "archive-test" };
  f.store.appendEvent({ ...event, sessionId: "error", id: "error-event",
    payload: { type: "error", terminal: true, error: { code: "FAILED", message: "Failed", phase: "stream", retryable: true,
      stateMayHaveChanged: false, recovery: "Retry" } } });
  f.store.appendEvent({ ...event, sessionId: "adopted", id: "handoff",
    payload: { type: "message_complete", role: "user", blocks: [{ kind: "text", text: "Delegated task" }],
      taskMessageOrigin: { senderSessionId: "caller" } } });
  expect(f.store.safeTaskArchiveHistory("adopted").userEngaged).toBe(false);
  f.store.appendEvent({ ...event, sessionId: "adopted", id: "takeover",
    payload: { type: "message_complete", role: "user", blocks: [{ kind: "text", text: "Direct correction" }] } });
  expect(f.store.safeTaskArchiveHistory("adopted").userEngaged).toBe(true);
  expect((await call(["new"])).structuredContent?.["data"]).toMatchObject({ count: 0, skipped: [{ session_id: "new", reason: "unknown" }] });
  f.activity.open(f.who.connection, ["viewed"], ready);
  for (const invalid of [["new", "local::caller"], ["new", "local::new"], ["new", "device::other"], ["local::device::new"]]) {
    expect((await call(invalid)).structuredContent).toMatchObject({ errorCode: "INVALID_ARGS" });
  }
  expect((await call(["new"], "true")).structuredContent).toMatchObject({ errorCode: "INVALID_ARGS" });
  expect((await call(["new"], true, "unarchive_sessions")).structuredContent).toMatchObject({ errorCode: "INVALID_ARGS" });
  expect((await call(["new", "busy"], false)).structuredContent).toMatchObject({ errorCode: "PRECONDITION_FAILED" });
  expect(f.archived("new")).toBe(false);
  // An explicit safe archive checks pending work, independently of the inbox reminder.
  f.add("reminder");
  f.store.setSessionSnooze("reminder", "indefinitely", f.now());
  f.store.setSessionSnooze("waiting", f.now() + DAY, f.now());
  expect((await call(["reminder", "waiting"])).structuredContent?.["data"]).toMatchObject({
    count: 1, changed: [{ session_id: "reminder", status: "archived" }], skipped: [{ session_id: "waiting", reason: "pending" }]
  });
  expect(f.archived("reminder")).toBe(true);
  const reasons = { missing: "not_found", pinned: "pinned", viewed: "viewed", waiting: "pending", busy: "running", drafted: "draft",
    previous: "already_archived", deleted: "deleted", error: "error", adopted: "user_engaged" };
  const result = await call(["local::new", ...Object.keys(reasons), "old"]);
  expect(result.isError).toBe(false);
  expect(result.structuredContent?.["data"]).toMatchObject({ count: 2, status: "archived",
    changed: [{ session_id: "new", status: "archived" }, { session_id: "old", status: "archived" }],
    skipped: Object.entries(reasons).map(([session_id, reason]) => ({ session_id, reason })) });
  expect(JSON.stringify(result)).not.toContain("private title");
  expect(f.archived("new")).toBe(true); expect(f.archived("old")).toBe(true);
  for (const id of ["pinned", "viewed", "waiting", "busy", "drafted", "error", "adopted"]) expect(f.archived(id), id).toBe(false);
  expect(f.archive.state().notice).toBeUndefined();
  f.store.appendEvent({ ...event, sessionId: "error", id: "next-answer",
    payload: { type: "message_complete", role: "assistant", blocks: [{ kind: "text", text: "Recovered" }] } });
  expect((await call(["error"])).structuredContent?.["data"]).toMatchObject({ count: 1, skipped: [] });
});

it("revalidates every prepared task and the original caller before committing a safe batch", async () => {
  const f = await fixture();
  for (const id of ["caller", "left", "right"]) f.add(id, 0);
  f.activity.open(f.who.connection, [], ready);
  const helper = new SessionHelperToolBridgeProvider({ store: f.store, host: () => f.host, taskArchive: () => f.archive });
  const call = () => helper.callTool("call_tool", { name: "archive_sessions", args: { session_ids: ["left", "right"], only_if_safe: true } },
    undefined, { sessionId: "caller", targetId: "target", generation: 1 });
  const original = f.host.closeIfActive.bind(f.host);
  let replace = true;
  vi.spyOn(f.host, "closeIfActive").mockImplementation(async id => {
    await original(id);
    if (id !== "right") return;
    if (replace) f.store.updateSession("caller", { archived: true });
    else f.activity.open(f.who.connection, ["left"], ready);
  });
  expect((await call()).structuredContent).toMatchObject({ errorCode: "STALE_SCOPE" });
  expect(f.archived("left")).toBe(false); expect(f.archived("right")).toBe(false);
  expect(f.store.findPendingSessionLifecycleCleanup("left")).toBeUndefined();
  f.store.updateSession("caller", { archived: false }); replace = false;
  expect((await call()).structuredContent?.["data"]).toMatchObject({
    count: 1, changed: [{ session_id: "right" }], skipped: [{ session_id: "left", reason: "viewed" }]
  });
  expect(f.archived("left")).toBe(false); expect(f.archived("right")).toBe(true);
});

it("closes idle runtimes before a single archive commit and rolls back a changed second target", async () => {
  const f = await fixture();
  for (const id of ["caller", "one", "two"]) f.add(id, 0);
  const helper = new SessionHelperToolBridgeProvider({ store: f.store, host: () => f.host });
  const call = (session_ids: unknown, name = "archive_sessions", extra = {}) => helper.callTool("call_tool", {
    name, args: { session_ids, ...extra }
  }, undefined, { sessionId: "caller", targetId: "target", generation: 1, localProductScope: true, assertCurrent: () => {} });
  const close = f.host.closeIfActive.bind(f.host);
  const closed = vi.spyOn(f.host, "closeIfActive").mockImplementation(async id => {
    await close(id);
    if (id === "two") f.store.updateSession(id, { title: "replacement" });
  });
  for (const bad of [["local::one", "one"], ["peer::x", "peer::x"], ["one", "peer::x"], ["peer::one", "other::two"],
    ["peer::one", "peer::two::x"], ["one", ["two"]], ["peer::one", "peer::\u0002"], "one"]) {
    expect((await call(bad)).structuredContent).toMatchObject({ errorCode: "INVALID_ARGS" });
  }
  expect((await call(["peer::x"], "archive_sessions", { only_if_safe: true })).structuredContent).toMatchObject({ errorCode: "INVALID_ARGS" });
  expect(closed).not.toHaveBeenCalled();
  expect((await call(["one", "two"])).structuredContent).toMatchObject({ errorCode: "PRECONDITION_FAILED" });
  expect(closed.mock.calls.map(args => args[0])).toEqual(["one", "two"]);
  for (const id of ["one", "two"]) {
    expect(f.archived(id)).toBe(false);
    expect(f.store.findPendingSessionLifecycleCleanup(id)).toBeUndefined();
  }
  closed.mockRestore();
  expect((await call(["one", "local::two"])).structuredContent).toMatchObject({ ok: true, data: { count: 2, status: "archived" } });
  expect(f.archived("one") && f.archived("two")).toBe(true);
  const before = f.store.getSession("two").descriptor.updatedAt;
  f.time.now += 1000;
  expect((await call(["one", "two"], "unarchive_sessions")).structuredContent).toMatchObject({ ok: true, data: { count: 2, status: "active" } });
  expect(f.store.getSession("two").descriptor).toMatchObject({ archived: false, updatedAt: before, title: "replacement" });
  expect(f.store.listRuns({ sessionId: "one" })).toEqual([]);
});

it("rejects remote controls without an original owner input and refuses private targets at the receiving host", async () => {
  const f = await fixture();
  for (const id of ["caller", "shared", "private"]) f.add(id, 0);
  new TaskShareStore(f.store).create({ shareId: "active", sessionId: "shared", invitationSha256Hex: "3".repeat(64) });
  f.store.updateSession("private", { hidden: true, title: "unavailable title" });
  const capture = vi.fn(() => { throw new Error("should not capture"); });
  const helper = new SessionHelperToolBridgeProvider({ store: f.store, host: () => f.host, taskControl: capture });
  for (const name of ["archive_sessions", "unarchive_sessions", "complete_sessions"]) {
    for (const inputQueueItem of [undefined, { id: "absent", runId: "retired", attemptId: "attempt" }]) {
      expect((await helper.callTool("call_tool", { name, args: { session_ids: ["peer::target"] } }, undefined, {
        sessionId: "caller", targetId: "target", generation: 1, localProductScope: true, assertCurrent: () => {}, inputQueueItem
      })).structuredContent).toMatchObject({ errorCode: "PERMISSION_DENIED" });
    }
  }
  expect(capture).not.toHaveBeenCalled();
  for (const id of ["private", "shared"]) {
    for (const change of [{ case: "archived", value: true }, { case: "complete", value: true }] as const) {
      const result = await helper.executeRemoteTaskChange(id, change, () => {});
      expect(result.case).toBe("failure");
      expect(JSON.stringify(result)).not.toContain("unavailable title");
      expect(f.archived(id)).toBe(false);
    }
  }
});

it("keeps pin order and summary on a repeated pin and returns the committed prefix before an absent task", async () => {
  const f = await fixture();
  for (const id of ["caller", "one", "two"]) f.add(id, 0);
  const refreshPinnedSummary = vi.fn();
  const helper = new SessionHelperToolBridgeProvider({ store: f.store, host: () => f.host, refreshPinnedSummary, now: f.now });
  const call = (name: string, session_ids: string[]) => helper.callTool("call_tool", { name, args: { session_ids } }, undefined, {
    sessionId: "caller", targetId: "target", generation: 1, localProductScope: true, assertCurrent: () => {}
  });
  expect((await call("pin_sessions", ["local::caller", "one", "absent", "two"])).structuredContent).toMatchObject({
    errorCode: "NOT_FOUND", data: { partial: true, changed: [{ session_id: "caller", pinned: true }, { session_id: "one", pinned: true }],
      failed_session_id: "absent", remaining_session_ids: ["two"] }
  });
  expect(f.store.getSession("two").descriptor.pinned).toBe(false);
  expect(refreshPinnedSummary.mock.calls).toEqual([["caller"], ["one"]]);
  const original = f.store.updateGeneratedSessionSummary({ sessionId: "one", summary: "Current pin", sourceCursor: 1n,
    expectedRevision: f.store.getSession("one").revision });
  expect(original?.descriptor.summary).toBe("Current pin");
  f.time.now += 60_000;
  expect((await call("pin_sessions", ["one"])).structuredContent).toEqual({ ok: true, data: {
    count: 1, changed: [{ session_id: "one", pinned: true }]
  } });
  expect(f.store.getSession("one")).toEqual(original);
  expect((await call("unpin_sessions", ["one"])).structuredContent).toEqual({ ok: true, data: {
    count: 1, changed: [{ session_id: "one", pinned: false }]
  } });
  expect(f.store.getSession("one").descriptor.summary).toBeUndefined();
  expect(refreshPinnedSummary).toHaveBeenCalledTimes(2);
});

it("prechecks snooze batches, normalizes deadlines, and wakes pinned or active tasks without stopping them", async () => {
  const f = await fixture();
  for (const id of ["caller", "one", "two", "deleted"]) f.add(id, 0, id === "one");
  f.store.updateSession("deleted", { archived: true, deletedAt: f.now() });
  f.store.createRun({ id: "in-flight", sessionId: "caller", state: "running", source: "user", createdAt: f.now() });
  const helper = new SessionHelperToolBridgeProvider({ store: f.store, host: () => f.host, now: f.now });
  const call = (session_ids: string[], until: string) => helper.callTool("call_tool", {
    name: "snooze_sessions", args: { session_ids, until }
  }, undefined, { sessionId: "caller", targetId: "target", generation: 1, localProductScope: true, assertCurrent: () => {} });
  const iso = (ms: number) => new Date(ms).toISOString();
  for (const invalid of ["", "later", "forever", iso(f.now() + DAY).slice(0, -1), iso(f.now()), iso(f.now() + 366 * DAY + 1)]) {
    expect((await call(["one"], invalid)).structuredContent).toMatchObject({ errorCode: "INVALID_ARGS" });
  }
  for (const id of ["deleted", "missing", "local::one", "peer::two"]) {
    expect((await call(["one", id], "indefinite")).structuredContent).toMatchObject({ ok: false });
    expect(f.store.getSession("one").descriptor.snooze).toBeUndefined();
  }
  const at = f.now() + 366 * DAY;
  const zoned = iso(at + 8 * 3_600_000).replace(/Z$/u, "+08:00");
  expect((await call(["local::caller", "one"], zoned)).structuredContent).toMatchObject({
    ok: true, data: { count: 2, snoozed_until: iso(at), changed: [
      { session_id: "caller", snoozed_until: iso(at) }, { session_id: "one", snoozed_until: iso(at) }
    ] }
  });
  expect(f.store.getSession("one").descriptor).toMatchObject({ pinned: true, archived: false, snooze: { until: at } });
  expect(f.store.getRun("in-flight").descriptor.state).toBe("running");
  expect((await call(["one"], "indefinite")).structuredContent).toMatchObject({ ok: true, data: {
    snoozed_until: "indefinite", changed: [{ session_id: "one", snoozed_until: "indefinite" }]
  } });
  expect(f.store.getSession("one").descriptor.snooze?.until).toBeUndefined();
  expect(f.store.getSession("one").descriptor.snooze?.setAt).toBe(f.now());
  expect((await call(["one"], "cancel")).structuredContent).toMatchObject({ ok: true, data: { snoozed_until: null } });
  expect(f.store.getSession("one").descriptor.snooze).toBeUndefined();
  expect(f.store.getSession("caller").descriptor.snooze?.until).toBe(at);
  f.store.wakeSessionAfterAcceptedInput("caller", f.now() + 1);
  expect(f.store.getSession("caller").descriptor.snooze).toBeUndefined();
});

async function inboxFixture() {
  const f = await fixture();
  for (const id of ["caller", "one", "two", "three", "prior"]) f.add(id, 0);
  f.add("pinned", 1, true);
  f.store.updateSession("prior", { archived: true });
  const provider = new SessionHelperToolBridgeProvider({ store: f.store, host: () => f.host, now: f.now });
  const call = (session_ids: unknown, owner = true) => provider.callTool("call_tool", {
    name: "complete_sessions", args: { session_ids }
  }, undefined, { sessionId: "caller", targetId: "target", generation: 1, localProductScope: owner ? true : undefined,
    assertCurrent: () => f.store.authorizeConnection(f.who.connection.id, f.who.connection.authKeyDigest) });
  return { ...f, call };
}

it("completes tasks in order through the owner tool, preserving pinned reminders and archived identities", async () => {
  const f = await inboxFixture();
  const prior = f.store.getSession("prior");
  f.store.setSessionSnooze("pinned", "indefinitely", f.now() - 200);
  f.store.setSessionSnooze("one", "indefinitely", f.now() - 100);
  const response = await f.call({ item: [[" local :: pinned ", "one"], ["pinned", "prior", "one"]] });
  expect(response.structuredContent).toEqual({ ok: true, data: { count: 3, changed: [
    { session_id: "pinned", title: "pinned", working_dir: expect.any(String), mode: "handled", inbox_handled_at: new Date(f.now()).toISOString() },
    { session_id: "one", title: "one", working_dir: expect.any(String), mode: "archived" },
    { session_id: "prior", title: "prior", working_dir: expect.any(String), mode: "archived" }
  ] } });
  expect(f.archived("one")).toBe(true);
  expect(f.store.getSession("one").descriptor.snooze).toBeUndefined();
  expect(f.store.getSession("pinned").descriptor).toMatchObject({ archived: false, pinned: true });
  expect(f.store.getSession("pinned").descriptor.snooze).toBeUndefined();
  expect(f.store.findInboxHandling("pinned")?.handledAt).toBe(f.now());
  expect(f.store.getSession("prior")).toEqual(prior);
  expect(f.store.findPendingSessionLifecycleCleanup("one")).toBeUndefined();
  expect(f.store.listRuns({ sessionId: "one" })).toEqual([]);
});

it("checks all completion targets before touching a task, revealing no private titles", async () => {
  const f = await inboxFixture();
  f.add("hidden"); f.add("deleted"); f.add("shared");
  f.store.updateSession("hidden", { title: "private title", hidden: true });
  f.store.updateSession("deleted", { archived: true, deletedAt: f.now() });
  new TaskShareStore(f.store).create({ shareId: "active", sessionId: "shared", invitationSha256Hex: "3".repeat(64) });
  for (const invalid of [[], [""], ["a::"], ["::b"], ["one", "remote::two"], ["local::nested::two"],
    ["first::a", "second::b"], Array(51).fill("one"), { item: [null] }]) {
    expect((await f.call(invalid)).structuredContent).toMatchObject({ errorCode: "INVALID_ARGS" });
  }
  expect((await f.call("one", false)).structuredContent).toMatchObject({ errorCode: "PERMISSION_DENIED" });
  for (const id of ["missing", "hidden", "caller", "deleted", "shared"]) {
    const response = await f.call(["one", id, "three"]);
    expect(response.structuredContent).toMatchObject({ ok: false, errorCode: id === "missing" ? "NOT_FOUND" : "PRECONDITION_FAILED",
      data: { partial: false, changed: [], failed_session_id: id, remaining_session_ids: ["one", "three"] } });
    expect(JSON.stringify(response)).not.toContain("private title");
    expect(f.archived("one")).toBe(false); expect(f.archived("three")).toBe(false);
  }
});

it.each(["busy", "target changed", "later input"] as const)("returns only the committed prefix of a completion batch after %s", async reason => {
  const f = await inboxFixture();
  if (reason === "busy") f.store.createRun({ id: "busy", sessionId: "two", state: "running", source: "user", createdAt: f.now() });
  const close = f.host.closeIfActive.bind(f.host);
  vi.spyOn(f.host, "closeIfActive").mockImplementation(async id => {
    await close(id);
    if (reason === "target changed" && id === "two") f.store.updateSession("two", { pinned: true });
    if (reason === "later input" && id === "one") f.store.appendEvent({ sessionId: "two", targetId: "target",
      backendId: f.store.getSession("two").descriptor.backendId, generation: 1, traceId: "new-turn",
      payload: { type: "message_complete", role: "user", blocks: [{ kind: "text", text: "new owner request" }] } });
  });
  const response = await f.call(["pinned", "one", "two", "three"]);
  expect(response.structuredContent).toMatchObject({ ok: false, errorCode: "PRECONDITION_FAILED", data: {
    partial: true, changed: [{ session_id: "pinned", mode: "handled" }, { session_id: "one", mode: "archived" }],
    failed_session_id: "two", remaining_session_ids: ["three"]
  } });
  expect(f.archived("one")).toBe(true); expect(f.archived("two")).toBe(false); expect(f.archived("three")).toBe(false);
  expect(f.store.findInboxHandling("two")).toBeUndefined();
  expect(f.store.findPendingSessionLifecycleCleanup("two")).toBeUndefined();
  expect(f.store.findInboxHandling("pinned")).toBeDefined();
});

it("rejects completion after losing the original caller during native close", async () => {
  const f = await inboxFixture();
  const close = f.host.closeIfActive.bind(f.host);
  vi.spyOn(f.host, "closeIfActive").mockImplementation(async id => {
    await close(id); f.store.updateSession("caller", { archived: true });
  });
  expect((await f.call(["one", "pinned"])).structuredContent).toMatchObject({ errorCode: "STALE_SCOPE" });
  expect(f.archived("one")).toBe(false);
  expect(f.store.findInboxHandling("pinned")).toBeUndefined();
  expect(f.store.findPendingSessionLifecycleCleanup("one")).toBeUndefined();
});
