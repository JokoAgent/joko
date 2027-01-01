import { mkdtemp, rm } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { create } from "@bufbuild/protobuf";
import { createClient, createRouterTransport, Code } from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-node";
import sharp from "sharp";
import * as contract from "@joko/contracts";
import { FakeBackendAdapter, PI_LIKE_PROFILE } from "@joko/testkit";
import { OperationalStore, PartnerGroupStore, PartnerStore, TaskShareStore, type PartnerProfileRecord } from "@joko/store";
import type { AdapterContext, SessionDescriptor } from "@joko/core";
import { ArtifactStore } from "./artifact-store.js";
import { OperationalArtifactRepository } from "./artifact-repository.js";
import { PartnerManager } from "./partner-manager.js";
import { DEFAULT_COLLABORATION_SETTINGS } from "@joko/runtime-governance";
import { CollaborationGoalManager } from "./collaboration-goal-manager.js";
import { createCollaborationConnectService } from "./collaboration-connect-service.js";
import { CollaborationPartners } from "./collaboration-partners.js";
import { CollaborationToolBridgeProvider } from "./collaboration-tool-provider.js";
import { PartnerGroupSessionRuntime } from "./partner-group-runtime.js";
import { SessionHost } from "./session-host.js";
import { PartnerGroupManager } from "./partner-group-manager.js";
import { PartnerGroupAttachments } from "./partner-group-attachments.js";
import { PartnerGroupWorkspaces } from "./partner-group-workspaces.js";
import { ConnectionManager } from "./connection-manager.js";
import { createPublicServer } from "./server.js";
import { CredentialManager } from "./credential-manager.js";
import { CredentialVault } from "./credential-vault.js";
import { MAKER_MEMORY_PROVIDER_ID, MakerMemoryBridgeProvider, MakerMemoryController } from "./maker-memory.js";
import { McpRouter } from "./mcp-router.js";
import type { OrchestratorApplication } from "./application.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const profile = { ...PI_LIKE_PROFILE, permissionModes: ["ask", "auto", "bypassPermissions"], capabilities: [...PI_LIKE_PROFILE.capabilities.map(capability => capability.key === "permission.modes"
  ? { key: "permission.modes", supported: true, options: ["ask", "auto", "bypassPermissions"] } : capability), { key: "permission.change", supported: true }] } as const;
