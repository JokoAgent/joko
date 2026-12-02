import { mkdtemp, readdir, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fromBinary } from "@bufbuild/protobuf";
import * as contract from "@joko/contracts";
import { subscriptionFingerprint, subscriptionPrincipal, type BackendDescriptor, type BackendProviderDescriptor, type ProviderModel } from "@joko/core";
import { createInProcessDevicePeerHarness, NodeDevicePeerAgentExecutor } from "@joko/device-peer";
import { OperationalStore, type ConnectionRecord } from "@joko/store";
import { CODEX_LIKE_PROFILE, FakeBackendAdapter } from "@joko/testkit";
import { expect, it } from "vitest";
import { OperationalArtifactRepository } from "./artifact-repository.js";
import { ArtifactStore } from "./artifact-store.js";
import { BackendInstanceRegistry } from "./backend-instance-registry.js";
import { ConnectionManager } from "./connection-manager.js";
import { DevicePeerOwner } from "./device-peer-owner.js";
import { createHostedAgentPeerPort } from "./hosted-agent-peer-port.js";
import { HostedAgentRuntime } from "./hosted-agent-runtime.js";
import { HostedAgentSources } from "./hosted-agent-sources.js";
import { modelSourceCatalogModels, projectModelSource } from "./model-source-catalog.js";
import { toProtoModelDescriptor } from "./proto-mapper.js";
import { SessionHost } from "./session-host.js";

const provider: BackendProviderDescriptor = { providerId: "openai", displayName: "OpenAI", api: "openai-responses",
  accessKind: "subscription", authenticationState: "authenticated", loginMethods: [], supportsLogin: false,
  supportsLogout: true, supportsRefresh: true, supportsModelRefresh: false };
const audience = "original-project-server";
const principal = subscriptionPrincipal("verified-fixture-member", "verified-fixture-workspace")!;

function models(extraEffort: boolean): ProviderModel[] {
  const first: ProviderModel = { providerId: provider.providerId, modelId: "same", displayName: "Same", api: provider.api,
    contextWindow: 32_768, maxOutputTokens: 1_024, supportsImages: false, thinkingLevels: ["low"], cost: {} };
  return [first, { ...first, modelId: "reasoning", displayName: "Reasoning", thinkingLevels: extraEffort ? ["low", "high"] : ["low"] }];
}

class FixtureSubscriptionAdapter extends FakeBackendAdapter {
  constructor(localModels: ProviderModel[], readonly account: { revision: number; authenticated: boolean }) {
    super({ ...CODEX_LIKE_PROFILE, id: "codex", models: localModels });
  }
  override async describe(): Promise<BackendDescriptor> {
    return { ...await super.describe(), adapterKind: "codex", authenticationState: "authenticated", providers: [provider] };
  }
  async captureSubscriptionFingerprint(providerId: string, requestedAudience: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (!this.account.authenticated || providerId !== provider.providerId) return undefined;
    const revision = this.account.revision;
    return { fingerprint: subscriptionFingerprint(requestedAudience, "openai-chatgpt", principal), assertCurrent: () => {
      if (!this.account.authenticated || this.account.revision !== revision) throw new Error("Fixture credential changed.");
    } };
  }
}

function factory(adapter: FixtureSubscriptionAdapter) {
  return { instanceId: adapter.id, adapterKind: "codex", displayName: "Codex", create: () => adapter };
}

