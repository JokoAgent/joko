import { randomUUID } from "node:crypto";
import { create as message, fromBinary, toBinary } from "@bufbuild/protobuf";
import type { DevicePeerAuthority, DevicePeerOwner } from "./device-peer-owner.js";
import { pairedProviderSettings, ProviderSettingsManager } from "./provider-settings-management.js";
import { withProviderGroupPeerPort } from "./provider-group-peer.js";
import { subscriptionFastAllowed } from "./provider-fast-policy.js";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { JokoError, type AdapterContext, type PromptInput } from "@joko/core";
import { FakeBackendAdapter, PI_LIKE_PROFILE } from "@joko/testkit";
import { OperationalStore, SessionRuntimeHandoffStore } from "@joko/store";
import { DEFAULT_COLLABORATION_SETTINGS } from "@joko/runtime-governance";
import { createCollaborationConnectService } from "./collaboration-connect-service.js";
import { CollaborationGoalManager } from "./collaboration-goal-manager.js";
import { CollaborationToolBridgeProvider } from "./collaboration-tool-provider.js";
import { OperationalArtifactRepository } from "./artifact-repository.js";
import { ArtifactStore } from "./artifact-store.js";
import { BackendInstanceRegistry } from "./backend-instance-registry.js";
import type { OrchestratorApplication } from "./application.js";
import { ConnectionManager, digestAuthKey } from "./connection-manager.js";
import { registerConnectServices } from "./connect-services.js";
import { modelRoutingEnabled, writeBackendModelAccess } from "./backend-model-access.js";
import { writeProviderFastPolicies } from "./provider-fast-policy.js";
import type { HostedAgentSources } from "./hosted-agent-sources.js";
import { ProviderGroupRuntime, providerGroupDefaultMember, type ProviderGroupRuntimeOptions } from "./provider-group-runtime.js";
import { SessionHost } from "./session-host.js";
import { providerCredentialHoldSettingKey, recordProviderCredentialHold } from "./provider-rate-limit.js";
import { ScheduleCoordinator } from "./schedule-coordinator.js";
import { defaultScheduleExtensionSnapshot, withScheduleExtensionSnapshot } from "./schedule-extensions.js";
import { ProviderGroupService } from "./provider-group-service.js";
import { ProviderGroupUnavailableError } from "./provider-group-failure-policy.js";
import { providerGroupQuota } from "./provider-group-quota.js";
import { Code, createClient, createRouterTransport } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import { createProviderGroupConnectService } from "./provider-group-connect-service.js";
import { isOfficialOpenAiKeyModel, localOpenAiPoolKey, type LocalOpenAiAccountIdentity } from "./local-openai-pool.js";
import { ProviderGroupRemoteRouter } from "./provider-group-remote.js";
import { toProtoModelDescriptor, toProtoQueueItem } from "./proto-mapper.js";
import { modelSourceFavoriteUnavailableReason, projectModelSource } from "./model-source-catalog.js";
import { localHelperModels } from "./session-helper-models.js";
import { SessionHelperToolBridgeProvider } from "./session-helper-tool-provider.js";
import { taskModelGroupDetached } from "./task-model-groups.js";
import { ModelFavoriteSettings } from "./model-favorite-settings.js";
import { taskProviderRoutes } from "./task-model-group-provider-routes.js";
import { configuredPublicProviderFamily } from "./public-provider-family.js";
import { mkdtemp } from "./test-paths.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanups.splice(0)) await close(); });
async function fixture(taskModels: boolean | "enforceModelAccess" | "groupFast" | "taskFast" | "permission" = false, openAiAccount?: (backend: string, provider: string, model: string) => LocalOpenAiAccountIdentity | undefined,
  extraBackendId?: string, readAccountUsage: ProviderGroupRuntimeOptions["readAccountUsage"] = async () => undefined,
  sessionRuntimeRecoveryDelayMs?: (attempt: number) => number, readPluginModel?: ProviderGroupRuntimeOptions["readPluginModel"]) {
  const root = await mkdtemp(join(tmpdir(), "joko-group-host-")), store = new OperationalStore(join(root, "store.db"));
  const artifacts = new ArtifactStore({ rootDirectory: join(root, "artifacts"), repository: new OperationalArtifactRepository(store), ingestRoots: [root] }); await artifacts.initialize();
  const fast = taskModels === "groupFast" || taskModels === "taskFast";
  const profile = { ...PI_LIKE_PROFILE, capabilities: PI_LIKE_PROFILE.capabilities.map(capability => capability.key === "permission.modes" ? { ...capability, options: ["ask", "auto", "bypassPermissions"] }
    : fast && capability.key === "model.fast_mode" ? { key: capability.key, supported: true } : capability),
    models: fast ? PI_LIKE_PROFILE.models.map(model => ({ ...model, supportsFastMode: true, supportsUltrafastMode: true })) : PI_LIKE_PROFILE.models };
  if (taskModels === "permission") profile.capabilities.push({ key: "permission.change", supported: true });
  const first = new FakeBackendAdapter({ ...profile, id: "group-first" }), second = new FakeBackendAdapter({ ...profile, id: "group-second" });
  const adapters = [first, second];
  if (extraBackendId !== undefined) adapters.push(new FakeBackendAdapter({ ...profile, id: extraBackendId }));
  if (taskModels === "groupFast") for (const adapter of adapters) {
    const describe = adapter.describe.bind(adapter);
    vi.spyOn(adapter, "describe").mockImplementation(async () => ({ ...await describe(), providers: [{ providerId: "test", displayName: "Original",
      accessKind: "subscription", accessProduct: "ChatGPT", api: "test", authenticationState: "authenticated", loginMethods: [],
      supportsLogin: false, supportsLogout: false, supportsRefresh: false, supportsModelRefresh: false }] }));
  }
  const registry = new BackendInstanceRegistry(store); await registry.provision(adapters.map((adapter, index) => ({
    instanceId: adapter.id, adapterKind: readPluginModel ? "plugin-acp" : taskModels && taskModels !== "groupFast" ? index === 0 ? "codex" : "pi" : "fake", displayName: adapter.id, create: () => adapter
  })));
  const host = new SessionHost(store, artifacts, registry.availableAdapters(), { backendDescriptors: registry.descriptors(), backendDescriptorsAlreadyPublished: true,
    ...(taskModels === "enforceModelAccess" ? { modelRoutingEnabled: (backendId: string, providerId: string, modelId: string) =>
      modelRoutingEnabled(store, backendId, providerId, modelId) } : {}),
    ...(sessionRuntimeRecoveryDelayMs === undefined ? {} : { sessionRuntimeRecoveryDelayMs }) }); await host.initialize();
  const sources = { groupCatalog: () => [], installGroupSwitch: () => {}, installGroupStore: () => {}, sourceKind: () => undefined } as unknown as HostedAgentSources;
  const groups = new ProviderGroupRuntime({ store, registry, sources, nodeId: "group-node", nodeName: () => "This node", ownerGeneration: () => "owner-1",
    now: () => Date.now(), ...(openAiAccount ? { openAiAccount } : {}), readPluginModel,
    taskModelEnabled: (backendId, providerId, modelId) => modelRoutingEnabled(store, backendId, providerId, modelId),
    sessions: host.providerGroupSessionPort(), readAccountUsage, activeTurns: (backend, provider) => host.activeProviderTurns(backend, provider), assertRemoteAllowed: () => {} }); host.installProviderGroupRuntime(groups);
  await host.registerTarget({ id: "target", backendId: first.id, displayName: "Workspace", workspaceRoot: root, managed: false, trusted: true });
  const connection = store.createConnection({ id: "controller", name: "Owner", authKeyDigest: "digest" });
  cleanups.push(async () => { await host.dispose(); await groups.close(); store.close(); await rm(root, { recursive: true, force: true }); });
  const key = { backendId: first.id, providerId: "test" }, members = groups.sources().filter(row => row.providerId === "test").map(providerGroupDefaultMember);
  const create = (id: string) => host.createSession({ operationId: id, connection, targetId: "target", title: "Grouped task", providerId: "test", modelId: "text", effort: "medium", permissionMode: "ask", planMode: false, fastMode: false });
  const send = (sessionId: string, id: string, text = id) => host.enqueueInput({ operationId: id, connection, sessionId, prompt: prompt(text) }).value;
  return { root, store, host, groups, registry, first, second, key, members, create, send, connection };
}
const prompt = (text: string): PromptInput => ({ text, images: [], files: [], mentions: [], disposition: "prompt" });

it("reviews helper Provider settings against the exact accounts, revision and peer method", async () => {
  const f = await fixture(false);
  const { groups, key } = f, [owner, sibling] = f.members;
  const signal = new AbortController().signal;
  const endpoint = groups.providerSettings.capture(key.backendId, key.providerId, signal, () => {});
  const operation = (key: string) => "helper-settings-" + key.repeat(64);
  const candidates = await endpoint({ case: "candidates", value: true }, "");
  expect(candidates.view).toMatchObject({ case: "candidates", value: { candidates: [
    { member: { key: owner!.key, displayName: "" } }, { member: { key: sibling!.key, displayName: "" } }
  ] } });
  const save = { case: "saveGroup" as const, value: message(contract.ProviderGroupChangeSchema, { add: [sibling!.key],
    strategy: contract.ProviderGroupStrategy.ORDERED, autoSwitch: false, order: [sibling!.key, owner!.key],
    update: [{ key: sibling!.key, paused: true, capacity: { case: "limit", value: 3 } }] }) };
  const proposed = await endpoint(save, operation("1"));
  expect(groups.service.snapshot(key).config).toBeUndefined();
  const request = message(contract.ProviderSettingsRequestSchema, { ...key, instanceGeneration: candidates.instanceGeneration,
    nodeId: candidates.nodeId, operationId: operation("1"), action: save, reviewId: proposed.reviewId });
  const serve = (req: contract.ProviderSettingsRequest, apply: boolean) => groups.providerSettings.serve(
    toBinary(contract.ProviderSettingsRequestSchema, req), apply, signal, () => {});
  await expect(serve(request, false)).rejects.toThrow();
  await expect(serve({ ...request, instanceGeneration: request.instanceGeneration + 1n }, true)).rejects.toThrow();
  await expect(serve({ ...request, action: { ...save, value: { ...save.value, autoSwitch: true } } }, true)).rejects.toThrow();
  expect(groups.service.snapshot(key).revision).toBe(0n);
  const applied = fromBinary(contract.ProviderSettingsResponseSchema, await serve(request, true));
  expect(applied.view).toMatchObject({ case: "group", value: { revision: 1n, config: { autoSwitch: false, members: [
    { key: sibling!.key, paused: true, capacity: 3 }, { key: owner!.key, paused: false }
  ] } } });
  await expect(serve(request, true)).rejects.toThrow();
  for (const patch of [{ add: ["unlisted"] }, { remove: [owner!.key] }, { order: [owner!.key, owner!.key] },
    { update: [{ key: sibling!.key, weight: 5 }] }, { allowFast: false }]) {
    await expect(endpoint({ case: "saveGroup", value: message(contract.ProviderGroupChangeSchema, patch) }, operation("2"))).rejects.toThrow();
  }
  const change = { case: "saveGroup" as const, value: message(contract.ProviderGroupChangeSchema, {
    update: [{ key: sibling!.key, paused: false, capacity: { case: "unlimited", value: true } }]
  }) };
  const review = await endpoint(change, operation("3"));
  const remove = { case: "deleteGroup" as const, value: true };
  const stale = await endpoint(remove, operation("4"));
  await endpoint(change, operation("3"), review.reviewId);
  expect(groups.service.snapshot(key).config!.members[0]).toMatchObject({ paused: false, capacity: null });
  await expect(endpoint(remove, operation("4"), stale.reviewId)).rejects.toThrow();
  const latest = await endpoint(remove, operation("5"));
  await endpoint(remove, operation("5"), latest.reviewId);
  expect(groups.service.snapshot(key)).toMatchObject({ revision: 3n });
  expect(groups.service.snapshot(key).config).toBeUndefined();
});

it("reviews helper Provider settings on one live paired route without borrowing member or execution grants", async () => {
  const { groups, store, key, members } = await fixture(false);
  const signal = new AbortController().signal;
  const manager = new ProviderSettingsManager({ service: groups.service, store, nodeId: "group-node", ownerGeneration: () => "original",
    sources: () => groups.sources(), assertRemoteAllowed: vi.fn(), sharing: {
      list() { throw new Error("private sharing failure"); }, setVisibility() { throw new Error("private write"); }
    } });
  const port = withProviderGroupPeerPort({ invoke: async () => { throw new Error("wrong method"); }, retire: async () => {} }, {
    ...groups.connectOptions(() => { throw new Error("wrong principal"); }),
    manageProviderSettings: (bytes, apply, active, check) => manager.serve(bytes, apply, active, check)
  });
  let live = true, forged = false, revoke = false;
  const authority: DevicePeerAuthority = { controllerDeviceId: "desktop", capabilities: ["native_agents", "provider_settings_manage"],
    identity: { targetDeviceId: "peer", targetDeviceRevision: 1n, relationId: "relation", relationRevision: 1n, routeGeneration: 4 },
    assertCurrent(required) {
      expect(required).toEqual(["native_agents", "provider_settings_manage"]);
      if (!live) throw new Error("revoked");
    } };
  const dispatch = vi.fn<DevicePeerOwner["dispatch"]>(async (captured, input) => {
    const command = input.payload as contract.DevicePeerCommand;
    expect(captured).toBe(authority);
    expect(input.capability).toBe("provider_settings_manage");
    expect(command.capability).toBe(contract.DevicePeerCapabilityKind.PROVIDER_SETTINGS_MANAGE);
    if (command.action.case !== "invokeHostedAgent") throw new Error("wrong port");
    const { method, requestBytes } = command.action.value;
    const apply = method === contract.HostedAgentPeerMethod.PROVIDER_SETTINGS_APPLY;
    if (!apply) expect(method).toBe(contract.HostedAgentPeerMethod.PROVIDER_SETTINGS_REVIEW);
    expect(input.effectKind).toBe(apply ? "side_effect" : "read_only");
    const bytes = await port.invoke(method, requestBytes, input.signal!, { controllerDeviceId: captured.controllerDeviceId });
    const response = fromBinary(contract.ProviderSettingsResponseSchema, bytes);
    if (forged) response.instanceGeneration++;
    if (revoke) live = false;
    return { kind: "response", protocolVersion: 1, requestId: "id", targetDeviceId: "peer", routeGeneration: 4, outcome: "completed",
      value: { case: "hostedAgent", value: message(contract.DevicePeerHostedAgentResultSchema, {
        responseBytes: toBinary(contract.ProviderSettingsResponseSchema, response)
      }) } };
  });
  const send = pairedProviderSettings({ dispatch }, authority, () => {});
  const endpoint = manager.capture(key.backendId, key.providerId, signal, () => {});
  const action = { case: "getPolicy" as const, value: true };
  const { nodeId, instanceGeneration } = await endpoint(action, "");
  const get = message(contract.ProviderSettingsRequestSchema, { ...key, nodeId, instanceGeneration, action });
  expect((await send(get, signal)).view).toMatchObject({ case: "policy", value: { fastUnavailable: false, visibilityUnavailable: true } });
  const save = message(contract.ProviderSettingsRequestSchema, { ...key, nodeId, instanceGeneration, operationId: "helper-settings-" + "7".repeat(64),
    action: { case: "saveGroup", value: { add: [members[1]!.key] } } });
  const reviewed = await send(save, signal);
  expect(groups.service.snapshot(key).revision).toBe(0n);
  expect((await send({ ...save, reviewId: reviewed.reviewId }, signal)).view).toMatchObject({ case: "group", value: { revision: 1n } });
  forged = true;
  await expect(send(get, signal)).rejects.toThrow();
  forged = false; revoke = true;
  await expect(send(get, signal)).rejects.toThrow("revoked");
  await expect(send(save, signal)).rejects.toThrow("revoked");
  expect(dispatch).toHaveBeenCalledTimes(5);
  expect(groups.service.snapshot(key).revision).toBe(1n);
});

it("reviews helper Provider settings without overwriting visibility, a changed account or a retired owner", async () => {
  const f = await fixture(true), { store, groups, key } = f;
  const original = store.getBackend(key.backendId).descriptor;
  store.upsertBackend({ ...original, providers: [{ providerId: key.providerId, displayName: "Original", accessKind: "subscription", accessProduct: "ChatGPT",
    api: "openai-responses", authenticationState: "authenticated", loginMethods: [], supportsLogin: false, supportsLogout: false,
    supportsRefresh: false, supportsModelRefresh: false }] });
  const share = message(contract.ProviderSharingOwnedSchema, { ...key, shareId: "private-share", revision: 4n, visibility: { quota: false, usage: true } });
  const setVisibility = vi.fn((request: contract.SetProviderShareVisibilityRequest) => {
    expect(request).toMatchObject({ shareId: share.shareId, expectedRevision: share.revision });
    share.visibility = request.visibility;
    share.revision++;
    return share;
  });
  let generation = "original", subscription = "original", authorized = true;
  const manager = new ProviderSettingsManager({ service: groups.service, store, nodeId: "group-node", ownerGeneration: () => generation,
    sources: () => groups.sources().map(row => ({ ...row, subscriptionSourceKey: subscription })),
    sharing: { list: () => [share], setVisibility }, assertRemoteAllowed: () => { if (!authorized) throw new Error("revoked"); } });
  const signal = new AbortController().signal;
  const endpoint = manager.capture(key.backendId, key.providerId, signal, () => {});
  const get = { case: "getPolicy" as const, value: true }, id = "helper-settings-" + "a".repeat(64);
  const policy = await endpoint(get, "");
  expect(policy.view).toMatchObject({ case: "policy", value: { allowFast: true, visibility: { quota: false, usage: true } } });
  const update = { case: "visibility" as const, value: message(contract.ProviderVisibilityChangeSchema, { quota: true }) };
  const preview = await endpoint(update, id);
  subscription = "another";
  await expect(endpoint(update, id, preview.reviewId)).rejects.toThrow();
  subscription = "original"; generation = "retired";
  await expect(endpoint(update, id, preview.reviewId)).rejects.toThrow();
  generation = "original"; share.revision++;
  await expect(endpoint(update, id, preview.reviewId)).rejects.toThrow();
  expect(setVisibility).not.toHaveBeenCalled();
  const fresh = await endpoint(update, id);
  const request = message(contract.ProviderSettingsRequestSchema, { ...key, instanceGeneration: policy.instanceGeneration,
    nodeId: policy.nodeId, operationId: id, action: update, reviewId: fresh.reviewId });
  authorized = false;
  await expect(manager.serve(toBinary(contract.ProviderSettingsRequestSchema, request), true, signal, () => {})).rejects.toThrow("revoked");
  expect(setVisibility).not.toHaveBeenCalled();
  await endpoint(update, id, fresh.reviewId);
  expect(share.visibility).toMatchObject({ quota: true, usage: true });
  const fast = { case: "allowFast" as const, value: false }, fastId = "helper-settings-" + "b".repeat(64);
  const reviewed = await endpoint(fast, fastId);
  await endpoint(fast, fastId, reviewed.reviewId);
  expect(subscriptionFastAllowed(store, store.getBackend(key.backendId).descriptor, key.providerId)).toBe(false);
  expect((await endpoint(get, "")).view).toMatchObject({ value: { allowFast: false, visibility: { quota: true, usage: true } } });
  await expect(endpoint(fast, fastId, reviewed.reviewId)).rejects.toThrow();
  expect(setVisibility).toHaveBeenCalledOnce();
});

it("refreshes the authenticated controller's cold model sources on its first group list or preview and fences a revoked read", async () => {
  const f = await fixture(true), group = taskModelGroup(f, contract.TaskModelGroupStrategy.ROUND_ROBIN);
  const key = "task-model-first-open-key", controller = f.store.createConnection({ id: "group-list-connection", deviceId: "group-list-device",
    device: { defaultName: "Picker", kind: "web", platform: "web" }, name: "Picker", authKeyDigest: digestAuthKey(key) });
  let ready = false;
  const directory = f.groups.sources.bind(f.groups);
  vi.spyOn(f.groups, "sources").mockImplementation(() => directory().map(source => ({ ...source, available: ready })));
  const refresh = vi.fn(async (connection: typeof controller) => {
    expect([connection.id, connection.deviceId]).toEqual([controller.id, controller.deviceId]);
    ready = true;
  });
  const application = { config: { publicOrigin: "http://127.0.0.1" }, store: f.store, sessionHost: f.host, adapters: f.registry.availableAdapters(),
    connections: new ConnectionManager(f.store), providerGroups: f.groups, hostedAgentSources: { refresh } } as unknown as OrchestratorApplication;
  const client = createClient(contract.ProviderGroupService, createRouterTransport(router => registerConnectServices(router, application)));
  const auth = { headers: { authorization: `Bearer ${key}` } };
  await expect(client.listTaskModelGroups({})).rejects.toMatchObject({ code: Code.Unauthenticated });
  expect(refresh).not.toHaveBeenCalled();
  expect((await client.listTaskModelGroups({}, auth)).sources.find(row => row.source?.backendId === group.text.backendId
    && row.source.modelId === group.text.modelId)?.available).toBe(true);
  ready = false;
  expect((await client.previewTaskModelGroup({ selection: group.selection() }, auth)).selected?.source).toEqual(group.text);
  expect(refresh).toHaveBeenCalledTimes(2);

  const list = vi.spyOn(f.groups.taskModels, "list");
  let markRefreshStarted!: () => void;
  let finishRefresh!: () => void;
  const refreshStarted = new Promise<void>(resolve => { markRefreshStarted = resolve; });
  const refreshFinished = new Promise<void>(resolve => { finishRefresh = resolve; });
  refresh.mockImplementationOnce(() => { markRefreshStarted(); return refreshFinished; });
  const request = client.listTaskModelGroups({}, auth);
  await refreshStarted;
  f.store.revokeConnection(controller.id);
  finishRefresh();
  await expect(request).rejects.toMatchObject({ code: Code.Unauthenticated });
  expect(list).not.toHaveBeenCalled();
});

it.each(["confirmed", "usage only", "new hold", "different model", "different generation", "cancelled", "rotated", "late rejection", "rejection"])(
  "preserves credential holds unless the same direct response settles successfully (%s)", async mode => {
    let generation = "original";
    const f = await fixture(true, (backend, provider, model) => backend === "group-first" && provider === "test" && model === "text"
      ? { kind: "key", generation, holdGeneration: "key-" + generation } : undefined);
    const sessionId = (await f.create("direct-key")).value.sessionId;
    const failure = { code: "AUTH_INVALID", phase: "turn" as const, message: "Invalid API key",
      recovery: "Check the account.", retryable: false, stateMayHaveChanged: false };
    const read = () => f.store.findSetting("service", "orchestrator", providerCredentialHoldSettingKey(f.first.id, "test"));
    const pause = () => recordProviderCredentialHold(f.store, f.first.id, "test", "key-" + generation, failure);
    if (!mode.includes("rejection")) pause();
    const before = read()?.revision;
    let afterUsage: bigint | undefined;
    const send = vi.spyOn(f.first, "send").mockImplementationOnce(async (_input, context) => {
      if (mode === "rotated" || mode === "late rejection") generation = "replacement";
      if (mode === "new hold" || mode === "rotated") pause();
      if (mode.includes("rejection")) {
        await context.emit({ type: "error", terminal: true, error: failure });
        await context.emit({ type: "done", outcome: "failed" });
        return;
      }
      await context.emit({ type: "usage", usage: { inputTokens: 7, outputTokens: 2, totalTokens: 9, cacheReadTokens: 0, cacheWriteTokens: 0, cost: 0 } });
      afterUsage = read()?.revision;
      if (mode !== "usage only") context.confirmProviderResponse?.({ providerId: "test",
        modelId: mode === "different model" ? "other" : "text", generationId: mode === "different generation" ? "other" : "original" });
      await context.emit({ type: "done", outcome: mode === "cancelled" ? "aborted" : "completed" });
    });
    const queued = f.send(sessionId, "direct-key-send");
    await until(() => ["completed", "failed", "aborted"].includes(f.store.getRun(queued.runId).descriptor.state));
    expect(send).toHaveBeenCalledOnce();
    if (!mode.includes("rejection")) expect(afterUsage).toBeDefined();
    if (mode === "confirmed" || mode === "late rejection") expect(read()).toBeUndefined();
    else {
      expect(read()?.value).toMatchObject({ kind: "AUTH_INVALID", credentialGeneration: "key-" + generation });
      if (mode === "new hold") expect(read()?.revision).not.toBe(before);
    }
  });

it("admits only authenticated official Responses API keys for the requested wire model", () => {
  const key = { enabled: true, authenticationState: "authenticated", kind: "custom_endpoint", credentialOrigin: "https://api.openai.com",
    provider: { id: "custom", baseUrl: "https://api.openai.com/v1/", api: "openai-responses", apiKeyEnv: "TEST_KEY", models: [{ id: "exact" }] } } satisfies Parameters<typeof isOfficialOpenAiKeyModel>[0];
  expect(isOfficialOpenAiKeyModel(key, "exact")).toBe(true);
  expect(isOfficialOpenAiKeyModel({ ...key, requestPath: "/v1/responses", provider: { ...key.provider,
    headers: { "OpenAI-Project": { env: "PROJECT" }, "OpenAI-Organization": { env: "ORG" } } } }, "exact")).toBe(true);
  expect(isOfficialOpenAiKeyModel({ ...key, provider: { ...key.provider, headers: { Authorization: { env: "OTHER" } } } }, "exact")).toBe(false);
  expect(isOfficialOpenAiKeyModel(key, "alias")).toBe(false);
  for (const baseUrl of ["https://other.test/v1", "https://api.openai.com/v1?override=1", "https://api.openai.com/v2"]) {
    expect(isOfficialOpenAiKeyModel({ ...key, provider: { ...key.provider, baseUrl } }, "exact")).toBe(false);
  }
  expect(isOfficialOpenAiKeyModel({ ...key, provider: { ...key.provider, models: [{ id: "exact", baseUrl: "https://other.test/v1" }] } }, "exact")).toBe(false);
  expect(isOfficialOpenAiKeyModel({ ...key, requestPath: "/chat/completions" }, "exact")).toBe(false);
  expect(isOfficialOpenAiKeyModel({ ...key, requestPath: "/responses" }, "exact")).toBe(false);
});

