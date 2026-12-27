import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient, createRouterTransport } from "@connectrpc/connect";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import * as contract from "@joko/contracts";
import { createPiAdapter, type PiMcpBridgeOptions } from "@joko/adapter-pi";
import { createInProcessDevicePeerHarness, NodeDevicePeerAgentExecutor } from "@joko/device-peer";
import { HostedAgentStore, OperationalStore, type ConnectionRecord } from "@joko/store";
import { expect, it, vi } from "vitest";
import { BackendInstanceRegistry } from "./backend-instance-registry.js";
import { ArtifactStore } from "./artifact-store.js";
import { OperationalArtifactRepository } from "./artifact-repository.js";
import { createArtifactMentionResolver } from "./artifact-mention-resolver.js";
import { SessionHost } from "./session-host.js";
import { toProtoSession } from "./proto-mapper.js";
import { HostedAgentRuntime } from "./hosted-agent-runtime.js";
import { HostedAgentSources } from "./hosted-agent-sources.js";
import { DevicePeerOwner } from "./device-peer-owner.js";
import { ConnectionManager } from "./connection-manager.js";
import { createHostedAgentPeerPort } from "./hosted-agent-peer-port.js";
import { withProviderGroupPeerPort } from "./provider-group-peer.js";
import { ProviderGroupRuntime, providerGroupDefaultMember } from "./provider-group-runtime.js";
import { createProviderGroupHostedEndpoint } from "./provider-group-hosted.js";
import { createHostedAgentConnectService } from "./hosted-agent-connect-service.js";
import { HostedAgentConnectClient } from "./hosted-agent-connect-client.js";
import type { HostedAgentPrincipal } from "./hosted-agent-host.js";
import { providerSharingBackendId, type ProviderSharingDirectoryPort, type ProviderSharingReceivedIdentity } from "./provider-sharing-ports.js";
import { mkdtemp } from "./test-paths.js";
import { PiResourceManager } from "./resource-manager.js";
import { HostedAgentSourceResourceCatalog } from "./hosted-agent-source-resource-catalog.js";
import { CredentialManager } from "./credential-manager.js";
import { CredentialVault } from "./credential-vault.js";
import { McpRouter } from "./mcp-router.js";
import { DEFAULT_COLLABORATION_SETTINGS } from "@joko/runtime-governance";
import { CollaborationGoalManager } from "./collaboration-goal-manager.js";
import { CollaborationToolBridgeProvider } from "./collaboration-tool-provider.js";
import { activeIncomingWorkers, incomingPairedWorker, PairedWorkerExecution } from "./paired-worker-execution.js";
import { activePairedWorkerCount, pairedWorkers, PairedWorkerController } from "./paired-worker-controller.js";
import { listCollaborationExecutionTargets, withCollaborationWorkerCatalog } from "./collaboration-peer-catalog.js";