async function openProjectNode(root: string, account: FixtureSubscriptionAdapter["account"], offeredModels = models(false)) {
  const store = new OperationalStore(join(root, "project.sqlite")), registry = new BackendInstanceRegistry(store);
  await registry.provision([factory(new FixtureSubscriptionAdapter(offeredModels, account))]);
  const peers = new DevicePeerOwner({ store });
  const artifacts = new ArtifactStore({ rootDirectory: join(root, "artifacts"), repository: new OperationalArtifactRepository(store), ingestRoots: [root] });
  const host = new SessionHost(store, artifacts, registry.availableAdapters(), {
    backendDescriptors: registry.descriptors(), backendDescriptorsAlreadyPublished: true });
  const sources = new HostedAgentSources({ store, registry, host, peers, sourceDeviceId: audience, temporaryRoot: join(root, "incoming"),
    readPolicy: () => ({ revision: "policy", permissionMode: "ask", planMode: false, approvedRoots: [], confirmCredentials: true }),
    readBlob: async () => { throw new Error("No artifacts in catalog discovery."); } });
  await sources.initialize(); await host.initialize();
  return { store, sources, peers, host, close: async () => {
    await host.dispose(); await sources.close(); await peers.shutdown(); await registry.dispose(); store.close();
  } };
}

async function openModelNode(root: string, name: string, offeredModels: ProviderModel[]) {
  const modelStore = new OperationalStore(join(root, `${name}.sqlite`)), nativeRegistry = new BackendInstanceRegistry(modelStore);
  const nativeAdapter = new FixtureSubscriptionAdapter(offeredModels, { revision: 1, authenticated: true });
  await nativeRegistry.provision([factory(nativeAdapter)]);
  const runtime = new HostedAgentRuntime({ store: modelStore, nodeId: name, root: join(root, `${name}-native`), artifactCapacityBytes: 1024,
    connections: new ConnectionManager(modelStore),
    captureSubscriptionFingerprint: async (id, providerId, destination, signal) =>
      nativeRegistry.adapter(id)?.captureSubscriptionFingerprint?.(providerId, destination, signal),
    factories: [{ backendId: nativeAdapter.id, providerIds: () => [provider.providerId], subscriptionProviderIds: () => [provider.providerId],
      describe: () => nativeRegistry.get(nativeAdapter.id).descriptor, models: () => nativeRegistry.get(nativeAdapter.id).descriptor.models,
      create: () => { throw new Error("Catalog discovery must not start a native session."); } }] });
  const settings = runtime.settings.update({ kind: "remote_control", enabled: true }, 0n);
  runtime.settings.update({ kind: "provider", backendId: nativeAdapter.id, providerId: provider.providerId, enabled: true }, settings.revision);
  const exchanged: string[] = [];
  const connect = (project: Awaited<ReturnType<typeof openProjectNode>>, controller: ConnectionRecord, target: ConnectionRecord) => {
    const peer = createHostedAgentPeerPort(runtime, audience);
    const executor = new NodeDevicePeerAgentExecutor({ recentDirectoriesPath: join(root, `${name}-recent.json`), nativeAgents: { ...peer,
      invoke: async (method, bytes, signal, authority) => {
        expect(authority.controllerDeviceId).toBe(controller.deviceId);
        expect(method).toBe(contract.HostedAgentPeerMethod.GET_CATALOG);
        const response = await peer.invoke(method, bytes, signal, authority);
        const catalog = fromBinary(contract.GetHostedAgentCatalogResponseSchema, response);
        exchanged.push(catalog.backends[0]!.providers[0]!.subscriptionFingerprint);
        return response;
      } } });
    const harness = createInProcessDevicePeerHarness({ targetDeviceId: target.deviceId, capabilities: ["native_agents"], agent: {
      handle: async (frame, signal) => {
        let value: contract.DevicePeerAgentResult["payload"] | undefined;
        await executor.execute(frame.payload as contract.DevicePeerCommand, signal, async result => {
          if (result.phase === contract.DevicePeerResponsePhase.COMPLETED) value = result.payload;
        });
        return { outcome: "completed", value };
      }, retire: () => executor.retire() } });
    project.peers.registerRoute(target, harness.transport);
    return executor;
  };
  return { nativeAdapter, exchanged, connect, close: async () => { await runtime.close(); await nativeRegistry.dispose(); modelStore.close(); } };
}