it("binds the group's Fast preference to the current subscription and owner revision", async () => {
  const f = await fixture(true), key = f.key;
  const client = (management: boolean) => createClient(contract.ProviderGroupService, createRouterTransport(router => router.service(contract.ProviderGroupService,
    createProviderGroupConnectService(f.groups.connectOptions(() => ({ id: "owner", management, trust: "owner", assertCurrent() {} }))))));
  const owner = client(true), peer = client(false);
  const members = (await owner.listProviderGroupCandidates({ key })).candidates.flatMap(candidate => candidate.member ? [candidate.member] : []);
  expect(members.length).toBeGreaterThan(0);
  const update = (allowFast: boolean, expectedRevision = 0n) => ({ key, expectedRevision, update: { case: "config" as const,
    value: { members, strategy: contract.ProviderGroupStrategy.ORDERED, autoSwitch: true, allowFast } } });
  expect((await owner.getProviderGroup({ key })).group?.fastPolicySupported).toBe(false);
  await expect(owner.updateProviderGroup(update(false))).rejects.toThrow(/failed_precondition/i);
  const original = f.store.getBackend(key.backendId).descriptor;
  f.store.upsertBackend({ ...original, providers: [{ providerId: key.providerId, displayName: "Original", accessKind: "subscription", accessProduct: "ChatGPT",
    api: "openai-responses", authenticationState: "authenticated", loginMethods: [], supportsLogin: false, supportsLogout: false,
    supportsRefresh: false, supportsModelRefresh: false }] });
  await expect(peer.updateProviderGroup(update(false))).rejects.toThrow(/permission_denied/i);
  expect((await owner.getProviderGroup({ key })).group).toMatchObject({ fastPolicySupported: true, revision: 0n });
  const saved = (await owner.updateProviderGroup(update(false))).group!;
  expect(saved).toMatchObject({ fastPolicySupported: true, revision: 1n, config: { allowFast: false } });
  expect((await owner.listProviderGroups({})).groups).toEqual([saved]);
  expect((await owner.getProviderGroup({ key })).group).toEqual(saved);
  await expect(owner.updateProviderGroup(update(true))).rejects.toThrow(/aborted/i);
  expect(f.groups.store.snapshot(key).config?.allowFast).toBe(false);
  expect((await owner.updateProviderGroup(update(true, 1n))).group?.config?.allowFast).toBe(true);
});

it("opts a local subscription into an exact account pool, switches its owned send and keeps the pool private", async () => {
  let subscriptionReady = true;
  const f = await fixture(false, (backend, provider, model) => provider !== "test" || model !== "text" ? undefined
    : backend === "group-first" ? subscriptionReady ? { kind: "subscription", generation: "original" } : undefined : { kind: "key", generation: "key-1" });
  const client = (management: boolean) => createClient(contract.ProviderGroupService, createRouterTransport(router => router.service(contract.ProviderGroupService,
    createProviderGroupConnectService(f.groups.connectOptions(() => ({ id: "owner", management, trust: "owner", assertCurrent() {} }))))));
  const owner = client(true), peer = client(false), source = { backendId: f.second.id, providerId: "test" };
  expect((await owner.getLocalOpenAiPool({ target: f.key })).accounts.filter(account => account.included)).toHaveLength(1);
  await expect(peer.setLocalOpenAiPoolMember({ target: f.key, source, included: true })).rejects.toThrow(/permission_denied/i);
  await expect(owner.setLocalOpenAiPoolMember({ target: f.key, source: { ...source, providerId: "vision" }, included: true })).rejects.toThrow();
  const saved = await owner.setLocalOpenAiPoolMember({ target: f.key, source, included: true });
  expect(saved.pool?.accounts.filter(row => row.included)).toHaveLength(2);
  await expect(owner.setLocalOpenAiPoolMember({ target: source, source: f.key, included: true })).rejects.toThrow();
  expect((await owner.listProviderGroups({})).groups).toEqual([]);
  await expect(peer.getProviderGroup({ key: localOpenAiPoolKey(f.key) })).rejects.toThrow(/permission_denied/i);
  const sessionId = (await f.create("mixed-account-task")).value.sessionId;
  expect(f.groups.store.binding(sessionId)).toMatchObject({ group: localOpenAiPoolKey(f.key), backendId: f.first.id });
  const original = f.store.getSession(sessionId).descriptor.binding;
  subscriptionReady = false;
  const send = vi.spyOn(f.second, "send"), queued = f.send(sessionId, "send-via-key");
  await until(() => f.store.getQueueItem(queued.queueItemId).state === "completed");
  expect(send).toHaveBeenCalledOnce();
  expect(f.store.getSession(sessionId).descriptor).toMatchObject({ id: sessionId, targetId: "target", backendId: f.second.id, modelId: "text" });
  expect(f.store.getSession(sessionId).descriptor.binding.opaqueRef).not.toBe(original.opaqueRef);
  await owner.setLocalOpenAiPoolMember({ target: f.key, source, included: false, expectedRevision: saved.pool!.revision });
  expect(f.groups.store.bindingRecord(sessionId)?.released).toBe(true);
});
async function until(predicate: () => boolean): Promise<void> { await vi.waitFor(() => expect(predicate()).toBe(true), { timeout: 8000, interval: 10 }); }

it("keeps a bound OpenAI subscription on a full plan until another subscription can take the send", async () => {
  const spare = "group-spare";
  let used = 35, spareUsed = 100, keyEnabled = true;
  const f = await fixture(false, (backend, provider, model) => {
    if (provider !== "test" || model !== "text" || backend === "group-second" && !keyEnabled) return;
    return { kind: backend === "group-second" ? "key" : "subscription", generation: backend };
  }, spare, async (backendId, providerId) => backendId === "group-second" ? undefined : {
    providerId, observedAt: Date.now(), primaryWindow: { usedPercent: backendId === spare ? spareUsed : used, windowMinutes: 300, resetAt: Date.now() + 60_000 }
  });
  const pair = f.groups.localOpenAiPools.set(f.key, { backendId: f.second.id, providerId: "test" }, true, 0n);
  f.groups.localOpenAiPools.set(f.key, { backendId: spare, providerId: "test" }, true, pair.revision);
  const sessionId = (await f.create("original-subscription")).value.sessionId;
  const original = f.store.getSession(sessionId).descriptor.binding;
  const firstSend = vi.spyOn(f.first, "send"), keySend = vi.spyOn(f.second, "send");
  used = 100;
  const same = f.send(sessionId, "keep-original-native");
  await until(() => f.store.getQueueItem(same.queueItemId).state === "completed");
  expect(f.store.getSession(sessionId).descriptor).toMatchObject({ backendId: f.first.id, binding: original });
  expect(firstSend).toHaveBeenCalledOnce(); expect(keySend).not.toHaveBeenCalled();

  const fresh = (await f.create("new-authorized-key")).value.sessionId;
  expect(f.groups.store.binding(fresh)?.backendId).toBe(f.second.id);
  keyEnabled = false;
  const last = (await f.create("only-full-plans")).value.sessionId;
  expect(f.groups.store.binding(last)?.backendId).toBe(f.first.id);

  keyEnabled = true; spareUsed = 25;
  const next = f.send(sessionId, "use-another-plan");
  await until(() => f.store.getQueueItem(next.queueItemId).state === "completed");
  expect(f.groups.store.binding(sessionId)?.backendId).toBe(spare);
  expect(f.store.getSession(sessionId).descriptor.binding.opaqueRef).not.toBe(original.opaqueRef);
  expect(firstSend).toHaveBeenCalledOnce(); expect(keySend).not.toHaveBeenCalled();
});

it("keeps private OpenAI pool accounts selectable, preserves multi-subscription pools without an API key, and dissolves key-only remainders", async () => {
  const third = { backendId: "group-spare-subscription", providerId: "test" };
  const f = await fixture(false, (backend, provider, model) => provider === "test" && model === "text"
    ? { kind: backend === "group-second" ? "key" : "subscription", generation: backend } : undefined, third.backendId);
  const keyConnection = { backendId: f.second.id, providerId: "test" };

  // Pure multi-subscription pool without any API key is directly listed and admitted.
  const initialPool = f.groups.localOpenAiPools.get(f.key);
  expect(initialPool.accounts.some(account => account.key?.backendId === third.backendId && account.subscription)).toBe(true);
  const subOnly = f.groups.localOpenAiPools.set(f.key, third, true, initialPool.revision);
  expect(subOnly.accounts.filter(account => account.included).map(account => account.key?.backendId)).toEqual([f.key.backendId, third.backendId]);

  // Adding an official API key and later removing it keeps the two-subscription pool intact.
  const mixed = f.groups.localOpenAiPools.set(f.key, keyConnection, true, subOnly.revision);
  const dependencies = { store: f.store, providerGroups: f.groups };
  for (const { backendId, providerId } of [f.key, keyConnection, third]) {
    const model = f.store.getBackend(backendId).descriptor.models.find(row => row.providerId === providerId && row.modelId === "text")!;
    const projected = projectModelSource(dependencies, { ...toProtoModelDescriptor(backendId, model), available: true });
    expect(projected).toMatchObject({ available: true, source: { kind: contract.ModelSourceKind.LOCAL, grouped: false } });
    expect(modelSourceFavoriteUnavailableReason(dependencies, backendId, providerId, model.modelId)).toBeUndefined();
  }
  const afterKeyRemoval = f.groups.localOpenAiPools.set(f.key, keyConnection, false, mixed.revision);
  expect(f.groups.store.snapshot(localOpenAiPoolKey(f.key)).config?.members.map(member => member.backendId)).toEqual([f.key.backendId, third.backendId]);

  // Removing the second subscription leaves a single account and dissolves the pool.
  f.groups.localOpenAiPools.set(f.key, third, false, afterKeyRemoval.revision);
  expect(f.groups.store.snapshot(localOpenAiPoolKey(f.key)).config).toBeUndefined();

  // Key-only pools still require a subscription and dissolve if the last subscription is removed.
  const keyOnlyFixture = await fixture(false, (backend, provider, model) => provider === "test" && model === "text"
    ? { kind: backend === "group-spare-subscription" ? "subscription" : "key", generation: backend } : undefined, third.backendId);
  const keyTarget = keyOnlyFixture.key;
  const secondKey = { backendId: keyOnlyFixture.second.id, providerId: "test" };
  expect(() => keyOnlyFixture.groups.localOpenAiPools.set(keyTarget, secondKey, true, 0n)).toThrow(/subscription/i);
  const keyWithSub = keyOnlyFixture.groups.localOpenAiPools.set(keyTarget, third, true, 0n);
  const twoKeysAndSub = keyOnlyFixture.groups.localOpenAiPools.set(keyTarget, secondKey, true, keyWithSub.revision);
  keyOnlyFixture.groups.localOpenAiPools.set(keyTarget, third, false, twoKeysAndSub.revision);
  expect(keyOnlyFixture.groups.store.snapshot(localOpenAiPoolKey(keyTarget)).config).toBeUndefined();
});

it("routes and fails over across a pure multi-subscription OpenAI pool without requiring an API key", async () => {
  let firstUsed = 15, secondUsed = 20;
  const f = await fixture(false, (backend, provider, model) => provider === "test" && model === "text"
    ? { kind: "subscription", generation: backend } : undefined, undefined,
    async (backendId, providerId) => ({
      providerId, observedAt: Date.now(),
      primaryWindow: { usedPercent: backendId === "group-first" ? firstUsed : secondUsed, windowMinutes: 300, resetAt: Date.now() + 60_000 }
    }));
  const secondSub = { backendId: f.second.id, providerId: "test" };
  f.groups.localOpenAiPools.set(f.key, secondSub, true, 0n);

  const sessionId = (await f.create("pure-sub-pool")).value.sessionId;
  expect(f.groups.store.binding(sessionId)?.backendId).toBe(f.first.id);
  const originalBinding = f.store.getSession(sessionId).descriptor.binding;

  // Exhaust subscription 1 quota -> seamlessly switches to subscription 2 without an API key.
  firstUsed = 100;
  const secondSend = vi.spyOn(f.second, "send");
  const queued = f.send(sessionId, "sub-pool-switch", "continue on second subscription");
  await until(() => f.store.getQueueItem(queued.queueItemId).state === "completed");
  expect(secondSend).toHaveBeenCalledOnce();
  expect(f.groups.store.binding(sessionId)?.backendId).toBe(f.second.id);
  expect(f.store.getSession(sessionId).descriptor.binding.opaqueRef).not.toBe(originalBinding.opaqueRef);
});

it("keeps account priority, settings and task bindings when the owner confirms the same local pool membership again", async () => {
  const third = { backendId: "group-third", providerId: "test" };
  const f = await fixture(false, (backend, provider, model) => provider === "test" && model === "text"
    ? { kind: backend === "group-first" ? "subscription" : "key", generation: backend } : undefined, third.backendId);
  const client = createClient(contract.ProviderGroupService, createRouterTransport(router => router.service(contract.ProviderGroupService,
    createProviderGroupConnectService(f.groups.connectOptions(() => ({ id: "owner", management: true, trust: "owner", assertCurrent() {} }))))));
  const second = { backendId: f.second.id, providerId: "test" }, key = localOpenAiPoolKey(f.key);
  const set = (source: typeof second, included: boolean, expectedRevision: bigint) =>
    client.setLocalOpenAiPoolMember({ target: f.key, source, included, expectedRevision });
  await set(second, true, 0n);
  const task = (await f.create("keep-pool-binding")).value.sessionId;
  const binding = f.groups.store.binding(task);
  expect(binding?.backendId).toBe(f.first.id);
  const firstPair = f.groups.store.snapshot(key);
  const settings = { strategy: "weighted" as const, autoSwitch: false, members: firstPair.config!.members.map(member =>
    member.backendId === second.backendId ? { ...member, capacity: 2, weight: 3, paused: true } : member) };
  const configured = f.groups.store.update(key, settings, firstPair.revision);
  await set(third, true, configured.revision);
  const before = f.groups.store.snapshot(key);
  expect(before.config).toMatchObject({ strategy: "weighted", autoSwitch: false });
  expect(before.config!.members.map(member => member.backendId)).toEqual([f.first.id, f.second.id, third.backendId]);
  await expect(set(second, true, configured.revision)).rejects.toThrow();
  expect((await set(second, true, before.revision)).pool?.revision).toBe(before.revision);
  expect(f.groups.store.snapshot(key)).toEqual(before);
  expect(f.groups.store.binding(task)).toEqual(binding);
  const after = (await set(third, false, before.revision)).pool!;
  expect(f.groups.store.snapshot(key).config).toEqual(settings);
  expect((await set(third, false, after.revision)).pool?.revision).toBe(after.revision);
});

it.each([
  { code: "USAGE_LIMIT", message: "Subscription quota exhausted", cause: "usage-limit" },
  { code: "AUTHENTICATION_FAILED", message: "OAuth token has expired", cause: "auth" }
])("continues a settled local account $cause on the opted-in official Key once", async failure => {
  const f = await fixture(false, (backend, provider, model) => model === "text" && provider === "test"
    ? { kind: backend === "group-first" ? "subscription" : "key", generation: backend } : undefined);
  f.groups.localOpenAiPools.set(f.key, { backendId: f.second.id, providerId: "test" }, true, 0n);
  const sessionId = (await f.create("local-pool")).value.sessionId;
  const original = f.store.getSession(sessionId).descriptor.binding;
  const first = vi.spyOn(f.first, "send").mockImplementationOnce(async (_input, context) => {
    await context.emit({ type: "error", terminal: true, error: { code: failure.code, message: failure.message,
      phase: "turn", retryable: false, stateMayHaveChanged: false, recovery: "Check the original account." } });
    await context.emit({ type: "done", outcome: "failed" });
  });
  const second = vi.spyOn(f.second, "send");
  const queued = f.send(sessionId, "local-pool-send", "use the original input");
  await until(() => f.store.listRuns({ sessionId }).some(run => run.descriptor.parentRunId === queued.runId && run.descriptor.state === "completed"));
  expect(first).toHaveBeenCalledOnce(); expect(second).toHaveBeenCalledOnce();
  expect(second.mock.calls[0]![0].text).toContain("use the original input");
  expect(f.groups.store.cooling(localOpenAiPoolKey(f.key), Date.now())).toMatchObject([{ memberKey: f.members[0]!.key, cause: failure.cause }]);
  expect(f.store.getSession(sessionId).descriptor).toMatchObject({ targetId: "target", backendId: f.second.id });
  const receipt = new SessionRuntimeHandoffStore(f.store).read(sessionId)!;
  expect(receipt.injection).toBeUndefined();
  expect(receipt.adopted!.binding.generation).toBe(original.generation + 1);
  expect(f.store.getSession(sessionId).descriptor.binding).toEqual(receipt.adopted!.binding);
  expect(second.mock.calls[0]![1]).toMatchObject({ sessionId, generation: receipt.adopted!.binding.generation });
  await expect(f.host.providerGroupSessionPort().handoff(sessionId, receipt.adopted!.profile,
    { beforeSend: false, isCurrent: () => true, recoverGeneration: receipt.generation })).resolves.toBe("unknown");
  expect(second).toHaveBeenCalledOnce();
  expect(f.store.listEvents({ sessionId }).filter(event => event.payload.type === "runtime_handoff")).toHaveLength(1);
});

it("retires a textless provider handoff as soon as the adopted generation dispatches", async () => {
  const f = await fixture(), sessionId = (await f.create("switch-and-dispatch")).value.sessionId;
  const port = f.host.providerGroupSessionPort(), profile = { ...port.read(sessionId)!.profile, backendId: f.second.id };
  await expect(port.handoff(sessionId, profile, { beforeSend: false, isCurrent: () => true, fresh: true })).resolves.toBe("committed");
  const receipt = new SessionRuntimeHandoffStore(f.store).read(sessionId)!;
  expect(receipt.injection).toBeUndefined();
  const recover = () => port.handoff(sessionId, profile, { beforeSend: false, isCurrent: () => true, recoverGeneration: receipt.generation });
  await expect(recover()).resolves.toBe("committed");
  const observed: string[] = [];
  const send = f.second.send.bind(f.second);
  const dispatched = vi.spyOn(f.second, "send").mockImplementation(async (input, context) => {
    observed.push(await recover());
    return send(input, context);
  });
  const queued = f.send(sessionId, "first-after-switch");
  await until(() => f.store.getRun(queued.runId).descriptor.state === "completed");
  expect(observed).toEqual(["unknown"]);
  expect(f.store.getSession(sessionId).descriptor.binding).toEqual(receipt.adopted!.binding);
  await expect(recover()).resolves.toBe("unknown");
  expect(dispatched).toHaveBeenCalledOnce();
});

it("recovers a textless provider handoff only on the exact adopted profile and native generation", async () => {
  const f = await fixture(), sessionId = (await f.create("empty-switch")).value.sessionId;
  const port = f.host.providerGroupSessionPort(), profile = { ...port.read(sessionId)!.profile, backendId: f.second.id };
  const create = vi.spyOn(f.second, "createSession");
  await expect(port.handoff(sessionId, profile, { beforeSend: false, isCurrent: () => true, fresh: true })).resolves.toBe("committed");
  const receipt = new SessionRuntimeHandoffStore(f.store).read(sessionId)!;
  expect(receipt.injection).toBeUndefined();
  expect(receipt.adopted).toEqual({ profile, binding: f.store.getSession(sessionId).descriptor.binding });
  const options = { beforeSend: false, isCurrent: () => true, recoverGeneration: receipt.generation };
  await expect(port.handoff(sessionId, profile, options)).resolves.toBe("committed");
  await expect(port.handoff(sessionId, profile, { ...options, recoverGeneration: receipt.generation + 1 })).resolves.toBe("unknown");
  await expect(port.handoff(sessionId, { ...profile, effort: "high" }, options)).resolves.toBe("unknown");
  const current = f.store.getSession(sessionId);
  f.store.updateSession(sessionId, { binding: { ...current.descriptor.binding, generation: current.descriptor.binding.generation + 1 } }, current.revision);
  await expect(port.handoff(sessionId, profile, options)).resolves.toBe("unknown");
  expect(create).toHaveBeenCalledOnce();
  expect(f.store.listEvents({ sessionId }).filter(event => event.payload.type === "runtime_handoff")).toHaveLength(1);
});

function taskModelGroup(f: Awaited<ReturnType<typeof fixture>>, strategy: contract.TaskModelGroupStrategy, firstWeight?: number) {
  const sources = f.groups.taskModels.list().sources;
  const text = sources.find(row => row.source?.backendId === f.first.id && row.source.modelId === "text")!.source!;
  const image = sources.find(row => row.source?.backendId === f.second.id && row.source.modelId === "multimodal")!.source!;
  const group = message(contract.TaskModelGroupSchema, { groupId: "work", name: "Work", strategy,
    preferVisionWithImages: true, effortId: "high", candidates: [{ source: text, weight: firstWeight }, { source: image }] });
  const config = f.groups.taskModels.save(0n, [group]);
  const selection = (hasImages = false) => message(contract.TaskModelGroupSelectionSchema, { groupId: "work", expectedRevision: config.revision, hasImages });
  const preview = (hasImages = false) => f.groups.taskModels.preview(selection(hasImages), new AbortController().signal);
  const create = (operationId: string, hasImages = false) => f.host.createSession({
    operationId, connection: f.connection, targetId: "target", title: "Grouped", taskModelGroup: selection(hasImages),
    providerId: "test", modelId: "text", permissionMode: "ask", planMode: false, fastMode: false
  });
  return { text, image, group, config, selection, preview, create };
}

it("retires the original group favorite on explicit deletion without carrying it to a reused identity", async () => {
  const f = await fixture(true), groups = f.groups.taskModels;
  const { group, config } = taskModelGroup(f, contract.TaskModelGroupStrategy.ORDERED);
  const settings = new ModelFavoriteSettings(f.store, { models: backend => backend.models,
    unavailableReason: () => undefined, groupRevision: id => groups.savedSelection(id)?.expectedRevision });
  const change = { groupId: group.groupId, kind: "modelGroup" as const, groupRevision: config.revision, saved: true };
  settings.mutate(change, 0n);
  const saved = settings.snapshot();
  const renamed = groups.save(config.revision, [{ ...group, name: "Renamed" }]);
  expect(settings.snapshot()).toEqual(saved);
  expect(() => settings.mutate({ ...change, saved: false }, saved.revision)).toThrow(/group changed/u);
  const deleted = groups.save(renamed.revision, []);
  expect(settings.snapshot().revision).toBeGreaterThan(saved.revision);
  groups.save(deleted.revision, [group]);
  expect(settings.snapshot().modelGroupIds).toEqual([]);
});

it.each(["messaging", "partner", "session_handoff", "extension"] as const)("pins a reviewed %s source through native admission without automatic reassignment", async serviceKind => {
  const f = await fixture("enforceModelAccess");
  const handoffs = new SessionRuntimeHandoffStore(f.store), createNative = f.second.createSession.bind(f.second);
  const source = vi.spyOn(f.second, "createSession").mockImplementation(async (input, context) => {
    const admission = { operationId: context.operationId!, sessionId: context.sessionId, generation: context.generation,
      backendId: context.target.backendId, backendInstanceGeneration: context.backendInstanceGeneration!,
      targetId: context.target.id, workspaceRoot: context.target.workspaceRoot };
    expect(handoffs.creation(context.operationId!)).toMatchObject({ phase: "effect", backendId: f.second.id });
    expect(handoffs.admitsTarget(admission)).toBe(true);
    expect(handoffs.admitsTarget({ ...admission, sessionId: "another-task" })).toBe(false);
    expect(handoffs.admitsTarget({ ...admission, workspaceRoot: join(f.root, "other") })).toBe(false);
    expect(handoffs.admitsTarget({ ...admission, generation: 2 })).toBe(false);
    expect(handoffs.admitsTarget({ ...admission, backendInstanceGeneration: admission.backendInstanceGeneration + 1 })).toBe(false);
    expect(input.assertNativeCreationCurrent).toBeDefined();
    input.assertNativeCreationCurrent!();
    return createNative(input, context);
  });
  const fallback = vi.spyOn(f.first, "createSession");
  const automatic = vi.spyOn(f.groups.service, "assignBeforeStart");
  let live = true;
  const request = {
    operationId: randomUUID(), targetId: "target", title: "Reviewed chat", fastMode: false, planMode: false,
    permissionMode: "ask" as const, serviceKind, providerId: "test", modelId: "text", runtimeBackendId: f.second.id,
    ...(serviceKind === "extension" && { onExtensionAdmitted: vi.fn() }),
    explicitModelSourceKey: "a".repeat(64), assertServiceScope: () => { if (!live) throw new Error("Chat source retired."); }
  };
  await expect(f.host.createServiceSession({ ...request, assertServiceScope: undefined })).rejects.toThrow(/authority/);
  await expect(f.host.createServiceSession({ ...request, savedModelGroupId: "later" })).rejects.toThrow(/exact route/);
  await expect(f.host.createServiceSession({ ...request, explicitModelSourceKey: "untrusted" })).rejects.toThrow(/exact route/);
  const { value } = await f.host.createServiceSession(request);
  expect(handoffs.creation(request.operationId)).toBeUndefined();
  if (serviceKind === "extension") expect(request.onExtensionAdmitted).toHaveBeenCalledOnce();
  expect(f.store.getSession(value.sessionId).descriptor).toMatchObject({ targetId: "target", backendId: f.second.id, modelId: "text" });
  expect(f.store.getTarget("target").descriptor.backendId).toBe(f.first.id);
  expect((await f.host.createServiceSession(request)).replayed).toBe(true);
  await expect(f.host.createServiceSession({ ...request, explicitModelSourceKey: "b".repeat(64) })).rejects.toThrow();
  live = false;
  await expect(f.host.createServiceSession({ ...request, operationId: randomUUID() })).rejects.toThrow(/retired/);
  expect(automatic).not.toHaveBeenCalled();
  expect(fallback).not.toHaveBeenCalled();
  expect(source).toHaveBeenCalledTimes(1);
});

it.each([false, true])("protects the original plugin source through native admission after revocation (uncertain %s)", async uncertain => {
  const f = await fixture("enforceModelAccess"), handoffs = new SessionRuntimeHandoffStore(f.store);
  const operationId = randomUUID(), adopted = vi.fn(), refusal = vi.fn();
  let live = true;
  const start = vi.spyOn(f.second, "createSession").mockImplementation(async input => {
    live = false;
    try { input.assertNativeCreationCurrent?.(); } catch (error) { refusal(error); }
    throw new JokoError({ code: "SOURCE_WITHDRAWN", message: "Source withdrawn.", retryable: false, stateMayHaveChanged: uncertain,
      phase: "session_start", recovery: "Review the original task source." });
  });
  const request = { operationId, serviceKind: "extension" as const, targetId: "target", title: "Plugin", fastMode: false as const,
    planMode: false, permissionMode: "ask" as const, providerId: "test", modelId: "text", runtimeBackendId: f.second.id,
    explicitModelSourceKey: "a".repeat(64), onExtensionAdmitted: adopted,
    assertServiceScope: () => { if (!live) throw new Error("Source withdrawn."); } };
  await expect(f.host.createServiceSession(request)).rejects.toThrow();
  expect(start).toHaveBeenCalledOnce();
  expect(refusal).toHaveBeenCalledWith(expect.objectContaining({ message: "Source withdrawn." }));
  expect(adopted).not.toHaveBeenCalled();
  expect(f.store.listSessions()).toHaveLength(0);
  expect(handoffs.creation(operationId)?.phase).toBe(uncertain ? "unknown" : undefined);
  live = true;
  await expect(f.host.createServiceSession(request)).rejects.toThrow();
  expect(start).toHaveBeenCalledOnce();
});