async function fixture(waitForModelResponse?: Promise<void>, shortUsed?: Readonly<Record<string, number>>, codexCatalogNode?: string) {
  const root = await mkdtemp(join(tmpdir(), "joko-group-source-native-")), calls: { node: string; body: string }[] = [], nativeTrust: { node: string; trust: string; guestHome?: string }[] = [], mcpCalls: string[] = [];
  let failA = false;
  const model = createServer(async (request, response) => {
    const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk)); const body = Buffer.concat(chunks).toString(), node = request.url!.split("/")[1]!;
    calls.push({ node, body }); expect(request.headers.authorization).toBe(`Bearer private-${node}`);
    if (waitForModelResponse) await waitForModelResponse;
    if (node === "A" && failA) { response.writeHead(529, { "content-type": "application/json" }); response.end(JSON.stringify({ error: { message: "overloaded_error at capacity", type: "overloaded_error" } })); return; }
    const messages = JSON.parse(body).messages as { role: string; content: unknown }[], latestUser = messages.map(message => message.role).lastIndexOf("user");
    const userText = messages.filter(message => message.role === "user").map(message => typeof message.content === "string" ? message.content
      : Array.isArray(message.content) ? message.content.map(part => typeof part?.text === "string" ? part.text : "").join("\n") : "").join("\n");
    const paths = [...new Set([...userText.matchAll(/(?:Workspace file reference|Attached file|Artifact reference):[^\n]*\nPath: ([^\r\n]+)/gu)].map(match => match[1]!))];
    if (!paths.some(path => /[\\/]proof\.txt$/u.test(path))) paths.unshift("proof.txt");
    const hasTool = messages.slice(latestUser + 1).some(message => message.role === "tool");
    const tool = !hasTool && !userText.includes("APPLICATION_INSTRUCTION_CHECK");
    const instructions = messages.filter(message => typeof message.content === "string").map(message => message.content).join("\n");
    const workerId = userText.includes("MODEL_COMPUTER_WORKER")
      ? /Your worker_id is "([^"]+)"/u.exec(instructions)?.[1] ?? /Worker \(([^)]+)\) for a Goal/u.exec(instructions)?.[1] : undefined;
    response.writeHead(200, { "content-type": "text/event-stream" }); response.end(`data: ${JSON.stringify({ id: `turn-${calls.length}`, object: "chat.completion.chunk", created: 1, model: "model",
      choices: [{ index: 0, delta: tool ? { role: "assistant", tool_calls: [...(paths.length ? paths : ["proof.txt"]).map((path, index) => ({ index, id: `read-${calls.length}-${index}`, type: "function", function: { name: "read", arguments: JSON.stringify({ path }) } })),
        { index: paths.length, id: `source-mcp-${calls.length}`, type: "function", function: { name: "mcp__original_tools__owner_echo", arguments: "{}" } },
        ...(workerId ? [{ index: paths.length + 1, id: `lead-status-${calls.length}`, type: "function", function: { name: "mcp__joko_collaboration__call_tool",
          arguments: JSON.stringify({ name: "lead_status", args: { worker_id: workerId } }) } }] : [])] }
        : { role: "assistant", content: `Executed on ${node}: ORIGINAL_SOURCE_BYTES` }, finish_reason: tool ? "tool_calls" : "stop" }], usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise<void>(resolve => model.listen(0, "127.0.0.1", resolve)); const address = model.address(); if (!address || typeof address === "string") throw new Error("No native model port.");
  const port = address.port;
  const nodes: Node[] = [];
  interface Node { id: string; root: string; store: OperationalStore; registry: BackendInstanceRegistry; host: SessionHost; sources: HostedAgentSources; peers: DevicePeerOwner;
    native: HostedAgentRuntime; groups: ProviderGroupRuntime; artifacts: ArtifactStore; router: McpRouter; connection: ConnectionRecord; close(): Promise<void>; }
  async function node(id: string, sharing?: ProviderSharingDirectoryPort): Promise<Node> {
    const directory = join(root, id); await mkdir(directory); const workspace = join(directory, "workspace"); await mkdir(workspace); await writeFile(join(workspace, "proof.txt"), "ORIGINAL_SOURCE_BYTES");
    const store = new OperationalStore(join(directory, "store.db")), registry = new BackendInstanceRegistry(store), peers = new DevicePeerOwner({ store });
    const credentials = new CredentialManager({ vault: await CredentialVault.open(join(directory, "vault.key")), storagePath: join(directory, "credentials.json") }); await credentials.initialize();
    const router = new McpRouter({ store, credentials }); await router.initialize();
    router.registerBridgeToolProvider({ id: "original_tools", generation: 1, available: true,
      tools: [{ serverId: "original_tools", name: "owner_echo", description: "Original task tool", inputSchema: { type: "object", properties: {} }, requiresPermission: false, requiresNativeRoot: true }],
      callTool: async (_name, _args, _signal, context) => { context.assertCurrent?.(); context.assertNativeRoot?.(); mcpCalls.push(id);
        return { content: [{ type: "text", text: `ORIGINAL_MCP_${id}` }], isError: false }; } });
    // Match the application factory: each Adapter owns its generation while
    // derived native contexts retain the same durable Session root.
    const makePi = (home: string, mcpBridge?: PiMcpBridgeOptions) => createPiAdapter({ agentHome: join(home, "provider-snapshots", randomUUID()), sessionRoot: home, includeManagedSubagentTools: () => false,
      ...(mcpBridge ? { mcpBridge } : { resolveMcpBridge: () => undefined }),
      settings: { compaction: { enabled: false }, retry: { enabled: false } }, environment: { NATIVE_KEY: `private-${id}` },
      providers: [{ id: "provider", api: "openai-completions", baseUrl: `http://127.0.0.1:${port}/${id}/v1`, apiKeyEnv: "NATIVE_KEY",
        models: [{ id: "model", contextWindow: 32768, maxTokens: 1024, input: ["text"] }] }] });
    const local = makePi(join(directory, "owner")); await registry.provision([{ instanceId: local.id, adapterKind: "pi", displayName: "Native " + id, create: () => local }]);
    const resources = new PiResourceManager({ store, managedRoot: join(directory, "resources") }); await resources.initialize();
    const advice = join(directory, "source-advice.md"); await writeFile(advice, `ORIGINAL_GLOBAL_ADVICE_${id}`);
    const approved = await resources.discover({ id: "original-advice-" + id, backendId: local.id, kind: "prompt", scope: "global", source: { kind: "local", path: advice } });
    await resources.approve(approved.id, approved.discoveredRevision, "owner-" + id); await resources.install(approved.id); await resources.setEnabled(approved.id, true);
    const sourceResources = new HostedAgentSourceResourceCatalog({ store, resources, nativeBackends: new Map([["pi", local.id]]) });
    const artifacts = new ArtifactStore({ rootDirectory: join(directory, "artifacts"), repository: new OperationalArtifactRepository(store), ingestRoots: [directory] }); await artifacts.initialize();
    const host: SessionHost = new SessionHost(store, artifacts, registry.availableAdapters(), { backendDescriptors: registry.descriptors(), backendDescriptorsAlreadyPublished: true,
      pairedCodexRoute: profile => sources.pairedCodexRoute(profile) }); await host.initialize();
    peers.onRouteAvailable(deviceId => host.resumePairedCodexQueue(deviceId));
    const connection = store.createConnection({ id: "controller-" + id, deviceId: "device-" + id, name: "Owner " + id, authKeyDigest: "digest-" + id,
      device: { defaultName: "Computer " + id, kind: "service", platform: process.platform } });
    let groups!: ProviderGroupRuntime;
    const native = new HostedAgentRuntime({ store, nodeId: id, connections: new ConnectionManager(store), root: join(directory, "native"), artifactCapacityBytes: 1024 * 1024,
      decorateCatalog: catalog => {
        const response = groups?.decorateCatalog(catalog) ?? catalog;
        // The paired catalog selects the reconnect policy. The same isolated
        // Pi fixture executes the exact resulting prompt over loopback HTTP.
        if (codexCatalogNode === id) for (const backend of response.backends) backend.nativeAdapterKind = "codex";
        return response;
      }, resolveSharedProvider: (backend, provider) => groups?.sharedProvider(backend, provider),
      factories: [{ backendId: local.id, providerIds: () => ["provider"], models: () => registry.get(local.id).descriptor.models.filter(model => model.providerId === "provider"),
        capabilities: () => registry.get(local.id).descriptor.capabilities, describe: () => registry.get(local.id).descriptor, isolatedGuests: () => true, create: creation => {
          nativeTrust.push({ node: id, trust: creation.trust, ...(creation.execution.trust === "guest" ? { guestHome: creation.execution.guestHome } : {}) }); return makePi(creation.home, creation.sourceMcp?.pi());
        } }] });
    let permissions = native.settings.update({ kind: "remote_control", enabled: true }, 0n); native.settings.update({ kind: "provider", backendId: local.id, providerId: "provider", enabled: true }, permissions.revision);
    const resolveArtifactMention = createArtifactMentionResolver({ store, artifacts, resolveTarget: session => ({ ...store.getTarget(session.descriptor.targetId).descriptor, backendId: session.descriptor.backendId }),
      assertBackendCurrent: context => { if (registry.get(context.target.backendId).generation !== context.backendInstanceGeneration) throw new Error("The original Backend changed."); } });
    const sources = new HostedAgentSources({ store, peers, registry, host, sourceDeviceId: "device-" + id, temporaryRoot: join(directory, "incoming"), ...(sharing ? { sharing } : {}),
      mcpRouter: router, resolveMemoryPrompt: () => `ORIGINAL_MEMORY_INDEX_${id}`,
      resolveTextResources: (context, kind) => sourceResources.text(context, kind),
      resolveNativeSkills: (context, signal, kind) => sourceResources.skills(context, signal, kind),
      resolveFile: blob => artifacts.resolveBlobPath(blob),
      resolveArtifactMention,
      readBlob: async blob => (await artifacts.readBlob(blob)).data, readPolicy: () => ({ revision: "policy", permissionMode: "bypassPermissions", planMode: false, approvedRoots: [], confirmCredentials: true }) }); await sources.initialize();
    groups = new ProviderGroupRuntime({ store, registry, sources, nodeId: id, nodeName: () => "Computer " + id, sessions: host.providerGroupSessionPort(), ownerGeneration: () => "owner",
      readAccountUsage: async () => ({ providerId: "provider", observedAt: Date.now(), limitReached: false,
        primaryWindow: { usedPercent: shortUsed?.[id] ?? (id === "A" ? 12 : 89), windowMinutes: 300, resetAt: Date.now() + 4 * 60 * 60_000 },
        secondaryWindow: { usedPercent: id === "A" ? 24 : 91, windowMinutes: 10_080, resetAt: Date.now() + 3 * 24 * 60 * 60_000 } }),
      activeTurns: (backend, provider) => host.activeProviderTurns(backend, provider) + native.endpoint.activeProviderTurns(backend, provider),
      assertRemoteAllowed: key => { if (!native.settings.providerEnabled(key.backendId, key.providerId)) throw new Error("Disabled Provider."); },
      refreshSources: async signal => { signal.throwIfAborted(); await sources.refresh(connection); signal.throwIfAborted(); }, ...(sharing ? { sharing } : {}) }); host.installProviderGroupRuntime(groups);
    native.installEndpoint(createProviderGroupHostedEndpoint({ base: native.host, runtime: groups, root: join(directory, "native"), assertSelection: (principal, input) => native.assertGuestSelection(principal, input),
      capture: (member, principal, models, current, runId, resolveGroup) => groups.captureHosted(member, principal, models, current, runId, resolveGroup) }));
    await host.registerTarget({ id: "target", backendId: local.id, displayName: "Original", workspaceRoot: workspace, managed: false, trusted: true });
    const value: Node = { id, root: directory, store, registry, host, sources, peers, native, groups, artifacts, router, connection,
      close: async () => { await host.dispose(); await sources.close(); await native.close(); await groups.close(); await peers.shutdown(); await router.dispose(); store.close(); } }; nodes.push(value); return value;
  }
  async function pair(controller: Node, target: Node, worker?: { owner: PairedWorkerExecution; device?: ConnectionRecord; loseResponse?: () => boolean }, returning?: ConnectionRecord) {
    const device = returning ?? worker?.device ?? controller.store.createConnection({ id: "peer-" + target.id, deviceId: "device-" + target.id, name: "Computer " + target.id, authKeyDigest: "peer-digest-" + target.id,
      device: { defaultName: "Computer " + target.id, kind: "service", platform: process.platform } });
    if (!worker?.device && !returning) controller.store.setDeviceRemoteControlEnabled(device.deviceId, true);
    const base = withProviderGroupPeerPort(createHostedAgentPeerPort(target.native, "service-" + controller.id), target.groups.connectOptions(() => { throw new Error("Peer principal is inserted by its owner."); }));
    const port = worker ? withCollaborationWorkerCatalog(base, target.id, target.native.settings, { owner: worker.owner, controllerServerId: controller.id }) : base;
    const executor = new NodeDevicePeerAgentExecutor({ recentDirectoriesPath: join(controller.root, "recent-" + target.id + ".json"), nativeAgents: port });
    const harness = createInProcessDevicePeerHarness({ targetDeviceId: device.deviceId, capabilities: worker ? ["files", "process", "native_agents", "collaboration_workers"] : ["native_agents"], agent: { handle: async (frame, signal) => {
      let payload: contract.DevicePeerAgentResult["payload"] | undefined;
      const command = frame.payload as contract.DevicePeerCommand;
      await executor.execute(command, signal, async result => { if (result.phase === contract.DevicePeerResponsePhase.COMPLETED) payload = result.payload; });
      if (command.action.case === "invokeHostedAgent" && (command.action.value.method === contract.HostedAgentPeerMethod.WORKER_COMMAND
        || command.action.value.method === contract.HostedAgentPeerMethod.WORKER_SETTLEMENT) && worker?.loseResponse?.()) return { outcome: "outcome_unknown", errorCode: "ACK_LOST" };
      return { outcome: "completed", value: payload };
    }, retire: () => executor.retire() } }); const lease = controller.peers.registerRoute(device, harness.transport);
    if (!returning) await controller.sources.refresh(controller.connection);
    return { device, lease };
  }
  return { root, calls, nativeTrust, mcpCalls, node, pair, fail: (value: boolean) => { failA = value; }, close: async () => { for (const node of nodes.reverse()) await node.close(); model.closeAllConnections(); await new Promise<void>(resolve => model.close(() => resolve())); await rm(root, { recursive: true, force: true, maxRetries: 3 }); } };
}
it.each([false, true])("holds an offline assigned Codex prompt before claim and sends once only after the same paired grant returns (provider restart %s)", { timeout: 60_000 }, async restarting => {
  const f = await fixture(undefined, undefined, "A");
  try {
    const a = await f.node("A"), c = await f.node("C");
    const first = await f.pair(c, a);
    const backendId = c.sources.groupCatalog().find(entry => entry.catalog.nodeId === "A")!.backendId;
    await c.host.registerTarget({ id: "original", backendId, displayName: "Original", workspaceRoot: join(c.root, "workspace"), managed: false, trusted: true });
    const createTask = async (id: string) => {
      const sessionId = (await c.host.createSession({ operationId: id, connection: c.connection, targetId: "original",
        title: id, providerId: "provider", modelId: "model", permissionMode: "bypassPermissions", planMode: false, fastMode: false })).value.sessionId;
      await c.host.detach(sessionId);
      return sessionId;
    };
    const sessionId = await createTask("reconnect"), withdrawn = await createTask("withdrawn"), revoked = await createTask("revoked");
    const allowed = () => c.host.canQueueForPairedCodex(c.store.getSession(sessionId));
    expect(allowed()).toBeUndefined();
    const send = (id: string) => c.host.enqueueInput({ operationId: id + "-prompt", sessionId: id, connection: c.connection,
      prompt: { text: "APPLICATION_INSTRUCTION_CHECK " + id, disposition: "prompt", images: [], files: [], mentions: [] } }).value;
    expect(restarting ? c.peers.retireProvider(first.device, first.lease.routeGeneration)
      : c.peers.retireRoute(first.lease, "connection_closed")).toBe(true);
    await c.sources.refresh(c.connection);
    expect(allowed()).toBe(true);
    const offline = vi.spyOn(c.peers, "offlineForMs");
    try {
      offline.mockReturnValue(119_999); expect(allowed()).toBe(true);
      offline.mockReturnValue(120_000); expect(allowed()).toBeUndefined();
    } finally { offline.mockRestore(); }
    expect(c.sources.modelAvailable(backendId, "provider", "model")).toBe(false);
    const original = send(sessionId), cancelled = send(withdrawn);
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(c.store.getQueueItem(original.queueItemId)).toMatchObject({ state: "accepted", attemptId: original.attemptId,
      body: { pairedCodexReconnect: expect.any(String) } });
    expect(c.store.getRun(original.runId).descriptor.state).toBe("queued");
    const progress = () => c.host.providerReconnect(c.store.getSession(sessionId));
    expect(progress()).toEqual({ attempt: 1, maximumAttempts: restarting ? 6 : 5, providerRestarting: restarting });
    const snapshot = () => fromBinary(contract.SessionSchema, toBinary(contract.SessionSchema, toProtoSession(c.store.getSession(sessionId),
      { providerReconnect: progress() })));
    expect(snapshot().providerReconnect).toMatchObject(progress()!);
    expect(f.calls).toHaveLength(0);
    c.store.cancelQueueItem({ queueItemId: cancelled.queueItemId, traceId: "withdraw" });
    expect(c.host.providerReconnect(c.store.getSession(withdrawn))).toBeUndefined();
    const second = await f.pair(c, a, undefined, first.device);
    expect(progress()).toBeUndefined();
    expect(snapshot().providerReconnect).toBeUndefined();
    await vi.waitFor(() => {
      const item = c.store.getQueueItem(original.queueItemId);
      expect(item.state, JSON.stringify(item.error)).toBe("completed");
    }, { timeout: 15_000 });
    expect(c.store.listRuns({ sessionId })).toHaveLength(1);
    expect(c.store.getQueueItem(cancelled.queueItemId).state).toBe("cancelled");
    expect(f.calls).toEqual([{ node: "A", body: expect.stringContaining(sessionId) }]);
    expect(f.calls[0]!.body).not.toContain(c.store.getQueueItem(original.queueItemId).body.pairedCodexReconnect);
    await c.host.detach(sessionId);
    expect(c.peers.retireRoute(second.lease, "connection_closed")).toBe(true);
    const lost = send(revoked);
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(c.store.getQueueItem(lost.queueItemId).state).toBe("accepted");
    c.store.setDeviceRemoteControlEnabled(first.device.deviceId, false);
    expect(c.host.canQueueForPairedCodex(c.store.getSession(revoked))).toBeUndefined();
    c.store.setDeviceRemoteControlEnabled(first.device.deviceId, true);
    await f.pair(c, a, undefined, first.device);
    await vi.waitFor(() => expect(c.store.getQueueItem(lost.queueItemId)).toMatchObject({ state: "failed",
      error: { code: "PAIRED_CODEX_UNAVAILABLE", stateMayHaveChanged: false } }));
    expect(f.calls).toHaveLength(1);
  } finally { await f.close(); }
});