class OwnerProbeAdapter extends FakeBackendAdapter {
  constructor(readonly profiles: PartnerStore) { super(profile); }
  readonly privateOwners: string[] = [];
  override async createSession(input: Parameters<FakeBackendAdapter["createSession"]>[0], context: AdapterContext) {
    const link = this.profiles.getSessionLink(context.sessionId);
    if (link?.role === "group") this.privateOwners.push(link.partnerId);
    return super.createSession(input, context);
  }
}
async function fixture(onGroupMemberPresentationChanged?: (partnerId: string) => void,
  resolveServiceRuntimeConfiguration?: (session: SessionDescriptor) => string | undefined) {
  const root = await mkdtemp(join(tmpdir(), "joko-group-runtime-"));
  const store = new OperationalStore(join(root, "operations.db")), profiles = new PartnerStore(join(root, "profiles.db")), groups = new PartnerGroupStore(join(root, "groups.db"));
  const artifacts = new ArtifactStore({ rootDirectory: join(root, "artifacts"), repository: new OperationalArtifactRepository(store), ingestRoots: [root] }); await artifacts.initialize();
  const adapter = new OwnerProbeAdapter(profiles), workspaces = { register: vi.fn(async (input: Parameters<import("./workspace-service.js").WorkspaceService["register"]>[0]) => input), unregister: vi.fn() };
  const collaborationPartners = new CollaborationPartners(store, profiles, () => true, () => true);
  let runtime: PartnerGroupSessionRuntime;
  const host = new SessionHost(store, artifacts, [adapter], { partnerSessionPaused: id => profiles.isPartnerSessionPaused(id) || runtime?.isHeld(id) === true,
    resolveServiceRuntimeConfiguration,
    partnerSessionRetiring: id => profiles.isPartnerSessionRetiring(id) || runtime?.isRetiring(id) === true,
    partnerTargetRetired: id => profiles.isPartnerTargetRetired(id),
    workerMemoryHome: (...args) => collaborationPartners.admitWorkerHome(...args) });
  runtime = new PartnerGroupSessionRuntime(groups, profiles, store, host, workspaces); await host.initialize();
  const partners = new PartnerManager({ store: profiles, operationalStore: store, sessionHost: host, workspaceService: workspaces, homesRoot: join(root, "homes"),
    onGroupMemberPresentationChanged, ownedIndependentSessions: id => runtime.ownedSessions(id) });
  cleanups.push(async () => { await host.dispose(); profiles.close(); groups.close(); store.close(); await rm(root, { recursive: true, force: true }); });
  const members: PartnerProfileRecord[] = [];
  for (const name of ["Author", "Editor"]) members.push(await partners.createPartner({ requestId: `group-profile-${name}`, expectedDirectoryRevision: profiles.directoryState().revision,
    displayName: name, avatar: "mint-crane", templateId: "general", identitySource: `You are ${name}.`, usesDirectoryDefaults: false,
    capabilities: { modelChain: [{ backendId: profile.id, providerId: profile.models[0]!.providerId, modelId: profile.models[0]!.modelId, effort: "medium", fastMode: false }], permissionMode: "ask", planMode: false } }));
  expect(members.map(member => ({ state: member.initializationState, error: member.initializationErrorCode }))).toEqual([{ state: "ready", error: undefined }, { state: "ready", error: undefined }]);
  const group = groups.create({ requestId: "runtime-group-create", expectedDirectoryRevision: groups.directoryRevision(), name: "Review", memberIds: members.map(member => member.id) });
  const ensure = () => runtime.ensureLane({ group: groups.get(group.id), partner: profiles.getPartner(members[0]!.id), signal: new AbortController().signal, assertCurrent: () => undefined });
  return { root, store, profiles, groups, artifacts, adapter, workspaces, host, runtime, partners, collaborationPartners, members, group, ensure };
}
describe("Local Partners in collaboration Goals", () => {
  it("binds the selected versions, preserves Worker permissions and honors an explicit route on replay-safe creation", async () => {
    const f = await fixture(), author = f.members[0]!, original = f.members[1]!;
    const editor = await f.partners.updatePartner(original.id, original.revision, { capabilities: {
      ...original.capabilities, permissionMode: "bypassPermissions" } });
    const members = f.collaborationPartners;
    const manager = new CollaborationGoalManager({ store: f.store, sessionHost: f.host, partners: members,
      readSettings: () => DEFAULT_COLLABORATION_SETTINGS });
    cleanups.push(() => manager.close());
    await manager.initialize();
    await f.host.registerTarget({ id: "review", displayName: "Review", backendId: profile.id, workspaceRoot: f.root, trusted: true, managed: false });
    const connection = f.store.createConnection({ id: "review-owner", name: "Owner", authKeyDigest: "owner-key" });
    const lead = (await f.host.createSession({ operationId: "review-lead", targetId: "review", title: "Review", connection,
      permissionMode: "ask", fastMode: false, planMode: false })).value.sessionId;
    const rpc = createClient(contract.CollaborationService, createRouterTransport(router =>
      router.service(contract.CollaborationService, createCollaborationConnectService(manager, () => connection))));
    const scope = { leadSessionId: lead, expectedSessionGeneration: BigInt(f.store.getSession(lead).descriptor.binding.generation) };
    const { partners } = await rpc.listCollaborationPartners(scope);
    expect(editor.initializationState, editor.initializationErrorCode).toBe("ready");
    expect(partners.map(item => item.id)).toEqual(expect.arrayContaining([author.id, editor.id]));
    const leadPartner = partners.find(p => p.id === author.id)!, partner = partners.find(p => p.id === editor.id)!;
    const assigned = (member: PartnerProfileRecord) => create(contract.CollaborationPartnerSchema, {
      id: member.id, profileVersion: BigInt(member.profileVersion), displayName: member.displayName
    });
    // The local picker gets the full current presentation. An assignment pins
    // just the service-resolved identity and cannot persist client metadata.
    for (const [option, member] of [[leadPartner, author], [partner, editor]] as const) {
      expect(option).toEqual(create(contract.CollaborationPartnerSchema, {
        id: member.id, profileVersion: BigInt(member.profileVersion), displayName: member.displayName, description: member.description,
        avatar: { value: { case: "presetId", value: "mint-crane" } },
        avatarRevision: { value: member.revision, etag: `W/"rev-${member.revision}"` }
      }));
    }
    const goal = (await rpc.createCollaborationGoal({ ...scope, operationId: "review-goal", title: "Review", objective: "Check changes", leadPartner })).tree!.goal!;
    expect(goal.leadPartner).toEqual(assigned(author));
    expect(members.identityFor(f.store.getSession(lead).descriptor)).toBe(author.identitySource);
    const native = vi.spyOn(f.adapter, "createSession");
    const request = { operationId: "review-worker", goalId: goal.goalId, callerLeadSessionId: lead, expectedGoalRevision: goal.revision,
      label: "Reviewer", role: "Editor", targetId: "review", permissionMode: contract.PermissionMode.ASK,
      partner: { ...partner, displayName: "Untrusted client label", description: "Injected description", avatar: leadPartner.avatar, avatarRevision: leadPartner.avatarRevision } };
    const result = await rpc.createCollaborationWorker(request), worker = result.worker!;
    expect(worker.partner).toEqual(assigned(editor));
    expect(worker.sessionId).not.toBe(editor.canonicalSessionId);
    expect(worker.route).toMatchObject({ providerId: profile.models[0]!.providerId, modelId: profile.models[0]!.modelId,
      effort: "medium", targetId: "review", permissionMode: contract.PermissionMode.ASK });
    expect(native.mock.calls[0]?.[0].appendSystemPrompt).toContain(editor.identitySource);
    expect(native.mock.calls[0]?.[0].appendSystemPrompt).toContain("# Collaboration worker");
    expect(f.profiles.getSessionLink(worker.sessionId!)).toBeUndefined();
    const updated = await f.partners.updatePartner(editor.id, editor.revision, { identitySource: "A new identity.",
      capabilities: { ...editor.capabilities, modelChain: [{ ...editor.capabilities.modelChain[0]!, taskModelGroupId: "reviewers" }] } });
    expect(members.identityFor(f.store.getSession(worker.sessionId!).descriptor)).toBe(editor.identitySource);
    const created = native.mock.calls.length;
    expect((await rpc.createCollaborationWorker(request)).worker?.sessionId).toBe(worker.sessionId);
    await expect(rpc.createCollaborationWorker({ ...request, partner: leadPartner })).rejects.toThrow("different collaboration input");
    expect((await rpc.listCollaborationPartners({ leadSessionId: worker.sessionId!,
      expectedSessionGeneration: worker.sessionGeneration })).partners).toEqual([]);
    await expect(rpc.createCollaborationWorker({ ...request, operationId: "stale-review", label: "Second",
      expectedGoalRevision: result.tree!.goal!.revision })).rejects.toThrow("Partner");
    expect(native).toHaveBeenCalledTimes(created);
    expect(f.store.findOperation("stale-review")).toBeUndefined();
    const next = { ...request, partner: { id: updated.id, profileVersion: BigInt(updated.profileVersion) }, label: "Second",
      expectedGoalRevision: result.tree!.goal!.revision };
    const serviceCreate = vi.spyOn(f.host, "createServiceSession");
    await expect(rpc.createCollaborationWorker({ ...next, operationId: "use-saved-group" })).rejects.toMatchObject({ code: Code.FailedPrecondition });
    expect(serviceCreate).toHaveBeenCalledWith(expect.objectContaining({ workerModelGroup: { groupId: "reviewers", hasImages: false } }));
    expect(native).toHaveBeenCalledTimes(created);
    const exact = await rpc.createCollaborationWorker({ ...next, operationId: "override-saved-group", label: "Explicit",
      expectedGoalRevision: { value: manager.getTree(goal.goalId).goal.revision },
      providerId: profile.models[0]!.providerId, modelId: profile.models[0]!.modelId, fastMode: false });
    expect(exact.worker?.partner?.profileVersion).toBe(BigInt(updated.profileVersion));
    expect(exact.worker?.route?.taskModelGroupId).toBeUndefined();
    const tools = new CollaborationToolBridgeProvider({ store: f.store, manager, ownerInput: f.host });
    const ctx = { sessionId: lead, targetId: "review", generation: Number(scope.expectedSessionGeneration), providerGeneration: 1,
      localProductScope: true as const, effectIdentity: "d".repeat(64), requestIdentity: "d".repeat(64), requestBodyHash: "sha256:" + "d".repeat(64) };
    const roster = { name: "list_worker_partners", args: {} };
    expect((await tools.callTool("call_tool", roster, undefined, ctx)).isError).toBe(true);
    f.adapter.injectFault(lead, "hang");
    const inputId = f.host.enqueueInput({ operationId: "assign-worker", connection, sessionId: lead,
      prompt: { text: "Assign Author to the review.", images: [], files: [], mentions: [], disposition: "prompt" } }).value.queueItemId;
    await vi.waitFor(() => {
      const current = f.store.getQueueItem(inputId);
      expect(["dispatching", "backend_accepted"], JSON.stringify(current.error)).toContain(current.state);
      expect(f.store.getRun(current.runId).descriptor.activeAttemptId).toBe(current.attemptId);
      expect(current.attemptId).toBeDefined();
    });
    const item = f.store.getQueueItem(inputId), turn = { ...ctx, inputQueueItem: { id: inputId, runId: item.runId, attemptId: item.attemptId! } };
    expect(f.store.getAttempt(item.attemptId!).descriptor).toMatchObject({ generation: ctx.generation, runId: item.runId });
    const listed = await tools.callTool("call_tool", roster, undefined, turn);
    expect(listed.structuredContent?.["data"], JSON.stringify(listed.structuredContent)).toMatchObject({
      partners: expect.arrayContaining([{ id: author.id, display_name: author.displayName, profile_version: author.profileVersion }]) });
    const call = { name: "create_worker", args: { label: "Author", role: "write", partner: { id: author.id, profile_version: author.profileVersion } } };
    const receipt = await tools.callTool("call_tool", call, undefined, turn);
    expect(receipt.structuredContent?.["data"], JSON.stringify(receipt.structuredContent)).toMatchObject({
      worker: { partner: { id: author.id, profile_version: author.profileVersion }, route: { model_id: author.capabilities.modelChain[0]!.modelId } } });
    await f.partners.setLifecycle(editor.id, updated.revision, "paused");
    expect(members.held(worker.sessionId!)).toBe(true);
    expect(() => members.identityFor(f.store.getSession(worker.sessionId!).descriptor)).toThrow("unavailable");
  });

  it("loads private Partner resources for the original local Worker and keeps shared Leads in project scope", async () => {
    const { store, host, profiles, partners, collaborationPartners, adapter, root, members } = await fixture();
    const partner = members[0]!;
    const manager = new CollaborationGoalManager({ store, sessionHost: host, partners: collaborationPartners, readSettings: () => DEFAULT_COLLABORATION_SETTINGS });
    cleanups.push(() => manager.close());
    await manager.initialize();
    const targetId = "worker-project";
    await host.registerTarget({ id: targetId, displayName: "Project", backendId: profile.id, workspaceRoot: root, trusted: true, managed: false });
    const connection = store.createConnection({ id: "resource-owner", name: "Owner", authKeyDigest: "resource-owner-key" });
    const rpc = createClient(contract.CollaborationService, createRouterTransport(router =>
      router.service(contract.CollaborationService, createCollaborationConnectService(manager, () => connection))));
    const createWorker = async (label: string, shared: boolean) => {
      const { sessionId: leadId } = (await host.createSession({ operationId: `${label}-lead`, connection, targetId, title: label,
        permissionMode: "ask", fastMode: false, planMode: false })).value;
      if (shared) new TaskShareStore(store).create({ sessionId: leadId, shareId: "worker-shared-lead", invitationSha256Hex: "1".repeat(64) });
      const scope = { leadSessionId: leadId, expectedSessionGeneration: BigInt(store.getSession(leadId).descriptor.binding.generation) };
      const goal = (await rpc.createCollaborationGoal({ ...scope, operationId: `${label}-goal`, title: label, objective: "Review changes" })).tree!.goal!;
      const { worker } = await rpc.createCollaborationWorker({ operationId: `${label}-worker`, goalId: goal.goalId, callerLeadSessionId: leadId,
        expectedGoalRevision: goal.revision, label, role: "reviewer", targetId, permissionMode: contract.PermissionMode.ASK,
        partner: { id: partner.id, profileVersion: BigInt(partner.profileVersion) } });
      return { leadId, workerId: worker!.workerId, sessionId: worker!.sessionId! };
    };
    const prepare = adapter.createSession.bind(adapter);
    const startupScopes: Array<{ target: string; workspace: string; home?: string }> = [];
    vi.spyOn(adapter, "createSession").mockImplementation((input, context) => {
      if (collaborationPartners.hasWorkerPartner(context.sessionId)) {
        expect(store.findSession(context.sessionId)).toBeUndefined();
        const home = collaborationPartners.admitWorkerHome(context.sessionId, context.target.id, context.target.backendId);
        startupScopes.push({ target: context.target.id, workspace: context.target.workspaceRoot, ...(home === undefined ? {} : { home }) });
      }
      return prepare(input, context);
    });
    const privateWorker = await createWorker("Private", false), sharedWorker = await createWorker("Shared", true);
    const home = partner.homeTargetId, workspace = store.getTarget(targetId).descriptor.workspaceRoot;
    expect(startupScopes).toEqual([{ target: targetId, workspace, home }, { target: targetId, workspace }]);
    expect(host.canShareSession(privateWorker.leadId)).toBe(false);
    expect(host.canShareSession(sharedWorker.leadId)).toBe(true);
    const active = store.getCollaborationWorker(privateWorker.workerId);
    const { worker: released } = await manager.releaseWorker({ operationId: "release-private-worker", workerId: active.id,
      callerLeadSessionId: privateWorker.leadId, expectedRevision: active.revision, expectedSessionGeneration: active.sessionGeneration! });
    expect(() => collaborationPartners.workerHome(privateWorker.sessionId, targetId)).toThrow("Worker no longer owns");
    const resume = adapter.resumeSession.bind(adapter);
    const resumeProbe = vi.spyOn(adapter, "resumeSession").mockImplementation((binding, context) => {
      expect(collaborationPartners.workerHome(context.sessionId, context.target.id)).toBe(home);
      return resume(binding, context);
    });
    await manager.wakeWorker({ operationId: "wake-private-worker", workerId: active.id, callerLeadSessionId: privateWorker.leadId,
      expectedRevision: released.revision, expectedSessionGeneration: released.sessionGeneration! });
    expect(resumeProbe).toHaveBeenCalledOnce();
    resumeProbe.mockRestore();

    const credentials = new CredentialManager({ vault: await CredentialVault.open(join(root, "worker-memory.key")), storagePath: join(root, "worker-memory.json") });
    await credentials.initialize();
    const router = new McpRouter({ store, credentials }); await router.initialize();
    const memory = new MakerMemoryController({ store, partnerProfiles: profiles });
    cleanups.push(async () => { await router.dispose(); memory.dispose(); });
    router.registerBridgeToolProvider(new MakerMemoryBridgeProvider(memory, undefined, (sessionId, projectId) => collaborationPartners.workerHome(sessionId, projectId)));
    router.setNativeToolAdmission((...args) => host.authorizeNativeBridgeTool(...args));
    const note = { name: "review-note", title: "Review note", description: "Review", body: "Partner-specific guidance" };
    const privateNote = memory.write(home, { ...note, kind: "project" });
    const digest = store.putMakerMemoryEntry({ targetId: home, backendId: profile.id, kind: "digest", slug: "internal", title: "Internal", description: "Internal", body: "Raw history" });
    memory.write(targetId, { ...note, kind: "project", body: "Project guidance" });

    const { sessionId } = privateWorker, generation = store.getSession(sessionId).descriptor.binding.generation;
    const { mcpBridge } = router.createPiBridgeSnapshot({ endpoint: "http://127.0.0.1:4318/internal/mcp", sessionId, targetId, expectedPiGeneration: generation });
    expect(mcpBridge.tools.map(tool => tool.name).sort()).toEqual(["memory_delete", "memory_list", "memory_read", "memory_search", "memory_write"]);
    const call = (toolName: string, args: Record<string, unknown> = {}) => router.executeBridgeCall({
      authorization: `Bearer ${mcpBridge.token}`, requestId: randomUUID(), sessionId, targetId, generation,
      serverId: MAKER_MEMORY_PROVIDER_ID, toolName, arguments: args });
    await expect(call("memory_list")).rejects.toThrow("Only curated Partner memory");
    vi.spyOn(adapter, "send").mockResolvedValue(undefined);
    const { queueItemId } = host.enqueueInput({ operationId: "owner-worker-memory", connection, sessionId,
      prompt: { text: "Review the project", disposition: "prompt", images: [], files: [], mentions: [] } }).value;
    await vi.waitFor(() => expect(store.getQueueItem(queueItemId).state).toBe("backend_accepted"), { timeout: 5_000 });
    await expect(call("memory_list")).resolves.toMatchObject({ isError: false, details: { mcpStructuredContent: { entries: [{ id: privateNote.id }] } } });
    await expect(call("memory_read", { entry_id: digest.id })).resolves.toMatchObject({ isError: true });
    await expect(call("memory_list", { scope: "user" })).rejects.toThrow("Only curated Partner memory");
    await expect(call("memory_write", { ...note, type: "project", mode: "update", body: "Revised guidance" })).resolves.toMatchObject({ isError: false });
    expect(memory.read(home, privateNote.id).body).toBe("Revised guidance");
    expect(memory.list(targetId)[0]!.body).toBe("Project guidance");
    await partners.setLifecycle(partner.id, partner.revision, "paused");
    await expect(call("memory_list")).rejects.toThrow("Worker no longer owns");
  });

  it("computes Partner connection and skill runtime identities for authorized Workers and clears them on revocation or shared Leads", async () => {
    let configuration: ((session: SessionDescriptor) => string | undefined) | undefined;
    const { store, host, profiles, partners, collaborationPartners, root, members, adapter } =
      await fixture(undefined, session => configuration?.(session));
    const partner = members[0]!;
    const manager = new CollaborationGoalManager({ store, sessionHost: host, partners: collaborationPartners, readSettings: () => DEFAULT_COLLABORATION_SETTINGS });
    cleanups.push(() => manager.close());
    await manager.initialize();
    const targetId = "worker-identity-project";
    await host.registerTarget({ id: targetId, displayName: "Project", backendId: profile.id, workspaceRoot: root, trusted: true, managed: false });
    const connection = store.createConnection({ id: "identity-owner", name: "Owner", authKeyDigest: "identity-owner-key" });
    const rpc = createClient(contract.CollaborationService, createRouterTransport(router =>
      router.service(contract.CollaborationService, createCollaborationConnectService(manager, () => connection))));
    const createWorker = async (label: string, shared: boolean) => {
      const { sessionId: leadId } = (await host.createSession({ operationId: `${label}-id-lead`, connection, targetId, title: label,
        permissionMode: "ask", fastMode: false, planMode: false })).value;
      if (shared) new TaskShareStore(store).create({ sessionId: leadId, shareId: `${label}-shared-lead`, invitationSha256Hex: "2".repeat(64) });
      const scope = { leadSessionId: leadId, expectedSessionGeneration: BigInt(store.getSession(leadId).descriptor.binding.generation) };
      const goal = (await rpc.createCollaborationGoal({ ...scope, operationId: `${label}-id-goal`, title: label, objective: "Track identity" })).tree!.goal!;
      const { worker } = await rpc.createCollaborationWorker({ operationId: `${label}-id-worker`, goalId: goal.goalId, callerLeadSessionId: leadId,
        expectedGoalRevision: goal.revision, label, role: "reviewer", targetId, permissionMode: contract.PermissionMode.ASK,
        partner: { id: partner.id, profileVersion: BigInt(partner.profileVersion) } });
      return store.getSession(worker!.sessionId!).descriptor;
    };
    const privateSession = await createWorker("PrivateId", false);
    const sharedSession = await createWorker("SharedId", true);
    const credentials = new CredentialManager({ vault: await CredentialVault.open(join(root, "worker-id.key")), storagePath: join(root, "worker-id.json") });
    await credentials.initialize();
    const router = new McpRouter({ store, credentials }); await router.initialize();
    cleanups.push(async () => { await router.dispose(); });
    const { PartnerConnectionPreferences, PartnerConnectionsManager } = await import("./partner-connections.js");
    const { PartnerSkillsManager } = await import("./partner-skills.js");
    const { SkillMutationCoordinator } = await import("./skill-mutation-coordinator.js");
    const { PiResourceManager } = await import("./resource-manager.js");
    const piResources = new PiResourceManager({
      store,
      managedRoot: join(root, "global-resources")
    });
    await piResources.initialize();
    const readHome = (sessionId: string, tid: string, bid?: string) => collaborationPartners.workerHome(sessionId, tid, bid);
    const refreshed = vi.spyOn(host, "requestServiceRuntimeRefresh");
    const prefs = new PartnerConnectionPreferences(store);
    const partnerConnections = new PartnerConnectionsManager(partners, profiles, store, prefs, router, undefined, piResources, undefined, readHome, readHome,
      id => collaborationPartners.refreshRuntimeSessions(id, sessionId => host.requestServiceRuntimeRefresh(sessionId)));
    const partnerSkills = new PartnerSkillsManager(partners, profiles, store, piResources, new SkillMutationCoordinator(), undefined, readHome);
    configuration = session => {
      const connections = partnerConnections.runtimeIdentity(session), skills = partnerSkills.runtimeIdentity(session);
      return connections === undefined && skills === undefined ? undefined : JSON.stringify([connections ?? null, skills ?? null]);
    };

    const beforeConn = partnerConnections.runtimeIdentity(privateSession);
    const beforeSkill = partnerSkills.runtimeIdentity(privateSession);
    expect(beforeConn).toBeTypeOf("string");
    expect(beforeSkill).toBeTypeOf("string");
    expect(partnerConnections.runtimeIdentity(sharedSession)).toBeUndefined();
    expect(partnerSkills.runtimeIdentity(sharedSession)).toBeUndefined();

    const run = async (session: SessionDescriptor, phase: string) => {
      const { queueItemId } = host.enqueueInput({ operationId: phase + "-" + session.id, connection, sessionId: session.id,
        prompt: { text: phase, disposition: "prompt", images: [], files: [], mentions: [] } }).value;
      await vi.waitFor(() => expect(store.getQueueItem(queueItemId).state).toBe("completed"), { timeout: 5000 });
    };
    await run(privateSession, "before");
    await run(sharedSession, "before");
    const original = store.getSession(privateSession.id).descriptor.binding;
    const close = vi.spyOn(adapter, "closeSession"), resume = vi.spyOn(adapter, "resumeSession");

    // Updating Partner connection preferences changes Worker runtimeIdentity and triggers idle refresh
    const current = partnerConnections.read(partner.id);
    partnerConnections.update(create(contract.UpdatePartnerConnectionsRequestSchema, {
      partnerId: partner.id,
      expectedPartnerRevision: current.owner!.revision,
      expectedCatalogRevision: current.catalogRevision,
      mcp: { mode: contract.PartnerConnectionMode.ALLOWLIST, ids: [] },
      toolsets: { mode: contract.PartnerConnectionMode.INHERIT, ids: [] },
      skills: { mode: contract.PartnerConnectionMode.ALLOWLIST, ids: [] }
    }));
    expect(partnerConnections.runtimeIdentity(privateSession)).not.toBe(beforeConn);
    expect(refreshed).toHaveBeenCalledWith(privateSession.id);
    expect(refreshed).not.toHaveBeenCalledWith(sharedSession.id);
    await run(privateSession, "after");
    await run(sharedSession, "after");
    const owners = (calls: readonly (readonly [unknown, AdapterContext])[]) =>
      calls.map(([, context]) => context.sessionId).filter(id => id === privateSession.id || id === sharedSession.id);
    expect(owners(close.mock.calls)).toEqual([privateSession.id]);
    expect(owners(resume.mock.calls)).toEqual([privateSession.id]);
    expect(store.getSession(privateSession.id).descriptor.binding.nativeSessionId).toBe(original.nativeSessionId);

    // Pausing Partner revokes Worker runtime identity cleanly without throwing
    await partners.setLifecycle(partner.id, partner.revision, "paused");
    expect(partnerConnections.runtimeIdentity(privateSession)).toBeUndefined();
    expect(partnerSkills.runtimeIdentity(privateSession)).toBeUndefined();
  });
});

