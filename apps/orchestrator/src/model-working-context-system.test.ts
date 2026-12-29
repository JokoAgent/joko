import { join } from "node:path";
import { tmpdir } from "node:os";
import { createClient, Code } from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-node";
import * as contract from "@joko/contracts";
import { OperationalStore } from "@joko/store";
import { FakeBackendAdapter, PI_LIKE_PROFILE } from "@joko/testkit";
import { describe, expect, it, vi } from "vitest";
import { mkdtemp } from "./test-paths.js";
import { CredentialManager, ProviderCatalogManager } from "./credential-manager.js";
import { CredentialVault } from "./credential-vault.js";
import { ConnectionManager } from "./connection-manager.js";
import { SessionHost } from "./session-host.js";
import { ArtifactStore } from "./artifact-store.js";
import { OperationalArtifactRepository } from "./artifact-repository.js";
import { composeModelWorkingContext } from "./model-working-context-system.js";
import type { ModelWorkingContextCoordinator } from "./model-working-context.js";
import { SessionContextBudgetCoordinator } from "./session-context-budget.js";
import { createPublicServer } from "./server.js";
import type { OrchestratorApplication } from "./application.js";

const targets = ["route-a", "route-b", "route-c"].map((backendId, index) => ({
  backendId, providerId: "native-provider", modelId: `model-${index}`
}));
const secondPiModel = { ...targets[0]!, modelId: "compaction-other-model" };
const capacities = [32_000, 64_000, 128_000];

async function openNode(root: string, generation: number, sharedCompaction = false) {
  const store = new OperationalStore(join(root, "node.db"));
  const credentials = new CredentialManager({ vault: await CredentialVault.open(join(root, "vault.key")), storagePath: join(root, "credentials.json") });
  await credentials.initialize();
  let contexts: ModelWorkingContextCoordinator | undefined, budgets: SessionContextBudgetCoordinator | undefined;
  const providers = new ProviderCatalogManager({ store, credentials, nativeBackendId: targets[0]!.backendId,
    clearModelCompaction: providerId => contexts?.clearProviderCompaction(providerId) });
  providers.initialize();
  const adapters = targets.map((target, index) => new FakeBackendAdapter({
    ...PI_LIKE_PROFILE, id: target.backendId,
    capabilities: [...PI_LIKE_PROFILE.capabilities, { key: "model.working_context", supported: true }],
    models: [target, ...(index === 0 ? [secondPiModel] : [])].map(model => ({
      ...PI_LIKE_PROFILE.models[0]!, providerId: model.providerId, modelId: model.modelId, contextWindow: capacities[index]!,
      ...(sharedCompaction && model !== secondPiModel ? { logicalId: "supplier-original" } : {})
    }))
  }));
  for (const adapter of adapters) {
    if (!store.listBackends().some(item => item.descriptor.id === adapter.id)) store.upsertBackend(await adapter.describe());
  }
  const artifacts = new ArtifactStore({ rootDirectory: join(root, "artifacts"), repository: new OperationalArtifactRepository(store), ingestRoots: [root] });
  await artifacts.initialize();
  const host = new SessionHost(store, artifacts, adapters, { resolveModelWorkingContext: target => target.sessionId && budgets ? budgets.resolve(target.sessionId, target) : contexts?.resolve(target),
    resolveModelAutoCompactionThreshold: target => contexts?.configuredAutoCompactionThreshold(target) }); await host.initialize();
  let active = true;
  contexts = composeModelWorkingContext({ store, providers, sessionHost: host,
    currentOwner: () => active ? { ownerId: "node-context-owner", generation } : undefined,
    defaultAutoCompactionThreshold: backendId => sharedCompaction ? (backendId === targets[0]!.backendId ? 75 : 90) : backendId === targets[0]!.backendId ? 90 : undefined });
  budgets = new SessionContextBudgetCoordinator(store, contexts, (sessionId, target, check) => host.refreshModelWorkingContexts([target], check, undefined, sessionId), () => false);
  const connections = new ConnectionManager(store), challenge = connections.issuePairing("Model settings observer");
  const paired = connections.completePairing({ challengeId: challenge.id, code: challenge.code, connectionName: "Model settings observer" });
  const server = await createPublicServer({
    config: { publicOrigin: "http://127.0.0.1", allowInsecureLoopback: true, allowInsecureLan: false,
      corsOrigins: [], webDirectory: join(root, "no-web"), dataDirectory: root },
    store, connections, providers, sessionHost: host, artifacts: {}, blobTransfers: {}, artifactRepository: {},
    workspaces: {}, workspaceChanges: {}, scheduler: {}, adapters, browserActivity: [], modelWorkingContext: contexts, sessionContextBudget: budgets
  } as unknown as OrchestratorApplication);
  server.log.level = "silent";
  const baseUrl = await server.listen({ host: "127.0.0.1", port: 0 });
  const transport = createConnectTransport({ baseUrl, httpVersion: "1.1",
    interceptors: [next => request => { request.header.set("authorization", `Bearer ${paired.authKey}`); return next(request); }] });
  const client = createClient(contract.BackendService, transport), operations = createClient(contract.OperationService, transport);
  const events = createClient(contract.EventService, transport);
  return { store, contexts, providers, budgets, host, adapters, paired, operations, client, events, baseUrl, async close() { active = false; await server.close(); await host.dispose(); store.close(); } };
}