it("binds an explicit handoff to its local Backend and refuses stale model choices without falling back", async () => {
  const f = await fixture("enforceModelAccess");
  const taskModels = f.groups.taskModels;
  const source = taskModels.list().sources.find(row => row.source?.backendId === f.second.id && row.source.modelId === "text")!.source!;
  const groupId = "review-routes";
  const config = taskModels.save(0n, [message(contract.TaskModelGroupSchema, {
    groupId, name: "Review <team> user@example.com", strategy: contract.TaskModelGroupStrategy.ORDERED, candidates: [{ source }]
  })]);
  const read = () => localHelperModels({ store: f.store, providerGroups: f.groups }, f.host, taskModels);
  const options = read();
  const select = { provider_id: "test", agent_kind: f.second.id, model: "text", provider_device_id: "local" };
  expect(options.choices).toContainEqual(expect.objectContaining({ select }));
  expect(options.choices).toContainEqual(expect.objectContaining({ select: { model_group: groupId }, sources: 1, group_models: ["text"] }));
  expect(JSON.stringify(options.choices)).not.toMatch(/<team>|user@example/u);
  const direct = options.captureDirect(f.second.id, "test", "text"), grouped = options.captureGroup!(groupId);
  const base = { serviceKind: "session_handoff" as const, targetId: "target", title: "Delegated task",
    fastMode: false, planMode: false, permissionMode: "ask" as const };
  const model = { runtimeBackendId: f.second.id, providerId: "test", modelId: "text" };
  const start = vi.spyOn(f.first, "createSession"), selected = vi.spyOn(f.second, "createSession");
  for (const route of [{ ...model, assertServiceScope: direct }, { savedModelGroupId: groupId, assertServiceScope: grouped }]) {
    const { value } = await f.host.createServiceSession({ ...base, ...route, operationId: randomUUID() });
    const task = f.store.getSession(value.sessionId).descriptor;
    expect(task).toMatchObject({ targetId: "target", backendId: f.second.id, providerId: "test", modelId: "text", permissionMode: "ask" });
    expect(f.host.ownsLocalTaskRuntime(task)).toBe(true);
    expect(f.host.ownsLocalTaskRuntime({ ...task, binding: { ...task.binding, generation: task.binding.generation + 1 } })).toBe(false);
    expect(taskModels.binding(value.sessionId)?.groupId).toBe("savedModelGroupId" in route ? groupId : undefined);
  }
  expect(f.store.getTarget("target").descriptor.backendId).toBe(f.first.id);
  taskModels.save(config.revision, []);
  expect(grouped).toThrow(/group changed/u);
  const missing = { ...base, operationId: randomUUID(), savedModelGroupId: groupId, assertServiceScope: () => {} };
  const unavailable = { message: "The requested handoff model group is unavailable for this project." };
  await expect(f.host.createServiceSession(missing)).rejects.toMatchObject({
    name: "OperationPreviouslyFailedError", operationId: missing.operationId, storedError: unavailable
  });
  expect(f.store.getOperation(missing.operationId)).toMatchObject({ status: "failed", error: unavailable });
  await expect(f.host.createServiceSession(missing)).rejects.toMatchObject({ operationId: missing.operationId, storedError: unavailable });
  writeBackendModelAccess(f.store, f.second.id,
    message(contract.BackendModelAccessUpdateSchema, { providerId: "test", modelId: "text", enabled: false }));
  expect(read().choices).not.toContainEqual(expect.objectContaining({ select }));
  await expect(f.host.createServiceSession({ ...base, ...model, operationId: randomUUID(), assertServiceScope: direct }))
    .rejects.toThrow(/no longer available/u);
  await expect(f.host.createServiceSession({ ...base, ...model, operationId: randomUUID() })).rejects.toThrow(/original owner/u);
  expect(start).not.toHaveBeenCalled();
  expect(selected).toHaveBeenCalledTimes(2);
});

it("binds an explicit handoff group with effort and Fast and inherits the same policy for another task", async () => {
  const f = await fixture("taskFast"), { store, host, groups } = f;
  const { group } = taskModelGroup(f, contract.TaskModelGroupStrategy.ORDERED);
  const localModels = () => localHelperModels({ store, providerGroups: groups }, host, groups.taskModels);
  const helper = new SessionHelperToolBridgeProvider({ store, host: () => host, localModels });
  const parent = (await f.create(randomUUID())).value.sessionId;
  const send = async (sessionId: string, args: Record<string, unknown>) => helper.callTool("call_tool", {
    name: "send_to_session", args: { message: "Verify this selection", ...args }
  }, undefined, { sessionId, targetId: "target", generation: store.getSession(sessionId).descriptor.binding.generation,
    assertCurrent: () => {}, localProductScope: true });
  for (const fields of [{ model: "text" }, { provider_device_id: "local" }, { effort: "xhigh" }]) {
    expect((await send(parent, { model_group: group.groupId, ...fields })).isError).toBe(true);
  }
  expect(store.listSessions({ includeArchived: true })).toHaveLength(1);
  const selected = await send(parent, { model_group: group.groupId, effort: "medium", fast: "ultrafast" });
  expect(selected.structuredContent, JSON.stringify(selected.structuredContent)).toMatchObject({
    ok: true, data: { model_group: group.groupId, model: "text", effort: "medium", fast_mode: "ultrafast" } });
  const child = (selected.structuredContent!["data"] as { target_session_id: string }).target_session_id;
  expect(groups.taskModels.binding(child)?.groupId).toBe(group.groupId);
  const inherited = await send(child, { effort: "high", fast: false });
  expect(inherited.structuredContent, JSON.stringify(inherited.structuredContent)).toMatchObject({
    ok: true, data: { model_group: group.groupId, model: "multimodal", effort: "high", fast_mode: false } });
  const next = (inherited.structuredContent!["data"] as { target_session_id: string }).target_session_id;
  expect(groups.taskModels.binding(next)?.groupId).toBe(group.groupId);
  expect(store.getSession(child).descriptor).toMatchObject({ effort: "medium", fastMode: "ultrafast" });
});

it("binds an explicit handoff group on an ordinary runtime and detaches without losing a pending selection", async () => {
  const f = await fixture(true), { store, host, groups, connection } = f;
  const { group } = taskModelGroup(f, contract.TaskModelGroupStrategy.ORDERED);
  const parent = (await f.create(randomUUID())).value.sessionId, task = (await f.create(randomUUID())).value.sessionId;
  vi.spyOn(host, "captureOwnerInputConnection").mockReturnValue({ connection, assertCurrent: () => {} });
  const controller = new SessionHelperToolBridgeProvider({ store, host: () => host });
  const original = host.getSessionRuntimeControl(task);
  const change = async (args: object) => controller.callTool("call_tool", { name: "set_session_runtime", args: { session_id: task,
    expected_generation: host.getSessionRuntimeControl(task).generation, ...args } }, undefined, {
    sessionId: parent, targetId: "target", generation: store.getSession(parent).descriptor.binding.generation,
    assertCurrent: () => {}, localProductScope: true, assertNativeRoot: () => {},
    inputQueueItem: { id: "original", runId: "run", attemptId: "attempt" }
  });
  for (const fields of [{ model_group: null, fast: false }, { model_group: group.groupId, model: "text" },
    { model_group: group.groupId, provider_device_id: "local" }, { model_group: null, expected_generation: 88 }]) {
    expect((await change(fields)).isError).toBe(true);
  }
  expect(host.getSessionRuntimeControl(task)).toEqual(original);
  const result = await change({ model_group: group.groupId, effort: "high", fast: false });
  expect(result.structuredContent, JSON.stringify(result.structuredContent)).toMatchObject({ ok: true, data: {
    model_group: "work", effective_boundary: "next_send", pending: { profile: { model: "multimodal", effort: "high" } } } });
  const staged = host.getSessionRuntimeControl(task);
  expect(groups.taskModels.binding(task)?.groupId).toBe("work");
  expect((await change({ model_group: null })).structuredContent).toMatchObject({ ok: true,
    data: { detached: true, model_group: null, generation: staged.generation, pending: { profile: { model: "multimodal" } } } });
  expect(groups.taskModels.binding(task)).toBeUndefined();
  expect(host.getSessionRuntimeControl(task)).toEqual(staged);
  expect(host.sessionRuntimeFallbackEnabled(task)).toBe(false);
  expect(taskModelGroupDetached(store, task)).toBe(true);
  expect(taskModelGroupDetached(store, parent)).toBe(false);
  expect((await change({ model_group: group.groupId })).structuredContent).toMatchObject({ ok: true, data: { model_group: "work" } });
  expect(taskModelGroupDetached(store, task)).toBe(false);
});

it("binds an explicit handoff permission change to the original input and reports a partial runtime write", async () => {
  const { store, host, connection, first, create } = await fixture("permission");
  const parent = (await create(randomUUID())).value.sessionId, task = (await create(randomUUID())).value.sessionId;
  const owner = vi.fn();
  vi.spyOn(host, "captureOwnerInputConnection").mockReturnValue({ connection, assertCurrent: owner });
  const approve = vi.fn(async () => true);
  const helper = new SessionHelperToolBridgeProvider({ store, host: () => host, approveRuntimePermission: approve });
  const current = () => host.getSessionRuntimeControl(task);
  const initial = current().generation;
  const change = (args: object) => helper.callTool("call_tool", { name: "set_session_runtime", args: { session_id: task,
    expected_generation: current().generation, permission_mode: "auto", ...args } }, undefined, {
    sessionId: parent, targetId: "target", generation: store.getSession(parent).descriptor.binding.generation,
    assertCurrent: () => {}, localProductScope: true, assertNativeRoot: () => {},
    inputQueueItem: { id: "original", runId: "run", attemptId: "attempt" }
  });
  const write = vi.spyOn(first, "setPermissionMode");
  expect((await change({ permission_mode: "acceptEdits", effort: "medium" })).structuredContent)
    .toMatchObject({ ok: false, errorCode: "UNSUPPORTED_CAPABILITY" });
  const policy = vi.spyOn(host, "hasLocalAgentVisibleRuntime").mockReturnValue(true);
  expect((await change({})).structuredContent).toMatchObject({ ok: false, errorCode: "UNSUPPORTED_CAPABILITY" });
  policy.mockRestore();
  expect((await change({ model_group: null })).isError).toBe(true);
  expect((await change({ expected_generation: 987 })).isError).toBe(true);
  expect(approve).not.toHaveBeenCalled();
  expect(current().generation).toBe(initial);
  approve.mockImplementationOnce(async () => { owner.mockImplementation(() => { throw new Error("owner retired"); }); return true; });
  expect((await change({})).isError).toBe(true);
  expect(write).not.toHaveBeenCalled();
  owner.mockReset();
  write.mockRejectedValueOnce(new Error("Permission failed"));
  const failed = await change({ effort: "medium" });
  expect(failed.structuredContent, JSON.stringify(failed.structuredContent)).toMatchObject({ ok: false, errorCode: "INTERNAL" });
  expect(JSON.stringify(failed.structuredContent)).toContain("permission_mode");
  expect(write.mock.calls.map(([mode]) => mode)).toEqual(["auto", "ask"]);
  expect(current().generation).toBe(initial + 1);
  expect(store.getSession(task).descriptor.permissionMode).toBe("ask");
  expect((await change({})).structuredContent).toMatchObject({ ok: true, data: { permission_mode: "auto", generation: initial + 1 } });
  expect((await change({ permission_mode: "ask" })).structuredContent).toMatchObject({ ok: true, data: { permission_mode: "ask" } });
  expect(approve).toHaveBeenCalledTimes(3);
  expect(store.getSession(task).descriptor.permissionMode).toBe("ask");
});

it("binds the selected Worker route before its first assignment through RPC and the Lead tool", async () => {
  const f = await fixture(true);
  const leadId = (await f.create("worker-group-lead")).value.sessionId;
  const lead = f.store.getSession(leadId).descriptor;
  const sources = f.groups.taskModels.list().sources;
  const localVision = sources.find(row => row.source?.backendId === f.first.id && row.source.modelId === "multimodal")!.source!;
  const otherBackend = sources.find(row => row.source?.backendId === f.second.id && row.source.modelId === "text")!.source!;
  const groupId = "review/models";
  f.groups.taskModels.save(0n, [message(contract.TaskModelGroupSchema, {
    groupId, name: "Review", strategy: contract.TaskModelGroupStrategy.ORDERED, effortId: "high",
    candidates: [{ source: otherBackend }, { source: localVision }]
  })]);
  const manager = new CollaborationGoalManager({ store: f.store, sessionHost: f.host, readSettings: () => DEFAULT_COLLABORATION_SETTINGS });
  try {
    const { goal } = manager.createGoal({ operationId: "worker-group-goal", leadSessionId: leadId,
      expectedSessionGeneration: lead.binding.generation, title: "Review", objective: "Check the selected route." });
    const rpc = createClient(contract.CollaborationService, createRouterTransport(router =>
      router.service(contract.CollaborationService, createCollaborationConnectService(manager, () => f.connection))));
    const start = vi.spyOn(f.first, "createSession");
    const otherStart = vi.spyOn(f.second, "createSession");
    const ready = await rpc.createCollaborationWorker({ operationId: "idle-group-worker", goalId: goal.id,
      callerLeadSessionId: leadId, expectedGoalRevision: { value: goal.revision }, label: "Idle", role: "review",
      targetId: lead.targetId, permissionMode: contract.PermissionMode.ASK, taskModelGroupId: groupId });
    const profile = { backendId: f.first.id, providerId: "vision", modelId: "multimodal", effort: "high" };
    expect(ready.worker?.route).toMatchObject({ ...profile, taskModelGroupId: groupId });
    expect(ready.tree?.workers[0]?.route).toEqual(ready.worker?.route);
    expect(f.groups.taskModels.binding(ready.worker!.sessionId!)).toMatchObject({ groupId, rotationCommitted: false });
    expect(f.store.listQueueItems({ sessionId: ready.worker!.sessionId! })).toHaveLength(0);

    const bridge = new CollaborationToolBridgeProvider({ store: f.store, manager });
    const invoke = (args: Record<string, unknown>, seed: string) => bridge.callTool("call_tool", { name: "create_worker", args }, undefined, {
      sessionId: lead.id, targetId: lead.targetId, generation: lead.binding.generation, effectIdentity: seed.repeat(64)
    });
    const request = { label: "Reviewer", role: "review", assignment: "Read the assigned change.", model_group: groupId };
    const enqueue = f.host.enqueueServiceInput.bind(f.host);
    const firstAssignment = vi.spyOn(f.host, "enqueueServiceInput").mockImplementationOnce(input => {
      expect(input.prompt.text).toBe(request.assignment);
      expect(f.store.findCollaborationWorkerBySession(input.sessionId)).toMatchObject(profile);
      expect(f.groups.taskModels.binding(input.sessionId)).toMatchObject({
        groupId, source: { sourceKey: localVision.sourceKey, providerId: "vision" }, rotationCommitted: false
      });
      return enqueue(input);
    });
    const result = await invoke(request, "a");
    expect(result.isError, JSON.stringify(result.structuredContent)).toBe(false);
    expect(result.structuredContent?.["data"]).toMatchObject({ worker: { route: { model_group: groupId, model_id: "multimodal" } } });
    const worker = f.store.listCollaborationWorkers({ goalId: goal.id }).find(row => row.label === request.label)!;
    expect(f.groups.taskModels.binding(worker.sessionId!)?.rotationCommitted).toBe(true);
    expect(start.mock.calls.map(([options]) => [options.providerId, options.modelId, options.effort]))
      .toEqual([["vision", "multimodal", "high"], ["vision", "multimodal", "high"]]);
    expect(otherStart).not.toHaveBeenCalled();
    expect((await invoke(request, "a")).isError).toBe(false);
    expect((await invoke({ ...request, model_group: "different" }, "a")).isError).toBe(true);
    expect(firstAssignment).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledTimes(2);
    await until(() => f.store.listQueueItems({ sessionId: worker.sessionId! })[0]?.state === "completed");
    expect(f.store.listQueueItems({ sessionId: worker.sessionId! })).toHaveLength(1);

    const plain = await invoke({ label: "Plain", role: "review" }, "b");
    expect(plain.isError, JSON.stringify(plain.structuredContent)).toBe(false);
    const inherited = f.store.listCollaborationWorkers({ goalId: goal.id }).find(row => row.label === "Plain")!;
    expect(inherited).toMatchObject({ providerId: lead.providerId, modelId: lead.modelId, effort: lead.effort });
    expect(f.groups.taskModels.binding(inherited.sessionId!)).toBeUndefined();
  } finally { await manager.close(); }
});

it("binds a Worker model group at its exact revision, rotates once and releases it on a direct selection", async () => {
  const f = await fixture(true);
  const lead = f.store.getSession((await f.create("runtime-group-lead")).value.sessionId).descriptor;
  const { config, image, preview } = taskModelGroup(f, contract.TaskModelGroupStrategy.ROUND_ROBIN);
  const manager = new CollaborationGoalManager({ store: f.store, sessionHost: f.host, readSettings: () => DEFAULT_COLLABORATION_SETTINGS });
  try {
    await manager.initialize();
    const { goal } = manager.createGoal({ operationId: "runtime-group-goal", leadSessionId: lead.id,
      expectedSessionGeneration: lead.binding.generation, title: "Runtime", objective: "Check selection." });
    const { worker } = await manager.createWorker({ operationId: "runtime-group-worker", goalId: goal.id, callerLeadSessionId: lead.id,
      expectedGoalRevision: goal.revision, label: "Reviewer", role: "review", assignment: "",
      route: { targetId: "target", permissionMode: "ask", planMode: false, fastMode: false, providerId: "test", modelId: "text" } });
    const sessionId = worker.sessionId!, read = () => manager.projectWorker(f.store.getCollaborationWorker(worker.id));
    const pick = (expectedGroupRevision: bigint) => f.host.selectRuntimeModelGroup({
      sessionId, workerId: worker.id, groupId: "work", expectedGroupRevision,
      expectedGeneration: f.host.getSessionRuntimeControl(sessionId).generation
    });
    await expect(pick(config.revision + 1n)).rejects.toThrow(/changed/);
    expect(f.groups.taskModels.binding(sessionId)).toBeUndefined();
    await pick(config.revision);
    expect(read()).toMatchObject({ taskModelGroupId: "work", backendId: f.first.id, modelId: "text", effort: "off" });
    expect((await preview()).selected?.source).toEqual(image);
    const select = (patch: { modelGroup?: string; modelId?: string; providerId?: string; backendId?: string }) =>
      manager.setWorkerRuntime({ goalId: goal.id, callerLeadSessionId: lead.id, workerRef: worker.id, patch });
    await select({ modelGroup: "work" });
    expect(read()).toMatchObject({ taskModelGroupId: "work", backendId: f.second.id, modelId: image.modelId, effort: "high" });
    const sent = vi.spyOn(f.second, "send");
    const { dispatch } = await manager.sendMessage({ operationId: "runtime-selected-input", goalId: goal.id, workerId: worker.id,
      callerLeadSessionId: lead.id, expectedSessionGeneration: read().sessionGeneration!, message: "Verify selected group" });
    await until(() => f.store.getRun(f.store.getQueueItem(dispatch.queueItemId!).runId).descriptor.state === "completed");
    expect(sent).toHaveBeenCalledOnce();
    expect(sent.mock.calls[0]![0].text).toContain("Verify selected group");
    expect(read()).toMatchObject({ taskModelGroupId: "work", backendId: f.second.id, modelId: image.modelId, effort: "high" });
    await select({ backendId: f.second.id, providerId: image.providerId, modelId: image.modelId });
    expect(f.groups.taskModels.binding(sessionId)).toBeUndefined();
    expect(read().taskModelGroupId).toBeUndefined();
  } finally { await manager.close(); }
});

it("rejects unavailable Worker groups and rolls back a selection withdrawn during native creation", async () => {
  const f = await fixture(true);
  const leadId = (await f.create("worker-route-fence-lead")).value.sessionId;
  const { text, image, config } = taskModelGroup(f, contract.TaskModelGroupStrategy.ORDERED);
  const group = (groupId: string, source: typeof text) => message(contract.TaskModelGroupSchema, {
    groupId, name: groupId, strategy: contract.TaskModelGroupStrategy.ORDERED, candidates: [{ source }]
  });
  const saved = f.groups.taskModels.save(config.revision, [group("outside", image), group("inside", text)]);
  const manager = new CollaborationGoalManager({ store: f.store, sessionHost: f.host, readSettings: () => DEFAULT_COLLABORATION_SETTINGS });
  try {
    const { goal } = manager.createGoal({ operationId: "worker-route-fence-goal", leadSessionId: leadId,
      expectedSessionGeneration: f.store.getSession(leadId).descriptor.binding.generation, title: "Routes", objective: "Check admission." });
    const createWorker = (id: string) => manager.createWorker({ operationId: `create-${id}`, goalId: goal.id, callerLeadSessionId: leadId,
      expectedGoalRevision: f.store.getCollaborationGoal(goal.id).revision, taskModelGroupId: id, label: id, role: "review",
      assignment: "Review the changes.", route: { targetId: "target", permissionMode: "ask", planMode: false, fastMode: false } });
    const nativeCreate = f.first.createSession.bind(f.first);
    const start = vi.spyOn(f.first, "createSession"), otherStart = vi.spyOn(f.second, "createSession");
    const enqueue = vi.spyOn(f.host, "enqueueServiceInput");
    await expect(createWorker("missing")).rejects.toThrow();
    await expect(createWorker("outside")).rejects.toThrow();
    expect(start).not.toHaveBeenCalled();
    expect(otherStart).not.toHaveBeenCalled();

    const close = vi.spyOn(f.first, "closeSession");
    start.mockImplementationOnce(async (...args) => {
      const binding = await nativeCreate(...args);
      f.groups.taskModels.save(saved.revision, []);
      return binding;
    });
    await expect(createWorker("inside")).rejects.toThrow();
    expect(start).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
    expect(enqueue).not.toHaveBeenCalled();
    expect(f.store.listSessions({ includeArchived: true }).map(row => row.descriptor.id)).toEqual([leadId]);
    expect(f.store.listCollaborationWorkers({ goalId: goal.id }).every(row => row.runtimeReleased && !row.sessionId)).toBe(true);
  } finally { await manager.close(); }
});

it("rotates across exact accounts and Backends after first input, and binds the picked model to the task", async () => {
  const f = await fixture(true);
  const group = taskModelGroup(f, contract.TaskModelGroupStrategy.ROUND_ROBIN);
  const firstStart = vi.spyOn(f.first, "createSession"), secondStart = vi.spyOn(f.second, "createSession");
  expect((await group.preview()).selected?.source).toEqual(group.text);
  expect((await group.preview(true)).selected?.source).toEqual(group.image);
  const firstId = (await group.create("start-group-first")).value.sessionId;
  expect(firstStart.mock.calls[0]?.[0]).toMatchObject({ providerId: "test", modelId: "text" });
  expect(firstStart.mock.calls[0]?.[0].effort).toBeUndefined();
  expect((await group.preview()).selected?.source).toEqual(group.text);
  const queued = f.send(firstId, "first-group-input");
  await until(() => f.store.getQueueItem(queued.queueItemId).state === "completed");
  expect((await group.preview()).selected?.source).toEqual(group.image);
  const second = await group.create("start-group-second");
  expect(secondStart.mock.calls[0]?.[0]).toMatchObject({ providerId: "vision", modelId: "multimodal", effort: "high" });
  expect(f.store.getSession(second.value.sessionId).descriptor).toMatchObject({
    backendId: f.second.id, providerId: "vision", modelId: "multimodal", targetId: "target"
  });
  expect(f.groups.taskModels.binding(second.value.sessionId)).toMatchObject({
    groupId: "work", source: { backendId: f.second.id, providerId: "vision", modelId: "multimodal" }
  });
  expect((await group.create("start-group-second")).replayed).toBe(true);
  expect(secondStart).toHaveBeenCalledOnce();
  const secondInput = f.send(second.value.sessionId, "second-group-input");
  await until(() => f.store.getQueueItem(secondInput.queueItemId).state === "completed");
  expect((await group.preview()).selected?.source).toEqual(group.text);
  expect((await group.preview(true)).selected?.source).toEqual(group.image);
  const exact = (await f.create("exact-outside-group")).value.sessionId;
  expect(f.groups.taskModels.binding(exact)).toBeUndefined();
  expect(f.store.getSession(exact).descriptor).toMatchObject({ backendId: f.first.id, providerId: "test", modelId: "text" });
});

it("selects a live brand route above the strictest quota reserve and rechecks the exact bound model", async () => {
  const resetAt = Date.now() + 2_000_000;
  let secondLeft = 32;
  const f = await fixture(true, undefined, undefined, async (backendId, providerId) => ({ providerId, observedAt: Date.now(),
    primaryWindow: { usedPercent: 100 - (backendId === "group-first" ? 20 : secondLeft), resetAt, windowMinutes: 300 },
    secondaryWindow: { usedPercent: 1, resetAt: resetAt + 1_000_000, windowMinutes: 10_080 } }));
  const directory = f.groups.sources.bind(f.groups);
  vi.spyOn(f.groups, "sources").mockImplementation(() => directory().map(source => source.providerId === "test"
    ? { ...source, brand: "openai", accessKind: "subscription" } : source));
  const owner = createClient(contract.ProviderGroupService, createRouterTransport(router => router.service(contract.ProviderGroupService,
    createProviderGroupConnectService(f.groups.connectOptions(() => ({ id: "owner", management: true, trust: "owner", assertCurrent() {} }))))));
  const list = await owner.listTaskModelGroups({});
  const route = list.automaticGroups.find(group => group.candidates[0]?.source?.modelId === "text")!;
  const group = { groupId: "manual", name: "Manual", strategy: contract.TaskModelGroupStrategy.ORDERED, reservePercent: 10,
    candidates: [{ source: route.candidates[0]!.source, reservePercent: 30 }] };
  await expect(owner.saveTaskModelGroups({ groups: [group], autoReservePercent: { unknown: 10 } })).rejects.toThrow();
  await expect(owner.saveTaskModelGroups({ groups: [{ ...group, reservePercent: 100 }] })).rejects.toThrow();
  await expect(owner.saveTaskModelGroups({ groups: [{ ...group, candidates: [{ ...group.candidates[0], reservePercent: 0 }] }] })).rejects.toThrow();
  const saved = (await owner.saveTaskModelGroups({ groups: [group], autoReservePercent: { openai: 20 } })).config!;
  expect((await owner.listTaskModelGroups({})).automaticGroups.find(item => item.groupId === route.groupId)?.reservePercent).toBe(20);
  expect(saved).toMatchObject({ autoReservePercent: { openai: 20 }, groups: [{ reservePercent: 10, candidates: [{ reservePercent: 30 }] }] });
  const selection = { groupId: group.groupId, expectedRevision: saved.revision };
  expect((await owner.previewTaskModelGroup({ selection: { ...selection, groupId: route.groupId } })).selected?.source?.backendId).toBe(f.second.id);
  const id = (await f.host.createSession({ operationId: "reserve-session", connection: f.connection, targetId: "target", title: "Grouped",
    taskModelGroup: message(contract.TaskModelGroupSelectionSchema, selection), providerId: "test", modelId: "text", permissionMode: "ask", planMode: false, fastMode: false })).value.sessionId;
  const model = { backendId: f.second.id, providerId: "test", modelId: "text" };
  expect(f.groups.taskModels.boundReserve(id, model)).toBe(30);
  expect(f.groups.taskModels.boundReserve(id, { ...model, backendId: f.first.id })).toBeUndefined();
  secondLeft = 30;
  expect((await owner.previewTaskModelGroup({ selection })).selected).toBeUndefined();
  expect(await f.groups.taskModels.boundQuota(id, new AbortController().signal)).toMatchObject({ limited: true, resetAt });
  await expect(owner.saveTaskModelGroups({ groups: [] })).rejects.toThrow();
  await owner.saveTaskModelGroups({ expectedRevision: saved.revision, groups: [group], autoReservePercent: { openai: 99 } });
  expect(f.groups.taskModels.boundReserve(id, model)).toBe(99);
});