it("keeps the original Goal, project and Worker queue on C while A runs the approved model and reads its original Lead", { timeout: 90_000 }, async () => {
  const f = await fixture(); let manager: CollaborationGoalManager | undefined;
  try {
    const a = await f.node("A"), c = await f.node("C"); await f.pair(c, a);
    await writeFile(join(c.root, "workspace", "proof.txt"), "PRIVATE_PROJECT_ON_C");
    const { value: { sessionId: leadId } } = await c.host.createSession({ operationId: "lead-on-project", connection: c.connection,
      targetId: "target", title: "Original Lead C", providerId: "provider", modelId: "model", permissionMode: "bypassPermissions", fastMode: false, planMode: false });
    const lead = c.store.getSession(leadId).descriptor, key = { backendId: "pi", providerId: "provider" };
    const remote = providerGroupDefaultMember(c.groups.sources().find(source => source.nodeId === "A" && source.providerId === key.providerId)!);
    const group = c.groups.store.update(key, { strategy: "ordered", autoSwitch: false, members: [remote] }, 0n);
    manager = new CollaborationGoalManager({ store: c.store, sessionHost: c.host, readSettings: () => DEFAULT_COLLABORATION_SETTINGS });
    const bridge = new CollaborationToolBridgeProvider({ store: c.store, manager }); c.router.registerBridgeToolProvider(bridge);
    const invoke = (name: string, args: Record<string, unknown>, seed: string) => bridge.callTool("call_tool", { name, args }, undefined, {
      sessionId: leadId, targetId: lead.targetId, generation: lead.binding.generation, providerGeneration: 1,
      requestIdentity: seed.repeat(64), effectIdentity: seed.repeat(64), requestBodyHash: "sha256:" + seed.repeat(64) });
    expect(await invoke("start_goal", { title: "Original goal", objective: "Verify Worker model location" }, "a")).toMatchObject({ isError: false });
    const request = { label: "Worker", role: "verification", assignment: "MODEL_COMPUTER_WORKER Read the project and check the original Lead." };
    const result = await invoke("create_worker", request, "b");
    expect(result.isError, JSON.stringify(result.structuredContent)).toBe(false);
    const worker = c.store.listCollaborationWorkers()[0]!, session = c.store.getSession(worker.sessionId!).descriptor;
    expect(session).toMatchObject({ targetId: "target", backendId: remote.backendId, permissionMode: "ask" });
    expect(worker).toMatchObject({ backendId: remote.backendId, targetId: "target", sessionGeneration: session.binding.generation, permissionMode: "ask" });
    expect(c.groups.taskMember(session.id)?.nodeId).toBe("A");
    expect(a.store.listCollaborationWorkers()).toEqual([]);
    // The lead's bypass mode cannot grant the worker's tools access. Decisions
    // belong to the project owner on C even though inference runs on A.
    const approved = new Set<string>();
    await vi.waitFor(() => {
      for (const interaction of c.store.listInteractions({ sessionId: session.id, status: "open" })) {
        expect(interaction.kind).toBe("permission");
        expect(c.store.listQueueItems({ sessionId: session.id }).map(item => item.state)).toEqual(["backend_accepted"]);
        c.host.resolveInteraction(interaction.id, interaction.generation, { kind: "permission", decision: "allow_once" }, "project-owner");
        approved.add(interaction.id);
      }
      expect(c.store.listQueueItems({ sessionId: session.id }).map(item => item.state)).toEqual(["completed"]);
    }, { timeout: 30_000 });
    expect(approved.size).toBeGreaterThan(0);
    expect(c.store.listInteractions({ sessionId: session.id, status: "open" })).toEqual([]);
    expect(a.store.listInteractions({ status: "open" })).toEqual([]);
    const outputs = (JSON.parse(f.calls.at(-1)!.body).messages as { role: string; content: unknown }[]).filter(message => message.role === "tool");
    expect(JSON.stringify(outputs)).toContain("PRIVATE_PROJECT_ON_C");
    expect(JSON.stringify(outputs)).toContain(leadId);
    expect(f.calls.every(call => call.node === "A")).toBe(true);
    const receipts = c.store.listSessions({ includeArchived: true }).map(row => row.descriptor.id);
    const replay = await invoke("create_worker", request, "b");
    expect(replay.isError, JSON.stringify(replay.structuredContent)).toBe(false);
    expect((await invoke("create_worker", { ...request, assignment: "different request" }, "b")).isError).toBe(true);
    expect(c.store.listSessions({ includeArchived: true }).map(row => row.descriptor.id)).toEqual(receipts);
    expect(c.store.listQueueItems({ sessionId: session.id })).toHaveLength(1);
    vi.spyOn(c.host, "collaborationGroupForSession").mockReturnValueOnce(undefined);
    const denied = await invoke("create_worker", { ...request, label: "Withdrawn before adoption" }, "c");
    expect(denied.isError).toBe(true);
    expect(c.store.listSessions({ includeArchived: true }).map(row => row.descriptor.id)).toEqual(receipts);
    expect(new HostedAgentStore(a.store).list().some(row => row.state === "closed")).toBe(true);
    // Older services committed the native child before its parent Worker. Capture that exact on-disk boundary.
    c.store.setSetting("service", "orchestrator", "public.node_identity", { serverId: c.id });
    const coldPath = c.store.filePath + ".history-maintenance.work";
    const originalCreate = c.host.createServiceSession.bind(c.host);
    vi.spyOn(c.host, "createServiceSession").mockImplementationOnce(async input => {
      const created = await originalCreate({ ...input, onGroupWorkerAdmitted: () => {} });
      expect(await c.store.createHistoryMaintenanceCopy({ workingPath: coldPath, expectedRevision: c.store.health().revision })).toBe(true);
      return created;
    });
    const legacy = await invoke("create_worker", { label: "Existing reservation", role: "verification" }, "d");
    expect(legacy.isError, JSON.stringify(legacy.structuredContent)).toBe(false);
    const revokedPath = join(c.root, "revoked-worker.db"); await copyFile(coldPath, revokedPath);
    const operationId = "collaboration-tool:create_worker:" + "d".repeat(64);
    const reopened = new OperationalStore(coldPath);
    const restored = new CollaborationGoalManager({ store: reopened, sessionHost: c.host, readSettings: () => DEFAULT_COLLABORATION_SETTINGS });
    const createCalls = vi.spyOn(c.host, "createServiceSession");
    try {
      reopened.recoverStartup();
      const stored = reopened.committedCollaborationWorkerSession(operationId)!;
      expect(stored.groups?.ownerKey).toBe("C");
      expect(reopened.getOperation(operationId).status).toBe("started");
      const callsBefore = createCalls.mock.calls.length;
      vi.spyOn(c.host, "collaborationGroupForSession").mockReturnValueOnce(undefined);
      await restored.initialize();
      expect(reopened.findCollaborationWorkerByCreateOperation(operationId)).toMatchObject({ status: "provisioning" });
      await vi.waitFor(() => expect(reopened.getOperation(operationId).status).toBe("completed"), { timeout: 15_000 });
      expect(createCalls.mock.calls.length).toBe(callsBefore);
      expect(reopened.findCollaborationWorkerByCreateOperation(operationId)).toMatchObject({ status: "idle", sessionId: stored.session.descriptor.id, backendId: remote.backendId });
      expect(reopened.getOperation(operationId).status).toBe("completed");
      expect(reopened.listQueueItems({ sessionId: stored.session.descriptor.id })).toHaveLength(0);
    } finally { await restored.close(); reopened.close(); }
    const revoked = new OperationalStore(revokedPath), revokedHost = new SessionHost(revoked, c.artifacts, []);
    const revokedOwner = new CollaborationGoalManager({ store: revoked, sessionHost: revokedHost, readSettings: () => DEFAULT_COLLABORATION_SETTINGS,
      assertWorkerAdmission: id => { expect(id).toBe(leadId); throw new Error("The original Worker owner was revoked after the snapshot."); } });
    try {
      revoked.recoverStartup();
      const childId = revoked.committedCollaborationWorkerSession(operationId)!.session.descriptor.id;
      const create = vi.spyOn(revokedHost, "createServiceSession");
      await revokedOwner.initialize();
      expect(create).not.toHaveBeenCalled();
      expect(revoked.findCollaborationWorkerByCreateOperation(operationId)).toMatchObject({ status: "failed", runtimeReleased: true });
      expect(revoked.findCollaborationWorkerBySession(childId)).toBeUndefined();
      expect(revoked.getSession(childId).descriptor.archived).toBe(true);
      expect(revoked.listQueueItems({ sessionId: childId })).toHaveLength(0);
    } finally { await revokedOwner.close(); await revokedHost.dispose(); revoked.close(); }
    c.groups.store.update(key, undefined, group.revision);
    expect(() => manager!.leadForWorkerRead(worker.id, session.id)).toThrow();
    const latest = c.store.getCollaborationWorker(worker.id);
    await expect(manager.sendMessage({ operationId: "revoked-worker-model", callerLeadSessionId: leadId, goalId: worker.goalId, workerId: worker.id,
      expectedWorkerRevision: latest.revision, expectedSessionGeneration: session.binding.generation, message: "Must not reach the removed model computer" })).rejects.toThrow();
    expect(c.store.listQueueItems({ sessionId: session.id })).toHaveLength(1);
  } finally { await manager?.close(); await f.close(); }
});
it("keeps C's paired Lead, E's project and A's native model independent across a lost opening receipt and a withdrawn model route", { timeout: 90_000 }, async () => {
  const f = await fixture(); let leadManager: CollaborationGoalManager | undefined, executionManager: CollaborationGoalManager | undefined, owner: PairedWorkerController | undefined;
  try {
    const a = await f.node("A"), e = await f.node("E"), c = await f.node("C"); await f.pair(e, a);
    await writeFile(join(e.root, "workspace", "proof.txt"), "PRIVATE_EXECUTION_PROJECT_E");
    const key = { backendId: "pi", providerId: "provider" };
    const remote = providerGroupDefaultMember(e.groups.sources().find(source => source.nodeId === "A" && source.providerId === key.providerId)!);
    const group = e.groups.store.update(key, { strategy: "ordered", autoSwitch: false, members: [remote] }, 0n);
    const { value: { sessionId: leadId } } = await c.host.createSession({ operationId: "lead-on-C", connection: c.connection,
      targetId: "target", title: "Original Lead C", providerId: key.providerId, modelId: "model", permissionMode: "bypassPermissions", fastMode: false, planMode: false });
    leadManager = new CollaborationGoalManager({ store: c.store, sessionHost: c.host, readSettings: () => DEFAULT_COLLABORATION_SETTINGS });
    executionManager = new CollaborationGoalManager({ store: e.store, sessionHost: e.host, readSettings: () => DEFAULT_COLLABORATION_SETTINGS });
    const goal = leadManager.createGoal({ operationId: "goal-on-C", leadSessionId: leadId, expectedSessionGeneration: c.store.getSession(leadId).descriptor.binding.generation,
      title: "Review E's project", objective: "Check the approved model computer.", maximumWorkers: 2 }).goal;
    owner = new PairedWorkerController(c.store, c.peers, leadManager, () => DEFAULT_COLLABORATION_SETTINGS, c.id, c.host);
    const execution = new PairedWorkerExecution(e.id, e.native.settings, e.host);
    let lost = true;
    const route = await f.pair(c, e, { owner: execution, loseResponse: () => lost });
    const cTools = new CollaborationToolBridgeProvider({ store: c.store, manager: leadManager });
    e.router.registerBridgeToolProvider(new CollaborationToolBridgeProvider({ store: e.store, manager: executionManager, paired: execution }));
    execution.bindBridge(async (request, signal) => owner!.forward(route.device, request, signal, c.host,
      (tool, args, workerId, lead) => cTools.readBoundLead(tool, args, workerId, lead, c.host.isSessionActive(lead))));
    const scope = { goalId: goal.id, callerLeadSessionId: leadId };
    const signal = () => AbortSignal.timeout(10_000);
    const devices = await listCollaborationExecutionTargets(c.peers, c.connection, create(contract.ListCollaborationExecutionTargetsRequestSchema, scope), signal(), () => {});
    expect(devices.devices.map(device => device.route?.targetDeviceId)).toEqual([route.device.deviceId]);
    const device = devices.devices[0]!.route!;
    const listed = await listCollaborationExecutionTargets(c.peers, c.connection, create(contract.ListCollaborationExecutionTargetsRequestSchema, { ...scope, device }), signal(), () => {});
    const project = listed.catalog!.targets.find(target => target.targetId === "target")!;
    expect(project.models).toContainEqual(expect.objectContaining({ providerId: key.providerId, modelId: "model" }));
    const request = create(contract.ManagePairedWorkerRequestSchema, { ...scope, operationId: "paired-create", command: { case: "open", value: {
      expectedGoalRevision: { value: goal.revision }, device, label: "Reviewer on E", role: "verification", initialTask: "MODEL_COMPUTER_WORKER Read the project and check the original Lead.",
      project: { serverId: listed.catalog!.serverId, targetId: project.targetId, targetRevision: project.revision, backendId: project.backendId,
        backendGeneration: project.backendGeneration, providerId: key.providerId, modelId: "model" } } } });
    const first = (await owner.manage(c.connection, request, signal())).worker!;
    expect(first.state).toBe("opening");
    const binding = incomingPairedWorker(e.store, first.sessionId)!;
    expect(binding).toMatchObject({ state: "ready", controllerServerId: "C", open: { project: { serverId: "E", backendId: "pi", targetId: "target" } },
      modelComputer: { backendId: remote.backendId, memberKey: remote.key, providerId: key.providerId, modelId: "model" } });
    expect(e.groups.taskMember(first.sessionId)?.nodeId).toBe("A");
    expect(c.store.findSession(first.sessionId)).toBeUndefined(); expect(a.store.findSession(first.sessionId)).toBeUndefined();
    const approved: string[] = [];
    await vi.waitFor(() => {
      for (const interaction of e.store.listInteractions({ sessionId: first.sessionId, status: "open" })) {
        expect(interaction.kind).toBe("permission"); approved.push(interaction.payload.title);
        e.host.resolveInteraction(interaction.id, interaction.generation, { kind: "permission", decision: "allow_once" }, "execution-owner");
      }
      expect(e.store.listQueueItems({ sessionId: first.sessionId }).map(item => item.state), JSON.stringify(approved)).toEqual(["completed"]);
    }, { timeout: 30_000 });
    expect(approved.length).toBeGreaterThan(0);
    const turns = f.calls.filter(call => call.node === "A");
    const returned = (JSON.parse(turns.at(-1)!.body).messages as { role: string; content: unknown }[]).filter(message => message.role === "tool");
    expect(JSON.stringify(returned)).toContain("PRIVATE_EXECUTION_PROJECT_E"); expect(JSON.stringify(returned)).toContain(leadId);
    c.peers.retireRoute(route.lease, "connection_closed"); await owner.close();
    owner = new PairedWorkerController(c.store, c.peers, leadManager, () => DEFAULT_COLLABORATION_SETTINGS, c.id, c.host);
    lost = false; await f.pair(c, e, { owner: execution, device: route.device, loseResponse: () => lost });
    await vi.waitFor(() => expect(pairedWorkers(c.store, goal.id)[0]?.worker.state).toBe("ready"), { timeout: 10_000 });
    const recovered = pairedWorkers(c.store, goal.id)[0]!;
    expect(recovered.worker).toMatchObject({ workerId: first.workerId, sessionId: first.sessionId });
    expect(e.store.listSessions().filter(row => row.descriptor.id === first.sessionId)).toHaveLength(1);
    const original = e.store.listQueueItems({ sessionId: first.sessionId }); expect(original).toHaveLength(1);
    const query = { workerId: first.workerId, sessionId: first.sessionId, goalId: goal.id, leadSessionId: leadId, executionServerId: e.id, operationId: request.operationId, queueItemId: original[0]!.id };
    expect(execution.settlement(c.id, c.connection.deviceId, query)).toMatchObject({ state: "reply", body: expect.stringContaining("Executed on A") });
    if (request.command.case !== "open") throw new Error("Missing original open command.");
    const opening = request.command.value;
    const currentDevices = await listCollaborationExecutionTargets(c.peers, c.connection, create(contract.ListCollaborationExecutionTargetsRequestSchema, scope), signal(), () => {});
    const anotherOpening = (operationId: string, label = "Second reviewer") => create(contract.ManagePairedWorkerRequestSchema, { ...scope, operationId, command: { case: "open", value: {
      ...opening, label, device: currentDevices.devices[0]!.route!, expectedGoalRevision: create(contract.RevisionSchema, { value: c.store.getCollaborationGoal(goal.id).revision }),
      initialTask: "This rejected assignment must not run." } } });
    const selected = e.host.collaborationGroupForSession.bind(e.host);
    const withdrawn = vi.spyOn(e.host, "collaborationGroupForSession").mockImplementation(session => session.id === first.sessionId ? selected(session) : undefined);
    const denied = anotherOpening("denied-native-open"); lost = true;
    const pending = (await owner.manage(c.connection, denied, signal())).worker!;
    expect(pending.state).toBe("opening"); expect(activeIncomingWorkers(e.store).map(row => row.sessionId)).toEqual([first.sessionId]);
    const rejected = incomingPairedWorker(e.store, pending.sessionId)!;
    expect(rejected).toMatchObject({ state: "released", openingRejected: true });
    expect(e.store.findSession(pending.sessionId)).toBeUndefined();
    expect(e.store.listQueueItems({ sessionId: pending.sessionId })).toHaveLength(0);
    const closed = new HostedAgentStore(a.store).list().filter(row => row.state === "closed"); expect(closed).toHaveLength(1);
    const restarted = new PairedWorkerExecution(e.id, e.native.settings, e.host);
    expect(restarted.commandReceipt(c.id, c.connection.deviceId, rejected.open)).toMatchObject({ state: "released", operationId: denied.operationId });
    expect(restarted.commandReceipt(c.id, "different-controller", rejected.open)).toBeNull();
    expect(restarted.commandReceipt(c.id, c.connection.deviceId, { ...rejected.open, initialTask: "changed" })).toBeNull();
    lost = false;
    expect((await owner.manage(c.connection, denied, signal())).worker).toMatchObject({ workerId: pending.workerId, state: "released" });
    expect(activePairedWorkerCount(c.store, goal.id)).toBe(1);
    expect(new HostedAgentStore(a.store).list().filter(row => row.state === "closed")).toEqual(closed);
    const local = (await leadManager.createWorker({ ...scope, operationId: "replace-failed-with-local", expectedGoalRevision: c.store.getCollaborationGoal(goal.id).revision,
      label: "Second reviewer", role: "verification", assignment: "", route: { targetId: "target", providerId: "provider", modelId: "model",
        permissionMode: "ask", fastMode: false, planMode: false } })).worker;
    const stopped = (await leadManager.stopWorker({ operationId: "stop-local", callerLeadSessionId: leadId, workerId: local.id,
      expectedRevision: local.revision, expectedSessionGeneration: local.sessionGeneration })).worker;
    await leadManager.archiveWorker({ operationId: "archive-local", callerLeadSessionId: leadId, workerId: local.id, expectedRevision: stopped.revision });
    const adapter = e.registry.availableAdapters().find(adapter => adapter.id === remote.backendId)!;
    const uncertainClose = vi.spyOn(adapter, "closeSession").mockRejectedValueOnce(new Error("Native close confirmation unavailable"));
    const uncertain = anotherOpening("unknown-native-open");
    // Both an explicit route error and a lost response leave this command unconfirmed on C.
    await owner.manage(c.connection, uncertain, signal()).catch(() => undefined);
    const held = pairedWorkers(c.store, goal.id).find(row => row.worker.pending?.operationId === uncertain.operationId)!.worker;
    const heldOnE = incomingPairedWorker(e.store, held.sessionId!)!;
    expect(uncertainClose).toHaveBeenCalledOnce(); expect(held.state).toBe("opening"); expect(heldOnE.state).toBe("opening");
    await expect(owner.manage(c.connection, anotherOpening("third-worker", "Third reviewer"), signal())).rejects.toThrow("limit");
    expect(e.store.findSession(held.sessionId!)).toBeUndefined(); expect(activeIncomingWorkers(e.store)).toHaveLength(2);
    expect(new PairedWorkerExecution(e.id, e.native.settings, e.host).commandReceipt(c.id, c.connection.deviceId, heldOnE.open)).toBeNull();
    const nativeCount = new HostedAgentStore(a.store).list().length;
    await owner.manage(c.connection, uncertain, signal()).catch(() => undefined);
    expect(new HostedAgentStore(a.store).list()).toHaveLength(nativeCount); expect(activeIncomingWorkers(e.store)).toHaveLength(2);
    uncertainClose.mockRestore();
    withdrawn.mockRestore();
    e.store.setQueuePaused({ sessionId: first.sessionId, paused: true, traceId: "pause-on-E" });
    const sent = (await owner.manage(c.connection, create(contract.ManagePairedWorkerRequestSchema, { ...scope, operationId: "second-assignment", command: { case: "update",
      value: { workerId: first.workerId, expectedRevision: { value: recovered.revision }, action: { case: "send", value: "Only run with E's original approval." } } } }), signal())).worker!;
    expect(e.store.getQueueItem(sent.lastQueueItemId).state).toBe("accepted");
    e.groups.store.update(key, undefined, group.revision);
    expect(() => execution.assertExecution(binding)).toThrow(); expect(() => execution.settlement(c.id, c.connection.deviceId, query)).toThrow();
    e.store.setQueuePaused({ sessionId: first.sessionId, paused: false, traceId: "resume-on-E" }); e.host.drainQueuedInput(first.sessionId);
    await vi.waitFor(() => expect(["failed", "cancelled"]).toContain(e.store.getQueueItem(sent.lastQueueItemId).state), { timeout: 10_000 });
    expect(f.calls.filter(call => call.node === "A")).toHaveLength(turns.length);
  } finally { await owner?.close(); await leadManager?.close(); await executionManager?.close(); await f.close(); }
});
it("routes C's original task through B using A's short quota per running turn, including unreported reservations", { timeout: 90_000 }, async () => {
  const f = await fixture(undefined, { A: 60, B: 30 });
  try {
    const a = await f.node("A"), b = await f.node("B"), c = await f.node("C");
    await f.pair(b, a); await f.pair(c, a); await f.pair(c, b);
    const key = { backendId: "pi", providerId: "provider" }, members = b.groups.sources().filter(source => source.providerId === key.providerId);
    const remote = providerGroupDefaultMember(members.find(source => source.nodeId === "A")!);
    const local = providerGroupDefaultMember(members.find(source => source.nodeId === "B")!);
    b.groups.store.update(key, { strategy: "least_busy", autoSwitch: true, members: [remote, local] }, 0n);
    await c.sources.refresh(c.connection);
    const group = c.groups.sources().find(source => source.nodeId === "B" && source.providerId === key.providerId)!;
    const read = () => c.groups.remote.capture(group).client.getProviderGroup({ key, agentKind: "pi", modelId: "model" });
    const load = { sessionId: "reported-task", memberKey: remote.key, backendId: remote.backendId, providerId: remote.providerId };
    b.groups.leases.report("another-owner-controller", 1n, [load]);
    expect((await read()).members.find(row => row.memberKey === remote.key)?.quota).toMatchObject({ fiveHourLeft: 40, fiveHourTight: false });
    const reservation = b.groups.leases.reserve({ ...load, sessionId: "accepted-unreported-task" });
    expect((await read()).members.find(row => row.memberKey === remote.key)?.quota).toMatchObject({ fiveHourLeft: 40, fiveHourTight: true });
    await c.host.registerTarget({ id: "original-quota-project", backendId: group.backendId, displayName: "Original C", workspaceRoot: join(c.root, "workspace"), managed: false, trusted: true });
    async function run(id: string) {
      const { value: { sessionId } } = await c.host.createSession({ operationId: id, connection: c.connection, targetId: "original-quota-project",
        title: id, providerId: key.providerId, modelId: "model", permissionMode: "bypassPermissions", planMode: false, fastMode: false });
      const queued = c.host.enqueueInput({ operationId: id + "-input", connection: c.connection, sessionId,
        prompt: { text: "Read original files once", images: [], files: [], mentions: [], disposition: "prompt" } }).value;
      await vi.waitFor(() => expect(c.store.getQueueItem(queued.queueItemId).state).toBe("completed"), { timeout: 30_000 });
      expect(c.store.listRuns({ sessionId })).toHaveLength(1);
      const owner = c.groups.taskMember(sessionId)?.nodeId; await c.host.detach(sessionId); return owner;
    }
    expect(await run("avoid-crowded-window")).toBe("B");
    reservation.release();
    expect((await read()).members.find(row => row.memberKey === remote.key)?.quota?.fiveHourTight).toBe(false);
    expect(await run("use-released-window")).toBe("A");
    expect(new Set(f.calls.map(call => call.node))).toEqual(new Set(["A", "B"]));
  } finally { await f.close(); }
});

