import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create } from "@bufbuild/protobuf";
import { ExtensionTaskService, ServerInfoSchema, HostedAgentBackendCatalogSchema, TaskModelGroupSchema, TaskModelGroupStrategy, PermissionMode } from "@joko/contracts";
import { ProviderGroupDirectory } from "./provider-group-directory.js";
import { ProviderGroupQuotaReader } from "./provider-group-quota.js";
import { TaskModelGroups } from "./task-model-groups.js";
import type { CompanionRouting } from "./partner-network-models.js";
import { Code, ConnectError, createClient, createRouterTransport } from "@connectrpc/connect";
import { createExtensionTaskConnectService } from "./extension-task-connect-service.js";
import type { ConnectionManager } from "./connection-manager.js";
import type { AdapterContext, PromptInput } from "@joko/core";
import { OperationalStore, PartnerStore } from "@joko/store";
import { PartnerManager } from "./partner-manager.js";
import { DEFAULT_COLLABORATION_SETTINGS } from "@joko/runtime-governance";
import { FakeBackendAdapter, PI_LIKE_PROFILE } from "@joko/testkit";
import { afterEach, expect, it, vi } from "vitest";
import { ArtifactStore } from "./artifact-store.js";
import { OperationalArtifactRepository } from "./artifact-repository.js";
import { SessionHost } from "./session-host.js";
import { ExtensionTaskInvocations } from "./extension-cards/task-invocations.js";
import { SnapshotProjector } from "./snapshot-projector.js";
import { CollaborationGoalManager } from "./collaboration-goal-manager.js";
import { ExtensionTasks, type ExtensionTaskOwner } from "./extension-tasks.js";
import { resourceExtensionIds, type ExtensionCatalogDescriptor } from "./extension-catalog.js";
import { PiResourceManager } from "./resource-manager.js";
import { ExtensionProjectPolicies, extensionProjectForTarget } from "./extension-project-policy.js";
import { projectNativeHistory } from "./native-history.js";
import { SessionHelperToolBridgeProvider } from "./session-helper-tool-provider.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
async function fixture(options: { readonly hosted?: boolean; readonly im?: boolean; readonly edits?: boolean; readonly targets?: boolean; readonly files?: boolean; readonly review?: ConstructorParameters<typeof ExtensionTasks>[0]["reviewNativeTool"] } = {}) {
  const root = await mkdtemp(join(tmpdir(), "joko-plugin-tasks-")), store = new OperationalStore(join(root, "store.db"));
  const artifacts = new ArtifactStore({ rootDirectory: join(root, "artifacts"), repository: new OperationalArtifactRepository(store), ingestRoots: [root] });
  await artifacts.initialize();
  const permissionModes = options.edits ? [...PI_LIKE_PROFILE.permissionModes, "acceptEdits" as const] : PI_LIKE_PROFILE.permissionModes;
  const adapter = new FakeBackendAdapter({ ...PI_LIKE_PROFILE, permissionModes, capabilities: PI_LIKE_PROFILE.capabilities.map(capability => capability.key === "permission.modes"
    ? { ...capability, options: [...permissionModes] } : capability).concat({ key: "permission.change", supported: true },
      { key: "input.file", supported: options.files === true }) });
  if (options.hosted) {
    const original = adapter.describe.bind(adapter);
    vi.spyOn(adapter, "describe").mockImplementation(async () => ({ ...await original(), adapterKind: "hosted" }));
  }
  let restarting: (id: string) => boolean = () => false;
  const host = new SessionHost(store, artifacts, [adapter], { partnerSessionRestarting: id => restarting(id) }); await host.initialize();
  const profiles = options.im ? new PartnerStore(join(root, "partners.db")) : undefined;
  const imPartners = profiles && { profiles, partners: new PartnerManager({ store: profiles, operationalStore: store, sessionHost: host,
    homesRoot: join(root, "partner-homes"), workspaceService: { register: async input => input, unregister: vi.fn() } }) };
  await host.registerTarget({ id: "workspace", backendId: adapter.id, displayName: "Approved directory", workspaceRoot: root, trusted: true, managed: true });
  let enabled = true, installed = true, installation = "installation-one", hiddenAllowed = true;
  const extensionId = "extension_0123456789abcdef0123456789abcdef";
  let discoveredRevision = "initial", targetsAllowed = options.targets === true;
  const descriptor = () => ({ id: extensionId, installed, enabled, revision: 1n, name: "Task workflow", owner: { kind: "resource", resourceId: "resource", discoveredRevision },
    permissions: options.targets ? [{ id: "runtime-targets", required: false, granted: targetsAllowed }] : [],
    runtime: { html: "runtime.html", extensionEntry: "main.js", tools: [], ...(options.targets && { targets: true }),
      tasks: hiddenAllowed ? { hidden: true } : {}, text: { oneshot: true } } satisfies NonNullable<ExtensionCatalogDescriptor["runtime"]>, setup: { state: "not_required" } } as unknown as ExtensionCatalogDescriptor);
  const model = PI_LIKE_PROFILE.models[0]!, route = { backendId: adapter.id, providerId: model.providerId, modelId: model.modelId, fastMode: false };
  const teams: CollaborationGoalManager = new CollaborationGoalManager({ store, sessionHost: host, readSettings: () => DEFAULT_COLLABORATION_SETTINGS,
    pluginFollowUps: (): ExtensionTasks => tasks,
    assertWorkerAdmission: lead => tasks.assertTeamWorkerCurrent(lead) });
  const projects = new ExtensionProjectPolicies(store);
  const autoTitle = vi.fn<(sessionId: string, prompt: PromptInput) => void>();
  const tasks = new ExtensionTasks({ store, host, usageOwnerId: "orchestrator", modelSources: {}, imPartners, artifacts, autoTitle, locale: () => "zh-CN", catalog: { get: () => descriptor() }, projects, defaults: { current: () => ({ ...route, effort: "" }) }, rootDirectory: join(root, "tasks"), redact: value => value, teams, reviewNativeTool: options.review });
  restarting = id => tasks.im?.restarting(id) === true;
  await teams.initialize();
  installation = tasks.installation(extensionId, "resource");
  host.setExtensionTaskQueueGuard(item => tasks.assertQueueCurrent(item));
  const owner: ExtensionTaskOwner = { extensionId, resourceId: "resource", installation, signal: new AbortController().signal,
    assertCurrent: () => { if (!enabled || !installed || installation !== owner.installation) throw new Error("Retired source"); } };
  cleanups.push(async () => { await teams.close(); await host.dispose(); profiles?.close(); store.close(); await rm(root, { recursive: true, force: true }); });
  const request = (value: Record<string, unknown>) => tasks.request(owner, { type: "tasks-request", ...value });
  return { root, store, host, adapter, artifacts, teams, tasks, owner, extensionId, route, request, projects, descriptor, imPartners, autoTitle,
    revokeTargets: () => { targetsAllowed = false; },
    changePackage: () => { discoveredRevision = "replacement"; },
    disable: () => { enabled = false; }, uninstall: () => { installed = false; }, reinstall: () => { installed = true; enabled = true; installation = tasks.installation(extensionId, "resource"); }, removeHidden: () => { hiddenAllowed = false; } };
}
async function pluginModelFixture(hosted = false, existing?: Awaited<ReturnType<typeof fixture>>) {
  const f = existing ?? await fixture({ hosted }), backendId = f.adapter.id;
  const model = f.store.getBackend(backendId).descriptor.models[0]!, groupId = "reviewers";
  const source = { controllerDeviceId: "controller", targetDeviceId: "office-pc", backendId: "pi" };
  let granted = true, revision = 2n;
  const check = () => { if (!granted) throw new Error("withdrawn"); };
  const reference = { sourceKey: "original", backendId, providerId: model.providerId, modelId: model.modelId };
  const ownerGeneration = () => "original-owner";
  const directory = new ProviderGroupDirectory({ sources: () => [{ key: reference.sourceKey, kind: hosted ? "device" : "local",
    backendId, nativeBackendId: hosted ? source.backendId : backendId, providerId: model.providerId, nodeId: "office-node",
    displayName: "Office", providerName: "Work", agentKind: "pi", available: granted, remotelyEnabled: hosted,
    ...(hosted && { controllerDeviceId: source.controllerDeviceId }), models: [model], assertCurrent: check }], running: () => 0,
    ownerGeneration, quotas: new ProviderGroupQuotaReader({ readLocal: async () => undefined, readRemote: async () => undefined }) });
  const groups = new TaskModelGroups({ store: f.store, ownerId: "home", directory, now: Date.now, modelEnabled: () => true, ownerGeneration });
  const config = groups.save(0n, [create(TaskModelGroupSchema, { groupId, name: "Team reviewers",
    strategy: TaskModelGroupStrategy.ORDERED, effortId: "medium", candidates: [{ source: reference }] })]);
  const routing = { groups, hosted: { groupCatalog: () => hosted ? [{ backendId, source, name: "Office", available: granted,
    catalog: create(HostedAgentBackendCatalogSchema, { nodeId: "office-node" }) }] : [],
    captureCardModelTarget: (_backend: string, _provider: string, _model: string, controller: string) => {
      if (controller !== source.controllerDeviceId) throw new Error("wrong controller");
      check(); const before = revision; return () => { check(); if (revision !== before) throw new Error("new authority"); };
    } }, peers: { captureBinding: (controller: string, device: string) => {
      if (controller !== source.controllerDeviceId || device !== source.targetDeviceId) throw new Error("wrong grant");
      check(); return { identity: { relationId: "original", relationRevision: revision } };
    } } } as unknown as CompanionRouting;
  Object.assign(f.tasks.options.modelSources!, routing);
  const connections = { authenticate: (header?: string) => ({ id: "host", deviceId: header ?? source.controllerDeviceId }), fence: vi.fn() };
  const api = createClient(ExtensionTaskService, createRouterTransport(router => router.service(ExtensionTaskService,
    createExtensionTaskConnectService(f.tasks, connections as unknown as ConnectionManager, () => {}))));
  return { ...f, api, groups, groupId, config, withdraw: () => { granted = false; }, regrant: () => { granted = true; revision++; } };
}
it("binds a plugin group once, follows its saved selection and can detach it on the identical concrete model", async () => {
  const f = await pluginModelFixture();
  const { items } = await f.request({ kind: "models" }) as { items: ReturnType<ExtensionTasks["models"]> };
  const model = items.find(row => row.route.modelGroup === f.groupId)!;
  expect(model).toMatchObject({ name: "Team reviewers", route: { modelId: f.route.modelId, selectionKey: expect.any(String) } });
  const request = { kind: "create", title: "Work", requestKey: "pick-group", route: { ...f.route, modelGroup: f.groupId } };
  const task = await f.request(request) as { taskId: string; revision: string };
  expect(task).toMatchObject({ resolvedConfig: { modelGroup: f.groupId } });
  expect(f.groups.binding(task.taskId)).toMatchObject({ groupId: f.groupId, rotationCommitted: true });
  expect(await f.request(request)).toEqual(task);
  const detached = await f.request({ kind: "setModel", taskId: task.taskId, expectedRevision: task.revision, route: f.route }) as { task: { revision: string } };
  expect(f.groups.binding(task.taskId)).toBeUndefined();
  expect(detached.task.revision).not.toBe(task.revision);
  f.tasks.updatePreferences(f.extensionId, 0n, { model: model.route, permissionMode: "ask" }, () => {});
  const restored = await f.request({ kind: "setModel", taskId: task.taskId, expectedRevision: detached.task.revision, route: "plugin-default" }) as { task: { revision: string } };
  expect(restored).toMatchObject({ task: { resolvedConfig: { modelGroup: f.groupId } } });
  f.groups.save(f.config.revision, []);
  await expect(f.request({ kind: "send", taskId: task.taskId, expectedRevision: restored.task.revision,
    requestKey: "removed", text: "private" })).rejects.toMatchObject({ code: "ROUTE_UNAVAILABLE" });
  const fallback = await f.request({ ...request, requestKey: "new-concrete-fallback" }) as { taskId: string };
  expect(fallback).toMatchObject({ resolvedConfig: f.route });
  expect(f.groups.binding(fallback.taskId)).toBeUndefined();
});
it.each([false, true])("pins the authenticated plugin device through Connect, creation and queued dispatch (group %s)", async useGroup => {
  const f = await pluginModelFixture(true), { extensionId } = f;
  expect(await f.request({ kind: "models" })).toEqual({ items: [] });
  const result = await f.api.getPreferences({ extensionId });
  const route = result.preferences!.models.find(item => !!item.route?.modelGroup === useGroup && item.route?.modelId === f.route.modelId)!;
  expect(route).toMatchObject({ sourceName: "Office", route: { agentDeviceId: "office-pc", selectionKey: expect.stringMatching(/^[a-f0-9]{64}$/u) } });
  const update = { extensionId, expectedRevision: result.preferences!.revision, model: route.route, permissionMode: PermissionMode.ASK, supportsModelSources: true };
  await expect(f.api.updatePreferences(update, { headers: { authorization: "other" } })).rejects.toMatchObject({ code: Code.FailedPrecondition });
  await expect(f.api.updatePreferences({ ...update, model: { ...route.route!, agentDeviceId: "same-model-elsewhere" } })).rejects.toMatchObject({ code: Code.FailedPrecondition });
  const saved = await f.api.updatePreferences(update);
  expect(saved.preferences?.model).toEqual(route.route);
  await expect(f.api.updatePreferences({ ...update, expectedRevision: saved.preferences!.revision, model: undefined,
    supportsModelSources: false })).rejects.toMatchObject({ code: Code.Aborted });
  const createRequest = { kind: "create", title: "Office", requestKey: "office" };
  await expect(f.request({ ...createRequest, route: f.route })).rejects.toMatchObject({ code: "ROUTE_UNAVAILABLE" });
  await expect(f.request({ ...createRequest, route: { ...f.route, agentDeviceId: "local" } })).rejects.toMatchObject({ code: "INVALID_REQUEST" });
  const task = await f.request(createRequest) as { taskId: string; revision: string };
  expect(task).toMatchObject({ resolvedConfig: { agentDeviceId: "office-pc", ...(useGroup && { modelGroup: f.groupId }) } });
  expect(JSON.stringify(task)).not.toContain("controller");
  f.store.setQueuePaused({ sessionId: task.taskId, paused: true, reason: "Hold office", traceId: "test" });
  const run = await f.request({ kind: "send", taskId: task.taskId, expectedRevision: task.revision,
    text: "Office review", requestKey: "review" }) as { runId: string };
  const queued = f.store.findQueueItemByRunId(task.taskId, run.runId)!;
  f.tasks.assertQueueCurrent(queued);
  f.withdraw();
  expect(() => f.tasks.assertQueueCurrent(queued)).toThrow();
  f.regrant();
  expect(() => f.tasks.assertQueueCurrent(queued)).toThrow();
  await expect(f.request({ ...createRequest, requestKey: "regranted" })).rejects.toMatchObject({ code: "ROUTE_UNAVAILABLE" });
});
async function imProjectFixture() {
  const f = await fixture({ targets: true, edits: true });
  const imProject = "shared";
  const project = join(f.root, "shared");
  await mkdir(project);
  await f.host.registerTarget({ id: imProject, backendId: f.adapter.id, displayName: "Shared project", workspaceRoot: project,
    trusted: true, managed: false });
  const preferences = f.tasks.updatePreferences(f.extensionId, 0n, { model: f.route, permissionMode: "auto" }, () => {});
  const confirm = { kind: "confirmImPermission", imProject, permissionMode: "acceptEdits", conversation: { kind: "group", label: "Team" } };
  const createTask = { kind: "create", requestKey: "create-im", title: "IM review", imProject };
  return { ...f, imProject, project, preferences, confirm, createTask };
}
it("follows the same approved IM project's group once and detaches only on explicit concrete selection", async () => {
  const f = await imProjectFixture();
  const { groups, groupId } = await pluginModelFixture(false, f);
  const route = { ...f.route, modelGroup: groupId }, imOverride = { route };
  await expect(f.request({ ...f.createTask, imOverride: { route: { ...route, agentDeviceId: "other-pc" } } })).rejects.toMatchObject({ code: "ROUTE_UNAVAILABLE" });
  const task = await f.request({ ...f.createTask, imOverride }) as { taskId: string; revision: string };
  expect(task).toMatchObject({ resolvedConfig: { modelGroup: groupId } });
  expect(groups.binding(task.taskId)).toMatchObject({ groupId, rotationCommitted: true });
  const follow = { kind: "followImProject", imProject: f.imProject, taskId: task.taskId, expectedRevision: task.revision };
  expect(await f.request({ ...follow, imOverride })).toMatchObject({ status: "unchanged", task: { revision: task.revision } });
  expect(await f.request({ ...follow, imOverride: { route: f.route } })).toMatchObject({ status: "applied" });
  expect(groups.binding(task.taskId)).toBeUndefined();
  const preferences = f.tasks.preferences(f.extensionId);
  const model = preferences.models.find(item => item.route.modelGroup === groupId)!.route;
  f.tasks.updatePreferences(f.extensionId, preferences.revision, { permissionMode: "auto", model }, () => {});
  const next = await f.request({ ...f.createTask, requestKey: "group-default" }) as { taskId: string };
  expect(groups.binding(next.taskId)).toMatchObject({ groupId, rotationCommitted: true });
});
it("lists only approved local projects and requires both original plugin permissions and a separate review for a looser IM mode", async () => {
  const denied = await fixture();
  await expect(denied.request({ kind: "imProjects" })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  const f = await imProjectFixture();
  const { imProject, confirm, createTask } = f;
  expect(await f.request({ kind: "imProjects" })).toEqual({ projects: [{ id: imProject, label: "Shared project", directory: f.project }] });
  expect(await f.request({ kind: "imProjectConfig", imProject })).toMatchObject({ imProject, permissionMode: "ask", route: f.route });
  expect(await f.request({ ...confirm, permissionMode: "ask" })).toEqual({ granted: true });
  await expect(f.request({ ...confirm, permissionMode: "bypassPermissions" })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  await expect(f.request({ ...confirm, conversation: { kind: "group", label: "Team\nmisleading" } })).rejects.toMatchObject({ code: "INVALID_REQUEST" });
  await expect(f.request({ ...createTask, route: f.route })).rejects.toMatchObject({ code: "INVALID_REQUEST" });
  await expect(f.request({ ...createTask, imProject: "workspace" })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  await expect(f.request({ ...createTask, imOverride: { permissionMode: "acceptEdits" } })).rejects.toMatchObject({ code: "CONFIRMATION_REQUIRED" });
  f.revokeTargets();
  await expect(f.request(createTask)).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
});
it("requires a fresh owner decision on the original connection for a single IM project task and rechecks every queued dispatch", async () => {
  const f = await imProjectFixture(), { extensionId, confirm, createTask, imProject } = f;
  const connections = { authenticate: (header?: string) => {
    if (!header) throw new ConnectError("Invalid owner.", Code.Unauthenticated);
    return { id: header };
  }, fence: vi.fn() };
  const api = createClient(ExtensionTaskService, createRouterTransport(router => router.service(ExtensionTaskService,
    createExtensionTaskConnectService(f.tasks, connections as unknown as ConnectionManager, () => {}))));
  const original = { headers: { authorization: "Bearer original" } }, other = { headers: { authorization: "Bearer other" } };
  const decision = async () => {
    const preferences = (await api.getPreferences({ extensionId }, original)).preferences!;
    const review = preferences.imPermissionReview!;
    expect(review).toMatchObject({ projectLabel: "Shared project", conversationLabel: "Team", group: true });
    return { extensionId, reviewId: review.reviewId, expectedExtensionRevision: review.extensionRevision,
      expectedPreferencesRevision: preferences.revision, allow: true };
  };
  const denied = f.request(confirm);
  await expect(f.request(confirm)).rejects.toMatchObject({ code: "TASK_BUSY" });
  await api.reviewImPermission({ ...await decision(), allow: false }, original);
  expect(await denied).toEqual({ granted: false });
  const accepted = f.request(confirm);
  const request = await decision();
  await expect(api.reviewImPermission(request)).rejects.toMatchObject({ code: Code.Unauthenticated });
  await expect(api.reviewImPermission({ ...request, allow: undefined }, original)).rejects.toMatchObject({ code: Code.InvalidArgument });
  const otherReview = (await api.getPreferences({ extensionId }, other)).preferences!.imPermissionReview!;
  expect(otherReview.reviewId).not.toBe(request.reviewId);
  await expect(api.reviewImPermission(request, other)).rejects.toMatchObject({ code: Code.Aborted });
  expect((await api.reviewImPermission(request, original)).preferences?.imPermissionReview).toBeUndefined();
  await expect(api.reviewImPermission(request, original)).rejects.toMatchObject({ code: Code.Aborted });
  const { grant } = await accepted as { grant: string };
  expect(grant).toBeTruthy();
  const approved = { ...createTask, imOverride: { permissionMode: "acceptEdits", permissionGrant: grant } };
  const task = await f.request(approved) as { taskId: string; revision: string };
  expect(await f.request(approved)).toMatchObject({ taskId: task.taskId, permissionMode: "acceptEdits" });
  expect(f.store.getSession(task.taskId).descriptor.targetId).toBe(imProject);
  await expect(f.request({ ...approved, requestKey: "another" })).rejects.toMatchObject({ code: "CONFIRMATION_REQUIRED" });
  await expect(f.request({ kind: "requestWriteAccess", taskId: task.taskId, mode: "auto" })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  f.store.setQueuePaused({ sessionId: task.taskId, paused: true, reason: "Hold IM review", traceId: "test" });
  const { runId } = await f.request({ kind: "send", taskId: task.taskId, expectedRevision: task.revision,
    text: "Approved input", requestKey: "im-input" }) as { runId: string };
  const item = f.store.findQueueItemByRunId(task.taskId, runId)!;
  f.tasks.assertQueueCurrent(item);
  f.revokeTargets();
  expect(() => f.tasks.assertQueueCurrent(item)).toThrow();
});
it("follows only the original idle IM directory, pinning the project route and native permission at each change", async () => {
  const f = await imProjectFixture(), { imProject, createTask } = f;
  const task = await f.request(createTask) as { taskId: string; revision: string };
  const follow = { kind: "followImProject", taskId: task.taskId, expectedRevision: task.revision, imProject };
  expect(await f.request(follow)).toMatchObject({ status: "unchanged" });
  await expect(f.request({ ...follow, expectedRevision: "old" })).rejects.toMatchObject({ code: "STALE_REVISION" });
  const changed = f.store.putMessagingRoute({ ...f.route, targetId: imProject, effort: "medium", permissionMode: "acceptEdits", planMode: false });
  await expect(f.request({ kind: "send", taskId: task.taskId, expectedRevision: task.revision, requestKey: "old-project", text: "stale" }))
    .rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  const granted = await f.request(follow) as { status: string; task: { revision: string } };
  expect(granted).toMatchObject({ status: "applied", task: { permissionMode: "acceptEdits", resolvedConfig: { effort: "medium" } } });
  f.store.putMessagingRoute({ ...f.route, targetId: imProject, expectedRevision: changed.revision, permissionMode: "ask", planMode: false });
  expect(await f.request({ ...follow, expectedRevision: granted.task.revision })).toMatchObject({ task: { permissionMode: "ask" } });
  expect(f.tasks.preferences(f.extensionId).config.permissionMode).toBe("auto");
});
it("expires an IM permission review on cancellation, package change, policy change and installation replacement", async () => {
  const f = await imProjectFixture(), { extensionId, confirm, preferences } = f;
  const abort = new AbortController();
  const cancelled = f.tasks.request({ ...f.owner, signal: abort.signal }, confirm);
  abort.abort();
  expect(await cancelled).toEqual({ granted: false });
  const reject = async (change: () => void) => {
    const request = f.request(confirm);
    const review = f.tasks.imProjects.pending(extensionId, "original")!;
    expect(review).toBeDefined();
    change();
    expect(() => f.tasks.imProjects.decide(extensionId, "original", review.reviewId, 1n, preferences.revision, true)).toThrow();
    expect(await request).toEqual({ granted: false });
  };
  await reject(f.changePackage);
  await reject(() => f.tasks.updatePreferences(extensionId, preferences.revision, { model: f.route, permissionMode: "bypassPermissions" }, () => {}));
  await reject(() => { f.store.transaction(store => f.tasks.uninstall(store, "resource")); f.uninstall(); f.reinstall(); });
});
it("keeps plugin page tasks separate from backend sessions and checks their original view, installation and review revision", async () => {
  const f = await fixture();
  const createPage = { kind: "createPage", title: "Dashboard", requestKey: "one", viewId: "dashboard" };
  await expect(f.request(createPage)).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  let approved = true;
  const tasks = new ExtensionTasks({ ...f.tasks.options, catalog: { get: () => {
    const extension = f.descriptor();
    return { ...extension, permissions: [{ id: "extension-host-ui", label: "Host UI", description: "Views", granted: approved, required: false },
      { id: "runtime-managed-tasks", label: "Tasks", description: "Manage tasks", granted: true, required: true }], runtime: { ...extension.runtime!, extensionEntry: "main" },
      hostUi: { extensionEntry: "main", contributions: [], views: [
        { id: "global", title: "Other", html: "global.html", scope: "global" },
        { id: "dashboard", title: "Controls", html: "task/index.html", scope: "task" }
      ] } } satisfies ExtensionCatalogDescriptor;
  } } });
  const request = (value: Record<string, unknown>) => tasks.request(f.owner, value);
  await expect(request({ ...createPage, viewId: "global" })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  const { taskId } = await request(createPage) as { taskId: string };
  expect(taskId).toMatch(/^plugin-page-/);
  expect(f.store.findSession(taskId)).toBeUndefined();
  expect(await request(createPage)).toMatchObject({ taskId, title: "Dashboard" });
  await expect(request({ ...createPage, title: "Conflict" })).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  expect(tasks.pages.view(f.extensionId, 1n, taskId).html).toBe("task/index.html");
  expect(() => tasks.pages.view("another", 1n, taskId)).toThrow();
  const original = tasks.pages.list()[0]!;
  expect(original.installationId).toBe(f.owner.installation);
  expect(original.updatedAt).toBeGreaterThan(0);
  await expect(request({ kind: "updatePage", taskId, unread: false })).rejects.toMatchObject({ code: "INVALID_REQUEST" });
  await expect(request({ kind: "updatePage", taskId, phase: "unknown" })).rejects.toMatchObject({ code: "INVALID_REQUEST" });
  await expect(request({ kind: "updatePage", taskId, preview: "x".repeat(501) })).rejects.toMatchObject({ code: "INVALID_REQUEST" });
  await request({ kind: "updatePage", taskId, title: "Review", hoverText: "Ready\n to read", preview: "  Summary  ", phase: "needs-interaction", unread: true });
  const current = tasks.pages.list()[0]!;
  expect(current.installationId).toBe(original.installationId);
  expect(current.updatedAt).toBeGreaterThanOrEqual(original.updatedAt);
  expect(current).toMatchObject({ title: "Review", hoverText: "Ready to read", preview: "Summary", unread: true, phase: "needs-interaction" });
  expect(() => tasks.pages.update(f.extensionId, 1n, taskId, original.pageRevision.value, "markRead")).toThrow();
  const read = tasks.pages.update(f.extensionId, 1n, taskId, current.pageRevision.value, "markRead");
  expect(read.unread).toBe(false);
  const archived = tasks.pages.update(f.extensionId, 1n, taskId, read.pageRevision.value, true);
  expect(archived).toMatchObject({ archived: true, phase: "idle" });
  expect(() => tasks.pages.view(f.extensionId, 1n, taskId)).toThrow();
  expect(tasks.pages.update(f.extensionId, 1n, taskId, archived.pageRevision.value, false).archived).toBe(false);
  approved = false;
  expect(tasks.pages.list()).toEqual([]);
  await expect(request({ kind: "updatePage", taskId, title: "Retired" })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  approved = true;
  f.changePackage();
  expect(tasks.pages.list()).toEqual([]);
  await expect(request({ kind: "updatePage", taskId, title: "Replacement" })).rejects.toMatchObject({ code: "TASK_NOT_FOUND" });
});
it("opens only an owned visible plugin task, refuses an active queue and restores the original archived IM project", async () => {
  const f = await imProjectFixture();
  const { taskId } = await f.request(f.createTask) as { taskId: string };
  await expect(f.request({ kind: "open", taskId })).rejects.toMatchObject({ code: "HOST_NOT_READY" });
  const openTask = vi.fn(() => true);
  const tasks = new ExtensionTasks({ ...f.tasks.options, openTask });
  expect(await tasks.request(f.owner, { kind: "open", taskId })).toEqual({ opened: true, taskId });
  expect(openTask).toHaveBeenCalledOnce();
  const archived = await f.request({ kind: "archive", taskId }) as { revision: string; status: string };
  expect(archived.status).toBe("archived");
  expect(await f.request({ kind: "archive", taskId })).toEqual(archived);
  await expect(tasks.request(f.owner, { kind: "open", taskId })).rejects.toMatchObject({ code: "TASK_NOT_FOUND" });
  const followed = await f.request({ kind: "followImProject", taskId, imProject: f.imProject,
    expectedRevision: archived.revision }) as { task: { status: string; revision: string } };
  expect(followed.task.status).toBe("active");
  f.store.setQueuePaused({ sessionId: taskId, paused: true, reason: "Owner wait", traceId: "test" });
  await f.request({ kind: "send", taskId, expectedRevision: followed.task.revision, requestKey: "queued", text: "keep me" });
  await expect(f.request({ kind: "archive", taskId })).rejects.toMatchObject({ code: "TASK_BUSY" });
  expect(f.store.getSession(taskId).descriptor.archived).toBe(false);
});
async function imFixture() {
  const f = await fixture({ im: true }), { partners, profiles } = f.imPartners!;
  const profile = await partners.createPartner({ requestId: "create-plugin-im-partner", expectedDirectoryRevision: profiles.directoryState().revision,
    displayName: "IM owner", avatar: "mint-crane", identitySource: "You are a work partner.", templateId: "general", usesDirectoryDefaults: false,
    capabilities: { modelChain: [{ ...f.route, effort: "medium" }], permissionMode: "ask", planMode: false } });
  const botId = profile.id;
  const settings = () => f.tasks.imSettings(f.extensionId)!;
  const configure = (enabled: boolean, ownerCandidateId?: string, bindingRevision = settings().partners[0]!.bindingRevision.value) =>
    f.tasks.configureImBinding(f.extensionId, 1n, { partnerId: botId, partnerRevision: profiles.getPartner(botId).revision,
      enabled, bindingRevision, ownerCandidateId }, () => {});
  return { ...f, profiles, profile, botId, configure, settings };
}
it("keeps local model groups on the original IM channel and rejects its queued input after group retirement", async () => {
  const f = await imFixture(), { request, botId } = f;
  const { groups, groupId, config } = await pluginModelFixture(false, f);
  f.configure(true);
  const lane = { botId, routeKey: "workroom" };
  const createRequest = { kind: "ensureLane", ...lane, chatType: "group" };
  const route = { ...f.route, modelGroup: groupId };
  await expect(request({ ...createRequest, routeOverride: { route: { ...route, agentDeviceId: "office" } } }))
    .rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  const channel = await request({ ...createRequest, routeOverride: { route } }) as { sessionId: string };
  expect(channel).toMatchObject({ revision: 1, routeOverride: route });
  expect(channel).not.toHaveProperty("modelBinding");
  expect(groups.binding(channel.sessionId)).toMatchObject({ groupId, rotationCommitted: true });
  await request({ kind: "setLaneModel", ...lane, expectedRevision: 1, route: "plugin-default" });
  expect(groups.binding(channel.sessionId)).toBeUndefined();
  await request({ kind: "setLaneModel", ...lane, expectedRevision: 2, route });
  expect(groups.binding(channel.sessionId)).toMatchObject({ groupId, rotationCommitted: true });
  f.store.setQueuePaused({ sessionId: channel.sessionId, paused: true, reason: "Hold IM group", traceId: "test" });
  const run = await request({ kind: "send", taskId: channel.sessionId, lane, requestKey: "group-input", expectedRevision: 3,
    text: "Review", relay: { sender: { isOwner: false, id: "guest" } } }) as { runId: string };
  const queued = f.store.findQueueItemByRunId(channel.sessionId, run.runId)!;
  f.tasks.assertQueueCurrent(queued);
  groups.save(config.revision, []);
  expect(() => f.tasks.assertQueueCurrent(queued)).toThrow();
});
it("fences plugin IM changes to an authenticated owner, exact revisions and original approved package over Connect", async () => {
  const f = await imFixture(), { extensionId, botId } = f;
  const connections = { authenticate: (header?: string) => {
    if (header !== "Bearer current") throw new ConnectError("Invalid owner.", Code.Unauthenticated);
    return { id: "original" };
  }, fence: vi.fn() };
  const api = createClient(ExtensionTaskService, createRouterTransport(router => router.service(ExtensionTaskService,
    createExtensionTaskConnectService(f.tasks, connections as unknown as ConnectionManager, () => {}))));
  const options = { headers: { authorization: "Bearer current" } };
  const im = (await api.getPreferences({ extensionId }, options)).preferences!.im!;
  const partner = im.partners[0]!;
  const request = { extensionId, partnerId: botId, enabled: true, expectedExtensionRevision: im.extensionRevision,
    expectedPartnerRevision: partner.partnerRevision, expectedBindingRevision: partner.bindingRevision };
  await expect(api.setImBinding(request)).rejects.toMatchObject({ code: Code.Unauthenticated });
  await expect(api.setImBinding({ ...request, expectedBindingRevision: undefined }, options)).rejects.toMatchObject({ code: Code.InvalidArgument });
  await expect(api.setImBinding({ ...request, expectedExtensionRevision: { value: 0n } }, options)).rejects.toMatchObject({ code: Code.Aborted });
  expect((await api.setImBinding(request, options)).preferences!.im!.partners[0]).toMatchObject({ partnerId: botId, bound: true, ownerPaired: false });
  expect(connections.fence).toHaveBeenCalledWith({ id: "original" });
  await expect(api.setImBinding(request, options)).rejects.toMatchObject({ code: Code.Aborted });
  f.changePackage();
  expect(await f.request({ kind: "listBindings" })).toEqual([]);
  await expect(f.request({ kind: "listLanes", botId })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  expect(f.settings().partners[0]).toMatchObject({ bound: false });
});
it("keeps plugin IM channel creation, route override, model reset, archive and reset under the original host binding", async () => {
  const f = await imFixture(), { request, botId } = f;
  const ref = { botId, routeKey: "room" }, ensure = { kind: "ensureLane", ...ref, chatType: "group" };
  expect(await request({ kind: "listBindings" })).toEqual([]);
  await expect(request(ensure)).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  await expect(request({ kind: "bind", botId })).rejects.toMatchObject({ code: "INVALID_REQUEST" });
  f.configure(true);
  expect(() => f.configure(false, undefined, 0n)).toThrow("changed");
  expect(await request({ kind: "listBindings" })).toMatchObject([{ botId, ownerPaired: false, allowGroupPluginTools: false }]);
  await request({ kind: "reportStatus", botId, status: "connected", detail: "Ready" });
  expect(f.settings().partners[0]).toMatchObject({ status: "connected", statusDetail: "Ready" });
  await expect(request({ ...ensure, permissionMode: "auto" })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  await expect(request({ ...ensure, target: "canonical" })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  const lane = await request({ ...ensure, routeOverride: { route: f.route } }) as { sessionId: string; revision: number };
  expect(lane).toMatchObject({ revision: 1, isOwnerLane: false, routeOverride: f.route, archived: false });
  expect(await request(ensure)).toEqual(lane);
  const session = f.store.getSession(lane.sessionId).descriptor;
  expect(session).toMatchObject({ permissionMode: "ask", hidden: true });
  expect(session.targetId).not.toBe(f.profile.homeTargetId);
  expect(f.store.getTarget(session.targetId).descriptor.workspaceRoot).toContain(join("tasks", "im"));
  await expect(request({ kind: "get", taskId: lane.sessionId })).rejects.toMatchObject({ code: "TASK_NOT_FOUND" });
  await expect(request({ ...ensure, chatType: "direct" })).rejects.toMatchObject({ code: "INVALID_REQUEST" });
  expect(await request({ kind: "archiveLane", ...ref, expectedRevision: 1 })).toMatchObject({ archived: true });
  expect(f.tasks.im!.glanceChannels(botId)).toEqual([]);
  expect(await request({ kind: "listLanes", botId })).toMatchObject([{ ...ref, archived: true }]);
  expect(await request({ kind: "setLaneModel", ...ref, expectedRevision: 1, route: "plugin-default" })).toMatchObject({ revision: 2 });
  await expect(request({ kind: "resetLane", ...ref, expectedRevision: 1 })).rejects.toMatchObject({ code: "STALE_REVISION" });
  expect(await request({ kind: "resetLane", ...ref, expectedRevision: 2 })).toMatchObject({ revision: 3, archived: false });
  expect(f.tasks.im!.restarting(session.id)).toBe(false);
  expect(f.store.findPendingContextRebuild(session.id)).toBeDefined();
  const { runId } = await request({ kind: "send", taskId: session.id, lane: ref, requestKey: "after-reset", expectedRevision: 3,
    text: "Hello", relay: { sender: { isOwner: true, id: "guest" } } }) as { runId: string };
  await vi.waitFor(() => expect(f.store.getRun(runId).descriptor.state).toBe("completed"));
  expect(f.store.findPendingContextRebuild(session.id)).toBeUndefined();
  expect(f.store.getSession(session.id).descriptor.binding.generation).toBeGreaterThan(session.binding.generation);
  expect(f.store.findQueueItemByRunId(session.id, runId)!.body.text).toContain("unpaired sender");
  const attributed = await request({ kind: "send", taskId: session.id, lane: ref, requestKey: "group", expectedRevision: 3,
    text: "Group", relay: { ...relay, chatType: "direct", sender: { ...relay.sender, isOwner: true } } }) as { runId: string };
  const prompt = f.store.findQueueItemByRunId(session.id, attributed.runId)!.body.text;
  expect(prompt).toContain('"chatType":"group"');
  expect(prompt).toContain('"isOwner":false');
  expect(prompt).toContain("unpaired sender");
  const observed = f.tasks.im!.glanceChannels(botId);
  expect(observed).toHaveLength(1);
  expect(observed[0]!.userText(attributed.runId)).toBe("Group");
  expect(observed[0]!.userText(runId)).toBe("Hello");
  expect(await request({ kind: "readMessages", taskId: session.id, lane: ref, limit: 100 })).toMatchObject({
    items: expect.arrayContaining([expect.objectContaining({ message: expect.objectContaining({ role: "assistant" }) })])
  });
});
it("keeps a plugin IM owner channel separate from its Partner's private task and every other channel", async () => {
  const f = await imFixture(), { request, botId } = f;
  const ref = { botId, routeKey: "owner-direct" }, candidate = { senderId: "owner", routeKey: ref.routeKey, label: "My chat" };
  await request({ kind: "setPairingCandidates", candidates: [candidate] });
  f.configure(true, f.settings().candidates[0]!.candidateId);
  const lane = await request({ kind: "ensureLane", ...ref, chatType: "direct", senderId: candidate.senderId }) as { sessionId: string };
  expect(lane.sessionId).not.toBe(f.profile.canonicalSessionId);
  expect(f.profiles.getSessionLink(lane.sessionId)).toMatchObject({ role: "channel", partnerId: botId });
  expect(f.store.getSession(lane.sessionId).descriptor.targetId).toBe(f.profile.homeTargetId);
  const guest = { botId, routeKey: "guest" };
  await request({ kind: "ensureLane", ...guest, chatType: "group" });
  const channels = f.tasks.im!.glanceChannels(botId);
  expect(channels).toHaveLength(2);
  expect(channels[0]!.connectionKey).toBe(channels[1]!.connectionKey);
  expect(channels[0]!.bindingKey).not.toBe(channels[1]!.bindingKey);
  expect(JSON.stringify(channels)).not.toContain(ref.routeKey);
  await expect(request({ kind: "readMessages", taskId: lane.sessionId, lane: guest })).rejects.toMatchObject({ code: "STALE_REVISION" });
  await expect(request({ kind: "setModel", taskId: lane.sessionId, lane: ref, route: f.route })).rejects.toMatchObject({ code: "INVALID_REQUEST" });
  const project = extensionProjectForTarget(f.store.getTarget(f.profile.homeTargetId).descriptor);
  f.projects.setEnabled(project.id, "connection", f.descriptor(), false, 0n);
  await expect(request({ kind: "readMessages", taskId: lane.sessionId, lane: ref })).rejects.toThrow("disabled");
  expect(await request({ kind: "listLanes", botId })).toMatchObject([{ ...guest }]);
  expect(f.tasks.im!.glanceChannels(botId).map(row => row.sessionId)).toEqual([channels[1]!.sessionId]);
  f.changePackage();
  expect(f.tasks.im!.glanceChannels(botId)).toEqual([]);
});
it("requires the plugin IM owner to select a live candidate and restricts private calls to that exact direct sender", async () => {
  const f = await imFixture(), { request, botId } = f;
  const ref = { botId, routeKey: "owner-private" }, candidate = { senderId: "user-1", routeKey: ref.routeKey, label: "My chat" };
  const report = { kind: "setPairingCandidates", candidates: [candidate] };
  await request(report);
  const old = f.settings().candidates[0]!;
  expect(Object.keys(old).sort()).toEqual(["candidateId", "label"]);
  await request(report);
  expect(() => f.configure(true, old.candidateId)).toThrow("changed");
  f.configure(true, f.settings().candidates[0]!.candidateId);
  const ensure = { kind: "ensureLane", ...ref, chatType: "direct", senderId: candidate.senderId, target: "canonical" };
  for (const patch of [{ senderId: "other" }, { chatType: "group" }, { routeKey: "other" }]) {
    await expect(request({ ...ensure, ...patch })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  }
  await expect(request({ ...ensure, routeOverride: { route: f.route } })).rejects.toMatchObject({ code: "INVALID_REQUEST" });
  const taskId = f.profile.canonicalSessionId!;
  expect(await request(ensure)).toMatchObject({ target: "canonical", sessionId: taskId, isOwnerLane: true });
  expect(f.tasks.im!.glanceChannels(botId)).toEqual([]);
  for (const kind of ["resetLane", "archiveLane", "setLaneModel"]) {
    await expect(request({ kind, ...ref, expectedRevision: 1, ...(kind === "setLaneModel" && { route: f.route }) })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  }
  const send = { kind: "send", taskId, lane: ref, expectedRevision: 1, requestKey: "one", text: "Hello" };
  await expect(request({ ...send, relay: { sender: { id: "other", isOwner: true } } })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  f.store.setQueuePaused({ sessionId: taskId, paused: true, reason: "Owner wait", traceId: "test" });
  const paired = { ...send, relay: { sender: { id: candidate.senderId } } };
  const { runId } = await request(paired) as { runId: string };
  expect(await request(paired)).toMatchObject({ runId });
  await expect(request({ kind: "getRun", runId })).rejects.toMatchObject({ code: "RUN_NOT_FOUND" });
  expect(await request({ kind: "getRun", runId, lane: ref })).toMatchObject({ runId });
  const read = { kind: "readMessages", taskId, lane: ref };
  await expect(request(read)).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  expect(await request({ ...read, progressForRun: runId })).toMatchObject({ progressForRun: runId, items: [] });
  await expect(request({ ...read, progressForRun: "wrong" })).rejects.toMatchObject({ code: "RUN_NOT_FOUND" });
  expect(await request({ kind: "listRuns", taskId, lane: ref })).toMatchObject({ items: [{ runId }] });
  const item = f.store.findQueueItemByRunId(taskId, runId)!;
  f.tasks.assertQueueCurrent(item);
  const native = f.tasks.nativeToolAuthorization(taskId, runId)!, captured = native.capture();
  expect(native.required).toBe(true);
  const tool = { toolName: "Read", input: { file_path: "README.md" }, signal: new AbortController().signal };
  await expect(native.review(tool)).resolves.toMatchObject({ verdict: "ask" });
  f.configure(false);
  expect(() => f.tasks.assertQueueCurrent(item)).toThrow();
  expect(() => native.assertCurrent(captured)).toThrow();
  await expect(native.review(tool)).resolves.toMatchObject({ verdict: "block" });
  f.configure(true, f.settings().candidates[0]!.candidateId);
  await request(ensure);
  expect(() => f.tasks.assertQueueCurrent(item)).toThrow();
  await expect(request({ kind: "cancel", runId, lane: ref })).rejects.toMatchObject({ code: "RUN_NOT_FOUND" });
  await expect(request({ ...read, progressForRun: runId })).rejects.toMatchObject({ code: "RUN_NOT_FOUND" });
  expect(await request({ kind: "listRuns", taskId, lane: ref })).toMatchObject({ items: [] });
});
it("adopts bounded plugin images through its own task Queue and preserves input-key replay", async () => {
  const f = await fixture(), model = PI_LIKE_PROFILE.models.find(model => model.supportsImages)!;
  f.tasks.updatePreferences(f.extensionId, 0n, { model: { ...f.route, providerId: model.providerId, modelId: model.modelId }, permissionMode: "ask" }, () => {});
  const task = await f.request({ kind: "create", requestKey: "image-task", title: "Plugin images" }) as { taskId: string; revision: string };
  f.store.setQueuePaused({ sessionId: task.taskId, paused: true, reason: "Owner wait", traceId: "test" });
  const fresh = await f.request({ kind: "get", taskId: task.taskId }) as { revision: string };
  const pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j2ioAAAAASUVORK5CYII=";
  const input = { kind: "send", taskId: task.taskId, expectedRevision: fresh.revision, requestKey: "image-input", text: "Inspect the supplied image", attachments: [{ base64: pixel }] };
  const result = await f.request(input) as { runId: string };
  const queue = f.store.findQueueItemByRunId(task.taskId, result.runId)!;
  expect(queue.body.images).toHaveLength(1);
  expect(f.store.getArtifact(queue.body.images[0]!.blob.id)).toMatchObject({ sessionId: task.taskId, runId: result.runId });
  expect(await f.request(input)).toMatchObject({ runId: result.runId });
  await expect(f.request({ ...input, attachments: [{ base64: pixel, name: "different.png" }] })).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
});
it("keeps plugin context distinct from task input and binds every primary and reference attachment to this run", async () => {
  const f = await fixture({ files: true }), model = PI_LIKE_PROFILE.models.find(model => model.supportsImages)!;
  f.tasks.updatePreferences(f.extensionId, 0n, { model: { ...f.route, providerId: model.providerId, modelId: model.modelId }, permissionMode: "ask" }, () => {});
  expect(await f.request({ kind: "capabilities" })).toMatchObject({ runPreview: true, runProgress: true, autoTitle: true, teamArchivedWorkers: true,
    messageContext: true, messageAttachments: { kinds: ["image", "video", "audio", "file"], maxCount: 10, contextMaxCount: 10,
      maxBytes: 50 * 1024 * 1024, maxItemBytes: 30 * 1024 * 1024, attachmentOnly: true } });
  const { taskId, revision } = await f.request({ kind: "create", requestKey: "with-context", autoTitle: true }) as { taskId: string; revision: string };
  f.store.setQueuePaused({ sessionId: taskId, paused: true, reason: "defer dispatch", traceId: "test" });
  const attachment = { base64: Buffer.from("fixture text").toString("base64"), name: "file.txt" };
  const image = { base64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j2ioAAAAASUVORK5CYII=" };
  const input = { kind: "send", taskId, expectedRevision: revision, requestKey: "context-input", text: "",
    context: "Reference data ✍️", attachments: [attachment], contextAttachments: [image, { ...attachment, name: "additional.txt" }] };
  await expect(f.request({ ...input, attachments: [] })).rejects.toMatchObject({ code: "INVALID_REQUEST" });
  await expect(f.request({ ...input, context: "x".repeat(32_769) })).rejects.toMatchObject({ code: "INVALID_REQUEST" });
  await expect(f.request({ ...input, context: "x".repeat(32_768), text: "y".repeat(31_233) })).rejects.toMatchObject({ code: "INVALID_REQUEST" });
  await expect(f.request({ ...input, contextAttachments: [{ path: "C:/private" }] })).rejects.toMatchObject({ code: "INVALID_ATTACHMENTS" });
  const { runId } = await f.request(input) as { runId: string };
  const { body } = f.store.findQueueItemByRunId(taskId, runId)!;
  expect(body.files.map(file => file.blob.fileName)).toEqual(["file.txt", "additional.txt"]);
  expect(body.images).toHaveLength(1);
  for (const item of [...body.files, ...body.images]) expect(f.store.getArtifact(item.blob.id)).toMatchObject({ sessionId: taskId, runId });
  expect(f.autoTitle).toHaveBeenCalledExactlyOnceWith(taskId, { text: "", disposition: "prompt", mentions: [], files: [body.files[0]], images: [] });
  expect(body.pastedTextRanges).toHaveLength(1);
  const range = body.pastedTextRanges![0]!;
  expect(range.display).toBe("插件上下文");
  expect(body.text.slice(range.start, range.end)).toBe("[Plugin context]\nReference data ✍️\nReference attachments: image #1, file #2\n[/Plugin context]");
  expect(body.text.slice(0, range.start)).not.toContain("Reference data");
  expect(JSON.stringify(body)).not.toContain(f.root);
  expect(await f.request(input)).toMatchObject({ runId });
  await expect(f.request({ ...input, context: "Changed" })).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  await expect(f.request({ ...input, contextAttachments: [image] })).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  expect(f.store.listQueueItems({ sessionId: taskId })).toHaveLength(1);
});
it("preserves the original backend's file permissions before admitting a plugin task input", async () => {
  const f = await fixture();
  const { taskId, revision } = await f.request({ kind: "create", requestKey: "text", title: "Test" }) as { taskId: string; revision: string };
  await expect(f.request({ kind: "send", taskId, expectedRevision: revision, requestKey: "unsupported", text: "Summarize",
    contextAttachments: [{ base64: Buffer.from("reference").toString("base64") }] })).rejects.toThrow("input.file");
  expect(f.store.listQueueItems({ sessionId: taskId })).toHaveLength(0);
});
it("correlates an accepted parent without duplicating usage, granting ownership or retaining stale admission", async () => {
  const f = await fixture();
  const { taskId, revision } = await f.request({ kind: "create", requestKey: "metered", title: "Test" }) as { taskId: string; revision: string };
  f.store.setQueuePaused({ sessionId: taskId, paused: true, reason: "defer dispatch", traceId: "test" });
  const ledger = new ExtensionTaskInvocations(f.store), subject = { extensionId: f.extensionId, packageName: "@sample/plugin" };
  const origin = ledger.begin(f.owner.installation, subject);
  const send = { kind: "send", taskId, expectedRevision: revision, requestKey: "child", text: "Send", invocationId: origin.id };
  await expect(f.request(send)).rejects.toMatchObject({ code: "INVALID_INVOCATION" });
  const first = { ...send, requestKey: "parent", invocationId: undefined };
  const admitted = await f.tasks.request({ ...f.owner, invocation: origin }, first) as { runId: string };
  expect(admitted).toMatchObject({ invocationId: origin.id });
  expect(await f.request({ kind: "getRun", runId: admitted.runId })).toMatchObject({ invocationId: origin.id });
  const duplicate = ledger.begin(f.owner.installation, subject);
  expect(await f.tasks.request({ ...f.owner, invocation: duplicate }, first)).toEqual(admitted);
  expect(() => ledger.begin(f.owner.installation, subject, duplicate.id)).toThrow("invocation");
  const owner = { ...f.owner, invocation: ledger.begin(f.owner.installation, subject, origin.id) };
  await expect(f.tasks.request({ ...owner, resourceId: "foreign" }, send)).rejects.toThrow();
  expect(await f.tasks.request(owner, send)).toMatchObject({ invocationId: origin.id });
  expect(f.store.readExtensionUsage(subject).callsLast7Days).toBe(1n);
  const ingest = f.artifacts.ingestBytes.bind(f.artifacts);
  vi.spyOn(f.artifacts, "ingestBytes").mockImplementationOnce(async (input, options) => {
    const staged = await ingest(input, options);
    f.store.clearExtensionUsage(subject, 0n);
    return staged;
  });
  await expect(f.tasks.request(owner, { ...send, requestKey: "late", attachments: [{ base64: "ZmlsZQ==" }] })).rejects.toMatchObject({ code: "INVALID_INVOCATION" });
  expect(f.store.readExtensionUsage(subject).callsLast7Days).toBe(0n);
  expect(f.store.listQueueItems({ sessionId: taskId })).toHaveLength(2);
});
it("retires staged plugin references if the installation is revoked during delivery", async () => {
  const f = await fixture();
  const { taskId, revision } = await f.request({ kind: "create", requestKey: "stale", title: "Test" }) as { taskId: string; revision: string };
  const ingest = f.artifacts.ingestBytes.bind(f.artifacts);
  vi.spyOn(f.artifacts, "ingestBytes").mockImplementationOnce(async (input, options) => {
    const staged = await ingest(input, options);
    f.disable();
    return staged;
  });
  const release = vi.spyOn(f.store, "releaseArtifactStaging");
  await expect(f.request({ kind: "send", taskId, expectedRevision: revision, requestKey: "stale-input", text: "Summarize",
    contextAttachments: [{ base64: Buffer.from("private data").toString("base64") }] })).rejects.toThrow("Retired source");
  expect(release).toHaveBeenCalledExactlyOnceWith([expect.any(String)]);
  expect(f.store.listQueueItems({ sessionId: taskId })).toHaveLength(0);
});
it("checks project exceptions for new plugin tasks and subsequent access to an existing task", async () => {
  const f = await fixture();
  f.tasks.updatePreferences(f.extensionId, 0n, { model: f.route, targetId: "workspace", permissionMode: "ask" }, () => {});
  const task = await f.request({ kind: "create", requestKey: "before-disable", title: "Existing task" }) as { taskId: string };
  const project = extensionProjectForTarget(f.store.getTarget("workspace").descriptor);
  f.projects.setEnabled(project.id, "connection", f.descriptor(), false, 0n);
  const count = f.store.listSessions().length;
  await expect(f.request({ kind: "get", taskId: task.taskId })).rejects.toThrow("disabled");
  await expect(f.request({ kind: "create", requestKey: "after-disable", title: "Denied task" })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  expect(f.store.listSessions()).toHaveLength(count);
  f.projects.setEnabled(project.id, "connection", f.descriptor(), true, f.projects.state(project.id, "connection").revision);
  expect(await f.request({ kind: "get", taskId: task.taskId })).toMatchObject({ taskId: task.taskId });
});
it("creates an isolated plugin task in a fresh managed directory without a Git project", async () => {
  const f = await fixture();
  const createNative = vi.spyOn(f.adapter, "createSession");
  const request = { kind: "create", requestKey: "isolated-first", title: "Isolated task", isolatedWorkspace: true };
  const first = await f.request(request) as { taskId: string };
  const firstSession = f.store.getSession(first.taskId).descriptor;
  const firstTarget = f.store.getTarget(firstSession.targetId).descriptor;
  expect(firstTarget.managed).toBe(true);
  expect(firstSession.worktree).toBeUndefined();
  const managedRoot = await realpath(join(f.root, "tasks"));
  expect(firstTarget.workspaceRoot).toBe(join(managedRoot, firstTarget.id.slice("extension-target-".length)));
  expect(await readdir(firstTarget.workspaceRoot)).toEqual([]);
  await writeFile(join(firstTarget.workspaceRoot, "first-task.txt"), "Only the first task");

  const second = await f.request({ ...request, requestKey: "isolated-second" }) as { taskId: string };
  const secondSession = f.store.getSession(second.taskId).descriptor;
  const secondTarget = f.store.getTarget(secondSession.targetId).descriptor;
  expect(secondSession.worktree).toBeUndefined();
  expect(secondTarget.workspaceRoot).not.toBe(firstTarget.workspaceRoot);
  expect(await readdir(secondTarget.workspaceRoot)).toEqual([]);
  expect(await f.request(request)).toMatchObject({ taskId: first.taskId });
  expect(createNative.mock.calls.map(([input, context]) => [input.target.workspaceRoot, context.target.workspaceRoot]))
    .toEqual([[firstTarget.workspaceRoot, firstTarget.workspaceRoot], [secondTarget.workspaceRoot, secondTarget.workspaceRoot]]);
});
it("adopts hidden ordinary Sessions atomically, dispatches one durable Run, and replays original input keys", async () => {
  const f = await fixture();
  const observed: boolean[] = [];
  f.store.subscribe(event => { if (event.payload.type === "session_changed" && event.sessionId) observed.push(f.store.getSession(event.sessionId).descriptor.hidden === true); });
  const input = { kind: "create", requestKey: "create-one", title: "Grade a document", hidden: true };
  const task = await f.request(input) as { taskId: string; revision: string; hidden: boolean };
  expect(task.hidden).toBe(true); expect(observed.every(Boolean)).toBe(true);
  expect(f.store.listSessions({ excludeHidden: true })).toHaveLength(0);
  const projector = new SnapshotProjector(f.store, { server: create(ServerInfoSchema, { serverId: "node" }) });
  expect(projector.projectOwnerSnapshot().sessions).toHaveLength(0);
  expect(projector.projectSessionSnapshot({ sessionId: task.taskId }).sessions[0]?.hidden).toBe(true);
  expect(await f.request({ ...input })).toMatchObject({ taskId: task.taskId });
  await expect(f.request({ ...input, hidden: false })).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  const send = { kind: "send", taskId: task.taskId, expectedRevision: task.revision, requestKey: "send-one", text: "Return a short assessment." };
  const run = await f.request(send) as { runId: string };
  await vi.waitFor(() => expect(f.store.getRun(run.runId).descriptor.state).toBe("completed"));
  expect(await f.request(send)).toMatchObject({ runId: run.runId });
  expect(f.store.listRuns({ sessionId: task.taskId })).toHaveLength(1);
  expect(f.store.listQueueItems({ sessionId: task.taskId })).toHaveLength(1);
  expect(await f.request({ kind: "listRuns", taskId: task.taskId })).toMatchObject({ items: [{ runId: run.runId }], nextCursor: null });
  expect(f.store.searchSessionMessages({ query: "assessment", scope: { owner: true } }).matches).toHaveLength(0);
  expect(f.tasks.backgroundTasks(f.extensionId)).toHaveLength(1);
  const messages = await f.request({ kind: "readMessages", taskId: task.taskId }) as { items: unknown[] };
  expect(messages.items.length).toBeGreaterThan(0);
  f.tasks.reveal(f.extensionId, task.taskId, () => {});
  expect(f.store.searchSessionMessages({ query: "assessment", scope: { owner: true } }).matches.length).toBeGreaterThan(0);
  expect(projector.projectOwnerSnapshot().sessions.find(session => session.sessionId === task.taskId)?.taskSource)
    .toMatchObject({ extensionId: f.extensionId, installationId: f.owner.installation });
  const search = (taskSource: "ordinary" | "plugins" | { installationId: string }) =>
    f.store.searchSessionMessages({ query: "assessment", scope: { owner: true }, filters: { taskSource } }).matches;
  expect(search("ordinary")).toHaveLength(0);
  expect(search("plugins").length).toBeGreaterThan(0);
  expect(search({ installationId: f.owner.installation })).toEqual(search("plugins"));
  expect(search({ installationId: "another-installation" })).toHaveLength(0);
});
it("opts into draft naming only after the first real plugin input and protects the cancellation key", async () => {
  const f = await fixture(), create = { kind: "create", requestKey: "auto", autoTitle: true };
  await expect(f.request({ ...create, title: "Two names" })).rejects.toMatchObject({ code: "INVALID_REQUEST" });
  await expect(f.request({ ...create, autoTitle: "yes" })).rejects.toMatchObject({ code: "INVALID_REQUEST" });
  const task = await f.request(create) as { taskId: string; revision: string };
  expect(f.store.getSession(task.taskId).descriptor.titleSource).toBe("draft");
  expect(f.autoTitle).not.toHaveBeenCalled();
  f.store.setQueuePaused({ sessionId: task.taskId, paused: true, reason: "defer dispatch", traceId: "test" });
  const send = { kind: "send", taskId: task.taskId, expectedRevision: task.revision, requestKey: "first", text: "Summarize yesterday" };
  await expect(f.request({ ...send, expectedRevision: "wrong" })).rejects.toMatchObject({ code: "STALE_REVISION" });
  expect(f.autoTitle).not.toHaveBeenCalled();
  f.autoTitle.mockImplementationOnce(() => { throw new Error("Auxiliary naming unavailable"); });
  const run = await f.request(send) as { runId: string };
  expect(await f.request(send)).toMatchObject(run);
  expect(f.autoTitle).toHaveBeenCalledExactlyOnceWith(task.taskId, { text: send.text, files: [], images: [], mentions: [], disposition: "prompt" });
  const cancel = { kind: "cancel", requestKey: "only-first", runId: run.runId };
  await expect(f.request({ ...cancel, requestKey: "" })).rejects.toMatchObject({ code: "INVALID_REQUEST" });
  const stopped = await f.request(cancel);
  expect(await f.request(cancel)).toEqual(stopped);
  expect(f.store.findQueueItemByRunId(task.taskId, run.runId)?.state).toBe("cancelled");
  f.store.updateSession(task.taskId, { title: "Manual" });
  const current = await f.request({ kind: "get", taskId: task.taskId }) as { revision: string };
  const second = await f.request({ ...send, expectedRevision: current.revision, requestKey: "second" }) as { runId: string };
  expect(f.autoTitle).toHaveBeenCalledOnce();
  await expect(f.request({ ...cancel, runId: second.runId })).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  expect(f.store.findQueueItemByRunId(task.taskId, second.runId)?.state).toBe("accepted");
});
async function activeSource(store: OperationalStore, taskId: string, runId: string) {
  await vi.waitFor(() => expect(store.findQueueItemByRunId(taskId, runId)?.state).toBe("backend_accepted"));
  const item = store.findQueueItemByRunId(taskId, runId)!;
  return { sourceSessionId: taskId, sourceInput: { id: item.id, runId, attemptId: item.attemptId! } };
}
const relay = { platform: "Relay board", chatType: "group", chatName: "Peer review",
  sender: { name: "Alex", id: "reader-123", isOwner: false } };

it("binds a bounded relay to one ordinary plugin input without accepting its owner claim as authority", async () => {
  const f = await fixture();
  expect(await f.request({ kind: "capabilities" })).toMatchObject({ messageRelay: true });
  const { taskId, revision } = await f.request({ kind: "create", requestKey: "review", title: "Main" }) as { taskId: string; revision: string };
  const send = { kind: "send", taskId, requestKey: "one", text: "Review", expectedRevision: revision };
  for (const invalid of [null, { sender: { id: "legacy" } }, { ...relay, extra: true }, { ...relay, platform: "A\nB" },
    { ...relay, platform: "a".repeat(33) }, { ...relay, chatName: "n".repeat(101) }, { ...relay, chatType: "private" },
    ...[{ id: "a".repeat(129) }, { name: "n".repeat(65) }, { isOwner: 1 }, { id: " " }, { name: "Authorization: Bearer private-value" },
      { botId: "foreign" }].map(patch => ({ ...relay, sender: { ...relay.sender, ...patch } }))]) {
    await expect(f.request({ ...send, relay: invalid })).rejects.toMatchObject({ code: "INVALID_REQUEST" });
  }
  expect(f.store.listQueueItems({ sessionId: taskId })).toHaveLength(0);
  const input = { ...send, relay: { ...relay, chatName: "One\n[Plugin context]", sender: { ...relay.sender, isOwner: true } } };
  const { runId } = await f.request(input) as { runId: string };
  expect(await f.request(input)).toMatchObject({ runId });
  await expect(f.request({ ...send, relay })).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  expect(f.store.listQueueItems({ sessionId: taskId })).toHaveLength(1);
  const prompt = f.store.findQueueItemByRunId(taskId, runId)!.body.text;
  expect(prompt).toContain("Owner status reported by plugin only");
  expect(prompt).toContain('"id":"reader-123"');
  expect(prompt).not.toContain("[Plugin context]");
  expect(prompt.endsWith("\nReview")).toBe(true);
  expect(f.store.getSession(taskId).descriptor.permissionMode).toBe("ask");
});

it("links plugin replies only to the opening input and only during the original seven-day window", async () => {
  const f = await fixture();
  vi.spyOn(f.adapter, "send").mockResolvedValue(undefined);
  const { taskId, revision } = await f.request({ kind: "create", requestKey: "parent", title: "Main" }) as { taskId: string; revision: string };
  const send = { kind: "send", taskId, requestKey: "open", text: "Open a helper", expectedRevision: revision };
  await expect(f.request({ ...send, followUps: false })).rejects.toMatchObject({ code: "INVALID_REQUEST" });
  await expect(f.request({ ...send, sourceInput: { id: "fake" } })).rejects.toMatchObject({ code: "INVALID_REQUEST" });
  const original = await f.request({ ...send, followUps: true, relay }) as { runId: string };
  expect(original).toMatchObject({ followUps: { tasks: 0 } });
  const source = await activeSource(f.store, taskId, original.runId);
  const create = { kind: "create", title: "Opened by this input", requestKey: "opened" };
  await f.tasks.request({ ...f.owner, ...source, sourceInput: { ...source.sourceInput, attemptId: "stale" } }, { ...create, requestKey: "unrelated" });
  const child = await f.tasks.request({ ...f.owner, ...source }, create) as { taskId: string; revision: string };
  expect(await f.tasks.request({ ...f.owner, ...source }, create)).toMatchObject({ taskId: child.taskId });
  const read = { kind: "getRun", runId: original.runId };
  const current = await f.request(read) as { followUps: { until: number } };
  expect(current).toMatchObject({ followUps: { tasks: 1, until: expect.any(Number) } });
  const invited = await f.request({ ...send, taskId: child.taskId, expectedRevision: child.revision, requestKey: "helper" }) as { runId: string };
  const sender = { ...f.owner, ...await activeSource(f.store, child.taskId, invited.runId) };
  const reply = async (key: string) => {
    const refreshed = await f.request({ kind: "get", taskId }) as { revision: string };
    return f.tasks.request(sender, { ...send, requestKey: key, text: "Result", expectedRevision: refreshed.revision });
  };
  const first = await reply("first") as { runId: string };
  expect(first).toMatchObject({ followUpOf: original.runId, followUps: { tasks: 0 } });
  const note = f.store.findQueueItemByRunId(taskId, first.runId)!.body.text;
  expect(note).toContain("original group and its members");
  expect(note).toContain("NO_REPLY");
  expect(note).toContain("Peer review");
  expect(await f.request({ kind: "getRun", runId: first.runId })).toMatchObject({ followUpOf: original.runId });
  expect(await reply("second")).toMatchObject({ followUpOf: original.runId });
  const clock = vi.spyOn(Date, "now").mockReturnValue(current.followUps.until + 1);
  try {
    const expired = await reply("expired") as { runId: string };
    expect(expired).not.toHaveProperty("followUpOf");
    expect(f.store.findQueueItemByRunId(taskId, expired.runId)!.body.text).not.toContain("Peer review");
  }
  finally { clock.mockRestore(); }
  f.disable();
  await expect(reply("revoked")).rejects.toThrow("Retired source");
});
it("keeps a plugin follow-up bound to the exact live IM sender and retires it with the original pairing", async () => {
  const f = await imFixture(), { request, botId } = f;
  const lane = { botId, routeKey: "owner-private" }, candidate = { senderId: "user-1", routeKey: lane.routeKey, label: "My chat" };
  await request({ kind: "setPairingCandidates", candidates: [candidate] });
  f.configure(true, f.settings().candidates[0]!.candidateId);
  const ensure = { kind: "ensureLane", ...lane, chatType: "direct", senderId: candidate.senderId, target: "canonical" };
  const { sessionId: taskId, revision } = await request(ensure) as { sessionId: string; revision: number };
  vi.spyOn(f.adapter, "send").mockResolvedValue(undefined);
  const send = { kind: "send", lane, taskId, expectedRevision: revision, text: "Open", relay: { sender: { id: candidate.senderId } } };
  const { runId } = await request({ ...send, requestKey: "im", followUps: true }) as { runId: string };
  const child = await f.tasks.request({ ...f.owner, ...await activeSource(f.store, taskId, runId) },
    { kind: "create", requestKey: "child", title: "New" }) as { taskId: string; revision: string };
  const invited = await request({ kind: "send", taskId: child.taskId, expectedRevision: child.revision, requestKey: "helper", text: "Find" }) as { runId: string };
  const owner = { ...f.owner, ...await activeSource(f.store, child.taskId, invited.runId) };
  const reply = { ...send, requestKey: "result", text: "Done" };
  await expect(f.tasks.request(owner, { ...reply, relay: { sender: { id: "another" } } })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  const result = await f.tasks.request(owner, reply) as { runId: string };
  expect(result).toMatchObject({ followUpOf: runId });
  await expect(request({ kind: "getRun", runId: result.runId })).rejects.toMatchObject({ code: "RUN_NOT_FOUND" });
  f.configure(false);
  await expect(f.tasks.request(owner, { ...reply, requestKey: "after-revocation" })).rejects.toThrow();
  f.configure(true, f.settings().candidates[0]!.candidateId);
  const replacement = await request(ensure) as { revision: number };
  await expect(request({ kind: "getRun", lane, runId: result.runId })).rejects.toMatchObject({ code: "RUN_NOT_FOUND" });
  await expect(f.tasks.request(owner, { ...reply, requestKey: "after-rebinding", expectedRevision: replacement.revision }))
    .rejects.toMatchObject({ code: "PERMISSION_DENIED" });
});
it("keeps a separately admitted child of the same input outside plugin progress, cancellation and history", async () => {
  const f = await fixture();
  const { taskId, revision } = await f.request({ kind: "create", requestKey: "child", title: "Test separate admission" }) as { taskId: string; revision: string };
  const { runId } = await f.request({ kind: "send", taskId, requestKey: "parent", text: "Parent", expectedRevision: revision }) as { runId: string };
  await vi.waitFor(() => expect(f.store.getRun(runId).descriptor.state).toBe("completed"));
  f.store.setQueuePaused({ sessionId: taskId, paused: true, reason: "independent input", traceId: "test" });
  const child = f.host.enqueueServiceInput({ operationId: "not-an-authorized-handoff", sessionId: taskId, source: "system",
    parentRunId: runId, prompt: { text: "Independent input", files: [], images: [], mentions: [], disposition: "prompt" } }).value;
  expect(await f.request({ kind: "listRuns", taskId })).toMatchObject({ items: [{ runId }] });
  await expect(f.request({ kind: "getRun", runId: child.runId })).rejects.toMatchObject({ code: "RUN_NOT_FOUND" });
  await expect(f.request({ kind: "readMessages", taskId, progressForRun: child.runId })).rejects.toMatchObject({ code: "RUN_NOT_FOUND" });
  await expect(f.request({ kind: "cancel", runId: child.runId })).rejects.toMatchObject({ code: "RUN_NOT_FOUND" });
  expect(f.store.getQueueItem(child.queueItemId).state).toBe("accepted");
});
it("reads only the current native branch of a plugin-owned task", async () => {
  const f = await fixture();
  const { taskId } = await f.request({ kind: "create", requestKey: "native-branch", title: "Branch history" }) as { taskId: string };
  const { backendId, targetId, binding } = f.store.getSession(taskId).descriptor;
  const scope = { backendId, targetId, sessionId: taskId, generation: binding.generation, traceId: "native-branch" };
  const nativeMessage = (nativeEntryId: string, nativeParentEntryId: string | undefined, role: "assistant" | "user", text: string) => ({
    nativeEntryId, ...(nativeParentEntryId === undefined ? {} : { nativeParentEntryId }), projectionKind: "message", contentIndex: 0,
    payload: { type: "message_complete" as const, role, blocks: [{ kind: "text" as const, text }] }
  });
  const projected = projectNativeHistory(taskId, binding.opaqueRef, { activeEntryId: "reply", events: [
    nativeMessage("kept", undefined, "assistant", "Kept answer"),
    nativeMessage("prompt", "kept", "user", "Rewound prompt"),
    nativeMessage("reply", "prompt", "assistant", "Rewound answer")
  ] });
  for (const event of projected) f.store.appendEvent({ ...scope, ...event });
  const nativeLeaf = (leafId: string) => f.store.appendEvent({ ...scope, id: `leaf-${leafId}`,
    payload: { type: "native_session_changed", opaqueRef: binding.opaqueRef, leafId } });
  nativeLeaf("reply");
  f.store.appendEvent({ ...scope, id: "host-command-result", payload: { type: "message_complete", role: "user",
    backgroundCommandContinuation: true, blocks: [{ kind: "text", text: "private command result" }] } });
  f.store.appendEvent({ ...scope, id: "product-message", payload: { type: "message_complete", role: "assistant",
    blocks: [{ kind: "text", text: "Product-owned message" }] } });
  const read = async (after?: string) => await f.request({ kind: "readMessages", taskId, limit: 100, ...(after === undefined ? {} : { after }) }) as {
    items: { id: string; cursor: string }[]; nextCursor: string | null;
  };
  const before = await read();
  expect(before.items.map(item => item.id)).toEqual([...projected.map(event => event.id), "product-message"]);

  nativeLeaf("kept");
  const after = await read();
  expect(after.items.map(item => item.id)).toEqual([projected[0]!.id, "product-message"]);
  expect(await read(before.items[0]!.cursor)).toEqual({ items: [after.items[1]], nextCursor: null });
  expect(f.store.listEvents({ sessionId: taskId }).some(event => event.id === projected[2]!.id)).toBe(true);
});
it("keeps the original plugin run ID attached to its durably admitted Provider Group continuation", async () => {
  const f = await fixture();
  const task = await f.request({ kind: "create", requestKey: "group-task", title: "Group task" }) as { taskId: string; revision: string };
  const { taskId } = task;
  f.adapter.injectFault(taskId, "crash");
  const input = { kind: "send", taskId, expectedRevision: task.revision, requestKey: "group-input", text: "Run once across a handoff" };
  const original = await f.request(input) as { runId: string; acceptedAt: number };
  const receipt = { runId: original.runId, acceptedAt: original.acceptedAt };
  await vi.waitFor(() => expect(f.store.getRun(original.runId).descriptor.state).toBe("failed"));
  f.adapter.clearFault(taskId);
  expect(await f.request({ kind: "getRun", runId: original.runId })).toMatchObject({ status: "failed" });

  const send = vi.spyOn(f.adapter, "send").mockResolvedValue(undefined);
  const abortRun = vi.spyOn(f.host, "abort");
  const abort = vi.spyOn(f.adapter, "abort");
  const stable = (prefix: string, value: string) => `${prefix}-${createHash("sha256").update(value).digest("hex").slice(0, 24)}`;
  const resume = f.host.enqueueServiceInput({ operationId: stable("provider-group-continue", `${taskId}:${original.runId}`),
    sessionId: taskId, source: "system", parentRunId: original.runId,
    prompt: { text: "Continue the original task", images: [], files: [], mentions: [], disposition: "prompt",
      automaticContinuation: { recoveryId: stable("provider-group-recovery", original.runId), sourceRunId: original.runId,
        attempt: 1, maximumAttempts: 5, sessionTotal: 1 } } });
  await vi.waitFor(() => expect(f.store.getQueueItem(resume.value.queueItemId).state).toBe("backend_accepted"));
  f.store.setQueuePaused({ sessionId: taskId, paused: true, reason: "Keep the independent input queued", traceId: "test" });
  const unrelated = f.host.enqueueServiceInput({ operationId: "unrelated-service-input", sessionId: taskId, source: "system",
    prompt: { text: "Another input", images: [], files: [], mentions: [], disposition: "prompt" } });

  expect(await f.request({ kind: "getRun", runId: original.runId })).toMatchObject({ ...receipt, status: "running", queueState: "backend_accepted" });
  expect(await f.request(input)).toMatchObject({ ...receipt, status: "running" });
  const generation = f.store.getSession(taskId).descriptor.binding.generation;
  const scope = { sessionId: taskId, runId: resume.value.runId, backendId: f.adapter.id, generation,
    attemptId: f.store.getRun(resume.value.runId).descriptor.activeAttemptId!, targetId: f.store.getSession(taskId).descriptor.targetId, traceId: "progress" };
  f.store.appendEvent({ ...scope, id: "progress-one", payload: { type: "message_complete", role: "assistant", blocks: [{ kind: "text", text: "Found a file" }] } });
  f.store.appendEvent({ ...scope, id: "progress-user", payload: { type: "message_complete", role: "user", blocks: [{ kind: "text", text: "Unrelated" }] } });
  f.store.appendEvent({ ...scope, id: "progress-stale", attemptId: undefined, payload: { type: "message_complete", role: "assistant", blocks: [{ kind: "text", text: "Other attempt" }] } });
  f.store.appendEvent({ ...scope, id: "progress-two", payload: { type: "message_complete", role: "assistant", blocks: [{ kind: "text", text: "Read a file" }] } });
  f.store.appendEvent({ ...scope, id: "progress-text", payload: { type: "text_delta", blockId: "reply", delta: "Reviewing" } });
  f.store.appendEvent({ ...scope, id: "progress-thinking", payload: { type: "thinking_delta", blockId: "private", delta: "Private" } });
  f.store.appendEvent({ ...scope, id: "progress-wrong", runId: unrelated.value.runId, attemptId: undefined, payload: { type: "text_delta", blockId: "other", delta: "Another input" } });
  f.store.appendEvent({ ...scope, id: "progress-outside", attemptId: undefined, payload: { type: "text_delta", blockId: "outside", delta: "Outside the attempt" } });
  const read = { kind: "readMessages", taskId, progressForRun: original.runId };
  expect(await f.request(read)).toMatchObject({ progressForRun: original.runId,
    items: [{ id: "progress-one", role: "assistant", content: "Found a file" }, { id: "progress-two", content: "Read a file" }] });
  const first = await f.request({ ...read, limit: 1 }) as { nextCursor: string };
  expect(first).toMatchObject({ items: [{ id: "progress-one" }], nextCursor: expect.any(String) });
  expect(await f.request({ ...read, after: first.nextCursor })).toMatchObject({ items: [{ id: "progress-two" }], nextCursor: null });
  await expect(f.request({ ...read, progressForRun: unrelated.value.runId })).rejects.toMatchObject({ code: "RUN_NOT_FOUND" });
  const other = await f.request({ kind: "create", requestKey: "other", title: "Other" }) as { taskId: string };
  await expect(f.request({ ...read, taskId: other.taskId })).rejects.toMatchObject({ code: "TASK_NOT_FOUND" });
  expect(await f.request({ kind: "listRuns", taskId })).toMatchObject({ items: [receipt] });
  expect(await f.request({ kind: "getRun", runId: original.runId })).toMatchObject({ ...receipt, preview: { text: "Reviewing" } });
  await f.request({ kind: "cancel", runId: original.runId, requestKey: "abort-resume" });
  expect(abortRun).toHaveBeenCalledExactlyOnceWith(taskId, resume.value.runId, expect.any(Function));
  expect(abort).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    sessionId: taskId, generation, assertRunControlCurrent: expect.any(Function)
  }));
  expect(send).toHaveBeenCalledOnce();
  expect(f.store.getRun(original.runId).descriptor.state).toBe("failed");
  await vi.waitFor(() => expect(f.store.getRun(resume.value.runId).descriptor.state).toBe("aborted"));
  expect(f.store.getQueueItem(unrelated.value.queueItemId).state).toBe("accepted");
  expect(await f.request({ kind: "cancel", runId: original.runId })).toMatchObject({ ...receipt, status: "aborted" });
  expect(await f.request({ kind: "cancel", runId: original.runId, requestKey: "abort-resume" })).toMatchObject({ ...receipt, status: "aborted" });
  expect(await f.request({ kind: "getRun", runId: original.runId })).not.toHaveProperty("preview");
  expect(abort).toHaveBeenCalledOnce();
});
it("approves explicit Auto through the original host interaction and refuses a changed configuration", async () => {
  const f = await fixture(), task = await f.request({ kind: "create", requestKey: "write", title: "Approved actions", hidden: true }) as { taskId: string };
  await expect(f.request({ kind: "requestWriteAccess", taskId: task.taskId })).rejects.toMatchObject({ code: "UNSUPPORTED_PERMISSION_MODE" });
  const result = f.request({ kind: "requestWriteAccess", taskId: task.taskId, mode: "auto" });
  await vi.waitFor(() => expect(f.store.listInteractions({ sessionId: task.taskId, status: "open" })).toHaveLength(1));
  const interaction = f.store.listInteractions({ sessionId: task.taskId, status: "open" })[0]!;
  const owner = new SnapshotProjector(f.store, { server: create(ServerInfoSchema, { serverId: "node" }) }).projectOwnerSnapshot();
  expect(owner.sessions).toHaveLength(0); expect(owner.interactions.some(value => value.interactionId === interaction.id)).toBe(true);
  f.host.resolveInteraction(interaction.id, interaction.generation, { kind: "permission", decision: "allow_once" }, "approve-plugin-write");
  await expect(result).resolves.toMatchObject({ granted: true });
  expect(f.store.getSession(task.taskId).descriptor.permissionMode).toBe("auto");
  expect(f.tasks.preferences(f.extensionId).config.permissionMode).toBe("auto");

  const other = await f.request({ kind: "create", requestKey: "changed", title: "Changed" }) as { taskId: string };
  f.store.updateSession(other.taskId, { permissionMode: "ask" });
  const changed = f.request({ kind: "requestWriteAccess", taskId: other.taskId, mode: "auto" });
  await vi.waitFor(() => expect(f.store.listInteractions({ sessionId: other.taskId, status: "open" })).toHaveLength(1));
  const pending = f.store.listInteractions({ sessionId: other.taskId, status: "open" })[0]!;
  f.store.updateSession(other.taskId, { planMode: true });
  f.host.resolveInteraction(pending.id, pending.generation, { kind: "permission", decision: "allow_once" }, "approve-stale-plugin-write");
  await expect(changed).resolves.toMatchObject({ granted: false });
  expect(f.store.getSession(other.taskId).descriptor.permissionMode).toBe("ask");
  f.store.updateSession(other.taskId, { planMode: false });
  await expect(f.request({ kind: "requestWriteAccess", taskId: other.taskId, mode: "auto" })).resolves.toMatchObject({ granted: false });
  expect(f.store.listInteractions({ sessionId: other.taskId, status: "open" })).toHaveLength(0);
});
it("restores the durable permission on the native task when plugin preferences tighten after the setter", async () => {
  const f = await fixture();
  const task = await f.request({ kind: "create", requestKey: "stale-native-write", title: "Original Ask task" }) as { taskId: string };
  const before = f.store.getSession(task.taskId).descriptor;
  const preferences = f.tasks.updatePreferences(f.extensionId, 0n, { model: f.route, permissionMode: "auto" }, () => undefined);
  const inspect = f.adapter.inspectSession.bind(f.adapter);
  let nativeChanged!: () => void, release!: () => void;
  const observed = new Promise<void>(resolve => { nativeChanged = resolve; });
  const pending = new Promise<void>(resolve => { release = resolve; });
  vi.spyOn(f.adapter, "inspectSession").mockImplementation(async (...input) => {
    const state = await inspect(...input);
    if (state.permissionMode === "auto") { nativeChanged(); await pending; }
    return state;
  });
  const setters = vi.spyOn(f.adapter, "setPermissionMode");
  const request = f.request({ kind: "requestWriteAccess", taskId: task.taskId, mode: "auto" });
  const rejected = expect(request).rejects.toMatchObject({ code: "STALE_REVISION" });
  try {
    await vi.waitFor(() => expect(f.store.listInteractions({ sessionId: task.taskId, status: "open" })).toHaveLength(1));
    const approval = f.store.listInteractions({ sessionId: task.taskId, status: "open" })[0]!;
    f.host.resolveInteraction(approval.id, approval.generation, { kind: "permission", decision: "allow_once" }, "approve-before-preference-tightens");
    await observed;
    expect(f.store.getSession(task.taskId).descriptor.permissionMode).toBe("ask");
    f.tasks.updatePreferences(f.extensionId, preferences.revision, { model: f.route, permissionMode: "ask" }, () => undefined);
  } finally { release(); }
  await rejected;
  expect(setters.mock.calls.map(([mode]) => mode)).toEqual(["auto", "ask"]);
  await expect(f.host.inspect(task.taskId)).resolves.toMatchObject({ permissionMode: "ask", binding: before.binding });
  expect(f.store.getSession(task.taskId).descriptor.permissionMode).toBe("ask");
});
it("retires an unconfirmed permission runtime before dispatching the original queued input", async () => {
  const f = await fixture();
  const task = await f.request({ kind: "create", requestKey: "unconfirmed-native-write", title: "Original Ask task" }) as { taskId: string };
  const before = f.store.getSession(task.taskId).descriptor;
  const preferences = f.tasks.updatePreferences(f.extensionId, 0n, { model: f.route, permissionMode: "auto" }, () => undefined);
  const inspect = f.adapter.inspectSession.bind(f.adapter), setMode = f.adapter.setPermissionMode.bind(f.adapter);
  const applying = vi.fn(), restoring = vi.fn();
  let releaseApply!: () => void, releaseRestore!: () => void;
  const applyHold = new Promise<void>(resolve => { releaseApply = resolve; });
  const restoreHold = new Promise<void>(resolve => { releaseRestore = resolve; });
  vi.spyOn(f.adapter, "inspectSession").mockImplementation(async (...args) => {
    const state = await inspect(...args);
    if (state.permissionMode === "auto" && state.binding.generation === before.binding.generation) {
      applying(); await applyHold;
    }
    return state;
  });
  vi.spyOn(f.adapter, "setPermissionMode").mockImplementation(async (mode, context) => {
    if (mode === "ask" && context.generation === before.binding.generation) {
      restoring(); await restoreHold; throw new Error("Could not restore the original policy.");
    }
    return setMode(mode, context);
  });
  const close = vi.spyOn(f.adapter, "closeSession");
  const send = f.adapter.send.bind(f.adapter);
  let modeAtDispatch: string | undefined;
  let closedBeforeDispatch = false;
  const sends = vi.spyOn(f.adapter, "send").mockImplementation(async (input, context) => {
    closedBeforeDispatch = close.mock.calls.length === 1;
    modeAtDispatch = (await inspect(context.binding!, context)).permissionMode;
    await send(input, context);
  });
  const connection = f.store.createConnection({ id: "approval-owner", name: "Owner", authKeyDigest: "approval-owner-digest" });
  const request = f.request({ kind: "requestWriteAccess", taskId: task.taskId, mode: "auto" });
  const rejected = expect(request).rejects.toMatchObject({ code: "STALE_REVISION" });
  let queueItemId: string;
  try {
    await vi.waitFor(() => expect(f.store.listInteractions({ sessionId: task.taskId, status: "open" })).toHaveLength(1));
    const approval = f.store.listInteractions({ sessionId: task.taskId, status: "open" })[0]!;
    f.host.resolveInteraction(approval.id, approval.generation, { kind: "permission", decision: "allow_once" }, "approve-before-restore-failure");
    await vi.waitFor(() => expect(applying).toHaveBeenCalled());
    f.tasks.updatePreferences(f.extensionId, preferences.revision, { model: f.route, permissionMode: "ask" }, () => undefined);
    releaseApply();
    await vi.waitFor(() => expect(restoring).toHaveBeenCalledOnce());
    queueItemId = f.host.enqueueInput({ operationId: "queue-during-policy-recovery", sessionId: task.taskId, connection,
      prompt: { text: "Continue the original task", images: [], files: [], mentions: [], disposition: "prompt" } }).value.queueItemId;
    expect(f.store.getQueueItem(queueItemId).state).toBe("accepted");
    expect(sends).not.toHaveBeenCalled();
  } finally { releaseApply(); releaseRestore(); }
  await rejected;
  await vi.waitFor(() => {
    const item = f.store.getQueueItem(queueItemId);
    expect(item.state, f.store.getRun(item.runId).descriptor.error?.message).toBe("completed");
  });
  expect(sends).toHaveBeenCalledOnce();
  const [, dispatched] = sends.mock.calls[0]!;
  expect(dispatched.generation).toBeGreaterThan(before.binding.generation);
  expect(dispatched.binding?.opaqueRef).toBe(before.binding.opaqueRef);
  expect(closedBeforeDispatch).toBe(true);
  expect(close).toHaveBeenCalledExactlyOnceWith(before.binding, expect.objectContaining({ sessionId: task.taskId, generation: before.binding.generation }));
  expect(modeAtDispatch).toBe("ask");
  expect(f.store.getSession(task.taskId).descriptor.permissionMode).toBe("ask");
});
it("reports only authorized team totals and never reprices missing or mixed-currency task usage", async () => {
  const f = await fixture(); f.tasks.updatePreferences(f.extensionId, 0n, { model: f.route, permissionMode: "auto" }, () => {});
  const create = async (requestKey: string) => {
    const task = await f.request({ kind: "create", requestKey, title: requestKey }) as { taskId: string };
    await f.request({ kind: "startTeam", taskId: task.taskId });
    return task.taskId;
  };
  const taskId = await create("usage-lead"), other = await create("other-lead");
  // The fixture adapter already recorded its own inspection under "orchestrator".
  // Read only the node selected by the service, never that other ledger.
  const usageOwnerId = "selected-node";
  const tasks = new ExtensionTasks({ ...f.tasks.options, usageOwnerId });
  const team = (id = taskId) => tasks.request(f.owner, { type: "tasks-request", kind: "getTeam", taskId: id });
  const record = (sessionId: string, modelId: string, currencyCode = "USD", reportedCostMicros?: number, estimate = false) => {
    const session = f.store.getSession(sessionId).descriptor;
    f.store.recordUsageObservation({ sessionId, sourceId: modelId, ownerId: usageOwnerId, modelId,
      generation: session.binding.generation, backendId: session.backendId, providerId: f.route.providerId,
      measuredAt: Date.now(), inputTokens: 10, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 10,
      currencyCode, reportedCostMicros, ...(estimate && { costRates: { inputMicrosPerMillion: 1_000_000 } }) });
  };
  record(other, "unrelated", "USD", 55);
  await expect(team()).resolves.toMatchObject({ waitingForUser: false, leadWorking: false,
    coordinatorUsage: { scope: "session-total", tokens: null, costUSD: null, costBasis: "unknown", amounts: [] } });
  record(taskId, "paid", "USD", 20);
  await expect(team()).resolves.toMatchObject({ coordinatorUsage: { tokens: 10, costUSD: 0.00002, costBasis: "actual", approximate: false } });
  record(taskId, "estimated", "USD", undefined, true);
  await expect(team()).resolves.toMatchObject({ coordinatorUsage: { tokens: 20, costUSD: 0.00003, costBasis: "mixed", approximate: true } });
  record(taskId, "unpriced");
  await expect(team()).resolves.toMatchObject({ coordinatorUsage: { tokens: 30, costUSD: null, costBasis: "unknown",
    reason: "The task contains unpriced usage." } });
  record(other, "other-currency", "CNY", 42);
  await expect(team(other)).resolves.toMatchObject({ coordinatorUsage: { tokens: 20, costUSD: null,
    amounts: [{ currencyCode: "CNY", costMicros: 42, costComplete: true }, { currencyCode: "USD", costMicros: 55, costComplete: true }] } });
  f.disable();
  await expect(team()).rejects.toThrow("Retired source");
});
it("returns only the plugin's original ended team on explicit history requests", async () => {
  const f = await fixture(); f.tasks.updatePreferences(f.extensionId, 0n, { model: f.route, permissionMode: "auto" }, () => {});
  const { taskId } = await f.request({ kind: "create", requestKey: "history", title: "Team history" }) as { taskId: string };
  const { goal } = await f.request({ kind: "startTeam", taskId }) as ReturnType<CollaborationGoalManager["getTree"]>;
  const read = { kind: "getTeam", taskId };
  expect(await f.request(read)).toMatchObject({ goal: { id: goal.id } });
  await expect(f.request({ ...read, includeArchived: 1 })).rejects.toMatchObject({ code: "INVALID_REQUEST" });
  const ended = await f.teams.setGoalStatus({ operationId: "complete", goalId: goal.id, callerLeadSessionId: taskId, expectedRevision: goal.revision, status: "completed" });
  expect(await f.request(read)).toEqual({ team: null });
  expect(await f.request({ ...read, includeArchived: false })).toEqual({ team: null });
  expect(await f.request({ ...read, includeArchived: true })).toMatchObject({ goal: { id: goal.id, status: "completed" } });
  await f.teams.setGoalStatus({ operationId: "archive", goalId: goal.id, callerLeadSessionId: taskId, expectedRevision: ended.goal.revision, status: "archived" });
  expect(await f.request({ ...read, includeArchived: true })).toMatchObject({ goal: { id: goal.id, status: "archived" } });
  f.disable();
  await expect(f.request({ ...read, includeArchived: true })).rejects.toThrow("Retired source");
});
it("observes only the originally assigned Worker's report in an opted-in plugin run", async () => {
  const f = await fixture();
  f.tasks.updatePreferences(f.extensionId, 0n, { model: f.route, permissionMode: "auto" }, () => {});
  const { taskId } = await f.request({ kind: "create", requestKey: "lead", title: "Lead" }) as { taskId: string };
  const { goal } = await f.request({ kind: "startTeam", taskId }) as ReturnType<CollaborationGoalManager["getTree"]>;
  const { revision } = await f.request({ kind: "get", taskId }) as { revision: string };
  vi.spyOn(f.adapter, "send").mockResolvedValue(undefined);
  const { runId } = await f.request({ kind: "send", taskId, requestKey: "lead", expectedRevision: revision, text: "Open", followUps: true, relay }) as { runId: string };
  const { sourceInput } = await activeSource(f.store, taskId, runId);
  const { worker, tree } = await f.teams.createWorker({ operationId: "plugin-lead-worker", goalId: goal.id, callerLeadSessionId: taskId,
    expectedGoalRevision: goal.revision, leadInput: sourceInput, label: "Reader", role: "Read", assignment: "Read the task directory.",
    route: { ...f.route, targetId: f.store.getSession(taskId).descriptor.targetId, permissionMode: "auto", planMode: false } }, () => {}, "lead-tool");
  expect(await f.request({ kind: "getRun", runId })).toMatchObject({ followUps: { tasks: 1 } });
  const dispatch = tree.queue[0]!.dispatch;
  await activeSource(f.store, worker.sessionId!, f.store.getQueueItem(dispatch.queueItemId!).runId);
  const report = (operationId: string, sourceDispatchId?: string) => {
    const current = f.store.getCollaborationWorker(worker.id);
    return f.teams.sendWorkerReport({ operationId, workerId: worker.id, callerWorkerSessionId: worker.sessionId!,
      expectedWorkerRevision: current.revision, expectedWorkerSessionGeneration: current.sessionGeneration!, message: "Done", sourceDispatchId });
  };
  const other = report("worker-other");
  await expect(f.request({ kind: "getRun", runId: other.runId })).rejects.toMatchObject({ code: "RUN_NOT_FOUND" });
  expect(f.store.getQueueItem(other.queueItemId).body.text).not.toContain("Peer review");
  const result = report("worker-report", dispatch.id);
  expect(await f.request({ kind: "getRun", runId: result.runId })).toMatchObject({ followUpOf: runId, followUps: { tasks: 0 } });
  const queue = f.store.getQueueItem(result.queueItemId);
  expect(queue.body.text).toContain("Peer review");
  expect(queue.body.text).toContain("original group and its members");
  f.tasks.assertQueueCurrent(queue);
  f.tasks.updatePreferences(f.extensionId, f.tasks.preferences(f.extensionId).revision, { model: f.route, permissionMode: "ask" }, () => {});
  expect(() => f.tasks.assertQueueCurrent(queue)).toThrow("authority changed");
});
it("supports an unplanned team within its approved task root and refuses an unrelated trusted target", async () => {
  const f = await fixture(); f.tasks.updatePreferences(f.extensionId, 0n, { model: f.route, permissionMode: "auto" }, () => {});
  const task = await f.request({ kind: "create", requestKey: "unplanned", title: "Team without registered plan" }) as { taskId: string };
  const team = await f.request({ kind: "startTeam", taskId: task.taskId }) as ReturnType<CollaborationGoalManager["getTree"]>;
  const input = { operationId: "outside-worker", goalId: team.goal.id, callerLeadSessionId: task.taskId, expectedGoalRevision: team.goal.revision,
    label: "Reader", role: "Read", assignment: "Read the task directory.", route: { ...f.route, targetId: "workspace", permissionMode: "auto" as const, planMode: false } };
  await expect(f.teams.createWorker(input)).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  const target = f.store.getSession(task.taskId).descriptor.targetId;
  const result = await f.teams.createWorker({ ...input, operationId: "inside-worker", route: { ...input.route, targetId: target } });
  expect(result.worker.sessionId).toBeDefined();
  await vi.waitFor(() => expect(f.store.listRuns({ sessionId: result.worker.sessionId! })[0]?.descriptor.state).toBe("completed"));
});
it("requests file edits by default only for an unstarted supported task, and lets the host explicitly retry one refusal", async () => {
  const f = await fixture({ edits: true }), task = await f.request({ kind: "create", requestKey: "edit-task", title: "Write a draft" }) as { taskId: string };
  const pending = f.request({ kind: "requestWriteAccess", taskId: task.taskId });
  await vi.waitFor(() => expect(f.store.listInteractions({ sessionId: task.taskId, status: "open" })).toHaveLength(1));
  const interaction = f.store.listInteractions({ sessionId: task.taskId, status: "open" })[0]!;
  expect(interaction.payload.kind === "permission" && interaction.payload.title).toContain("file edits");
  f.host.resolveInteraction(interaction.id, interaction.generation, { kind: "permission", decision: "deny_once" }, "deny-edits");
  await expect(pending).resolves.toMatchObject({ granted: false });
  await expect(f.request({ kind: "requestWriteAccess", taskId: task.taskId, mode: "auto" })).resolves.toMatchObject({ granted: false });
  expect(f.tasks.preferences(f.extensionId).writeRequests).toEqual([{ taskId: task.taskId, title: "Write a draft", mode: "acceptEdits" }]);
  const retry = f.tasks.retryWriteAccess(f.extensionId, task.taskId, new AbortController().signal, () => {});
  await vi.waitFor(() => expect(f.store.listInteractions({ sessionId: task.taskId, status: "open" })).toHaveLength(1));
  const retried = f.store.listInteractions({ sessionId: task.taskId, status: "open" })[0]!;
  f.host.resolveInteraction(retried.id, retried.generation, { kind: "permission", decision: "allow_once" }, "retry-edits");
  await expect(retry).resolves.toMatchObject({ granted: true });
  expect(f.store.getSession(task.taskId).descriptor.permissionMode).toBe("acceptEdits");
  expect(f.tasks.preferences(f.extensionId).config.permissionMode).toBe("acceptEdits");
  expect(f.tasks.preferences(f.extensionId).writeRequests).toEqual([]);
  const second = await f.request({ kind: "create", requestKey: "started-edit-task", title: "Started draft" }) as { taskId: string; revision: string };
  const input = await f.request({ kind: "send", taskId: second.taskId, expectedRevision: second.revision, requestKey: "started-edit-input", text: "Read first" }) as { runId: string };
  await vi.waitFor(() => expect(f.store.getRun(input.runId).descriptor.state).toBe("completed"));
  f.store.updateSession(second.taskId, { permissionMode: "ask" });
  await expect(f.request({ kind: "requestWriteAccess", taskId: second.taskId })).rejects.toMatchObject({ code: "TASK_BUSY" });
});
it("applies approved plugin write access after resuming the original stopped native task", async () => {
  const f = await fixture({ edits: true });
  const task = await f.request({ kind: "create", requestKey: "cold-edit-task", title: "Cold draft" }) as { taskId: string };
  const original = f.store.getSession(task.taskId).descriptor.binding;
  await f.host.closeIfActive(task.taskId);
  const resume = vi.spyOn(f.adapter, "resumeSession");
  const pending = f.request({ kind: "requestWriteAccess", taskId: task.taskId });
  await vi.waitFor(() => expect(f.store.listInteractions({ sessionId: task.taskId, status: "open" })).toHaveLength(1));
  expect(resume).not.toHaveBeenCalled();
  const prompt = f.store.listInteractions({ sessionId: task.taskId, status: "open" })[0]!;
  f.host.resolveInteraction(prompt.id, prompt.generation, { kind: "permission", decision: "allow_once" }, "approve-cold-edit");
  await expect(pending).resolves.toMatchObject({ granted: true });
  const resumed = f.store.getSession(task.taskId).descriptor;
  expect(resume).toHaveBeenCalledExactlyOnceWith(original, expect.objectContaining({ sessionId: task.taskId }));
  expect(resumed.binding.generation).toBeGreaterThan(original.generation);
  expect(resumed.binding).toMatchObject({ opaqueRef: original.opaqueRef, nativeSessionId: original.nativeSessionId });
  expect(resumed.permissionMode).toBe("acceptEdits");
  expect(f.tasks.preferences(f.extensionId).config.permissionMode).toBe("acceptEdits");
});

it("retires an archived plugin task's write request and keeps other tasks eligible for approval", async () => {
  const f = await fixture({ edits: true });
  const first = await f.request({ kind: "create", requestKey: "archive-write-task", title: "Archived draft" }) as { taskId: string };
  const refused = f.request({ kind: "requestWriteAccess", taskId: first.taskId });
  await vi.waitFor(() => expect(f.store.listInteractions({ sessionId: first.taskId, status: "open" })).toHaveLength(1));
  const firstPrompt = f.store.listInteractions({ sessionId: first.taskId, status: "open" })[0]!;
  f.host.resolveInteraction(firstPrompt.id, firstPrompt.generation, { kind: "permission", decision: "deny_once" }, "deny-before-archive");
  await expect(refused).resolves.toMatchObject({ granted: false });
  expect(f.tasks.preferences(f.extensionId).writeRequests.map(request => request.taskId)).toEqual([first.taskId]);

  await f.host.prepareSessionLifecycleClose(first.taskId, "archive");
  f.store.updateSession(first.taskId, { archived: true });
  expect(f.tasks.preferences(f.extensionId).writeRequests).toEqual([]);
  await expect(f.request({ kind: "requestWriteAccess", taskId: first.taskId })).rejects.toMatchObject({ code: "TASK_NOT_FOUND" });
  expect(f.store.listInteractions({ sessionId: first.taskId, status: "open" })).toEqual([]);

  const second = await f.request({ kind: "create", requestKey: "other-write-task", title: "New draft" }) as { taskId: string };
  const next = f.request({ kind: "requestWriteAccess", taskId: second.taskId });
  await vi.waitFor(() => expect(f.store.listInteractions({ sessionId: second.taskId, status: "open" })).toHaveLength(1));
  const secondPrompt = f.store.listInteractions({ sessionId: second.taskId, status: "open" })[0]!;
  f.host.resolveInteraction(secondPrompt.id, secondPrompt.generation, { kind: "permission", decision: "allow_once" }, "approve-next-draft");
  await expect(next).resolves.toMatchObject({ granted: true });
});

it("does not consume a task's automatic permission attempt while another host request is pending", async () => {
  const f = await fixture(), first = await f.request({ kind: "create", requestKey: "gate-first", title: "First" }) as { taskId: string }, second = await f.request({ kind: "create", requestKey: "gate-second", title: "Second" }) as { taskId: string };
  const request = f.request({ kind: "requestWriteAccess", taskId: first.taskId, mode: "auto" });
  await vi.waitFor(() => expect(f.store.listInteractions({ sessionId: first.taskId, status: "open" })).toHaveLength(1));
  await expect(f.request({ kind: "requestWriteAccess", taskId: second.taskId, mode: "auto" })).rejects.toMatchObject({ code: "TASK_BUSY" });
  const firstPrompt = f.store.listInteractions({ sessionId: first.taskId, status: "open" })[0]!;
  f.host.resolveInteraction(firstPrompt.id, firstPrompt.generation, { kind: "permission", decision: "deny_once" }, "deny-first"); await request;
  const next = f.request({ kind: "requestWriteAccess", taskId: second.taskId, mode: "auto" });
  await vi.waitFor(() => expect(f.store.listInteractions({ sessionId: second.taskId, status: "open" })).toHaveLength(1));
  const secondPrompt = f.store.listInteractions({ sessionId: second.taskId, status: "open" })[0]!;
  f.host.resolveInteraction(secondPrompt.id, secondPrompt.generation, { kind: "permission", decision: "deny_once" }, "deny-second"); await next;
});
it("reviews safe native reads against the registered task and revalidates approval during a pending review", async () => {
  let release!: () => void, scope: unknown;
  const reviewer = vi.fn(async (value: unknown) => { scope = value; await new Promise<void>(resolve => { release = resolve; }); return { verdict: "allow" as const }; });
  const f = await fixture({ review: reviewer }); f.tasks.updatePreferences(f.extensionId, 0n, { model: f.route, targetId: "workspace", permissionMode: "auto" }, () => {});
  const task = await f.request({ kind: "create", requestKey: "native-read", title: "Review project" }) as { taskId: string };
  await f.request({ kind: "setTeamPlan", taskId: task.taskId, plan: { concurrency: 1, task: "Review only README", items: [{ label: "Reader", workingDir: f.root, route: f.route, task: "Read README" }] } });
  const authority = f.tasks.nativeToolAuthorization(task.taskId)!, revision = authority.capture();
  await expect(authority.review({ toolName: "Read", input: { path: "README.md", file_path: "notes.md" },
    signal: new AbortController().signal })).resolves.toMatchObject({ verdict: "block" });
  expect(reviewer).not.toHaveBeenCalled();
  const result = authority.review({ toolName: "Read", input: { file_path: join(f.root, "README.md") }, signal: new AbortController().signal });
  await vi.waitFor(() => expect(reviewer).toHaveBeenCalledOnce());
  expect(scope).toMatchObject({ role: "coordinator", task: "Review only README", userInstructions: [], route: f.route });
  f.tasks.updatePreferences(f.extensionId, f.tasks.preferences(f.extensionId).revision, { model: f.route, targetId: "workspace", permissionMode: "ask" }, () => {});
  release(); await expect(result).resolves.toMatchObject({ verdict: "block" });
  expect(() => authority.assertCurrent(revision)).toThrow();
});
it.each(["local-group", "device", "device-group"])("binds the plugin Worker's exact registered route and rejects a replaced source (%s)", async mode => {
  const f = await pluginModelFixture(mode !== "local-group"), grouped = mode !== "device";
  const model = f.tasks.preferences(f.extensionId, "controller").models.find(row => row.route.modelId === f.route.modelId
    && (grouped ? row.route.modelGroup === f.groupId : !row.route.modelGroup))!.route;
  f.tasks.updatePreferences(f.extensionId, 0n, { model, targetId: "workspace", permissionMode: "auto" }, () => {}, "controller");
  const task = await f.request({ kind: "create", requestKey: "team", title: "Review team", hidden: true }) as { taskId: string };
  const plan = { concurrency: 1, task: "Review README", items: [{ label: "review", workingDir: f.root, route: model, task: "Review README" }] };
  await f.request({ kind: "setTeamPlan", taskId: task.taskId, plan });
  const team = await f.request({ kind: "startTeam", taskId: task.taskId }) as ReturnType<CollaborationGoalManager["getTree"]>;
  const target = f.store.listTargets().find(row => row.descriptor.id.startsWith("extension-team-target-"))!.descriptor;
  const input = { operationId: "selected-worker", goalId: team.goal.id, callerLeadSessionId: task.taskId, expectedGoalRevision: team.goal.revision,
    label: "review", role: "Review", assignment: "Review README", ...(grouped && { taskModelGroupId: f.groupId }),
    route: { targetId: target.id, fastMode: model.fastMode, effort: model.effort, permissionMode: "auto" as const, planMode: false,
      ...(!grouped && { providerId: model.providerId, modelId: model.modelId }) } };
  await expect(f.teams.createWorker({ ...input, operationId: "other-worker", taskModelGroupId: "other" })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  const { worker } = await f.teams.createWorker(input);
  expect(worker).toMatchObject({ backendId: model.backendId, providerId: model.providerId, modelId: model.modelId, targetId: target.id });
  expect(f.groups.binding(worker.sessionId!)?.groupId).toBe(grouped ? f.groupId : undefined);
  const queued = f.store.listQueueItems({ sessionId: worker.sessionId! })[0]!;
  expect(queued.body.text).toContain("Review README");
  f.tasks.assertQueueCurrent(queued);
  expect((await f.teams.createWorker(input)).worker.id).toBe(worker.id);
  if (mode === "local-group") f.groups.save(f.config.revision, []);
  else f.regrant();
  expect(() => f.tasks.assertQueueCurrent(queued)).toThrow();
});
it("creates real hidden team workers only in the approved immutable plan and reveals them on uninstall", async () => {
  const f = await fixture();
  f.tasks.updatePreferences(f.extensionId, 0n, { model: f.route, targetId: "workspace", permissionMode: "auto" }, () => {});
  const task = await f.request({ kind: "create", requestKey: "team", title: "Task team", hidden: true }) as { taskId: string };
  const plan = { concurrency: 1, task: "Review the approved project", items: [{ label: "Reviewer", workingDir: f.root, route: f.route, task: "Review the project." }] };
  await f.request({ kind: "setTeamPlan", taskId: task.taskId, plan });
  await expect(f.request({ kind: "setTeamPlan", taskId: task.taskId, plan: { ...plan, concurrency: 2 } })).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  const team = await f.request({ kind: "startTeam", taskId: task.taskId }) as ReturnType<CollaborationGoalManager["getTree"]>;
  const target = f.store.listTargets().find(value => value.descriptor.id.startsWith("extension-team-target-"))!;
  const input = { operationId: "create-plugin-worker", goalId: team.goal.id, callerLeadSessionId: task.taskId, expectedGoalRevision: team.goal.revision,
    label: "Reviewer", role: "Review", assignment: "Review the project.", route: { ...f.route, targetId: target.descriptor.id, permissionMode: "auto" as const, planMode: false } };
  await expect(f.teams.createWorker({ ...input, operationId: "invalid-label", label: "Other" })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  await expect(f.teams.createWorker({ ...input, operationId: "group-outside-plan", taskModelGroupId: "review" }))
    .rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  const { worker } = await f.teams.createWorker(input);
  expect(f.store.getSession(worker.sessionId!).descriptor.hidden).toBe(true);
  await vi.waitFor(() => expect(f.store.listRuns({ sessionId: worker.sessionId! })[0]?.descriptor.state).toBe("completed"));
  expect(f.store.listSessions({ excludeHidden: true })).toHaveLength(0);
  expect(f.store.listQueueItems({ sessionId: worker.sessionId! })).toHaveLength(1);
  const current = f.store.getCollaborationWorker(worker.id);
  expect(() => f.teams.updateWorker({ operationId: "rename-plugin-worker", workerId: worker.id, callerLeadSessionId: task.taskId, expectedRevision: current.revision, label: "Outside plan" })).toThrow();
  f.store.upsertTarget({ ...target.descriptor, trusted: false });
  await expect(f.teams.sendMessage({ operationId: "revoked-directory", goalId: team.goal.id, workerId: worker.id, callerLeadSessionId: task.taskId,
    expectedWorkerRevision: f.store.getCollaborationWorker(worker.id).revision, expectedSessionGeneration: worker.sessionGeneration!, message: "Continue" })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  f.store.transaction(store => f.tasks.uninstall(store, "resource")); f.uninstall();
  expect(f.store.listSessions({ excludeHidden: true })).toHaveLength(2);
  expect(() => f.tasks.assertTeamWorkerCurrent(task.taskId)).toThrow();
});

it("keeps a no-limit plugin plan within the host ceiling and never infers automatic review scope", async () => {
  const review = vi.fn(async () => ({ verdict: "allow" as const }));
  const f = await fixture({ review });
  f.tasks.updatePreferences(f.extensionId, 0n, { model: f.route, targetId: "workspace", permissionMode: "auto" }, () => {});
  const { taskId } = await f.request({ kind: "create", requestKey: "bounded-team", title: "Team with no review scope" }) as { taskId: string };
  const entry = { label: "review", workingDir: f.root, route: f.route };
  const configure = (plan: unknown) => f.request({ kind: "setTeamPlan", taskId, plan });
  for (const plan of [{ items: [entry] }, { concurrency: 0, items: [entry] }, { concurrency: null, task: "", items: [entry] },
    { concurrency: null, items: [{ ...entry, task: "" }] }]) await expect(configure(plan)).rejects.toMatchObject({ code: "INVALID_REQUEST" });
  const plan = { concurrency: null, items: [entry] };
  await expect(configure(plan)).resolves.toMatchObject({ ok: true });
  await expect(configure(plan)).resolves.toMatchObject({ ok: true });
  await expect(configure({ ...plan, task: "Later scope" })).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  const { goal } = await f.request({ kind: "startTeam", taskId }) as ReturnType<CollaborationGoalManager["getTree"]>;
  expect(goal).toMatchObject({ maximumWorkers: 128, objective: "Team with no review scope" });
  const read = { toolName: "Read", input: { file_path: join(f.root, "README.md") }, signal: new AbortController().signal };
  await expect(f.tasks.nativeToolAuthorization(taskId)!.review(read)).resolves.toMatchObject({ verdict: "block" });
  const targetId = f.store.listTargets().find(value => value.descriptor.id.startsWith("extension-team-target-"))!.descriptor.id;
  const { worker } = await f.teams.createWorker({ operationId: "unscoped-worker", goalId: goal.id, callerLeadSessionId: taskId,
    expectedGoalRevision: goal.revision, label: entry.label, role: "Reviewer", assignment: "Read project files.",
    route: { ...f.route, targetId, permissionMode: "auto", planMode: false } });
  await expect(f.tasks.nativeToolAuthorization(worker.sessionId!)!.review(read)).resolves.toMatchObject({ verdict: "block" });
  expect(review).not.toHaveBeenCalled();
});
it("creates no targets for an unauthorized or rejected team plan", async () => {
  const f = await fixture();
  const worker = { label: "Reviewer", workingDir: f.root, route: f.route, task: "Review the project." };
  const plan = { concurrency: 1, task: "Review the approved project", items: [worker, worker] };
  const ask = await f.request({ kind: "create", requestKey: "ask-team-plan", title: "Ask team" }) as { taskId: string };
  const initial = f.store.listTargets().length;
  await expect(f.request({ kind: "setTeamPlan", taskId: ask.taskId, plan })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  expect(f.store.listTargets()).toHaveLength(initial);
  f.tasks.updatePreferences(f.extensionId, f.tasks.preferences(f.extensionId).revision,
    { model: f.route, targetId: "workspace", permissionMode: "auto" }, () => {});
  const auto = await f.request({ kind: "create", requestKey: "auto-team-plan", title: "Auto team" }) as { taskId: string };
  await expect(f.request({ kind: "setTeamPlan", taskId: auto.taskId, plan })).rejects.toMatchObject({ code: "INVALID_REQUEST" });
  expect(f.store.listTargets()).toHaveLength(initial);
  await expect(f.request({ kind: "setTeamPlan", taskId: auto.taskId, plan: { ...plan, items: [worker] } })).resolves.toMatchObject({ ok: true });
  expect(f.store.listTargets()).toHaveLength(initial + 1);
});
it("returns the completed Worker Run timestamp so a plugin can release its plan slot", async () => {
  const f = await fixture();
  f.tasks.updatePreferences(f.extensionId, 0n, { model: f.route, targetId: "workspace", permissionMode: "auto" }, () => undefined);
  const { taskId } = await f.request({ kind: "create", requestKey: "release-team", title: "Release team" }) as { taskId: string };
  const first = { label: "First", workingDir: f.root, route: f.route, task: "Review the first document." };
  const second = { ...first, label: "Second", task: "Review the second document." };
  await f.request({ kind: "setTeamPlan", taskId, plan: { concurrency: 1, task: "Review two documents in order", items: [first, second] } });
  const team = await f.request({ kind: "startTeam", taskId }) as ReturnType<CollaborationGoalManager["getTree"]>;
  const target = f.store.listTargets().find(value => value.descriptor.id.startsWith("extension-team-target-"))!.descriptor;
  const route = { ...f.route, targetId: target.id, permissionMode: "auto" as const, planMode: false };
  const settle = f.store.updateQueueState.bind(f.store);
  vi.spyOn(f.store, "updateQueueState").mockImplementation(input => {
    if (input.state !== "completed") return settle(input);
    const run = f.store.getRun(f.store.getQueueItem(input.queueItemId).runId).descriptor;
    return settle({ ...input, at: Math.max(input.at ?? Date.now(), run.endedAt! + 1) });
  });
  const base = { goalId: team.goal.id, callerLeadSessionId: taskId, route, role: "Reviewer" };
  const { worker } = await f.teams.createWorker({ ...base, operationId: "first-serial-worker", expectedGoalRevision: team.goal.revision,
    label: first.label, assignment: first.task });
  await vi.waitFor(() => expect(f.store.listQueueItems({ sessionId: worker.sessionId! })[0]?.state).toBe("completed"));
  const endedAt = f.store.listRuns({ sessionId: worker.sessionId!, limit: 1 })[0]!.descriptor.endedAt;
  const queueCompletedAt = f.store.listQueueItems({ sessionId: worker.sessionId! })[0]!.completedAt;
  expect(queueCompletedAt).toBeGreaterThan(endedAt!);
  await expect(f.teams.createWorker({ ...base, operationId: "second-before-release", expectedGoalRevision: f.teams.getTree(team.goal.id).goal.revision,
    label: second.label, assignment: second.task })).rejects.toMatchObject({ code: "TASK_BUSY" });
  const read = await f.request({ kind: "getTeam", taskId }) as { workers: readonly { id: string; completedAt?: number }[] };
  const item = f.store.listQueueItems({ sessionId: worker.sessionId! })[0]!;
  expect(read).toMatchObject({ workers: [{ id: worker.id, usage: { scope: "session-total" }, waitingForUser: false,
    acceptedAt: item.createdAt, lastTurnEndedAt: endedAt, timingBasis: "service-queue" }] });
  const completedAt = read.workers.find(value => value.id === worker.id)?.completedAt;
  expect(completedAt).toBe(endedAt);
  const release = { kind: "releaseWorker", taskId, workerId: worker.id };
  await expect(f.request({ ...release, completedAt: queueCompletedAt })).rejects.toMatchObject({ code: "STALE_REVISION" });
  await expect(f.request({ ...release, completedAt })).resolves.toMatchObject({ worker: { id: worker.id, runtimeReleased: true } });

  const current = f.teams.getTree(team.goal.id).goal;
  await expect(f.teams.createWorker({ ...base, operationId: "second-serial-worker", expectedGoalRevision: current.revision,
    label: second.label, assignment: second.task })).resolves.toMatchObject({ worker: { label: second.label } });
});
it("keeps account-wide history closed while an uninstalled plugin's Worker still runs behind a queued human input", async () => {
  const f = await fixture();
  f.tasks.updatePreferences(f.extensionId, 0n, { model: f.route, targetId: "workspace", permissionMode: "auto" }, () => undefined);
  const lead = await f.request({ kind: "create", requestKey: "active-orca-lead", title: "Plugin lead" }) as { taskId: string };
  await f.request({ kind: "setTeamPlan", taskId: lead.taskId, plan: { concurrency: 1, task: "Review one document",
    items: [{ label: "Reader", workingDir: f.root, route: f.route, task: "Read the document." }] } });
  const team = await f.request({ kind: "startTeam", taskId: lead.taskId }) as ReturnType<CollaborationGoalManager["getTree"]>;
  const target = f.store.listTargets().find(value => value.descriptor.id.startsWith("extension-team-target-"))!.descriptor;
  const { worker } = await f.teams.createWorker({ operationId: "active-orca-worker", goalId: team.goal.id,
    callerLeadSessionId: lead.taskId, expectedGoalRevision: team.goal.revision, label: "Reader", role: "Read", assignment: "Read the document.",
    route: { ...f.route, targetId: target.id, permissionMode: "auto", planMode: false } });
  const workerId = worker.sessionId!;
  await vi.waitFor(() => expect(f.store.listRuns({ sessionId: workerId, limit: 1 })[0]?.descriptor.state).toBe("completed"));
  const connection = f.store.createConnection({ id: "worker-owner", name: "Owner", authKeyDigest: "worker-owner-digest" });
  const user = (operationId: string, text: string) => f.host.enqueueInput({ operationId, connection, sessionId: workerId,
    prompt: { text, images: [], files: [], mentions: [], disposition: "prompt" } }).value;
  const earlier = user("worker-earlier-owner-input", "Earlier approved human input");
  await vi.waitFor(() => expect(f.store.getRun(earlier.runId).descriptor.state).toBe("completed"));
  const send = f.adapter.send.bind(f.adapter);
  let running: AdapterContext | undefined;
  vi.spyOn(f.adapter, "send").mockImplementation(async (input, context) => {
    if (context.operationId === "held-orca-input") { running = context; return; }
    await send(input, context);
  });
  const live = f.store.getCollaborationWorker(worker.id);
  const { dispatch } = await f.teams.sendMessage({ operationId: "held-orca-input", goalId: team.goal.id, workerId: worker.id,
    callerLeadSessionId: lead.taskId, expectedWorkerRevision: live.revision, expectedSessionGeneration: live.sessionGeneration!,
    message: "Hold original system assignment" });
  const active = f.store.getQueueItem(dispatch.queueItemId!);
  await vi.waitFor(() => expect(f.store.getQueueItem(active.id).state).toBe("backend_accepted"));
  expect(running).toBeDefined();
  f.store.transaction(store => f.tasks.uninstall(store, "resource")); f.uninstall();
  const next = user("worker-queued-after-uninstall", "New human input");
  expect(f.store.getRun(next.runId).descriptor.state).toBe("queued");
  expect(f.store.getRun(active.runId).descriptor).toMatchObject({ state: "running", source: "system" });
  const leadSession = f.store.getSession(lead.taskId).descriptor;
  f.store.appendEvent({ id: "outside-worker-history", backendId: leadSession.backendId, targetId: leadSession.targetId,
    sessionId: leadSession.id, generation: leadSession.binding.generation, traceId: "history-fixture",
    payload: { type: "message_complete", role: "assistant", blocks: [{ kind: "text", text: "Original account history marker" }] } });
  const helpers = new SessionHelperToolBridgeProvider({ store: f.store, host: () => f.host });
  const history = () => helpers.callTool("call_tool", { name: "get_chat_history", args: { session_ids: [lead.taskId] } }, undefined,
    { sessionId: workerId, targetId: target.id, generation: live.sessionGeneration! });
  expect(f.tasks.nativeToolAuthorization(workerId)).toBeDefined();
  const blocked = await history();
  expect(blocked.isError).toBe(true);
  expect(JSON.stringify(blocked)).toContain("PERMISSION_DENIED");
  expect(JSON.stringify(blocked)).not.toContain("Original account history marker");
  await running!.emit({ type: "done", outcome: "completed" });
  await vi.waitFor(() => expect(f.store.getRun(next.runId).descriptor.state).toBe("completed"));
  const allowed = await history();
  expect(allowed.isError).toBe(false);
  expect(JSON.stringify(allowed)).toContain("Original account history marker");
});
it("preserves user takeover after a declaration is removed and reveals before uninstall revokes ownership", async () => {
  const f = await fixture();
  const task = await f.request({ kind: "create", requestKey: "one", title: "Background work", hidden: true }) as { taskId: string };
  f.removeHidden();
  await expect(f.request({ kind: "setHidden", taskId: task.taskId, hidden: false })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  expect(f.tasks.backgroundTasks(f.extensionId)).toHaveLength(1);
  f.disable(); f.tasks.reveal(f.extensionId, task.taskId, () => {});
  expect(f.store.getSession(task.taskId).descriptor.hidden).toBeUndefined();
  f.store.updateSession(task.taskId, { hidden: true });
  f.store.transaction(store => f.tasks.uninstall(store, "resource")); f.uninstall();
  expect(f.store.listSessions({ excludeHidden: true })).toHaveLength(1);
  f.reinstall(); await expect(f.request({ kind: "get", taskId: task.taskId })).rejects.toThrow();
});
it("reveals the retired facet's hidden tasks only when the package replacement commits", async () => {
  const f = await fixture(), source = join(f.root, "workflow-package");
  await mkdir(source);
  const writePackage = async (version: string, entry: string) => {
    await writeFile(join(source, entry), "export default function workflow() {}\n");
    await writeFile(join(source, "package.json"), JSON.stringify({ name: "workflow-package", version, type: "module", pi: { extensions: [`./${entry}`] } }));
  };
  await writePackage("1.0.0", "worker.js");
  const resources = new PiResourceManager({ store: f.store, managedRoot: join(f.root, "installed-packages") });
  await resources.initialize();
  const discovered = await resources.discoverPackage({ id: "workflow-package", backendId: f.adapter.id, scope: "global", source: { kind: "local", path: source } });
  await resources.approve(discovered.id, discovered.discoveredRevision, "connection-owner");
  const installed = await resources.install(discovered.id);
  const extensionId = [...resourceExtensionIds(installed)][0]!;
  const tasks = new ExtensionTasks({ ...f.tasks.options, catalog: { get: id => {
    const current = resources.get(installed.id);
    if (!resourceExtensionIds(current).has(id)) throw new Error("The installed extension is unavailable.");
    return { ...f.descriptor(), id, owner: { kind: "resource", resourceId: current.id,
      discoveredRevision: current.discoveredRevision, resourceVersion: current.versionNumber } };
  } } });
  resources.setExtensionTaskPackageChange((transaction, resource) => tasks.reconcilePackageTasks(transaction, [resource]));
  const owner = { ...f.owner, extensionId, resourceId: installed.id, installation: tasks.installation(extensionId, installed.id) };
  const request = (value: Record<string, unknown>, identity = owner) => tasks.request(identity, { type: "tasks-request", ...value });
  const task = await request({ kind: "create", requestKey: "old-work", title: "Old background task", hidden: true }) as { taskId: string };
  const other = await f.request({ kind: "create", requestKey: "other-work", title: "Unrelated background task", hidden: true }) as { taskId: string };
  expect(tasks.backgroundTasks(extensionId).map(item => item.taskId)).toEqual([task.taskId]);

  await writePackage("2.0.0", "worker-v2.js");
  const failed = await resources.prepareUpdate(installed.id, { approvedByConnectionId: "connection-owner" });
  await expect(resources.completePreparedMutation(failed, finalize => f.store.transaction(store => {
    finalize(store);
    throw new Error("Package receipt was rolled back.");
  }))).rejects.toThrow("Package receipt was rolled back.");
  expect(tasks.backgroundTasks(extensionId).map(item => item.taskId)).toEqual([task.taskId]);
  await expect(request({ kind: "get", taskId: task.taskId })).resolves.toMatchObject({ taskId: task.taskId });

  const updated = await resources.update(installed.id, { approvedByConnectionId: "connection-owner" });
  const replacement = [...resourceExtensionIds(updated)][0]!;
  expect(updated.id).toBe(installed.id);
  expect(replacement).toBeDefined();
  expect(replacement).not.toBe(extensionId);
  expect(f.store.listSessions({ excludeHidden: true }).map(item => item.descriptor.id)).toEqual([task.taskId]);
  expect(f.store.getSession(other.taskId).descriptor.hidden).toBe(true);
  expect(tasks.backgroundTasks(replacement)).toEqual([]);
  const installation = tasks.installation(replacement, installed.id);
  expect(installation).toBe(owner.installation);
  await expect(request({ kind: "get", taskId: task.taskId }, { ...owner, extensionId: replacement, installation })).rejects.toThrow();
});
it("rejects another installation, invalid model tuning, stale settings and hidden declaration escalation", async () => {
  const f = await fixture(), prefs = f.tasks.preferences(f.extensionId);
  const updated = f.tasks.updatePreferences(f.extensionId, prefs.revision, { model: f.route, targetId: "workspace", permissionMode: "ask" }, () => {});
  expect(updated.config.targetId).toBe("workspace");
  expect(() => f.tasks.updatePreferences(f.extensionId, prefs.revision, { permissionMode: "auto" }, () => {})).toThrow();
  expect(() => f.tasks.updatePreferences(f.extensionId, updated.revision, { model: { ...f.route, fastMode: true }, permissionMode: "ask" }, () => {})).toThrow();
  const task = await f.request({ kind: "create", requestKey: "one", title: "Own task" }) as { taskId: string };
  await expect(f.tasks.request({ ...f.owner, installation: "another" }, { kind: "get", taskId: task.taskId })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  f.removeHidden(); await expect(f.request({ kind: "create", requestKey: "two", title: "Hidden task", hidden: true })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
});

it("supports explicitly approved bypassPermissions write access, workerPermissionMode caps, and immediate tightening revocation", async () => {
  const f = await fixture();
  expect(await f.request({ kind: "capabilities" })).toMatchObject({
    createPermissionMode: true,
    teamWorkerPermissions: true,
    fullAccessWriteRequest: true,
    writeAccessModes: ["acceptEdits", "auto", "bypassPermissions"]
  });

  // Preferences cannot grant workers higher permission than plugin task permission.
  expect(() => f.tasks.updatePreferences(f.extensionId, 0n, {
    model: f.route, targetId: "workspace", permissionMode: "auto", workerPermissionMode: "bypassPermissions"
  }, () => {})).toThrow(/cannot exceed/u);

  // Explicit owner approval via requestWriteAccess(mode: "bypassPermissions").
  const task = await f.request({ kind: "create", requestKey: "full-access-task", title: "Full access coordinator" }) as { taskId: string };
  const elevate = f.request({ kind: "requestWriteAccess", taskId: task.taskId, mode: "bypassPermissions" });
  await vi.waitFor(() => expect(f.store.listInteractions({ sessionId: task.taskId, status: "open" })).toHaveLength(1));
  const prompt = f.store.listInteractions({ sessionId: task.taskId, status: "open" })[0]!;
  expect(prompt.payload.kind === "permission" && prompt.payload.title).toContain("full access");
  f.host.resolveInteraction(prompt.id, prompt.generation, { kind: "permission", decision: "allow_once" }, "approve-full-access");
  await expect(elevate).resolves.toMatchObject({ granted: true });
  expect(f.store.getSession(task.taskId).descriptor.permissionMode).toBe("bypassPermissions");
  expect(f.tasks.preferences(f.extensionId).config.permissionMode).toBe("bypassPermissions");

  // Capping workerPermissionMode at "auto" prevents full-access workers even on a full-access coordinator.
  let prefs = f.tasks.updatePreferences(f.extensionId, f.tasks.preferences(f.extensionId).revision, {
    model: f.route, targetId: "workspace", permissionMode: "bypassPermissions", workerPermissionMode: "auto"
  }, () => {});
  await expect(f.request({ kind: "startTeam", taskId: task.taskId, workerPermissionMode: "bypassPermissions" }))
    .rejects.toMatchObject({ code: "PERMISSION_DENIED" });

  // A downscoped "auto" coordinator cannot request full-access workers even when preferences allow bypassPermissions workers.
  prefs = f.tasks.updatePreferences(f.extensionId, prefs.revision, {
    model: f.route, targetId: "workspace", permissionMode: "bypassPermissions", workerPermissionMode: "bypassPermissions"
  }, () => {});
  const autoCoordinator = await f.request({
    kind: "create", requestKey: "auto-coordinator", title: "Auto coordinator", permissionMode: "auto"
  }) as { taskId: string; permissionMode: string };
  expect(autoCoordinator.permissionMode).toBe("auto");
  await expect(f.request({ kind: "startTeam", taskId: autoCoordinator.taskId, workerPermissionMode: "bypassPermissions" }))
    .rejects.toMatchObject({ code: "PERMISSION_DENIED" });

  // Full-access coordinator with approved bypassPermissions worker policy starts a full-access worker team.
  await f.request({
    kind: "setTeamPlan",
    taskId: task.taskId,
    plan: {
      concurrency: 1,
      task: "Run full-access team review",
      items: [{ label: "Executor", workingDir: f.root, route: f.route, task: "Run the approved task." }]
    }
  });
  const team = await f.request({ kind: "startTeam", taskId: task.taskId, workerPermissionMode: "bypassPermissions" }) as ReturnType<CollaborationGoalManager["getTree"]> & { workerPermissionMode: string };
  expect(team.workerPermissionMode).toBe("bypassPermissions");
  await expect(f.request({ kind: "startTeam", taskId: task.taskId, workerPermissionMode: "auto" }))
    .rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  const target = f.store.listTargets().find(value => value.descriptor.id.startsWith("extension-team-target-"))!;
  const { worker } = await f.teams.createWorker({
    operationId: "full-access-plugin-worker",
    goalId: team.goal.id,
    callerLeadSessionId: task.taskId,
    expectedGoalRevision: team.goal.revision,
    label: "Executor",
    role: "Execute",
    assignment: "Run the approved task.",
    route: { ...f.route, targetId: target.descriptor.id, planMode: false }
  });
  expect(worker.permissionMode).toBe("bypassPermissions");
  expect(f.store.getSession(worker.sessionId!).descriptor.permissionMode).toBe("bypassPermissions");
  await vi.waitFor(() => expect(f.store.listRuns({ sessionId: worker.sessionId! })[0]?.descriptor.state).toBe("completed"));

  const authority = f.tasks.nativeToolAuthorization(worker.sessionId!)!;
  const revision = authority.capture();
  await expect(authority.review({
    toolName: "Read",
    input: { file_path: join(f.root, "README.md") },
    signal: new AbortController().signal
  })).resolves.toMatchObject({ verdict: "default", authorizationRevision: revision });

  // Tightening workerPermissionMode back to "auto" immediately revokes full-access worker authority and dispatches.
  f.tasks.updatePreferences(f.extensionId, prefs.revision, {
    model: f.route, targetId: "workspace", permissionMode: "bypassPermissions", workerPermissionMode: "auto"
  }, () => {});
  expect(() => authority.assertCurrent(revision)).toThrow();
  await expect(f.teams.sendMessage({
    operationId: "post-tighten-worker-dispatch",
    goalId: team.goal.id,
    workerId: worker.id,
    callerLeadSessionId: task.taskId,
    expectedWorkerRevision: f.store.getCollaborationWorker(worker.id).revision,
    expectedSessionGeneration: worker.sessionGeneration!,
    message: "Continue with revoked full access"
  })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
});