it("selects a live brand route directly or as one slot in a manual group and rechecks the original member at admission", async () => {
  const f = await fixture(true, undefined, "third-backend");
  const directory = f.groups.sources.bind(f.groups);
  let secondEffort = false;
  vi.spyOn(f.groups, "sources").mockImplementation(() => directory().map(source => source.providerId === "test" && source.backendId !== "third-backend"
    ? { ...source, brand: "openai", providerName: "OpenAI", models: [
      ...source.models.map(model => secondEffort && source.backendId === f.second.id ? { ...model, thinkingLevels: [...model.thinkingLevels, "catalog-extra"] } : model),
      { ...source.models[0]!, modelId: "speech-only", declaredOutputModalities: ["audio"] },
      { ...source.models[0]!, modelId: "synth", outputModalities: ["audio"] as const, declaredOutputModalities: ["text", "audio"] },
      { ...source.models[0]!, modelId: "new-format", declaredOutputModalities: ["upstream-format"] }
    ] } : source));
  const owner = createClient(contract.ProviderGroupService, createRouterTransport(router => router.service(contract.ProviderGroupService,
    createProviderGroupConnectService(f.groups.connectOptions(() => ({ id: "owner", management: true, trust: "owner", assertCurrent() {} }))))));
  const list = await owner.listTaskModelGroups({});
  expect(list.config?.groups).toHaveLength(0);
  expect(list.sources.some(row => row.source?.modelId === "speech-only")).toBe(false);
  expect(list.sources.some(row => row.source?.modelId === "synth")).toBe(false);
  expect(list.sources.some(row => row.source?.modelId === "new-format")).toBe(true);
  const automatic = list.automaticGroups.find(group => group.candidates[0]?.source?.modelId === "text")!;
  const route = automatic.candidates[0]!.source!;
  expect(route).toMatchObject({ providerRouteId: "provider-family/openai", backendId: "", providerId: "", modelId: "text" });
  expect((await owner.previewTaskModelGroup({ selection: { groupId: automatic.groupId, expectedRevision: 0n } })).selected?.source?.backendId).toBe(f.first.id);
  const concrete = (backendId: string) => list.sources.find(row => row.source?.backendId === backendId && row.source.providerId === "test" && row.source.modelId === "text")!.source!;
  const vision = list.sources.find(row => row.source?.backendId === f.second.id && row.source.providerId === "vision")!.source!;
  const saved = await owner.saveTaskModelGroups({ expectedRevision: 0n, groups: [
    { groupId: "manual", name: "Manual", effortId: "catalog-extra", strategy: contract.TaskModelGroupStrategy.ROUND_ROBIN,
      candidates: [{ source: route }, { source: concrete(f.first.id) }, { source: concrete("third-backend") }] },
    { groupId: "disabled-route", name: "Disabled route", strategy: contract.TaskModelGroupStrategy.ROUND_ROBIN,
      candidates: [{ source: route, disabled: true }, { source: concrete(f.first.id) }] },
    { groupId: "old-slot", name: "Original routing slot", strategy: contract.TaskModelGroupStrategy.ROUND_ROBIN,
      candidates: [{ source: vision }, { source: route }, { source: concrete("third-backend") }] }
  ] });
  const selection = message(contract.TaskModelGroupSelectionSchema, { groupId: "manual", expectedRevision: saved.config!.revision });
  expect((await owner.previewTaskModelGroup({ selection: { ...selection, groupId: "disabled-route" } })).selected?.source?.backendId).toBe(f.first.id);
  for (const lastSlot of [route, undefined]) {
    const recovered = await f.groups.taskModels.resolve({ ...selection, groupId: "old-slot" }, {
      signal: new AbortController().signal, lastPicked: concrete(f.first.id), ...(lastSlot === undefined ? {} : { lastSlot }),
      accepts: source => source.providerId !== "test" || source.backendId === "third-backend"
    });
    expect(recovered?.source.backendId).toBe("third-backend");
  }
  secondEffort = true;
  expect(await owner.previewTaskModelGroup({ selection })).toMatchObject({ effortId: "catalog-extra", selected: { source: { backendId: f.second.id } } });
  secondEffort = false;
  const captured = (await f.groups.taskModels.resolve(selection, { signal: new AbortController().signal }))!;
  const access = (backendId: string, enabled: boolean) => writeBackendModelAccess(f.store, backendId,
    message(contract.BackendModelAccessUpdateSchema, { providerId: "test", modelId: "text", enabled }));
  access(f.first.id, false);
  expect(() => captured.assertCurrent()).toThrow();
  expect((await owner.previewTaskModelGroup({ selection })).selected?.source?.backendId).toBe(f.second.id);
  access(f.first.id, true);
  const id = (await f.host.createSession({ operationId: "create-provider-family", connection: f.connection, targetId: "target", title: "Grouped",
    taskModelGroup: selection, providerId: "test", modelId: "text", permissionMode: "ask", planMode: false, fastMode: false })).value.sessionId;
  expect(f.groups.taskModels.binding(id)).toMatchObject({ source: { backendId: f.first.id }, selectedSlot: { providerRouteId: route.providerRouteId } });
  const input = f.send(id, "run-on-first-source");
  await until(() => f.store.getQueueItem(input.queueItemId).state === "completed");
  expect((await owner.previewTaskModelGroup({ selection })).selected?.source?.backendId).toBe("third-backend");
  access(f.first.id, false); access(f.second.id, false);
  const refreshed = await owner.listTaskModelGroups({});
  expect(refreshed.sources.find(row => row.source?.providerRouteId === route.providerRouteId && row.source?.modelId === route.modelId)?.available).toBe(false);
  expect((await owner.previewTaskModelGroup({ selection })).selected?.source?.backendId).toBe("third-backend");
  expect(f.store.getSession(id).descriptor.backendId).toBe(f.first.id);
});

it("lends only the exact authorized ACP model to a live provider family and rechecks both owners", async () => {
  const f = await fixture(true);
  const physical = f.groups.sources().filter(source => source.providerId === "test");
  const original = physical.find(source => source.backendId === f.first.id)!;
  const engine = physical.find(source => source.backendId === f.second.id)!;
  const model = original.models.find(item => item.modelId === "text")!;
  const provider = { ...original, brand: "openai", providerName: "Original", models: [
    { ...model, displayName: "Original Text", supportsImages: false }, { ...model, modelId: "other", logicalId: "other" }
  ] };
  const plugin = { ...engine, agentKind: "plugin-acp", providerName: "Plugin", models: [
    { ...model, modelId: "engine/TEXT", logicalId: undefined, displayName: "Alternate name", supportsImages: true },
    ...["unique", "default", "engine/path/text", "text-long"].map(modelId => ({ ...model, modelId, logicalId: undefined }))
  ] };
  const routeFor = (sources: typeof physical, disabled = "") => [...taskProviderRoutes(sources, (source, item) =>
    source.key !== disabled && item.modelId !== disabled).values()].filter(route => route.listed);
  expect(routeFor([plugin])).toEqual([]);
  expect(routeFor([plugin, provider], "engine/TEXT")).toEqual([]);
  expect(routeFor([plugin, provider], provider.key)).toEqual([]);
  expect(routeFor([{ ...plugin, available: false }, provider])).toEqual([]);
  expect(routeFor([{ ...plugin, kind: "share" }, provider])).toEqual([]);
  expect(routeFor([{ ...plugin, kind: "device", remotelyEnabled: false }, provider])).toEqual([]);
  expect(routeFor([{ ...plugin, agentKind: "pi" }, provider])).toEqual([]);
  const paired = routeFor([{ ...plugin, kind: "device", remotelyEnabled: true }, provider]);
  expect(paired.map(row => row.reference.modelId)).toEqual(["text", "other"]);
  expect(paired[1]!.members).toHaveLength(1);
  let live = [plugin, provider] as typeof physical;
  vi.spyOn(f.groups, "sources").mockImplementation(() => live);
  const owner = createClient(contract.ProviderGroupService, createRouterTransport(router => router.service(contract.ProviderGroupService,
    createProviderGroupConnectService(f.groups.connectOptions(() => ({ id: "owner", management: true, trust: "owner", assertCurrent() {} }))))));
  const listed = await owner.listTaskModelGroups({});
  const merged = listed.sources.find(row => row.source?.providerRouteId && row.source.modelId === "text")!;
  expect(merged).toMatchObject({ providerName: "Original", modelName: "Original Text", supportsImages: true, routeMembers: [
    { source: { backendId: provider.backendId, modelId: "text" }, sameModelsOnly: false },
    { source: { backendId: plugin.backendId, modelId: "engine/TEXT" }, sameModelsOnly: true }
  ] });
  expect(listed.sources.filter(row => !row.source?.providerRouteId).every(row => !row.routeMembers.length)).toBe(true);
  const groupId = listed.automaticGroups.find(group => group.candidates[0]?.source?.modelId === "text")!.groupId;
  const selection = message(contract.TaskModelGroupSelectionSchema, { groupId, hasImages: true });
  const result = await f.groups.taskModels.resolve(selection, { signal: new AbortController().signal });
  expect(result?.profile).toMatchObject({ backendId: plugin.backendId, modelId: "engine/TEXT" });
  result!.assertCurrent();
  live = [plugin];
  expect(() => result!.assertCurrent()).toThrow();
  expect((await owner.listTaskModelGroups({})).automaticGroups).toEqual([]);
  live = [provider];
  expect(() => result!.assertCurrent()).toThrow();
});

it("weighs a visible task group with exact owner capacity, restoring its cycle only after short quota returns", async () => {
  const hour = 3600_000, now = Date.now();
  let blocked = false, revoked = false, rotate = false, management = true;
  const read = vi.fn(async (backendId: string, providerId: string) => {
    const large = backendId === "group-first";
    if (rotate) revoked = true;
    return { providerId, observedAt: now, planType: large ? "pro" : "plus",
      primaryWindow: { usedPercent: blocked ? 100 : 80, windowMinutes: 300, resetAt: now + hour },
      secondaryWindow: { usedPercent: large ? 20 : 90, windowMinutes: 10080, resetAt: now + (large ? 72 : 24) * hour,
        capacity: { status: "ready" as const, fullUsd: large ? 1200 : 300, fullTokens: large ? 2400_000_000 : 600_000_000,
          updatedAt: now, sampleCount: 3, observedDeltaPercent: 18, requiredDeltaPercent: 10, currentWindowUsd: 99, currentWindowTokens: 800, cacheReadRatio: .8 } } };
  });
  const f = await fixture(true, undefined, undefined, read), directory = f.groups.sources.bind(f.groups);
  vi.spyOn(f.groups, "sources").mockImplementation(() => directory().map(source => source.providerId !== "test" ? source
    : { ...source, brand: "openai", accessKind: "subscription", assertCurrent: () => { if (revoked) throw new Error("revoked"); source.assertCurrent(); } }));
  const owner = createClient(contract.ProviderGroupService, createRouterTransport(router => router.service(contract.ProviderGroupService,
    createProviderGroupConnectService(f.groups.connectOptions(() => ({ id: "owner", management, trust: "owner", assertCurrent() {} }))))));
  const result = () => owner.listTaskModelGroups({ includeCapacity: true });
  const readGroup = async () => {
    const res = await result(), id = res.automaticGroups.find(group => group.candidates[0]?.source?.modelId === "text")!.groupId;
    return res.quotas.find(row => row.groupId === id);
  };
  expect((await owner.listTaskModelGroups({})).quotas).toEqual([]);
  expect(read).not.toHaveBeenCalled();
  expect(await readGroup()).toMatchObject({ accountCount: 2, measuredCount: 2, availablePercent: 66, cyclePercent: 66,
    shortBlocked: false, remainingUsd: 990, fullUsd: 1500, usableTokens: 1980_000_000 });
  expect(read).toHaveBeenCalledTimes(2);
  blocked = true;
  const empty = await readGroup();
  expect(empty).toMatchObject({ availablePercent: 0, cyclePercent: 66, shortBlocked: true, usableTokens: 0 });
  expect(empty?.recovery.map(wave => [wave.atMs, wave.deltaPercent, wave.projectedPercent])).toEqual([
    [now + hour, 66, 66], [now + 24 * hour, 18, 84], [now + 72 * hour, 16, 100]
  ]);
  management = false;
  await expect(result()).rejects.toThrow(/permission_denied/i);
  const ordinary = await owner.getProviderSchedulingState({ key: f.key });
  expect(ordinary.accountUsage?.secondaryWindow?.capacity).toBeUndefined();
  expect(ordinary.capacityWeights).toEqual([]);
  const paired = await owner.getProviderSchedulingState({ key: f.key, includeCapacityWeights: true });
  expect(paired.capacityWeights).toMatchObject([{ secondary: true, fullUsd: 1200 }]);
  expect(JSON.stringify(paired, (_, value) => typeof value === "bigint" ? String(value) : value)).not.toMatch(/cacheReadRatio|sampleCount|currentWindowUsd/);
  rotate = true;
  await expect(owner.getProviderSchedulingState({ key: f.key, includeCapacityWeights: true })).rejects.toThrow();
  revoked = false; management = true;
  await expect(result()).rejects.toThrow();
});

it("returns only live owner quota pools on explicit request and never publishes their equality proof", async () => {
  const f = await fixture(true), base = f.groups.sources().find(source => source.backendId === f.first.id && source.providerId === "test")!;
  const proof = "4".repeat(64), local = { ...base, accessKind: "subscription", nativeBackendInstanceGeneration: 3, subscriptionSourceKey: proof };
  let allowed = true, management = true;
  const paired = { ...local, kind: "device" as const, key: "paired", nodeId: "other", backendId: "paired",
    nativeBackendId: "native", nativeBackendInstanceGeneration: 7, assertCurrent() { if (!allowed) throw new Error("revoked"); } };
  const rows = [local, paired, { ...paired, kind: "share" as const, key: "share" },
    { ...paired, key: "disabled", remotelyEnabled: false }, { ...paired, key: "another", subscriptionSourceKey: "5".repeat(64) },
    { ...paired, key: "unknown", subscriptionSourceKey: undefined }, { ...paired, key: "group", remoteGroup: true },
    { ...paired, key: "unavailable", available: false }, { ...paired, key: "key", accessKind: "api-key" }];
  vi.spyOn(f.groups, "sources").mockImplementation(() => rows);
  const owner = createClient(contract.ProviderGroupService, createRouterTransport(router => router.service(contract.ProviderGroupService,
    createProviderGroupConnectService(f.groups.connectOptions(() => ({ id: "owner", management, trust: "owner", assertCurrent() {} }))))));
  const read = () => owner.listTaskModelGroups({ includeSubscriptionPools: true });
  expect((await owner.listTaskModelGroups({})).subscriptionPools).toEqual([]);
  const catalog = await read();
  expect(catalog.subscriptionPools).toMatchObject([{ routes: [
    { nodeId: local.nodeId, backendId: local.backendId, nativeBackendId: local.nativeBackendId, providerId: "test", instanceGeneration: 3n },
    { nodeId: "other", backendId: "paired", nativeBackendId: "native", providerId: "test", instanceGeneration: 7n }
  ] }]);
  expect(JSON.stringify(catalog, (_, value) => typeof value === "bigint" ? String(value) : value)).not.toContain(proof);
  allowed = false;
  expect((await read()).subscriptionPools).toEqual([]);
  management = false;
  await expect(read()).rejects.toThrow(/permission_denied/i);
});

it("keeps unique paired models and unknown or shared accounts while removing a proven duplicate for the common model", async () => {
  const f = await fixture(true), base = f.groups.sources().find(source => source.backendId === f.first.id && source.providerId === "test")!;
  const model = base.models[0]!, proof = "1".repeat(64), sharedModel = { ...model, modelId: "chatgpt/common" };
  const local = { ...base, brand: "openai", subscriptionSourceKey: proof, models: [sharedModel] };
  const paired = { ...local, key: "paired", kind: "device" as const, models: [{ ...model, modelId: "common" }, { ...model, modelId: "unique" }] };
  const unknown = { ...paired, key: "unknown", subscriptionSourceKey: undefined, models: [sharedModel] };
  const share = { ...paired, key: "share", kind: "share" as const, models: [sharedModel] };
  const custom = { ...unknown, key: "custom", providerName: "OpenAI", brand: undefined };
  const routes = [...taskProviderRoutes([paired, unknown, share, custom, local], () => true).values()];
  expect(routes.find(route => route.reference.modelId === "common")?.members.map(member => member.source.key)).toEqual([base.key, "unknown", "share"]);
  expect(routes.find(route => route.reference.modelId === "unique")?.members.map(member => member.source.key)).toEqual(["paired"]);
  expect([...taskProviderRoutes([paired, local], (source, model) => source !== paired || model.modelId !== "unique").values()].every(route => !route.listed)).toBe(true);
  const only = [...taskProviderRoutes([paired, local], source => source !== local).values()].find(route => route.reference.modelId === "common");
  expect(only?.members.map(member => member.source.key)).toEqual(["paired"]);
  vi.spyOn(f.groups, "sources").mockReturnValue([paired, local]);
  const scoped = await f.groups.taskModels.resolve(message(contract.TaskModelGroupSelectionSchema, { groupId: only!.groupId }), {
    signal: new AbortController().signal, accepts: source => source.key === "paired" });
  expect(scoped?.source.key).toBe("paired");
  const differentiated = { ...paired, models: [{ ...sharedModel, supportsFastMode: true, thinkingLevels: [...sharedModel.thinkingLevels, "extended"] }] };
  for (const extra of [differentiated, { ...paired, agentKind: "pi", models: [sharedModel] }]) {
    const common = [...taskProviderRoutes([extra, local], () => true).values()].find(route => route.reference.modelId === "common");
    expect(common?.members.map(member => member.source.key)).toEqual([base.key, "paired"]);
  }
  const settings = { id: "my-custom-id", baseUrl: "https://api.openai.com/v1", api: "openai-responses" as const, models: [{ id: "common" }] };
  expect(configuredPublicProviderFamily(settings)).toBe("openai");
  expect(configuredPublicProviderFamily({ ...settings, baseUrl: "https://api.z.ai/api/anthropic" })).toBe("zai");
  expect(configuredPublicProviderFamily({ ...settings, baseUrl: "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1" })).toBe("alibaba");
  expect(configuredPublicProviderFamily({ ...settings, id: "openai", baseUrl: "https://custom.example/v1" })).toBeUndefined();
  expect(configuredPublicProviderFamily({ ...settings, baseUrl: "http://127.0.0.1:1234/v1" })).toBeUndefined();
  expect(configuredPublicProviderFamily({ ...settings, models: [...settings.models, { id: "elsewhere", baseUrl: "https://custom.example/v1" }] })).toBeUndefined();
});

function groupedScheduleSnapshot(fallback?: { providerId: string; modelId: string; effort?: string }) {
  return withScheduleExtensionSnapshot({ taskModelGroupId: "work", permissionMode: "ask", planMode: false,
    useWorktree: false, refreshWorktreeRemote: false, extraDirectoryIds: [], ...fallback }, defaultScheduleExtensionSnapshot());
}

it.each([true, false])("resolves Partner and persistent Schedule groups on their owner with a saved fallback %s", async savedFallback => {
  const f = await fixture(true);
  const group = taskModelGroup(f, contract.TaskModelGroupStrategy.ROUND_ROBIN);
  const partner = { operationId: "partner-group-first", serviceKind: "partner" as const, targetId: "target", title: "Partner",
    savedModelGroupId: "work", providerId: "test", modelId: "text", fastMode: false, planMode: false, permissionMode: "ask" as const };
  const first = await f.host.createServiceSession(partner);
  expect(f.groups.taskModels.binding(first.value.sessionId)?.source.backendId).toBe(f.first.id);
  expect((await f.host.createServiceSession(partner)).replayed).toBe(true);
  expect((await group.preview()).selected?.source).toEqual(group.image);
  f.store.upsertSchedule({ id: "grouped-schedule", backendId: f.first.id, targetId: "target", sessionMode: "persistent",
    name: "Grouped job", kind: "manual", timezone: "UTC", enabled: true, prompt: prompt("Run once"),
    executionSnapshot: groupedScheduleSnapshot(savedFallback ? { providerId: "test", modelId: "text" } : undefined),
    overlapPolicy: "queue", misfirePolicy: "run_once" });
  const scheduler = new ScheduleCoordinator(f.store, f.host);
  try {
    const result = await scheduler.runNowWithResult("grouped-schedule", "group-fire");
    expect(result.status, JSON.stringify(f.store.findScheduleRunByRunId(result.runId)?.detail)).toBe("queued");
    const session = f.store.getSession(result.sessionId!).descriptor;
    expect(session).toMatchObject({ targetId: "target", backendId: f.second.id, modelId: "multimodal", automationOrigin: { scheduleId: "grouped-schedule" } });
    expect(f.store.getSchedule("grouped-schedule").sessionId).toBe(session.id);
    expect((await group.preview()).selected?.source).toEqual(group.text);
    await until(() => f.store.findQueueItemByRunId(session.id, result.runId, { includeCleared: true })?.state === "completed");
    const next = await scheduler.runNowWithResult("grouped-schedule", "group-fire-next");
    expect(next).toMatchObject({ status: "queued", sessionId: session.id });
    expect(f.store.findQueueItemByRunId(session.id, next.runId, { includeCleared: true })?.executionOverrides).toMatchObject({ modelId: "multimodal" });
    expect((await group.preview()).selected?.source).toEqual(group.text);
    await until(() => f.store.findQueueItemByRunId(session.id, next.runId, { includeCleared: true })?.state === "completed");
    f.groups.taskModels.save(group.config.revision, []);
    const plain = await f.host.createServiceSession({ ...partner, operationId: "deleted-group-partner" });
    expect(f.store.getSession(plain.value.sessionId).descriptor).toMatchObject({ backendId: f.first.id, modelId: "text" });
    expect(f.groups.taskModels.binding(plain.value.sessionId)).toBeUndefined();
    const nativeStart = vi.spyOn(f.first, "createSession");
    f.store.upsertSchedule({ id: "deleted-group", backendId: f.first.id, targetId: "target", sessionMode: "fresh",
      name: "Deleted group", kind: "manual", timezone: "UTC", enabled: true, prompt: prompt("Use the fallback"),
      executionSnapshot: groupedScheduleSnapshot(savedFallback ? { providerId: "vision", modelId: "multimodal" } : undefined),
      overlapPolicy: "queue", misfirePolicy: "run_once" });
    const fallback = await scheduler.runNowWithResult("deleted-group", "fallback-fire");
    expect(fallback.status, JSON.stringify(f.store.findScheduleRunByRunId(fallback.runId)?.detail)).toBe("queued");
    expect(f.store.getSession(fallback.sessionId!).descriptor).toMatchObject({ targetId: "target", backendId: f.first.id });
    expect(nativeStart).toHaveBeenCalledOnce();
    expect(nativeStart.mock.calls[0]![0].modelId).toBe(savedFallback ? "multimodal" : undefined);
    expect(f.groups.taskModels.binding(fallback.sessionId!)).toBeUndefined();
    await until(() => f.store.findQueueItemByRunId(fallback.sessionId!, fallback.runId, { includeCleared: true })?.state === "completed");
  } finally { scheduler.stop(); }
});

it("keeps a bound group Schedule on its current task even when the saved fallback has an effort and the task has none", async () => {
  const f = await fixture(true);
  taskModelGroup(f, contract.TaskModelGroupStrategy.DRAIN);
  const created = await f.host.createSession({ operationId: "native-default", connection: f.connection,
    targetId: "target", title: "Native task", permissionMode: "ask", planMode: false, fastMode: false });
  const session = f.store.getSession(created.value.sessionId).descriptor;
  expect(session.effort).toBeUndefined();
  f.store.upsertSchedule({ id: "bound-group", backendId: f.first.id, targetId: "target", sessionMode: "bound", sessionId: session.id,
    name: "Bound group", kind: "manual", timezone: "UTC", enabled: true, prompt: prompt("Continue here"),
    executionSnapshot: groupedScheduleSnapshot({ providerId: "vision", modelId: "multimodal", effort: "high" }),
    overlapPolicy: "queue", misfirePolicy: "run_once" });
  const scheduler = new ScheduleCoordinator(f.store, f.host);
  try {
    const result = await scheduler.runNowWithResult("bound-group", "bound-group-fire");
    expect(result, JSON.stringify(f.store.findScheduleRunByRunId(result.runId)?.detail)).toMatchObject({ sessionId: session.id, status: "queued" });
    const item = () => f.store.findQueueItemByRunId(session.id, result.runId, { includeCleared: true });
    expect(item()?.executionOverrides?.effort).toBeUndefined();
    expect(item()?.executionOverrides?.modelId).toBe(session.modelId);
    await until(() => item()?.state === "completed");
    expect(f.store.getSession(session.id).descriptor.backendId).toBe(f.first.id);
  } finally { scheduler.stop(); }
});