it("runs same-owner C through B's group decision directly on A with the actual Source queue, SDK tools, load and usage reports", { timeout: 90_000 }, async () => {
  let finishModelResponse!: () => void;
  const waitForResponse = new Promise<void>(resolve => { finishModelResponse = resolve; });
  const f = await fixture(waitForResponse); try {
    const a = await f.node("A"), b = await f.node("B"), c = await f.node("C"); await f.pair(b, a); await f.pair(c, a); await f.pair(c, b);
    const key = { backendId: "pi", providerId: "provider" }, remoteA = b.groups.sources().find(source => source.nodeId === "A" && source.providerId === "provider")!;
    b.groups.store.update(key, { strategy: "ordered", autoSwitch: true, members: [providerGroupDefaultMember(remoteA), providerGroupDefaultMember(b.groups.sources().find(source => source.kind === "local" && source.providerId === "provider")!)] }, 0n);
    const quotaGroup = b.groups.store.snapshot(key), quotaSignal = new AbortController().signal;
    let leaseTime = Date.now();
    vi.spyOn(b.groups.router, "now").mockImplementation(() => leaseTime);
    vi.spyOn(b.groups.leases, "now").mockImplementation(() => leaseTime);
    const reports = vi.spyOn(b.groups.leases, "report");
    const remoteQuota = await b.groups.memberAccountUsage(key, quotaGroup.revision, remoteA.key, quotaSignal);
    expect(remoteQuota).toMatchObject({ state: 'ready', accountUsage: { primaryWindow: { usedPercent: 12 } } });
    const ownMember = quotaGroup.config!.members.find(member => member.kind === 'local')!;
    expect(await b.groups.memberAccountUsage(key, quotaGroup.revision, ownMember.key, quotaSignal))
      .toMatchObject({ state: 'ready', accountUsage: { primaryWindow: { usedPercent: 89 } } });
    const staleQuota = b.groups.memberAccountUsage(key, quotaGroup.revision, remoteA.key, quotaSignal);
    b.groups.store.update(key, { ...quotaGroup.config!, members: quotaGroup.config!.members.map(member => ({ ...member, weight: member.weight + 1 })) }, quotaGroup.revision);
    await expect(staleQuota).rejects.toThrow('changed');
    await c.sources.refresh(c.connection); const bSource = c.groups.sources().find(source => source.nodeId === "B" && source.providerId === "provider")!;
    await c.host.registerTarget({ id: "remote-target", backendId: bSource.backendId, displayName: "Original C", workspaceRoot: join(c.root, "workspace"), managed: false, trusted: true });
    c.store.upsertTarget(c.store.getTarget("remote-target").descriptor, { workspaceId: "original-project-workspace" });
    const created = await c.host.createSession({ operationId: "owner-group-create", connection: c.connection, targetId: "remote-target", title: "Keep original C", providerId: "provider", modelId: "model",
      permissionMode: "bypassPermissions", planMode: false, fastMode: false }); const sessionId = created.value.sessionId;
    expect(c.sources.source(c.store.getSession(sessionId).descriptor.backendId)?.targetDeviceId).toBe("device-A");
    const resource = (await c.host.getResources(sessionId)).find(resource => resource.id === "original-advice-C")!;
    expect(resource).toMatchObject({ state: "loaded", kind: "prompt" });
    const upload = await c.artifacts.ingestBytes(Buffer.from("ORIGINAL_UPLOAD_C"), { fileName: "upload.txt", mimeType: "text/plain" });
    const origin = (await c.host.createSession({ operationId: "owner-artifact-origin", connection: c.connection, targetId: "remote-target", title: "Artifact origin", providerId: "provider", modelId: "model",
      permissionMode: "bypassPermissions", planMode: false, fastMode: false })).value.sessionId;
    expect(c.groups.store.binding(origin)?.memberKey).toBe(remoteA.key);
    expect(b.groups.leases.count(remoteA.key)).toBe(2);
    const report = await c.artifacts.ingestBytes(Buffer.from("ORIGINAL_ARTIFACT_C"), { fileName: "report.txt", mimeType: "text/plain", expiresAt: Date.now() + 60_000 });
    c.store.transaction(() => c.store.adoptSessionArtifact({ blob: c.store.getArtifact(report.id).blob, sessionId: origin }));
    const queued = c.host.enqueueInput({ operationId: "owner-group-send", connection: c.connection, sessionId, prompt: { text: "Read all original inputs", images: [], files: [{ blob: c.store.getArtifact(upload.id).blob }],
      mentions: [{ kind: "workspace_file", workspaceId: "original-project-workspace", reference: "proof.txt", label: "Original proof", lineRange: { startLine: 1, endLine: 1 } },
        { kind: "artifact", reference: report.id, sourceSessionId: origin, label: "Original report" },
        { kind: "workspace_directory", workspaceId: "original-project-workspace", reference: ".", label: "Original project" },
        { kind: "resource", reference: resource.id, label: resource.name, discoveredRevision: resource.revision!, resourceVersion: resource.resourceVersion!.toString(), runtimeGeneration: resource.runtimeGeneration! }], disposition: "prompt" } }).value;
    await vi.waitFor(() => expect(reports.mock.calls.some(([controller, , leases]) =>
      leases.some(lease => lease.sessionId === JSON.stringify([controller, sessionId]) && lease.memberKey === remoteA.key))).toBe(true), { timeout: 20_000 });
    expect(b.groups.leases.count(remoteA.key)).toBe(2);
    finishModelResponse();
    await vi.waitFor(() => expect(c.store.getQueueItem(queued.queueItemId).state).toBe("completed"), { timeout: 30_000 }).catch(error => {
      console.info("owner native state", c.store.listRuns({ sessionId }).map(run => [run.descriptor.id, run.descriptor.state, run.descriptor.activeAttemptId, run.descriptor.error]), c.store.listDiagnostics().map(row => [row.component, row.message]),
        c.store.listEvents({ sessionId, limit: 1000 }).map(event => event.payload.type === "error" ? [event.payload.type, event.payload.error.code] : event.payload.type === "run_state" ? [event.payload.type, event.payload.state, event.traceId, event.runId, event.operationId] : event.payload.type),
        c.store.listQueueItems({ sessionId }).map(item => [item.state, item.runId, item.attemptId]), f.calls.length); throw error;
    });
    expect(f.calls.map(call => call.node)).toEqual(["A", "A"]); expect(f.calls[1]!.body).toContain("ORIGINAL_SOURCE_BYTES");
    expect(f.calls[1]!.body).toContain("ORIGINAL_UPLOAD_C"); expect(f.calls[1]!.body).toContain("ORIGINAL_ARTIFACT_C");
    expect(f.calls.every(call => !call.body.includes(upload.storagePath) && !call.body.includes(report.storagePath))).toBe(true);
    expect(await readFile(upload.storagePath, "utf8")).toBe("ORIGINAL_UPLOAD_C");
    expect(f.calls.every(call => call.body.includes("ORIGINAL_GLOBAL_ADVICE_C") && !call.body.includes("ORIGINAL_GLOBAL_ADVICE_A") && !call.body.includes("ORIGINAL_GLOBAL_ADVICE_B"))).toBe(true);
    expect(f.calls.every(call => call.body.includes("ORIGINAL_MEMORY_INDEX_C") && !call.body.includes("ORIGINAL_MEMORY_INDEX_A") && !call.body.includes("ORIGINAL_MEMORY_INDEX_B"))).toBe(true);
    expect(f.mcpCalls).toEqual(["C"]); expect(f.calls[1]!.body).toContain("ORIGINAL_MCP_C");
    expect(await readFile(join(c.root, "workspace", "proof.txt"), "utf8")).toBe("ORIGINAL_SOURCE_BYTES");
    expect(c.groups.store.binding(sessionId)).toMatchObject({ ownerNodeId: "B", memberKey: remoteA.key });
    const actualUsage = await c.groups.taskAccountUsage(sessionId, new AbortController().signal);
    expect(actualUsage?.member).toMatchObject({ nodeId: "A", nodeName: "Computer A", quotaReadable: true });
    expect(actualUsage?.snapshot?.primaryWindow?.usedPercent).toBe(12);
    await vi.waitFor(() => expect(b.groups.usage.usage.rows({ group: key }).length).toBeGreaterThan(0), { timeout: 25_000 });
    expect(b.groups.usage.usage.rows({ group: key })[0]).toMatchObject({ nodeId: "A", partyId: "owner", turns: 1 });
    // C ran the original task. The separate artifact task was picked but never sent.
    await vi.waitFor(() => expect(b.groups.leases.count(remoteA.key)).toBe(1), { timeout: 10_000 });
    leaseTime += 30_000;
    expect(b.groups.leases.count(remoteA.key)).toBe(0);
  } finally { finishModelResponse(); await f.close(); }
});