function ownedConnection(store: OperationalStore, deviceId: string) {
  return store.createConnection({ id: `${deviceId}-connection`, deviceId, device: {
    defaultName: deviceId, kind: "service", platform: process.platform }, name: deviceId, authKeyDigest: `${deviceId}-digest` });
}

it("folds only equivalent owned subscriptions over a real paired catalog and drops proofs on account change, revocation and restart", async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "joko-paired-subscription-"));
  const localAccount = { revision: 1, authenticated: true };
  let project = await openProjectNode(root, localAccount);
  const controller = ownedConnection(project.store, "controller"), target = ownedConnection(project.store, "model-node");
  project.store.setDeviceRemoteControlEnabled(target.deviceId, true);
  const modelNode = await openModelNode(root, "model", models(true));
  const { nativeAdapter, exchanged } = modelNode;
  let native = modelNode.connect(project, controller, target);
  try {
    await project.sources.refresh(controller);
    const fingerprint = subscriptionFingerprint(audience, "openai-chatgpt", principal);
    expect(exchanged).toEqual([fingerprint]);
    const hosted = project.store.listBackends().find(row => project.sources.source(row.descriptor.id))!.descriptor.id;
    const coverage = (modelId: string) => project.sources.subscriptionModelCoverage(hosted, provider.providerId, modelId);
    const duplicate = (modelId: string) => coverage(modelId)?.duplicateSubscriptionSource;
    const localModel = { backendId: nativeAdapter.id, providerId: provider.providerId, modelId: "same" };
    expect(project.host.currentAdapter(hosted)?.id).toBe(hosted);
    expect(project.sources.subscriptionSourceKey(hosted, provider.providerId)).toBe(fingerprint);
    expect(duplicate("same")).toEqual(localModel);
    expect(coverage("same")?.coveredSubscriptionSource).toEqual(localModel);
    expect(duplicate("reasoning")).toBeUndefined();
    expect(coverage("reasoning")?.coveredSubscriptionSource).toEqual({ ...localModel, modelId: "reasoning" });
    expect(project.sources.modelAvailable(hosted, provider.providerId, "reasoning")).toBe(true);
    expect(project.sources.groupCatalog().find(row => row.backendId === hosted)?.catalog.providers[0]?.subscriptionFingerprint).toBe("");
    const databases = (await readdir(root)).filter(name => /^(?:project|model)\.sqlite(?:-(?:wal|shm))?$/u.test(name));
    expect(databases).toContain("project.sqlite"); expect(databases).toContain("model.sqlite");
    for (const name of databases) expect((await readFile(join(root, name))).includes(Buffer.from(fingerprint)), name).toBe(false);

    localAccount.revision++; localAccount.authenticated = false;
    expect(project.sources.subscriptionSourceKey(nativeAdapter.id, provider.providerId)).toBeUndefined();
    expect(duplicate("same")).toBeUndefined();
    expect(project.sources.modelAvailable(hosted, provider.providerId, "same")).toBe(true);
    localAccount.authenticated = true; await project.sources.refresh(controller);
    expect(duplicate("same")).toEqual(localModel);

    await project.close(); await native.retire();
    project = await openProjectNode(root, localAccount);
    expect(project.host.currentAdapter(hosted)?.id).toBe(hosted);
    expect(project.store.getBackend(hosted).descriptor.health).toBe("unavailable");
    expect(project.sources.subscriptionSourceKey(hosted, provider.providerId)).toBeUndefined();
    expect(project.sources.subscriptionSourceKey(nativeAdapter.id, provider.providerId)).toBeUndefined();
    expect(duplicate("same")).toBeUndefined();
    native = modelNode.connect(project, controller, target); await project.sources.refresh(controller);
    expect(duplicate("same")).toEqual(localModel);
    expect(exchanged.at(-1)).toBe(fingerprint);

    project.store.setDeviceControlRelation({ controllerDeviceId: controller.deviceId, targetDeviceId: target.deviceId, inboundAllowed: false });
    expect(project.sources.subscriptionSourceKey(hosted, provider.providerId)).toBeUndefined();
    expect(duplicate("same")).toBeUndefined();
    const exchangedBeforeRevocation = exchanged.length;
    await project.sources.refresh(controller);
    expect(exchanged).toHaveLength(exchangedBeforeRevocation);
    expect(project.sources.modelAvailable(hosted, provider.providerId, "same")).toBe(false);
  } finally {
    await project.close(); await native.retire(); await modelNode.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("folds two richer owned computers against each other while preserving the original machine and distinct effort choices", async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "joko-three-subscriptions-"));
  const offers = (remote: boolean, distinctEffort: ProviderModel["thinkingLevels"]) => {
    const catalog = models(remote);
    return [...catalog, { ...catalog[1]!, modelId: "different-efforts", displayName: "Different efforts", thinkingLevels: distinctEffort }];
  };
  const project = await openProjectNode(root, { revision: 1, authenticated: true }, offers(false, ["low"]));
  const controller = ownedConnection(project.store, "controller");
  const computers = [
    { target: ownedConnection(project.store, "remote-high"), node: await openModelNode(root, "first", offers(true, ["low", "high"])) },
    { target: ownedConnection(project.store, "remote-medium"), node: await openModelNode(root, "second", offers(true, ["low", "medium"])) }
  ];
  const agents = computers.map(({ target, node }) => {
    project.store.setDeviceRemoteControlEnabled(target.deviceId, true);
    return node.connect(project, controller, target);
  });
  try {
    await project.sources.refresh(controller);
    const fingerprint = subscriptionFingerprint(audience, "openai-chatgpt", principal);
    for (const { node } of computers) expect(node.exchanged).toEqual([fingerprint]);
    const dependencies = { store: project.store, hostedAgentSources: project.sources };
    const offered = (modelId: string) => project.store.listBackends().flatMap(({ descriptor }) =>
      modelSourceCatalogModels(dependencies, descriptor).filter(model => model.modelId === modelId).flatMap(model => {
        const row = projectModelSource(dependencies, toProtoModelDescriptor(descriptor.id, model));
        return row.available ? [{ ...row, modelId, providerId: model.providerId }] : [];
      }));
    const routes = offered("reasoning"), native = routes.find(row => row.source?.kind === contract.ModelSourceKind.LOCAL)!;
    const remote = routes.filter(row => row.source?.kind === contract.ModelSourceKind.DEVICE);
    expect(routes).toHaveLength(3); expect(native.effortLevels.map(level => level.effortId)).toEqual(["low"]);
    expect(remote.map(row => project.sources.source(row.backendId)?.targetDeviceId).sort()).toEqual(computers.map(row => row.target.deviceId).sort());
    for (const model of remote) expect(model.effortLevels.map(level => level.effortId)).toEqual(["low", "high"]);
    const ordinary = contract.foldDuplicateSubscriptionModels(routes);
    expect(ordinary).toHaveLength(2); expect(ordinary).toContain(native);
    const hidden = remote.find(row => !ordinary.includes(row))!;
    expect(contract.foldDuplicateSubscriptionModels(routes, hidden)).toEqual([hidden]);
    for (const row of remote) expect(contract.foldDuplicateSubscriptionModels([row])).toEqual([row]);

    const distinct = offered("different-efforts");
    const differentRemote = distinct.filter(row => row.source?.kind === contract.ModelSourceKind.DEVICE);
    expect(distinct).toHaveLength(3); expect(differentRemote).toHaveLength(2);
    expect(contract.foldDuplicateSubscriptionModels(distinct)).toEqual(distinct);
    for (const current of differentRemote) expect(contract.foldDuplicateSubscriptionModels(distinct, current)).toEqual(differentRemote);
  } finally {
    await project.close();
    for (const agent of agents) await agent.retire();
    for (const { node } of computers) await node.close();
    await rm(root, { recursive: true, force: true });
  }
});