it("rechecks a member's exact route after catalog discovery and before admitting new group work", async () => {
  const f = await fixture(), member = f.members.find(row => row.backendId === f.second.id)!;
  const config = f.groups.store.update(f.key, { strategy: "ordered", autoSwitch: true, members: [member] }, 0n);
  const access = (enabled: boolean) => writeBackendModelAccess(f.store, member.backendId,
    message(contract.BackendModelAccessUpdateSchema, { providerId: member.providerId, modelId: "text", enabled }));
  const catalog = () => f.groups.sharedProvider(f.key.backendId, f.key.providerId)!;
  const original = (await f.create("original-group-work")).value.sessionId;
  const binding = f.store.getSession(original).descriptor.binding;
  const captured = catalog();
  expect(captured.models.map(model => model.modelId)).toContain("text");
  const described = await f.second.describe();
  const added = { ...described.models.find(model => model.modelId === "text")!, modelId: "newly-listed", contextWindow: 124_000 };
  vi.spyOn(f.second, "describe").mockResolvedValueOnce({ ...described, models: [...described.models, added] });
  await f.registry.refresh(f.second.id);
  expect(catalog().models).toContainEqual(added);
  const pending = await f.groups.service.assignBeforeStart({ sessionId: "pending-group-work", agentKind: "fake",
    profile: { ...f.key, modelId: "text", fastMode: false } }, new AbortController().signal);
  expect(pending?.member.backendId).toBe(f.second.id);

  access(false);
  expect(catalog().models.map(model => model.modelId)).toEqual(["newly-listed"]);
  // The provider stays connected for admitted work while the pending model selection is retired.
  expect(captured.assertCurrent).not.toThrow();
  expect(() => pending!.assertCurrent()).toThrow();
  pending!.release();
  await expect(f.create("new-work-without-an-enabled-member")).rejects.toThrow();
  expect(f.store.getSession(original).descriptor.binding).toEqual(binding);
  const existingTurn = f.send(original, "keep-original-group-work");
  await until(() => f.store.getQueueItem(existingTurn.queueItemId).state === "completed");
  expect(f.store.getSession(original).descriptor.binding).toEqual(binding);

  const fallback = f.members.find(row => row.backendId === f.first.id)!;
  f.groups.store.update(f.key, { strategy: "ordered", autoSwitch: true, members: [member, fallback] }, config.revision);
  const fresh = (await f.create("new-work-with-an-enabled-member")).value.sessionId;
  expect(f.groups.store.binding(fresh)?.backendId).toBe(f.first.id);
  access(true);
  const restored = (await f.create("restored-route")).value.sessionId;
  expect(f.groups.store.binding(restored)?.backendId).toBe(f.second.id);
});

it("shares smooth Provider group weights between authenticated peer reservations and local Session creation without counting catalog reads or replays", async () => {
  const f = await fixture();
  const members = f.members.map(member => ({ ...member, weight: member.backendId === f.first.id ? 3 : 1, capacity: 8 }));
  f.groups.store.update(f.key, { strategy: "weighted", autoSwitch: false, members }, 0n);
  const client = createClient(contract.ProviderGroupService, createRouterTransport(router => router.service(contract.ProviderGroupService,
    createProviderGroupConnectService(f.groups.connectOptions(() => ({ id: "paired-controller", management: false, trust: "owner", assertCurrent() {} }))))));
  const request = { key: f.key, agentKind: "fake", modelId: "text" };
  const inspect = async () => expect((await client.getProviderGroup(request)).members.map(row => row.memberKey)).toEqual(members.map(member => member.key));
  await inspect(); await inspect();
  const peers = await Promise.all(["one", "two"].map(sessionId => client.pickProviderGroupMember({ ...request, sessionId })));
  expect(peers.map(pick => pick.member?.backendId)).toEqual([f.first.id, f.first.id]);
  await inspect();
  const third = await f.create("weighted-owner-task");
  expect(f.store.getSession(third.value.sessionId).descriptor.backendId).toBe(f.second.id);
  expect((await f.create("weighted-owner-task")).replayed).toBe(true);
  const next = async (id: string) => (await client.pickProviderGroupMember({ ...request, sessionId: id })).member?.backendId;
  expect(await next("four")).toBe(f.first.id); expect(await next("five")).toBe(f.first.id);
  expect(await next("six")).toBe(f.first.id); expect(await next("seven")).toBe(f.second.id);
});

it("applies smooth task-model weights once per adopted input and never advances them on previews", async () => {
  const f = await fixture(true), group = taskModelGroup(f, contract.TaskModelGroupStrategy.WEIGHTED, 3);
  for (const [index, source] of [group.text, group.text, group.image, group.text].entries()) {
    expect((await group.preview()).selected?.source).toEqual(source);
    const id = (await group.create(`weighted-create-${index}`)).value.sessionId;
    expect((await group.preview()).selected?.source).toEqual(source);
    const queued = f.send(id, `weighted-input-${index}`);
    await until(() => f.store.getQueueItem(queued.queueItemId).state === "completed");
    f.groups.taskModels.commitBoundRotation(id);
  }
});

it("retains the last usable drain member after an earlier account recovers", async () => {
  const f = await fixture(true), group = taskModelGroup(f, contract.TaskModelGroupStrategy.DRAIN);
  const read = f.groups.directory.read.bind(f.groups.directory);
  let firstLimited = true;
  vi.spyOn(f.groups.directory, "read").mockImplementation(async (...args) => {
    const status = await read(...args);
    return firstLimited && args[0].backendId === f.first.id ? { ...status, available: false, quota: { limited: true } } : status;
  });
  const id = (await group.create("drain-create")).value.sessionId, queued = f.send(id, "drain-input");
  await until(() => f.store.getQueueItem(queued.queueItemId).state === "completed");
  firstLimited = false;
  expect((await group.preview()).selected?.source).toEqual(group.image);
});

it("uses the tightest live long window for headroom, keeping group order on ties", async () => {
  const f = await fixture(true), group = taskModelGroup(f, contract.TaskModelGroupStrategy.HEADROOM);
  let firstUsed: number | undefined;
  vi.spyOn(f.groups.directory.options.quotas.options, "readLocal").mockImplementation(async member => {
    const used = member.backendId === f.first.id ? firstUsed : 30;
    return used === undefined ? undefined : { providerId: member.providerId, observedAt: Date.now(),
      primaryWindow: { windowMinutes: 300, usedPercent: 96 }, secondaryWindow: { windowMinutes: 10_080, usedPercent: used } };
  });
  expect((await group.preview()).selected?.source).toEqual(group.image);
  firstUsed = 30;
  expect((await group.preview()).selected?.source).toEqual(group.text);
  firstUsed = 31;
  expect((await group.preview()).selected?.source).toEqual(group.image);
});

it("uses a live subscription quota without a reset time for lowest cost and never charges the subscription its listed model price", async () => {
  const f = await fixture(true);
  const current = f.registry.descriptors.bind(f.registry);
  vi.spyOn(f.registry, "descriptors").mockImplementation(() => current().map(backend => backend.id !== f.second.id ? backend : {
    ...backend, providers: [{ providerId: "vision", displayName: "Vision subscription", accessKind: "subscription", accessProduct: "Vision",
      api: "test", authenticationState: "authenticated", loginMethods: [], supportsLogin: false, supportsLogout: false,
      supportsRefresh: false, supportsModelRefresh: false }]
  }));
  f.store.upsertModelPriceOverride({ ownerId: "group-node", backendId: f.first.id, providerId: "test", modelId: "text",
    values: { currencyCode: "USD", input: 1, output: 2, cacheRead: null, cacheWrite: null }, updatedAt: Date.now() });
  const group = taskModelGroup(f, contract.TaskModelGroupStrategy.LOWEST_COST);
  expect((await group.preview()).selected?.source).toEqual(group.text);
  vi.spyOn(f.groups.directory.options.quotas.options, "readLocal").mockImplementation(async member =>
    member.backendId === f.second.id ? { providerId: "vision", observedAt: Date.now(), primaryWindow: { windowMinutes: 300, usedPercent: 20 } } : undefined);
  expect((await group.preview()).selected?.source).toEqual(group.image);
  const created = await group.create("live-subscription-no-reset");
  expect(f.store.getSession(created.value.sessionId).descriptor).toMatchObject({ backendId: f.second.id, targetId: "target", modelId: "multimodal" });
});

it("expands the active Partner group first and visits the original group's other time windows in saved order", async () => {
  const f = await fixture(true), groups = f.groups.taskModels;
  vi.spyOn(groups.options, "now").mockReturnValue(new Date(2026, 10, 20, 10).getTime());
  const sources = groups.list().sources.map(row => row.source!);
  const route = (groupId: string, backendId: string, modelId: string, schedules: { startHour: number; endHour: number; useGroupId: string }[] = []) =>
    message(contract.TaskModelGroupSchema, { groupId, name: groupId, strategy: contract.TaskModelGroupStrategy.ORDERED,
      candidates: [{ source: sources.find(source => source.backendId === backendId && source.modelId === modelId)! }], schedules });
  groups.save(0n, [
    route("base", f.first.id, "text", [{ startHour: 9, endHour: 12, useGroupId: "morning" }, { startHour: 14, endHour: 16, useGroupId: "afternoon" }]),
    route("morning", f.second.id, "text", [{ startHour: 1, endHour: 3, useGroupId: "early" }]),
    route("afternoon", f.first.id, "multimodal"), route("early", f.second.id, "multimodal")
  ]);
  expect(groups.localFallbacks("base")?.map(profile => [profile.backendId, profile.modelId])).toEqual([
    [f.second.id, "text"], [f.first.id, "text"], [f.first.id, "multimodal"], [f.second.id, "multimodal"]
  ]);
});

it("selects a model group on an existing task and holds a new input until the chosen Backend owns it", async () => {
  const f = await fixture(true);
  const group = taskModelGroup(f, contract.TaskModelGroupStrategy.ROUND_ROBIN);
  const sessionId = (await f.create("existing-ordinary-task")).value.sessionId;
  const generation = BigInt(f.store.getSession(sessionId).descriptor.binding.generation);
  const initial = f.host.getSessionRuntimeControl(sessionId).generation;
  const pick = (expectedGeneration: number) => f.host.selectTaskModelGroup({
    sessionId, sessionGeneration: generation, expectedGeneration, selection: group.selection(), assertOwner: () => undefined
  });
  expect(f.host.taskModelGroupSelectionState(sessionId)).toEqual({ taskModelGroupSelectionAvailable: true });
  await pick(initial);
  expect(f.host.taskModelGroupSelectionState(sessionId)).toMatchObject({ taskModelGroupId: "work" });
  expect(f.store.getSession(sessionId).descriptor.binding.generation).toBe(Number(generation));
  await expect(pick(initial)).rejects.toThrow(/changed/u);
  expect((await group.preview()).selected?.source).toEqual(group.image);

  let release!: () => void;
  let reading = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const read = f.groups.directory.read.bind(f.groups.directory);
  const waitForSelection = vi.spyOn(f.groups.directory, "read").mockImplementation(async (...args) => {
    reading = true;
    await gate;
    return read(...args);
  });
  const oldBackend = vi.spyOn(f.first, "send"), chosenBackend = vi.spyOn(f.second, "send");
  const choosing = pick(f.host.getSessionRuntimeControl(sessionId).generation);
  let queued: ReturnType<typeof f.send>;
  try {
    await until(() => reading);
    queued = f.send(sessionId, "input-while-choosing-group", "input while choosing the next group source");
    expect(f.store.getQueueItem(queued.queueItemId).state).toBe("accepted");
    expect(oldBackend).not.toHaveBeenCalled();
  } finally {
    release();
    try { await choosing; }
    finally { waitForSelection.mockRestore(); }
  }
  await until(() => f.store.getQueueItem(queued.queueItemId).state === "completed");
  expect(oldBackend).not.toHaveBeenCalled();
  expect(chosenBackend).toHaveBeenCalledOnce();
  expect(f.store.getSession(sessionId).descriptor).toMatchObject({ backendId: f.second.id, modelId: "multimodal", targetId: "target" });
  expect(f.groups.taskModels.binding(sessionId)?.source).toEqual({ sourceKey: group.image.sourceKey,
    backendId: f.second.id, providerId: "vision", modelId: "multimodal" });
});

it("retains the earliest eligible quota-limited route and its original input through queue admission", async () => {
  const f = await fixture(true);
  const group = taskModelGroup(f, contract.TaskModelGroupStrategy.ORDERED);
  const resetAt = Date.now() + 60_000;
  const ready = new Set<string>();
  vi.spyOn(f.groups.directory, "read").mockImplementation(async (member, request) => {
    const model = f.registry.get(member.backendId).descriptor.models.find(model => model.modelId === request.modelId && model.providerId === member.providerId);
    const limited = !ready.has(member.backendId);
    return { member, available: !limited, reachable: true, model, running: 0, assertCurrent: () => {},
      quota: { limited, ...(limited ? { resetAt: resetAt + (member.backendId === f.first.id ? 10_000 : 0) } : {}) } };
  });
  expect(await group.preview()).toMatchObject({ selected: { source: group.image }, quotaLimited: true, availableAtMs: BigInt(resetAt) });
  const session = (await group.create("wait-on-group")).value.sessionId;
  const send = vi.spyOn(f.second, "send");
  const queued = f.send(session, "exact-group-waiting-input");
  await until(() => f.store.getQueueItem(queued.queueItemId).error?.retryAt === resetAt);
  expect(send).not.toHaveBeenCalled();
  ready.add(f.second.id);
  const clock = vi.spyOn(Date, "now").mockReturnValue(resetAt + 1);
  try {
    f.host.requestQueueDrain(session);
    await until(() => f.store.getQueueItem(queued.queueItemId).state === "completed");
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]?.[0].text).toContain("exact-group-waiting-input");
    expect(f.store.listRuns({ sessionId: session })).toHaveLength(1);
  } finally { clock.mockRestore(); }
});

async function stoppedPluginGroup(code = "USAGE_LIMIT") {
  const reads = vi.fn<NonNullable<ProviderGroupRuntimeOptions["readPluginModel"]>>(async backend => ({
    usesAccounts: true, exhausted: backend === "group-first", fiveHourTight: false, ...(backend === "group-second" && { headroom: 68 })
  }));
  const f = await fixture(false, undefined, undefined, undefined, undefined, reads);
  f.groups.store.update(f.key, { strategy: "ordered", autoSwitch: false, members: f.members }, 0n);
  const sessionId = (await f.create("plugin-group-start")).value.sessionId;
  const first = vi.spyOn(f.first, "send").mockImplementationOnce(async (_input, context) => {
    await context.emit({ type: "error", terminal: true, error: { code, message: code === "USAGE_LIMIT" ? "Quota exhausted" : code,
      phase: "turn", retryable: false, stateMayHaveChanged: false, recovery: "Check the account." } });
    await context.emit({ type: "done", outcome: "failed" });
  });
  const second = vi.spyOn(f.second, "send"), queue = f.send(sessionId, "plugin-owner-input", "private original input");
  await until(() => f.store.getRun(queue.runId).descriptor.state === "failed" && f.store.getQueueItem(queue.queueItemId).state === "failed");
  const signal = new AbortController().signal;
  const request = message(contract.GetTaskModelGroupSwitchRequestSchema, { sessionId, failedRunId: queue.runId,
    sessionGeneration: BigInt(f.store.getSession(sessionId).descriptor.binding.generation), supportsPluginContinuation: true });
  const offer = () => f.host.getTaskModelGroupSwitch(request, signal);
  return { ...f, sessionId, firstSend: first, secondSend: second, queue, request, signal, reads, offer };
}

it.each(["USAGE_LIMIT", "AUTH_REQUIRED"])("waits for the owner's explicit plugin group continuation after %s and never replays their input", async code => {
  const f = await stoppedPluginGroup(code);
  expect(await f.host.getTaskModelGroupSwitch({ ...f.request, supportsPluginContinuation: undefined }, f.signal)).toBeUndefined();
  const reserve = vi.spyOn(f.groups.leases, "reserve");
  const preview = await f.offer();
  expect(preview).toMatchObject({ pluginFromMemberKey: f.members[0]!.key, selected: { source: {
    sourceKey: f.members[1]!.key, backendId: f.second.id, providerId: "test", modelId: "text" } } });
  expect(reserve).not.toHaveBeenCalled(); expect(f.secondSend).not.toHaveBeenCalled();
  const exact = message(contract.TaskModelGroupSwitchSchema, preview!);
  await f.host.applyTaskModelGroupSwitch(exact, () => f.store.authorizeConnection(f.connection.id, f.connection.authKeyDigest));
  await until(() => f.store.findRunByParentId(f.queue.runId)?.descriptor.state === "completed");
  expect(f.firstSend).toHaveBeenCalledOnce(); expect(f.secondSend).toHaveBeenCalledOnce();
  const child = f.store.findRunByParentId(f.queue.runId)!.descriptor;
  expect(child.source).toBe("system");
  const body = f.store.findQueueItemByRunId(f.sessionId, child.id, { includeCleared: true })!.body;
  expect(body).toMatchObject({ text: "Continue from the interrupted response. Do not repeat completed work or side effects.", images: [], files: [], mentions: [] });
  expect(f.groups.store.binding(f.sessionId)?.memberKey).toBe(f.members[1]!.key);
  await expect(f.host.applyTaskModelGroupSwitch(exact, () => {})).rejects.toThrow();
  expect(f.store.listRuns({ sessionId: f.sessionId })).toHaveLength(2);
});

it("rechecks plugin group continuation quota before reservation and fences a changed member or late binding", async () => {
  const f = await stoppedPluginGroup(), preview = await f.offer();
  expect(preview).toBeDefined();
  const exact = message(contract.TaskModelGroupSwitchSchema, preview!);
  const original = f.groups.store.binding(f.sessionId)!;
  await expect(f.host.applyTaskModelGroupSwitch({ ...exact, pluginFromMemberKey: "other" }, () => {})).rejects.toThrow();
  await expect(f.host.applyTaskModelGroupSwitch({ ...exact, expectedRuntimeGeneration: exact.expectedRuntimeGeneration + 1n }, () => {})).rejects.toThrow();
  f.reads.mockResolvedValueOnce({ usesAccounts: true, exhausted: false, fiveHourTight: false });
  expect(await f.offer()).toBeUndefined();
  let destinationReads = 0;
  f.reads.mockImplementation(async backend => ({ usesAccounts: true, exhausted: backend === f.first.id, fiveHourTight: false,
    ...(backend === f.second.id && ++destinationReads === 1 && { headroom: 45 }) }));
  await expect(f.host.applyTaskModelGroupSwitch(exact, () => {})).rejects.toThrow();
  expect(destinationReads).toBe(2);
  expect(f.groups.store.binding(f.sessionId)).toEqual(original);
  f.groups.store.commitBinding(f.sessionId, original, exact.configRevision);
  expect(await f.offer()).toBeUndefined();
  expect(f.secondSend).not.toHaveBeenCalled(); expect(f.store.listRuns({ sessionId: f.sessionId })).toHaveLength(1);
});

it("does not offer plugin group continuation for unrelated terminal errors", async () => {
  const f = await stoppedPluginGroup("INVALID_ARGUMENT");
  expect(await f.offer()).toBeUndefined(); expect(f.reads).not.toHaveBeenCalled();
});

it("keeps implicit effort off for plugin group continuation on an engine with no effort control", async () => {
  const f = await stoppedPluginGroup(), sources = f.groups.sources();
  vi.spyOn(f.groups, "sources").mockImplementation(() => sources.map(source => source.backendId !== f.second.id ? source : {
    ...source, models: source.models.map(model => ({ ...model, thinkingLevels: [] }))
  }));
  const options = { sessionId: f.sessionId, group: f.key, agentKind: "plugin-acp", modelId: "text", ownTask: true,
    pluginSwitch: true, exclude: new Set([f.members[0]!.key]), preview: true };
  const profile = { ...f.key, modelId: "text", fastMode: false, effort: "off" };
  const candidate = await f.groups.router.pick({ ...options, profile }, f.signal);
  expect(candidate.member.key).toBe(f.members[1]!.key); expect(candidate.profile.effort).toBeUndefined();
  expect(() => candidate.commit()).toThrow("preview");
  await expect(f.groups.router.pick({ ...options, profile: { ...profile, effort: "high" } }, f.signal)).rejects.toThrow();
});

it("fences an owner revoked during plugin group continuation and leaves the original failure untouched", async () => {
  const f = await stoppedPluginGroup(), preview = await f.offer();
  expect(preview).toBeDefined();
  const exact = message(contract.TaskModelGroupSwitchSchema, preview!);
  let current = true;
  f.reads.mockImplementation(async backend => {
    if (backend === f.second.id) current = false;
    return { usesAccounts: true, exhausted: backend === f.first.id, fiveHourTight: false, headroom: 45 };
  });
  await expect(f.host.applyTaskModelGroupSwitch(exact, () => { if (!current) throw Error("Controller revoked"); })).rejects.toThrow("revoked");
  expect(f.groups.store.binding(f.sessionId)?.memberKey).toBe(f.members[0]!.key);
  expect(f.secondSend).not.toHaveBeenCalled(); expect(f.store.listRuns({ sessionId: f.sessionId })).toHaveLength(1);
});

it("limits paired plugin group continuation reads to a live scheduling principal and an explicit model request", async () => {
  let current = true;
  const reads = vi.fn<NonNullable<ProviderGroupRuntimeOptions["readPluginModel"]>>(async () => ({ usesAccounts: true,
    exhausted: false, headroom: 34, fiveHourTight: false }));
  const f = await fixture(false, undefined, undefined, undefined, undefined, reads);
  const client = createClient(contract.ProviderGroupService, createRouterTransport(router => router.service(contract.ProviderGroupService,
    createProviderGroupConnectService(f.groups.connectOptions(() => ({ id: "paired", management: false, trust: "owner",
      assertCurrent() { if (!current) throw new Error("Pairing revoked"); } }))))));
  const request = { key: f.key, modelId: "text" };
  expect((await client.getProviderSchedulingState(request)).pluginModel).toBeUndefined();
  expect(reads).not.toHaveBeenCalled();
  await expect(client.getProviderSchedulingState({ key: f.key, includePluginModel: true })).rejects.toMatchObject({ code: Code.InvalidArgument });
  const response = await client.getProviderSchedulingState({ ...request, includePluginModel: true });
  expect(response.pluginModel).toMatchObject({ usesAccounts: true, exhausted: false, headroom: 34 });
  expect(response.accountUsage).toBeUndefined();
  expect(reads).toHaveBeenCalledWith(f.key.backendId, f.key.providerId, "text", expect.any(AbortSignal));
  await expect(client.getTaskModelGroupSwitch({ sessionId: "owner", sessionGeneration: 1n, failedRunId: "failed", supportsPluginContinuation: true }))
    .rejects.toMatchObject({ code: Code.PermissionDenied });
  reads.mockImplementationOnce(async () => { current = false; return { usesAccounts: false, exhausted: false, headroom: 26, fiveHourTight: false }; });
  await expect(client.getProviderSchedulingState({ ...request, includePluginModel: true })).rejects.toThrow();
});

it("offers a same-computer group source for the exact settled quota error and rebinds through the ordinary runtime control", async () => {
  const f = await fixture(true);
  const group = taskModelGroup(f, contract.TaskModelGroupStrategy.ORDERED);
  const sessionId = (await group.create("start-group-quota-switch")).value.sessionId;
  vi.spyOn(f.first, "send").mockImplementationOnce(async (_input, context) => {
    await context.emit({ type: "error", terminal: true, error: { code: "USAGE_LIMIT", message: "Account quota exhausted",
      phase: "turn", retryable: true, stateMayHaveChanged: false, recovery: "Wait for quota." } });
    await context.emit({ type: "done", outcome: "failed" });
  });
  const queue = f.send(sessionId, "failing-model-group-input");
  await until(() => f.store.getRun(queue.runId).descriptor.state === "failed" && f.store.getQueueItem(queue.queueItemId).state === "failed");
  const sessionGeneration = BigInt(f.store.getSession(sessionId).descriptor.binding.generation);
  const request = message(contract.GetTaskModelGroupSwitchRequestSchema, { sessionId, sessionGeneration, failedRunId: queue.runId });
  const offer = await f.host.getTaskModelGroupSwitch(request, new AbortController().signal);
  const exact = message(contract.TaskModelGroupSwitchSchema, offer!);
  expect(exact).toMatchObject({ sessionId, failedRunId: queue.runId, selected: { source: group.image } });
  await expect(f.host.applyTaskModelGroupSwitch({ ...exact, expectedRuntimeGeneration: exact.expectedRuntimeGeneration + 1n }, () => undefined)).rejects.toThrow("offer expired");
  await f.host.applyTaskModelGroupSwitch(exact, () => undefined);
  expect(f.host.getSessionRuntimeControl(sessionId).pending?.profile).toMatchObject({ backendId: f.second.id, providerId: "vision", modelId: "multimodal" });
  expect(f.groups.taskModels.binding(sessionId)?.source).toEqual({
    sourceKey: group.image.sourceKey, backendId: group.image.backendId, providerId: group.image.providerId, modelId: group.image.modelId
  });
  expect(f.store.listRuns({ sessionId })).toHaveLength(1);
  expect(await f.host.getTaskModelGroupSwitch(request, new AbortController().signal)).toBeUndefined();
});

const groupCapacityError = {
  code: "UPSTREAM_OVERLOAD", message: "The provider is at capacity.", phase: "turn",
  retryable: true, stateMayHaveChanged: false, recovery: "Retry the original input."
};

async function rejectAtCapacity(_input: PromptInput, context: AdapterContext): Promise<void> {
  await context.emit({ type: "error", terminal: true, error: groupCapacityError });
  await context.emit({ type: "done", outcome: "failed" });
}

it("keeps an ACP executor continuation on its original route twice before handing off only the continuation", async () => {
  const f = await fixture(true, undefined, undefined, undefined, () => 1);
  const group = taskModelGroup(f, contract.TaskModelGroupStrategy.ORDERED);
  const sessionId = (await group.create("executor-retry")).value.sessionId;
  let progress = false;
  const first = vi.spyOn(f.first, "send").mockImplementation(async (_input, context) => {
    if (!progress) {
      progress = true;
      await context.emit({ type: "message_complete", role: "assistant", blocks: [{ kind: "text", text: "Inspected the file." }] });
    }
    await context.emit({ type: "error", terminal: true, error: {
      code: "ACP_TRANSIENT_EXECUTOR_STEP", message: "Lost a tool step.", phase: "runtime",
      retryable: true, stateMayHaveChanged: false, recovery: ""
    } });
    await context.emit({ type: "done", outcome: "failed" });
  });
  const second = vi.spyOn(f.second, "send");
  f.send(sessionId, "executor-original", "Do the work only once.");
  await until(() => f.store.listRuns({ sessionId }).some(run => run.descriptor.source === "system" && run.descriptor.state === "completed"));
  expect(first.mock.calls.map(([input]) => input.automaticContinuation?.attempt)).toEqual([undefined, 1, 2]);
  expect(second).toHaveBeenCalledOnce();
  const continuations = [...first.mock.calls.slice(1), ...second.mock.calls].map(([input]) => input);
  expect(continuations.map(input => input.automaticContinuation?.attempt)).toEqual([1, 2, 3]);
  expect(continuations.every(input => input.disposition === "follow_up")).toBe(true);
  expect(new Set(continuations.map(input => input.automaticContinuation?.maximumAttempts))).toEqual(new Set([3]));
  expect(f.groups.taskModels.binding(sessionId)?.source.backendId).toBe(f.second.id);
});