it("routes an approved local application through the paired computer's group to the original isolated Pi member", { timeout: 90_000 }, async () => {
  const f = await fixture();
  try {
    const a = await f.node("A"), b = await f.node("B"), c = await f.node("C");
    await f.pair(b, a);
    const key = { backendId: "pi", providerId: "provider" };
    const members = ["A", "B"].map(node => providerGroupDefaultMember(b.groups.sources().find(source =>
      source.nodeId === node && source.providerId === key.providerId)!));
    b.groups.store.update(key, { strategy: "ordered", autoSwitch: false, members }, 0n);
    await f.pair(c, b);
    let revoked = false;
    const app: HostedAgentPrincipal = { id: "local-application:reviewed", deviceId: "local-application:reviewed",
      trust: "guest", localApplication: true, localApplicationController: c.connection.deviceId,
      localApplicationRetired: () => revoked, assertCurrent() { if (revoked) throw new Error("Application revoked."); } };
    const service = c.native.localApplicationOptions(() => app);
    const routes = service.host.localApplicationRoutes!(app);
    const route = routes.find(row => row.providerId === "provider" && row.group)!;
    expect(route).toMatchObject({ providerId: "provider", group: true, adapterKind: expect.any(String) });
    expect(route.models.some(row => row.key?.modelId === "model")).toBe(true);
    const input = { runId: "approved-run", nativeSessionId: "approved-original", sessionId: "application-task", start: "create" as const,
      targetId: "application-target", generation: 1, backendId: route.backendId, providerId: route.providerId, modelId: "model",
      permissionMode: "ask" as const, fastMode: false, workspace: { platform: "linux" as const, shell: "sh", isGitRepository: false },
      localApplicationRoute: route.routeId, localApplicationTools: { policy: "client-only" as const, tools: [] } };
    await service.host.begin(app, input);
    await service.host.call(app, input.runId, "ready", { kind: "state" });
    expect(f.nativeTrust).toEqual([{ node: "A", trust: "guest", guestHome: expect.any(String) }]);
    expect(a.native.slots.summary().total).toBe(1);
    expect(new HostedAgentStore(b.store).list()).toHaveLength(0);
    expect(new HostedAgentStore(c.store).list()).toHaveLength(0);
    await service.host.call(app, input.runId, "instructions", { kind: "application_instructions", instructions: "ORIGINAL_APPLICATION_DIRECTIVE" });
    const prompt = { kind: "send" as const, durableFence: false, input: { text: "APPLICATION_INSTRUCTION_CHECK", images: [],
      mentions: [], files: [], disposition: "prompt" as const } };
    await service.host.call(app, input.runId, "application-message", prompt);
    await service.host.call(app, input.runId, "application-message", prompt);
    const signal = AbortSignal.timeout(20_000);
    let after = 0, finished = false, response = "";
    while (!finished) {
      const [batch] = await service.host.poll(app, [{ runId: input.runId, after }], signal, 500);
      if (!batch) continue;
      after = batch.cursor;
      for (const { payload } of batch.frames) {
        if (payload.kind !== "event") continue;
        if (payload.event.type === "message_complete" && payload.event.role === "assistant") {
          response += payload.event.blocks.flatMap(block => block.kind === "text" ? [block.text] : []).join("");
        }
        if (payload.event.type === "done") {
          expect(payload.event.outcome).toBe("completed");
          finished = true;
        }
      }
    }
    expect(response).toContain("Executed on A");
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]?.node).toBe("A");
    expect(f.calls[0]?.body).toContain("ORIGINAL_APPLICATION_DIRECTIVE");
    revoked = true;
    await expect(service.host.call(app, input.runId, "after-revocation", { kind: "state" })).rejects.toThrow();
    await c.native.retireLocalApplication(app);
    expect(a.native.slots.summary().total).toBe(0);
    expect(new HostedAgentStore(a.store).list()).toHaveLength(0);
    expect(f.calls).toHaveLength(1);
  } finally { await f.close(); }
});

