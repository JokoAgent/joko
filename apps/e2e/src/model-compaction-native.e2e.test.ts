import { createHash, randomUUID } from "node:crypto";
import { glob, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create } from "@bufbuild/protobuf";
import { StdioJsonRpcTransport } from "@joko/adapter-codex";
import { OperationMutationSchema, OperationState, PermissionMode } from "@joko/contracts";
import { expect, it, vi } from "vitest";
import { waitFor } from "./fixture.js";
import { createSessionMutation, queueRunIdFrom, sendInputMutation, sessionIdFrom, submit } from "./operations.js";
import { REAL_PI_MODEL_ID, REAL_PI_PROVIDER_ID, RealPiSystemFixture } from "./real-pi-fixture.js";

const codexExecutable = process.env["JOKO_CODEX_HOSTED_TEST_BINARY"];

it("rebuilds a published Pi session on the next send at exactly 90 percent of the destination window", { timeout: 120_000 }, async () => {
  const fixture = await RealPiSystemFixture.start({
    providerUsage: { promptTokens: 11_697, completionTokens: 3 },
    piSettings: { compaction: { enabled: false } }
  });
  try {
    const { providers, refreshPiGeneration, store } = fixture.application;
    if (!providers || !refreshPiGeneration) throw new Error("Missing Pi provider registry");
    const source = { backendId: "pi", providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID };
    const destination = { ...source, providerId: "small-window" };
    await providers.upsert({
      backendId: "pi", credentialOrigin: "", kind: "local_keyless", displayName: "Small-window supplier",
      provider: { id: destination.providerId, baseUrl: `http://127.0.0.1:${fixture.providerPort}/v1`,
        api: "openai-completions", keyless: true,
        models: [{ id: destination.modelId, name: "Same model at smaller capacity", contextWindow: 13_000, maxTokens: 1_024 }] },
      credentialBindings: {}, enabled: true, supportsLogin: false, supportsLogout: false, supportsRefresh: false
    });
    await refreshPiGeneration();
    const { clients, connectionId } = await fixture.pair("Pi model switch owner");
    const mutate = (operation: Parameters<typeof submit>[2]) => submit(clients.operation, connectionId, operation);
    const sessionId = sessionIdFrom(await mutate(createSessionMutation({ ...source, targetId: "workspace-real-pi",
      permissionMode: PermissionMode.ASK, effortId: "off" })));
    const binding = () => store.getSession(sessionId).descriptor.binding;
    const control = async () => (await clients.session.getSessionRuntimeControl({ sessionId })).control!;
    const send = async (text: string) => {
      const runId = queueRunIdFrom(await mutate(sendInputMutation(sessionId, BigInt(binding().generation), text)));
      const run = await waitFor(async () => store.getRun(runId).descriptor,
        value => ["completed", "failed", "aborted", "dispatch_unknown"].includes(value.state), "published Pi model switch", 35_000);
      expect(run.state, run.error?.code).toBe("completed");
    };
    const marker = "Retain the original branch name mint.";
    await send(marker);
    const original = binding();
    const selectDestination = async () => mutate(create(OperationMutationSchema, { payload: { case: "setSessionRuntime",
      value: { sessionId, expectedRuntimeGeneration: (await control()).generation, ...destination, fastMode: false }
    } }));
    // The local Pi fixture starts untrusted. A new native binding requires
    // the same explicit workspace approval as an ordinary runtime handoff.
    const blocked = await selectDestination();
    expect(blocked.state).toBe(OperationState.FAILED);
    expect(blocked.error?.message).toContain("cannot hand off its local native runtime");
    expect((await control()).pending).toBeUndefined();
    expect(binding()).toEqual(original);
    const approved = await mutate(create(OperationMutationSchema, { payload: { case: "setWorkspaceTrust",
      value: { workspaceId: "workspace-real-pi", trusted: true }
    } }));
    expect(approved.state, approved.error?.message).toBe(OperationState.SUCCEEDED);
    const switched = await selectDestination();
    expect(switched.state, switched.error?.message).toBe(OperationState.SUCCEEDED);
    expect(await control()).toMatchObject({ effective: source, pending: destination });
    expect(binding()).toEqual(original);
    expect(fixture.providerRequests).toHaveLength(1);
    const next = "Continue on the selected supplier.";
    await send(next);
    const replaced = binding();
    expect(replaced.generation).toBe(original.generation + 1);
    expect(replaced.nativeSessionId).toBeTruthy();
    expect(replaced.nativeSessionId).not.toBe(original.nativeSessionId);
    expect(replaced.opaqueRef).not.toBe(original.opaqueRef);
    expect((await control()).effective).toMatchObject(destination);
    expect((await control()).pending).toBeUndefined();
    const userRows = () => (fixture.providerRequests.at(-1)!.body.messages as { role: string; content: unknown }[])
      .filter(message => message.role === "user").map(message => JSON.stringify(message.content));
    const first = userRows();
    expect(first).toHaveLength(1);
    for (const key of ["fresh context window in this task", marker, next]) expect(first[0]).toContain(key);
    await send("One further step.");
    expect(fixture.providerRequests).toHaveLength(3);
    expect(userRows().filter(row => row.includes(marker))).toHaveLength(1);
    expect(userRows().at(-1)).toContain("One further step.");
    expect(binding()).toEqual(replaced);
    const changes = store.listEvents({ sessionId }).filter(event => event.payload.type === "runtime_handoff");
    expect(changes).toHaveLength(1);
    expect(changes[0]!.payload).toMatchObject({ fromBackendId: "pi", toBackendId: "pi", resumed: false });
    const receipt = await clients.session.getSessionRuntimeControl({ sessionId, handoffEventId: changes[0]!.id });
    expect(receipt.handoff).toMatchObject({ consumed: true, preview: expect.stringContaining(marker) });
  } finally { await fixture.close(); }
});