it("refreshes a stale ACP catalog twice on the original group member without switching or cooling it", async () => {
  const f = await fixture(true, undefined, undefined, undefined, () => 1);
  const group = taskModelGroup(f, contract.TaskModelGroupStrategy.ORDERED);
  const sessionId = (await group.create("catalog-retry")).value.sessionId;
  const first = vi.spyOn(f.first, "send").mockImplementation(async (_input, context) => {
    await context.emit({ type: "error", terminal: true, error: {
      code: "ACP_TRANSIENT_MODEL_CATALOG", message: "Reload the native catalog.", phase: "runtime",
      retryable: true, stateMayHaveChanged: false, recovery: ""
    } });
    await context.emit({ type: "done", outcome: "failed" });
  });
  const second = vi.spyOn(f.second, "send");
  f.send(sessionId, "catalog-input");
  await until(() => first.mock.calls.length === 3);
  await f.host.currentQueueDrain(sessionId);
  expect(first.mock.calls.map(([input]) => input.automaticContinuation?.attempt)).toEqual([undefined, 1, 2]);
  expect(second).not.toHaveBeenCalled();
  expect(f.groups.taskModels.binding(sessionId)?.source.backendId).toBe(f.first.id);
  expect(f.groups.store.cooling(f.key, Date.now())).toHaveLength(0);
});

it.each([false, true])("replays the original group input once on the first retry (replacement fails %s)", async fails => {
  const delay = vi.fn(() => 1);
  const f = await fixture(true, undefined, undefined, undefined, delay);
  const group = taskModelGroup(f, contract.TaskModelGroupStrategy.ORDERED);
  const sessionId = (await group.create("first-group-retry")).value.sessionId;
  const first = vi.spyOn(f.first, "send").mockImplementationOnce(rejectAtCapacity);
  const second = vi.spyOn(f.second, "send");
  if (fails) second.mockImplementationOnce(rejectAtCapacity);
  const original = f.send(sessionId, "group-retry-original", "Read the notes.\nKeep their exact wording.");
  const rows = () => f.store.listEvents({ sessionId, order: "asc", limit: 1_000 }).flatMap(({ payload }) =>
    payload.type === "runtime_recovery" && payload.sourceRunId === original.runId ? [payload] : []);
  await until(() => rows().some(row => row.state === (fails ? "exhausted" : "succeeded")));
  expect(rows().map(row => row.state)).toEqual(["waiting", "running", fails ? "exhausted" : "succeeded"]);
  expect(rows()[1]).toMatchObject({ routeChanged: true, attempt: 1, maximumAttempts: 1 });
  expect(delay.mock.calls).toEqual([[1]]);
  expect(first).toHaveBeenCalledOnce();
  expect(second).toHaveBeenCalledOnce();
  expect(second.mock.calls[0]![0].text).toContain("Read the notes.\nKeep their exact wording.");
  expect(f.store.listRuns({ sessionId })).toHaveLength(2);
  const child = f.store.findRunByParentId(original.runId)!.descriptor;
  expect(child).toMatchObject({ source: "system", state: fails ? "failed" : "completed" });
  expect(f.store.findQueueItemByRunId(sessionId, child.id)!.body).toEqual({
    ...f.store.getQueueItem(original.queueItemId).body,
    automaticContinuation: { recoveryId: rows()[0]!.recoveryId, sourceRunId: original.runId, attempt: 1, maximumAttempts: 1, sessionTotal: 1 }
  });
  expect(f.groups.taskModels.binding(sessionId)?.source.backendId).toBe(f.second.id);
});

it.each(["policy", "mixed diagnostic", "ambiguous", "nonretryable", "partial output", "tool"] as const)(
  "leaves a bound input with the owner after %s", async kind => {
    const delay = vi.fn(() => 1);
    const f = await fixture(true, undefined, undefined, undefined, delay);
    const group = taskModelGroup(f, contract.TaskModelGroupStrategy.ORDERED);
    const sessionId = (await group.create("unsafe-group-retry")).value.sessionId;
    vi.spyOn(f.first, "send").mockImplementationOnce(async (_input, context) => {
      if (kind === "partial output") await context.emit({ type: "text_delta", blockId: "reply", delta: "Started" });
      if (kind === "tool") await context.emit({ type: "tool_start", callId: "call", name: "write", input: "{}" });
      await context.emit({ type: "error", terminal: true, error: { ...groupCapacityError,
        ...(kind === "policy" && { code: "CONTENT_POLICY", message: "Content policy rejected the request (503)." }),
        ...(kind === "mixed diagnostic" && { message: "The provider is at capacity. Request blocked by security policy." }),
        ...(kind === "ambiguous" && { stateMayHaveChanged: true }),
        ...(kind === "nonretryable" && { retryable: false }) } });
      await context.emit({ type: "done", outcome: "failed" });
    });
    const second = vi.spyOn(f.second, "send");
    const original = f.send(sessionId, "unsafe-original");
    await until(() => f.store.getRun(original.runId).descriptor.state === "failed");
    await f.host.currentQueueDrain(sessionId);
    expect(delay).not.toHaveBeenCalled();
    expect(second).not.toHaveBeenCalled();
    expect(f.store.findRunByParentId(original.runId)).toBeUndefined();
    expect(f.groups.taskModels.binding(sessionId)?.source.backendId).toBe(f.first.id);
  });

it.each(["revoke", "rebind"] as const)("fences a %s during automatic source resolution", async change => {
  const f = await fixture(true, undefined, undefined, undefined, () => 1);
  const group = taskModelGroup(f, contract.TaskModelGroupStrategy.ORDERED);
  const sessionId = (await group.create("fenced-group-retry")).value.sessionId;
  const resolve = f.groups.taskModels.resolve.bind(f.groups.taskModels);
  const originalChoice = await resolve(group.selection(), { signal: new AbortController().signal });
  vi.spyOn(f.groups.taskModels, "resolve").mockImplementationOnce(async (...args) => {
    const replacement = await resolve(...args);
    if (change === "revoke") f.store.revokeConnection(f.connection.id);
    else originalChoice!.bind(sessionId, true);
    return replacement;
  });
  const first = vi.spyOn(f.first, "send").mockImplementationOnce(rejectAtCapacity);
  const second = vi.spyOn(f.second, "send");
  const original = f.send(sessionId, "fenced-original");
  await until(() => f.store.listEvents({ sessionId, limit: 1_000 }).some(({ payload }) =>
    payload.type === "runtime_recovery" && payload.sourceRunId === original.runId && payload.state === "exhausted"));
  expect(first).toHaveBeenCalledOnce();
  expect(second).not.toHaveBeenCalled();
  expect(f.host.getSessionRuntimeControl(sessionId).pending).toBeUndefined();
  expect(f.store.findRunByParentId(original.runId)).toBeUndefined();
  expect(f.groups.taskModels.binding(sessionId)?.source.backendId).toBe(f.first.id);
});

it.each([false, true])("retires the old failed input when the owner selects another group (change Backend %s)", async changeBackend => {
  const f = await fixture(true, undefined, undefined, undefined, () => 60_000);
  const group = taskModelGroup(f, contract.TaskModelGroupStrategy.ORDERED);
  const sessionId = (await group.create("start-before-reselection")).value.sessionId;
  const original = f.store.getSession(sessionId).descriptor.binding;
  const sessionGeneration = BigInt(original.generation);
  const config = f.groups.taskModels.save(group.config.revision, [
    group.group, { ...group.group, groupId: "other", name: "Other" }
  ]);
  const firstSend = vi.spyOn(f.first, "send").mockImplementationOnce(async (_input, context) => {
    await context.emit({ type: "error", terminal: true, error: {
      code: "UPSTREAM_OVERLOAD", message: "The provider is at capacity.", phase: "turn",
      retryable: true, stateMayHaveChanged: false, recovery: "Retry the original input."
    } });
    await context.emit({ type: "done", outcome: "failed" });
  });
  const secondSend = vi.spyOn(f.second, "send");
  const failed = f.send(sessionId, "original-group-input");
  const recoveryStates = () => f.store.listEvents({ sessionId, order: "asc", limit: 1_000 }).flatMap(event =>
    event.payload.type === "runtime_recovery" && event.payload.sourceRunId === failed.runId ? [event.payload.state] : []);
  await until(() => recoveryStates().includes("waiting"));
  const request = message(contract.GetTaskModelGroupSwitchRequestSchema, { sessionId, sessionGeneration, failedRunId: failed.runId });
  const signal = new AbortController().signal;
  const offer = await f.host.getTaskModelGroupSwitch(request, signal);
  expect(offer?.selected?.source).toMatchObject({ backendId: f.second.id });

  await f.host.selectTaskModelGroup({
    sessionId, sessionGeneration, expectedGeneration: f.host.getSessionRuntimeControl(sessionId).generation,
    selection: message(contract.TaskModelGroupSelectionSchema, { groupId: "other", expectedRevision: config.revision, hasImages: changeBackend }),
    assertOwner: () => f.store.authorizeConnection(f.connection.id, f.connection.authKeyDigest)
  });
  expect(recoveryStates()).toEqual(["waiting", "cancelled"]);
  expect(await f.host.getTaskModelGroupSwitch(request, signal)).toBeUndefined();
  const currentGeneration = BigInt(f.host.getSessionRuntimeControl(sessionId).generation);
  await expect(f.host.applyTaskModelGroupSwitch(message(contract.TaskModelGroupSwitchSchema, {
    ...offer!, expectedRuntimeGeneration: currentGeneration
  }), () => f.store.authorizeConnection(f.connection.id, f.connection.authKeyDigest))).rejects.toThrow("offer expired");
  expect(f.groups.taskModels.binding(sessionId)?.groupId).toBe("other");
  expect(f.store.getSession(sessionId).descriptor.binding).toEqual(original);
  expect(f.store.getQueueItem(failed.queueItemId).state).toBe("failed");
  expect(f.store.findRunByParentId(failed.runId)).toBeUndefined();
  expect(firstSend).toHaveBeenCalledOnce();
  expect(secondSend).not.toHaveBeenCalled();

  const next = f.send(sessionId, "new-owner-input");
  await until(() => f.store.getQueueItem(next.queueItemId).state === "completed");
  expect((changeBackend ? secondSend : firstSend).mock.calls.at(-1)?.[0].text).toContain("new-owner-input");
  expect(f.store.listRuns({ sessionId })).toHaveLength(2);
});

function quotaBoundary(f: Pick<Awaited<ReturnType<typeof fixture>>, "groups" | "registry">, resetAt: number) {
  return vi.spyOn(f.groups.directory, "read").mockImplementation(async member => {
    const limited = Date.now() < resetAt, model = f.registry.get(member.backendId).descriptor.models.find(model => model.providerId === member.providerId)!;
    return { member, available: !limited, reachable: true, model, running: 0, assertCurrent: () => {}, quota: { limited, ...(limited ? { resetAt } : {}) },
      ...(limited ? { reason: "quota" as const } : {}) };
  });
}

async function reopenGroupHost(f: Awaited<ReturnType<typeof fixture>>, resetAt: number) {
  await f.host.dispose(); await f.groups.close(); f.store.close();
  const store = new OperationalStore(join(f.root, "store.db"));
  const artifacts = new ArtifactStore({ rootDirectory: join(f.root, "restarted-artifacts"), repository: new OperationalArtifactRepository(store), ingestRoots: [f.root] }); await artifacts.initialize();
  const first = new FakeBackendAdapter({ ...PI_LIKE_PROFILE, id: f.first.id }), second = new FakeBackendAdapter({ ...PI_LIKE_PROFILE, id: f.second.id });
  const registry = new BackendInstanceRegistry(store); await registry.provision([first, second].map(adapter => ({ instanceId: adapter.id, adapterKind: "fake", displayName: adapter.id, create: () => adapter })));
  const host = new SessionHost(store, artifacts, registry.availableAdapters(), { backendDescriptors: registry.descriptors(), backendDescriptorsAlreadyPublished: true });
  await host.initialize();
  const sources = { groupCatalog: () => [], installGroupSwitch: () => {}, installGroupStore: () => {}, sourceKind: () => undefined } as unknown as HostedAgentSources;
  const groups = new ProviderGroupRuntime({ store, registry, sources, nodeId: "group-node", nodeName: () => "This node", ownerGeneration: () => "owner-1",
    now: () => Date.now(),
    sessions: host.providerGroupSessionPort(), readAccountUsage: async () => undefined, activeTurns: (backend, provider) => host.activeProviderTurns(backend, provider), assertRemoteAllowed: () => {} });
  quotaBoundary({ groups, registry }, resetAt);
  host.installProviderGroupRuntime(groups);
  cleanups.unshift(async () => { await host.dispose(); await groups.close(); store.close(); });
  return { store, host, groups, first, second, registry };
}

it("durably wakes the same undispatched input after a quota reset and a real Store reopen", async () => {
  const f = await fixture(); f.groups.store.update(f.key, { strategy: "ordered", autoSwitch: true, members: f.members }, 0n);
  const sessionId = (await f.create("quota-wait-source")).value.sessionId, resetAt = Date.now() + 60_000;
  quotaBoundary(f, resetAt); const send = vi.spyOn(f.first, "send"), queued = f.send(sessionId, "quota-wait-original");
  await until(() => f.store.findSetting("session", sessionId, `provider.group-error:${queued.runId}`)?.value !== undefined);
  expect(f.store.getQueueItem(queued.queueItemId).state).toBe("accepted"); expect(send).not.toHaveBeenCalled();
  const wire = (store: OperationalStore) => toProtoQueueItem(store.getQueueItem(queued.queueItemId), {
    backendId: f.first.id, targetId: "target", source: "user", generation: store.getSession(sessionId).descriptor.binding.generation
  });
  expect(contract.queueQuotaRetryAt(wire(f.store))).toBe(resetAt);
  expect(f.store.listEvents({ sessionId }).some(event => event.payload.type === "queue_update"
    && event.payload.itemId === queued.queueItemId && event.traceId.endsWith(`:quota:${resetAt}`))).toBe(true);
  const restored = await reopenGroupHost(f, resetAt), resumedSend = vi.spyOn(restored.first, "send");
  expect(restored.store.getSetting("session", sessionId, `provider.group-error:${queued.runId}`).value).toMatchObject({ kind: "queue-head", queueItemId: queued.queueItemId, operationId: "quota-wait-original", resumeAt: resetAt });
  expect(contract.queueQuotaRetryAt(wire(restored.store))).toBe(resetAt);
  expect(resumedSend).not.toHaveBeenCalled();
  const clock = vi.spyOn(Date, "now").mockReturnValue(resetAt + 1);
  try {
    restored.host.requestQueueDrain(sessionId); await until(() => restored.store.getQueueItem(queued.queueItemId).state === "completed");
    restored.host.requestQueueDrain(sessionId); expect(resumedSend).toHaveBeenCalledOnce();
    expect(restored.store.listRuns({ sessionId })).toHaveLength(1); expect(restored.store.getOperation("quota-wait-original").status).toBe("completed");
    expect(restored.store.findSetting("session", sessionId, `provider.group-error:${queued.runId}`)).toBeUndefined();
    expect(contract.queueQuotaRetryAt(wire(restored.store))).toBeUndefined();
  } finally { clock.mockRestore(); }
});

it.each(["reorder", "withdraw"] as const)("retires the quota wait when the owner changes its queue head by %s", async action => {
  const f = await fixture();
  f.groups.store.update(f.key, { strategy: "ordered", autoSwitch: true, members: f.members }, 0n);
  const sessionId = (await f.create("quota-owner-change")).value.sessionId;
  const resetAt = Date.now() + 60_000;
  let secondAvailable = false;
  vi.spyOn(f.groups.directory, "read").mockImplementation(async member => {
    const limited = member.backendId === f.first.id;
    const model = f.registry.get(member.backendId).descriptor.models.find(model => model.providerId === member.providerId)!;
    return { member, available: !limited && secondAvailable, reachable: limited || secondAvailable, model, running: 0,
      assertCurrent: () => {}, quota: { limited, ...(limited ? { resetAt } : {}) },
      ...(limited ? { reason: "quota" as const } : !secondAvailable ? { reason: "offline" as const } : {}) };
  });
  const first = f.send(sessionId, "waiting-first"), second = f.send(sessionId, "new-queue-head");
  const firstSend = vi.spyOn(f.first, "send"), secondSend = vi.spyOn(f.second, "send");
  const key = `provider.group-error:${first.runId}`;
  await until(() => (f.store.findSetting("session", sessionId, key)?.value as { resumeAt?: number } | undefined)?.resumeAt === resetAt);
  expect(f.store.getQueueItem(second.queueItemId).state).toBe("accepted");
  expect(firstSend).not.toHaveBeenCalled();
  expect(secondSend).not.toHaveBeenCalled();
  secondAvailable = true;
  if (action === "withdraw") f.store.cancelQueueItem({ queueItemId: first.queueItemId, connectionId: f.connection.id, traceId: "withdraw-old-head" });
  else {
    const lock = { sessionId, connectionId: f.connection.id, lockToken: randomUUID(), ttlMs: 5000 };
    f.store.setQueueInteractionLock({ ...lock, locked: true, traceId: "lock-reorder" });
    f.store.reorderQueueItem({ queueItemId: second.queueItemId, placement: { beforeQueueItemId: first.queueItemId },
      connectionId: f.connection.id, lockToken: lock.lockToken, traceId: "move-new-head" });
    f.store.setQueueInteractionLock({ ...lock, locked: false, traceId: "unlock-reorder" });
  }
  f.host.requestQueueDrain(sessionId);
  await until(() => f.store.getQueueItem(second.queueItemId).state === "completed");
  expect(Date.now()).toBeLessThan(resetAt);
  expect(f.store.findSetting("session", sessionId, key)).toBeUndefined();
  expect(f.store.getQueueItem(first.queueItemId).error?.retryAt).toBeUndefined();
  expect(secondSend.mock.calls[0]?.[0].text).toContain("new-queue-head");
  if (action === "withdraw") expect(f.store.getQueueItem(first.queueItemId).state).toBe("cancelled");
});

it("discards a healthy Provider candidate read after the original accepted input is withdrawn", async () => {
  const f = await fixture();
  f.groups.store.update(f.key, { strategy: "ordered", autoSwitch: true, members: f.members }, 0n);
  const sessionId = (await f.create("withdraw-inflight-provider-preflight")).value.sessionId;
  const originalBinding = f.store.getSession(sessionId).descriptor.binding;
  const originalMember = f.groups.store.binding(sessionId)?.memberKey;
  let finishRead!: () => void;
  const pendingRead = new Promise<void>(resolve => { finishRead = resolve; });
  let readingCandidate = false;
  vi.spyOn(f.groups.directory, "read").mockImplementation(async member => {
    const limited = member.backendId === f.first.id;
    if (!limited) { readingCandidate = true; await pendingRead; }
    const model = f.registry.get(member.backendId).descriptor.models.find(model => model.providerId === member.providerId)!;
    return { member, available: !limited, reachable: true, model, running: 0, assertCurrent: () => {}, quota: { limited },
      ...(limited ? { reason: "quota" as const } : {}) };
  });
  const preflight = vi.spyOn(f.groups.service, "beforeSend");
  const createSecond = vi.spyOn(f.second, "createSession"), originalSend = vi.spyOn(f.first, "send");
  const input = f.send(sessionId, "original-withdrawn-input");
  try {
    await until(() => readingCandidate);
    f.store.cancelQueueItem({ queueItemId: input.queueItemId, connectionId: f.connection.id, traceId: "withdraw-inflight-head" });
    f.host.requestQueueDrain(sessionId);
    finishRead();
    await expect(preflight.mock.results[0]?.value).rejects.toThrow(/superseded/iu);
    expect(f.store.getQueueItem(input.queueItemId).state).toBe("cancelled");
    expect(f.store.getSession(sessionId).descriptor.binding).toEqual(originalBinding);
    expect(f.groups.store.binding(sessionId)?.memberKey).toBe(originalMember);
    expect(createSecond).not.toHaveBeenCalled();
    expect(originalSend).not.toHaveBeenCalled();
    expect(new SessionRuntimeHandoffStore(f.store).read(sessionId)?.pending).toBeUndefined();
  } finally { finishRead(); }
});

it("restores a positively settled failed turn once without replaying completed assistant work", async () => {
  const f = await fixture(); f.groups.store.update(f.key, { strategy: "ordered", autoSwitch: true, members: f.members }, 0n);
  const sessionId = (await f.create("quota-failed-source")).value.sessionId, resetAt = Date.now() + 60_000;
  vi.spyOn(f.first, "send").mockImplementationOnce(async (_input: PromptInput, context: AdapterContext) => {
    await context.emit({ type: "message_complete", role: "assistant", blocks: [{ kind: "text", text: "Already completed work" }] });
    quotaBoundary(f, resetAt);
    await context.emit({ type: "error", terminal: true, error: { code: "USAGE_LIMIT", message: "Account quota exhausted", phase: "turn", retryable: true, stateMayHaveChanged: false, recovery: "Wait for quota." } });
    await context.emit({ type: "done", outcome: "failed" });
  });
  const queued = f.send(sessionId, "quota-interrupted-original");
  await until(() => Boolean((f.store.findSetting("session", sessionId, `provider.group-error:${queued.runId}`)?.value as { resumeAt?: number } | undefined)?.resumeAt));
  expect(f.store.getRun(queued.runId).descriptor.state).toBe("failed");
  const restored = await reopenGroupHost(f, resetAt), resumedSend = vi.spyOn(restored.first, "send");
  const clock = vi.spyOn(Date, "now").mockReturnValue(resetAt + 1);
  try {
    expect(restored.groups.router.now()).toBe(resetAt + 1);
    restored.host.requestQueueDrain(sessionId);
    await until(() => restored.store.listRuns({ sessionId }).some(run => run.descriptor.parentRunId === queued.runId && run.descriptor.state === "completed"));
    restored.host.requestQueueDrain(sessionId); expect(resumedSend).toHaveBeenCalledOnce();
    expect(resumedSend.mock.calls[0]![0].text).toContain("Do not repeat completed work");
    expect(restored.store.listRuns({ sessionId })).toHaveLength(2);
    expect(restored.store.listEvents({ sessionId }).filter(event => event.payload.type === "error" && event.payload.terminal)).toEqual([]);
    expect(restored.store.listEvents({ sessionId }).some(event => event.runId === queued.runId && event.payload.type === "done" && event.payload.outcome === "failed")).toBe(true);
  } finally { clock.mockRestore(); }
});

it("does not promote a held error into a cold retry without a settled original native turn", async () => {
  const f = await fixture(); f.groups.store.update(f.key, { strategy: "ordered", autoSwitch: true, members: f.members }, 0n);
  const sessionId = (await f.create("quota-unknown-source")).value.sessionId, resetAt = Date.now() + 60_000;
  vi.spyOn(f.first, "send").mockImplementationOnce(async (_input: PromptInput, context: AdapterContext) => {
    quotaBoundary(f, resetAt);
    await context.emit({ type: "error", terminal: true, error: { code: "USAGE_LIMIT", message: "Account quota exhausted", phase: "turn", retryable: true, stateMayHaveChanged: false, recovery: "Inspect native state." } });
    throw new JokoError({ code: "DISPATCH_UNKNOWN", message: "Lost the native completion receipt", phase: "dispatch", retryable: false, stateMayHaveChanged: true, recovery: "Inspect the original native turn." });
  });
  const queued = f.send(sessionId, "quota-unknown-original"); await until(() => f.store.getRun(queued.runId).descriptor.state === "dispatch_unknown");
  const restored = await reopenGroupHost(f, resetAt), send = vi.spyOn(restored.first, "send"), second = vi.spyOn(restored.second, "send");
  const clock = vi.spyOn(Date, "now").mockReturnValue(resetAt + 1);
  try {
    restored.host.requestQueueDrain(sessionId); await new Promise(resolve => setTimeout(resolve, 30));
    expect(send).not.toHaveBeenCalled(); expect(second).not.toHaveBeenCalled(); expect(restored.store.listRuns({ sessionId })).toHaveLength(1);
    expect(restored.store.getRun(queued.runId).descriptor.state).toBe("dispatch_unknown");
  } finally { clock.mockRestore(); }
});

it("continues one authenticated guest offer after its exact native handoff commits", async () => {
  const f = await fixture(), sessionId = (await f.create("guest-offer-source")).value.sessionId;
  const original = f.store.getSession(sessionId).descriptor.binding, nativeSend = f.first.send.bind(f.first);
  const send = vi.spyOn(f.first, "send").mockImplementationOnce(async (_input, context) => {
    f.groups.guestSwitch.offer(sessionId, f.first.id, context.generation, "a".repeat(64));
    await context.emit({ type: "message_complete", role: "assistant", blocks: [{ kind: "text", text: "Retained completed work" }] });
    await context.emit({ type: "error", terminal: true, error: { code: "UPSTREAM_OVERLOAD", message: "Provider member overloaded", phase: "turn", retryable: true,
      stateMayHaveChanged: false, recovery: "Use the original authenticated offer." } });
    await context.emit({ type: "done", outcome: "failed" });
  });
  send.mockImplementation(nativeSend);
  const queued = f.send(sessionId, "guest-offer-original");
  await until(() => f.store.listRuns({ sessionId }).some(run => run.descriptor.parentRunId === queued.runId && run.descriptor.state === "completed"));
  expect(send).toHaveBeenCalledTimes(2); expect(send.mock.calls[1]![0].text).toContain("Do not repeat completed work");
  expect(f.store.getSession(sessionId).descriptor.binding.nativeSessionId).not.toBe(original.nativeSessionId);
  expect(f.store.listEvents({ sessionId }).filter(event => event.payload.type === "runtime_handoff")).toHaveLength(1);
  expect(f.store.getOperation("guest-offer-original").status).toBe("completed"); expect(f.store.listRuns({ sessionId })).toHaveLength(2);
  expect(f.store.findSetting("session", sessionId, `provider.group-error:${queued.runId}`)).toBeUndefined();
});