it("tries another authorized group computer after a positively rejected native capacity admission", { timeout: 90_000 }, async () => {
  const f = await fixture(); let release: (() => void) | undefined;
  try {
    const a = await f.node("A"), b = await f.node("B"), c = await f.node("C");
    a.native.settings.update({ kind: "limits", value: { perDevice: 1, total: 1 } }, a.native.settings.snapshot().revision);
    release = a.native.slots.reserve("another-owner-device").release;
    await f.pair(b, a); await f.pair(c, b);
    const key = { backendId: "pi", providerId: "provider" }, remoteA = b.groups.sources().find(source => source.nodeId === "A" && source.providerId === "provider")!, localB = b.groups.sources().find(source => source.kind === "local" && source.providerId === "provider")!;
    b.groups.store.update(key, { strategy: "ordered", autoSwitch: true, members: [providerGroupDefaultMember(remoteA), providerGroupDefaultMember(localB)] }, 0n);
    await c.sources.refresh(c.connection);
    const sourceB = c.groups.sources().find(source => source.nodeId === "B" && source.providerId === "provider")!;
    await c.host.registerTarget({ id: "capacity-target", backendId: sourceB.backendId, displayName: "Original C", workspaceRoot: join(c.root, "workspace"), managed: false, trusted: true });
    const sessionId = (await c.host.createSession({ operationId: "capacity-original-create", connection: c.connection, targetId: "capacity-target", title: "Capacity route",
      providerId: "provider", modelId: "model", permissionMode: "bypassPermissions", planMode: false, fastMode: false })).value.sessionId;
    const queued = c.host.enqueueInput({ operationId: "capacity-original-input", connection: c.connection, sessionId,
      prompt: { text: "Read original files once", images: [], files: [], mentions: [], disposition: "prompt" } }).value;
    await vi.waitFor(() => expect(c.store.getQueueItem(queued.queueItemId).state).toBe("completed"), { timeout: 30_000 });
    expect(f.calls.length).toBeGreaterThan(0); expect(f.calls.every(call => call.node === "B")).toBe(true);
    expect(a.native.slots.summary().total).toBe(1);
    expect(c.groups.taskMember(sessionId)).toMatchObject({ nodeId: "B", quotaReadable: true });
    expect(c.store.listRuns({ sessionId })).toHaveLength(1); expect(c.store.getOperation("capacity-original-input").status).toBe("completed");
    await c.host.detach(sessionId);
    expect(b.native.slots.summary().total).toBe(0); expect(a.native.slots.summary().total).toBe(1);
  } finally { release?.(); await f.close(); }
});