describe("Hidden Partner group native execution", () => {
  it("uses the lane's saved group version and native visited identities when choosing a fallback", async () => {
    const f = await fixture(), partner = f.members[0]!, exact = partner.capabilities.modelChain[0]!;
    const updated = await f.partners.updatePartner(partner.id, partner.revision, {
      capabilities: { ...partner.capabilities, modelChain: [{ ...exact, taskModelGroupId: "writers" }] } });
    const lane = await f.ensure();
    await f.partners.updatePartner(updated.id, updated.revision, { capabilities: partner.capabilities });
    const first = { ...exact, backendId: "other-local" }, members = (id: string) => id === "writers" ? [first, exact] : undefined;
    const input = { sessionId: lane.sessionId, current: exact, currentHop: 0, visitedRoutes: [] };
    expect(f.runtime.fallback(input, members)).toEqual({ owned: true, candidate: first });
    expect(f.runtime.fallback({ ...input, visitedRoutes: [[first.backendId, first.providerId, first.modelId].join("\0")] }, members)).toEqual({ owned: true });
  });
  it("consumes exact Full access on its owned group lane and applies the next profile without rewriting old versions", async () => {
    const f = await fixture(); const before = f.profiles.getPartner(f.members[0]!.id);
    const full = await f.partners.updatePartner(before.id, before.revision, { capabilities: { ...before.capabilities, permissionMode: "bypassPermissions" } });
    const lane = await f.ensure();
    expect(f.store.getSession(lane.sessionId).descriptor.permissionMode).toBe("bypassPermissions");
    await f.partners.updatePartner(full.id, full.revision, { capabilities: { ...full.capabilities, permissionMode: "ask" } });
    const next = await f.ensure(); expect(next.sessionId).toBe(lane.sessionId);
    expect(f.store.getSession(next.sessionId).descriptor.permissionMode).toBe("ask");
    expect(f.profiles.listProfileVersions(full.id).find(row => row.version === full.profileVersion)?.capabilities.permissionMode).toBe("bypassPermissions");
  });
  it("retires a persisted private preparation only after its original native owner proves no Session was created", async () => {
    const f = await fixture();
    await expect(f.runtime.ensureLane({ group: f.groups.get(f.group.id), partner: f.profiles.getPartner(f.members[0]!.id), signal: new AbortController().signal,
      assertCurrent: () => { if (f.groups.lanes(f.group.id).some(lane => lane.sessionId !== null)) throw new Error("Prepared owner retired"); } })).rejects.toThrow();
    const prepared = f.groups.lanes(f.group.id)[0]!; expect(prepared.phase).toBe("unknown"); expect(prepared.sessionId).toBeTruthy(); expect(f.adapter.privateOwners).toEqual([]);
    expect(f.host.isPrivateSessionCreationClosed(prepared.operationId, prepared.sessionId!)).toBe(true);
    const ready = await f.ensure(); expect(ready.sessionId).not.toBe(prepared.sessionId); expect(f.profiles.getSessionLink(prepared.sessionId!)).toBeUndefined();
    expect(f.groups.lanes(f.group.id)[0]!.phase).toBe("ready"); expect(f.adapter.privateOwners).toEqual([f.members[0]!.id]);
  });
  it("retries a creation that failed before the private callback without reusing an unknown native effect", async () => {
    const f = await fixture(); const createSession = vi.spyOn(f.host, "createServiceSession"); createSession.mockRejectedValueOnce(new Error("Pre-creation validation failed"));
    await expect(f.ensure()).rejects.toThrow("Pre-creation validation failed");
    const original = f.groups.lanes(f.group.id)[0]!; expect(original).toMatchObject({ phase: "unknown", sessionId: null }); expect(f.adapter.privateOwners).toEqual([]);
    const resumed = await f.ensure(), current = f.groups.lanes(f.group.id)[0]!;
    expect(current.operationId).not.toBe(original.operationId); expect(current).toMatchObject({ phase: "ready", sessionId: resumed.sessionId }); expect(f.adapter.privateOwners).toEqual([f.members[0]!.id]);
  });
  it("authenticates the generated group HTTP service and controls its real Host conversation independently of ordinary sessions", async () => {
    let activeGroups: PartnerGroupManager | undefined;
    const f = await fixture(id => activeGroups?.memberPresentationChanged(id)), directories = new PartnerGroupWorkspaces(f.store, f.root); await directories.initialize();
    const groups = new PartnerGroupManager({ storage: f.groups, partners: f.partners, runtime: f.runtime, work: directories,
      attachments: new PartnerGroupAttachments(f.artifacts), decidePlan: async () => ({ needsPlan: false }),
      changed: (groupId, change) => { f.groups.appendChange(groupId, change); }, notifyStep: async () => undefined }); await groups.start();
    activeGroups = groups;
    const connections = new ConnectionManager(f.store), challenge = connections.issuePairing("Group observer"), paired = connections.completePairing({ challengeId: challenge.id, code: challenge.code, connectionName: "Group observer" });
    const server = await createPublicServer({ config: { publicOrigin: "http://127.0.0.1", allowInsecureLoopback: true, allowInsecureLan: false,
      corsOrigins: [], webDirectory: join(f.root, "no-web"), dataDirectory: f.root }, store: f.store, connections, artifacts: f.artifacts, blobTransfers: {},
      artifactRepository: {}, workspaces: f.workspaces, workspaceChanges: {}, scheduler: {}, adapters: [f.adapter], browserActivity: [], sessionHost: f.host,
      partners: f.partners, partnerGroupRuntime: f.runtime, partnerGroups: groups } as unknown as OrchestratorApplication); server.log.level = "silent";
    try {
      const baseUrl = await server.listen({ host: "127.0.0.1", port: 0 }), transport = createConnectTransport({ baseUrl, httpVersion: "1.1",
        interceptors: [next => request => { request.header.set("authorization", `Bearer ${paired.authKey}`); return next(request); }] });
      const client = createClient(contract.PartnerGroupService, transport), catalog = await client.listPartnerGroups({});
      const created = await client.createPartnerGroup({ requestId: "formal-group-create", expectedDirectoryRevision: catalog.revision, name: "Working group", memberIds: f.members.map(member => member.id) });
      expect(created.group?.members).toHaveLength(2); const groupId = created.group!.id;
      const readGroup = async () => (await client.listPartnerGroups({})).groups.find(row => row.id === groupId)!;
      const original = await readGroup(), epoch = f.groups.configurationChangeSequence(groupId);
      expect(original.projectionDigest).toMatch(/^[a-f0-9]{64}$/u);
      expect(original.projectionDigest).toBe(created.group!.projectionDigest);
      const cursor = f.groups.latestChangeSequence();
      const member = f.partners.getPartner(f.members[0]!.id);
      const renamed = await f.partners.updatePartner(member.id, member.revision, { displayName: "Revised author" });
      const changed = await readGroup();
      expect(changed.members.some(item => item.name === "Revised author")).toBe(true);
      expect(changed.projectionDigest).not.toBe(original.projectionDigest);
      expect(f.groups.changes(cursor)).toContainEqual(expect.objectContaining({ groupId, change: "projection" }));
      await f.partners.updatePartner(renamed.id, renamed.revision, { avatar: "nightfall" });
      const avatar = await readGroup();
      expect(avatar.projectionDigest).not.toBe(changed.projectionDigest);
      expect(avatar.revision).toEqual(original.revision);
      expect(f.groups.configurationChangeSequence(groupId)).toBe(epoch);
      expect(avatar.supportsGroupAvatar).toBe(true);
      const jpeg = await sharp({ create: { width: 64, height: 64, channels: 3, background: "orange" } }).jpeg().toBuffer();
      await expect(client.updatePartnerGroup({ groupId, expectedRevision: avatar.revision, avatarSelection: { value: { case: "jpeg", value: Uint8Array.of(255, 216, 255) } } }))
        .rejects.toMatchObject({ code: Code.InvalidArgument });
      const image = (await client.updatePartnerGroup({ groupId, expectedRevision: avatar.revision, avatarSelection: { value: { case: "jpeg", value: jpeg } } })).group!;
      expect(image.projectionDigest).not.toBe(avatar.projectionDigest);
      expect((await readGroup()).avatarSha256).toBe(image.avatarSha256);
      expect((await client.getPartnerGroup({ groupId })).detail?.group?.avatarSha256).toBe(image.avatarSha256);
      expect(f.groups.changes(cursor)).toContainEqual(expect.objectContaining({ groupId, groupRevision: Number(image.revision!.value), change: "updated" }));
      const portrait = (await client.readPartnerGroupAvatar({ groupId, sha256: image.avatarSha256 })).jpeg;
      expect(createHash("sha256").update(portrait).digest("hex")).toBe(image.avatarSha256);
      const unauthenticated = createClient(contract.PartnerGroupService, createConnectTransport({ baseUrl, httpVersion: "1.1" }));
      await expect(unauthenticated.readPartnerGroupAvatar({ groupId, sha256: image.avatarSha256 })).rejects.toMatchObject({ code: Code.Unauthenticated });
      await expect(client.readPartnerGroupAvatar({ groupId: "different-group", sha256: image.avatarSha256 })).rejects.toMatchObject({ code: Code.NotFound });
      const reset = (await client.updatePartnerGroup({ groupId, expectedRevision: image.revision, avatarSelection: { value: { case: "reset", value: true } } })).group!;
      expect(reset.avatarSha256).toBeUndefined();
      await expect(client.readPartnerGroupAvatar({ groupId, sha256: image.avatarSha256 })).rejects.toMatchObject({ code: Code.NotFound });
      // Do not repeatedly rebuild the whole projection while the six native
      // replies are being committed. Listen for this group's durable end.
      let finish!: () => void;
      const ended = new Promise<void>(resolve => { finish = resolve; });
      const unsubscribe = f.groups.subscribe(notice => {
        if (notice.groupId === groupId && notice.change === "round"
          && f.groups.messages(groupId, { limit: 1 }).messages[0]?.kind === "round-end") finish();
      });
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await client.sendPartnerGroupMessage({ groupId, expectedRevision: reset.revision, clientId: "formal-group-message", text: "Inspect the result" });
        await Promise.race([ended, new Promise<void>((_, reject) => {
          timer = setTimeout(() => {
            const { round, messages } = groups.detail(groupId, paired.connection.deviceId);
            const receipts = messages.map(message => [message.authorKind, message.kind, message.noticeCode]);
            reject(new Error("Group did not finish in 5s: " + JSON.stringify({ status: round.status, speakers: round.speakers.length, receipts })));
          }, 5_000);
        })]);
      } finally { clearTimeout(timer); unsubscribe(); }
      expect(groups.detail(groupId, paired.connection.deviceId).round.canContinue).toBe(true);
      const detail = await client.getPartnerGroup({ groupId });
      expect(detail.detail).toMatchObject({ roundRunning: false, canContinue: true });
      const replies = detail.detail!.messages.filter(message => message.authorKind === contract.PartnerGroupAuthorKind.PARTNER);
      expect(replies).toHaveLength(6);
      for (const member of f.members) expect(replies.filter(message => message.authorPartnerId === member.id)).toHaveLength(3);
      expect(detail.detail!.group!.projectionDigest).not.toBe(avatar.projectionDigest);
      expect(detail.changeSequence).toBeGreaterThan(BigInt(cursor));
      const beforeRead = await readGroup();
      expect(beforeRead.unreadCount).toBe(6n);
      await client.markPartnerGroupRead({ groupId, throughSequence: detail.detail!.messages.at(-1)!.sequence });
      const read = await readGroup();
      expect(read.unreadCount).toBe(0n);
      expect(read.projectionDigest).not.toBe(beforeRead.projectionDigest);
      expect((await client.getPartnerGroup({ groupId })).detail?.group?.projectionDigest).toBe(read.projectionDigest);
      await client.continuePartnerGroup({ groupId }); await client.stopPartnerGroup({ groupId });
      const current = await client.getPartnerGroup({ groupId }); await client.deletePartnerGroup({ groupId, expectedRevision: current.detail!.group!.revision });
      expect((await client.getPartnerGroupCreation({ requestId: "formal-group-create" })).retired).toBe(true);
      expect(f.store.getSession(f.members[0]!.canonicalSessionId!).descriptor.archived).toBe(false);
      await expect(createClient(contract.PartnerGroupService, createConnectTransport({ baseUrl, httpVersion: "1.1" })).listPartnerGroups({})).rejects.toMatchObject({ code: Code.Unauthenticated });
    } finally { await server.close(); await groups.close(); directories.dispose(); }
  });
  it("primes the private owner before native creation, admits through the real Queue and keeps canonical activity separate", async () => {
    const f = await fixture(), lane = await f.ensure();
    expect(f.adapter.privateOwners).toEqual([f.members[0]!.id]);
    expect(f.profiles.getSessionLink(lane.sessionId)?.role).toBe("group");
    expect(f.partners.listSessions(f.members[0]!.id).some(item => item.link.sessionId === lane.sessionId)).toBe(false);
    const accepted = vi.fn();
    const result = await f.runtime.execute({ lane, clientId: "real-turn", prompt: "Inspect the result", attachments: [], signal: new AbortController().signal, onAccepted: accepted });
    expect(result).toMatchObject({ status: "completed" }); expect(result.text).toContain("Inspect the result"); expect(accepted).toHaveBeenCalledTimes(1);
    const item = f.store.listQueueItems({ sessionId: lane.sessionId })[0]!;
    expect(item.backendAcceptedAt).toBeDefined(); expect(f.store.getRun(item.runId).descriptor.source).toBe("system");
    expect(f.partners.activity(f.members[0]!.id).unreadReplyCount).toBe(0);
    expect(await f.runtime.stop(lane.sessionId)).toBe(true);
    expect(f.runtime.isHeld(lane.sessionId)).toBe(true);
    const resumed = await f.ensure(); expect(resumed.sessionId).toBe(lane.sessionId); expect(f.runtime.isHeld(lane.sessionId)).toBe(false);
    const member = f.profiles.getPartner(f.members[0]!.id);
    const paused = await f.partners.setLifecycle(member.id, member.revision, "paused");
    expect(paused.lifecycle).toBe("paused"); expect(f.profiles.isPartnerSessionPaused(lane.sessionId)).toBe(true);
    await expect(f.ensure()).rejects.toThrow();
    const active = await f.partners.setLifecycle(member.id, paused.revision, "active");
    expect(f.profiles.isPartnerSessionPaused(lane.sessionId)).toBe(false);
    expect((await f.ensure()).sessionId).toBe(lane.sessionId);
    await f.runtime.archive(f.groups.lanes(f.group.id)[0]!);
    expect(f.store.getSession(lane.sessionId).descriptor.archived).toBe(true);
    expect(f.store.getSession(f.members[0]!.canonicalSessionId!).descriptor.archived).toBe(false);
    const deleted = await f.partners.deletePartner({ requestId: "group-member-deletion", partnerId: member.id, expectedRevision: active.revision, keepLocalProject: false, confirmName: active.displayName });
    expect(deleted.phase).toBe("completed"); expect(f.groups.get(f.group.id).memberIds).toContain(member.id);
    expect(f.store.getSession(lane.sessionId).descriptor.deletedAt).toBeDefined();
    expect(f.store.getSession(f.members[1]!.canonicalSessionId!).descriptor.archived).toBe(false);
    expect(f.store.getSession(f.members[1]!.canonicalSessionId!).descriptor.deletedAt).toBeUndefined();
  });
  it("holds and cancels a recovered accepted group input before the next explicit turn", async () => {
    const f = await fixture(), lane = await f.ensure();
    f.store.setQueuePaused({ sessionId: lane.sessionId, paused: true, traceId: "test-user-held" });
    const old = f.host.enqueueServiceInput({ operationId: "old-group-input", sessionId: lane.sessionId, source: "system",
      prompt: { text: "Interrupted request", disposition: "prompt", images: [], files: [], mentions: [] } });
    const restarted = new PartnerGroupSessionRuntime(f.groups, f.profiles, f.store, f.host, f.workspaces);
    expect(restarted.isHeld(lane.sessionId)).toBe(true);
    await f.runtime.recover(f.groups.lanes());
    expect(f.store.getQueueItem(old.value.queueItemId).state).toBe("cancelled");
    expect(f.runtime.isHeld(lane.sessionId)).toBe(true);
    expect(f.store.getQueueControl(lane.sessionId).paused).toBe(true);
    expect(f.store.listEvents({ sessionId: lane.sessionId }).some(event => event.payload.type === "message_complete" && event.payload.role === "assistant")).toBe(false);
  });
});