it("retains an unknown guest-offer native journal through Store reopen without another creation or send", async () => {
  const f = await fixture(), sessionId = (await f.create("guest-unknown-source")).value.sessionId;
  const create = vi.spyOn(f.first, "createSession").mockRejectedValueOnce(new JokoError({ code: "NATIVE_START_UNKNOWN", message: "The native startup response was lost.",
    phase: "session_start", retryable: false, stateMayHaveChanged: true, recovery: "Inspect the original native creation." }));
  vi.spyOn(f.first, "send").mockImplementationOnce(async (_input, context) => {
    f.groups.guestSwitch.offer(sessionId, f.first.id, context.generation, "b".repeat(64));
    await context.emit({ type: "error", terminal: true, error: { code: "UPSTREAM_OVERLOAD", message: "Provider member overloaded", phase: "turn", retryable: true,
      stateMayHaveChanged: false, recovery: "Use the original authenticated offer." } });
    await context.emit({ type: "done", outcome: "failed" });
  });
  const queued = f.send(sessionId, "guest-unknown-original");
  await until(() => new SessionRuntimeHandoffStore(f.store).read(sessionId)?.pending?.phase === "unknown");
  const journal = new SessionRuntimeHandoffStore(f.store).read(sessionId)!;
  expect(create).toHaveBeenCalledOnce();
  expect(f.store.getSetting("session", sessionId, `provider.group-error:${queued.runId}`).value)
    .toMatchObject({ runId: queued.runId, operationId: "guest-unknown-original", guestHandoff: { generation: journal.generation } });
  const restored = await reopenGroupHost(f, Date.now()), creation = vi.spyOn(restored.first, "createSession"), send = vi.spyOn(restored.first, "send");
  restored.host.requestQueueDrain(sessionId); await new Promise(resolve => setTimeout(resolve, 30));
  expect(creation).not.toHaveBeenCalled(); expect(send).not.toHaveBeenCalled(); expect(restored.store.listRuns({ sessionId })).toHaveLength(1);
  expect(new SessionRuntimeHandoffStore(restored.store).read(sessionId)?.pending).toEqual(journal.pending);
  expect(restored.store.getSetting("session", sessionId, `provider.group-error:${queued.runId}`).value)
    .toMatchObject({ runId: queued.runId, guestHandoff: { generation: journal.generation } });
});

it("carries an exact quota wait through the generated owner RPC without inventing a new selection", async () => {
  const f = await fixture(), resetAt = Date.now() + 60_000;
  f.groups.store.update(f.key, { strategy: "ordered", autoSwitch: true, members: f.members }, 0n); quotaBoundary(f, resetAt);
  const transport = createRouterTransport(router => router.service(contract.ProviderGroupService, createProviderGroupConnectService({ service: f.groups.service, usage: f.groups.usage,
    schedulingState: async () => ({ activeTurns: 0 }), authenticate: async () => ({ id: "peer-owner", trust: "owner", management: false, assertCurrent: () => {} }), assertRemoteAllowed: () => {} })));
  const peer = { captureGroupPeer: () => ({ transport, nativeBackendId: f.first.id, ownerNodeId: "group-node", assertCurrent: () => {} }) } as unknown as HostedAgentSources;
  const remote = new ProviderGroupRemoteRouter({ store: f.groups.store, sources: peer, directory: f.groups.directory, leases: f.groups.leases, localNodeId: "receiver", ownerGeneration: () => "receiver-owner" });
  await expect(remote.pick({ sessionId: "original-remote-task", group: f.key, agentKind: "pi", modelId: "text", ownTask: true,
    profile: { backendId: f.first.id, providerId: "test", modelId: "text", effort: "medium", fastMode: false } }, new AbortController().signal))
    .rejects.toMatchObject({ code: "PROVIDER_GROUP_UNAVAILABLE", retryAt: expect.any(Number) });
  const client = createClient(contract.ProviderGroupService, transport);
  await expect(client.pickProviderGroupMember({ key: f.key, sessionId: "original-remote-task", agentKind: "pi", modelId: "text" })).rejects.toMatchObject({ code: 14 });
});

async function rebalanceFixture() {
  const f = await fixture(), members = [f.members[0]!, { ...f.members[1]!, nodeId: "other-execution-node", displayName: "Other computer" }];
  const percentages = [70, 70];
  vi.spyOn(f.groups.directory, "read").mockImplementation(async member => {
    const index = members.findIndex(candidate => candidate.key === member.key), now = Date.now();
    const model = f.registry.get(member.backendId).descriptor.models.find(model => model.providerId === member.providerId)!;
    return { member, available: true, reachable: true, model, running: 0, assertCurrent: () => {}, quota: providerGroupQuota({ providerId: "test", observedAt: now,
      primaryWindow: { usedPercent: 10, windowMinutes: 300, resetAt: now + 3_600_000 },
      secondaryWindow: { usedPercent: percentages[index]!, windowMinutes: 10_080, resetAt: now + 7 * 86_400_000 } }, "test", "text", now) };
  });
  f.groups.store.update(f.key, { strategy: "ordered", autoSwitch: false, members }, 0n);
  const sessionId = (await f.create("rebalance-original-source")).value.sessionId;
  percentages[1] = 20;
  const source = f.store.getSession(sessionId).descriptor;
  const suggestion = await f.groups.service.rebalanceSuggestion(sessionId, BigInt(source.binding.generation), new AbortController().signal);
  expect(suggestion?.toMemberKey).toBe(members[1]!.key);
  const enqueue = () => f.host.enqueueInput({ operationId: "rebalance-original-send", connection: f.connection, sessionId, prompt: prompt("Exact queued owner input"),
    providerGroupRebalance: { suggestionKey: suggestion!.suggestionKey, remember: true } }).value;
  return { ...f, sessionId, source, suggestion: suggestion!, members, percentages, enqueue };
}

it("recovers quota consent from the original queued send after the service restarts and switches only once", async () => {
  const f = await rebalanceFixture(), send = vi.spyOn(f.second, "send");
  f.store.setQueuePaused({ sessionId: f.sessionId, paused: true, traceId: "hold-original" }); const queued = f.enqueue();
  expect(f.store.getSetting("service", queued.queueItemId, "provider.group-rebalance-choice.v1").value).toMatchObject({ phase: "accepted", operationId: "rebalance-original-send", to: f.members[1]!.key });
  expect(f.store.getSetting("service", f.sessionId, "provider.group-rebalance-auto.v1").value).toBe(true);
  const restarted = new ProviderGroupService({ router: f.groups.router, sessions: f.host.providerGroupSessionPort() });
  f.store.setQueuePaused({ sessionId: f.sessionId, paused: false, traceId: "resume-original" });
  await restarted.beforeSend(f.sessionId, new AbortController().signal, queued.queueItemId);
  expect(f.store.getSession(f.sessionId).descriptor.backendId).toBe(f.second.id);
  expect(f.groups.store.binding(f.sessionId)?.memberKey).toBe(f.members[1]!.key);
  await restarted.beforeSend(f.sessionId, new AbortController().signal, queued.queueItemId);
  f.host.requestQueueDrain(f.sessionId); await until(() => f.store.getQueueItem(queued.queueItemId).state === "completed");
  expect(send).toHaveBeenCalledOnce(); expect(f.store.getOperation("rebalance-original-send").status).toBe("completed"); await restarted.close();
});

it("restores the original native account and backs off after a positively failed balancing handoff", async () => {
  const f = await rebalanceFixture(), originalSend = vi.spyOn(f.first, "send");
  vi.spyOn(f.second, "createSession").mockRejectedValueOnce(new JokoError({ code: "START_FAILED", message: "Native process exited before creation", phase: "session_start",
    retryable: true, stateMayHaveChanged: false, recovery: "Use the original account." }));
  const queued = f.enqueue(); await until(() => f.store.getQueueItem(queued.queueItemId).state === "completed");
  expect(f.store.getSession(f.sessionId).descriptor.backendId).toBe(f.first.id); expect(originalSend).toHaveBeenCalledOnce();
  expect(f.groups.store.binding(f.sessionId)?.memberKey).toBe(f.members[0]!.key);
  expect(await f.groups.service.rebalanceSuggestion(f.sessionId, BigInt(f.store.getSession(f.sessionId).descriptor.binding.generation), new AbortController().signal)).toBeUndefined();
});

it("retains the original balancing handoff after a native outcome is unknown without trying another effect", async () => {
  const f = await rebalanceFixture(), create = vi.spyOn(f.second, "createSession").mockRejectedValueOnce(new JokoError({ code: "START_UNKNOWN", message: "Lost the original native response",
    phase: "session_start", retryable: false, stateMayHaveChanged: true, recovery: "Inspect the original handoff." }));
  const queued = f.enqueue(); await until(() => new SessionRuntimeHandoffStore(f.store).read(f.sessionId)?.pending?.phase === "unknown");
  f.host.requestQueueDrain(f.sessionId); await new Promise(resolve => setTimeout(resolve, 25));
  expect(create).toHaveBeenCalledOnce(); expect(f.store.getQueueItem(queued.queueItemId)).toMatchObject({ state: "accepted", body: { text: "Exact queued owner input" } });
  expect(f.store.getSetting("service", queued.queueItemId, "provider.group-rebalance-choice.v1").value).toMatchObject({ phase: "started", operationId: "rebalance-original-send" });
});

it("keeps an admitted ask-only permission override while switching an unavailable group member", async () => {
  const f = await fixture(); f.groups.store.update(f.key, { strategy: "ordered", autoSwitch: true, members: f.members }, 0n);
  const sessionId = (await f.create("ask-only-route")).value.sessionId;
  f.groups.store.cool(f.key, { memberKey: f.members[0]!.key, cause: "usage-limit", until: Date.now() + 60_000 }, Date.now());
  const queued = f.host.enqueueInput({ operationId: "ask-only-send", connection: f.connection, sessionId, prompt: prompt("Original ask-only input"), overrides: { permissionMode: "ask" } }).value;
  await until(() => f.store.getQueueItem(queued.queueItemId).state === "completed");
  expect(f.store.getSession(sessionId).descriptor.backendId).toBe(f.second.id);
  expect(f.store.getQueueItem(queued.queueItemId).executionOverrides?.permissionMode).toBe("ask");
});

it("reserves only open computer slots and reports saturation through the owner route until release", async () => {
  const f = await fixture(), members = f.members.map(member => ({ ...member, capacity: 1 }));
  f.groups.store.update(f.key, { strategy: "ordered", autoSwitch: true, members }, 0n);
  const [a, b] = members.map(member => member.key) as [string, string];
  const signal = new AbortController().signal;
  const pick = (sessionId: string, exclude?: ReadonlySet<string>) => f.groups.router.pick({
    sessionId, group: f.key, agentKind: "fake", modelId: "text", ownTask: true,
    profile: { ...f.key, modelId: "text", fastMode: false }, ...(exclude ? { exclude } : {})
  }, signal);
  const [first, second] = await Promise.all([pick("first"), pick("second")]);
  expect(new Set([first.member.key, second.member.key])).toEqual(new Set([a, b]));
  const counts = () => members.map(member => f.groups.leases.count(member.key));
  expect(counts()).toEqual([1, 1]);
  await expect(pick("full")).rejects.toMatchObject({ full: true, code: "PROVIDER_GROUP_FULL", retryAt: undefined });
  await expect(pick("excluded", new Set([a, b]))).rejects.toMatchObject({ full: false });
  const transport = createRouterTransport(router => router.service(contract.ProviderGroupService, createProviderGroupConnectService({
    service: f.groups.service, usage: f.groups.usage, schedulingState: async () => ({ activeTurns: 0 }),
    authenticate: () => ({ id: "peer-owner", trust: "owner", management: false, assertCurrent: () => {} }), assertRemoteAllowed: () => {}
  })));
  const peer = { captureGroupPeer: () => ({ transport, nativeBackendId: f.first.id, ownerNodeId: "group-node", assertCurrent: () => {} }) } as unknown as HostedAgentSources;
  const remote = new ProviderGroupRemoteRouter({ store: f.groups.store, sources: peer, directory: f.groups.directory,
    leases: f.groups.leases, localNodeId: "receiver", ownerGeneration: () => "receiver-owner" });
  await expect(remote.pick({ sessionId: "remote-full", group: f.key, agentKind: "fake", modelId: "text", ownTask: false,
    profile: { ...f.key, modelId: "text", fastMode: false } }, signal)).rejects.toMatchObject({ code: "PROVIDER_GROUP_FULL", retryAt: undefined });
  expect(counts()).toEqual([1, 1]);
  second.release();
  const reopened = await pick("after-release");
  expect(reopened.member.key).toBe(second.member.key);
  first.release(); reopened.release();
  expect(counts()).toEqual([0, 0]);

  // An independently running turn and a provisional group pick consume separate slots.
  f.groups.store.update(f.key, { strategy: "ordered", autoSwitch: true, members: [{ ...members[0]!, capacity: 2 }, members[1]!] }, 1n);
  vi.spyOn(f.groups.directory.options, "running").mockImplementation(source => source.key === a ? 1 : 0);
  const remaining = await pick("remaining", new Set([b]));
  await expect(pick("no-spare", new Set([b]))).rejects.toMatchObject({ full: true });
  remaining.release();
});

it("keeps unreported peer picks charged, releases a replaced selection, and accepts only newer running snapshots", async () => {
  const f = await fixture();
  const members = f.members.map(member => ({ ...member, capacity: 1 }));
  f.groups.store.update(f.key, { strategy: "ordered", autoSwitch: true, members }, 0n);
  const [a, b] = members.map(member => member.key) as [string, string];
  const peer = (id: string) => createClient(contract.ProviderGroupService, createRouterTransport(router => router.service(
    contract.ProviderGroupService, createProviderGroupConnectService(f.groups.connectOptions(() => ({ id, management: false, trust: "owner", assertCurrent() {} }))))));
  const original = peer("first-computer"), other = peer("second-computer");
  const pick = async (client: typeof original, sessionId: string, excludeMemberKeys: string[] = []) =>
    (await client.pickProviderGroupMember({ key: f.key, sessionId, agentKind: "fake", modelId: "text", excludeMemberKeys })).member!.key;
  const counts = () => members.map(member => f.groups.leases.count(member.key));
  expect(await pick(original, "one")).toBe(a);
  expect((await original.reportProviderGroupLeases({ sequence: 1n, leases: [] })).accepted).toBe(true);
  expect(counts()).toEqual([1, 0]);
  expect(await pick(original, "one", [a])).toBe(b);
  expect(counts()).toEqual([0, 1]);
  expect(await pick(other, "one")).toBe(a);
  expect(counts()).toEqual([1, 1]);
  await expect(pick(original, "blocked")).rejects.toThrow(/are at capacity/i);
  await original.reportProviderGroupLeases({ sequence: 2n, leases: [{ sessionId: "one", memberKey: b }] });
  expect((await original.reportProviderGroupLeases({ sequence: 1n, leases: [] })).accepted).toBe(false);
  expect(counts()).toEqual([1, 1]);
  await original.reportProviderGroupLeases({ sequence: 3n, leases: [] });
  expect(counts()).toEqual([1, 0]);
  expect(await pick(original, "after-release")).toBe(b);

  const profile = { ...f.key, modelId: "text", fastMode: false }, admission = new AbortController();
  const adopted = f.groups.router.takeRemoteSelection("second-computer", "one", profile, admission.signal);
  expect(adopted?.member.key).toBe(a);
  adopted!.assertCurrent();
  admission.abort();
  expect(() => adopted!.assertCurrent()).toThrow();
  adopted!.release();
  expect(counts()).toEqual([0, 1]);
  const next = new AbortController().signal;
  for (const change of [{ modelId: "other" }, { effort: "high" }, { fastMode: true }]) {
    expect(await pick(other, "changed-profile")).toBe(a);
    expect(f.groups.router.takeRemoteSelection("second-computer", "changed-profile", { ...profile, ...change }, next)).toBeUndefined();
    expect(counts()).toEqual([0, 1]);
  }
  f.groups.store.update(f.key, { strategy: "ordered", autoSwitch: false, members }, 1n);
  expect(() => f.groups.router.takeRemoteSelection("first-computer", "after-release", profile, next)).toThrow();
  expect(counts()).toEqual([0, 0]);

  let now = f.groups.leases.now();
  vi.spyOn(f.groups.leases, "now").mockImplementation(() => now);
  const running = [{ sessionId: "running", memberKey: a }];
  const report = (sequence: bigint) => original.reportProviderGroupLeases({ sequence, leases: running });
  expect((await report(5n)).accepted).toBe(true);
  expect(await pick(other, "before-expiry")).toBe(b);
  now += 150_000;
  expect(counts()).toEqual([1, 0]);
  now += 1;
  expect(counts()).toEqual([0, 0]);
  expect((await report(4n)).accepted).toBe(false);
  expect((await report(5n)).accepted).toBe(false);
  expect(await pick(other, "after-expiry")).toBe(a);
  expect((await original.reportProviderGroupLeases({ sequence: 6n, leases: [{ sessionId: "running", memberKey: b }] })).accepted).toBe(true);
  await expect(pick(other, "full-again")).rejects.toThrow(/are at capacity/i);
  expect((await original.reportProviderGroupLeases({ sequence: 7n, leases: [] })).accepted).toBe(true);
  expect(await pick(other, "after-new-release")).toBe(b);
});

it("retains authorized lease reports when another group is disabled or a member is removed", async () => {
  const f = await fixture();
  const [first, second] = f.members;
  const disabled = { backendId: f.second.id, providerId: f.key.providerId };
  const config = { strategy: "ordered" as const, autoSwitch: true, members: [first!, second!] };
  f.groups.store.update(f.key, config, 0n);
  f.groups.store.update(disabled, config, 0n);
  const options = f.groups.connectOptions(() => ({ id: "reporting-peer", management: false, trust: "owner", assertCurrent() {} }));
  const peer = createClient(contract.ProviderGroupService, createRouterTransport(router => router.service(contract.ProviderGroupService,
    createProviderGroupConnectService({ ...options, assertRemoteAllowed: group => {
      if (group.backendId === disabled.backendId) throw new Error("This group is disabled.");
    } }))));
  const leases = [first!, second!].map(member => ({ sessionId: `task-${member.backendId}`, memberKey: member.key,
    backendId: member.nativeBackendId, providerId: member.providerId }));
  expect((await peer.reportProviderGroupLeases({ sequence: 1n, leases })).accepted).toBe(true);
  expect(f.groups.leases.count(first!.key)).toBe(1);
  expect(f.groups.leases.count(second!.key)).toBe(1);
  f.groups.store.update(f.key, { ...config, members: [second!] }, 1n);
  expect((await peer.reportProviderGroupLeases({ sequence: 2n, leases })).accepted).toBe(true);
  expect(f.groups.leases.count(first!.key)).toBe(0);
  expect(f.groups.leases.count(second!.key)).toBe(1);
});

it("keeps precise computer group policies on owner edits, peer summaries and original native selection", async () => {
  const f = await fixture(), strategy = contract.ProviderGroupStrategy;
  const client = (management: boolean) => createClient(contract.ProviderGroupService, createRouterTransport(router => router.service(contract.ProviderGroupService,
    createProviderGroupConnectService(f.groups.connectOptions(() => ({ id: management ? "owner" : "paired", trust: "owner", management, assertCurrent() {} }))))));
  const owner = client(true), peer = client(false), request = { key: f.key, agentKind: "fake", modelId: "text" };
  const members = (await owner.listProviderGroupCandidates({ key: f.key })).candidates.map(row => row.member!);
  expect(members.map(member => member.backendId)).toEqual([f.first.id, f.second.id]);
  const now = Date.now();
  vi.spyOn(f.groups.directory.options.quotas.options, "readLocal").mockImplementation(async member => ({
    providerId: member.providerId, observedAt: now,
    secondaryWindow: { usedPercent: member.backendId === f.first.id ? 70 : 25, windowMinutes: 10_080, resetAt: now + 86_400_000 }
  }));
  let revision = 0n;
  const update = async (strategy: contract.ProviderGroupStrategy) => {
    const saved = await owner.updateProviderGroup({ key: f.key, expectedRevision: revision, update: { case: "config",
      value: { members, strategy, autoSwitch: false } } });
    revision = saved.group!.revision;
    return saved.group!.config!;
  };
  expect((await update(strategy.MOST_HEADROOM)).strategy).toBe(strategy.MOST_HEADROOM);
  expect((await peer.getProviderGroup(request)).group?.config?.strategy).toBe(strategy.MOST_HEADROOM);
  expect(f.groups.sharedProvider(f.key.backendId, f.key.providerId)?.catalog.providers[0]?.group?.strategy).toBe(strategy.MOST_HEADROOM);
  expect((await update(strategy.MOST_HEADROOM)).strategy).toBe(strategy.MOST_HEADROOM);
  const pick = (sessionId: string) => peer.pickProviderGroupMember({ ...request, sessionId });
  expect((await pick("headroom")).member?.backendId).toBe(f.second.id);
  expect((await update(strategy.DRAIN)).strategy).toBe(strategy.DRAIN);
  const created = await f.create("drain-native");
  expect(f.store.getSession(created.value.sessionId).descriptor.backendId).toBe(f.second.id);
  expect((await update(strategy.DRAIN)).strategy).toBe(strategy.DRAIN);
  expect((await update(strategy.ORDERED)).strategy).toBe(strategy.ORDERED);
  expect((await pick("ordered")).member?.backendId).toBe(f.first.id);
  expect((await update(strategy.LOWEST_COST)).strategy).toBe(strategy.LOWEST_COST);
  expect((await pick("unpriced")).member?.backendId).toBe(f.first.id);
});

it("distinguishes an unset limit from an explicit four when the owner reads, edits and reserves", async () => {
  const f = await fixture();
  const owner = createClient(contract.ProviderGroupService, createRouterTransport(router => router.service(contract.ProviderGroupService,
    createProviderGroupConnectService(f.groups.connectOptions(() => ({ id: "owner", trust: "owner", management: true, assertCurrent() {} }))))));
  const listed = await owner.listProviderGroupCandidates({ key: f.key });
  const member = listed.candidates.find(row => row.member?.backendId === f.first.id)!.member!;
  expect(member.capacity).toBeUndefined();
  let revision = 0n;
  const save = async (capacity?: number) => {
    const result = await owner.updateProviderGroup({ key: f.key, expectedRevision: revision, update: { case: "config", value: {
      strategy: contract.ProviderGroupStrategy.ORDERED, autoSwitch: true, members: [{ ...member, capacity }]
    } } });
    revision = result.group!.revision;
    return result.group!.config!.members[0]!;
  };
  vi.spyOn(f.groups.directory.options, "running").mockReturnValue(4);
  const pick = () => f.groups.router.pick({ group: f.key, sessionId: "fifth", agentKind: "fake", modelId: "text", ownTask: true,
    profile: { ...f.key, modelId: "text", fastMode: false } }, new AbortController().signal);
  expect((await save(4)).capacity).toBe(4);
  await expect(pick()).rejects.toMatchObject({ code: "PROVIDER_GROUP_FULL" });
  expect((await save()).capacity).toBeUndefined();
  expect((await owner.getProviderGroup({ key: f.key })).group?.config?.members[0]?.capacity).toBeUndefined();
  const fifth = await pick();
  expect(fifth.member.key).toBe(member.key); fifth.release();
  expect((await save(4)).capacity).toBe(4);
  await expect(pick()).rejects.toMatchObject({ code: "PROVIDER_GROUP_FULL" });
});

it("keeps unknown computer quotas eligible and applies measured pace and tight windows to automatic routing before reserving", async () => {
  const f = await fixture(), [a, b] = f.members.map(member => member.key) as [string, string];
  const automatic = f.groups.store.update(f.key, { strategy: "least_busy", autoSwitch: true, members: f.members }, 0n);
  const now = Date.now(), signal = new AbortController().signal;
  let firstUsed: number | undefined, fiveHourUsed = 0;
  vi.spyOn(f.groups.directory.options.quotas.options, "readLocal").mockImplementation(async member => {
    const usedPercent = member.key === a ? firstUsed : 0;
    return usedPercent === undefined ? undefined : { providerId: member.providerId, observedAt: now,
      primaryWindow: { usedPercent: member.key === a ? fiveHourUsed : 0, windowMinutes: 300, resetAt: now + 2 * 3_600_000 },
      secondaryWindow: { usedPercent, windowMinutes: 10_080, resetAt: now + 8 * 86_400_000 } };
  });
  const pick = async (exclude?: ReadonlySet<string>) => {
    const assignment = await f.groups.router.pick({ sessionId: "quota-route", group: f.key, agentKind: "fake", modelId: "text", ownTask: true,
      profile: { ...f.key, modelId: "text", fastMode: false }, ...(exclude ? { exclude } : {}) }, signal);
    assignment.release(); return assignment.member.key;
  };
  expect(await pick()).toBe(a);
  expect(await pick(new Set([a]))).toBe(b);
  firstUsed = 10;
  expect(await pick()).toBe(a);
  firstUsed = 10.01;
  expect(await pick()).toBe(b);
  firstUsed = 0; fiveHourUsed = 85;
  expect(await pick()).toBe(b);
  f.groups.store.update(f.key, { strategy: "ordered", autoSwitch: true, members: f.members }, automatic.revision);
  expect(await pick()).toBe(a);
  f.groups.router.markTried("quota-route", a);
  expect(await pick()).toBe(b);
  f.groups.router.markTried("quota-route", b);
  await expect(pick()).rejects.toThrow();
});

it("selects members by the exact requested speed without substituting ordinary Fast for Ultrafast", async () => {
  const f = await fixture(); f.groups.store.update(f.key, { strategy: "ordered", autoSwitch: true, members: f.members }, 0n);
  const model = f.registry.get(f.first.id).descriptor.models.find(model => model.modelId === "text")!;
  const statuses = f.members.map((member, index) => ({ member, available: true, reachable: true, running: 0, quota: { limited: false },
    model: { ...model, supportsFastMode: index === 0, supportsUltrafastMode: index === 1 }, assertCurrent: () => {} }));
  vi.spyOn(f.groups.directory, "members").mockResolvedValue(statuses);
  const input = { sessionId: "exact-speed", group: f.key, agentKind: "pi", modelId: "text", ownTask: true,
    profile: { backendId: f.first.id, providerId: "test", modelId: "text", fastMode: "ultrafast" as const } };
  const ultra = await f.groups.router.pick(input, new AbortController().signal);
  expect(ultra.member.key).toBe(f.members[1]!.key); expect(ultra.profile.fastMode).toBe("ultrafast"); ultra.release();
  const fast = await f.groups.router.pick({ ...input, profile: { ...input.profile, fastMode: true } }, new AbortController().signal);
  expect(fast.member.key).toBe(f.members[0]!.key); expect(fast.profile.fastMode).toBe(true); fast.release();
  statuses[1]!.model.supportsUltrafastMode = false;
  await expect(f.groups.router.pick(input, new AbortController().signal)).rejects.toThrow();
});