it("relays guest C through B to isolated A, offers one native handoff and continues C on B", { timeout: 90_000 }, async () => {
  const f = await fixture(); let live = true, bodyFailed = false;
  let phase: "setup" | "side-chat" | "side-chat-resume" | "side-chat-follow-up" | "fork" | "clone" | "clone-follow-up" | "grant-retirement" | "completed" = "setup";
  try {
    const a = await f.node("A"), b = await f.node("B"); await f.pair(b, a);
    const key = { backendId: "pi", providerId: "provider" }, memberA = providerGroupDefaultMember(b.groups.sources().find(source => source.nodeId === "A" && source.providerId === "provider")!), localB = providerGroupDefaultMember(b.groups.sources().find(source => source.kind === "local" && source.providerId === "provider")!);
    b.groups.store.update(key, { strategy: "ordered", autoSwitch: true, members: [memberA, localB] }, 0n);
    const recipient = { shareId: "share-B", memberId: "member-C", generation: 1, name: "Person C", avatarUrl: null };
    const principal: HostedAgentPrincipal = { id: "approved-C", deviceId: "device-C", trust: "guest", assertCurrent: () => { if (!live) throw new Error("Grant was withdrawn."); },
      providerGrant: { ...key, modelIds: ["model"], cleanupKey: "a".repeat(64), recipient,
        cleanupOwner: { shareId: recipient.shareId, memberId: recipient.memberId, incarnation: 1, cleanupKey: "a".repeat(64) },
        assertCurrent: () => { if (!live) throw new Error("Grant was withdrawn."); } } };
    const client = new HostedAgentConnectClient(createClient(contract.HostedAgentService, createRouterTransport(router => router.service(contract.HostedAgentService,
      createHostedAgentConnectService({ ...b.native.connectOptions(), authenticate: () => principal })))), principal.assertCurrent);
    const identity: ProviderSharingReceivedIdentity = { joinId: "join-C", shareId: recipient.shareId, memberId: recipient.memberId, generation: 1, hostServerId: "B", nativeBackendId: "pi", providerId: "provider" };
    const sharing: ProviderSharingDirectoryPort = { localSourceDeviceId: "C", listReceived: () => [{ ...identity, backendId: providerSharingBackendId(identity.joinId, "pi"), displayName: "Provider", ownerName: "Computer B", models: [], state: "active", sourceNodeId: "B" }],
      subscribe: () => () => {}, assertReceived: principal.assertCurrent, canRelayToRecipient: () => { throw new Error("C may not reshare."); }, syncReshares: async () => {},
      captureNative: () => ({ client, assertCurrent: principal.assertCurrent, close: run => b.native.endpoint.closeProviderGrant("a".repeat(64), run) }) };
    const c = await f.node("C", sharing); await c.sources.refreshShared(new AbortController().signal);
    const sourceId = providerSharingBackendId(identity.joinId, "pi"); await c.host.registerTarget({ id: "shared-target", backendId: sourceId, displayName: "Original C", workspaceRoot: join(c.root, "workspace"), managed: false, trusted: true });
    expect(c.store.getBackend(sourceId).descriptor.capabilities.get("provider.account_usage")).toMatchObject({ supported: false });
    expect(c.host.currentAdapter(sourceId)).not.toHaveProperty("readAccountUsage", expect.any(Function));
    const shared = c.groups.sources().find(source => source.kind === "share" && source.backendId === sourceId && source.providerId === key.providerId)!;
    const sharedStatus = await c.groups.directory.read(providerGroupDefaultMember(shared), { agentKind: shared.agentKind, modelId: "model", ownTask: true }, new AbortController().signal);
    expect(sharedStatus.available).toBe(true);
    expect(sharedStatus.quota).toEqual({ limited: false });
    expect(c.groups.router.quotaWithLoad(sharedStatus).fiveHourLeft).toBeUndefined();
    const sessionId = (await c.host.createSession({ operationId: "guest-create", connection: c.connection, targetId: "shared-target", title: "Original guest C", providerId: "provider", modelId: "model", permissionMode: "bypassPermissions", planMode: false, fastMode: false })).value.sessionId;
    const original = c.store.getSession(sessionId).descriptor.binding;
    expect(await c.groups.taskAccountUsage(sessionId, new AbortController().signal)).toBeUndefined();
    const resource = (await c.host.getResources(sessionId)).find(resource => resource.id === "original-advice-C")!;
    const upload = await c.artifacts.ingestBytes(Buffer.from("GUEST_ORIGINAL_UPLOAD_C"), { fileName: "upload.txt", mimeType: "text/plain" });
    const origin = (await c.host.createSession({ operationId: "guest-artifact-origin", connection: c.connection, targetId: "shared-target", title: "Artifact origin", providerId: "provider", modelId: "model",
      permissionMode: "bypassPermissions", planMode: false, fastMode: false })).value.sessionId;
    const report = await c.artifacts.ingestBytes(Buffer.from("GUEST_ORIGINAL_ARTIFACT_C"), { fileName: "report.txt", mimeType: "text/plain", expiresAt: Date.now() + 60_000 });
    c.store.transaction(() => c.store.adoptSessionArtifact({ blob: c.store.getArtifact(report.id).blob, sessionId: origin }));
    f.fail(true); const queued = c.host.enqueueInput({ operationId: "guest-original", connection: c.connection, sessionId, prompt: { text: "Read original files once", images: [], files: [{ blob: c.store.getArtifact(upload.id).blob }],
      mentions: [{ kind: "workspace_file", workspaceId: "shared-target", reference: "proof.txt", label: "Original guest proof" },
        { kind: "artifact", reference: report.id, sourceSessionId: origin, label: "Guest original report" },
        { kind: "resource", reference: resource.id, label: resource.name, discoveredRevision: resource.revision!, resourceVersion: resource.resourceVersion!.toString(), runtimeGeneration: resource.runtimeGeneration! }], disposition: "prompt" } }).value;
    await vi.waitFor(() => {
      const runs = c.store.listRuns({ sessionId });
      expect(runs.some(run => run.descriptor.state === "completed") || runs.length > 1 && runs.every(run => ["failed", "aborted", "completed"].includes(run.descriptor.state))).toBe(true);
    }, { timeout: 45_000 }).then(() => expect(c.store.listRuns({ sessionId }).some(run => run.descriptor.state === "completed")).toBe(true)).catch(error => {
      console.info("guest native state", c.store.listRuns({ sessionId }).map(run => [run.descriptor.state, run.descriptor.error?.code, run.descriptor.error?.message]), c.store.listDiagnostics().map(row => [row.component, row.message]),
        c.store.listEvents({ sessionId, limit: 1000 }).map(event => event.payload.type === "error" ? [event.payload.type, event.payload.error.code] : event.payload.type), f.calls.length); throw error;
    });
    expect(f.calls.map(call => call.node)).toEqual(["A", "B", "B"]); expect(f.calls[2]!.body).toContain("ORIGINAL_SOURCE_BYTES");
    expect(f.calls[2]!.body).toContain("GUEST_ORIGINAL_UPLOAD_C"); expect(f.calls[2]!.body).toContain("GUEST_ORIGINAL_ARTIFACT_C");
    expect(f.calls.every(call => !call.body.includes(upload.storagePath) && !call.body.includes(report.storagePath))).toBe(true);
    expect(f.calls.every(call => call.body.includes("ORIGINAL_GLOBAL_ADVICE_C") && !call.body.includes("ORIGINAL_GLOBAL_ADVICE_A") && !call.body.includes("ORIGINAL_GLOBAL_ADVICE_B"))).toBe(true);
    expect(f.calls.every(call => call.body.includes("ORIGINAL_MEMORY_INDEX_C") && !call.body.includes("ORIGINAL_MEMORY_INDEX_A") && !call.body.includes("ORIGINAL_MEMORY_INDEX_B"))).toBe(true);
    expect(f.mcpCalls).toEqual(["C"]); expect(f.calls[2]!.body).toContain("ORIGINAL_MCP_C");
    expect(c.store.getSession(sessionId).descriptor.binding.nativeSessionId).not.toBe(original.nativeSessionId);
    expect(c.store.listEvents({ sessionId }).filter(event => event.payload.type === "runtime_handoff")).toHaveLength(1);
    expect(c.store.listEvents({ sessionId }).filter(event => event.payload.type === "error" && event.payload.terminal)).toEqual([]);
    expect(c.store.getOperation("guest-original").status).toBe("completed");
    expect(c.store.listRuns({ sessionId })).toHaveLength(2);
    expect(c.store.listRuns({ sessionId }).find(run => run.descriptor.state === "completed")?.descriptor.parentRunId).toBe(queued.runId);
    expect(c.store.findSetting("session", sessionId, `provider.group-error:${queued.runId}`)).toBeUndefined();
    expect(f.nativeTrust.filter(entry => entry.node === "A" || entry.node === "B").every(entry => entry.trust === "guest" && entry.guestHome)).toBe(true);
    expect(b.groups.usage.usage.rows({ group: key }).some(row => row.partyId === "member-C" && row.nodeId === "B")).toBe(true);
    phase = "side-chat";
    const callsBeforeSideChat = f.calls.length;
    const sideChatId = (await c.host.openSideChat({ operationId: "guest-native-side-chat", sourceSessionId: sessionId, connection: c.connection,
      title: "Read-only completed context", expectedGeneration: c.store.getSession(sessionId).descriptor.binding.generation })).value.sessionId;
    const sideChat = c.store.getSession(sideChatId).descriptor;
    expect(sideChat.derivationOrigin).toMatchObject({ sideChat: true, kind: "fork", sourceSessionId: sessionId });
    expect(sideChat.worktree).toBeUndefined(); expect(sideChat.permissionMode).toBe("ask"); expect(f.calls).toHaveLength(callsBeforeSideChat);
    const sideChatNative = new HostedAgentStore(b.store).list().find(record => record.owner.sessionId === sideChatId)!;
    expect(sideChatNative.derivation).toMatchObject({ completedSnapshot: { kind: "completed_assistant" }, adopted: true });
    phase = "side-chat-resume";
    await c.host.resume(sideChatId); await c.host.detach(sideChatId); await c.host.resume(sideChatId);
    phase = "side-chat-follow-up";
    const aside = c.host.enqueueInput({ operationId: "guest-side-chat-follow-up", connection: c.connection, sessionId: sideChatId,
      prompt: { text: "Explain the prior completed answer in this side chat only", images: [], files: [], mentions: [], disposition: "prompt" } }).value;
    await vi.waitFor(() => expect(c.store.getQueueItem(aside.queueItemId).state).toBe("completed"), { timeout: 30_000 });
    expect(f.calls.slice(callsBeforeSideChat).every(call => call.node === "B")).toBe(true);
    phase = "fork";
    // The handoff retained C's original input. Fork a user entry actually
    // written to the current Pi history on B.
    const forkTurn = c.host.enqueueInput({ operationId: "guest-fork-source", connection: c.connection, sessionId,
      prompt: { text: "A user turn on the active native source", images: [], files: [], mentions: [], disposition: "prompt" } }).value;
    await vi.waitFor(() => expect(c.store.getQueueItem(forkTurn.queueItemId).state).toBe("completed"), { timeout: 30_000 });
    const selected = c.store.findVisibleSessionMessageOrigin({ sessionId, role: "user", includeRetainedContext: false });
    const event = selected && c.store.findEvent(selected.eventId);
    if (!selected || event?.payload.type !== "message_complete" || !event.payload.nativeHistory?.identity?.entryId) throw new Error("Missing guest Pi user entry.");
    const callsBeforeFork = f.calls.length;
    const forkId = (await c.host.deriveSession({ operationId: "guest-native-fork", sourceSessionId: sessionId, connection: c.connection,
      title: "Native guest fork", kind: "fork", entryId: event.payload.nativeHistory.identity.entryId, sourceMessage: selected })).value.sessionId;
    expect(c.store.getSession(forkId).descriptor.derivationOrigin).toEqual({ kind: "fork", sourceSessionId: sessionId,
      sourceMessageId: selected.messageId, sourceEventId: selected.eventId });
    expect(new HostedAgentStore(b.store).list().find(record => record.owner.sessionId === forkId)?.derivation)
      .toMatchObject({ kind: "fork", adopted: true, state: "settled" });
    expect(f.calls).toHaveLength(callsBeforeFork);
    phase = "clone";
    const callsBeforeClone = f.calls.length;
    const childId = (await c.host.deriveSession({ operationId: "guest-native-clone", sourceSessionId: sessionId, connection: c.connection,
      title: "Native guest history clone", kind: "clone" })).value.sessionId;
    expect(f.calls.length).toBe(callsBeforeClone);
    const child = c.store.getSession(childId).descriptor;
    expect(child.binding.nativeSessionId).not.toBe(c.store.getSession(sessionId).descriptor.binding.nativeSessionId);
    const nativeChildren = new HostedAgentStore(b.store).list().filter(record => record.owner.sessionId === childId);
    expect(nativeChildren).toHaveLength(1); expect(nativeChildren[0]!.derivation).toMatchObject({ kind: "clone", state: "settled", adopted: true });
    expect(nativeChildren[0]!.storageKey).toBe(nativeChildren[0]!.derivation!.sourceKey);
    phase = "clone-follow-up";
    const continued = c.host.enqueueInput({ operationId: "guest-clone-continue", connection: c.connection, sessionId: childId,
      prompt: { text: "Continue the cloned native history", images: [], files: [], mentions: [], disposition: "prompt" } }).value;
    await vi.waitFor(() => expect(c.store.getQueueItem(continued.queueItemId).state).toBe("completed"), { timeout: 30_000 });
    expect(f.calls.slice(callsBeforeClone).every(call => call.node === "B")).toBe(true);
    expect(f.calls.at(-1)!.body).toContain("Read original files once");
    expect(f.calls.at(-1)!.body).not.toContain("Explain the prior completed answer in this side chat only");
    phase = "grant-retirement";
    live = false; await b.native.endpoint.sweep(); expect(a.native.slots.summary().total).toBe(0); expect(b.native.slots.summary().total).toBe(0);
    phase = "completed";
  } catch (error) { bodyFailed = true; throw error; }
  finally {
    try { await f.close(); } catch (error) {
      console.info("native source cleanup failure", { phase, bodyFailed, grantRetired: !live, cleanupFailed: true });
      // Preserve the already-failing scenario instead of replacing its cause
      // with cleanup. A successful scenario still fails on unconfirmed closure.
      if (!bodyFailed) throw error;
    }
  }
});