describe("node model working-context composition", () => {
  it("keeps a received model's effective window inside its grant without changing the same local Provider", async () => {
    const node = await openNode(await mkdtemp(join(tmpdir(), "joko-received-window-")), 1);
    try {
      const local = targets[0]!, target = { ...local, backendId: "received-provider" };
      const backend = node.store.getBackend(local.backendId).descriptor;
      node.store.upsertBackend({ ...backend, id: target.backendId, adapterKind: "hosted",
        models: [{ ...backend.models[0]!, contextWindow: 32_000, contextWindowMax: 64_000 }] });
      const current = (await node.client.getModelWorkingContext({ target })).context!;
      const saved = await node.client.setModelWorkingContext({ operationId: "received-budget", target, contextWindowTokens: 256_000n,
        expectedRevision: current.revision, expectedSourceRevision: current.sourceRevision });
      expect(saved.context).toMatchObject({ limitTokens: 256_000n, effectiveContextWindowTokens: 64_000n });
      expect(node.contexts.resolve(target)).toBe(64_000);
      expect(node.contexts.resolve(local)).toBe(32_000);
      expect(node.contexts.configuredLimit(local)).toBeUndefined();
    } finally { await node.close(); }
  });
  it("deletes the supplier compaction policy with the Provider operation and rolls both back on a failed commit", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-compaction-delete-"));
    let node = await openNode(root, 1, true);
    const target = targets[0]!, other = targets[2]!;
    const saveProvider = () => node.providers.upsert({ backendId: target.backendId, credentialOrigin: "",
      provider: { id: target.providerId, baseUrl: "http://127.0.0.1:12345/v1", api: "openai-completions",
        keyless: true, models: [{ id: target.modelId, name: "Original model" }] }, displayName: "Original Provider", kind: "local_keyless",
      credentialBindings: {}, enabled: true, supportsLogin: false, supportsLogout: false, supportsRefresh: false });
    const remove = (operationId: string) => node.operations.submitOperation({ operationId, connectionId: node.paired.connection.id,
      mutation: { payload: { case: "deleteProvider", value: { providerId: target.providerId } } } });
    const read = async () => (await node.client.getModelWorkingContext({ target: other })).context!;
    try {
      await saveProvider();
      node.store.setSetting("service", "node-context-owner", "settings.model_working_context", { format: 1,
        entries: [{ target, overrideTokens: 25_000, autoCompactionThresholdPercent: 72, lastEditId: "old-installed" }] });
      const current = await read();
      await node.client.setModelWorkingContext({ operationId: "customize-supplier", target: other, expectedRevision: current.revision,
        expectedSourceRevision: current.sourceRevision, autoCompactionThresholdChange: { case: "autoCompactionThresholdPercent", value: 83 } });
      const clear = node.contexts.clearProviderCompaction.bind(node.contexts);
      vi.spyOn(node.contexts, "clearProviderCompaction").mockImplementationOnce(id => { clear(id); throw new Error("Injected catalog commit failure"); });
      let respond!: (directory: Response) => void;
      const request = vi.fn(() => new Promise<Response>(resolve => { respond = resolve; }));
      const discovery = node.providers.discoverProviderModels(target.backendId, target.providerId, request);
      await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
      expect((await remove("failed-delete")).operation?.state).toBe(contract.OperationState.FAILED);
      expect(node.providers.listConfigurations().some(item => item.providerId === target.providerId)).toBe(true);
      expect((await read()).autoCompactionThresholdPercent).toBe(83);
      respond(Response.json({ data: [{ id: target.modelId }, { id: "discovered-after-rollback" }] }));
      expect((await discovery).addedModelIds).toContain("discovered-after-rollback");
    } finally { await node.close(); }
    node = await openNode(root, 2, true);
    try {
      expect(node.providers.listConfigurations().some(item => item.providerId === target.providerId)).toBe(true);
      expect((await read()).autoCompactionThresholdPercent).toBe(83);
      expect((await remove("committed-delete")).operation?.state).toBe(contract.OperationState.SUCCEEDED);
      expect(node.providers.listConfigurations().some(item => item.providerId === target.providerId)).toBe(false);
      await saveProvider();
      expect((await read()).autoCompactionThresholdPercent).toBeUndefined();
      expect((await node.client.getModelWorkingContext({ target })).context?.limitTokens).toBe(25_000n);
    } finally { await node.close(); }
  });
  it("applies one supplier policy to three wire routes through v1 and resumes an existing task with the committed threshold", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-supplier-compaction-"));
    let node = await openNode(root, 1, true);
    const [pi, codex, claude] = targets as [typeof secondPiModel, typeof secondPiModel, typeof secondPiModel];
    const read = async (target: typeof pi) => (await node.client.getModelWorkingContext({ target })).context!;
    const set = async (target: typeof pi, pct: number | null) => {
      const state = await read(target);
      return (await node.client.setModelWorkingContext({ operationId: `supplier-${target.backendId}-${pct}`, target,
        expectedRevision: state.revision, expectedSourceRevision: state.sourceRevision, autoCompactionThresholdChange: pct === null
          ? { case: "restoreAutoCompactionThreshold", value: true } : { case: "autoCompactionThresholdPercent", value: pct } })).context!;
    };
    let taskId = "";
    try {
      node.store.setSetting("service", "node-context-owner", "settings.model_working_context", { format: 1,
        entries: [{ target: pi, overrideTokens: 25_000, autoCompactionThresholdPercent: 72, lastEditId: "old-installed-pi" }] });
      for (const route of targets) expect((await read(route)).autoCompactionThresholdPercent).toBe(72);
      expect((await read(codex)).limitTokens).toBeUndefined();
      expect((await read(secondPiModel)).autoCompactionThresholdPercent).toBeUndefined();
      await node.host.registerTarget({ id: "original-compaction-target", backendId: codex.backendId, displayName: "Original target", workspaceRoot: root, managed: false, trusted: true });
      taskId = (await node.host.createSession({ operationId: "original-compaction-task", connection: node.paired.connection, targetId: "original-compaction-target",
        title: "Original task", providerId: codex.providerId, modelId: codex.modelId, permissionMode: "ask", planMode: false, fastMode: false })).value.sessionId;
      const send = vi.spyOn(node.adapters[1]!, "send");
      const queued = node.host.enqueueInput({ operationId: "first-original-input", connection: node.paired.connection, sessionId: taskId,
        prompt: { text: "First threshold", disposition: "prompt", images: [], files: [], mentions: [] } });
      await vi.waitFor(() => expect(node.store.getRun(queued.value.runId).descriptor.state).toBe("completed"));
      const originalTurn = send.mock.calls[0]![1];
      expect(originalTurn.resolveModelAutoCompactionThreshold?.(codex)).toBe(72);
      expect((await set(claude, 93)).autoCompactionThresholdPercent).toBe(93);
      // The completed input retains the route captured at admission.
      expect(originalTurn.resolveModelAutoCompactionThreshold?.(codex)).toBe(72);
      expect(await read(pi)).toMatchObject({ autoCompactionThresholdPercent: 93, defaultAutoCompactionThresholdPercent: 75, limitTokens: 25_000n });
    } finally { await node.close(); }
    node = await openNode(root, 2, true);
    try {
      const send = vi.spyOn(node.adapters[1]!, "send");
      const queued = node.host.enqueueInput({ operationId: "resumed-original-input", connection: node.paired.connection, sessionId: taskId,
        prompt: { text: "Reopened threshold", disposition: "prompt", images: [], files: [], mentions: [] } });
      await vi.waitFor(() => expect(node.store.getRun(queued.value.runId).descriptor.state).toBe("completed"));
      expect(send.mock.calls[0]?.[1].resolveModelAutoCompactionThreshold?.(codex)).toBe(93);
      await set(codex, null);
      for (const route of targets) expect((await read(route)).autoCompactionThresholdPercent).toBeUndefined();
      expect(await read(claude)).toMatchObject({ defaultAutoCompactionThresholdPercent: 90 });
      expect(await read(pi)).toMatchObject({ defaultAutoCompactionThresholdPercent: 75, limitTokens: 25_000n });
    } finally { await node.close(); }
  });
  it("keeps the advertised model capacity and applies the route working default through v1", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-working-default-node-"));
    const node = await openNode(root, 1);
    const target = targets[0]!;
    try {
      const descriptor = node.store.getBackend(target.backendId).descriptor;
      node.store.upsertBackend({ ...descriptor, models: descriptor.models.map(model => model.modelId === target.modelId
        ? { ...model, contextWindow: 1_050_000, defaultWorkingContextTokens: 500_000 } : model) });
      expect(node.contexts.resolve(target)).toBe(500_000);
      expect((await node.client.getModelWorkingContext({ target })).context).toMatchObject({
        customized: false, defaultContextWindowTokens: 500_000n, effectiveContextWindowTokens: 500_000n
      });
      expect(node.store.getBackend(target.backendId).descriptor.models.find(model => model.modelId === target.modelId)?.contextWindow).toBe(1_050_000);
    } finally { await node.close(); }
  });

  it("persists separate Pi model compaction thresholds and restores one without changing either working window", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-model-compaction-node-"));
    let node = await openNode(root, 1);
    const first = targets[0]!;
    const read = async (target: typeof first) => (await node.client.getModelWorkingContext({ target })).context!;
    const set = async (target: typeof first, percent: number | null) => {
      const current = await read(target);
      return (await node.client.setModelWorkingContext({ operationId: `threshold-${target.modelId}-${percent}`, target,
        expectedRevision: current.revision, expectedSourceRevision: current.sourceRevision,
        autoCompactionThresholdChange: percent === null ? { case: "restoreAutoCompactionThreshold", value: true }
          : { case: "autoCompactionThresholdPercent", value: percent }
      })).context!;
    };
    try {
      for (const target of [first, secondPiModel]) {
        const current = await read(target);
        expect(current.defaultAutoCompactionThresholdPercent).toBe(90);
        await node.client.setModelWorkingContext({ operationId: `working-window-${target.modelId}`, target,
          contextWindowTokens: 100_000n, expectedRevision: current.revision, expectedSourceRevision: current.sourceRevision });
      }
      expect(await set(first, 50)).toMatchObject({ autoCompactionThresholdPercent: 50, limitTokens: 100_000n });
      expect(await set(secondPiModel, 80)).toMatchObject({ autoCompactionThresholdPercent: 80, limitTokens: 100_000n });
    } finally { await node.close(); }
    node = await openNode(root, 2);
    try {
      expect((await read(first)).autoCompactionThresholdPercent).toBe(50);
      expect((await read(secondPiModel)).autoCompactionThresholdPercent).toBe(80);
      expect(await set(first, null)).toMatchObject({ defaultAutoCompactionThresholdPercent: 90, limitTokens: 100_000n });
      expect(node.contexts.configuredAutoCompactionThreshold(first)).toBeUndefined();
      expect(node.contexts.configuredAutoCompactionThreshold(secondPiModel)).toBe(80);
      expect(await read(secondPiModel)).toMatchObject({ autoCompactionThresholdPercent: 80, limitTokens: 100_000n });
      expect(node.store.getBackend(first.backendId).descriptor.models.map(model => model.contextWindow)).toEqual([32_000, 32_000]);
      await expect(set(targets[1]!, 50)).rejects.toMatchObject({ code: Code.Unimplemented });
    } finally { await node.close(); }
  });

  it("saves and replays a task budget through its Operation, dispatches that budget and restores it from SQLite", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-task-context-node-")); let node = await openNode(root, 1);
    let sessionId = "", generation = 0;
    try {
      await node.host.registerTarget({ id: "task-budget-target", backendId: targets[0]!.backendId, displayName: "Target", workspaceRoot: root, managed: false, trusted: true });
      sessionId = (await node.host.createSession({ operationId: "create-budget-task", connection: node.paired.connection,
        targetId: "task-budget-target", title: "Budget task", providerId: targets[0]!.providerId, modelId: targets[0]!.modelId, permissionMode: "ask", planMode: false, fastMode: false })).value.sessionId;
      generation = node.store.getSession(sessionId).descriptor.binding.generation;
      const view = (await node.client.getSessionContextBudget({ sessionId, generation: BigInt(generation) })).budget!;
      const limits = (await node.client.getSessionContextBudget({ sessionId, generation: BigInt(generation), limitsOnly: true })).budget!;
      expect(limits.breakdown).toBeUndefined();
      expect(limits.codexContext).toBeUndefined();
      expect(limits.target).toEqual(view.target);
      expect(limits.effectiveWindowTokens).toBe(view.effectiveWindowTokens);
      expect(limits.sourceRevision).toBe(view.sourceRevision);
      const request = { operationId: "save-task-budget", connectionId: node.paired.connection.id, mutation: { payload: { case: "setSessionContextBudget" as const, value: {
        sessionId, generation: BigInt(generation), budgetTokens: 16_000n, expectedRevision: view.revision, expectedSourceRevision: view.sourceRevision } } } };
      expect((await node.operations.submitOperation(request)).operation?.state).toBe(contract.OperationState.SUCCEEDED);
      const saved = (await node.client.getSessionContextBudget({ sessionId, generation: BigInt(generation) })).budget!;
      expect(saved).toMatchObject({ budgetTokens: 16_000n, effectiveWindowTokens: 16_000n });
      expect((await node.operations.submitOperation(request)).operation?.state).toBe(contract.OperationState.SUCCEEDED);
      expect((await node.client.getSessionContextBudget({ sessionId, generation: BigInt(generation) })).budget?.revision).toEqual(saved.revision);
      const send = vi.spyOn(node.adapters[0]!, "send"), queued = node.host.enqueueInput({ operationId: "budget-dispatch", connection: node.paired.connection, sessionId,
        prompt: { text: "Read the configured window", disposition: "prompt", images: [], files: [], mentions: [] } });
      await vi.waitFor(() => expect(node.store.getRun(queued.value.runId).descriptor.state).toBe("completed"));
      expect(send.mock.calls[0]?.[1].resolveModelWorkingContext?.({ providerId: targets[0]!.providerId, modelId: targets[0]!.modelId })).toBe(16_000);
    } finally { await node.close(); }
    node = await openNode(root, 2);
    try {
      const view = (await node.client.getSessionContextBudget({ sessionId, generation: BigInt(generation) })).budget!;
      expect(view).toMatchObject({ budgetTokens: 16_000n, effectiveWindowTokens: 16_000n });
      const reset = await node.operations.submitOperation({ operationId: "reset-task-budget", connectionId: node.paired.connection.id,
        mutation: { payload: { case: "setSessionContextBudget", value: { sessionId, generation: BigInt(generation), expectedRevision: view.revision, expectedSourceRevision: view.sourceRevision } } } });
      expect(reset.operation?.state).toBe(contract.OperationState.SUCCEEDED);
      expect((await node.client.getSessionContextBudget({ sessionId, generation: BigInt(generation) })).budget?.budgetTokens).toBeUndefined();
    } finally { await node.close(); }
  });
  it("saves related route budgets through authenticated generated HTTP and reopens SQLite before resetting overrides", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-model-context-node-"));
    let node = await openNode(root, 1);
    try {
      const backend = node.store.getBackend(secondPiModel.backendId).descriptor;
      node.store.upsertBackend({ ...backend, models: backend.models.map(model => model.modelId === secondPiModel.modelId
        ? { ...model, defaultWorkingContextTokens: 16_000 } : model) });
      const initial = await node.client.getModelWorkingContext({ target: targets[0], relatedTargets: [targets[1]!] });
      expect(initial.context).toMatchObject({ customized: false, mixed: false, canConfigure: true,
        defaultContextWindowTokens: 32_000n, effectiveContextWindowTokens: 32_000n });
      const saved = await node.client.setModelWorkingContext({ operationId: "save-route-budgets", target: targets[0], relatedTargets: [targets[1]!],
        contextWindowTokens: 256_000n, expectedRevision: initial.context!.revision, expectedSourceRevision: initial.context!.sourceRevision });
      expect(saved.context).toMatchObject({ limitTokens: 256_000n, customized: true, mixed: false, effectiveContextWindowTokens: 256_000n });
      const mixed = await node.client.getModelWorkingContext({ target: targets[0], relatedTargets: [targets[1]!, targets[2]!] });
      expect(mixed.context?.mixed).toBe(true);
      expect(targets.map(target => node.store.getBackend(target.backendId).descriptor.models[0]?.contextWindow)).toEqual(capacities);
      const owner = (await node.events.getSnapshot({ scope: { kind: { case: "owner", value: {} } } })).snapshot!;
      const modelFor = (models: readonly contract.ModelDescriptor[], target: typeof targets[number]) =>
        models.find(model => model.backendId === target.backendId && model.key?.modelId === target.modelId)!;
      expect(targets.map(target => modelFor(owner.models, target).contextWindowTokens)).toEqual(capacities.map(BigInt));
      expect(targets.map(target => modelFor(owner.models, target).ownerWorkingContextTokens)).toEqual([256_000n, 256_000n, undefined]);
      expect(modelFor(owner.models, secondPiModel)).toMatchObject({ contextWindowTokens: 32_000n, ownerWorkingContextTokens: 16_000n });
      const listed = await node.client.listModels({ providerId: targets[0]!.providerId });
      expect(targets.map(target => modelFor(listed.models, target).ownerWorkingContextTokens)).toEqual([256_000n, 256_000n, undefined]);
      const scoped = (await node.events.getSnapshot({ scope: { kind: { case: "backend", value: { backendId: targets[0]!.backendId } } } })).snapshot!;
      expect(modelFor(scoped.models, targets[0]!)).toMatchObject({ contextWindowTokens: 32_000n });
      expect(modelFor(scoped.models, targets[0]!).ownerWorkingContextTokens).toBeUndefined();
      await expect(node.client.setModelWorkingContext({ operationId: "stale-route-edit", target: targets[0], relatedTargets: [targets[1]!],
        contextWindowTokens: 48_000n, expectedRevision: initial.context!.revision, expectedSourceRevision: initial.context!.sourceRevision }))
        .rejects.toMatchObject({ code: Code.Aborted });
      await expect(createClient(contract.BackendService, createConnectTransport({ baseUrl: node.baseUrl, httpVersion: "1.1" }))
        .getModelWorkingContext({ target: targets[0] })).rejects.toMatchObject({ code: Code.Unauthenticated });
    } finally { await node.close(); }
    node = await openNode(root, 2);
    try {
      const restored = await node.client.getModelWorkingContext({ target: targets[0], relatedTargets: [targets[1]!] });
      expect(restored.context).toMatchObject({ limitTokens: 256_000n, customized: true, effectiveContextWindowTokens: 256_000n });
      const reset = await node.client.resetModelWorkingContext({ operationId: "reset-route-budgets", target: targets[0], relatedTargets: [targets[1]!],
        expectedRevision: restored.context!.revision, expectedSourceRevision: restored.context!.sourceRevision });
      expect(reset.context).toMatchObject({ customized: false, mixed: false, effectiveContextWindowTokens: 32_000n });
      expect(reset.context?.limitTokens).toBeUndefined();
      expect(targets.map(target => node.contexts.resolve(target))).toEqual(capacities);
      expect(targets.map(target => node.store.getBackend(target.backendId).descriptor.models[0]?.contextWindow)).toEqual(capacities);
      const listed = await node.client.listModels({ providerId: targets[0]!.providerId });
      expect(listed.models.filter(model => model.key?.modelId !== secondPiModel.modelId).every(model =>
        model.ownerWorkingContextTokens === undefined)).toBe(true);
    } finally { await node.close(); }
  });
});