it("binds the group's Fast preference to the subscription while allowing unrelated changes after an account switch", async () => {
  const f = await fixture("groupFast"), { key, members } = f;
  const service = f.groups.service, signal = new AbortController().signal;
  const config = { strategy: "ordered" as const, autoSwitch: true, members: [members[0]!], allowFast: false };
  await service.update(key, config, 0n, signal);
  const original = await f.first.describe();
  vi.mocked(f.first.describe).mockResolvedValue({ ...original, providers: original.providers!.map(row => ({ ...row, accessKind: "apiKey" })) });
  await f.registry.refresh(f.first.id);
  expect(service.supportsFastPolicy(key)).toBe(false);
  await expect(service.update(key, { ...config, allowFast: true }, 1n, signal)).rejects.toThrow(/subscription Fast/);
  await expect(service.update(key, { ...config, allowFast: undefined }, 1n, signal)).rejects.toThrow(/subscription Fast/);
  const edited = { ...config, members: config.members.map(row => ({ ...row, capacity: 3 })) };
  expect(await service.update(key, edited, 1n, signal)).toMatchObject({ revision: 2n, config: edited });
  await expect(service.update(key, config, 1n, signal)).rejects.toThrow(/revision/i);
  vi.mocked(f.first.describe).mockResolvedValue(original);
  await f.registry.refresh(f.first.id);
  expect(service.supportsFastPolicy(key)).toBe(true);
  expect(service.snapshot(key)).toMatchObject({ revision: 2n, config: edited });
  expect(subscriptionFastAllowed(f.store, f.registry.get(f.first.id).descriptor, key.providerId, f.groups.store)).toBe(false);
});

it("applies group Fast limits only for the current subscription and keeps the bound executor's own limit", async () => {
  const f = await fixture("groupFast");
  f.groups.store.update(f.key, { strategy: "ordered", autoSwitch: true, members: [f.members[1]!], allowFast: false }, 0n);
  const sessionId = (await f.create("fast-policy-switch")).value.sessionId;
  const current = () => subscriptionFastAllowed(f.store, f.registry.get(f.second.id).descriptor, "test", f.groups.store, sessionId);
  expect(f.groups.store.binding(sessionId)?.backendId).toBe(f.second.id);
  expect(current()).toBe(false);
  const original = await f.first.describe();
  vi.mocked(f.first.describe).mockResolvedValue({ ...original, providers: original.providers!.map(row => ({ ...row, accessKind: "apiKey" })) });
  await f.registry.refresh(f.first.id);
  expect(current()).toBe(true);
  const shared = f.groups.sharedProvider(f.key.backendId, f.key.providerId)!;
  expect(shared.models[0]).toMatchObject({ supportsFastMode: true, supportsUltrafastMode: true });
  expect(shared.catalog.providers[0]?.group?.allowFast).toBeUndefined();
  const catalog = f.groups.decorateCatalog(message(contract.GetHostedAgentCatalogResponseSchema, { backends: [shared.catalog] }));
  expect(catalog.backends[0]?.providers[0]?.group?.allowFast).toBeUndefined();
  const restrict = (allowFast: boolean) => writeProviderFastPolicies(f.store, [{ backendId: f.second.id, providerId: "test", allowFast }], false);
  restrict(false);
  expect(current()).toBe(false);
  restrict(true);
  expect(current()).toBe(true);
  vi.mocked(f.first.describe).mockResolvedValue({ ...original, providers: [] });
  await f.registry.refresh(f.first.id);
  expect(current()).toBe(false);
  vi.mocked(f.first.describe).mockResolvedValue(original);
  await f.registry.refresh(f.first.id);
  expect(current()).toBe(false);
});

it.each([true, "ultrafast"] as const)("applies group Fast limits to the bound member's next prompt without changing its task preference (%s)", async speed => {
  const f = await fixture("groupFast");
  const config = { strategy: "ordered" as const, autoSwitch: true, members: [f.members[1]!, f.members[0]!] };
  f.groups.store.update(f.key, config, 0n);
  const start = (id: string) => f.host.createSession({ operationId: id, connection: f.connection, targetId: "target", title: "Grouped task",
    providerId: "test", modelId: "text", effort: "medium", permissionMode: "ask", planMode: false, fastMode: speed });
  const sessionId = (await start("fast-task")).value.sessionId;
  expect(f.groups.store.binding(sessionId)?.backendId).toBe(f.second.id);
  const sent: unknown[] = [];
  const send = f.second.send.bind(f.second);
  vi.spyOn(f.second, "send").mockImplementation(async (prompt, context) => {
    sent.push((await f.second.inspectSession(f.store.getSession(sessionId).descriptor.binding, context)).fastMode);
    await send(prompt, context);
  });
  const submit = async (id: string) => {
    const queue = f.send(sessionId, id);
    await until(() => f.store.getRun(queue.runId).descriptor.state === "completed");
    expect(f.store.getSession(sessionId).descriptor.fastMode).toBe(speed);
  };
  f.groups.store.update(f.key, { ...config, allowFast: false }, 1n);
  const choices = (backendId: string) => f.host.listSelectableTaskModels(backendId).find(model => model.providerId === "test");
  expect(choices(f.first.id)).toMatchObject({ supportsFastMode: false, supportsUltrafastMode: false });
  expect(choices(f.second.id)).toMatchObject({ supportsFastMode: true, supportsUltrafastMode: true });
  const grouped = f.groups.sharedProvider(f.key.backendId, f.key.providerId)!;
  expect(grouped.catalog.providers[0]).toMatchObject({ group: { allowFast: false }, models: [{ supportsFastMode: false, supportsUltrafastMode: false }] });
  const catalog = f.groups.decorateCatalog(message(contract.GetHostedAgentCatalogResponseSchema, { backends: [grouped.catalog] }));
  expect(catalog.backends[0]?.providers[0]?.group?.allowFast).toBe(false);
  expect(f.host.sharedTaskModelOptions(f.store.getSession(sessionId)).find(model => model.providerId === "test"))
    .toMatchObject({ supportsFastMode: false, supportsUltrafastMode: false });
  await expect(start("blocked-fast")).rejects.toThrow(/Fast Mode/);
  await submit("restricted");
  f.groups.store.update(f.key, { ...config, allowFast: true }, 2n);
  expect(f.groups.sharedProvider(f.key.backendId, f.key.providerId)?.models[0]).toMatchObject({ supportsFastMode: true, supportsUltrafastMode: true });
  await submit("allowed");
  writeProviderFastPolicies(f.store, [{ backendId: f.second.id, providerId: "test", allowFast: false }], false);
  await submit("executor-denied");
  expect(sent).toEqual([false, speed, false]);
});

it("selects the actual initial native Backend while preserving the original Target and durable operation", async () => {
  const f = await fixture(), createFirst = vi.spyOn(f.first, "createSession"), createSecond = vi.spyOn(f.second, "createSession");
  f.groups.store.update(f.key, { strategy: "ordered", autoSwitch: true, members: [f.members[1]!, f.members[0]!] }, 0n);
  const created = await f.create("group-create"); const session = f.store.getSession(created.value.sessionId).descriptor;
  expect(session).toMatchObject({ backendId: f.second.id, targetId: "target", providerId: "test", modelId: "text" });
  expect(f.store.getTarget("target").descriptor.backendId).toBe(f.first.id); expect(createFirst).not.toHaveBeenCalled(); expect(createSecond).toHaveBeenCalledOnce();
  expect(f.groups.store.binding(session.id)?.memberKey).toBe(f.members[1]!.key);
  expect((await f.create("group-create")).replayed).toBe(true); expect(createSecond).toHaveBeenCalledOnce();
  const queued = f.send(session.id, "first-send"); await until(() => f.store.getRun(queued.runId).descriptor.state === "completed");
});
it("hands off through the native journal before an accepted send and commits its member only after adoption", async () => {
  const f = await fixture(); f.groups.store.update(f.key, { strategy: "ordered", autoSwitch: true, members: f.members }, 0n);
  const sessionId = (await f.create("group-before-send")).value.sessionId;
  const firstRun = f.send(sessionId, "existing-history"); await until(() => f.store.getRun(firstRun.runId).descriptor.state === "completed");
  const send = vi.spyOn(f.second, "send"), close = vi.spyOn(f.first, "closeSession");
  f.groups.store.cool(f.key, { memberKey: f.members[0]!.key, cause: "usage-limit", until: Date.now() + 60_000 }, Date.now());
  const queued = f.send(sessionId, "after-quota"); await until(() => f.store.getRun(queued.runId).descriptor.state === "completed");
  expect(close).toHaveBeenCalledOnce(); expect(f.store.getSession(sessionId).descriptor.backendId).toBe(f.second.id);
  expect(send.mock.calls[0]![0].text).toContain("This conversation was previously driven"); expect(send.mock.calls[0]![0].text).toContain("existing-history");
  expect(f.store.getQueueItem(queued.queueItemId).body.text).toBe("after-quota"); expect(f.groups.store.binding(sessionId)?.memberKey).toBe(f.members[1]!.key);
  expect(new SessionRuntimeHandoffStore(f.store).read(sessionId)?.pending).toBeUndefined();
});
it.each([false, true])("publishes the original provider group's bounded reconnect attempts and clears progress (restart %s)", async restarting => {
  const f = await fixture();
  f.groups.store.update(f.key, { strategy: "ordered", autoSwitch: true, members: f.members }, 0n);
  const sessionId = (await f.create("group-restart-progress")).value.sessionId;
  const sessions = f.host.providerGroupSessionPort(), session = sessions.read(sessionId)!;
  const router = f.groups.router, signal = new AbortController().signal;
  const original = await router.readMember(f.key, f.members[0]!, { agentKind: session.agentKind, modelId: "text", ownTask: true }, signal);
  const remote = { ...f.members[1]!, kind: "device" as const };
  vi.spyOn(router, "readMember").mockResolvedValue({ ...original, member: remote, available: false, reachable: false });
  const release = vi.fn(), commit = vi.fn();
  const assignment = { group: f.key, member: remote, profile: { ...session.profile, backendId: remote.backendId },
    status: { ...original, member: remote }, snapshot: router.store.snapshot(f.key), assertCurrent: () => {}, release, commit };
  const pick = vi.spyOn(router, "pick").mockRejectedValue(new ProviderGroupUnavailableError());
  const progress = () => f.host.providerReconnect(f.store.getSession(sessionId));
  const delays: number[] = [];
  const service = new ProviderGroupService({ router, sessions, providerRestarting: member => restarting && member === remote,
    sleep: async delay => {
      delays.push(delay);
      expect(progress()).toEqual({ attempt: delays.length, maximumAttempts: restarting ? 6 : 5, providerRestarting: restarting });
    } });
  const failure = Object.assign(new Error("Peer connection ended."), { code: "HOSTED_SOURCE_DISCONNECTED", stateMayHaveChanged: false });
  await expect(service.nextAfterStartFailure({ sessionId, agentKind: session.agentKind, profile: session.profile }, assignment, failure, signal))
    .rejects.toBeInstanceOf(ProviderGroupUnavailableError);
  expect(delays).toEqual([3_000, 6_000, 12_000, 20_000, 20_000, ...(restarting ? [20_000] : [])]);
  expect(progress()).toBeUndefined();
  expect(pick).toHaveBeenCalledOnce();
  expect(release).toHaveBeenCalledOnce();
  expect(commit).not.toHaveBeenCalled();
});

it("obtains a fresh group lease after reconnecting a candidate and honors newly occupied capacity", async () => {
  const f = await fixture();
  f.groups.store.update(f.key, { strategy: "ordered", autoSwitch: true, members: f.members }, 0n);
  const sessionId = (await f.create("group-reconnect-capacity")).value.sessionId;
  const sessions = f.host.providerGroupSessionPort(), session = sessions.read(sessionId)!;
  const router = f.groups.router, signal = new AbortController().signal;
  const original = await router.readMember(f.key, f.members[0]!, { agentKind: session.agentKind, modelId: "text", ownTask: true }, signal);
  const recovered = { ...f.members[1]!, kind: "device" as const };
  vi.spyOn(router, "readMember").mockImplementation(async (_group, member) => member.key === recovered.key
    ? { ...original, member: recovered, available: true, reachable: true }
    : { ...original, available: false, reachable: true });
  const release = vi.fn(), commit = vi.fn();
  const firstAssignment = { group: f.key, member: recovered, profile: { ...session.profile, backendId: recovered.backendId },
    status: { ...original, member: recovered }, snapshot: router.store.snapshot(f.key), assertCurrent: () => {}, release, commit };
  const pick = vi.spyOn(router, "pick").mockResolvedValueOnce(firstAssignment)
    .mockRejectedValueOnce(new ProviderGroupUnavailableError()).mockImplementationOnce(async () => {
      expect(release).toHaveBeenCalledOnce();
      throw new ProviderGroupUnavailableError(undefined, true);
    });
  const handoff = vi.fn<ProviderGroupService["options"]["sessions"]["handoff"]>()
    .mockRejectedValueOnce(Object.assign(new Error("Peer connection ended."), { code: "HOSTED_SOURCE_DISCONNECTED", stateMayHaveChanged: false }));
  const service = new ProviderGroupService({ router, sessions: { ...sessions, handoff } });
  await expect(service.beforeSend(sessionId, signal)).rejects.toMatchObject({ code: "PROVIDER_GROUP_FULL" });
  expect(pick).toHaveBeenCalledTimes(3);
  expect(handoff).toHaveBeenCalledOnce();
  expect(commit).not.toHaveBeenCalled();
  expect(router.store.binding(sessionId)?.memberKey).toBe(f.members[0]!.key);
});
it("uses the same failure policy after native terminal failure and continues once without an intermediate terminal error", async () => {
  const f = await fixture(); f.groups.store.update(f.key, { strategy: "ordered", autoSwitch: true, members: f.members }, 0n);
  const sessionId = (await f.create("group-run-failure")).value.sessionId, next = vi.spyOn(f.second, "send");
  vi.spyOn(f.first, "send").mockImplementationOnce(async (_input: PromptInput, context: AdapterContext) => {
    await context.emit({ type: "error", terminal: true, error: { code: "PROVIDER_OVERLOADED", message: "Provider at capacity", phase: "turn", retryable: true, stateMayHaveChanged: false, recovery: "Try another member." } });
    await context.emit({ type: "done", outcome: "failed" });
  });
  f.send(sessionId, "continue-original"); await until(() => next.mock.calls.length === 1 && f.store.listRuns({ sessionId }).some(run => run.descriptor.state === "completed"));
  expect(f.store.getSession(sessionId).descriptor.backendId).toBe(f.second.id); expect(f.groups.store.cooling(f.key, Date.now())).toMatchObject([{ memberKey: f.members[0]!.key, cause: "overload" }]);
  expect(f.store.listEvents({ sessionId }).filter(event => event.payload.type === "error" && event.payload.terminal)).toEqual([]);
  expect(next.mock.calls[0]![0].text).toContain("continue-original");
});
it("never picks another member after a native dispatch outcome becomes unknown", async () => {
  const f = await fixture(); f.groups.store.update(f.key, { strategy: "ordered", autoSwitch: true, members: f.members }, 0n);
  const sessionId = (await f.create("group-unknown")).value.sessionId, next = vi.spyOn(f.second, "createSession"); f.first.injectFault(sessionId, "dispatch_unknown");
  const queued = f.send(sessionId, "do-once"); await until(() => f.store.getRun(queued.runId).descriptor.state === "dispatch_unknown");
  f.host.requestQueueDrain(sessionId); await new Promise(resolve => setTimeout(resolve, 40));
  expect(next).not.toHaveBeenCalled(); expect(f.store.getSession(sessionId).descriptor.backendId).toBe(f.first.id);
});
it("switches only after an explicitly closed startup failure and retains uncertain native creation", async () => {
  const f = await fixture(); f.groups.store.update(f.key, { strategy: "ordered", autoSwitch: true, members: f.members }, 0n);
  vi.spyOn(f.first, "createSession").mockRejectedValueOnce(new JokoError({ code: "NATIVE_START_FAILED", message: "Process exited", phase: "session_start", retryable: true, stateMayHaveChanged: false, recovery: "Use another member." }));
  const sessionId = (await f.create("group-start-failure")).value.sessionId; expect(f.store.getSession(sessionId).descriptor.backendId).toBe(f.second.id);
  const next = vi.spyOn(f.second, "createSession"); f.groups.router.clearTurn("unused");
  vi.spyOn(f.first, "createSession").mockRejectedValueOnce(new JokoError({ code: "NATIVE_START_UNKNOWN", message: "Lost response", phase: "session_start", retryable: false, stateMayHaveChanged: true, recovery: "Inspect." }));
  await expect(f.create("group-start-unknown")).rejects.toThrow(); expect(next).not.toHaveBeenCalled();
  expect(new SessionRuntimeHandoffStore(f.store).creation("group-start-unknown")?.phase).toBe("unknown");
});

it.each(["fallback", "closed", "unknown"] as const)("settles a dedicated Schedule's original Provider Group startup as %s", async outcome => {
  const f = await fixture();
  const source = f.store.getSession((await f.create("dedicated-schedule-source")).value.sessionId).descriptor;
  f.groups.store.update(f.key, { strategy: "ordered", autoSwitch: true, members: f.members }, 0n);
  const failure = (unknown: boolean) => new JokoError({ code: unknown ? "NATIVE_START_UNKNOWN" : "NATIVE_START_FAILED",
    message: "The original provider did not complete startup", phase: "session_start", retryable: !unknown,
    stateMayHaveChanged: unknown, recovery: "Inspect the original creation." });
  const first = vi.spyOn(f.first, "createSession").mockRejectedValueOnce(failure(outcome === "unknown"));
  const next = vi.spyOn(f.second, "createSession");
  if (outcome === "closed") next.mockRejectedValueOnce(failure(false));
  const adopt = vi.fn();
  const operationId = `dedicated-schedule-${outcome}`;
  const createDedicated = () => f.host.createServiceSession({ serviceKind: "dedicated_schedule", operationId,
    assertServiceScope: () => { expect(f.store.getSession(source.id).descriptor.binding).toEqual(source.binding); },
    originSessionId: source.id, originSessionGeneration: source.binding.generation, targetId: source.targetId,
    title: "Dedicated Schedule", providerId: "test", modelId: "text", permissionMode: "ask", planMode: false, fastMode: false,
    dedicatedSchedule: { requestHash: `sha256:${"a".repeat(64)}`, adopt } });
  const receipts = new SessionRuntimeHandoffStore(f.store);
  if (outcome === "fallback") {
    const created = (await createDedicated()).value.sessionId;
    expect(f.store.getSession(created).descriptor.backendId).toBe(f.second.id);
    expect(adopt).toHaveBeenCalledExactlyOnceWith(f.store, expect.objectContaining({ descriptor: expect.objectContaining({ id: created }) }));
    expect(receipts.creation(operationId)).toBeUndefined();
  } else {
    await expect(createDedicated()).rejects.toThrow();
    expect(adopt).not.toHaveBeenCalled();
    if (outcome === "closed") expect(receipts.creation(operationId)).toBeUndefined();
    else {
      expect(receipts.creation(operationId)?.phase).toBe("unknown");
      expect(f.store.getOperation(operationId).status).toBe("started");
      await expect(createDedicated()).rejects.toThrow();
    }
  }
  expect(first).toHaveBeenCalledOnce();
  expect(next).toHaveBeenCalledTimes(outcome === "unknown" ? 0 : 1);
});

it("enqueues hidden owner input completion once and strips its marker before native dispatch", async () => {
  const f = await fixture(), sessionId = (await f.create("input-completion")).value.sessionId, session = f.store.getSession(sessionId).descriptor;
  const scope = { sessionId, targetId: session.targetId, generation: session.binding.generation, assertCurrent: () => {} }, nativeSend = f.first.send.bind(f.first);
  const send = vi.spyOn(f.first, "send").mockImplementation(async (input, context) => {
    await context.emit({ type: "message_complete", role: "user", blocks: [{ kind: "text", text: input.text }] }); await nativeSend(input, context);
  });
  const metadata = "[Input handoff ended]\nStatus: finished\nSteps: 2";
  const first = f.host.enqueueInputHandoffCompletion(scope, "request", metadata), replay = f.host.enqueueInputHandoffCompletion(scope, "request", metadata);
  expect(replay.replayed).toBe(true); expect(replay.value.queueItemId).toBe(first.value.queueItemId);
  await until(() => f.store.getRun(first.value.runId).descriptor.state === "completed"); expect(send).toHaveBeenCalledOnce();
  expect(send.mock.calls[0]![0].inputHandoffContinuation).toBeUndefined();
  expect(f.store.getQueueItem(first.value.queueItemId).body).toMatchObject({ inputHandoffContinuation: { requestId: "request" } });
  // The durable event keeps its server-owned marker; public consumers hide it.
  expect(f.store.listEvents({ sessionId }).find(event => event.payload.type === "message_complete" && event.payload.role === "user")?.payload)
    .toMatchObject({ inputHandoffContinuation: { requestId: "request" } });
  expect(() => f.host.enqueueServiceInput({ operationId: "forged", sessionId, source: "system", prompt: { ...prompt("fake"), inputHandoffContinuation: { requestId: "fake" } } })).toThrow("original");
});
it("fails a queued hidden completion if its original owner scope expires before dispatch", async () => {
  const f = await fixture(), sessionId = (await f.create("expired-completion")).value.sessionId, session = f.store.getSession(sessionId).descriptor;
  f.store.setQueuePaused({ sessionId, paused: true, traceId: "pause" }); let live = true;
  const queued = f.host.enqueueInputHandoffCompletion({ sessionId, targetId: session.targetId, generation: session.binding.generation,
    assertCurrent: () => { if (!live) throw new Error("Original scope expired"); } }, "request", "[Input handoff ended]\nStatus: cancelled");
  live = false; const send = vi.spyOn(f.first, "send"); f.store.setQueuePaused({ sessionId, paused: false, traceId: "resume" }); f.host.requestQueueDrain(sessionId);
  await until(() => f.store.getQueueItem(queued.value.queueItemId).state === "failed"); expect(send).not.toHaveBeenCalled();
});
it("retains an unknown hidden-completion dispatch without repeating it", async () => {
  const f = await fixture(), sessionId = (await f.create("unknown-completion")).value.sessionId, session = f.store.getSession(sessionId).descriptor;
  f.first.injectFault(sessionId, "dispatch_unknown"); const send = vi.spyOn(f.first, "send");
  const queued = f.host.enqueueInputHandoffCompletion({ sessionId, targetId: session.targetId, generation: session.binding.generation, assertCurrent: () => {} }, "request", "[Input handoff ended]\nStatus: finished");
  await until(() => f.store.getQueueItem(queued.value.queueItemId).state === "dispatch_unknown");
  f.host.enqueueInputHandoffCompletion({ sessionId, targetId: session.targetId, generation: session.binding.generation, assertCurrent: () => {} }, "request", "[Input handoff ended]\nStatus: finished");
  f.host.requestQueueDrain(sessionId); await new Promise(resolve => setTimeout(resolve, 30)); expect(send).toHaveBeenCalledOnce();
});
it("rejects an SDK-forged hidden marker on an ordinary user message", async () => {
  const f = await fixture(), sessionId = (await f.create("fake-native-marker")).value.sessionId, originalSend = f.first.send.bind(f.first);
  vi.spyOn(f.first, "send").mockImplementationOnce(async (input, context) => {
    await context.emit({ type: "message_complete", role: "user", blocks: [{ kind: "text", text: input.text }], inputHandoffContinuation: { requestId: "sdk-forgery" } }); await originalSend(input, context);
  });
  const queued = f.send(sessionId, "ordinary-input"); await until(() => f.store.getQueueItem(queued.queueItemId).state === "completed");
  const user = f.store.listEvents({ sessionId }).find(event => event.payload.type === "message_complete" && event.payload.role === "user");
  expect(user?.payload).toMatchObject({ type: "message_complete", role: "user" }); expect(user?.payload.type === "message_complete" && user.payload.inputHandoffContinuation).toBeUndefined();
});
it("does not recreate a coordinator scope for a queued hidden completion after Host restart", async () => {
  const f = await fixture(), sessionId = (await f.create("restart-completion")).value.sessionId, session = f.store.getSession(sessionId).descriptor;
  f.store.setQueuePaused({ sessionId, paused: true, traceId: "pause" });
  const queued = f.host.enqueueInputHandoffCompletion({ sessionId, targetId: session.targetId, generation: session.binding.generation, assertCurrent: () => {} }, "request", "[Input handoff ended]\nStatus: finished");
  await f.host.dispose();
  const artifacts = new ArtifactStore({ rootDirectory: join(f.root, "restarted-artifacts"), repository: new OperationalArtifactRepository(f.store), ingestRoots: [f.root] }); await artifacts.initialize();
  const adapter = new FakeBackendAdapter({ ...PI_LIKE_PROFILE, id: f.first.id }), restarted = new SessionHost(f.store, artifacts, [adapter], {
    backendDescriptors: f.registry.descriptors().filter(backend => backend.id === f.first.id), backendDescriptorsAlreadyPublished: true
  }); await restarted.initialize();
  cleanups.unshift(() => restarted.dispose()); const send = vi.spyOn(adapter, "send");
  f.store.setQueuePaused({ sessionId, paused: false, traceId: "resume" }); restarted.requestQueueDrain(sessionId);
  await until(() => f.store.getQueueItem(queued.value.queueItemId).state === "failed"); expect(send).not.toHaveBeenCalled();
});

it("scopes overload cooldowns to modelId by default and intercepts bound sessions when their member is removed from an active group", async () => {
  const f = await fixture(false, undefined, "group-third");
  const allMembers = f.groups.sources().filter(row => row.providerId === "test").map(providerGroupDefaultMember);
  const saved = f.groups.store.update(f.key, { strategy: "ordered", autoSwitch: true, members: allMembers }, 0n);

  // Overload cooldowns scope to modelId by default without blocking other models on the same member
  f.groups.router.cool(f.key, allMembers[0]!, "overloaded-model", {}, { action: "switch", cause: "overload", connection: null, cool: true });
  expect(f.groups.store.cooling(f.key, Date.now())).toMatchObject([{ memberKey: allMembers[0]!.key, modelId: "overloaded-model", cause: "overload" }]);

  // Session initially binds to group-first (allMembers[0])
  const sessionId = (await f.create("removed-member-task")).value.sessionId;
  expect(f.groups.store.binding(sessionId)?.backendId).toBe(f.first.id);

  // Remove group-first from the active group while keeping group-second & group-third
  f.groups.store.update(f.key, { strategy: "ordered", autoSwitch: true, members: allMembers.slice(1) }, saved.revision);
  expect(f.groups.store.bindingRecord(sessionId)).toMatchObject({ released: false, memberRemoved: true });

  const firstSend = vi.spyOn(f.first, "send");
  const secondSend = vi.spyOn(f.second, "send");
  const queued = f.send(sessionId, "send-after-member-removal");
  await until(() => f.store.getQueueItem(queued.queueItemId).state === "completed");
  expect(firstSend).not.toHaveBeenCalled();
  expect(secondSend).toHaveBeenCalledOnce();
  expect(f.groups.store.binding(sessionId)?.backendId).toBe(f.second.id);
});