it("keeps a running Pi turn on its original reserve and applies explicit and restored thresholds on the next native turn", { timeout: 120_000 }, async () => {
  const pending: (() => void)[] = [];
  const fixture = await RealPiSystemFixture.start({ providerResponder: async () => {
    await new Promise<void>(resolve => pending.push(resolve));
    return { kind: "text", text: "Confirmed in the original Pi session." };
  } });
  try {
    const owner = await fixture.pair("Native Pi compaction owner"), target = { providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID, backendId: "pi" };
    const backend = owner.clients.backend, read = async () => (await backend.getModelWorkingContext({ target })).context!;
    const initial = await read();
    expect(initial.defaultAutoCompactionThresholdPercent).toBe(75);
    await backend.setModelWorkingContext({ operationId: randomUUID(), target, contextWindowTokens: 16_000n,
      expectedRevision: initial.revision, expectedSourceRevision: initial.sourceRevision });
    const created = await submit(owner.clients.operation, owner.connectionId, createSessionMutation({ ...target, targetId: "workspace-real-pi", effortId: "off" }));
    const sessionId = sessionIdFrom(created), sessionKey = createHash("sha256").update(sessionId).digest("hex").slice(0, 24);
    const reserve = async () => {
      const files = [];
      for await (const pathname of glob(`**/runtime/${sessionKey}-g*/agent-home/settings.json`, { cwd: fixture.rootDirectory })) files.push(pathname);
      expect(files).toHaveLength(1);
      return JSON.parse(await readFile(join(fixture.rootDirectory, files[0]!), "utf8")).compaction.reserveTokens;
    };
    const binding = () => fixture.application.store.getSession(sessionId).descriptor.binding;
    const nativeId = binding().nativeSessionId;
    expect(nativeId).toBeTruthy();
    for (const [index, pct] of [64, null, undefined].entries()) {
      const text = `Read the current reserve, turn ${index + 1}.`;
      const receipt = await submit(owner.clients.operation, owner.connectionId, sendInputMutation(sessionId, BigInt(binding().generation), text));
      expect(receipt.state, receipt.error?.code).toBe(OperationState.SUCCEEDED);
      await waitFor(async () => pending.length, length => length === 1, "live published Pi turn", 35_000);
      expect(JSON.stringify(fixture.providerRequests.at(-1)?.body)).toContain(text);
      const before = index === 1 ? 16_384 - 10_240 : 16_384 - 12_000;
      expect(await reserve()).toBe(before);
      if (pct !== undefined) {
        const now = await read();
        await backend.setModelWorkingContext({ operationId: randomUUID(), target, expectedRevision: now.revision, expectedSourceRevision: now.sourceRevision,
          autoCompactionThresholdChange: pct === null ? { case: "restoreAutoCompactionThreshold", value: true } : { case: "autoCompactionThresholdPercent", value: pct } });
        expect(await reserve()).toBe(before);
      }
      pending.shift()!();
      const run = await waitFor(async () => fixture.application.store.getRun(queueRunIdFrom(receipt)).descriptor,
        value => ["completed", "failed", "aborted", "dispatch_unknown"].includes(value.state), "published Pi response", 30_000);
      expect(run.state, run.error?.code).toBe("completed");
      expect(binding().nativeSessionId).toBe(nativeId);
    }
  } finally { pending.splice(0).forEach(release => release()); await fixture.close(); }
});

it.skipIf(!codexExecutable)("applies the supplier threshold to the same native Codex thread before and after a service restart", { timeout: 120_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "joko-compaction-native-")), home = join(root, "codex-home");
  await mkdir(home);
  vi.stubEnv("CODEX_HOME", home);
  const rpc = vi.spyOn(StdioJsonRpcTransport.prototype, "request");
  let fixture: RealPiSystemFixture | undefined;
  const target = { providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID, backendId: "codex" };
  const start = (port?: number) => RealPiSystemFixture.start({ rootDirectory: root, codexExecutable: codexExecutable!,
    ...(port === undefined ? {} : { persistedProviderPort: port }), providerResponder: () => ({ kind: "text", text: "Recorded the project's model budget." }) });
  const accepted = async (method: string, limit: number, threadId: string) => {
    const index = rpc.mock.calls.findIndex(([name, params]) => {
      if (name !== method || !params || typeof params !== "object" || Array.isArray(params)) return false;
      const config = params["config"];
      return !!config && typeof config === "object" && !Array.isArray(config)
        && config["model_context_window"] === 64_000 && config["model_auto_compact_token_limit"] === limit
        && (method === "thread/start" || params["threadId"] === threadId);
    });
    expect(index, `native ${method} for ${limit} tokens`).toBeGreaterThanOrEqual(0);
    expect(await rpc.mock.results[index]?.value).toMatchObject({ thread: { id: threadId } });
  };
  try {
    fixture = await start();
    const { providers, store, refreshBackendDescriptor } = fixture.application;
    const provider = providers!.resolveInferenceRoute("pi", target.providerId, target.modelId)!;
    const port = Number(new URL(provider.baseUrl).port);
    await providers!.upsert({ backendId: "codex", credentialOrigin: "", provider: { id: target.providerId,
      baseUrl: provider.baseUrl, api: "openai-completions", keyless: true,
      models: [{ id: target.modelId, name: "Original supplier model", contextWindow: 64_000, maxTokens: 4_096 }] },
      displayName: "Local compaction Provider", kind: "local_keyless", credentialBindings: {}, enabled: true,
      supportsLogin: false, supportsLogout: false, supportsRefresh: false });
    await refreshBackendDescriptor("codex");
    const targetId = "workspace-real-pi:codex", project = store.getTarget(targetId);
    store.upsertTarget({ ...project.descriptor, trusted: true }, project.metadata);
    const owner = await fixture.pair("Compaction owner");
    const set = async (change: { contextWindowTokens: bigint } | { autoCompactionThresholdChange: { case: "autoCompactionThresholdPercent"; value: number } }) => {
      const { backend } = fixture!.clients(owner.authKey), current = (await backend.getModelWorkingContext({ target })).context!;
      return (await backend.setModelWorkingContext({ operationId: randomUUID(), target, expectedRevision: current.revision,
        expectedSourceRevision: current.sourceRevision, ...change })).context!;
    };
    await set({ contextWindowTokens: 64_000n });
    await set({ autoCompactionThresholdChange: { case: "autoCompactionThresholdPercent", value: 78 } });
    // The local Codex model has no effort control. An empty v1 effort leaves it unset.
    const created = await submit(owner.clients.operation, owner.connectionId, createSessionMutation({ ...target, targetId, effortId: "", permissionMode: PermissionMode.ASK }));
    expect(created.state, created.error?.code).toBe(OperationState.SUCCEEDED);
    const sessionId = sessionIdFrom(created);
    const send = async (text: string) => {
      const current = fixture!, ownerClient = current.clients(owner.authKey).operation;
      const generation = current.application.store.getSession(sessionId).descriptor.binding.generation;
      const receipt = await submit(ownerClient, owner.connectionId, sendInputMutation(sessionId, BigInt(generation), text));
      expect(receipt.state, receipt.error?.code).toBe(OperationState.SUCCEEDED);
      const run = await waitFor(async () => current.application.store.getRun(queueRunIdFrom(receipt)).descriptor,
        value => ["completed", "failed", "aborted", "dispatch_unknown"].includes(value.state), "local Codex model response", 40_000);
      expect(run.state, run.error?.code).toBe("completed");
      expect(JSON.stringify(current.providerRequests.at(-1)?.body)).toContain(text);
    };
    await send("Remember this project's threshold.");
    const id = store.getSession(sessionId).descriptor.binding.nativeSessionId!;
    expect(id).toBeTruthy();
    await accepted("thread/start", 49_920, id);
    const applied = async () => {
      const current = fixture!;
      const generation = BigInt(current.application.store.getSession(sessionId).descriptor.binding.generation);
      return (await current.clients(owner.authKey).backend.getSessionContextBudget({ sessionId, generation })).budget?.codexContext;
    };
    expect(await applied()).toMatchObject({ contextWindowTokens: 64_000n, autoCompactLimitTokens: 49_920n,
      source: "native_configuration", pendingApply: false });
    await set({ autoCompactionThresholdChange: { case: "autoCompactionThresholdPercent", value: 61 } });
    await fixture.close({ removeRoot: false });
    fixture = undefined;
    rpc.mockClear();
    fixture = await start(port);
    expect((await fixture.clients(owner.authKey).backend.getModelWorkingContext({ target })).context).toMatchObject({
      limitTokens: 64_000n, autoCompactionThresholdPercent: 61
    });
    await send("Resume the original project's native thread.");
    expect(fixture.application.store.getSession(sessionId).descriptor.binding.nativeSessionId).toBe(id);
    await accepted("thread/resume", 39_040, id);
    expect(await applied()).toMatchObject({ contextWindowTokens: 64_000n, autoCompactLimitTokens: 39_040n, pendingApply: false });
    expect(JSON.stringify(fixture.providerRequests.at(-1)?.body)).toContain("Remember this project's threshold.");
  } finally {
    await fixture?.close({ removeRoot: false });
    rpc.mockRestore();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});
