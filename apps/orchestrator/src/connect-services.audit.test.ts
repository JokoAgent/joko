import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "./test-paths.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";

import { Code, ConnectError, createClient, createRouterTransport, type ConnectRouter } from "@connectrpc/connect";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { PiBackendAdapter } from "@joko/adapter-pi";
import type { CodeHostProvider } from "@joko/code-host";
import * as contract from "@joko/contracts";
import { NotFoundError, OperationConflictError, OperationPreviouslyFailedError, OperationalStore, StoreError, operationBodyHash, type PersistedEvent, type PersistedSessionEvent } from "@joko/store";
import { FakeBackendAdapter, PI_LIKE_PROFILE, serveProjectGit } from "@joko/testkit";
import type { BrowserProvider } from "@joko/tool-browser";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { OrchestratorApplication } from "./application.js";
import { ArtifactStore } from "./artifact-store.js";
import { OperationalArtifactRepository } from "./artifact-repository.js";
import {
  createConnectServices,
  providerRateLimitSettingKey,
  registerConnectServices
} from "./connect-services.js";
import { ConnectionAuthenticationError, ConnectionManager, digestAuthKey } from "./connection-manager.js";
import { CredentialManager } from "./credential-manager.js";
import { CredentialVault } from "./credential-vault.js";
import { ExtensionCatalogManager } from "./extension-catalog.js";
import { ExtensionSettingsManager } from "./extension-settings.js";
import { SessionHost } from "./session-host.js";
import type { RemoteExecutionRouter, RemoteFileAuthority } from "./remote-execution-router.js";
import { RemoteWorkspaceService } from "./remote-workspace-service.js";
import { SshProjectDirectories } from "./ssh-project-directories.js";
import { nativeStateObservation, SESSION_NATIVE_STATE_OBSERVATION_SETTING_KEY } from "./native-state-observation.js";
import { toProtoEventCursor, toProtoTarget, toProtoTimestamp } from "./proto-mapper.js";
import { SESSION_RUNTIME_STATE_SETTING_KEY } from "./session-runtime-state.js";
import { ProviderAccountResets } from "./provider-account-resets.js";
import { JokoError, type NativeAccountRateLimitResetOperations } from "@joko/core";
import { WorkspaceService } from "./workspace-service.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function stubApplication(overrides: Record<string, unknown> = {}): OrchestratorApplication {
  const overriddenSessionHost = typeof overrides.sessionHost === "object" && overrides.sessionHost !== null
    ? overrides.sessionHost
    : {};
  return {
    config: { publicOrigin: "https://orchestrator.example.test" },
    store: {},
    artifacts: {},
    blobTransfers: {},
    artifactRepository: {},
    workspaces: {},
    workspaceChanges: {},
    scheduler: {},
    adapters: [],
    browserActivity: [],
    close: async () => undefined,
    ...overrides,
    connections: { fence: () => undefined, onRevoked: () => () => undefined, ...(overrides.connections as object ?? {}) },
    sessionHost: {
      sideChatSourceAllowed: () => false,
      hydrateBoundNativeCatalogHistory: async () => false,
      getSessionRuntimeControl: () => ({
        generation: 0,
        fallbackHop: 0,
        visitedRoutes: []
      }),
      ...overriddenSessionHost
    }
  } as unknown as OrchestratorApplication;
}

function context(signal = new AbortController().signal): unknown {
  return { requestHeader: new Headers(), signal };
}

function revocableConnections() {
  const authenticated = {
    id: "connection-stream-fence",
    deviceId: "device-stream-fence",
    name: "Fence test",
    authKeyDigest: "digest-stream-fence",
    state: "active" as const,
    pairedAt: 1,
    revision: 1n
  };
  let active = true;
  let touches = 0;
  const listeners = new Set<() => void>();
  return {
    authenticated,
    authenticate: vi.fn(() => {
      touches += 1;
      if (!active) throw new ConnectionAuthenticationError("AUTH_REVOKED", "revoked");
      return authenticated;
    }),
    fence: vi.fn(() => {
      if (!active) throw new ConnectionAuthenticationError("AUTH_REVOKED", "revoked");
      return authenticated;
    }),
    onRevoked: vi.fn((_connectionId: string, listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }),
    revoke() {
      active = false;
      for (const listener of [...listeners]) listener();
    },
    touches: () => touches
  };
}

function persistedStatus(cursor = 1n): PersistedSessionEvent {
  return {
    id: `event-${cursor}`,
    sequence: cursor,
    globalCursor: cursor,
    revision: cursor,
    emittedAt: Number(cursor),
    backendId: "backend-fence",
    targetId: "target-fence",
    sessionId: "session-fence",
    generation: 1,
    traceId: `trace-${cursor}`,
    payload: { type: "status", key: "fence", text: "safe" }
  };
}

async function invoke(handler: unknown, request: unknown, handlerContext: unknown): Promise<unknown> {
  if (typeof handler !== "function") throw new Error("RPC handler is missing.");
  const result = (handler as (request: unknown, context: unknown) => unknown)(request, handlerContext);
  if (result !== null && typeof result === "object" && Symbol.asyncIterator in result) {
    return (result as AsyncIterable<unknown>)[Symbol.asyncIterator]().next();
  }
  return await result;
}

it("admits only an authored Partner starter for the original task's first input", async () => {
  const directory = mkdtempSync(join(tmpdir(), "joko-partner-opening-"));
  const store = new OperationalStore(":memory:");
  const artifacts = new ArtifactStore({ rootDirectory: join(directory, "artifacts"), repository: new OperationalArtifactRepository(store), ingestRoots: [] });
  const host = new SessionHost(store, artifacts, []), connections = new ConnectionManager(store);
  const token = "partner-opening-owner-key";
  const owner = store.createConnection({ id: "partner-opening-owner", name: "Owner", authKeyDigest: digestAuthKey(token) });
  store.upsertBackend({ id: "backend", adapterKind: "fixture", instanceGeneration: 1, displayName: "Backend", version: "0.1.0", health: "healthy",
    installationState: "installed", authenticationState: "authenticated", capabilities: new Map([["input.text", { key: "input.text", supported: true }]]),
    models: [], tools: [], diagnostics: [] });
  store.upsertTarget({ id: "project", backendId: "backend", displayName: "Project", workspaceRoot: directory, managed: false, trusted: true });
  for (const id of ["partner-task", "other-task"]) store.createSession({ id, backendId: "backend", targetId: "project", title: "Task",
    binding: { opaqueRef: `native:${id}`, nativeSessionId: id, generation: 7 }, pinned: false, archived: false,
    permissionMode: "ask", planMode: false, fastMode: false, createdAt: 1, updatedAt: 1 });
  const drain = vi.spyOn(host, "drainQueuedInput").mockImplementation(() => undefined);
  let active = true;
  const application = { ...stubApplication({ store, partners: { canonicalCaller: (sessionId: string) => active && sessionId === "partner-task" ? {} : undefined } }), connections, sessionHost: host };
  const transport = createRouterTransport(router => registerConnectServices(router, application));
  const operations = createClient(contract.OperationService, transport), sessions = createClient(contract.SessionService, transport);
  const auth = { headers: { authorization: `Bearer ${token}` } };
  const opening = { greeting: "Where should we start?", starterOptions: ["Review code", "Plan delivery"] };
  const fallback = `${opening.greeting}\n\n• Review code\n\n• Plan delivery`;
  const eventId = `import-message-${createHash("sha256").update(JSON.stringify(["partner-task", "package-welcome-test"])).digest("hex")}`;
  const readOpening = async () => (await sessions.listSessionTimeline({ sessionId: "partner-task", aroundEventId: eventId, limit: 5 }, auth))
    .events.find(event => event.eventId === eventId)?.payload?.kind;
  const start = (operationId: string, text: string, sessionId = "partner-task") => ({ operationId, connectionId: owner.id,
    mutation: create(contract.OperationMutationSchema, { preconditions: [{ entity: { kind: contract.EntityKind.SESSION, id: sessionId }, expectedGeneration: 7n }],
      payload: { case: "sendInput", value: create(contract.SendInputMutationSchema, {
        sessionId, deliveryMode: contract.QueueDeliveryMode.PROMPT, partnerStarterEventId: eventId,
        input: create(contract.InputContentSchema, {
          parts: [create(contract.InputPartSchema, { content: { case: "text", value: text } })]
        })
      }) } }) });
  try {
    host.appendImportMessage("partner-task", "package-welcome-test", fallback, () => undefined, opening);
    expect(drain).not.toHaveBeenCalled();
    expect(await readOpening()).toMatchObject({ case: "messageCompleted", value: { partnerPackageOpening: { ...opening, starterAvailable: true },
      blocks: [{ content: { case: "text", value: fallback } }] } });
    expect((await operations.submitOperation(start("wrong-option", "Write arbitrary text"), auth)).operation?.state).toBe(contract.OperationState.FAILED);
    expect((await operations.submitOperation(start("wrong-task", "Review code", "other-task"), auth)).operation?.state).toBe(contract.OperationState.FAILED);
    active = false;
    expect((await operations.submitOperation(start("paused-partner", "Review code"), auth)).operation?.state).toBe(contract.OperationState.FAILED);
    expect(store.countQueueItems()).toBe(0);
    active = true;
    const request = start("chosen-opening", "Review code"), receipt = await operations.submitOperation(request, auth);
    expect(receipt.operation).toMatchObject({ state: contract.OperationState.SUCCEEDED, result: { payload: { case: "queueItem" } } });
    expect(await operations.submitOperation(request, auth)).toEqual(receipt);
    expect((await operations.submitOperation(start("second-opening", "Plan delivery"), auth)).operation?.state).toBe(contract.OperationState.FAILED);
    expect(store.listQueueItems({ sessionId: "partner-task" })).toMatchObject([{ body: { text: "Review code" } }]);
    expect(drain).toHaveBeenCalledExactlyOnceWith("partner-task");
    expect(await readOpening()).toMatchObject({ case: "messageCompleted", value: { partnerPackageOpening: { starterAvailable: false } } });
  } finally { drain.mockRestore(); await host.dispose(); store.close(); rmSync(directory, { recursive: true, force: true }); }
});

it.each(["before-write", "revoked", "stale-precondition", "rollback", "lost-reply"] as const)("commits fresh CreateSession receipts with the Session at %s", async boundary => {
  const directory = mkdtempSync(join(tmpdir(), "joko-create-receipt-"));
  const store = new OperationalStore(join(directory, "store.db"));
  const coldPath = `${store.filePath}.history-maintenance.work`;
  const open = async (database: OperationalStore, root: string) => {
    const artifacts = new ArtifactStore({ rootDirectory: join(directory, root), repository: new OperationalArtifactRepository(database), ingestRoots: [directory] });
    await artifacts.initialize();
    const adapter = new FakeBackendAdapter(PI_LIKE_PROFILE);
    const createNative = vi.spyOn(adapter, "createSession"), closeNative = vi.spyOn(adapter, "closeSession");
    const host = new SessionHost(database, artifacts, [adapter]);
    await host.initialize();
    const application = { ...stubApplication({ store: database }), connections: new ConnectionManager(database), sessionHost: host };
    const operations = createClient(contract.OperationService, createRouterTransport(router => registerConnectServices(router, application)));
    return { host, adapter, createNative, closeNative, operations };
  };
  const { host, adapter, createNative, closeNative, operations } = await open(store, "artifacts");
  const watching = new AbortController();
  const wakeups: { id: string; status: string }[] = [];
  const unsubscribe = store.subscribeOperationChanges(id => wakeups.push({ id, status: store.getOperation(id).status }));
  try {
    await host.registerTarget({ id: "project", backendId: adapter.id, displayName: "Project", workspaceRoot: directory, managed: false, trusted: true });
    const target = store.getTarget("project");
    const guard = store.upsertTarget({ ...target.descriptor, id: "guard", workspaceRoot: join(directory, "guard") });
    const token = "create-owner-key";
    const owner = store.createConnection({ id: "create-owner", name: "Owner", authKeyDigest: digestAuthKey(token) });
    const auth = { headers: { authorization: `Bearer ${token}` } };
    const mutation = create(contract.OperationMutationSchema, {
      preconditions: [target, guard].map(item => ({ entity: { kind: contract.EntityKind.TARGET, id: item.descriptor.id }, expectedRevision: { value: item.revision } })),
      payload: { case: "createSession", value: { backendId: adapter.id, targetId: "project", displayName: "Original",
        nativeStart: { kind: { case: "newSession", value: { parentNativeReference: "" } } },
        permissionMode: contract.PermissionMode.ASK, initialPlacement: contract.NativeSessionPlacement.PROJECT } }
    });
    const request = { operationId: "create-original", connectionId: owner.id, mutation };
    const insert = store.createSession.bind(store);
    const write = vi.spyOn(store, "createSession").mockImplementationOnce((descriptor, options) => {
      if (boundary === "before-write") throw new StoreError("Injected failure before Session insertion.");
      const created = insert(descriptor, options);
      // These test-only changes occur after the inner credential check, inside adoption.
      if (boundary === "revoked") store.revokeConnection(owner.id);
      if (boundary === "stale-precondition") store.upsertTarget({ ...guard.descriptor, displayName: "Changed" });
      return created;
    });
    const createTask = host.createSession.bind(host);
    const watchOriginal = () => operations.watchOperation({ operationId: request.operationId }, { ...auth, signal: watching.signal })[Symbol.asyncIterator]();
    let watch!: ReturnType<typeof watchOriginal>, running: contract.Operation | undefined, staged: string | undefined;
    const child = vi.spyOn(host, "createSession").mockImplementationOnce(async input => {
      // Reconnect after the original claim but before native creation. Watch only the public ID.
      watch = watchOriginal();
      const first = await watch.next();
      if (!first.done) running = first.value.operation;
      const commit = input.commitCreationReceipt;
      const result = await createTask(boundary === "rollback" && commit ? { ...input, commitCreationReceipt: (scope, creation) => {
        commit(scope, creation);
        staged = scope.getOperation(request.operationId).status;
        throw new StoreError("Injected failure after both receipts were staged, before COMMIT.");
      } } : input);
      if (boundary === "lost-reply") {
        // Freeze the durable state before the enclosing RPC can receive the child or return its reply.
        await expect(store.createHistoryMaintenanceCopy({ workingPath: coldPath, expectedRevision: store.health().revision })).resolves.toBe(true);
      }
      return result;
    });
    const submitted = await operations.submitOperation(request, auth);
    expect(createNative).toHaveBeenCalledOnce();
    expect(write).toHaveBeenCalledOnce();
    const childId = child.mock.calls[0]![0].operationId;
    const original = { operationId: request.operationId, connectionId: owner.id, requestSha256Hex: operationBodyHash(mutation).slice("sha256:".length) };
    expect(running).toMatchObject({ ...original, state: contract.OperationState.RUNNING });
    if (boundary === "rollback") expect(staged).toBe("completed");
    const expectedWake = [{ id: request.operationId, status: boundary === "lost-reply" ? "completed" : "failed" }];
    expect(wakeups).toEqual(expectedWake);
    const terminal = await watch.next();
    if (terminal.done) throw new Error("The original creation watch closed without its terminal receipt.");
    expect(terminal.value.operation).toMatchObject(original);
    expect((await watch.next()).done).toBe(true);
    if (boundary !== "lost-reply") {
      expect(terminal.value.operation).toMatchObject({ state: contract.OperationState.FAILED, error: { code: "EFFECT_FAILED" } });
      expect(terminal.value.operation?.error).toEqual(submitted.operation?.error);
      expect(store.getOperation(request.operationId).status).toBe("failed");
      expect(store.getOperation(childId).status).toBe("failed");
      expect(store.listSessions({ includeArchived: true, includeDeleted: true })).toEqual([]);
      expect(store.getTarget("guard").revision).toBe(guard.revision);
      expect(store.getConnection(owner.id).state).toBe("active");
      expect(closeNative).toHaveBeenCalledOnce();
      expect(closeNative.mock.calls[0]![0]).toEqual(await createNative.mock.results[0]!.value);
      expect((await operations.submitOperation(request, auth)).operation?.state).toBe(contract.OperationState.FAILED);
      expect(createNative).toHaveBeenCalledOnce();
      expect(wakeups).toEqual(expectedWake);
      return;
    }
    expect(closeNative).not.toHaveBeenCalled();
    const sessionId = write.mock.calls[0]![0].id;
    const cold = new OperationalStore(coldPath);
    cold.recoverStartup();
    const restarted = await open(cold, "cold-artifacts");
    try {
      const nested = cold.getOperation(childId);
      expect(nested).toMatchObject({ status: "completed", connectionId: owner.id, response: { sessionId } });
      const originalBinding = cold.getSession(sessionId).descriptor.binding;
      expect(cold.getOperation(request.operationId)).toMatchObject({ status: "completed", connectionId: owner.id, bodyHash: operationBodyHash(mutation),
        revision: nested.revision, response: { accepted: true, resultCase: "session", entityId: sessionId, createdTaskRuntimeGeneration: originalBinding.generation } });
      const receipt = { state: contract.OperationState.SUCCEEDED, result: {
        createdTaskRuntimeGeneration: BigInt(originalBinding.generation), payload: { case: "session", value: { sessionId } }
      } };
      expect(terminal.value.operation).toMatchObject(receipt);
      const coldWake = vi.fn();
      const stopCold = cold.subscribeOperationChanges(coldWake);
      expect((await restarted.operations.getOperation({ operationId: request.operationId }, auth)).operation).toMatchObject(receipt);
      expect((await restarted.operations.submitOperation(request, auth)).operation).toMatchObject(receipt);
      cold.updateSession(sessionId, { binding: { ...originalBinding, generation: originalBinding.generation + 1 } });
      expect((await restarted.operations.getOperation({ operationId: request.operationId }, auth)).operation).toMatchObject({ ...receipt,
        result: { ...receipt.result, payload: { case: "session", value: { sessionId,
          nativeBinding: { runtimeGeneration: BigInt(originalBinding.generation + 1) } } } }
      });
      stopCold();
      expect(coldWake).not.toHaveBeenCalled();
      const changed = create(contract.OperationMutationSchema, { payload: mutation.payload, preconditions: mutation.preconditions.slice(0, 1) });
      await expect(restarted.operations.submitOperation({ ...request, mutation: changed }, auth)).rejects.toMatchObject({ code: Code.AlreadyExists });
      const other = cold.createConnection({ id: "other", name: "Other", authKeyDigest: digestAuthKey("other-key") });
      await expect(restarted.operations.submitOperation({ ...request, connectionId: other.id }, { headers: { authorization: "Bearer other-key" } }))
        .rejects.toMatchObject({ code: Code.Unauthenticated });
      expect(cold.listSessions({ includeArchived: true, includeDeleted: true }).map(item => item.descriptor.id)).toEqual([sessionId]);
      expect(restarted.createNative).not.toHaveBeenCalled();
    } finally { await restarted.host.dispose(); cold.close(); }
  } finally { watching.abort(); unsubscribe(); await host.dispose(); store.close(); rmSync(directory, { recursive: true, force: true }); }
});

it.each(["success", "target-changed", "binding-changed", "revoked"] as const)("finalizes only the exact resumed Session generation while retaining %s fences", async boundary => {
  const directory = mkdtempSync(join(tmpdir(), "joko-resume-generation-"));
  const store = new OperationalStore(":memory:");
  const artifacts = new ArtifactStore({ rootDirectory: join(directory, "artifacts"), repository: new OperationalArtifactRepository(store), ingestRoots: [] });
  const host = new SessionHost(store, artifacts, []), connections = new ConnectionManager(store);
  const token = "resume-owner-key";
  const owner = store.createConnection({ id: "resume-owner", name: "Owner", authKeyDigest: digestAuthKey(token) });
  store.upsertBackend({ id: "backend", adapterKind: "fixture", instanceGeneration: 1, displayName: "Backend", version: "0.1.0", health: "healthy",
    installationState: "installed", authenticationState: "authenticated", capabilities: new Map([["session.resume", { key: "session.resume", supported: true }]]),
    models: [], tools: [], diagnostics: [] });
  const target = store.upsertTarget({ id: "project", backendId: "backend", displayName: "Project", workspaceRoot: directory, managed: false, trusted: true });
  store.createSession({ id: "session", backendId: "backend", targetId: "project", title: "Task",
    binding: { opaqueRef: "native:original", nativeSessionId: "original", generation: 7 }, pinned: false, archived: false,
    permissionMode: "ask", planMode: false, fastMode: false, createdAt: 1, updatedAt: 1 });
  const resume = vi.spyOn(host, "resume").mockImplementation(async () => {
    const binding = { ...store.getSession("session").descriptor.binding, generation: 8 };
    store.updateSession("session", { binding });
    if (boundary === "target-changed") store.upsertTarget({ ...target.descriptor, displayName: "Changed during resume" });
    if (boundary === "binding-changed") store.updateSession("session", { binding: { ...binding, generation: 9, opaqueRef: "native:other" } });
    if (boundary === "revoked") store.revokeConnection(owner.id);
    return { binding, streaming: false, compacting: false, pendingMessages: 0, fastMode: false, permissionMode: "ask" };
  });
  const application = { ...stubApplication({ store }), connections, sessionHost: host };
  const operations = createClient(contract.OperationService, createRouterTransport(router => registerConnectServices(router, application)));
  const auth = { headers: { authorization: `Bearer ${token}` } };
  const mutation = create(contract.OperationMutationSchema, { preconditions: [
    { entity: { kind: contract.EntityKind.SESSION, id: "session" }, expectedGeneration: 7n },
    { entity: { kind: contract.EntityKind.TARGET, id: "project" }, expectedRevision: { value: target.revision } }
  ], payload: { case: "resumeSession", value: { sessionId: "session" } } });
  const request = { operationId: "resume-original", connectionId: owner.id, mutation };
  try {
    const stale = create(contract.OperationMutationSchema, { preconditions: [
      { entity: { kind: contract.EntityKind.SESSION, id: "session" }, expectedGeneration: 6n }
    ], payload: mutation.payload });
    await expect(operations.submitOperation({ ...request, operationId: "stale-resume", mutation: stale }, auth)).rejects.toMatchObject({ code: Code.Aborted });
    expect(resume).not.toHaveBeenCalled();
    if (boundary === "revoked") {
      const result = await operations.submitOperation(request, auth);
      expect(result.operation).toMatchObject({ state: contract.OperationState.FAILED, error: {
        code: "EFFECT_FAILED", phase: "effect", retryable: false,
        queueImpact: contract.StateImpact.MAY_HAVE_CHANGED, nativeSessionImpact: contract.StateImpact.MAY_HAVE_CHANGED,
        workspaceImpact: contract.StateImpact.MAY_HAVE_CHANGED
      } });
      expect(store.getOperation(request.operationId).status).toBe("failed");
      await expect(operations.submitOperation(request, auth)).rejects.toMatchObject({ code: Code.Unauthenticated });
    } else {
      const result = await operations.submitOperation(request, auth);
      expect(result.operation?.state).toBe(boundary === "success" ? contract.OperationState.SUCCEEDED : contract.OperationState.FAILED);
      expect(await operations.submitOperation(request, auth)).toEqual(result);
      if (boundary === "success") expect(result.operation?.error).toBeUndefined();
    }
    expect(resume).toHaveBeenCalledOnce();
  } finally {
    resume.mockRestore(); await host.dispose(); store.close(); rmSync(directory, { recursive: true, force: true });
  }
});

it("recovers only the original authorized account-reset Operation after a cold Store with the exact native credit and key", async () => {
  const directory = mkdtempSync(join(tmpdir(), "joko-account-reset-service-")), file = join(directory, "operations.db");
  let store = new OperationalStore(file), lost = true;
  const accountKey = "a".repeat(64), sdkCalls: { idempotencyKey: string; creditId?: string }[] = [];
  store.upsertBackend({ id: "codex", adapterKind: "codex", instanceGeneration: 1, displayName: "Codex", version: "0.159.2", health: "healthy",
    installationState: "installed", authenticationState: "authenticated", capabilities: new Map([["provider.account_resets", { key: "provider.account_resets", supported: true }]]), models: [], tools: [], diagnostics: [] });
  const token = "private-reset-owner", otherToken = "private-reset-observer";
  const owner = store.createConnection({ id: "reset-owner", name: "Owner", authKeyDigest: digestAuthKey(token) });
  const observer = store.createConnection({ id: "reset-observer", name: "Observer", authKeyDigest: digestAuthKey(otherToken) });
  const port: NativeAccountRateLimitResetOperations = {
    readAccountRateLimitResets: async input => { input.assertCurrent(); return { providerId: "openai", accountKey, accountLabel: "…ccount",
      usage: { providerId: "openai", observedAt: Date.now() }, credits: { availableCount: 1, details: [
        { creditId: "private-sdk-credit", resetType: "codexRateLimits", status: "available", grantedAt: 1_800_000_000_000 }
      ] } }; },
    consumeAccountRateLimitReset: async input => {
      input.assertCurrent(); sdkCalls.push({ idempotencyKey: input.idempotencyKey, ...(input.creditId ? { creditId: input.creditId } : {}) });
      if (lost) throw new JokoError({ code: "RESET_RESPONSE_UNKNOWN", message: "Original reset response lost", phase: "dispatch", retryable: true, stateMayHaveChanged: true, recovery: "Retry the original reset." });
      return "alreadyRedeemed";
    }
  };
  const setup = () => {
    const artifacts = new ArtifactStore({ rootDirectory: join(directory, "artifacts"), repository: new OperationalArtifactRepository(store), ingestRoots: [] });
    const host = new SessionHost(store, artifacts, []), connections = new ConnectionManager(store);
    const resets = new ProviderAccountResets({ store, withAccount: async (backendId, providerId, action) => {
      if (backendId !== "codex" || providerId !== "openai") throw new Error("Foreign account route");
      return action(port, () => { store.getBackend(backendId); });
    } });
    const services = createConnectServices({ ...stubApplication({ store }), connections, sessionHost: host, providerAccountResets: resets });
    return { host, resets, services };
  };
  let runtime = setup();
  const auth = (value = token) => ({ requestHeader: new Headers({ authorization: `Bearer ${value}` }), signal: new AbortController().signal });
  try {
    const reading = fromBinary(contract.GetProviderAccountResetStateRequestSchema, toBinary(contract.GetProviderAccountResetStateRequestSchema,
      create(contract.GetProviderAccountResetStateRequestSchema, { backendId: "codex", providerId: "openai" })));
    const response = await invoke(runtime.services.backend.getProviderAccountResetState, reading, auth()) as contract.GetProviderAccountResetStateResponse;
    const state = fromBinary(contract.GetProviderAccountResetStateResponseSchema, toBinary(contract.GetProviderAccountResetStateResponseSchema,
      create(contract.GetProviderAccountResetStateResponseSchema, response))).state!;
    expect(state.availability).toBe(contract.ProviderAccountResetAvailability.AVAILABLE);
    expect(Buffer.from(toBinary(contract.ProviderAccountResetStateSchema, state)).includes(Buffer.from("private-sdk-credit"))).toBe(false);
    const offerId = state.defaultOffer!.offerId, operationId = contract.providerAccountResetOperationId(offerId, owner.id);
    const submit = create(contract.SubmitOperationRequestSchema, { operationId, connectionId: owner.id, mutation: { payload: { case: "consumeProviderAccountReset",
      value: { backendId: "codex", providerId: "openai", accountKey, offerId } } } });
    const original = fromBinary(contract.SubmitOperationRequestSchema, toBinary(contract.SubmitOperationRequestSchema, submit));
    await expect(invoke(runtime.services.operation.submitOperation, original, auth())).rejects.toBeDefined();
    expect(store.getOperation(operationId).status).toBe("started");
    expect(JSON.stringify(store.getOperation(operationId).body)).not.toContain("private-sdk-credit");
    await runtime.resets.dispose(); await runtime.host.dispose(); store.close();
    store = new OperationalStore(file); store.recoverStartup("account-reset-service-recovery"); runtime = setup(); lost = false;
    await expect(invoke(runtime.services.operation.submitOperation, { ...original, connectionId: observer.id }, auth(otherToken))).rejects.toBeDefined();
    expect(sdkCalls).toHaveLength(1);
    const result = await invoke(runtime.services.operation.submitOperation, original, auth()) as contract.SubmitOperationResponse;
    const completed = fromBinary(contract.SubmitOperationResponseSchema, toBinary(contract.SubmitOperationResponseSchema, create(contract.SubmitOperationResponseSchema, result)));
    expect(completed.operation?.state).toBe(contract.OperationState.SUCCEEDED);
    expect(completed.operation?.result?.payload).toMatchObject({ case: "providerAccountReset", value: { offerId, accountKey, outcome: contract.ProviderAccountResetOutcome.ALREADY_REDEEMED } });
    expect(sdkCalls).toEqual([0, 1].map(() => ({ idempotencyKey: offerId, creditId: "private-sdk-credit" })));
    await invoke(runtime.services.operation.submitOperation, original, auth()); expect(sdkCalls).toHaveLength(2);
    expect(store.listSessions()).toEqual([]);
  } finally { await runtime.resets.dispose(); await runtime.host.dispose(); store.close(); rmSync(directory, { recursive: true, force: true }); }
});

it("rejects escaped settings credentials before claiming an operation and hides earlier routing data from receipts", async () => {
  const directory = mkdtempSync(join(tmpdir(), "joko-settings-credentials-"));
  const store = new OperationalStore(":memory:");
  cleanups.push(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const vault = await CredentialVault.open(join(directory, "vault.key"));
  const credentials = new CredentialManager({ vault, storagePath: join(directory, "credentials.json") });
  await credentials.initialize();
  const catalog = new ExtensionCatalogManager({ store, credentials });
  catalog.initialize();
  const manager = new ExtensionSettingsManager({ store, vault, credentials, catalog, fetch });
  const bearer = "settings-test-owner-bearer";
  const connection = store.createConnection({ id: "settings-test-connection", name: "Settings owner", authKeyDigest: digestAuthKey(bearer) });
  const secret = 'fixture"header-secret';
  const ticket = credentials.createUploadTicket({ kind: "header_secret", maximumBytes: 128, connectionId: connection.id });
  credentials.upload(ticket.credentialUploadTicketId, secret, connection.id);
  await credentials.commitNewManagedUpload({ credentialUploadTicketId: ticket.credentialUploadTicketId,
    connectionId: connection.id, kind: "header_secret", displayName: "Settings fixture", onReserved: () => undefined });
  const connections = new ConnectionManager(store), mutate = vi.fn();
  const services = createConnectServices(stubApplication({ store, extensionSettings: manager,
    extensionMainViews: { getSurface: async () => ({ extensionId: "settings-extension", authority: { settings: { html: "index.html" } } }) },
    connections: { authenticate: connections.authenticate.bind(connections) }, sessionHost: { mutate } }));
  const rpc = { signal: new AbortController().signal, requestHeader: new Headers({ authorization: `Bearer ${bearer}` }) };
  const dataJson = JSON.stringify({ route: [{ value: `prefix ${secret}` }] });
  const mutation = create(contract.OperationMutationSchema, { payload: { case: "setExtensionSettingsRoutingData", value: {
    extensionId: "settings-extension", surfaceId: "settings-surface", expectedRevision: { value: 1n }, expectedRoutingRevision: "0", dataJson
  } } });
  const rejected = "settings-operation-rejected";
  await expect(invoke(services.operation.submitOperation, { operationId: rejected, connectionId: connection.id, mutation }, rpc))
    .rejects.toThrow(/contain no credentials/u);
  expect(mutate).not.toHaveBeenCalled();
  expect(store.findOperation(rejected)).toBeUndefined();
  expect(() => manager.validateRoutingData(`{"route":${JSON.stringify(secret)},"route":"ordinary"}`)).toThrow(/contain no credentials/u);
  expect(() => manager.validateRoutingData(JSON.stringify({ [secret]: "ordinary" }))).toThrow(/contain no credentials/u);
  expect(() => manager.validateRoutingData('{"route":"ordinary \\"quoted\\" text"}')).not.toThrow();

  const earlier = "settings-operation-earlier";
  store.runAuthorizedOperation(connection.id, connection.authKeyDigest, { id: earlier, kind: "setExtensionSettingsRoutingData", body: mutation },
    () => ({ accepted: true, resultCase: "acknowledgement" }));
  const publicReceipt = { operationId: earlier, state: contract.OperationState.SUCCEEDED,
    mutation: { payload: { case: "setExtensionSettingsRoutingData", value: { extensionId: "settings-extension", dataJson: "" } } } };
  await expect(invoke(services.operation.getOperation, { operationId: earlier }, rpc)).resolves.toMatchObject({ operation: publicReceipt });
  await expect(invoke(services.operation.listOperations, { state: contract.OperationState.SUCCEEDED, sessionId: "", targetId: "" }, rpc))
    .resolves.toMatchObject({ operations: [publicReceipt] });
  await expect(invoke(services.operation.submitOperation, { operationId: earlier, connectionId: connection.id, mutation }, rpc))
    .resolves.toMatchObject({ operation: publicReceipt });
});

function providerConfiguration(provider: {
  readonly backendId: string;
  readonly provider: { readonly id: string };
  readonly displayName: string;
  readonly kind: string;
  readonly enabled: boolean;
  readonly version: bigint;
  readonly updatedAt: number;
}) {
  return {
    providerId: provider.provider.id,
    displayName: provider.displayName,
    kind: provider.kind,
    enabled: provider.enabled,
    version: provider.version,
    updatedAt: provider.updatedAt,
    runtimes: [provider]
  };
}

describe("Connect security and protocol audit", () => {
  it("authenticates every RPC except the explicit credential-free calls", async () => {
    const registrations: Array<{
      descriptor: { typeName: string; method: Record<string, unknown> };
      implementation: Record<string, unknown>;
    }> = [];
    const router = {
      service(descriptor: { typeName: string; method: Record<string, unknown> }, implementation: Record<string, unknown>) {
        registrations.push({ descriptor, implementation });
      }
    } as unknown as ConnectRouter;
    const authenticate = () => {
      throw new ConnectionAuthenticationError("AUTH_REQUIRED", "Authentication is required.");
    };
    registerConnectServices(router, stubApplication({
      connections: {
        authenticate,
        authenticateDevicePeerAgent: authenticate
      }
    }));
    const publicCalls = new Set([
      "joko.v1.ConnectionService/getServerInfo",
      "joko.v1.ConnectionService/listDiscoveredNodes",
      "joko.v1.ConnectionService/beginPairing",
      // Its private random challenge ID is the cancellation capability.
      "joko.v1.ConnectionService/cancelPairing",
      'joko.v1.ConnectionService/requestDeviceAuthorization',
      // Requires the invitation secret, and reveals only its allowed public entrances.
      'joko.v1.ConnectionService/getDeviceAuthorizationEntries',
      'joko.v1.ConnectionService/findDeviceAuthorizationInvitation',
      'joko.v1.ConnectionService/getDeviceAuthorization',
      'joko.v1.ConnectionService/claimDeviceAuthorization',
      'joko.v1.ConnectionService/cancelDeviceAuthorization',
      "joko.v1.ConnectionService/completePairing",
      "joko.v1.ConnectionService/getMobilePushCapability",
      "joko.v1.ConnectionService/unregisterMobilePush"
    ]);
    const registeredCalls = new Set(registrations.flatMap(({ descriptor }) =>
      Object.keys(descriptor.method).map((methodName) => `${descriptor.typeName}/${methodName}`)
    ));
    for (const publicCall of publicCalls) expect(registeredCalls.has(publicCall), publicCall).toBe(true);
    let protectedCount = 0;

    for (const { descriptor, implementation } of registrations) {
      for (const methodName of Object.keys(descriptor.method)) {
        if (publicCalls.has(`${descriptor.typeName}/${methodName}`)) continue;
        protectedCount += 1;
        let failure: unknown;
        try {
          await invoke(implementation[methodName], {}, context());
        } catch (error) {
          failure = error;
        }
        expect(failure, `${descriptor.typeName}/${methodName}`).toBeInstanceOf(ConnectError);
        expect((failure as ConnectError).code, `${descriptor.typeName}/${methodName}`).toBe(Code.Unauthenticated);
      }
    }

    expect(protectedCount).toBe(registeredCalls.size - publicCalls.size);
  });

  it("cancels only the exact private pairing capability and rejects an invalid supplied owner before mutation", async () => {
    const store = new OperationalStore(":memory:"); cleanups.push(() => store.close());
    const connections = new ConnectionManager(store);
    const cancelled = connections.issuePairing("Cancelled invitation"), retained = connections.issuePairing("Retained invitation");
    const client = createClient(contract.ConnectionService, createRouterTransport(router =>
      registerConnectServices(router, stubApplication({ store, connections: {
        authenticate: connections.authenticate.bind(connections), cancelPairing: connections.cancelPairing.bind(connections),
        fence: connections.fence.bind(connections)
      } }))));
    await expect(client.cancelPairing({ challengeId: cancelled.id })).resolves.toMatchObject({ cancelled: true });
    await expect(client.cancelPairing({ challengeId: cancelled.id })).resolves.toMatchObject({ cancelled: false });
    expect(() => connections.completePairing({ challengeId: cancelled.id, code: cancelled.code, connectionName: "Late" })).toThrow();
    const before = store.getPairing(retained.id);
    await expect(client.cancelPairing({ challengeId: retained.id }, { headers: { authorization: "Bearer revoked" } }))
      .rejects.toMatchObject({ code: Code.Unauthenticated });
    await expect(client.cancelPairing({ challengeId: "malformed" })).rejects.toMatchObject({ code: Code.PermissionDenied });
    expect(store.getPairing(retained.id)).toEqual(before);
    expect(connections.completePairing({ challengeId: retained.id, code: retained.code, connectionName: "Retained" }).connection.state).toBe("active");
  });

  it("returns LAN bootstrap nodes without authentication or sensitive fields", async () => {
    const services = createConnectServices(stubApplication({
      serverId: "orchestrator-node-a",
      lanDiscovery: {
        list: () => [{
          serverId: "orchestrator-node-a",
          displayName: "Office Orchestrator",
          origin: "http://192.168.1.20:4318",
          version: "0.1.0",
          apiVersion: "joko.v1",
          pairingEnabled: true,
          lastSeen: 10_000
        }]
      },
      connections: {
        pairingEnabled: true,
        authenticate: () => { throw new Error("bootstrap must not authenticate"); }
      }
    }));

    const response = await invoke(services.connection.listDiscoveredNodes, {}, context()) as {
      nodes: readonly contract.DiscoveredNode[];
    };
    const serverResponse = await invoke(services.connection.getServerInfo, {}, context()) as { server?: contract.ServerInfo };
    const wire = fromBinary(
      contract.ListDiscoveredNodesResponseSchema,
      toBinary(contract.ListDiscoveredNodesResponseSchema, create(contract.ListDiscoveredNodesResponseSchema, {
        nodes: [...response.nodes]
      }))
    );

    expect(wire.nodes).toHaveLength(1);
    expect(serverResponse.server?.serverId).toBe("orchestrator-node-a");
    expect(wire.nodes[0]).toMatchObject({
      serverId: "orchestrator-node-a",
      displayName: "Office Orchestrator",
      origin: "http://192.168.1.20:4318",
      pairingEnabled: true
    });
    const wireKeys = Object.keys(wire.nodes[0] as object).filter(key => key !== 'endpointPublicKey').map((key) => key.toLocaleLowerCase());
    expect(wireKeys.some((key) => key.includes("code") || key.includes("key") || key.includes("credential") || key.includes("token"))).toBe(false);
  });

  it("scopes Provider usage by Backend without relying on the literal Pi id", async () => {
    const sessions = [
      sessionUsageRecord("session-one", "renamed-pi", "shared-provider", 11),
      sessionUsageRecord("session-two", "other-backend", "shared-provider", 22)
    ];
    const services = createConnectServices(stubApplication({
      store: {
        getBackend: (backendId: string) => ({
          descriptor: {
            id: backendId,
            models: [{ providerId: "shared-provider" }]
          }
        }),
        findSetting: (_scopeType: string, _scopeId: string, key: string) => key === providerRateLimitSettingKey("renamed-pi", "shared-provider")
          ? { value: { limited: true, resetsAt: 4_100_000_000_000, observedAt: 1 } }
          : undefined,
        listUsageLedger: ({ backendId }: { readonly backendId?: string }) => sessions
          .filter((session) => backendId === undefined || session.descriptor.backendId === backendId)
          .map((session) => ({
            ownerId: "orchestrator",
            sessionId: session.descriptor.id,
            generation: 0,
            backendId: session.descriptor.backendId,
            providerId: "shared-provider",
            modelId: "model",
            day: "2026-08-25",
            inputTokens: session.runtimeState.usage.inputTokens,
            outputTokens: session.runtimeState.usage.outputTokens,
            cacheReadTokens: session.runtimeState.usage.cacheReadTokens,
            cacheWriteTokens: session.runtimeState.usage.cacheWriteTokens,
            totalTokens: session.runtimeState.usage.totalTokens,
            costMicros: Math.round(session.runtimeState.usage.cost * 1_000_000),
            currencyCode: "USD",
            costComplete: true,
            estimated: true,
            firstMeasuredAt: session.runtimeState.updatedAt,
            lastMeasuredAt: session.runtimeState.updatedAt,
            revision: 1n
          }))
      },
      connections: { authenticate: () => ({ id: "connection-usage", authKeyDigest: "digest", state: "active" }) }
    }));

    const response = await invoke(services.backend.getProviderUsage, {
      backendId: "renamed-pi",
      providerId: "shared-provider"
    }, context()) as { usage?: contract.ProviderUsageSummary; rateLimit?: contract.RateLimitState };

    expect(response.usage?.usage?.totalTokens).toBe(11n);
    expect(response.rateLimit).toMatchObject({ limited: true });
  });

  it("routes a managed Provider catalog through a fake non-specialized Backend capability", async () => {
    const list = vi.fn(() => [{
      backendId: "backend-provider-capability",
      credentialOrigin: "",
      provider: { id: "provider-capability", api: "anthropic-messages", models: [] },
      displayName: "Capability Provider",
      kind: "api_key",
      credentialReferenceIds: [],
      enabled: true,
      supportsLogin: false,
      supportsLogout: false,
      supportsRefresh: false,
      authenticationState: "authenticated",
      version: 1n,
      updatedAt: 1
    }]);
    const services = createConnectServices(stubApplication({
      store: {
        getBackend: (backendId: string) => ({
          descriptor: {
            id: backendId,
            models: [],
            capabilities: new Map([["provider.managed_catalog", {
              key: "provider.managed_catalog",
              supported: true
            }]])
          }
        }),
        listUsageLedger: () => [],
        findSetting: () => undefined
      },
      providers: { list },
      connections: { authenticate: () => ({ id: "connection-provider-capability", authKeyDigest: "digest", state: "active" }) }
    }));

    const response = await invoke(services.backend.listProviders, {
      backendId: "backend-provider-capability"
    }, context()) as { providers: readonly contract.ProviderDescriptor[] };

    expect(list).toHaveBeenCalledOnce();
    expect(response.providers).toMatchObject([{
      backendId: "backend-provider-capability",
      providerId: "provider-capability",
      displayName: "Capability Provider"
    }]);
  });

  it("lists an explicit backend-native Provider while its model catalog is empty", async () => {
    const descriptor = {
      id: "backend-native-account",
      authenticationState: "signed_out" as const,
      capabilities: new Map(),
      providers: [{
        providerId: "native-account",
        displayName: "Native account",
        api: "openai-responses",
        authenticationState: "signed_out" as const,
        loginMethods: ["api_key" as const],
        supportsLogin: true,
        supportsLogout: false,
        supportsRefresh: true,
        supportsModelRefresh: true
      }],
      models: []
    };
    const services = createConnectServices(stubApplication({
      store: {
        getBackend: () => ({ descriptor, revision: 3n, updatedAt: 4_000 }),
        listUsageLedger: () => [],
        findSetting: () => undefined
      },
      connections: { authenticate: () => ({ id: "connection-native-provider", authKeyDigest: "digest", state: "active" }) }
    }));

    const response = await invoke(services.backend.listProviders, {
      backendId: descriptor.id
    }, context()) as { providers: readonly contract.ProviderDescriptor[] };

    expect(response.providers).toEqual([expect.objectContaining({
      backendId: descriptor.id,
      providerId: "native-account",
      displayName: "Native account",
      authenticationState: contract.AuthenticationState.SIGNED_OUT,
      loginMethods: [contract.ProviderLoginMethod.API_KEY]
    })]);
  });

  it("projects capability-owned account quota separately from token usage", async () => {
    const descriptor = {
      backendId: "backend-provider-capability",
      credentialOrigin: "",
      provider: { id: "subscription-capability", models: [] },
      displayName: "Subscription capability",
      kind: "subscription",
      credentialReferenceIds: [],
      enabled: true,
      supportsLogin: true,
      supportsLogout: true,
      supportsRefresh: true,
      authenticationState: "authenticated",
      capabilities: new Set(["provider.account_usage"]),
      version: 2n,
      updatedAt: 1
    };
    const getAccountUsage = vi.fn(async () => ({
      providerId: "subscription-capability",
      primaryWindow: { usedPercent: 42, windowMinutes: 300, resetAt: 4_100_000_000_000 },
      secondaryWindow: { usedPercent: 75, windowMinutes: 10_080, resetAt: 4_200_000_000_000 },
      limitReached: false,
      planType: "pro",
      credits: { hasCredits: true, unlimited: false, balance: "4.50", observedAt: 1_800_000_000_000 },
      observedAt: 1_800_000_000_000
    }));
    const services = createConnectServices(stubApplication({
      store: {
        getBackend: (backendId: string) => ({
          descriptor: {
            id: backendId,
            models: [],
            capabilities: new Map([["provider.managed_catalog", {
              key: "provider.managed_catalog",
              supported: true
            }]])
          }
        }),
        listUsageLedger: () => [],
        findSetting: () => undefined
      },
      providers: {
        list: () => [descriptor],
        get: () => descriptor
      },
      providerAccountUsage: { get: getAccountUsage },
      connections: { authenticate: () => ({ id: "connection-account-usage", authKeyDigest: "digest", state: "active" }) }
    }));

    const listed = await invoke(services.backend.listProviders, {
      backendId: "backend-provider-capability"
    }, context()) as { providers: readonly contract.ProviderDescriptor[] };
    const usage = await invoke(services.backend.getProviderUsage, {
      backendId: "backend-provider-capability",
      providerId: "subscription-capability"
    }, context()) as contract.GetProviderUsageResponse;

    expect(listed.providers[0]?.capabilities?.capabilities).toMatchObject([{
      name: "provider.account_usage",
      support: contract.CapabilitySupport.SUPPORTED
    }]);
    expect(listed.providers[0]?.accountUsage).toMatchObject({
      planType: "pro",
      primaryWindow: { usedPercent: 42, windowMinutes: 300 },
      secondaryWindow: { usedPercent: 75, windowMinutes: 10_080 },
      credits: { hasCredits: true, unlimited: false, balance: "4.50" }
    });
    expect(usage.accountUsage?.primaryWindow?.usedPercent).toBe(42);
    expect(usage.usage?.usage?.totalTokens).toBe(0n);
    expect(getAccountUsage).toHaveBeenCalledTimes(2);
  });

  it("returns an ordinary Snapshot without waiting for a cold Provider account refresh", async () => {
    const directory = mkdtempSync(join(tmpdir(), "joko-connect-account-usage-snapshot-"));
    const store = new OperationalStore(join(directory, "orchestrator.db"));
    cleanups.push(() => {
      store.close();
      rmSync(directory, { recursive: true, force: true });
    });
    store.upsertBackend({
      id: "managed-provider-backend",
      adapterKind: "fixture",
      instanceGeneration: 0,
      displayName: "Managed Provider Backend",
      version: "1",
      health: "healthy",
      installationState: "installed",
      authenticationState: "authenticated",
      capabilities: new Map([["provider.managed_catalog", { key: "provider.managed_catalog", supported: true }]]),
      models: [],
      tools: [],
      diagnostics: []
    });
    const descriptor = {
      backendId: "managed-provider-backend",
      credentialOrigin: "",
      provider: { id: "subscription-snapshot", models: [] },
      displayName: "Subscription snapshot",
      kind: "subscription",
      credentialReferenceIds: [],
      enabled: true,
      supportsLogin: true,
      supportsLogout: true,
      supportsRefresh: true,
      authenticationState: "authenticated",
      capabilities: new Set(["provider.account_usage"]),
      version: 1n,
      updatedAt: 1
    };
    const get = vi.fn(async () => await new Promise<never>(() => undefined));
    const peek = vi.fn(() => undefined);
    const services = createConnectServices(stubApplication({
      store,
      providers: { list: () => [descriptor], listConfigurations: () => [providerConfiguration(descriptor)] },
      providerAccountUsage: { get, peek },
      connections: { authenticate: () => ({ id: "connection-account-snapshot", authKeyDigest: "digest", state: "active" }) }
    }));

    const outcome = await Promise.race([
      invoke(services.event.getSnapshot, {}, context()).then((value) => ({ kind: "snapshot" as const, value })),
      new Promise<{ readonly kind: "timeout" }>((resolve) => setTimeout(() => resolve({ kind: "timeout" }), 500))
    ]);

    expect(outcome.kind).toBe("snapshot");
    expect(peek).toHaveBeenCalledWith("subscription-snapshot");
    expect(get).toHaveBeenCalledWith("subscription-snapshot");
  });

  it("keeps the complete managed model catalog in the owner Snapshot", async () => {
    const directory = mkdtempSync(join(tmpdir(), "joko-connect-owner-model-catalog-"));
    const store = new OperationalStore(join(directory, "orchestrator.db"));
    cleanups.push(() => {
      store.close();
      rmSync(directory, { recursive: true, force: true });
    });
    store.upsertBackend({
      id: "managed-model-backend",
      adapterKind: "fixture",
      instanceGeneration: 0,
      displayName: "Managed model Backend",
      version: "1",
      health: "healthy",
      installationState: "installed",
      authenticationState: "authenticated",
      capabilities: new Map([["provider.managed_catalog", { key: "provider.managed_catalog", supported: true }]]),
      models: [],
      tools: [],
      diagnostics: []
    });
    store.setSetting("service", "orchestrator", "settings.model_access.managed-model-backend", {
      disabledModels: [{ providerId: "managed-provider", modelId: "disabled-model" }]
    });
    const provider = {
      backendId: "managed-model-backend",
      credentialOrigin: "",
      provider: {
        id: "managed-provider",
        api: "openai-responses",
        models: [{ id: "disabled-model", name: "Disabled model" }]
      },
      displayName: "Managed Provider",
      kind: "api_key",
      credentialReferenceIds: [],
      enabled: true,
      supportsLogin: false,
      supportsLogout: false,
      supportsRefresh: false,
      authenticationState: "authenticated",
      version: 1n,
      updatedAt: 1
    };
    const services = createConnectServices(stubApplication({
      store,
      providers: { list: () => [provider], listConfigurations: () => [providerConfiguration(provider)] },
      connections: { authenticate: () => ({ id: "connection-owner-model-catalog", authKeyDigest: "digest", state: "active" }) }
    }));

    const response = await invoke(services.event.getSnapshot, {}, context()) as { snapshot?: contract.Snapshot };

    expect(store.getBackend("managed-model-backend").descriptor.models).toEqual([]);
    expect(response.snapshot?.models.map(model => model.selectionAliasKey)).toEqual([undefined]);
    expect(response.snapshot?.models).toContainEqual(expect.objectContaining({
      backendId: "managed-model-backend",
      key: expect.objectContaining({ providerId: "managed-provider", modelId: "disabled-model" })
    }));
  });

  it("serves bounded owner usage history and exact model price overrides from durable state", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.UTC(2026, 7, 25, 12));
    cleanups.push(() => clock.mockRestore());
    const directory = mkdtempSync(join(tmpdir(), "joko-connect-usage-history-"));
    const store = new OperationalStore(join(directory, "orchestrator.db"));
    cleanups.push(() => {
      store.close();
      rmSync(directory, { recursive: true, force: true });
    });
    store.upsertBackend({
      id: "backend-usage",
      adapterKind: "fixture",
      instanceGeneration: 0,
      displayName: "Usage Backend",
      version: "test",
      health: "healthy",
      installationState: "installed",
      authenticationState: "authenticated",
      capabilities: new Map(),
      models: [{
        providerId: "provider-usage",
        modelId: "model-usage",
        displayName: "Usage model",
        api: "openai-responses",
        contextWindow: 32_000,
        maxOutputTokens: 4_000,
        supportsImages: false,
        thinkingLevels: [],
        cost: { input: 2, output: 6, cacheRead: 0.2, cacheWrite: 2 }
      }],
      tools: [],
      diagnostics: []
    });
    store.upsertBackend({
      id: "backend-usage-secondary",
      adapterKind: "fixture",
      instanceGeneration: 0,
      displayName: "Secondary usage Backend",
      version: "test",
      health: "healthy",
      installationState: "installed",
      authenticationState: "authenticated",
      capabilities: new Map(),
      models: [{
        providerId: "provider-usage",
        modelId: "model-usage",
        displayName: "Secondary usage model",
        api: "openai-responses",
        contextWindow: 32_000,
        maxOutputTokens: 4_000,
        supportsImages: false,
        thinkingLevels: [],
        cost: { input: 11, output: 19, cacheRead: 1, cacheWrite: 11 }
      }],
      tools: [],
      diagnostics: []
    });
    store.upsertTarget({
      id: "target-usage",
      backendId: "backend-usage",
      displayName: "Usage project",
      workspaceRoot: "D:/usage",
      managed: false,
      trusted: true
    });
    store.upsertTarget({
      id: "target-usage-secondary",
      backendId: "backend-usage-secondary",
      displayName: "Secondary usage project",
      workspaceRoot: "D:/usage-secondary",
      managed: false,
      trusted: true
    });
    store.createSession({
      id: "session-usage",
      backendId: "backend-usage",
      targetId: "target-usage",
      title: "Usage task",
      binding: { opaqueRef: "native/usage.jsonl", generation: 0 },
      pinned: false,
      archived: false,
      permissionMode: "ask",
      planMode: false,
      providerId: "provider-usage",
      modelId: "model-usage",
      fastMode: false,
      createdAt: 1,
      updatedAt: 1
    });
    store.createSession({
      id: "session-usage-old",
      backendId: "backend-usage",
      targetId: "target-usage",
      title: "Older usage task",
      binding: { opaqueRef: "native/usage-old.jsonl", generation: 0 },
      pinned: false,
      archived: false,
      permissionMode: "ask",
      planMode: false,
      providerId: "provider-usage",
      modelId: "model-usage",
      fastMode: false,
      createdAt: 1,
      updatedAt: 1
    });
    store.createSession({
      id: "session-usage-secondary",
      backendId: "backend-usage-secondary",
      targetId: "target-usage-secondary",
      title: "Secondary usage task",
      binding: { opaqueRef: "native/usage-secondary.jsonl", generation: 0 },
      pinned: false,
      archived: false,
      permissionMode: "ask",
      planMode: false,
      providerId: "provider-usage",
      modelId: "model-usage",
      fastMode: false,
      createdAt: 1,
      updatedAt: 1
    });
    store.recordUsageObservation({
      ownerId: "orchestrator-usage-owner",
      sessionId: "session-usage-old",
      sourceId: "session-runtime",
      generation: 0,
      backendId: "backend-usage",
      providerId: "provider-usage",
      modelId: "model-usage",
      measuredAt: Date.UTC(2026, 6, 1, 12),
      inputTokens: 100,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 100,
      costRates: { inputMicrosPerMillion: 2_000_000, outputMicrosPerMillion: 6_000_000 },
      currencyCode: "USD"
    });
    const observe = (inputTokens: number, outputTokens: number, measuredAt: number) => store.recordUsageObservation({
      ownerId: "orchestrator-usage-owner",
      sessionId: "session-usage",
      sourceId: "session-runtime",
      generation: 0,
      backendId: "backend-usage",
      providerId: "provider-usage",
      modelId: "model-usage",
      measuredAt,
      inputTokens,
      outputTokens,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: inputTokens + outputTokens,
      costRates: {
        inputMicrosPerMillion: 2_000_000,
        outputMicrosPerMillion: 6_000_000,
        cacheReadMicrosPerMillion: 200_000,
        cacheWriteMicrosPerMillion: 2_000_000
      },
      currencyCode: "USD"
    });
    observe(20, 5, Date.UTC(2026, 7, 23, 12));
    observe(30, 8, Date.UTC(2026, 7, 24, 12));
    store.recordUsageObservation({
      ownerId: "orchestrator-usage-owner",
      sessionId: "session-usage-secondary",
      sourceId: "session-runtime",
      generation: 0,
      backendId: "backend-usage-secondary",
      providerId: "provider-usage",
      modelId: "model-usage",
      measuredAt: Date.UTC(2026, 7, 24, 12),
      inputTokens: 17,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 17,
      costRates: { inputMicrosPerMillion: 11_000_000, outputMicrosPerMillion: 19_000_000 },
      currencyCode: "USD"
    });
    const authenticate = vi.fn(() => ({ id: "connection-usage-history", authKeyDigest: "digest", state: "active" }));
    const services = createConnectServices(stubApplication({
      store,
      connections: { authenticate },
      serverId: "orchestrator-usage-owner"
    }));

    const response = await invoke(services.backend.getUsageHistory, {
      days: 60,
      backendId: "backend-usage",
      providerId: "provider-usage"
    }, context()) as { history?: contract.UsageHistory };
    expect(response.history?.days).toHaveLength(60);
    expect(response.history?.last30Days?.usage?.totalTokens).toBe(38n);
    expect(response.history?.models[0]?.backendId).toBe("backend-usage");
    expect(response.history?.models[0]?.model).toMatchObject({ providerId: "provider-usage", modelId: "model-usage" });
    expect(response.history?.models[0]?.usage?.totalTokens).toBe(38n);
    expect(response.history?.models[0]?.currencyTotals[0]?.usage?.costMicros).toBe(108n);
    expect(response.history?.currentStreakDays).toBe(2);
    expect(response.history?.longestStreakDays).toBe(2);
    const globalResponse = await invoke(services.backend.getUsageHistory, {
      days: 60,
      backendId: "",
      providerId: ""
    }, context()) as {
      history?: contract.UsageHistory;
    };
    expect(globalResponse.history?.models.map((summary) => ({
      backendId: summary.backendId,
      providerId: summary.model?.providerId,
      modelId: summary.model?.modelId,
      totalTokens: summary.usage?.totalTokens
    }))).toEqual([
      { backendId: "backend-usage", providerId: "provider-usage", modelId: "model-usage", totalTokens: 38n },
      { backendId: "backend-usage-secondary", providerId: "provider-usage", modelId: "model-usage", totalTokens: 17n }
    ]);
    const report = await invoke(services.backend.getUsageReport, create(contract.GetUsageReportRequestSchema, {
      group: contract.UsageReportGroup.MODEL, providerId: "provider-usage", modelId: "model-usage", page: { pageSize: 1 }
    }), context()) as contract.GetUsageReportResponse;
    expect(report.summary?.usage?.totalTokens).toBe(155n);
    expect(report.page?.totalSize).toBe(2n);
    expect(report.entries).toHaveLength(1);
    expect(report.entries[0]).toMatchObject({ backendId: "backend-usage", providerId: "provider-usage", modelId: "model-usage", referenceAvailable: false });
    const nextReport = await invoke(services.backend.getUsageReport, create(contract.GetUsageReportRequestSchema, {
      group: contract.UsageReportGroup.MODEL, providerId: "provider-usage", modelId: "model-usage", page: { pageSize: 1, pageToken: report.page!.nextPageToken }
    }), context()) as contract.GetUsageReportResponse;
    expect(nextReport.entries[0]?.backendId).toBe("backend-usage-secondary");
    expect(nextReport.page?.nextPageToken).toBe("");
    const noUsage = await invoke(services.backend.getUsageReport, create(contract.GetUsageReportRequestSchema, {
      group: contract.UsageReportGroup.TASK, providerId: "removed-provider"
    }), context()) as contract.GetUsageReportResponse;
    expect(noUsage.entries).toEqual([]);
    await expect(invoke(services.backend.getUsageHistory, { days: 367 }, context())).rejects.toMatchObject({ code: Code.InvalidArgument });

    const reference = await invoke(services.backend.getModelPriceOverride, {
      backendId: "backend-usage",
      providerId: "provider-usage",
      modelId: "model-usage"
    }, context()) as { price?: contract.ModelPriceOverrideView };
    expect(reference.price?.reference).toMatchObject({
      currency: contract.ModelPriceCurrency.USD,
      inputCostMicrosPerMillion: 2_000_000n,
      outputCostMicrosPerMillion: 6_000_000n
    });
    const changed = await invoke(services.backend.setModelPriceOverride, {
      backendId: "backend-usage",
      providerId: "provider-usage",
      modelId: "model-usage",
      desired: create(contract.ModelPriceQuoteSchema, {
        currency: contract.ModelPriceCurrency.CNY,
        inputCostMicrosPerMillion: 7_000_000n,
        outputCostMicrosPerMillion: 20_000_000n,
        cacheReadCostMicrosPerMillion: 700_000n
      })
    }, context()) as { price?: contract.ModelPriceOverrideView };
    expect(changed.price?.effective).toMatchObject({
      currency: contract.ModelPriceCurrency.CNY,
      inputCostMicrosPerMillion: 7_000_000n,
      cacheReadCostMicrosPerMillion: 700_000n
    });
    expect(changed.price?.override).toBeDefined();
    const catalog = await invoke(services.backend.listModels, { backendId: "", providerId: "" }, context()) as contract.ListModelsResponse;
    const ownerModel = catalog.models.find(model => model.backendId === "backend-usage");
    expect(ownerModel?.ownerPriceOverride).toMatchObject({ currency: contract.ModelPriceCurrency.CNY, inputCostMicrosPerMillion: 7_000_000n });
    expect(ownerModel?.inputCostMicrosPerMillion).toBe(2_000_000n);
    expect(ownerModel?.currencyCode).toBe("USD");
    expect(catalog.models.find(model => model.backendId === "backend-usage-secondary")?.ownerPriceOverride).toBeUndefined();
    const isolated = await invoke(services.backend.getModelPriceOverride, {
      backendId: "backend-usage-secondary",
      providerId: "provider-usage",
      modelId: "model-usage"
    }, context()) as { price?: contract.ModelPriceOverrideView };
    expect(isolated.price).toMatchObject({ backendId: "backend-usage-secondary", override: undefined });
    expect(isolated.price?.effective).toMatchObject({
      currency: contract.ModelPriceCurrency.USD,
      inputCostMicrosPerMillion: 11_000_000n,
      outputCostMicrosPerMillion: 19_000_000n
    });
    const reset = await invoke(services.backend.resetModelPriceOverride, {
      backendId: "backend-usage",
      providerId: "provider-usage",
      modelId: "model-usage"
    }, context()) as { price?: contract.ModelPriceOverrideView };
    expect(reset.price?.override).toBeUndefined();
    expect(reset.price?.effective?.currency).toBe(contract.ModelPriceCurrency.USD);
    const resetCatalog = await invoke(services.backend.listModels, { backendId: "backend-usage", providerId: "" }, context()) as contract.ListModelsResponse;
    expect(resetCatalog.models[0]?.ownerPriceOverride).toBeUndefined();
    const sparse = await invoke(services.backend.setModelPriceOverride, {
      backendId: "backend-usage", providerId: "provider-usage", modelId: "model-usage",
      desired: create(contract.ModelPriceQuoteSchema, { currency: contract.ModelPriceCurrency.USD,
        inputCostMicrosPerMillion: 3_000_000n, outputCostMicrosPerMillion: 6_000_000n, cacheWriteCostMicrosPerMillion: 2_000_000n })
    }, context()) as { price?: contract.ModelPriceOverrideView };
    expect(sparse.price?.override).toMatchObject({ inputCostMicrosPerMillion: 3_000_000n, clearCacheRead: true });
    expect(sparse.price?.override?.outputCostMicrosPerMillion).toBeUndefined();
    expect(sparse.price?.override?.currency).toBeUndefined();
    const changedBackend = store.getBackend("backend-usage").descriptor;
    store.upsertBackend({ ...changedBackend, models: changedBackend.models.map(model => ({ ...model,
      cost: { input: 4, output: 12, cacheRead: 0.4, cacheWrite: 4 } })) });
    const refreshed = await invoke(services.backend.getModelPriceOverride, {
      backendId: "backend-usage", providerId: "provider-usage", modelId: "model-usage"
    }, context()) as { price?: contract.ModelPriceOverrideView };
    expect(refreshed.price).toMatchObject({ conflict: true, effective: { inputCostMicrosPerMillion: 3_000_000n,
      outputCostMicrosPerMillion: 12_000_000n, cacheWriteCostMicrosPerMillion: 4_000_000n } });
    expect(refreshed.price?.effective?.cacheReadCostMicrosPerMillion).toBeUndefined();
    const accepted = await invoke(services.backend.setModelPriceOverride, {
      backendId: "backend-usage", providerId: "provider-usage", modelId: "model-usage", desired: refreshed.price!.effective
    }, context()) as { price?: contract.ModelPriceOverrideView };
    expect(accepted.price?.conflict).toBe(false);
    expect(authenticate).toHaveBeenCalled();
  });

  it("validates usage Provider ownership within the requested Backend instance", async () => {
    const directory = mkdtempSync(join(tmpdir(), "joko-connect-usage-provider-scope-"));
    const store = new OperationalStore(join(directory, "orchestrator.db"));
    cleanups.push(() => {
      store.close();
      rmSync(directory, { recursive: true, force: true });
    });
    const backend = (id: string, managedCatalog: boolean) => store.upsertBackend({
      id,
      adapterKind: "fixture",
      instanceGeneration: 0,
      displayName: id,
      version: "test",
      health: "healthy",
      installationState: "installed",
      authenticationState: "authenticated",
      capabilities: managedCatalog
        ? new Map([["provider.managed_catalog", { key: "provider.managed_catalog", supported: true }]])
        : new Map(),
      models: [],
      tools: [],
      diagnostics: []
    });
    backend("backend-native-unrelated", false);
    backend("backend-managed-owner", true);
    const providers = {
      list: () => [{ provider: { id: "shared-provider" }, kind: "api_key" }]
    };
    const services = createConnectServices(stubApplication({
      store,
      providers,
      connections: { authenticate: () => ({ id: "connection-usage-provider-scope", authKeyDigest: "digest", state: "active" }) }
    }));

    await expect(invoke(services.backend.getUsageHistory, {
      days: 30,
      backendId: "backend-native-unrelated",
      providerId: "shared-provider"
    }, context())).rejects.toMatchObject({
      name: "NotFoundError",
      resource: "Provider",
      id: "shared-provider"
    });
    await expect(invoke(services.backend.getUsageHistory, {
      days: 30,
      backendId: "backend-managed-owner",
      providerId: "shared-provider"
    }, context())).resolves.toMatchObject({ history: { models: [] } });
  });

  it("maps live Backend commands through SessionService without resource inference", async () => {
    const connection = { id: "connection-runtime-commands", authKeyDigest: "digest", state: "active" };
    const authenticate = vi.fn(() => connection);
    const fence = vi.fn();
    const getCommands = vi.fn(async () => [
      { name: "review", description: "Review this change", source: "extension" as const, path: "extensions/review.ts", loaded: true, inputMode: "text" as const },
      { name: "plan", description: "Open a plan", source: "prompt" as const, loaded: false, inputMode: "text" as const }
    ]);
    const services = createConnectServices(stubApplication({
      connections: { authenticate, fence },
      sessionHost: { getCommands }
    }));

    const response = await invoke(services.session.listRuntimeCommands, {
      sessionId: "session-runtime-commands"
    }, context()) as { commands: readonly contract.RuntimeCommand[] };

    expect(getCommands).toHaveBeenCalledExactlyOnceWith("session-runtime-commands");
    expect(authenticate).toHaveBeenCalledTimes(2);
    expect(fence).toHaveBeenCalledExactlyOnceWith(connection);
    expect(response.commands).toHaveLength(2);
    expect(response.commands[0]).toMatchObject({
      sessionId: "session-runtime-commands",
      name: "review",
      description: "Review this change",
      source: contract.RuntimeCommandSource.EXTENSION,
      resourceId: "",
      inputMode: contract.RuntimeCommandInputMode.TEXT,
      loaded: true
    });
    expect(response.commands[0]?.commandId).toMatch(/^[a-f0-9]{64}$/u);
    expect(response.commands[1]).toMatchObject({
      sessionId: "session-runtime-commands",
      name: "plan",
      source: contract.RuntimeCommandSource.PROMPT,
      inputMode: contract.RuntimeCommandInputMode.TEXT,
      loaded: false
    });
  });

  it("returns only exact loaded resources from the generation produced by first activation", async () => {
    let generation = 1;
    const getResources = vi.fn(async (_sessionId: string) => {
      generation = 2;
      return [{
        id: "prompt-one",
        kind: "prompt" as const,
        name: "Release notes",
        version: "1.2.3",
        source: "managed",
        state: "loaded" as const,
        revision: "sha256:revision-one",
        resourceVersion: 7n,
        runtimeGeneration: 2
      }, {
        id: "approved-only",
        kind: "skill" as const,
        name: "Not loaded",
        source: "managed",
        state: "approved" as const,
        revision: "sha256:revision-two",
        resourceVersion: 8n,
        runtimePath: "C:\\runtime\\resources\\skill",
        runtimeGeneration: 2
      }, {
        id: " invalid-id",
        kind: "prompt" as const,
        name: "Invalid identity",
        source: "managed",
        state: "loaded" as const,
        revision: "sha256:revision-three",
        resourceVersion: 9n,
        runtimePath: "C:\\runtime\\resources\\invalid.md",
        runtimeGeneration: 2
      }, {
        id: "overflow-version",
        kind: "prompt" as const,
        name: "Invalid version",
        source: "managed",
        state: "loaded" as const,
        revision: "sha256:revision-four",
        resourceVersion: 18_446_744_073_709_551_616n,
        runtimePath: "C:\\runtime\\resources\\overflow.md",
        runtimeGeneration: 2
      }];
    });
    const services = createConnectServices(stubApplication({
      connections: { authenticate: () => ({ id: "connection-session-resources", authKeyDigest: "digest", state: "active" }), fence: () => undefined },
      store: {
        getSession: () => ({ descriptor: { binding: { generation } } })
      },
      sessionHost: { getSessionResourceCatalog: async (sessionId: string) => ({ resources: await getResources(sessionId),
        runtimeGeneration: generation, assertCurrent: () => undefined }) }
    }));

    const response = await invoke(services.session.listSessionResources, {
      sessionId: "session-resources"
    }, context()) as { resources: readonly contract.SessionResource[] };

    expect(getResources).toHaveBeenCalledExactlyOnceWith("session-resources");
    expect(response.resources).toEqual([expect.objectContaining({
      sessionId: "session-resources",
      resourceId: "prompt-one",
      kind: contract.ResourceKind.PROMPT_TEMPLATE,
      name: "Release notes",
      version: "1.2.3",
      discoveredRevision: "sha256:revision-one",
      resourceVersion: 7n,
      runtimeGeneration: 2n
    })]);
  });

  it.each(["revoke", "replace", "cancel", "catalog"] as const)("C109 suppresses a resource directory after awaited %s retirement", async retirement => {
    const connections = revocableConnections();
    let owner = connections.authenticated;
    let release!: () => void;
    let entered = false;
    let catalogCurrent = true;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const assertCurrent = vi.fn(() => { if (!catalogCurrent) throw new ConnectError("The task resource observation retired.", Code.Aborted); });
    const services = createConnectServices(stubApplication({ connections: { ...connections,
      authenticate: () => { connections.authenticate(); return owner; } }, sessionHost: { getSessionResourceCatalog: async () => {
        entered = true; await gate; return { resources: [], runtimeGeneration: 2, assertCurrent };
      } } }));
    const controller = new AbortController();
    const pending = invoke(services.session.listSessionResources, { sessionId: "catalog-session" }, context(controller.signal));
    expect(entered).toBe(true);
    if (retirement === "revoke") connections.revoke();
    else if (retirement === "replace") owner = { ...owner, id: "replacement-connection" };
    else if (retirement === "cancel") controller.abort();
    else catalogCurrent = false;
    const rejected = retirement === "cancel" ? expect(pending).rejects.toMatchObject({ name: "AbortError" })
      : expect(pending).rejects.toMatchObject({ code: retirement === "catalog" ? Code.Aborted : Code.Unauthenticated });
    release(); await rejected;
    expect(assertCurrent).toHaveBeenCalledTimes(retirement === "catalog" ? 1 : 0);
  });

  it.each(["revoke", "replace", "cancel"] as const)("suppresses an awaited command directory after %s retirement", async retirement => {
    const connections = revocableConnections();
    let owner = connections.authenticated;
    let release!: () => void;
    let entered = false;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const services = createConnectServices(stubApplication({ connections: { ...connections,
      authenticate: () => { connections.authenticate(); return owner; } }, sessionHost: { getCommands: async () => {
        entered = true; await gate; return [];
      } } }));
    const controller = new AbortController();
    const pending = invoke(services.session.listRuntimeCommands, { sessionId: "catalog-session" }, context(controller.signal));
    expect(entered).toBe(true);
    if (retirement === "revoke") connections.revoke();
    else if (retirement === "replace") owner = { ...owner, id: "replacement-connection" };
    else controller.abort();
    const rejected = retirement === "cancel" ? expect(pending).rejects.toMatchObject({ name: "AbortError" })
      : expect(pending).rejects.toMatchObject({ code: Code.Unauthenticated });
    release(); await rejected;
    expect(connections.fence).not.toHaveBeenCalled();
  });

  it("maps authenticated owner-wide visible message search without Backend branching", async () => {
    const authenticate = vi.fn(() => ({
      id: "connection-message-search",
      authKeyDigest: "digest",
      state: "active"
    }));
    const searchSessionMessages = vi.fn(() => ({
      matches: [{
        sessionId: "session-search",
        targetId: "target-search",
        eventId: "event-search",
        timelineItemId: "entry-search",
        role: "assistant" as const,
        kind: "text_message" as const,
        snippet: "Visible release plan",
        createdAt: 1_234,
        score: 0.75
      }],
      nextPageToken: "next-message-page",
      totalSize: 3,
      revision: 9n
    }));
    const validateSessionMessageSearch = vi.fn(() => ({ query: "release plan", useSemantic: false }));
    const services = createConnectServices(stubApplication({
      connections: { authenticate },
      store: { searchSessionMessages, validateSessionMessageSearch }
    }));

    const response = await invoke(services.session.searchSessionMessages, {
      scope: { case: "owner", value: { $typeName: "joko.v1.OwnerSessionMessageSearchScope" } },
      query: "release plan",
      page: { pageSize: 1, pageToken: "" },
      filters: {
        targetIds: { values: ["target-search"] },
        sessionIds: { values: ["session-search"] },
        backendIds: { values: ["backend-search"] },
        taskSource: { case: "installationId", value: "site-one" },
        sessionStatus: contract.SessionMessageSearchSessionStatus.ARCHIVED,
        sessionActivityFrom: { seconds: 12n, nanos: 345_000_000 },
        messageCreatedFrom: { seconds: 10n, nanos: 0 },
        messageCreatedBefore: { seconds: 20n, nanos: 0 }
      }
    }, context()) as contract.SearchSessionMessagesResponse;

    expect(authenticate).toHaveBeenCalledOnce();
    expect(searchSessionMessages).toHaveBeenCalledExactlyOnceWith({
      scope: { owner: true },
      query: "release plan",
      filters: {
        targetIds: ["target-search"],
        sessionIds: ["session-search"],
        backendIds: ["backend-search"],
        taskSource: { installationId: "site-one" },
        sessionStatus: "archived",
        sessionActivityFrom: 12_345,
        messageCreatedFrom: 10_000,
        messageCreatedBefore: 20_000
      },
      limit: 1,
      semanticSkipReason: "Semantic retrieval is unavailable on this Orchestrator node; keyword search was used."
    });
    expect(response.matches).toEqual([expect.objectContaining({
      sessionId: "session-search",
      eventId: "event-search",
      timelineItemId: "entry-search",
      role: contract.SessionMessageSearchRole.ASSISTANT,
      kind: contract.SessionMessageSearchKind.TEXT_MESSAGE,
      snippet: "Visible release plan",
      score: 0.75
    })]);
    expect(response.page).toMatchObject({ nextPageToken: "next-message-page", totalSize: 3n });
    expect(response.revision?.value).toBe(9n);
    expect(response.taskSourceApplied).toBe(true);
    expect(response.querySyntaxVersion).toBe(contract.CONVERSATION_SEARCH_QUERY_SYNTAX_VERSION);

    const multi = await invoke(services.session.searchSessionMessages, {
      scope: { case: "owner", value: { $typeName: "joko.v1.OwnerSessionMessageSearchScope" } },
      query: "release plan",
      filters: { taskSource: { case: "installationIds", value: { values: ["first", "second"] } } }
    }, context()) as contract.SearchSessionMessagesResponse;
    expect(searchSessionMessages).toHaveBeenLastCalledWith(expect.objectContaining({
      filters: { taskSource: { installationIds: ["first", "second"] } }
    }));
    expect(multi.taskSourceApplied).toBe(true);

    await expect(invoke(services.session.searchSessionMessages, {
      scope: { case: undefined },
      query: "release plan"
    }, context())).rejects.toMatchObject({ code: Code.InvalidArgument });
  });

  it("validates and redacts message-search input before semantic Provider dispatch", async () => {
    const embedQuery = vi.fn(async (query: string) => {
      expect(query).toBe("find [REDACTED] now");
      return { skipReason: "keyword fallback" };
    });
    const validateSessionMessageSearch = vi.fn((input: { readonly query: string }) => {
      if (input.query.length > 256) throw new StoreError("Message search query exceeds 256 characters.");
      return { query: "find [REDACTED] now", useSemantic: true };
    });
    const searchSessionMessages = vi.fn(() => ({
      matches: [],
      totalSize: 0,
      revision: 1n,
      vectorUsed: false,
      poolCapped: false
    }));
    const services = createConnectServices(stubApplication({
      connections: { authenticate: () => ({ id: "connection-search-order", authKeyDigest: "digest", state: "active" }) },
      store: { validateSessionMessageSearch, searchSessionMessages },
      messageSearch: {
        status: () => ({
          enabled: true,
          vectorAvailable: true,
          providerId: "embedding-provider",
          providerGenerationId: "embedding-generation-1",
          modelId: "voyage/voyage-4",
          dimensions: 1024,
          pendingCount: 0,
          runningCount: 0,
          doneCount: 1,
          failedCount: 0
        }),
        embedQuery
      }
    }));

    await invoke(services.session.searchSessionMessages, {
      scope: { case: "owner", value: { $typeName: "joko.v1.OwnerSessionMessageSearchScope" } },
      query: "find sk-abcdefghijklmnop now",
      semanticMode: contract.SessionMessageSearchSemanticMode.HYBRID
    }, context());
    expect(embedQuery).toHaveBeenCalledOnce();
    expect(searchSessionMessages).toHaveBeenCalledWith(expect.objectContaining({
      query: "find [REDACTED] now",
      retrievalProviderId: "embedding-provider",
      retrievalProviderGenerationId: "embedding-generation-1",
      retrievalModelId: "voyage/voyage-4"
    }));

    await expect(invoke(services.session.searchSessionMessages, {
      scope: { case: "owner", value: { $typeName: "joko.v1.OwnerSessionMessageSearchScope" } },
      query: "x".repeat(257),
      semanticMode: contract.SessionMessageSearchSemanticMode.HYBRID
    }, context())).rejects.toMatchObject({ code: Code.InvalidArgument });

    await expect(invoke(services.session.searchSessionMessages, {
      scope: { case: "owner", value: { $typeName: "joko.v1.OwnerSessionMessageSearchScope" } },
      query: "valid",
      semanticMode: 999 as contract.SessionMessageSearchSemanticMode
    }, context())).rejects.toMatchObject({ code: Code.InvalidArgument });

    await expect(invoke(services.session.searchSessionMessages, {
      scope: { case: "owner", value: { $typeName: "joko.v1.OwnerSessionMessageSearchScope" } },
      query: "valid",
      semanticMode: contract.SessionMessageSearchSemanticMode.HYBRID,
      filters: { sessionStatus: 999 as contract.SessionMessageSearchSessionStatus }
    }, context())).rejects.toMatchObject({ code: Code.InvalidArgument });
    await expect(invoke(services.session.searchSessionMessages, {
      scope: { case: "owner", value: { $typeName: "joko.v1.OwnerSessionMessageSearchScope" } },
      query: "valid",
      semanticMode: contract.SessionMessageSearchSemanticMode.HYBRID,
      filters: { sessionActivityFrom: { seconds: 1n, nanos: 1_000_000_000 } }
    }, context())).rejects.toMatchObject({ code: Code.InvalidArgument });
    expect(embedQuery).toHaveBeenCalledOnce();
  });

  it("skips query embeddings and reports querySyntaxVersion for explicit search syntax", async () => {
    const embedQuery = vi.fn(async () => ({ skipReason: "should never run" }));
    const validateSessionMessageSearch = vi.fn((input: { readonly query: string }) => ({
      query: input.query,
      useSemantic: false
    }));
    const searchSessionMessages = vi.fn((input: { readonly semanticSkipReason?: string }) => ({
      matches: [],
      totalSize: 0,
      revision: 2n,
      vectorUsed: false,
      ...(input.semanticSkipReason === undefined ? {} : { vectorSkipReason: input.semanticSkipReason }),
      poolCapped: false,
      querySyntaxVersion: contract.CONVERSATION_SEARCH_QUERY_SYNTAX_VERSION
    }));
    const services = createConnectServices(stubApplication({
      connections: { authenticate: () => ({ id: "connection-explicit-search", authKeyDigest: "digest", state: "active" }) },
      store: { validateSessionMessageSearch, searchSessionMessages },
      messageSearch: {
        status: () => ({
          enabled: true,
          vectorAvailable: true,
          providerId: "embedding-provider",
          providerGenerationId: "embedding-generation-1",
          modelId: "voyage/voyage-4",
          dimensions: 1024,
          pendingCount: 0,
          runningCount: 0,
          doneCount: 1,
          failedCount: 0
        }),
        embedQuery
      }
    }));

    for (const explicitQuery of ["+ release plan", '"login error"', "“目录太大了”", '""', "+"]) {
      const response = await invoke(services.session.searchSessionMessages, {
        scope: { case: "owner", value: { $typeName: "joko.v1.OwnerSessionMessageSearchScope" } },
        query: explicitQuery,
        semanticMode: contract.SessionMessageSearchSemanticMode.HYBRID
      }, context()) as contract.SearchSessionMessagesResponse;

      expect(response.querySyntaxVersion).toBe(contract.CONVERSATION_SEARCH_QUERY_SYNTAX_VERSION);
      expect(response.vectorUsed).toBe(false);
      expect(response.vectorSkipReason).toBe("Explicit query syntax uses exact keyword verification.");
    }
    expect(embedQuery).not.toHaveBeenCalled();
  });

  it("loads a stable timeline window around a durable Event ID", async () => {
    const events = Array.from({ length: 7 }, (_, index) => persistedStatus(BigInt(index + 1)));
    const services = createConnectServices(stubApplication({
      connections: { authenticate: () => ({ id: "connection-around", authKeyDigest: "digest", state: "active" }) },
      store: {
        listEvents: (query: TestEventQuery) => syntheticEventPage(events.length, query),
        listEventsAround: (_sessionId: string, eventId: string, limit: number) => {
          const center = events.findIndex((event) => event.id === eventId);
          if (center < 0) throw new NotFoundError("Event", eventId);
          const before = Math.floor((limit - 1) / 2);
          let start = Math.max(0, center - before);
          const end = Math.min(events.length, start + limit);
          start = Math.max(0, end - limit);
          return events.slice(start, end);
        },
        health: () => ({ globalCursor: 7n }),
        getSession: () => { throw new NotFoundError("Session", "session-fence"); },
        getTarget: () => { throw new NotFoundError("Target", "target-fence"); }
      }
    }));

    const response = await invoke(services.session.listSessionTimeline, {
      sessionId: "session-fence",
      beforeCursor: undefined,
      limit: 3,
      aroundEventId: "event-4"
    }, context()) as contract.ListSessionTimelineResponse;
    expect(response.events.map((event) => event.eventId)).toEqual(["event-3", "event-4", "event-5"]);
    expect(response.nextBeforeCursor).toBeUndefined();

    const latest = await invoke(services.session.listSessionTimeline, {
      sessionId: "session-fence",
      beforeCursor: undefined,
      limit: 2,
      aroundEventId: ""
    }, context()) as contract.ListSessionTimelineResponse;
    expect(latest.events.map((event) => event.eventId)).toEqual(["event-6", "event-7"]);
    expect(latest.nextBeforeCursor).toBeDefined();
    const preceding = await invoke(services.session.listSessionTimeline, {
      sessionId: "session-fence",
      beforeCursor: latest.nextBeforeCursor,
      limit: 2,
      aroundEventId: ""
    }, context()) as contract.ListSessionTimelineResponse;
    expect(preceding.events.map((event) => event.eventId)).toEqual(["event-4", "event-5"]);

    await expect(invoke(services.session.listSessionTimeline, {
      sessionId: "session-fence",
      beforeCursor: {},
      limit: 3,
      aroundEventId: "event-4"
    }, context())).rejects.toMatchObject({ code: Code.InvalidArgument });
    await expect(invoke(services.session.listSessionTimeline, {
      sessionId: "session-fence",
      beforeCursor: undefined,
      limit: 3,
      aroundEventId: "event-missing"
    }, context())).rejects.toBeInstanceOf(NotFoundError);
  });

  it("keeps the newest timeline Event reachable across the exact Store page boundary", async () => {
    let total = 100_000;
    const queries: TestEventQuery[] = [];
    const services = createConnectServices(stubApplication({
      connections: { authenticate: () => ({ id: "connection-latest", authKeyDigest: "digest", state: "active" }) },
      store: {
        listEvents: (query: TestEventQuery) => {
          queries.push(query);
          return syntheticEventPage(total, query);
        },
        health: () => ({ globalCursor: BigInt(total) }),
        getSession: () => { throw new NotFoundError("Session", "session-fence"); },
        getTarget: () => { throw new NotFoundError("Target", "target-fence"); }
      }
    }));
    const latest = async () => invoke(services.session.listSessionTimeline, {
      sessionId: "session-fence",
      beforeCursor: undefined,
      limit: 1,
      aroundEventId: ""
    }, context()) as Promise<contract.ListSessionTimelineResponse>;

    expect((await latest()).events.map((event) => event.eventId)).toEqual(["event-100000"]);
    total = 100_001;
    const newest = await latest();
    expect(newest.events.map((event) => event.eventId)).toEqual(["event-100001"]);
    const preceding = await invoke(services.session.listSessionTimeline, {
      sessionId: "session-fence",
      beforeCursor: newest.nextBeforeCursor,
      limit: 1,
      aroundEventId: ""
    }, context()) as contract.ListSessionTimelineResponse;
    expect(preceding.events.map((event) => event.eventId)).toEqual(["event-100000"]);
    expect(new Set([...newest.events, ...preceding.events].map((event) => event.eventId)).size).toBe(2);
    expect(queries.slice(-2)).toMatchObject([
      { order: "desc", limit: 2 },
      { order: "desc", limit: 2, beforeCursor: 100_001n }
    ]);
  });

  it("counts Session statistics across 100001 Events and more than 100000 Runs", async () => {
    const eventQueries: TestEventQuery[] = [];
    const durationQueries: Array<{ readonly sessionId?: string }> = [];
    const statisticEvent = (cursor: bigint): PersistedEvent => {
      const base = persistedStatus(cursor);
      const remainder = cursor % 3n;
      return {
        ...base,
        sessionId: "session-statistics-boundary",
        payload: remainder === 1n
          ? { type: "message_complete", role: "assistant", blocks: [] }
          : remainder === 2n
            ? { type: "done", outcome: "completed" }
            : { type: "compaction", compactionId: `compaction-${cursor}`, state: "completed", reason: "manual" }
      };
    };
    const services = createConnectServices(stubApplication({
      connections: { authenticate: () => ({ id: "connection-statistics", authKeyDigest: "digest", state: "active" }) },
      store: {
        getSession: () => ({ descriptor: { id: "session-statistics-boundary" } }),
        findSetting: () => undefined,
        listEvents: (query: TestEventQuery) => {
          eventQueries.push(query);
          return syntheticEventPage(100_001, query, statisticEvent);
        },
        sumRunActiveDuration: (query: { readonly sessionId?: string }) => {
          durationQueries.push(query);
          return 100_001;
        }
      },
      sessionHost: { getTree: async () => ({ roots: [] }) }
    }));

    const response = await invoke(services.session.getSessionStatistics, {
      sessionId: "session-statistics-boundary"
    }, context()) as contract.GetSessionStatisticsResponse;
    expect(response.statistics).toMatchObject({
      messageCount: 33_334n,
      turnCount: 33_334n,
      compactionCount: 33_333n,
      activeDuration: { seconds: 100n, nanos: 1_000_000 }
    });
    expect(eventQueries).toMatchObject([
      { order: "asc", limit: 100_000 },
      { order: "asc", limit: 100_000, afterCursor: 100_000n }
    ]);
    expect(durationQueries).toEqual([{ sessionId: "session-statistics-boundary" }]);
  });

  it("emits a snapshot resume cursor that EventService accepts without a generation reset", async () => {
    const directory = mkdtempSync(join(tmpdir(), "joko-connect-cursor-audit-"));
    const store = new OperationalStore(join(directory, "orchestrator.db"));
    cleanups.push(() => {
      store.close();
      rmSync(directory, { recursive: true, force: true });
    });
    const authenticated = {
      id: "connection-audit",
      name: "Audit",
      authKeyDigest: "digest",
      state: "active" as const,
      pairedAt: 1,
      revision: 1n
    };
    const services = createConnectServices(stubApplication({
      store,
      connections: {
        authenticate: () => authenticated,
        fence: () => authenticated,
        onRevoked: () => () => undefined
      }
    }));
    const snapshotResponse = await invoke(services.event.getSnapshot, {}, context()) as { snapshot?: contract.Snapshot };
    const resumeCursor = snapshotResponse.snapshot?.resumeCursor;
    expect(resumeCursor).toBeDefined();

    const controller = new AbortController();
    controller.abort();
    const streamResult = await invoke(
      services.event.streamEvents,
      { afterCursor: resumeCursor, scope: undefined },
      context(controller.signal)
    ) as IteratorResult<unknown>;

    expect(streamResult.done).toBe(true);
  });

  it("returns the durable Snapshot before a remote code-host refresh settles", async () => {
    const directory = mkdtempSync(join(tmpdir(), "joko-connect-code-host-background-"));
    const store = new OperationalStore(join(directory, "orchestrator.db"));
    cleanups.push(() => {
      store.close();
      rmSync(directory, { recursive: true, force: true });
    });
    store.upsertBackend({
      id: "backend-code-host",
      adapterKind: "fixture",
      instanceGeneration: 0,
      displayName: "Code host fixture",
      version: "test",
      health: "healthy",
      installationState: "installed",
      authenticationState: "authenticated",
      capabilities: new Map(),
      models: [],
      tools: [],
      diagnostics: []
    });
    store.upsertTarget({
      id: "target-code-host",
      backendId: "backend-code-host",
      displayName: "Workspace",
      workspaceRoot: "D:/workspace",
      managed: false,
      trusted: true
    });
    store.createSession({
      id: "session-code-host",
      backendId: "backend-code-host",
      targetId: "target-code-host",
      title: "Review https://github.com/acme/widgets/pull/42",
      binding: { opaqueRef: "opaque:code-host", generation: 1 },
      pinned: false,
      archived: false,
      permissionMode: "ask",
      planMode: false,
      fastMode: false,
      createdAt: 1,
      updatedAt: 1
    });
    let release: (() => void) | undefined;
    const provider: CodeHostProvider = {
      capability: "code-host.pull-request",
      supports: (reference) => reference.host === "github.com",
      getPullRequest: vi.fn<CodeHostProvider["getPullRequest"]>(() => new Promise((resolve) => {
        release = () => resolve({
          state: "open",
          draft: false,
          title: "Background refresh",
          headBranch: "feature/background-refresh",
          unresolvedReviewThreadCount: 2
        });
      }))
    };
    const authenticated = {
      id: "connection-code-host",
      name: "Code host",
      authKeyDigest: "digest",
      state: "active" as const,
      pairedAt: 1,
      revision: 1n
    };
    const services = createConnectServices(stubApplication({
      store,
      codeHostProviders: [provider],
      connections: {
        authenticate: () => authenticated,
        fence: () => authenticated,
        onRevoked: () => () => undefined
      }
    }));

    const snapshot = invoke(services.event.getSnapshot, {}, context());
    const outcome = await Promise.race([
      snapshot.then((value) => ({ kind: "snapshot" as const, value })),
      new Promise<{ readonly kind: "timeout" }>((resolve) => setTimeout(() => resolve({ kind: "timeout" }), 500))
    ]);
    expect(outcome.kind).toBe("snapshot");
    await vi.waitFor(() => expect(provider.getPullRequest).toHaveBeenCalledOnce());
    release?.();
    await vi.waitFor(() => expect(store.findSetting(
      "session",
      "session-code-host",
      "codeHost.pullRequests.v1"
    )?.value).toMatchObject({
      references: [{ projection: { state: "open", unresolvedReviewThreadCount: 2 } }]
    }));
    await Promise.all(Array.from({ length: 20 }, () => invoke(services.event.getSnapshot, {}, context())));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(provider.getPullRequest).toHaveBeenCalledOnce();
  });

  it("applies injected context defaults to a capability-compatible non-specialized Backend", async () => {
    const directory = mkdtempSync(join(tmpdir(), "joko-connect-context-defaults-"));
    const store = new OperationalStore(join(directory, "orchestrator.db"));
    cleanups.push(() => {
      store.close();
      rmSync(directory, { recursive: true, force: true });
    });
    store.upsertBackend({
      id: "backend-context-policy",
      adapterKind: "fixture",
      instanceGeneration: 0,
      displayName: "Context Backend",
      version: "test",
      health: "healthy",
      installationState: "installed",
      authenticationState: "authenticated",
      capabilities: new Map([["context.automatic_policy", {
        key: "context.automatic_policy",
        supported: true
      }]]),
      models: [],
      tools: [],
      diagnostics: []
    });
    store.upsertTarget({
      id: "target-context-policy",
      backendId: "backend-context-policy",
      displayName: "Workspace",
      workspaceRoot: "D:/workspace",
      managed: false,
      trusted: true
    });
    store.createSession({
      id: "session-context-policy",
      backendId: "backend-context-policy",
      targetId: "target-context-policy",
      title: "Context policy",
      binding: { opaqueRef: "opaque:context-policy", generation: 1 },
      pinned: false,
      archived: false,
      permissionMode: "ask",
      planMode: false,
      fastMode: false,
      createdAt: 1,
      updatedAt: 1
    });
    const authenticated = {
      id: "connection-context-policy",
      name: "Context policy",
      authKeyDigest: "digest",
      state: "active" as const,
      pairedAt: 1,
      revision: 1n
    };
    const resolveSessionContextDefaults = vi.fn(() => ({
      autoCompaction: false,
      autoRetry: true
    }));
    const services = createConnectServices(stubApplication({
      store,
      resolveSessionContextDefaults,
      connections: {
        authenticate: () => authenticated,
        fence: () => authenticated,
        onRevoked: () => () => undefined
      }
    }));

    const response = await invoke(services.event.getSnapshot, {}, context()) as { snapshot?: contract.Snapshot };
    const session = response.snapshot?.sessions.find((candidate) => candidate.sessionId === "session-context-policy");
    expect(session?.contextState).toMatchObject({ autoCompaction: false, autoRetry: true });
    expect(response.snapshot?.pi).toBeUndefined();
    expect(resolveSessionContextDefaults).toHaveBeenCalledWith({
      sessionId: "session-context-policy",
      backendId: "backend-context-policy",
      targetId: "target-context-policy"
    });
  });

  it("keeps session_changed projections authoritative across title updates and clears retired runtime state", async () => {
    const directory = mkdtempSync(join(tmpdir(), "joko-connect-session-change-context-"));
    const store = new OperationalStore(join(directory, "orchestrator.db"));
    cleanups.push(() => {
      store.close();
      rmSync(directory, { recursive: true, force: true });
    });
    store.upsertBackend({
      id: "backend-session-change",
      adapterKind: "fixture",
      instanceGeneration: 0,
      displayName: "Session change Backend",
      version: "test",
      health: "healthy",
      installationState: "installed",
      authenticationState: "authenticated",
      capabilities: new Map(),
      models: [],
      tools: [],
      diagnostics: []
    });
    store.upsertTarget({
      id: "target-session-change",
      backendId: "backend-session-change",
      displayName: "Workspace",
      workspaceRoot: "D:/workspace",
      managed: false,
      trusted: true
    });
    store.createSession({
      id: "session-change-context",
      backendId: "backend-session-change",
      targetId: "target-session-change",
      title: "Original",
      binding: { opaqueRef: "opaque:session-change", generation: 4 },
      pinned: false,
      archived: false,
      permissionMode: "ask",
      planMode: false,
      fastMode: false,
      createdAt: 1,
      updatedAt: 1
    });
    store.createRun({
      id: "run-session-change",
      sessionId: "session-change-context",
      source: "user",
      state: "running",
      createdAt: 10,
      startedAt: 10
    });
    store.setSetting("session", "session-change-context", SESSION_RUNTIME_STATE_SETTING_KEY, {
      usage: {
        inputTokens: 80,
        outputTokens: 40,
        cacheReadTokens: 5,
        cacheWriteTokens: 2,
        totalTokens: 127,
        contextTokens: 120,
        contextWindow: 1_000,
        cost: 0.01
      },
      activeNativeEntryId: "leaf-current",
      updatedAt: 20
    });
    store.setSetting(
      "session",
      "session-change-context",
      SESSION_NATIVE_STATE_OBSERVATION_SETTING_KEY,
      nativeStateObservation({
        binding: { opaqueRef: "opaque:session-change", generation: 4 },
        streaming: false,
        compacting: true,
        pendingMessages: 0,
        fastMode: false,
        permissionMode: "ask",
        autoCompaction: true
      }, undefined, 20)
    );
    let defaults: { readonly autoCompaction?: boolean; readonly autoRetry?: boolean } | undefined = {
      autoCompaction: false,
      autoRetry: true
    };
    const authenticated = {
      id: "connection-session-change",
      name: "Session change",
      authKeyDigest: "digest",
      state: "active" as const,
      pairedAt: 1,
      revision: 1n
    };
    const services = createConnectServices(stubApplication({
      store,
      resolveSessionContextDefaults: () => defaults,
      connections: {
        authenticate: () => authenticated,
        fence: () => authenticated,
        onRevoked: () => () => undefined
      }
    }));

    const initial = await invoke(services.event.getSnapshot, {}, context()) as { snapshot?: contract.Snapshot };
    const initialSession = initial.snapshot?.sessions.find((candidate) => candidate.sessionId === "session-change-context");
    expect(initialSession).toMatchObject({
      displayName: "Original",
      state: contract.SessionState.RUNNING,
      nativeBinding: { runtimeAttached: true },
      activeNativeEntryId: "leaf-current",
      context: { usedTokens: 120n, contextWindowTokens: 1_000n },
      contextState: { compacting: true, autoCompaction: true, autoRetry: true }
    });

    store.updateSession("session-change-context", { title: "Renamed" }, undefined, 30);
    const retainedStream = (services.event.streamEvents as unknown as (
      request: object,
      handlerContext: unknown
    ) => AsyncIterable<{ event?: contract.Event }>)({ afterCursor: initial.snapshot?.resumeCursor }, context());
    const retainedIterator = retainedStream[Symbol.asyncIterator]();
    const retained = await retainedIterator.next();
    await retainedIterator.return?.();
    expect(retained.value?.event?.payload?.kind).toMatchObject({
      case: "sessionChanged",
      value: { session: {
        displayName: "Renamed",
        state: contract.SessionState.RUNNING,
        nativeBinding: { runtimeAttached: true },
        activeNativeEntryId: "leaf-current",
        context: { usedTokens: 120n, contextWindowTokens: 1_000n },
        contextState: { compacting: true, autoCompaction: true, autoRetry: true }
      } }
    });

    store.setSetting("session", "session-change-context", SESSION_RUNTIME_STATE_SETTING_KEY, { updatedAt: 40 });
    store.setSetting(
      "session",
      "session-change-context",
      SESSION_NATIVE_STATE_OBSERVATION_SETTING_KEY,
      nativeStateObservation({
        binding: { opaqueRef: "opaque:session-change", generation: 4 },
        streaming: false,
        compacting: false,
        pendingMessages: 0,
        fastMode: false,
        permissionMode: "ask",
        autoCompaction: false,
        autoRetry: false
      }, undefined, 40)
    );
    defaults = { autoCompaction: false, autoRetry: false };
    store.updateRunState({
      runId: "run-session-change",
      state: "completed",
      endedAt: 40,
      traceId: "run-session-change:completed",
      suppressTerminalAttention: true
    });
    const beforeClearTitle = store.health().globalCursor;
    store.updateSession("session-change-context", { title: "Cleared" }, undefined, 50);
    const clearedStream = (services.event.streamEvents as unknown as (
      request: object,
      handlerContext: unknown
    ) => AsyncIterable<{ event?: contract.Event }>)(
      {
        afterCursor: toProtoEventCursor(
          beforeClearTitle,
          initial.snapshot?.resumeCursor?.generation ?? 0n,
          50
        )
      },
      context()
    );
    const clearedIterator = clearedStream[Symbol.asyncIterator]();
    const cleared = await clearedIterator.next();
    await clearedIterator.return?.();
    const clearedSession = cleared.value?.event?.payload?.kind.case === "sessionChanged"
      ? cleared.value.event.payload.kind.value.session
      : undefined;
    expect(clearedSession).toMatchObject({
      displayName: "Cleared",
      state: contract.SessionState.IDLE,
      nativeBinding: { runtimeAttached: false },
      activeNativeEntryId: "",
      contextState: { compacting: false, autoCompaction: false, autoRetry: false }
    });
    expect(clearedSession?.context).toBeUndefined();
  });

  it("pages durable Pi history past 100000 Events and binds completeness to the current generation", async () => {
    const directory = mkdtempSync(join(tmpdir(), "joko-connect-pi-history-boundary-"));
    const store = new OperationalStore(join(directory, "orchestrator.db"));
    cleanups.push(() => {
      store.close();
      rmSync(directory, { recursive: true, force: true });
    });
    store.upsertBackend({
      id: "pi",
      adapterKind: "fixture",
      instanceGeneration: 0,
      displayName: "Pi",
      version: "test",
      health: "healthy",
      installationState: "installed",
      authenticationState: "authenticated",
      capabilities: new Map(),
      models: [],
      tools: [],
      diagnostics: []
    });
    store.upsertTarget({
      id: "target-pi-history",
      backendId: "pi",
      displayName: "Workspace",
      workspaceRoot: "D:/workspace",
      managed: false,
      trusted: true
    });
    store.createSession({
      id: "session-pi-history",
      backendId: "pi",
      targetId: "target-pi-history",
      title: "History",
      binding: { opaqueRef: "opaque:pi-history", generation: 7 },
      pinned: false,
      archived: false,
      permissionMode: "ask",
      planMode: false,
      fastMode: false,
      createdAt: 1,
      updatedAt: 1
    });
    let markerGeneration = 7;
    const historyEvent = (cursor: bigint): PersistedEvent => {
      const base = {
        ...persistedStatus(cursor),
        backendId: "pi",
        targetId: "target-pi-history",
        sessionId: "session-pi-history",
        generation: 7
      };
      if (cursor === 1n) {
        return {
          ...base,
          generation: markerGeneration,
          payload: { type: "native_session_changed", opaqueRef: "opaque:pi-history", leafId: "native-entry-10000" }
        };
      }
      if (cursor === 89_999n || cursor === 90_000n) {
        const first = cursor === 89_999n;
        return {
          ...base,
          payload: { type: "status", key: "native-history-cycle", text: first ? "cycle a" : "cycle b" },
          pi: {
            rpcEventType: "message",
            entryId: first ? "cycle-a" : "cycle-b",
            parentEntryId: first ? "cycle-b" : "cycle-a",
            payload: { case: "diagnostic", value: {} }
          } as unknown as NonNullable<PersistedEvent["pi"]>,
          metadata: { namespace: "pi.native_history", fields: { nativeReference: "opaque:pi-history" } }
        };
      }
      if (cursor >= 90_001n) {
        const ordinal = Number(cursor - 90_001n);
        const entryId = `native-entry-${ordinal}`;
        return {
          ...base,
          payload: cursor === 100_001n
            ? { type: "message_complete", role: "assistant", blocks: [{ kind: "text", text: "tail" }] }
            : { type: "status", key: "native-history", text: `entry ${ordinal}` },
          pi: {
            rpcEventType: "message",
            entryId,
            ...(ordinal === 0 ? {} : { parentEntryId: `native-entry-${ordinal - 1}` }),
            payload: { case: "diagnostic", value: {} }
          } as unknown as NonNullable<PersistedEvent["pi"]>,
          metadata: { namespace: "pi.native_history", fields: { nativeReference: "opaque:pi-history" } }
        };
      }
      return base;
    };
    const listEvents = vi.spyOn(store, "listEvents").mockImplementation((query = {}) =>
      syntheticEventPage(100_001, query, historyEvent)
    );
    const adapter = new PiBackendAdapter({
      agentHome: join(directory, "agent-home"),
      sessionRoot: join(directory, "sessions")
    });
    const authenticated = { id: "connection-pi-history", authKeyDigest: "digest", state: "active" as const };
    const services = createConnectServices(stubApplication({
      store,
      adapters: [adapter],
      connections: {
        authenticate: () => authenticated,
        fence: () => authenticated,
        onRevoked: () => () => undefined
      },
      sessionHost: { listNativeSessions: async () => [] }
    }));
    const snapshotSession = async () => {
      const response = await invoke(services.event.getSnapshot, {}, context()) as { snapshot?: contract.Snapshot };
      return response.snapshot?.pi?.sessions.find((session) => session.productSessionId === "session-pi-history");
    };

    try {
      const complete = await snapshotSession();
      expect(complete).toMatchObject({
        messages: [expect.objectContaining({ nativeEntryId: "native-entry-10000" })],
        messagesComplete: true,
        entriesComplete: true
      });
      expect(complete?.entries).toHaveLength(10_003);
      expect(complete?.entries.slice(0, 2).map((entry) => entry.entryId)).toEqual(["cycle-a", "cycle-b"]);
      const completeTreeRoots = contract.piSessionTreeRoots(complete!.sessionTree!);
      expect(piContractTreeDepth(completeTreeRoots[0])).toBe(10_001);
      expect(completeTreeRoots[1]).toMatchObject({
        entryId: "cycle-a",
        children: [expect.objectContaining({ entryId: "cycle-b", children: [] })]
      });
      expect(listEvents.mock.calls.map(([query]) => query).filter((query) => query?.order === "asc")).toEqual([
        { sessionId: "session-pi-history", order: "asc", limit: 100_000 },
        { sessionId: "session-pi-history", afterCursor: 100_000n, order: "asc", limit: 100_000 }
      ]);

      markerGeneration = 6;
      listEvents.mockClear();
      const staleMarker = await snapshotSession();
      expect(staleMarker).toMatchObject({
        messages: [expect.objectContaining({ nativeEntryId: "native-entry-10000" })],
        messagesComplete: false,
        entriesComplete: false
      });
      listEvents.mockRestore();
      const route = { sessionId: "session-pi-history", backendId: "pi", targetId: "target-pi-history", generation: 7, traceId: "model-history" };
      const model = { providerId: "openrouter", modelId: "anthropic/claude-sonnet-4" };
      store.appendEvent({ ...route, payload: { type: "status", key: "pi.history.model", text: "display only" },
        pi: { rpcEventType: "model_update", entryId: "model-entry", payload: { case: "modelUpdate",
          value: { model, thinkingLevel: "", scopedModel: false, contextWindowTokens: 0 } } },
        metadata: { namespace: "pi.native_history", fields: { nativeReference: "opaque:pi-history", nativeEntryType: "model_change" } } });
      store.appendEvent({ ...route, payload: { type: "native_session_changed", opaqueRef: "opaque:pi-history", leafId: "model-entry" } });
      expect(await snapshotSession()).toMatchObject({ entriesComplete: true, entries: [
        { entryId: "model-entry", payload: { case: "modelChange", value: { model } } }
      ] });
    } finally {
      await adapter.dispose();
    }
  });

  it("returns an active background fence on fresh connect and resumes with its terminal edge", async () => {
    const directory = mkdtempSync(join(tmpdir(), "joko-connect-background-snapshot-"));
    const store = new OperationalStore(join(directory, "orchestrator.db"));
    cleanups.push(() => {
      store.close();
      rmSync(directory, { recursive: true, force: true });
    });
    store.upsertBackend({
      id: "pi",
      adapterKind: "fixture",
      instanceGeneration: 0,
      displayName: "Pi",
      version: "test",
      health: "healthy",
      installationState: "installed",
      authenticationState: "authenticated",
      capabilities: new Map(),
      models: [],
      tools: [],
      diagnostics: []
    });
    store.upsertTarget({
      id: "target-background",
      backendId: "pi",
      displayName: "Workspace",
      workspaceRoot: "D:/workspace",
      managed: false,
      trusted: true
    });
    store.createSession({
      id: "session-background",
      backendId: "pi",
      targetId: "target-background",
      title: "Background Session",
      binding: { opaqueRef: "opaque:background", generation: 3 },
      pinned: false,
      archived: false,
      permissionMode: "ask",
      planMode: false,
      fastMode: false,
      createdAt: 1,
      updatedAt: 1
    });
    const running = store.appendEvent({
      backendId: "pi",
      targetId: "target-background",
      sessionId: "session-background",
      generation: 3,
      traceId: "background:running",
      payload: {
        type: "background_task",
        taskId: "subagent-a",
        parentTaskId: "batch-a",
        title: "private title",
        state: "running",
        detail: "private status",
        progressRatio: 0.25,
        startedAt: 1_000
      }
    });
    const authenticated = { id: "connection", authKeyDigest: "digest", state: "active" as const };
    const services = createConnectServices(stubApplication({
      store,
      connections: {
        authenticate: () => authenticated,
        fence: () => authenticated,
        onRevoked: () => () => undefined
      }
    }));

    const initial = await invoke(services.event.getSnapshot, {}, context()) as { snapshot?: contract.Snapshot };
    expect(initial.snapshot?.resumeCursor?.sequence).toBe(running.globalCursor);
    expect(initial.snapshot?.backgroundTasks).toEqual([expect.objectContaining({
      backgroundTaskId: "subagent-a",
      parentTaskId: "batch-a",
      sessionId: "session-background",
      state: contract.BackgroundTaskState.RUNNING,
      progressRatio: 0.25,
      startedAt: toProtoTimestamp(1_000),
      displayName: "",
      statusText: ""
    })]);

    const completed = store.appendEvent({
      backendId: "pi",
      targetId: "target-background",
      sessionId: "session-background",
      generation: 3,
      traceId: "background:completed",
      payload: {
        type: "background_task",
        taskId: "subagent-a",
        parentTaskId: "batch-a",
        title: "Subagent",
        state: "completed",
        progressRatio: 1,
        startedAt: 1_000,
        endedAt: 2_000
      }
    });
    const stream = (services.event.streamEvents as unknown as (
      request: object,
      handlerContext: unknown
    ) => AsyncIterable<{ event?: contract.Event }>)({ afterCursor: initial.snapshot?.resumeCursor }, context());
    const iterator = stream[Symbol.asyncIterator]();
    const terminal = await iterator.next();
    expect(terminal.value?.event).toMatchObject({
      cursor: { sequence: completed.globalCursor },
      payload: { kind: { case: "backgroundTaskChanged", value: {
        backgroundTask: {
          backgroundTaskId: "subagent-a",
          parentTaskId: "batch-a",
          state: contract.BackgroundTaskState.SUCCEEDED,
          progressRatio: 1,
          startedAt: toProtoTimestamp(1_000),
          endedAt: toProtoTimestamp(2_000)
        }
      } } }
    });
    await iterator.return?.();

    const reconnect = await invoke(services.event.getSnapshot, {}, context()) as { snapshot?: contract.Snapshot };
    expect(reconnect.snapshot?.resumeCursor?.sequence).toBe(completed.globalCursor);
    expect(reconnect.snapshot?.backgroundTasks).toEqual([]);
  });

  it.each(["session", "terminal", "provider login"])("re-samples content-free runtime activity including %s", async (owner) => {
    const directory = mkdtempSync(join(tmpdir(), "joko-connect-runtime-activity-"));
    const store = new OperationalStore(join(directory, "orchestrator.db"));
    cleanups.push(() => {
      store.close();
      rmSync(directory, { recursive: true, force: true });
    });
    const authenticated = {
      id: "connection-runtime-activity",
      name: "Runtime activity",
      authKeyDigest: "digest",
      state: "active" as const,
      pairedAt: 1,
      revision: 1n
    };
    const inspectRuntimeActivity = vi.fn()
      .mockReturnValueOnce([])
      .mockReturnValueOnce(owner === "session" ? ["user_shell"] : []);
    const markBlockingActivity = vi.fn();
    const services = createConnectServices(stubApplication({
      store,
      connections: { authenticate: () => authenticated },
      sessionHost: { inspectRuntimeActivity },
      runtimeActivity: {
        markBlockingActivity,
        lastBlockingActivityAt: () => 42_000,
        close: () => undefined
      },
      scheduler: { hasInFlightActivity: () => false },
      reviewCoordinator: { hasInFlightActivity: () => false },
      providerAuth: { hasInFlightActivity: vi.fn().mockReturnValueOnce(false).mockReturnValue(owner === "provider login") },
      browserTransfers: { hasInFlightActivity: () => owner !== "provider login" },
      terminals: { hasActiveTerminals: () => owner === "terminal" }
    }));

    const response = await invoke(services.event.getRuntimeActivity, {}, context()) as {
      summary?: contract.RuntimeActivitySummary;
    };
    expect(inspectRuntimeActivity).toHaveBeenCalledTimes(2);
    expect(markBlockingActivity).toHaveBeenCalledOnce();
    expect(response.summary).toMatchObject({
      blocksShutdown: true,
      blockingKinds: owner === "provider login" ? [contract.RuntimeActivityKind.OPERATION] : [
        contract.RuntimeActivityKind.USER_SHELL,
        contract.RuntimeActivityKind.BROWSER_TRANSFER
      ]
    });
    expect(response.summary?.revision?.value).toBe(store.health().revision);
    expect(response.summary?.cursor?.sequence).toBe(store.health().globalCursor);
    expect(response.summary?.observedAt).toBeDefined();
    expect(response.summary?.lastBlockingActivityAt).toEqual(toProtoTimestamp(42_000));
  });

  it("serializes an owner snapshot with authoritative provisioning and Browser state", async () => {
    const directory = mkdtempSync(join(tmpdir(), "joko-connect-owner-snapshot-audit-"));
    const store = new OperationalStore(join(directory, "orchestrator.db"));
    cleanups.push(() => {
      store.close();
      rmSync(directory, { recursive: true, force: true });
    });
    store.createConnection({
      id: "connection-owner",
      name: "Owner desktop",
      authKeyDigest: "digest",
      pairedAt: 1
    });
    store.upsertBackend({
      id: "pi",
      adapterKind: "fixture",
      instanceGeneration: 0,
      displayName: "Pi",
      version: "latest-installed",
      health: "healthy",
      installationState: "installed",
      authenticationState: "authenticated",
      capabilities: new Map(),
      models: [{
        providerId: "provider-signed-out",
        modelId: "model-a",
        displayName: "Model A",
        api: "openai-responses",
        contextWindow: 128_000,
        maxOutputTokens: 16_000,
        supportsImages: true,
        thinkingLevels: ["medium"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
      }],
      tools: [{
        toolId: "read",
        name: "read",
        displayName: "Read",
        description: "Read a file from the authorized workspace.",
        inputSchema: {
          fields: [{
            fieldPath: "path",
            title: "Path",
            description: "Workspace-relative path.",
            type: "string",
            required: true,
            secret: false,
            enumValues: [],
            constraints: { minimumLength: 1 }
          }],
          allowsAdditionalFields: false
        },
        requiresPermission: false,
        streamingUpdates: false,
        enabled: true
      }],
      diagnostics: []
    });
    const provider = {
      backendId: "pi",
      credentialOrigin: "",
      provider: {
        id: "provider-signed-out",
        api: "openai-responses",
        models: []
      },
      displayName: "Signed-out Provider",
      kind: "oauth",
      credentialReferenceIds: [],
      enabled: true,
      supportsLogin: true,
      supportsLogout: true,
      supportsRefresh: true,
      authenticationState: "signed_out",
      version: 2n,
      updatedAt: 2
    };
    store.setSetting("service", "orchestrator", providerRateLimitSettingKey("pi", "provider-signed-out"), {
      limited: true,
      resetsAt: 4_100_000_000_000,
      requestLimit: 100,
      requestsRemaining: 3,
      tokenLimit: "10000",
      tokensRemaining: "250"
    });
    const screenshot = {
      browserProviderId: "browser",
      pageId: "page-owner",
      generation: 7,
      artifactId: "artifact-owner",
      blob: {
        id: "artifact-owner",
        sha256: "b".repeat(64),
        byteLength: 12,
        mimeType: "image/png",
        fileName: "owner.png"
      },
      capturedAt: 3
    };
    const transfer = create(contract.BrowserTransferSchema, {
      browserTransferId: "transfer-owner",
      browserProviderId: "browser",
      pageId: "page-owner",
      direction: contract.TransferDirection.DOWNLOAD,
      state: contract.BrowserTransferState.COMPLETED
    });
    const browser = {
      id: "browser",
      running: true,
      generation: 7,
      listPages: async () => [{ id: "page-owner", title: "Owner page", url: "https://example.test/", state: "ready" }],
      currentHumanTakeover: () => undefined
    };
    const services = createConnectServices(stubApplication({
      store,
      connections: { authenticate: () => ({ id: "connection-owner", authKeyDigest: "digest", state: "active" }) },
      providers: { list: () => [provider], listConfigurations: () => [providerConfiguration(provider)] },
      credentials: { list: () => [] },
      mcpRouter: { list: () => [] },
      piResources: {
        list: () => [{
          id: "resource-owner",
          backendId: "pi",
          kind: "skill",
          scope: "managed",
          name: "Owner skill",
          sourceKind: "local",
          sourceIdentity: "skill:owner",
          sourceDisplay: "managed/owner-skill",
          canonicalPathFingerprint: "fingerprint",
          symbolicLinkDetected: false,
          specialFileDetected: false,
          discoveredRevision: "revision",
          resourceDetails: [{
            kind: "skill",
            name: "Owner skill",
            compatibility: "supported",
            compatibilityIssues: [],
            detectedApis: [],
            adaptedApis: [],
            unsupportedApis: []
          }],
          runtimeRequirements: [{
            packageName: "@earendil-works/pi-coding-agent",
            range: "^0.84.0",
            currentVersion: "0.84.2",
            compatible: true
          }],
          warnings: ["lifecycle-scripts-disabled"],
          disabledLifecycleScripts: ["postinstall"],
          canToggle: true,
          requiresExtensionApproval: false,
          postMutationNotice: true,
          state: "loaded",
          enabled: true,
          versionNumber: 1n,
          updatedAt: 4
        }]
      },
      browser,
      browserState: {
        findScreenshot: () => screenshot,
        findRecoverablePage: () => ({
          browserProviderId: "browser",
          pageId: "page-owner",
          generation: 7,
          sessionId: "session-owner",
          targetId: "target-owner",
          bindingGeneration: 1,
          url: "https://example.test/",
          title: "Owner page",
          state: "open" as const,
          updatedAt: 3
        })
      },
      browserTransfers: { list: () => [transfer] }
    }));

    const response = await invoke(services.event.getSnapshot, {}, context()) as { snapshot?: contract.Snapshot };
    const wire = fromBinary(contract.SnapshotSchema, toBinary(contract.SnapshotSchema, response.snapshot!));

    expect(wire.devices.map((device) => device.deviceId)).toContain("connection-owner");
    expect(wire.providers[0]).toMatchObject({
      backendId: "pi",
      providerId: "provider-signed-out",
      authenticationState: contract.AuthenticationState.AUTHENTICATED
    });
    expect(wire.providers[0]?.rateLimit).toBeUndefined();
    expect(wire.providers[0]?.usage).toBeUndefined();
    expect(wire.models[0]).toMatchObject({ backendId: "pi", available: true });
    expect(wire.toolProviders.find((item) => item.toolProviderId === "backend:pi")?.tools[0]).toMatchObject({
      toolId: "backend:pi:read",
      name: "read",
      requiresPermission: false,
      enabled: true
    });
    expect(wire.toolProviders.find((item) => item.toolProviderId === "browser")?.tools.length).toBeGreaterThan(0);
    expect(wire.browsers[0]?.pages[0]?.latestScreenshot?.blob?.blobId).toBe("artifact-owner");
    expect(wire.resources[0]).toMatchObject({
      resourceId: "resource-owner",
      state: contract.ResourceState.LOADED,
      discoveredRevision: "revision",
      compatibilityDetails: [{ compatibility: contract.ResourceCompatibility.SUPPORTED }],
      runtimeRequirements: [{ status: contract.ResourceRuntimeRequirementStatus.COMPATIBLE }],
      warnings: [contract.ResourcePackageWarning.LIFECYCLE_SCRIPTS_DISABLED],
      disabledLifecycleScripts: ["postinstall"],
      canToggle: true,
      postMutationNotice: true
    });
    expect(wire.browserTransfers[0]?.browserTransferId).toBe("transfer-owner");
    expect(wire.settings?.providers[0]?.providerId).toBe("provider-signed-out");
  });

  it("pages to a durable high-water cursor and deduplicates overlapping subscription events", async () => {
    const events = Array.from({ length: 1_005 }, (_, index): PersistedEvent => {
      const sequence = BigInt(index + 1);
      return {
        id: `event-${sequence}`,
        globalCursor: sequence,
        sequence,
        revision: sequence,
        emittedAt: index + 1,
        backendId: "pi",
        targetId: "target-audit",
        sessionId: "session-audit",
        generation: 1,
        traceId: `trace-${sequence}`,
        payload: { type: "status", key: `status-${sequence}` }
      };
    });
    let subscriber: ((event: PersistedEvent) => void) | undefined;
    let publishedOverlap = false;
    const listAfter: bigint[] = [];
    const store = {
      subscribe(listener: (event: PersistedEvent) => void) {
        subscriber = listener;
        return () => { subscriber = undefined; };
      },
      health() {
        if (!publishedOverlap) {
          publishedOverlap = true;
          subscriber?.(events.at(-2)!);
          subscriber?.(events.at(-1)!);
        }
        return { schemaVersion: 1, journalMode: "wal", foreignKeys: true, revision: 1n, globalCursor: 1_005n };
      },
      listEvents(query: { afterCursor?: bigint; limit?: number }) {
        const after = query.afterCursor ?? 0n;
        listAfter.push(after);
        return events.filter((event) => event.globalCursor > after).slice(0, query.limit);
      },
      getSession() { throw new Error("Historical test event"); },
      getTarget() { throw new Error("Historical test event"); }
    };
    const services = createConnectServices(stubApplication({
      store,
      connections: {
        authenticate: () => ({ id: "connection", authKeyDigest: "digest", state: "active" }),
        fence: (value: unknown) => value,
        onRevoked: () => () => undefined
      }
    }));
    const controller = new AbortController();
    const stream = (services.event.streamEvents as unknown as (
      request: object,
      handlerContext: unknown
    ) => AsyncIterable<{ event?: contract.Event }>)({}, context(controller.signal));
    const iterator = stream[Symbol.asyncIterator]();
    const received: bigint[] = [];

    for (let index = 0; index < events.length; index += 1) {
      const next = await iterator.next();
      expect(next.done).toBe(false);
      received.push(next.value?.event?.cursor?.sequence ?? -1n);
    }
    expect(await iterator.next()).toMatchObject({ done: false, value: {} });
    const exhausted = iterator.next();
    controller.abort();

    expect((await exhausted).done).toBe(true);
    expect(received).toEqual(events.map((event) => event.globalCursor));
    expect(listAfter).toEqual([0n, 1_000n]);
  });

  it("rejects a cursor ahead of the durable high-water mark", async () => {
    const directory = mkdtempSync(join(tmpdir(), "joko-connect-future-cursor-audit-"));
    const store = new OperationalStore(join(directory, "orchestrator.db"));
    cleanups.push(() => {
      store.close();
      rmSync(directory, { recursive: true, force: true });
    });
    const services = createConnectServices(stubApplication({
      store,
      connections: {
        authenticate: () => ({ id: "connection", authKeyDigest: "digest", state: "active" }),
        fence: (value: unknown) => value,
        onRevoked: () => () => undefined
      }
    }));
    const snapshotResponse = await invoke(services.event.getSnapshot, {}, context()) as { snapshot?: contract.Snapshot };
    const resumeCursor = snapshotResponse.snapshot?.resumeCursor;
    expect(resumeCursor).toBeDefined();
    const futureCursor = toProtoEventCursor(1n, resumeCursor!.generation, Date.now());

    await expect(invoke(
      services.event.streamEvents,
      { afterCursor: futureCursor, scope: undefined },
      context()
    )).rejects.toMatchObject({ code: Code.FailedPrecondition });
  });

  it("fences a StreamEvents page after revocation and never touches authorization at yield time", async () => {
    const connections = revocableConnections();
    const event = persistedStatus();
    const store = {
      subscribe: () => () => undefined,
      health: () => ({ globalCursor: 1n }),
      listEvents: () => {
        connections.revoke();
        return [event];
      }
    };
    const services = createConnectServices(stubApplication({ store, connections }));
    const stream = (services.event.streamEvents as unknown as (
      request: object,
      handlerContext: unknown
    ) => AsyncIterable<unknown>)({}, context());

    await expect(stream[Symbol.asyncIterator]().next()).rejects.toMatchObject({ code: "AUTH_REVOKED" });
    expect(connections.authenticate).toHaveBeenCalledOnce();
    expect(connections.fence).toHaveBeenCalledOnce();
    expect(connections.touches()).toBe(1);
  });

  it("closes waiting StreamEvents and WatchOperation iterators immediately when their Connection is revoked", async () => {
    const streamConnections = revocableConnections();
    let streamSubscriber: ((event: PersistedEvent) => void) | undefined;
    const streamServices = createConnectServices(stubApplication({
      connections: streamConnections,
      store: {
        subscribe: (listener: (event: PersistedEvent) => void) => {
          streamSubscriber = listener;
          return () => { streamSubscriber = undefined; };
        },
        health: () => ({ globalCursor: 0n }),
        listEvents: () => []
      }
    }));
    const stream = (streamServices.event.streamEvents as unknown as (
      request: object,
      handlerContext: unknown
    ) => AsyncIterable<unknown>)({}, context());
    const streamIterator = stream[Symbol.asyncIterator]();
    expect(await streamIterator.next()).toMatchObject({ done: false, value: {} });
    const streamNext = streamIterator.next();
    await Promise.resolve();
    streamConnections.revoke();
    expect(await streamNext).toMatchObject({ done: true });
    expect(streamSubscriber).toBeUndefined();

    const watchConnections = revocableConnections();
    const operationRecord = {
      id: "operation-watch-fence",
      connectionId: watchConnections.authenticated.id,
      kind: "historical",
      body: {},
      bodyHash: operationBodyHash({}),
      completionMode: "transactional" as const,
      status: "started" as const,
      createdAt: 1,
      updatedAt: 1,
      revision: 1n
    };
    let operationSubscriber: ((event: PersistedEvent) => void) | undefined;
    let operationChangeSubscriber: ((operationId: string) => void) | undefined;
    const watchServices = createConnectServices(stubApplication({
      connections: watchConnections,
      store: {
        getOperation: () => operationRecord,
        getSession: () => { throw new Error("unused"); },
        getTarget: () => { throw new Error("unused"); },
        subscribe: (listener: (event: PersistedEvent) => void) => {
          operationSubscriber = listener;
          return () => { operationSubscriber = undefined; };
        },
        subscribeOperationChanges: (listener: (operationId: string) => void) => {
          operationChangeSubscriber = listener;
          return () => { operationChangeSubscriber = undefined; };
        }
      }
    }));
    const watch = (watchServices.operation.watchOperation as unknown as (
      request: object,
      handlerContext: unknown
    ) => AsyncIterable<unknown>)({ operationId: operationRecord.id }, context());
    const iterator = watch[Symbol.asyncIterator]();
    expect(await iterator.next()).toMatchObject({
      done: false,
      value: {
        operation: {
          state: contract.OperationState.RUNNING,
          result: undefined
        }
      }
    });
    const watchNext = iterator.next();
    await Promise.resolve();
    watchConnections.revoke();
    expect(await watchNext).toMatchObject({ done: true });
    expect(operationSubscriber).toBeUndefined();
    expect(operationChangeSubscriber).toBeUndefined();
    expect(watchConnections.touches()).toBe(1);
  });

  it("subscribes before the initial WatchOperation read so a terminal commit cannot be lost", async () => {
    const connections = revocableConnections();
    const started = {
      id: "operation-watch-no-gap",
      connectionId: connections.authenticated.id,
      kind: "historical",
      body: {},
      bodyHash: operationBodyHash({}),
      completionMode: "transactional" as const,
      status: "started" as const,
      createdAt: 1,
      updatedAt: 1,
      revision: 1n
    };
    const completed = {
      ...started,
      status: "completed" as const,
      response: { accepted: true, resultCase: "acknowledgement" },
      updatedAt: 2,
      revision: 2n
    };
    let current = started as typeof started | typeof completed;
    let subscriber: ((event: PersistedEvent) => void) | undefined;
    let operationChangeSubscriber: ((operationId: string) => void) | undefined;
    let deliveredDuringInitialRead = false;
    const services = createConnectServices(stubApplication({
      connections,
      store: {
        subscribe: (listener: (event: PersistedEvent) => void) => {
          subscriber = listener;
          return () => { subscriber = undefined; };
        },
        subscribeOperationChanges: (listener: (operationId: string) => void) => {
          operationChangeSubscriber = listener;
          return () => { operationChangeSubscriber = undefined; };
        },
        getOperation: () => {
          const value = current;
          if (current.status === "started") {
            current = completed;
            deliveredDuringInitialRead = subscriber !== undefined && operationChangeSubscriber !== undefined;
            operationChangeSubscriber?.(started.id);
          }
          return value;
        },
        getSession: () => { throw new Error("unused"); },
        getTarget: () => { throw new Error("unused"); }
      }
    }));
    const watch = (services.operation.watchOperation as unknown as (
      request: object,
      handlerContext: unknown
    ) => AsyncIterable<unknown>)({ operationId: started.id }, context());
    const iterator = watch[Symbol.asyncIterator]();

    expect(await iterator.next()).toMatchObject({
      done: false,
      value: { operation: { state: contract.OperationState.RUNNING, result: undefined } }
    });
    expect(deliveredDuringInitialRead).toBe(true);
    expect(await iterator.next()).toMatchObject({
      done: false,
      value: { operation: { state: contract.OperationState.SUCCEEDED } }
    });
    expect(await iterator.next()).toMatchObject({ done: true });
    expect(subscriber).toBeUndefined();
    expect(operationChangeSubscriber).toBeUndefined();
  });

  it("returns durable running and failed Operations for idempotent submit races instead of transport errors", async () => {
    const connections = revocableConnections();
    const mutation = create(contract.OperationMutationSchema, {
      payload: {
        case: "compactSession",
        value: { sessionId: "session-compact-failure", customInstructions: "" }
      }
    });
    const base = {
      id: "operation-compact-failure",
      connectionId: connections.authenticated.id,
      kind: "compactSession",
      body: mutation,
      bodyHash: operationBodyHash(mutation),
      completionMode: "external_effect" as const,
      createdAt: 1,
      updatedAt: 1,
      revision: 1n
    };
    const running = { ...base, status: "started" as const };
    const storedError = {
      code: "PI_RPC_REJECTED",
      message: "Compaction failed because the summarizer is unavailable.",
      phase: "dispatch",
      retryable: true,
      stateMayHaveChanged: true,
      recovery: "Retry after the summarizer recovers."
    };
    const failed = {
      ...base,
      status: "failed" as const,
      error: storedError,
      updatedAt: 2,
      revision: 2n
    };
    let record: typeof running | typeof failed | undefined = running;
    const mutate = vi.fn(async () => {
      record = failed;
      throw new OperationPreviouslyFailedError(base.id, storedError);
    });
    const services = createConnectServices(stubApplication({
      connections,
      sessionHost: { mutate },
      store: {
        findOperation: () => record,
        getOperation: () => record,
        getSession: () => { throw new Error("unused"); },
        getTarget: () => { throw new Error("unused"); }
      }
    }));
    const request = {
      operationId: base.id,
      connectionId: connections.authenticated.id,
      mutation
    };

    const initial = await invoke(services.operation.submitOperation, request, context()) as contract.SubmitOperationResponse;
    expect(initial.operation).toMatchObject({
      state: contract.OperationState.RUNNING,
      result: undefined
    });
    expect(mutate).not.toHaveBeenCalled();

    record = undefined;
    const failedResponse = await invoke(services.operation.submitOperation, request, context()) as contract.SubmitOperationResponse;
    expect(failedResponse.operation).toMatchObject({
      state: contract.OperationState.FAILED,
      error: { code: storedError.code, message: storedError.message }
    });
    expect(mutate).toHaveBeenCalledTimes(1);

    const replay = await invoke(services.operation.submitOperation, request, context()) as contract.SubmitOperationResponse;
    expect(replay.operation).toMatchObject({
      state: contract.OperationState.FAILED,
      error: { code: storedError.code, message: storedError.message }
    });
    expect(mutate).toHaveBeenCalledTimes(1);
    record = undefined;
    const conflicting = create(contract.OperationMutationSchema, { payload: { case: "compactSession",
      value: { sessionId: "session-compact-failure", customInstructions: "A different body" } } });
    await expect(invoke(services.operation.submitOperation, { ...request, mutation: conflicting }, context()))
      .rejects.toBeInstanceOf(OperationConflictError);
  });

  it("maps a missing durable entity to NOT_FOUND instead of framework INTERNAL", async () => {
    const registrations = new Map<string, Record<string, unknown>>();
    const router = {
      service(descriptor: { typeName: string }, implementation: Record<string, unknown>) {
        registrations.set(descriptor.typeName, implementation);
      }
    } as unknown as ConnectRouter;
    registerConnectServices(router, stubApplication({
      connections: { authenticate: () => ({ id: "connection", authKeyDigest: "digest", state: "active" }) },
      store: { getOperation: () => { throw new NotFoundError("Operation", "missing"); } }
    }));

    const operationService = registrations.get("joko.v1.OperationService");
    await expect(invoke(operationService?.["getOperation"], { operationId: "missing" }, context()))
      .rejects.toMatchObject({ code: Code.NotFound });
  });

  it("hashes every public mutation field at the SubmitOperation idempotency boundary", async () => {
    const newStart = (parentNativeReference: string) => create(contract.NativeSessionStartSchema, {
      kind: { case: "newSession", value: create(contract.NewNativeSessionSchema, { parentNativeReference }) }
    });
    const mutation = <T extends contract.OperationMutation["payload"]>(payload: T) => create(contract.OperationMutationSchema, {
      preconditions: [],
      payload
    });
    const cases: Array<{ name: string; first: contract.OperationMutation; second: contract.OperationMutation }> = [
      {
        name: "create_session.backend_id",
        first: mutation({ case: "createSession", value: create(contract.CreateSessionMutationSchema, {
          backendId: "pi-a", targetId: "target", displayName: "Task", nativeStart: newStart(""), permissionMode: contract.PermissionMode.ASK, planMode: false
        }) }),
        second: mutation({ case: "createSession", value: create(contract.CreateSessionMutationSchema, {
          backendId: "pi-b", targetId: "target", displayName: "Task", nativeStart: newStart(""), permissionMode: contract.PermissionMode.ASK, planMode: false
        }) })
      },
      {
        name: "create_session.native_start",
        first: mutation({ case: "createSession", value: create(contract.CreateSessionMutationSchema, {
          backendId: "pi", targetId: "target", displayName: "Task", nativeStart: newStart("parent-a"), permissionMode: contract.PermissionMode.ASK, planMode: false
        }) }),
        second: mutation({ case: "createSession", value: create(contract.CreateSessionMutationSchema, {
          backendId: "pi", targetId: "target", displayName: "Task", nativeStart: newStart("parent-b"), permissionMode: contract.PermissionMode.ASK, planMode: false
        }) })
      },
      {
        name: "create_session.append_system_prompt",
        first: mutation({ case: "createSession", value: create(contract.CreateSessionMutationSchema, {
          backendId: "pi", targetId: "target", displayName: "Task", nativeStart: newStart(""), permissionMode: contract.PermissionMode.ASK, planMode: false,
          appendSystemPrompt: "Prefer concise replies."
        }) }),
        second: mutation({ case: "createSession", value: create(contract.CreateSessionMutationSchema, {
          backendId: "pi", targetId: "target", displayName: "Task", nativeStart: newStart(""), permissionMode: contract.PermissionMode.ASK, planMode: false,
          appendSystemPrompt: "Explain every step."
        }) })
      },
      {
        name: "create_session.initial_placement",
        first: mutation({ case: "createSession", value: create(contract.CreateSessionMutationSchema, {
          backendId: "pi", targetId: "target", displayName: "Task", nativeStart: newStart(""), permissionMode: contract.PermissionMode.ASK,
          initialPlacement: contract.NativeSessionPlacement.PROJECT
        }) }),
        second: mutation({ case: "createSession", value: create(contract.CreateSessionMutationSchema, {
          backendId: "pi", targetId: "target", displayName: "Task", nativeStart: newStart(""), permissionMode: contract.PermissionMode.ASK,
          initialPlacement: contract.NativeSessionPlacement.DIALOGUE
        }) })
      },
      {
        name: "send_input.overrides",
        first: mutation({ case: "sendInput", value: create(contract.SendInputMutationSchema, {
          sessionId: "session", deliveryMode: contract.QueueDeliveryMode.PROMPT,
          overrides: create(contract.PerTurnOverridesSchema, { permissionMode: contract.PermissionMode.ASK, extraDirectoryIds: [] })
        }) }),
        second: mutation({ case: "sendInput", value: create(contract.SendInputMutationSchema, {
          sessionId: "session", deliveryMode: contract.QueueDeliveryMode.PROMPT,
          overrides: create(contract.PerTurnOverridesSchema, { permissionMode: contract.PermissionMode.AUTO, extraDirectoryIds: [] })
        }) })
      },
      {
        name: "delete_target.delete_managed_workspace",
        first: mutation({ case: "deleteTarget", value: create(contract.DeleteTargetMutationSchema, {
          targetId: "target", deleteManagedWorkspace: false
        }) }),
        second: mutation({ case: "deleteTarget", value: create(contract.DeleteTargetMutationSchema, {
          targetId: "target", deleteManagedWorkspace: true
        }) })
      }
    ];

    for (const item of cases) {
      const services = createConnectServices(stubApplication({
        connections: { authenticate: () => ({ id: "connection", authKeyDigest: "digest", state: "active" }) },
        store: { findOperation: () => ({ connectionId: "connection", bodyHash: operationBodyHash(item.first) }) }
      }));
      await expect(invoke(
        services.operation.submitOperation,
        { operationId: `operation-${item.name}`, connectionId: "connection", mutation: item.second },
        context()
      ), item.name).rejects.toBeInstanceOf(OperationConflictError);
    }
  });

  it("does not publish a Target when adapter workspace validation fails", async () => {
    const directory = mkdtempSync(join(tmpdir(), "joko-target-validation-audit-"));
    cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
    const upsertTarget = vi.fn();
    const register = vi.fn();
    const mutation = create(contract.OperationMutationSchema, {
      preconditions: [],
      payload: { case: "createTarget", value: create(contract.CreateTargetMutationSchema, {
        backendId: "pi",
        displayName: "Unsafe target",
        workspace: create(contract.TargetWorkspaceInputSchema, {
          kind: contract.WorkspaceKind.USER_PROJECT,
          serverPath: directory,
          createIfMissing: false
        })
      }) }
    });
    const store = { findOperation: () => undefined, upsertTarget };
    const services = createConnectServices(stubApplication({
      store,
      workspaces: { register },
      sessionHost: {
        validateTarget: async () => { throw new Error("adapter rejected workspace"); },
        mutate: async (input: { effect?: () => Promise<void>; commit: (value: typeof store) => unknown }) => {
          await input.effect?.();
          return { replayed: false, value: input.commit(store), operation: {} };
        }
      },
      connections: { authenticate: () => ({ id: "connection", authKeyDigest: "digest", state: "active" }) }
    }));

    await expect(invoke(services.operation.submitOperation, {
      operationId: "operation-invalid-target",
      connectionId: "connection",
      mutation
    }, context())).rejects.toThrow("adapter rejected workspace");
    expect(upsertTarget).not.toHaveBeenCalled();
    expect(register).not.toHaveBeenCalled();
  });

  it("creates a cross-project SSH Target only after explicit missing-directory consent and exact Host authority", async () => {
    const directory = mkdtempSync(join(tmpdir(), "joko-remote-project-audit-"));
    cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
    const sourceDescriptor = { id: "source-target", backendId: "pi", displayName: "Source",
      workspaceRoot: directory, managed: false, trusted: true };
    const source = { descriptor: sourceDescriptor, metadata: { workspaceId: "source-workspace" },
      revision: 7n, createdAt: 1, updatedAt: 1 };
    let created: { descriptor: Parameters<OperationalStore["upsertTarget"]>[0]; metadata: unknown;
      revision: bigint; createdAt: number; updatedAt: number } | undefined;
    const upsertTarget = vi.fn((descriptor: Parameters<OperationalStore["upsertTarget"]>[0], metadata: unknown) => {
      created = { descriptor, metadata, revision: 1n, createdAt: 1, updatedAt: 1 };
    });
    const store = {
      findOperation: () => undefined,
      getTarget: (id: string) => id === sourceDescriptor.id ? source : created?.descriptor.id === id ? created : (() => { throw new Error("Target missing"); })(),
      getBackend: () => ({ descriptor: { id: "pi" } }), upsertTarget
    };
    let directoryCreated = false;
    let revokeOnParentRead = false, revoked = false;
    let replaced = false;
    const files = {
      realpath: vi.fn(async (path: string) => replaced && path === "/srv" ? "/elsewhere" : path),
      stat: vi.fn(async () => ({ kind: "directory" as const, size: 0, modifiedAt: 0, mode: 0o755 })),
      list: vi.fn(async (path: string) => {
        if (path === "/srv" && revokeOnParentRead) revoked = true;
        return path === "/" ? [{ name: "srv", kind: "directory" as const }]
          : path === "/srv" && directoryCreated ? [{ name: "new", kind: "directory" as const }] : [];
      }),
      mkdir: vi.fn(async () => { directoryCreated = true; })
    };
    const hostRecord = { targetId: sourceDescriptor.id, id: "build-box", revision: 9n,
      status: { state: "ready" }, trust: { sha256Fingerprint: "sha256:test" } };
    const remoteHosts = {
      get: vi.fn(() => hostRecord),
      captureTransportAuthority: vi.fn(async () => ({ hostRevision: hostRecord.revision,
        lease: { files }, assertCurrent: () => undefined }))
    };
    const register = vi.fn(async (registration) => registration);
    const unregister = vi.fn();
    const validateTarget = vi.fn(async () => undefined);
    const mutate = vi.fn(async (input: {
      precondition: (value: typeof store) => void;
      effect: () => Promise<void>;
      commit: (value: typeof store) => unknown;
    }) => {
      input.precondition(store);
      await input.effect();
      input.precondition(store);
      return { replayed: false, value: input.commit(store), operation: {
        id: "created", connectionId: "connection", kind: "createRemoteTarget", body: {}, bodyHash: "hash",
        completionMode: "synchronous", status: "completed", createdAt: 1, updatedAt: 2, revision: 1n
      } };
    });
    const services = createConnectServices(stubApplication({
      config: { publicOrigin: "https://orchestrator.example.test", dataDirectory: directory },
      store, remoteHosts, workspaces: { register, unregister }, sessionHost: { mutate, validateTarget },
      connections: {
        authenticate: () => ({ id: "connection", authKeyDigest: "digest", state: "active" }),
        fence: () => { if (revoked) throw new ConnectError("Original connection revoked", Code.Unauthenticated); }
      }
    }));
    const submit = (createIfMissing: boolean, hostRevision = 9n, suffix = "") => invoke(services.operation.submitOperation, {
      operationId: `operation-remote-${createIfMissing}-${hostRevision}${suffix}`,
      connectionId: "connection",
      mutation: create(contract.OperationMutationSchema, {
        preconditions: [{ entity: { kind: contract.EntityKind.TARGET, id: sourceDescriptor.id },
          expectedRevision: { value: source.revision } }],
        payload: { case: "createRemoteTarget", value: create(contract.CreateRemoteTargetMutationSchema, {
          backendId: "pi", displayName: "New remote project", hostTargetId: sourceDescriptor.id,
          hostId: "build-box", expectedHostRevision: { value: hostRevision },
          workspacePath: "/srv/new", createIfMissing, requireCanonicalWorkspacePath: true
        }) }
      })
    }, context());

    await expect(submit(false)).rejects.toMatchObject({ code: Code.NotFound });
    expect(files.mkdir).not.toHaveBeenCalled();
    expect(upsertTarget).not.toHaveBeenCalled();
    revokeOnParentRead = true;
    await expect(submit(true, 9n, "-retired-controller")).rejects.toMatchObject({ code: Code.Unauthenticated });
    expect(files.mkdir).not.toHaveBeenCalled();
    expect(upsertTarget).not.toHaveBeenCalled();
    revokeOnParentRead = false; revoked = false;
    await expect(submit(true, 8n)).rejects.toMatchObject({ code: Code.Aborted });
    expect(files.mkdir).not.toHaveBeenCalled();
    replaced = true;
    await expect(submit(true, 9n, "-redirected")).rejects.toMatchObject({ code: Code.Aborted });
    expect(files.mkdir).not.toHaveBeenCalled();
    expect(register).not.toHaveBeenCalled();
    expect(upsertTarget).not.toHaveBeenCalled();
    replaced = false;
    directoryCreated = true;
    validateTarget.mockImplementationOnce(async () => { replaced = true; return undefined; });
    await expect(submit(false, 9n, "-redirected-late")).rejects.toMatchObject({ code: Code.Aborted });
    expect(register).not.toHaveBeenCalled();
    expect(upsertTarget).not.toHaveBeenCalled();
    replaced = false;
    directoryCreated = false;
    await submit(true);
    expect(files.mkdir).toHaveBeenCalledOnce();
    expect(validateTarget).toHaveBeenCalledWith(expect.objectContaining({ remoteWorkspace: {
      kind: "ssh", hostTargetId: sourceDescriptor.id, hostId: "build-box", workspaceRoot: "/srv/new"
    } }), expect.any(Function));
    expect(upsertTarget).toHaveBeenCalledOnce();
    expect(register).toHaveBeenCalledWith(expect.objectContaining({ root: "/srv/new", remote: {
      targetId: created?.descriptor.id,
      binding: { kind: "ssh", hostTargetId: sourceDescriptor.id, hostId: "build-box", workspaceRoot: "/srv/new" }
    } }));

    upsertTarget.mockClear();
    register.mockImplementationOnce(async (registration) => {
      hostRecord.revision = 10n;
      return registration;
    });
    await expect(submit(true, 9n, "-commit-fence")).rejects.toMatchObject({ code: Code.Aborted });
    expect(upsertTarget).not.toHaveBeenCalled();
    expect(unregister).toHaveBeenCalledOnce();
  });

  it("creates a Device peer Target only after explicit missing-directory consent and preserves exact Device authority", async () => {
    const directory = mkdtempSync(join(tmpdir(), "joko-device-peer-project-audit-"));
    cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
    const connection = {
      id: "controller-connection",
      deviceId: "controller-device",
      name: "Controller",
      authKeyDigest: "digest",
      state: "active" as const,
      pairedAt: 1,
      revision: 3n
    };
    const identity = {
      targetDeviceId: "target-device",
      targetDeviceRevision: 8n,
      relationId: "controller-device:target-device",
      relationRevision: 5n,
      routeGeneration: 4
    };
    const authority = {
      controllerConnectionId: connection.id,
      controllerDeviceId: connection.deviceId,
      identity,
      capabilities: ["files", "process", "terminal", "forwarding"] as const,
      assertCurrent: vi.fn()
    };
    let directoryCreated = false;
    const dispatch = vi.fn(async (_authority, request: { action: string }) => {
      if (request.action === "statFile" && !directoryCreated) {
        return { outcome: "failed", errorCode: "not_found" };
      }
      if (request.action === "createDirectory") {
        directoryCreated = true;
        return {
          outcome: "completed",
          value: { case: "directoryCreated", value: create(contract.DevicePeerDirectoryCreatedResultSchema, {
            path: "C:\\work\\new"
          }) }
        };
      }
      if (request.action === "statFile") {
        return {
          outcome: "completed",
          value: { case: "fileStat", value: create(contract.DevicePeerFileStatResultSchema, {
            kind: contract.DevicePeerFileKind.DIRECTORY,
            size: 0n,
            modifiedAt: toProtoTimestamp(1),
            mode: 0o700,
            version: "a".repeat(64)
          }) }
        };
      }
      if (request.action === "realpath") {
        return {
          outcome: "completed",
          value: { case: "realpath", value: create(contract.DevicePeerRealpathResultSchema, {
            path: "C:\\work\\new"
          }) }
        };
      }
      throw new Error(`Unexpected Device peer action: ${request.action}`);
    });
    const devicePeers = {
      capture: vi.fn(() => authority),
      dispatch,
      list: vi.fn(() => []),
      registerRoute: vi.fn(),
      retireRoute: vi.fn(),
      shutdown: vi.fn()
    };
    let created: { descriptor: Parameters<OperationalStore["upsertTarget"]>[0]; metadata: unknown;
      revision: bigint; createdAt: number; updatedAt: number } | undefined;
    const upsertTarget = vi.fn((descriptor: Parameters<OperationalStore["upsertTarget"]>[0], metadata: unknown) => {
      created = { descriptor, metadata, revision: 1n, createdAt: 1, updatedAt: 1 };
    });
    let persistedOperation: {
      id: string;
      connectionId: string;
      kind: string;
      body: unknown;
      bodyHash: string;
      completionMode: "synchronous";
      status: "completed";
      response: unknown;
      createdAt: number;
      updatedAt: number;
      revision: bigint;
    } | undefined;
    const store = {
      findOperation: (id: string) => persistedOperation?.id === id ? persistedOperation : undefined,
      getOperation: (id: string) => persistedOperation?.id === id
        ? persistedOperation
        : (() => { throw new Error("Operation missing"); })(),
      getBackend: () => ({ descriptor: { id: "pi" } }),
      getConnection: (id: string) => id === connection.id
        ? connection
        : (() => { throw new Error("Connection missing"); })(),
      getTarget: (id: string) => created?.descriptor.id === id ? created : (() => { throw new Error("Target missing"); })(),
      upsertTarget
    };
    const register = vi.fn(async (registration) => registration);
    const unregister = vi.fn();
    const validateTarget = vi.fn(async () => undefined);
    const mutate = vi.fn(async (input: {
      operationId: string;
      kind: string;
      body: unknown;
      precondition: (value: typeof store) => void;
      effect: () => Promise<void>;
      commit: (value: typeof store) => unknown;
    }) => {
      input.precondition(store);
      await input.effect();
      input.precondition(store);
      const value = input.commit(store);
      persistedOperation = {
        id: input.operationId,
        connectionId: connection.id,
        kind: input.kind,
        body: input.body,
        bodyHash: operationBodyHash(input.body),
        completionMode: "synchronous",
        status: "completed",
        response: value,
        createdAt: 1,
        updatedAt: 2,
        revision: 1n
      };
      return { replayed: false, value, operation: persistedOperation };
    });
    const services = createConnectServices(stubApplication({
      config: { publicOrigin: "https://orchestrator.example.test", dataDirectory: directory },
      store,
      devicePeers,
      workspaces: { register, unregister },
      sessionHost: { mutate, validateTarget },
      connections: { authenticate: () => connection }
    }));
    const submit = (
      createIfMissing: boolean,
      routeIdentity = identity,
      displayName = "Peer project"
    ) => invoke(services.operation.submitOperation, {
      operationId: `operation-device-peer-${createIfMissing}`,
      connectionId: connection.id,
      mutation: create(contract.OperationMutationSchema, {
        preconditions: [],
        payload: { case: "createDevicePeerTarget", value: create(contract.CreateDevicePeerTargetMutationSchema, {
          backendId: "pi",
          displayName,
          peer: create(contract.DevicePeerRouteIdentitySchema, {
            targetDeviceId: routeIdentity.targetDeviceId,
            targetDeviceRevision: { value: routeIdentity.targetDeviceRevision },
            relationId: routeIdentity.relationId,
            relationRevision: { value: routeIdentity.relationRevision },
            routeGeneration: BigInt(routeIdentity.routeGeneration)
          }),
          workspacePath: "C:\\work\\new",
          createIfMissing
        }) }
      })
    }, context());

    await expect(submit(false)).rejects.toMatchObject({ code: Code.NotFound });
    expect(dispatch).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: "createDirectory" }));
    expect(upsertTarget).not.toHaveBeenCalled();
    const first = await submit(true) as contract.SubmitOperationResponse;
    expect(devicePeers.capture).toHaveBeenCalledWith(
      expect.objectContaining({ id: connection.id, deviceId: connection.deviceId, authKeyDigest: connection.authKeyDigest }),
      identity,
      ["files", "process"]
    );
    expect(validateTarget).toHaveBeenCalledWith(expect.objectContaining({ remoteWorkspace: {
      kind: "device_peer",
      controllerDeviceId: connection.deviceId,
      targetDeviceId: identity.targetDeviceId,
      workspaceRoot: "C:\\work\\new"
    } }), expect.any(Function));
    expect(upsertTarget).toHaveBeenCalledOnce();
    expect(persistedOperation?.body).toEqual({
      version: 1,
      kind: "createDevicePeerTarget",
      controllerDeviceId: connection.deviceId,
      targetDeviceId: identity.targetDeviceId,
      backendId: "pi",
      displayName: "Peer project",
      workspacePath: "C:\\work\\new",
      createIfMissing: true,
      preconditions: []
    });
    expect(JSON.stringify(persistedOperation?.body)).not.toMatch(
      /relation|routeGeneration|targetDeviceRevision|controller-connection/u
    );
    expect(register).toHaveBeenCalledWith(expect.objectContaining({
      root: "C:\\work\\new",
      remote: {
        targetId: created?.descriptor.id,
        binding: {
          kind: "device_peer",
          controllerDeviceId: connection.deviceId,
          targetDeviceId: identity.targetDeviceId,
          workspaceRoot: "C:\\work\\new"
        }
      }
    }));

    const callsBeforeReplay = mutate.mock.calls.length;
    const replay = await submit(true, {
      ...identity,
      targetDeviceRevision: 9n,
      relationRevision: 6n,
      routeGeneration: 5
    }) as contract.SubmitOperationResponse;
    expect(mutate).toHaveBeenCalledTimes(callsBeforeReplay);
    await expect(submit(true, {
      ...identity,
      targetDeviceRevision: 9n,
      relationRevision: 6n,
      routeGeneration: 5
    }, "Different project")).rejects.toBeInstanceOf(OperationConflictError);

    const restartedServices = createConnectServices(stubApplication({
      store,
      connections: { authenticate: () => connection }
    }));
    const restored = await invoke(restartedServices.operation.getOperation, {
      operationId: "operation-device-peer-true"
    }, context()) as contract.GetOperationResponse;
    expect(restored.operation?.mutation?.payload).toMatchObject({
      case: "createDevicePeerTarget",
      value: {
        backendId: "pi",
        displayName: "Peer project",
        workspacePath: "C:\\work\\new",
        createIfMissing: true
      }
    });
    expect(restored.operation?.mutation?.payload.case === "createDevicePeerTarget"
      ? restored.operation.mutation.payload.value.peer
      : "wrong-payload").toBeUndefined();
    expect(first.operation?.mutation?.payload).toMatchObject({ value: { peer: { routeGeneration: BigInt(identity.routeGeneration) } } });
    expect(replay.operation?.mutation?.payload).toMatchObject({ value: { peer: { routeGeneration: 5n } } });
    expect(first.operation?.requestSha256Hex).toMatch(/^[a-f0-9]{64}$/u);
    expect(replay.operation?.requestSha256Hex).toBe(first.operation?.requestSha256Hex);
    const reread = await invoke(services.operation.getOperation, { operationId: "operation-device-peer-true" }, context()) as contract.GetOperationResponse;
    expect(reread.operation?.mutation).toEqual(restored.operation?.mutation);

    const mutationCallsBeforeRebind = mutate.mock.calls.length;
    await expect(invoke(services.operation.submitOperation, {
      operationId: "operation-device-peer-rebind",
      connectionId: connection.id,
      mutation: create(contract.OperationMutationSchema, {
        preconditions: [{
          entity: { kind: contract.EntityKind.TARGET, id: created!.descriptor.id },
          expectedRevision: { value: created!.revision }
        }],
        payload: {
          case: "updateTarget",
          value: create(contract.UpdateTargetMutationSchema, {
            targetId: created!.descriptor.id,
            location: create(contract.WorkspaceLocationSchema, {
              kind: { case: "serviceNode", value: {} }
            })
          })
        }
      })
    }, context())).rejects.toMatchObject({
      code: Code.FailedPrecondition,
      message: expect.stringContaining("immutable")
    });
    expect(mutate).toHaveBeenCalledTimes(mutationCallsBeforeRebind);
    expect(upsertTarget).toHaveBeenCalledOnce();
  });

  it.each([
    {
      name: "service-node",
      descriptor: {
        id: "target-local",
        backendId: "pi",
        displayName: "Local project",
        workspaceRoot: "D:\\project",
        managed: false,
        trusted: true
      },
      expected: {
        id: "workspace-local",
        root: "D:\\project",
        displayName: "Local project",
        trusted: true
      }
    },
    {
      name: "remote",
      descriptor: {
        id: "target-remote",
        backendId: "pi",
        displayName: "Remote project",
        workspaceRoot: "D:\\service-copy",
        managed: false,
        trusted: false,
        remoteWorkspace: { kind: "ssh", hostTargetId: "target-remote", hostId: "build-host", workspaceRoot: "/srv/project" }
      },
      expected: {
        id: "workspace-remote",
        root: "/srv/project",
        displayName: "Remote project",
        trusted: false,
        remote: { targetId: "target-remote", binding: {
          kind: "ssh", hostTargetId: "target-remote", hostId: "build-host", workspaceRoot: "/srv/project"
        } }
      }
    }
  ])("prepares the exact durable $name Target workspace binding and revision", async ({ descriptor, expected }) => {
    const target = { descriptor, metadata: { workspaceId: expected.id }, revision: 7n, createdAt: 1, updatedAt: 2 };
    const register = vi.fn(async (registration) => registration);
    const fence = vi.fn();
    const services = createConnectServices(stubApplication({
      store: { getTarget: () => target },
      workspaces: { register, listRegistrations: () => [] },
      connections: { authenticate: () => ({ id: "connection", authKeyDigest: "digest", state: "active" }), fence }
    }));

    const response = await invoke(services.target.prepareTargetWorkspace, {
      targetId: descriptor.id,
      expectedTargetRevision: { value: 7n }
    }, context()) as contract.PrepareTargetWorkspaceResponse;

    expect(register).toHaveBeenCalledExactlyOnceWith(expected);
    expect(fence).toHaveBeenCalledOnce();
    expect(response.workspace).toMatchObject({
      workspaceId: expected.id,
      targetId: descriptor.id,
      version: { revision: { value: 7n } }
    });
  });

  it("returns a retryable product reason for an unavailable directory and rejects a stale Target before registration", async () => {
    const target = {
      descriptor: { id: "target-missing", backendId: "pi", displayName: "Missing", workspaceRoot: "D:\\missing", managed: false, trusted: false },
      metadata: { workspaceId: "workspace-missing" },
      revision: 3n,
      createdAt: 1,
      updatedAt: 2
    };
    const register = vi.fn(async () => { throw new Error("ENOENT D:\\private\\missing"); });
    const services = createConnectServices(stubApplication({
      store: { getTarget: () => target },
      workspaces: { register },
      connections: { authenticate: () => ({ id: "connection", authKeyDigest: "digest", state: "active" }), fence: vi.fn() }
    }));

    await expect(invoke(services.target.prepareTargetWorkspace, {
      targetId: target.descriptor.id,
      expectedTargetRevision: { value: 3n }
    }, context())).rejects.toMatchObject({
      code: Code.FailedPrecondition,
      rawMessage: expect.not.stringContaining("private")
    });
    await expect(invoke(services.target.prepareTargetWorkspace, {
      targetId: target.descriptor.id,
      expectedTargetRevision: { value: 2n }
    }, context())).rejects.toThrow("changed concurrently");
    expect(register).toHaveBeenCalledTimes(1);
  });

  it("does not return workspace readiness after the owning connection is revoked during validation", async () => {
    const target = {
      descriptor: { id: "target-revoked", backendId: "pi", displayName: "Revoked", workspaceRoot: "D:\\revoked", managed: false, trusted: true },
      metadata: { workspaceId: "workspace-revoked" },
      revision: 4n,
      createdAt: 1,
      updatedAt: 2
    };
    const connections = revocableConnections();
    const register = vi.fn(async (registration) => {
      connections.revoke();
      return registration;
    });
    const services = createConnectServices(stubApplication({
      store: { getTarget: () => target },
      workspaces: { register },
      connections
    }));

    await expect(invoke(services.target.prepareTargetWorkspace, {
      targetId: target.descriptor.id,
      expectedTargetRevision: { value: target.revision }
    }, context())).rejects.toMatchObject({ code: "AUTH_REVOKED" });
    expect(register).toHaveBeenCalledOnce();
    expect(connections.fence).toHaveBeenCalledOnce();
  });

  it("serializes workspace preparation with Target archival", async () => {
    const target = {
      descriptor: { id: "target-serial", backendId: "pi", displayName: "Serial", workspaceRoot: "D:\\serial", managed: false, trusted: false },
      metadata: { workspaceId: "workspace-serial" },
      revision: 1n,
      createdAt: 1,
      updatedAt: 2
    };
    let releaseRegistration!: () => void;
    const registrationGate = new Promise<void>((resolve) => { releaseRegistration = resolve; });
    const register = vi.fn(async (registration) => { await registrationGate; return registration; });
    const upsertTarget = vi.fn();
    const store = { findOperation: () => undefined, getTarget: () => target, upsertTarget };
    const outcome = { accepted: true, resultCase: "target", entityId: target.descriptor.id } as const;
    const record = {
      id: "operation-archive-serial",
      connectionId: "connection",
      kind: "archiveTarget",
      body: {},
      bodyHash: "hash",
      completionMode: "synchronous",
      status: "completed",
      response: outcome,
      createdAt: 1,
      updatedAt: 2,
      revision: 1n
    } as const;
    const mutate = vi.fn(async (input: { commit: (value: typeof store) => unknown }) => ({
      replayed: false,
      value: input.commit(store),
      operation: record
    }));
    const services = createConnectServices(stubApplication({
      store,
      workspaces: { register },
      sessionHost: { mutate },
      connections: { authenticate: () => ({ id: "connection", authKeyDigest: "digest", state: "active" }), fence: vi.fn() }
    }));
    const preparation = invoke(services.target.prepareTargetWorkspace, {
      targetId: target.descriptor.id,
      expectedTargetRevision: { value: 1n }
    }, context());
    await vi.waitFor(() => expect(register).toHaveBeenCalledOnce());
    const mutation = create(contract.OperationMutationSchema, {
      payload: { case: "archiveTarget", value: create(contract.ArchiveTargetMutationSchema, { targetId: target.descriptor.id, archived: true }) }
    });
    const archival = invoke(services.operation.submitOperation, {
      operationId: record.id,
      connectionId: "connection",
      mutation
    }, context());
    await Promise.resolve();
    expect(mutate).not.toHaveBeenCalled();

    releaseRegistration();
    await preparation;
    await archival;
    expect(mutate).toHaveBeenCalledOnce();
    expect(upsertTarget).toHaveBeenCalledWith(target.descriptor, expect.objectContaining({ state: "archived" }));
  });

  it("holds Target mutation serialization through a revision-fenced task creation", async () => {
    const target = {
      descriptor: { id: "target-create-serial", backendId: "pi", displayName: "Serial", workspaceRoot: "D:\\serial", managed: false, trusted: true },
      metadata: { workspaceId: "workspace-create-serial" },
      revision: 5n,
      createdAt: 1,
      updatedAt: 2
    };
    const store = { findOperation: () => undefined, getTarget: () => target };
    let markCreateStarted!: () => void;
    let releaseCreate!: () => void;
    const createStarted = new Promise<void>((resolve) => { markCreateStarted = resolve; });
    const createGate = new Promise<void>((resolve) => { releaseCreate = resolve; });
    const mutate = vi.fn(async (input: {
      kind: string;
      precondition?: (value: typeof store) => void;
    }) => {
      if (input.kind === "createSession") {
        input.precondition?.(store);
        markCreateStarted();
        await createGate;
        throw new Error("creation stopped after serialization audit");
      }
      throw new Error("archival reached serialization audit");
    });
    const services = createConnectServices(stubApplication({
      store,
      sessionHost: { mutate },
      connections: { authenticate: () => ({ id: "connection", authKeyDigest: "digest", state: "active" }) }
    }));
    const creationMutation = create(contract.OperationMutationSchema, {
      preconditions: [{
        entity: { kind: contract.EntityKind.TARGET, id: target.descriptor.id },
        expectedRevision: { value: target.revision }
      }],
      payload: {
        case: "createSession",
        value: create(contract.CreateSessionMutationSchema, {
          backendId: target.descriptor.backendId,
          targetId: target.descriptor.id,
          displayName: "Task",
          permissionMode: contract.PermissionMode.ASK,
          initialPlacement: contract.NativeSessionPlacement.PROJECT
        })
      }
    });
    const creation = invoke(services.operation.submitOperation, {
      operationId: "operation-create-serial",
      connectionId: "connection",
      mutation: creationMutation
    }, context());
    const creationResult = creation.then(() => undefined, (error: unknown) => error);
    await createStarted;

    const archival = invoke(services.operation.submitOperation, {
      operationId: "operation-archive-after-create",
      connectionId: "connection",
      mutation: create(contract.OperationMutationSchema, {
        payload: { case: "archiveTarget", value: { targetId: target.descriptor.id, archived: true } }
      })
    }, context());
    const archivalResult = archival.then(() => undefined, (error: unknown) => error);
    await Promise.resolve();
    expect(mutate).toHaveBeenCalledTimes(1);

    releaseCreate();
    expect(await creationResult).toMatchObject({ message: expect.stringContaining("creation stopped") });
    expect(await archivalResult).toMatchObject({ message: expect.stringContaining("archival reached") });
    expect(mutate.mock.calls.map(([input]) => input.kind)).toEqual(["createSession", "archiveTarget"]);
  });

  it("restores an archived project and keeps a deleted project out of the catalog and workspace preparation", async () => {
    const directory = mkdtempSync(join(tmpdir(), "joko-project-lifecycle-"));
    const workspaceRoot = join(directory, "project");
    mkdirSync(workspaceRoot);
    const file = join(workspaceRoot, "notes.txt");
    writeFileSync(file, "Keep this project file.");
    const store = new OperationalStore(":memory:");
    const workspaces = new WorkspaceService();
    const artifacts = new ArtifactStore({ rootDirectory: join(directory, "artifacts"), repository: new OperationalArtifactRepository(store), ingestRoots: [] });
    const host = new SessionHost(store, artifacts, []);
    const connections = new ConnectionManager(store);
    const token = "fixture-project-owner";
    const owner = store.createConnection({ id: "project-owner", name: "Project owner", authKeyDigest: digestAuthKey(token) });
    const application = { ...stubApplication({ store, workspaces }), connections, sessionHost: host };
    const transport = createRouterTransport(router => registerConnectServices(router, application));
    const operations = createClient(contract.OperationService, transport);
    const targets = createClient(contract.TargetService, transport);
    const events = createClient(contract.EventService, transport);
    const auth = { headers: { authorization: `Bearer ${token}` } };
    const targetId = "ordinary-project";
    const workspaceId = "ordinary-workspace";
    const archived = (value: boolean) => create(contract.OperationMutationSchema, {
      payload: { case: "archiveTarget", value: { targetId, archived: value } }
    });
    const submit = (operationId: string, mutation: contract.OperationMutation) =>
      operations.submitOperation({ operationId, connectionId: owner.id, mutation }, auth);
    try {
      store.upsertBackend({
        id: "pi", adapterKind: "fixture", instanceGeneration: 0, displayName: "Pi",
        version: "test", health: "healthy", installationState: "installed", authenticationState: "authenticated",
        capabilities: new Map(), models: [], tools: [], diagnostics: []
      });
      store.upsertTarget({
        id: targetId, backendId: "pi", displayName: "Ordinary project", workspaceRoot, managed: false, trusted: true
      }, { workspaceId });
      const prepare = () => targets.prepareTargetWorkspace({
        targetId, expectedTargetRevision: { value: store.getTarget(targetId).revision }
      }, auth);
      const listArchived = () => targets.listTargets({ backendId: "pi", state: contract.TargetState.ARCHIVED }, auth);
      await expect(prepare()).resolves.toMatchObject({ workspace: { workspaceId, targetId, trusted: true } });
      await expect(submit("archive-project", archived(true))).resolves.toMatchObject({ operation: { state: contract.OperationState.SUCCEEDED } });
      await expect(listArchived()).resolves.toMatchObject({ targets: [{ targetId }] });
      await expect(prepare()).rejects.toMatchObject({ code: Code.FailedPrecondition });
      await expect(submit("restore-project", archived(false))).resolves.toMatchObject({
        operation: { state: contract.OperationState.SUCCEEDED, result: {
          payload: { case: "target", value: { targetId, state: contract.TargetState.ACTIVE } }
        } }
      });
      await expect(prepare()).resolves.toMatchObject({ workspace: { workspaceId, targetId } });

      const deletion = create(contract.OperationMutationSchema, {
        payload: { case: "deleteTarget", value: { targetId, deleteManagedWorkspace: false } }
      });
      const deleted = await submit("delete-project", deletion);
      expect(deleted.operation).toMatchObject({ state: contract.OperationState.SUCCEEDED, result: {
        payload: { case: "target", value: { targetId } }
      } });
      const tombstone = store.getTarget(targetId);
      expect(tombstone.metadata).toMatchObject({ state: "archived", deletedAt: expect.any(Number) });
      expect(workspaces.listRegistrations()).toEqual([]);
      expect(readFileSync(file, "utf8")).toBe("Keep this project file.");
      await expect(listArchived()).resolves.toMatchObject({ targets: [] });
      await expect(targets.listTargets({}, auth)).resolves.toMatchObject({ targets: [] });
      await expect(targets.getTarget({ targetId }, auth)).rejects.toMatchObject({ code: Code.NotFound });
      await expect(events.getSnapshot({}, auth)).resolves.toMatchObject({ snapshot: { targets: [], workspaces: [] } });
      await expect(events.getSnapshot({ scope: { kind: { case: "target", value: { targetId } } } }, auth))
        .rejects.toMatchObject({ code: Code.NotFound });
      await expect(events.getSnapshot({ scope: { kind: { case: "workspace", value: { workspaceId } } } }, auth))
        .rejects.toMatchObject({ code: Code.NotFound });
      await expect(submit("restore-deleted-project", archived(false))).rejects.toMatchObject({ code: Code.NotFound });
      await expect(submit("rename-deleted-project", create(contract.OperationMutationSchema, {
        preconditions: [{ entity: { kind: contract.EntityKind.TARGET, id: targetId }, expectedRevision: { value: tombstone.revision } }],
        payload: { case: "updateTarget", value: { targetId, displayName: "Retired project" } }
      }))).rejects.toMatchObject({ code: Code.NotFound });
      await expect(prepare()).rejects.toMatchObject({ code: Code.NotFound });
      await expect(submit("delete-project-again", deletion)).rejects.toMatchObject({ code: Code.NotFound });
      await expect(submit("delete-project", deletion)).resolves.toEqual(deleted);
      const lookup = await operations.getOperation({ operationId: "delete-project" }, auth);
      expect(lookup.operation).toEqual(deleted.operation);
      expect(store.getTarget(targetId)).toEqual(tombstone);
      expect(workspaces.listRegistrations()).toEqual([]);
    } finally {
      await host.dispose();
      await workspaces.close();
      store.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  async function reviewedProjectFixture() {
    const directory = realpathSync(mkdtempSync(join(tmpdir(), "joko-project-import-")));
    const privateRoot = join(directory, "private"), parentPath = join(directory, "projects");
    mkdirSync(parentPath);
    const store = new OperationalStore(join(directory, "store.db"));
    const workspaces = new WorkspaceService();
    const artifacts = new ArtifactStore({ rootDirectory: privateRoot, repository: new OperationalArtifactRepository(store), ingestRoots: [] });
    await artifacts.initialize();
    const adapter = new FakeBackendAdapter(PI_LIKE_PROFILE);
    const host = new SessionHost(store, artifacts, [adapter]);
    await host.initialize();
    const backendId = adapter.id;
    const backend = store.getBackend(backendId).descriptor;
    store.upsertBackend({ ...backend, capabilities: new Map(backend.capabilities).set("workspace.extra_dirs", { key: "workspace.extra_dirs", supported: true }) });
    const connections = new ConnectionManager(store);
    const token = "creation-original", secondToken = "creation-other";
    const owner = store.createConnection({ id: "phone", name: "Phone", authKeyDigest: digestAuthKey(token) });
    const second = store.createConnection({ id: "desktop", name: "Desktop", authKeyDigest: digestAuthKey(secondToken) });
    const cleanups: (() => unknown)[] = [];
    const application = { ...stubApplication({ store, workspaces, config: { publicOrigin: "https://orchestrator.example.test",
      dataDirectory: privateRoot } }), connections, sessionHost: host, registerServiceCleanup(cleanup: () => void) {
        cleanups.push(cleanup);
        return () => {};
      } };
    const connect = () => {
      const transport = createRouterTransport(router => registerConnectServices(router, application));
      return { operations: createClient(contract.OperationService, transport), targets: createClient(contract.TargetService, transport) };
    };
    const { targets, operations } = connect();
    const auth = { headers: { authorization: "Bearer " + token } };
    const other = { headers: { authorization: "Bearer " + secondToken } };
    const prepare = async (operationId: string, values: Partial<Omit<contract.ProjectCreationDraft, "$typeName" | "$unknown">>) => {
      const draft = create(contract.ProjectCreationDraftSchema, { backendId, ...values });
      const review = await targets.getProjectCreationReview({ draft }, auth);
      const input = { draft, reviewKey: review.reviewKey, confirmRepository: !!draft.repositoryUrl, confirmDirectories: !!draft.directories.length };
      const request = (patch: Partial<contract.CreateReviewedProjectMutation> = {}) => ({ operationId, connectionId: owner.id,
        mutation: create(contract.OperationMutationSchema, { payload: { case: "createReviewedProject", value: { ...input, ...patch } } }) });
      return { draft, review, request };
    };
    return { directory, parentPath, privateRoot, store, workspaces, host, adapter, owner, second, connections,
      targets, operations, auth, other, prepare, connect,
      async close() {
        for (const cleanup of cleanups) await cleanup();
        await host.dispose();
        await workspaces.close();
        store.close();
        rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
      } };
  }

  it.skipIf(process.platform === "win32")("keeps a literal POSIX folder through reviewed project creation and rejects a replaced directory", async () => {
    const fixture = await reviewedProjectFixture();
    const { parentPath, prepare, operations, auth, store } = fixture;
    try {
      const sibling = join(parentPath, "Repo"), serverPath = join(parentPath, "Repo ");
      mkdirSync(sibling);
      mkdirSync(serverPath);
      const preview = await prepare("padded-folder", { serverPath });
      expect(preview.review).toMatchObject({ serverPath, existingDirectory: true, displayName: '"Repo "' });
      expect((await operations.submitOperation(preview.request(), auth)).operation?.state).toBe(contract.OperationState.SUCCEEDED);
      expect(store.listTargets().some(row => row.descriptor.workspaceRoot === serverPath && !row.descriptor.trusted)).toBe(true);
      expect(store.listTargets().some(row => row.descriptor.workspaceRoot === sibling)).toBe(false);
      const literal = join(parentPath, "\\Repo ");
      mkdirSync(literal);
      const original = await prepare("literal-folder", { serverPath: literal });
      expect(original.review).toMatchObject({ serverPath: literal, displayName: JSON.stringify("\\Repo ") });
      renameSync(literal, literal + "-moved");
      mkdirSync(literal);
      await expect(operations.submitOperation(original.request(), auth)).rejects.toMatchObject({ code: Code.FailedPrecondition });
      expect(store.findOperation("literal-folder")).toBeUndefined();
    } finally { await fixture.close(); }
  });

  it("binds reviewed project creation to the original connection, actual allocation, permissions and folder identities", async () => {
    const fixture = await reviewedProjectFixture();
    const { directory, parentPath, privateRoot, store, operations, auth, other, second, prepare, host } = fixture;
    try {
      const first = join(directory, "first"), secondRoot = join(directory, "second");
      const requestedPath = join(parentPath, "Demo");
      for (const path of [first, secondRoot, requestedPath]) mkdirSync(path);
      const directories = [first, secondRoot].map(serverPath => create(contract.ProjectDirectorySpecSchema,
        { serverPath, access: contract.ExtraDirectoryAccess.READ_WRITE }));
      const draft = { parentPath, displayName: "Demo", directories, projectIcon: "text:D:blue", projectNotificationsMuted: true };
      await expect(prepare("protected", { ...draft, parentPath: privateRoot })).rejects.toMatchObject({ code: Code.FailedPrecondition });
      const before = await prepare("initial", draft);
      const serverPath = join(parentPath, "Demo-2");
      expect(before.review).toMatchObject({ requestedPath, serverPath, requestedPathIsDirectory: true, existingDirectory: false });
      expect(existsSync(serverPath)).toBe(false);
      await expect(operations.submitOperation(before.request({ confirmDirectories: false }), auth)).rejects.toMatchObject({ code: Code.InvalidArgument });
      await expect(operations.submitOperation({ ...before.request(), connectionId: second.id }, other)).rejects.toMatchObject({ code: Code.FailedPrecondition });
      mkdirSync(serverPath);
      await expect(operations.submitOperation(before.request(), auth)).rejects.toMatchObject({ code: Code.FailedPrecondition });
      expect(existsSync(join(parentPath, "Demo-3"))).toBe(false);
      rmdirSync(serverPath);
      renameSync(first, first + "-old");
      mkdirSync(first);
      await expect(operations.submitOperation(before.request(), auth)).rejects.toMatchObject({ code: Code.FailedPrecondition });
      expect(store.findOperation("initial")).toBeUndefined();
      const ready = await prepare("approved", draft);
      expect(ready.review.reviewKey).not.toBe(before.review.reviewKey);
      const { operation } = await operations.submitOperation(ready.request(), auth);
      expect(operation?.state).toBe(contract.OperationState.SUCCEEDED);
      const target = store.listTargets().find(row => row.descriptor.workspaceRoot === serverPath)!;
      expect(target).toMatchObject({ descriptor: { displayName: "Demo", trusted: false },
        metadata: { projectIcon: draft.projectIcon, projectNotificationsMuted: true } });
      expect(host.extraDirectories.projectSnapshot(target.descriptor.id).records.map(row => row.path)).toEqual([first, secondRoot]);
      expect(operation?.mutation?.payload.value).not.toHaveProperty("draft");
      expect(JSON.stringify(store.getOperation("approved").body)).not.toContain("first");
      expect((await operations.submitOperation(ready.request(), auth)).operation?.state).toBe(contract.OperationState.SUCCEEDED);
      expect(existsSync(join(parentPath, "Demo-3"))).toBe(false);
      const existing = await prepare("existing", { serverPath: requestedPath });
      expect(existing.review).toMatchObject({ serverPath: requestedPath, displayName: "Demo", existingDirectory: true });
      renameSync(requestedPath, requestedPath + "-elsewhere");
      mkdirSync(requestedPath);
      await expect(operations.submitOperation(existing.request(), auth)).rejects.toMatchObject({ code: Code.FailedPrecondition });
    } finally { await fixture.close(); }
  });

  it("keeps a reviewed project import on its original connection across reconnect, cancellation and a shallow retry", async () => {
    const fixture = await reviewedProjectFixture();
    const { directory, parentPath, store, targets, operations, auth, other, prepare, connect, workspaces } = fixture;
    let hold = true;
    const origin = await serveProjectGit(directory, () => hold);
    try {
      const draft = { parentPath, repositoryUrl: origin.url };
      const { review, request } = await prepare("download", draft);
      expect(review).toMatchObject({ repositoryUrl: origin.url, serverPath: join(parentPath, "example"), displayName: "example" });
      await expect(operations.submitOperation(request({ confirmRepository: false }), auth)).rejects.toMatchObject({ code: Code.InvalidArgument });
      expect(origin.requests).toEqual([]);
      expect(existsSync(review.serverPath)).toBe(false);
      const submission = request();
      const { operation } = await operations.submitOperation(submission, auth);
      expect(operation?.mutation?.payload.value).not.toHaveProperty("draft");
      await vi.waitFor(() => expect(origin.requests).toHaveLength(1), { timeout: 8_000 });
      const connected = connect();
      const id = { operationId: "download" };
      const live = (await connected.targets.listProjectImports({}, auth)).jobs;
      expect(live).toMatchObject([{ ...id, draft, state: contract.ProjectImportState.CLONING, progress: { phase: contract.ProjectClonePhase.CONNECTING } }]);
      expect((await targets.listProjectImports({}, other)).jobs).toEqual([]);
      await expect(targets.cancelProjectImport(id, other)).rejects.toMatchObject({ code: Code.NotFound });
      await expect(targets.dismissProjectImport(id, auth)).rejects.toMatchObject({ code: Code.FailedPrecondition });
      expect((await connected.operations.submitOperation(submission, auth)).operation?.state).toBe(operation?.state);
      expect(origin.requests).toHaveLength(1);
      const coldPath = store.filePath + ".history-maintenance.work";
      expect(await store.createHistoryMaintenanceCopy({ workingPath: coldPath, expectedRevision: store.health().revision })).toBe(true);
      const cold = new OperationalStore(coldPath);
      try {
        expect(cold.recoverStartup().recoveredEffectOperationIds).toContain(id.operationId);
        const restarted = { ...stubApplication({ store: cold }), connections: new ConnectionManager(cold) };
        const transport = createRouterTransport(router => registerConnectServices(router, restarted));
        const after = createClient(contract.OperationService, transport), catalog = createClient(contract.TargetService, transport);
        const interrupted = { state: contract.OperationState.FAILED, error: { code: "EFFECT_OUTCOME_UNKNOWN" } };
        expect((await after.getOperation(id, auth)).operation).toMatchObject(interrupted);
        expect((await after.submitOperation(submission, auth)).operation).toMatchObject(interrupted);
        expect((await catalog.listProjectImports({}, auth)).jobs).toEqual([]);
        expect(cold.listTargets()).toHaveLength(0);
        expect(origin.requests).toHaveLength(1);
      } finally { cold.close(); }
      expect((await connected.targets.cancelProjectImport(id, auth)).job?.state).toBe(contract.ProjectImportState.CANCELLING);
      await vi.waitFor(async () => {
        expect((await operations.getOperation(id, auth)).operation?.state).toBe(contract.OperationState.CANCELLED);
      }, { timeout: 10_000 });
      expect((await targets.listProjectImports({}, auth)).jobs).toMatchObject([{ ...id, state: contract.ProjectImportState.FAILED,
        failure: contract.ProjectImportFailure.CANCELLED, exitUnconfirmed: false }]);
      expect(store.listTargets()).toHaveLength(0);
      expect(workspaces.listRegistrations()).toHaveLength(0);
      hold = false;
      const retry = { ...draft, shallow: true, replaceImportOperationId: id.operationId };
      await expect(prepare("wrong-source", { ...retry, repositoryUrl: origin.url.replace("example.git", "other.git") }))
        .rejects.toMatchObject({ code: Code.FailedPrecondition });
      const ready = await prepare("retry", retry);
      const requests = ready.request();
      await operations.submitOperation(requests, auth);
      await vi.waitFor(async () => {
        expect((await connected.operations.getOperation({ operationId: "retry" }, auth)).operation?.state).toBe(contract.OperationState.SUCCEEDED);
      }, { timeout: 15_000 });
      const path = ready.review.serverPath;
      expect(readFileSync(join(path, "version.txt"), "utf8")).toBe("second");
      expect(existsSync(join(path, ".git", "shallow"))).toBe(true);
      const target = store.listTargets().find(row => row.descriptor.workspaceRoot === path)!;
      expect(target.descriptor.trusted).toBe(false);
      expect((await targets.listProjectImports({}, auth)).jobs).toMatchObject([{ operationId: "retry", targetId: target.descriptor.id,
        state: contract.ProjectImportState.COMPLETED, draft: { shallow: true, repositoryUrl: origin.url } }]);
      expect(JSON.stringify(store.getOperation("retry").body)).not.toContain(origin.url);
      const network = origin.requests.slice();
      expect((await targets.cancelProjectImport({ operationId: "retry" }, auth)).job?.state).toBe(contract.ProjectImportState.COMPLETED);
      await targets.dismissProjectImport({ operationId: "retry" }, auth);
      expect((await connected.targets.listProjectImports({}, auth)).jobs).toEqual([]);
      expect((await connected.operations.submitOperation(requests, auth)).operation?.state).toBe(contract.OperationState.SUCCEEDED);
      await expect(operations.submitOperation(ready.request({ confirmRepository: false }), auth)).rejects.toBeInstanceOf(ConnectError);
      expect(origin.requests).toEqual(network);
      expect(store.listTargets()).toHaveLength(1);
    } finally { await origin.close(); await fixture.close(); }
  }, 45_000);

  it("interrupts a reviewed project import on original connection retirement and never registers the checkout", async () => {
    const fixture = await reviewedProjectFixture();
    const { directory, parentPath, store, operations, auth, other, prepare, connections, owner, targets, workspaces } = fixture;
    const origin = await serveProjectGit(directory, () => true);
    try {
      const { request } = await prepare("retire", { parentPath, repositoryUrl: origin.url });
      await operations.submitOperation(request(), auth);
      await vi.waitFor(() => expect(origin.requests).toHaveLength(1), { timeout: 8_000 });
      connections.revoke(owner.id);
      await vi.waitFor(() => expect(store.getOperation("retire").status).toBe("failed"), { timeout: 10_000 });
      await expect(targets.listProjectImports({}, auth)).rejects.toBeInstanceOf(ConnectError);
      expect((await targets.listProjectImports({}, other)).jobs).toEqual([]);
      expect(store.listTargets()).toEqual([]);
      expect(workspaces.listRegistrations()).toEqual([]);
      expect(origin.requests).toHaveLength(1);
    } finally { await origin.close(); await fixture.close(); }
  }, 25_000);

  it("browses and replaces only the reviewed project directories on the original SSH Host and connection", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "joko-ssh-grants-")));
    const store = new OperationalStore(":memory:");
    const targetId = "ssh-project", hostTargetId = "source", hostId = "builder";
    let revision = 3n;
    const binding = { kind: "ssh", hostTargetId, hostId, workspaceRoot: "/project" } as const;
    const list = vi.fn(async (_path: string) => [{ name: "docs", kind: "directory" }, { name: "shortcut", kind: "symbolic_link" },
      { name: "file", kind: "file" }]);
    const realpath = vi.fn(async (path: string) => path === "." ? "/home" : path === "/home/shortcut" ? "/elsewhere" : path);
    const files = vi.fn(async () => ({ files: { list, realpath, stat: async () => ({ kind: "directory" }) },
      assertCurrent: vi.fn() } as unknown as RemoteFileAuthority));
    const execution = { files } as unknown as RemoteExecutionRouter;
    const sshProjectDirectories = new SshProjectDirectories(store, { get: () => ({ ownerId: "owner", targetId: hostTargetId,
      id: hostId, hostname: "build", user: "person", port: 22, source: "manual", authenticationMode: "system_agent",
      autoConnect: false, autoConnectRevision: 1n, trust: { algorithm: "test", fingerprint: "key", pinnedAt: 1 },
      status: { state: "ready", changedAt: 2 }, createdAt: 1, updatedAt: 2, revision }) }, execution);
    const workspaces = new WorkspaceService({ remoteDelegate: new RemoteWorkspaceService(execution) });
    const artifacts = new ArtifactStore({ rootDirectory: root, repository: new OperationalArtifactRepository(store), ingestRoots: [] });
    const host = new SessionHost(store, artifacts, [], { sshProjectDirectories });
    const connections = new ConnectionManager(store);
    const auth = { headers: { authorization: "Bearer ssh-project-test" } }, other = { headers: { authorization: "Bearer other-owner" } };
    const owner = store.createConnection({ id: "phone", name: "Phone", authKeyDigest: digestAuthKey("ssh-project-test") });
    store.createConnection({ id: "desktop", name: "Desktop", authKeyDigest: digestAuthKey("other-owner") });
    const application = { ...stubApplication({ store, workspaces, config: { publicOrigin: "https://orchestrator.example.test",
      dataDirectory: root } }), connections, sessionHost: host };
    const transport = createRouterTransport(router => registerConnectServices(router, application));
    const operations = createClient(contract.OperationService, transport), targets = createClient(contract.TargetService, transport);
    try {
      store.upsertBackend({
        id: "pi", adapterKind: "pi", instanceGeneration: 0, displayName: "Pi",
        version: "test", health: "healthy", installationState: "installed", authenticationState: "authenticated",
        capabilities: new Map([["workspace.extra_dirs", { key: "workspace.extra_dirs", supported: true }]]),
        models: [], tools: [], diagnostics: []
      });
      const source = store.upsertTarget({ id: hostTargetId, backendId: "pi", displayName: "Source",
        workspaceRoot: root, managed: false, trusted: true }, {});
      store.upsertTarget({ ...source.descriptor, id: targetId, displayName: "SSH", remoteWorkspace: binding }, {});
      const review = () => targets.getProjectDirectoryReview({ targetId, expectedRevision: { value: store.getTarget(targetId).revision } }, auth);
      const first = await review();
      expect(first).toMatchObject({ canAdd: true, sshLocation: { hostId, hostTargetId, workspaceRootDisplay: "/project" } });
      const request = { targetId, expectedRevision: first.targetRevision, reviewKey: first.reviewKey, path: "" };
      await expect(targets.listReviewedSshProjectDirectories(request, other)).rejects.toMatchObject({ code: Code.Aborted });
      await expect(targets.listReviewedSshProjectDirectories({ ...request, path: "C:\\work" }, auth)).rejects.toMatchObject({ code: Code.InvalidArgument });
      expect(files).not.toHaveBeenCalled();
      const response = await targets.listReviewedSshProjectDirectories(request, auth);
      expect(response).toMatchObject({ path: "/home", parentPath: "/", sshReviewKey: first.reviewKey, truncated: true,
        directories: [{ name: "docs", path: "/home/docs" }] });
      expect(files).toHaveBeenCalledWith(binding, expect.any(AbortSignal));
      expect(JSON.stringify(response)).not.toContain("shortcut");
      list.mockImplementationOnce(async () => { revision++; return []; });
      await expect(targets.listReviewedSshProjectDirectories(request, auth)).rejects.toMatchObject({ code: Code.Aborted });
      const submit = (operationId: string, reviewKey: string) => operations.submitOperation({ operationId, connectionId: owner.id,
        mutation: create(contract.OperationMutationSchema, {
          preconditions: [{ entity: { kind: contract.EntityKind.TARGET, id: targetId }, expectedRevision: first.targetRevision }],
          payload: { case: "updateTarget", value: { targetId, displayName: "Approved", projectDirectories: {
            reviewKey, directories: [{ serverPath: "/home/docs", access: contract.ExtraDirectoryAccess.READ_WRITE }] } } }
        }) }, auth);
      await expect(submit("ssh-stale", first.reviewKey)).rejects.toMatchObject({ code: Code.Aborted });
      expect(store.getTarget(targetId).descriptor.displayName).toBe("SSH");
      const next = await review();
      const saved = await submit("ssh-save", next.reviewKey);
      expect(saved.operation).toMatchObject({ state: contract.OperationState.SUCCEEDED, result: { payload: { case: "target",
        value: { projectDirectoryReviewAvailable: false, sshProjectDirectoryReviewAvailable: true } } } });
      const probes = realpath.mock.calls.length;
      expect((await submit("ssh-save", next.reviewKey)).operation?.state).toBe(contract.OperationState.SUCCEEDED);
      expect(realpath).toHaveBeenCalledTimes(probes);
      expect((await review()).directories).toMatchObject([{ serverPath: "/home/docs", access: contract.ExtraDirectoryAccess.READ_WRITE }]);
      expect(host.extraDirectories.listForTarget(targetId)).toEqual([]);
      expect(host.extraDirectories.resolveSelection(targetId, undefined)).toMatchObject([{ path: "/home/docs" }]);
      expect(workspaces.listRegistrations()).toMatchObject([{ root: "/project", displayName: "Approved", remote: { binding } }]);
      await expect(targets.listReviewedSshProjectDirectories({ ...request, reviewKey: next.reviewKey }, auth)).rejects.toMatchObject({ code: Code.Aborted });
    } finally {
      await host.dispose(); await workspaces.close(); store.close(); rmSync(root, { recursive: true, force: true });
    }
  });

  it("replaces only the reviewed project directories with the profile and retries only a failed runtime refresh", async () => {
    const directory = realpathSync(mkdtempSync(join(tmpdir(), "joko-directory-review-")));
    const store = new OperationalStore(":memory:");
    const workspaces = new WorkspaceService();
    const privateRoot = join(directory, "private");
    const artifacts = new ArtifactStore({ rootDirectory: privateRoot, repository: new OperationalArtifactRepository(store), ingestRoots: [] });
    const host = new SessionHost(store, artifacts, []);
    const connections = new ConnectionManager(store);
    const token = "fixture-directory-owner", secondToken = "fixture-other-owner";
    const owner = store.createConnection({ id: "phone", name: "Phone", authKeyDigest: digestAuthKey(token) });
    const second = store.createConnection({ id: "desktop", name: "Desktop", authKeyDigest: digestAuthKey(secondToken) });
    const application = { ...stubApplication({ store, workspaces, config: { publicOrigin: "https://orchestrator.example.test",
      dataDirectory: privateRoot } }), connections, sessionHost: host };
    const transport = createRouterTransport(router => registerConnectServices(router, application));
    const operations = createClient(contract.OperationService, transport), targets = createClient(contract.TargetService, transport);
    const targetId = "directory-project";
    const auth = { headers: { authorization: `Bearer ${token}` } };
    const other = { headers: { authorization: `Bearer ${secondToken}` } };
    const root = join(directory, "main"), first = join(directory, "first"), added = join(directory, "second");
    const workbench = join(directory, "workbench");
    const readOnly = contract.ExtraDirectoryAccess.READ_ONLY, write = contract.ExtraDirectoryAccess.READ_WRITE;
    const row = (serverPath: string, access = write) => ({ serverPath, access });
    const review = () => targets.getProjectDirectoryReview({ targetId, expectedRevision: { value: store.getTarget(targetId).revision } }, auth);
    const update = (operationId: string, before: contract.GetProjectDirectoryReviewResponse,
      directories: ReturnType<typeof row>[], name = "Reviewed") => ({ operationId, connectionId: owner.id,
      mutation: create(contract.OperationMutationSchema, {
        preconditions: [{ entity: { kind: contract.EntityKind.TARGET, id: targetId }, expectedRevision: before.targetRevision }],
        payload: { case: "updateTarget", value: { targetId, displayName: name, projectIcon: "text:J", projectNotificationsMuted: true,
          projectDirectories: { reviewKey: before.reviewKey, directories } } }
      }) });
    try {
      for (const path of [root, first, added, privateRoot, workbench]) mkdirSync(path, { recursive: true });
      store.upsertBackend({
        id: "pi", adapterKind: "fixture", instanceGeneration: 0, displayName: "Pi",
        version: "test", health: "healthy", installationState: "installed", authenticationState: "authenticated",
        capabilities: new Map([["workspace.extra_dirs", { key: "workspace.extra_dirs", supported: true }]]),
        models: [], tools: [], diagnostics: []
      });
      const target = store.upsertTarget({ id: targetId, backendId: "pi", displayName: "Original", workspaceRoot: root, managed: false, trusted: true }, {});
      await workspaces.register({ id: targetId, root, displayName: "Original", trusted: true });
      const refresh = vi.spyOn(host, "refreshTargetExtraDirectories").mockResolvedValue();
      const manager = host.extraDirectories;
      const before = await review();
      expect(before).toMatchObject({ targetId, canAdd: true, directories: [], runtimeRefreshPending: false });
      manager.replaceWorkbenchGrant({ targetId, revision: 1n, directories: [{ path: workbench, addedAt: 1 }], current: () => true });
      expect(await review()).toEqual(before);
      await manager.add({ workspaceId: targetId, serverPath: first, access: "read_only" });
      await expect(operations.submitOperation(update("stale-directory", before, [row(added)]), auth)).rejects.toMatchObject({ code: Code.Aborted });
      const current = await review();
      expect(current.directories).toMatchObject([row(first, readOnly)]);
      for (const [index, path] of [join(root, "inner"), join(first, "inner")].entries()) {
        mkdirSync(path);
        await expect(operations.submitOperation(update("overlap-" + index, current, [row(first, readOnly), row(path)]), auth))
          .rejects.toMatchObject({ code: Code.InvalidArgument });
        expect(await review()).toEqual(current);
      }
      const guarded = update("other-review", current, [row(added)]);
      await expect(operations.submitOperation({ ...guarded, connectionId: second.id }, other)).rejects.toMatchObject({ code: Code.Aborted });
      const forbidden = update("private-directory", current, [row(privateRoot)]);
      await expect(operations.submitOperation(forbidden, auth)).rejects.toMatchObject({ code: Code.PermissionDenied });
      for (const [i, bad] of [[row(first)], [row(added, readOnly)], [row(root)], [row(added), row(added)],
        [row(join(directory, "missing"))], Array(11).fill(row(added))].entries()) {
        await expect(operations.submitOperation(update("invalid-directory-" + i, current, bad), auth))
          .rejects.toMatchObject({ code: Code.InvalidArgument });
      }
      expect(store.getTarget(targetId)).toEqual(target);
      expect(await review()).toEqual(current);
      expect(refresh).not.toHaveBeenCalled();
      const directories = [row(added), row(first, readOnly)];
      const save = update("replace-directories", current, directories);
      refresh.mockRejectedValueOnce(new Error("Backend offline"));
      const { operation } = await operations.submitOperation(save, auth);
      expect(operation?.state).toBe(contract.OperationState.SUCCEEDED);
      expect(operation?.mutation?.payload.value).not.toHaveProperty("projectDirectories");
      expect(JSON.stringify(store.getOperation(save.operationId).body)).not.toContain("second");
      const committed = await review();
      expect(committed).toMatchObject({ directories, runtimeRefreshPending: true });
      expect(store.getTarget(targetId)).toMatchObject({ descriptor: { displayName: "Reviewed" }, metadata: { projectIcon: "text:J", projectNotificationsMuted: true } });
      await operations.submitOperation(save, auth);
      await operations.submitOperation(save, auth);
      expect(await review()).toMatchObject({ reviewKey: committed.reviewKey, directories, runtimeRefreshPending: false });
      expect(refresh).toHaveBeenCalledTimes(2);
      await expect(operations.submitOperation(update(save.operationId, current, []), auth)).rejects.toMatchObject({ code: Code.AlreadyExists });
      await operations.submitOperation(update("clear-directories", committed, []), auth);
      expect((await review()).directories).toEqual([]);
      expect(manager.listForTarget(targetId)).toMatchObject([{ path: workbench }]);
      await operations.submitOperation(save, auth);
      expect((await review()).directories).toEqual([]);
      expect(refresh).toHaveBeenCalledTimes(3);
    } finally {
      await host.dispose();
      await workspaces.close();
      store.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("serializes project trust with rename, archival and deletion and publishes trust only after an authorized commit", async () => {
    const directory = mkdtempSync(join(tmpdir(), "joko-project-trust-"));
    const store = new OperationalStore(":memory:");
    const workspaces = new WorkspaceService();
    const artifacts = new ArtifactStore({ rootDirectory: join(directory, "artifacts"), repository: new OperationalArtifactRepository(store), ingestRoots: [] });
    const host = new SessionHost(store, artifacts, []);
    const connections = new ConnectionManager(store);
    const token = "fixture-trust-owner";
    const owner = store.createConnection({ id: "trust-owner", name: "Trust owner", authKeyDigest: digestAuthKey(token) });
    const otherToken = "fixture-edit-owner";
    const other = store.createConnection({ id: "edit-owner", name: "Edit owner", authKeyDigest: digestAuthKey(otherToken) });
    const application = { ...stubApplication({ store, workspaces }), connections, sessionHost: host };
    const transport = createRouterTransport(router => registerConnectServices(router, application));
    const operations = createClient(contract.OperationService, transport);
    const targetId = "trust-project";
    const workspaceId = "trust-workspace";
    const request = (operationId: string, payload: contract.OperationMutation["payload"]) => ({
      operationId, connectionId: owner.id, mutation: create(contract.OperationMutationSchema, { payload })
    });
    const authenticate = (key: string) => ({ headers: { authorization: `Bearer ${key}` } });
    const auth = authenticate(token);
    const originalPrepare = workspaces.prepareTrustChange.bind(workspaces);
    let release!: () => void;
    const holdTrust = () => {
      let entered!: () => void;
      const preparing = new Promise<void>(resolve => { entered = resolve; });
      const gate = new Promise<void>(resolve => { release = resolve; });
      vi.spyOn(workspaces, "prepareTrustChange").mockImplementationOnce(async (registration, trusted) => {
        entered();
        await gate;
        return originalPrepare(registration, trusted);
      });
      return preparing;
    };
    try {
      store.upsertBackend({
        id: "pi", adapterKind: "fixture", instanceGeneration: 0, displayName: "Pi",
        version: "test", health: "healthy", installationState: "installed", authenticationState: "authenticated",
        capabilities: new Map(), models: [], tools: [], diagnostics: []
      });
      const root = join(directory, "project");
      mkdirSync(root);
      store.upsertTarget({ id: targetId, backendId: "pi", displayName: "Before", workspaceRoot: root, managed: false, trusted: true }, { workspaceId });
      await workspaces.register({ id: workspaceId, root, displayName: "Before", trusted: true });
      writeFileSync(join(root, "favicon.svg"), '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="30"><rect width="20" height="30" fill="blue"/></svg>');
      const targets = createClient(contract.TargetService, transport);
      const originalRevision = store.getTarget(targetId).revision;
      const artwork = (value = store.getTarget(targetId).revision) => targets.getProjectArtwork({ targetId, expectedRevision: { value } }, auth);
      await expect(targets.getProjectArtwork({ targetId }, auth)).rejects.toMatchObject({ code: Code.InvalidArgument });
      await expect(targets.getProjectArtwork({ targetId, expectedRevision: { value: originalRevision } })).rejects.toMatchObject({ code: Code.Unauthenticated });
      const discovered = await artwork();
      expect(discovered).toMatchObject({ targetId, kind: contract.ProjectArtworkKind.LOCAL, source: "favicon.svg", candidate: false,
        targetRevision: { value: originalRevision } });
      expect([...discovered.png.slice(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
      rmSync(join(root, "favicon.svg"));
      expect(toProtoTarget(store.getTarget(targetId)).projectIcon).toBeUndefined();
      const trust = (operationId: string, trusted: boolean) => request(operationId, {
        case: "setWorkspaceTrust", value: create(contract.SetWorkspaceTrustMutationSchema, { workspaceId, trusted })
      });
      const archive = request("archive-trust-project", { case: "archiveTarget", value: create(contract.ArchiveTargetMutationSchema, {
        targetId, archived: true
      }) });
      const rename = {
        operationId: "rename-trust-project",
        connectionId: other.id,
        mutation: create(contract.OperationMutationSchema, {
          preconditions: [{ entity: { kind: contract.EntityKind.TARGET, id: targetId }, expectedRevision: { value: store.getTarget(targetId).revision } }],
          payload: { case: "updateTarget", value: { targetId, displayName: "After", projectIcon: "symbol:Rocket:blue", projectNotificationsMuted: true } }
        })
      };
      const revokeRequest = trust("revoke-project-trust", false);
      const preparation = holdTrust();
      const revocation = operations.submitOperation(revokeRequest, auth);
      await preparation;
      const concurrentRename = operations.submitOperation(rename, authenticate(otherToken));
      const checkedRename = expect(concurrentRename).rejects.toMatchObject({ code: Code.Aborted });
      expect(store.getTarget(targetId).descriptor).toMatchObject({ displayName: "Before", trusted: true });
      expect(workspaces.listRegistrations()[0]?.trusted).toBe(true);
      release();
      const revoked = await revocation;
      expect(revoked.operation?.state).toBe(contract.OperationState.SUCCEEDED);
      await checkedRename;
      expect(toProtoTarget(store.getTarget(targetId))).toMatchObject({ projectNotificationsMuted: false });
      await expect(artwork(originalRevision)).rejects.toMatchObject({ code: Code.Aborted });
      await expect(artwork()).rejects.toMatchObject({ code: Code.PermissionDenied });
      expect(toProtoTarget(store.getTarget(targetId)).projectIcon).toBeUndefined();
      rename.mutation.preconditions[0]!.expectedRevision = create(contract.RevisionSchema, { value: store.getTarget(targetId).revision });
      await expect(operations.submitOperation({ ...rename, operationId: "rename-current-trust-project" }, authenticate(otherToken)))
        .resolves.toMatchObject({ operation: { state: contract.OperationState.SUCCEEDED } });
      expect(toProtoTarget(store.getTarget(targetId))).toMatchObject({ projectIcon: "symbol:Rocket:blue", projectNotificationsMuted: true });
      const { default: sharp } = await import("sharp");
      const photo = "data:image/jpeg;base64," + (await sharp({ create: { width: 120, height: 70, channels: 3, background: "blue" } })
        .withMetadata().jpeg().toBuffer()).toString("base64");
      const changeProfile = (operationId: string, projectIcon: string) => ({
        operationId, connectionId: owner.id, mutation: create(contract.OperationMutationSchema, {
          preconditions: [{ entity: { kind: contract.EntityKind.TARGET, id: targetId }, expectedRevision: { value: store.getTarget(targetId).revision } }],
          payload: { case: "updateTarget", value: { targetId, projectIcon, projectNotificationsMuted: false } }
        })
      });
      const upload = changeProfile("upload-icon", photo);
      const conflictingUpload = changeProfile("upload-icon", photo + "AAAA");
      const result = await operations.submitOperation(upload, auth);
      expect(result.operation?.state).toBe(contract.OperationState.SUCCEEDED);
      expect(JSON.stringify(store.getOperation(upload.operationId).body)).not.toContain(photo);
      expect(result.operation?.mutation?.payload.value).not.toHaveProperty("projectIcon");
      const currentProfile = store.getTarget(targetId);
      expect(toProtoTarget(currentProfile)).toMatchObject({ projectIcon: expect.stringMatching(/^data:image\/png;base64,/u), projectNotificationsMuted: false });
      await operations.submitOperation(upload, auth);
      expect(store.getTarget(targetId).revision).toBe(currentProfile.revision);
      await expect(operations.submitOperation(conflictingUpload, auth)).rejects.toMatchObject({ code: Code.AlreadyExists });
      await expect(operations.submitOperation(changeProfile("invalid-icon", "symbol:missing"), auth)).rejects.toMatchObject({ code: Code.InvalidArgument });
      expect(store.getTarget(targetId).revision).toBe(currentProfile.revision);
      await operations.submitOperation(changeProfile("clear-icon", ""), auth);
      expect(toProtoTarget(store.getTarget(targetId)).projectIcon).toBeUndefined();
      await expect(operations.submitOperation(archive, auth)).resolves.toMatchObject({ operation: { state: contract.OperationState.SUCCEEDED } });
      await expect(operations.submitOperation(revokeRequest, auth)).resolves.toMatchObject({
        operation: { operationId: revokeRequest.operationId, state: contract.OperationState.SUCCEEDED }
      });
      expect(store.getTarget(targetId)).toMatchObject({ descriptor: { displayName: "After", trusted: false }, metadata: { state: "archived" } });
      expect(workspaces.listRegistrations()[0]).toMatchObject({ displayName: "After", trusted: false });

      const failedPreparation = holdTrust();
      const grant = operations.submitOperation(trust("grant-while-revoked", true), auth);
      await failedPreparation;
      connections.revoke(owner.id);
      release();
      await expect(grant).resolves.toMatchObject({ operation: { state: contract.OperationState.FAILED } });
      expect(store.getTarget(targetId)).toMatchObject({ descriptor: { displayName: "After", trusted: false }, metadata: { state: "archived" } });
      expect(workspaces.listRegistrations()[0]?.trusted).toBe(false);

      rmdirSync(root);
      await expect(operations.submitOperation({ ...trust("grant-unavailable-project", true), connectionId: other.id }, authenticate(otherToken)))
        .resolves.toMatchObject({ operation: { state: contract.OperationState.FAILED } });
      expect(store.getTarget(targetId).descriptor.trusted).toBe(false);
      expect(workspaces.listRegistrations()[0]?.trusted).toBe(false);
      mkdirSync(root);

      const deletionPreparation = holdTrust();
      const grantBeforeDeletion = operations.submitOperation({ ...trust("grant-before-delete-project", true), connectionId: other.id }, authenticate(otherToken));
      await deletionPreparation;
      const deleteProject = create(contract.OperationMutationSchema, {
        payload: { case: "deleteTarget", value: { targetId, deleteManagedWorkspace: false } }
      });
      const deletion = operations.submitOperation({ operationId: "delete-trust-project", connectionId: other.id, mutation: deleteProject }, authenticate(otherToken));
      release();
      await expect(grantBeforeDeletion).resolves.toMatchObject({ operation: { state: contract.OperationState.SUCCEEDED } });
      await expect(deletion)
        .resolves.toMatchObject({ operation: { state: contract.OperationState.SUCCEEDED } });
      const deletedTrust = trust("trust-deleted-project", true);
      await expect(operations.submitOperation({ ...deletedTrust, connectionId: other.id }, authenticate(otherToken)))
        .rejects.toMatchObject({ code: Code.NotFound });
      expect(store.getTarget(targetId).metadata).toMatchObject({ deletedAt: expect.any(Number) });
      expect(workspaces.listRegistrations()).toEqual([]);
    } finally {
      release?.();
      await host.dispose();
      await workspaces.close();
      store.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("requires every product task to finish its own lifecycle deletion before deleting a Target", async () => {
    const existing = {
      descriptor: {
        id: "target-with-task",
        backendId: "pi",
        displayName: "Target with task",
        workspaceRoot: "D:\\workspace",
        managed: false,
        trusted: false
      },
      metadata: {},
      revision: 1n,
      updatedAt: 1
    };
    const mutate = vi.fn();
    const services = createConnectServices(stubApplication({
      store: {
        findOperation: () => undefined,
        getTarget: () => existing,
        listSessions: () => [{ descriptor: { id: "task", targetId: existing.descriptor.id }, revision: 1n }]
      },
      sessionHost: { mutate },
      connections: { authenticate: () => ({ id: "connection", authKeyDigest: "digest", state: "active" }) }
    }));
    const mutation = create(contract.OperationMutationSchema, {
      preconditions: [],
      payload: { case: "deleteTarget", value: create(contract.DeleteTargetMutationSchema, {
        targetId: existing.descriptor.id,
        deleteManagedWorkspace: false
      }) }
    });

    await expect(invoke(services.operation.submitOperation, {
      operationId: "operation-delete-nonempty-target",
      connectionId: "connection",
      mutation
    }, context())).rejects.toMatchObject({ code: Code.FailedPrecondition });
    expect(mutate).not.toHaveBeenCalled();
  });

  it("moves only a managed Target workspace into recoverable trash before tombstoning it", async () => {
    const dataDirectory = realpathSync(mkdtempSync(join(tmpdir(), "joko-target-delete-audit-")));
    cleanups.push(() => rmSync(dataDirectory, { recursive: true, force: true }));
    const managedRoot = join(dataDirectory, "managed-workspaces");
    const workspaceRoot = join(managedRoot, "target-managed");
    mkdirSync(workspaceRoot, { recursive: true });
    const existing = {
      descriptor: {
        id: "target-managed",
        backendId: "pi",
        displayName: "Managed target",
        workspaceRoot,
        managed: true,
        trusted: false
      },
      metadata: { workspaceId: "workspace-managed" },
      revision: 1n,
      updatedAt: 1
    };
    let current: Omit<typeof existing, "metadata"> & { readonly metadata: unknown } = existing;
    const upsertTarget = vi.fn((descriptor: typeof existing.descriptor, metadata: unknown) => {
      current = { ...current, descriptor, metadata, revision: current.revision + 1n };
      return current;
    });
    const unregister = vi.fn();
    const storage = {
      findOperation: () => undefined,
      getTarget: () => current,
      listTargets: () => [current],
      listSessions: () => [],
      authorizeConnection: vi.fn(),
      upsertTarget
    };
    const store = { ...storage, transaction: (callback: (value: typeof storage) => unknown) => callback(storage) };
    const mutation = create(contract.OperationMutationSchema, {
      preconditions: [],
      payload: { case: "deleteTarget", value: create(contract.DeleteTargetMutationSchema, {
        targetId: existing.descriptor.id,
        deleteManagedWorkspace: true
      }) }
    });
    const outcome = { accepted: true, resultCase: "target", entityId: existing.descriptor.id };
    const record = {
      id: "operation-delete-managed-target",
      connectionId: "connection",
      kind: "deleteTarget",
      body: mutation,
      bodyHash: operationBodyHash(mutation),
      completionMode: "external_effect",
      status: "completed",
      response: outcome,
      createdAt: 1,
      updatedAt: 2,
      revision: 2n
    } as const;
    const mutate = vi.fn(async (input: {
      targetSessionCreationFenceId?: string;
      precondition?: (value: typeof store) => void;
      effect?: () => Promise<void>;
      commit: (value: typeof store) => unknown;
    }) => {
      input.precondition?.(store);
      await input.effect?.();
      return { replayed: false, value: input.commit(store), operation: record };
    });
    const retireDeletedTargetResourceCatalog = vi.fn();
    const services = createConnectServices(stubApplication({
      config: { publicOrigin: "https://orchestrator.example.test", dataDirectory },
      store,
      workspaces: { unregister },
      sessionHost: {
        close: async () => undefined,
        retireDeletedTargetResourceCatalog,
        mutate
      },
      connections: { authenticate: () => ({ id: "connection", authKeyDigest: "digest", state: "active" }) }
    }));

    await invoke(services.operation.submitOperation, {
      operationId: record.id,
      connectionId: "connection",
      mutation
    }, context());

    expect(existsSync(workspaceRoot)).toBe(false);
    expect(readdirSync(join(managedRoot, ".trash"))).toHaveLength(1);
    expect(retireDeletedTargetResourceCatalog).toHaveBeenCalledExactlyOnceWith(existing.descriptor.backendId, existing.descriptor.id);
    expect(mutate).toHaveBeenCalledWith(expect.objectContaining({
      targetSessionCreationFenceId: existing.descriptor.id
    }));
    expect(upsertTarget).toHaveBeenCalledWith(existing.descriptor, expect.objectContaining({
      state: "deleting", pendingManagedWorkspaceTrash: expect.objectContaining({ operationId: record.id, format: 1 })
    }));
    expect(upsertTarget).toHaveBeenCalledWith(existing.descriptor, expect.objectContaining({
      state: "archived",
      deletionOperationId: record.id,
      managedWorkspaceTrashPath: expect.stringContaining(join("managed-workspaces", ".trash"))
    }));
    expect(unregister).toHaveBeenCalledWith("workspace-managed");
  });

  it("restores a typed BrowserTransfer result from the durable Operation outcome after service reconstruction", async () => {
    const directory = mkdtempSync(join(tmpdir(), "joko-connect-transfer-replay-"));
    const store = new OperationalStore(join(directory, "orchestrator.db"));
    cleanups.push(() => {
      store.close();
      rmSync(directory, { recursive: true, force: true });
    });
    const transfer = create(contract.BrowserTransferSchema, {
      browserTransferId: "transfer-durable",
      browserProviderId: "browser",
      pageId: "page-1",
      toolCallId: "",
      direction: contract.TransferDirection.UPLOAD,
      state: contract.BrowserTransferState.COMPLETED
    });
    const operationMutation = create(contract.OperationMutationSchema, {
      preconditions: [],
      payload: { case: "uploadBrowserFile", value: create(contract.UploadBrowserFileMutationSchema, {
        browserProviderId: "browser",
        pageId: "page-1",
        inputHint: "input[type=file]"
      }) }
    });
    store.runOperation({ id: "operation-transfer", kind: "uploadBrowserFile", body: operationMutation }, () => ({
      accepted: true,
      resultCase: "browserTransfer",
      entityId: transfer.browserTransferId,
      browserTransferBinaryBase64: Buffer.from(toBinary(contract.BrowserTransferSchema, transfer)).toString("base64")
    }));
    const services = createConnectServices(stubApplication({
      store,
      connections: { authenticate: () => ({ id: "connection", authKeyDigest: "digest", state: "active" }) }
    }));

    const response = await invoke(services.operation.getOperation, { operationId: "operation-transfer" }, context()) as { operation?: contract.Operation };

    expect(response.operation?.result?.payload.case).toBe("browserTransfer");
    if (response.operation?.result?.payload.case === "browserTransfer") {
      expect(response.operation.result.payload.value.browserTransferId).toBe("transfer-durable");
    }
  });

  it("claims a Browser takeover effect before invocation and does not replay it", async () => {
    const order: string[] = [];
    const beginHumanTakeover = vi.fn(async (binding: {
      providerId: string;
      pageId: string;
      generation: number;
      owner: string;
    }) => {
      order.push("effect");
      return { ...binding, takeoverId: "lease-1", startedAt: 1, expiresAt: 2 };
    });
    const outcome = { accepted: true, resultCase: "browserTakeover", entityId: "lease-1" };
    const record = {
      id: "operation-takeover",
      connectionId: "connection",
      kind: "beginBrowserTakeover",
      body: {},
      bodyHash: operationBodyHash({}),
      completionMode: "external_effect",
      status: "completed",
      response: outcome,
      createdAt: 1,
      updatedAt: 2,
      revision: 1n
    } as const;
    let replay = false;
    const mutate = vi.fn(async (input: { effect?: () => Promise<void>; commit: () => unknown }) => {
      order.push("claim");
      if (replay) return { replayed: true, value: outcome, operation: record };
      await input.effect?.();
      order.push("commit");
      replay = true;
      return { replayed: false, value: input.commit(), operation: record };
    });
    const operationMutation = create(contract.OperationMutationSchema, {
      preconditions: [],
      payload: { case: "beginBrowserTakeover", value: create(contract.BeginBrowserTakeoverMutationSchema, {
        browserProviderId: "browser",
        pageId: "page-1"
      }) }
    });
    const store = {
      findOperation: () => replay ? { ...record, bodyHash: operationBodyHash(operationMutation) } : undefined
    };
    const services = createConnectServices(stubApplication({
      store,
      sessionHost: { mutate },
      browser: {
        id: "browser",
        generation: 1,
        beginHumanTakeover,
        assertHumanTakeover: () => undefined,
        currentHumanTakeover: () => undefined
      },
      browserState: {
        findRecoverablePage: () => ({
          browserProviderId: "browser",
          pageId: "page-1",
          generation: 1,
          sessionId: "session-1",
          targetId: "target-1",
          bindingGeneration: 1,
          url: "about:blank",
          title: "Page",
          state: "open" as const,
          updatedAt: 1
        })
      },
      connections: { authenticate: () => ({ id: "connection", authKeyDigest: "digest", state: "active" }) }
    }));

    await invoke(services.operation.submitOperation, { operationId: record.id, connectionId: "connection", mutation: operationMutation }, context());
    await invoke(services.operation.submitOperation, { operationId: record.id, connectionId: "connection", mutation: operationMutation }, context());

    expect(order).toEqual(["claim", "effect", "commit"]);
    expect(beginHumanTakeover).toHaveBeenCalledOnce();
  });

  it.each(["http", "html", "html-long-path"] as const)("claims a cold %s Browser page before reading or opening and freezes the started generation", async (sourceKind) => {
    const order: string[] = [];
    const html = sourceKind !== "http";
    const sourcePath = sourceKind === "html-long-path" ? `${"nested/".repeat(160)}index.html` : "index.html";
    const request = new AbortController();
    let revoke = (): void => undefined;
    const unsubscribe = vi.fn();
    let readSignal: AbortSignal | undefined;
    let pageSnapshot: Parameters<import("@joko/tool-browser").BrowserProvider["openHumanPage"]>[2];
    let generation = 0;
    let takeover: {
      readonly providerId: string;
      readonly pageId: string;
      readonly generation: number;
      readonly owner: string;
      readonly takeoverId: string;
      readonly startedAt: number;
      readonly expiresAt: number;
    } | undefined;
    const start = vi.fn(async () => {
      order.push("start");
      generation = 1;
    });
    const recordHumanPage = vi.fn();
    const openHumanPage = vi.fn(async (binding: {
      readonly providerId: string;
      readonly generation: number;
      readonly owner: string;
      readonly url: string;
    }, _ttl?: number, snapshot?: Parameters<import("@joko/tool-browser").BrowserProvider["openHumanPage"]>[2]) => {
      order.push("open");
      pageSnapshot = snapshot;
      takeover = {
        providerId: binding.providerId,
        pageId: "page-opened",
        generation: binding.generation,
        owner: binding.owner,
        takeoverId: "takeover-opened",
        startedAt: 1,
        expiresAt: 2
      };
      return takeover;
    });
    const outcome = { accepted: true, resultCase: "browserTakeover", entityId: "takeover-opened" };
    const record = {
      id: "operation-browser-open-cold",
      connectionId: "connection",
      kind: "openBrowserPage",
      body: {},
      bodyHash: operationBodyHash({}),
      completionMode: "external_effect",
      status: "completed",
      response: outcome,
      createdAt: 1,
      updatedAt: 2,
      revision: 1n
    } as const;
    const mutate = vi.fn(async (input: {
      precondition?: () => void;
      effect?: () => Promise<void>;
      commit: () => unknown;
    }) => {
      order.push("claim");
      input.precondition?.();
      await input.effect?.();
      input.precondition?.();
      order.push("commit");
      return { replayed: false, value: input.commit(), operation: record };
    });
    const mutation = create(contract.OperationMutationSchema, {
      preconditions: [],
      payload: { case: "openBrowserPage", value: create(contract.OpenBrowserPageMutationSchema, {
        browserProviderId: "browser",
        sessionId: "session-browser-open",
        url: html ? "" : "https://example.test/open",
        presentationTarget: contract.BrowserAutomationTarget.SIDEBAR,
        ...(html ? { workspaceHtml: { workspaceId: "workspace-html", relativePath: sourcePath, expectedRevision: `workspace-html:${createHash("sha256").update(JSON.stringify(["workspace-authority", sourcePath, "revision-html"])).digest("hex")}` } } : {})
      }) }
    });
    const assertHumanTakeover = vi.fn((expected: typeof takeover) => {
      expect(expected).toBe(takeover);
    });
    const services = createConnectServices(stubApplication({
      store: {
        findOperation: () => undefined,
        findPendingSessionLifecycleCleanup: () => undefined,
        getTarget: () => ({ descriptor: { id: "target-browser-open" }, metadata: { workspaceId: "workspace-html" }, revision: 1n }),
        findSetting: () => undefined,
        getSession: () => ({ descriptor: {
          id: "session-browser-open",
          targetId: "target-browser-open",
          binding: { generation: 0 },
          archived: false,
          deletedAt: undefined
        } })
      },
      sessionHost: { mutate },
      workspaces: { capturePreviewAuthority: async (_workspaceId: string, signal?: AbortSignal) => { readSignal = signal; return { identity: "workspace-authority", assertCurrent: () => undefined, preview: vi.fn(async () => {
        expect(order).toEqual(["claim", "start"]);
        order.push("read");
        expect(JSON.stringify(mutation, (_key, value) => typeof value === "bigint" ? value.toString() : value)).not.toContain("Private HTML bytes");
        return { entry: { path: sourcePath, revision: "revision-html" }, mediaType: "text/html", text: "<title>Private HTML title</title><p>Private HTML bytes</p>", truncated: false };
      }) }; } },
      browser: {
        id: "browser",
        targetMode: "sidebar",
        get generation() { return generation; },
        start,
        openHumanPage,
        listPages: async () => [{ id: "page-opened", title: html ? "Private HTML title" : "Opened", url: "https://example.test/open", state: "ready" as const }],
        assertHumanTakeover,
        currentHumanTakeover: () => takeover
      },
      browserSettings: {
        enabled: () => true,
        automationTarget: () => "sidebar",
        takeoverTimeout: () => 42_000
      },
      browserState: {
        findRecoverablePage: () => undefined,
        recordHumanPage
      },
      connections: {
        authenticate: () => ({ id: "connection", authKeyDigest: "digest", state: "active" }), fence: () => undefined,
        onRevoked: (_id: string, listener: () => void) => { revoke = listener; return unsubscribe; }
      }
    }));

    await invoke(services.operation.submitOperation, {
      operationId: record.id,
      connectionId: "connection",
      mutation
    }, context(request.signal));

    expect(order).toEqual(html ? ["claim", "start", "read", "open", "commit"] : ["claim", "start", "open", "commit"]);
    expect(openHumanPage).toHaveBeenCalledWith({
      providerId: "browser",
      generation: 1,
      owner: "connection",
      url: html ? expect.stringMatching(/^http:\/\/[a-z0-9-]+\.preview\.joko\.localhost\/.*index\.html$/u) : "https://example.test/open"
    }, 42_000, html ? expect.objectContaining({ html: "<title>Private HTML title</title><p>Private HTML bytes</p>", assertCurrent: expect.any(Function) }) : undefined);
    expect(assertHumanTakeover).toHaveBeenCalledOnce();
    expect(recordHumanPage).toHaveBeenCalledWith(expect.objectContaining({
      title: html ? "HTML preview" : "Opened"
    }), { active: true });
    if (html) expect(JSON.stringify(recordHumanPage.mock.calls)).not.toContain("Private HTML title");
    expect(unsubscribe).not.toHaveBeenCalled();
    if (html) {
      request.abort();
      expect(readSignal?.aborted).toBe(false);
      revoke();
      expect(readSignal?.aborted).toBe(true);
      pageSnapshot!.dispose!();
      pageSnapshot!.dispose!();
      expect(unsubscribe).toHaveBeenCalledOnce();
    }
  });

  it.each([
    { name: "missing", target: contract.BrowserAutomationTarget.UNSPECIFIED, settingsTarget: "external", providerTarget: "external", code: Code.InvalidArgument },
    { name: "unknown", target: 99 as contract.BrowserAutomationTarget, settingsTarget: "external", providerTarget: "external", code: Code.InvalidArgument },
    { name: "settings mismatch", target: contract.BrowserAutomationTarget.EXTERNAL, settingsTarget: "sidebar", providerTarget: "external", code: Code.Unavailable },
    { name: "Provider mismatch", target: contract.BrowserAutomationTarget.EXTERNAL, settingsTarget: "external", providerTarget: "sidebar", code: Code.Unavailable }
  ] as const)("rejects a $name Browser presentation target before task or Provider side effects", async ({ target, settingsTarget, providerTarget, code }) => {
    const getSession = vi.fn();
    const mutate = vi.fn();
    const start = vi.fn();
    const openHumanPage = vi.fn();
    const mutation = create(contract.OperationMutationSchema, {
      payload: { case: "openBrowserPage", value: create(contract.OpenBrowserPageMutationSchema, {
        browserProviderId: "browser",
        sessionId: "session-browser-target",
        url: "https://example.test/open",
        presentationTarget: target
      }) }
    });
    const services = createConnectServices(stubApplication({
      store: { findOperation: () => undefined, getSession },
      sessionHost: { mutate },
      browser: {
        id: "browser",
        targetMode: providerTarget,
        generation: 0,
        currentHumanTakeover: () => undefined,
        start,
        openHumanPage
      },
      browserSettings: { automationTarget: () => settingsTarget },
      connections: { authenticate: () => ({ id: "connection", authKeyDigest: "digest", state: "active" }) }
    }));

    await expect(invoke(services.operation.submitOperation, {
      operationId: `operation-browser-target-${target}-${settingsTarget}-${providerTarget}`,
      connectionId: "connection",
      mutation
    }, context())).rejects.toMatchObject({ code });

    expect(getSession).not.toHaveBeenCalled();
    expect(mutate).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    expect(openHumanPage).not.toHaveBeenCalled();
  });

  it("rejects a percent-expanded Workspace HTML path before a durable claim, read, or Browser effect", async () => {
    const mutate = vi.fn();
    const capturePreviewAuthority = vi.fn();
    const start = vi.fn();
    const currentHumanTakeover = vi.fn();
    const path = `${"🦊".repeat(1_000)}.html`;
    const mutation = create(contract.OperationMutationSchema, {
      payload: { case: "openBrowserPage", value: create(contract.OpenBrowserPageMutationSchema, {
        browserProviderId: "browser",
        sessionId: "session-browser-encoded-path",
        presentationTarget: contract.BrowserAutomationTarget.EXTERNAL,
        workspaceHtml: { workspaceId: "workspace-html", relativePath: path, expectedRevision: "workspace-html:exact" }
      }) }
    });
    const services = createConnectServices(stubApplication({
      store: {
        findOperation: () => undefined,
        findPendingSessionLifecycleCleanup: () => undefined,
        getSession: () => ({ descriptor: { id: "session-browser-encoded-path", targetId: "target-browser", binding: { generation: 0 }, archived: false } })
      },
      sessionHost: { mutate },
      workspaces: { capturePreviewAuthority },
      browser: { id: "browser", targetMode: "external", generation: 0, currentHumanTakeover, start },
      browserSettings: { enabled: () => true, automationTarget: () => "external" },
      browserState: { findRecoverablePage: () => undefined },
      connections: { authenticate: () => ({ id: "connection", authKeyDigest: "digest", state: "active" }) }
    }));

    await expect(invoke(services.operation.submitOperation, {
      operationId: "operation-browser-encoded-path",
      connectionId: "connection",
      mutation
    }, context())).rejects.toMatchObject({ code: Code.InvalidArgument });

    expect(mutate).not.toHaveBeenCalled();
    expect(capturePreviewAuthority).not.toHaveBeenCalled();
    expect(currentHumanTakeover).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });

  it.each(["sidebar", "external"] as const)("projects a missing Browser settings controller as disabled on the exact %s Provider target", async (targetMode) => {
    const directory = mkdtempSync(join(tmpdir(), "joko-browser-settings-unavailable-"));
    const store = new OperationalStore(join(directory, "orchestrator.db"));
    cleanups.push(() => {
      store.close();
      rmSync(directory, { recursive: true, force: true });
    });
    const services = createConnectServices(stubApplication({
      store,
      browser: { id: "browser", targetMode, running: true, generation: 7 },
      connections: { authenticate: () => ({ id: "connection", authKeyDigest: "digest", state: "active" }) }
    }));

    const response = await invoke(services.settings.getSettings, {}, context()) as { settings?: contract.SettingsSnapshot };
    expect(response.settings?.browsers[0]).toMatchObject({
      automationTarget: targetMode === "sidebar" ? contract.BrowserAutomationTarget.SIDEBAR : contract.BrowserAutomationTarget.EXTERNAL,
      support: contract.CapabilitySupport.TEMPORARILY_UNAVAILABLE,
      allowUploads: false,
      allowDownloads: false,
      targetSettings: [],
      backendHealth: {
        active: false,
        status: contract.BrowserBackendStatus.UNAVAILABLE,
        canRecover: false,
        reason: contract.BrowserBackendFailureReason.STATUS_FAILED
      }
    });
  });

  it.each([
    { change: "target switch", phase: "claim", code: Code.Unavailable },
    { change: "target switch", phase: "start", code: Code.Unavailable },
    { change: "target switch", phase: "read", code: Code.Unavailable },
    { change: "target switch", phase: "open", code: Code.Unavailable },
    { change: "target switch", phase: "commit", code: Code.Unavailable },
    { change: "project disable", phase: "claim", code: Code.FailedPrecondition },
    { change: "project disable", phase: "start", code: Code.FailedPrecondition },
    { change: "project disable", phase: "read", code: Code.FailedPrecondition },
    { change: "project disable", phase: "open", code: Code.FailedPrecondition },
    { change: "project disable", phase: "commit", code: Code.FailedPrecondition }
  ] as const)("fences a same-generation $change at the $phase boundary", async ({ change, phase, code }) => {
    let settingsTarget: "sidebar" | "external" = "external";
    let providerTarget: "sidebar" | "external" = "external";
    let enabled = true;
    let generation = 0;
    let pageSnapshot: Parameters<import("@joko/tool-browser").BrowserProvider["openHumanPage"]>[2];
    let takeover: {
      readonly providerId: string;
      readonly pageId: string;
      readonly generation: number;
      readonly owner: string;
      readonly takeoverId: string;
      readonly startedAt: number;
      readonly expiresAt: number;
    } | undefined;
    const invalidate = (): void => {
      if (change === "target switch") { settingsTarget = "sidebar"; providerTarget = "sidebar"; }
      else enabled = false;
    };
    const start = vi.fn(async () => { generation = 1; if (phase === "start") invalidate(); });
    const preview = vi.fn(async () => {
      if (phase === "read") invalidate();
      return { entry: { path: "index.html", revision: "revision-html" }, mediaType: "text/html", text: "<p>Exact snapshot</p>", truncated: false };
    });
    const openHumanPage = vi.fn(async (binding: {
      readonly providerId: string;
      readonly generation: number;
      readonly owner: string;
      readonly url: string;
    }, _ttl?: number, snapshot?: Parameters<import("@joko/tool-browser").BrowserProvider["openHumanPage"]>[2]) => {
      pageSnapshot = snapshot;
      snapshot?.assertCurrent();
      if (phase === "open") invalidate();
      takeover = {
        providerId: binding.providerId,
        pageId: "page-opened",
        generation: binding.generation,
        owner: binding.owner,
        takeoverId: "takeover-opened",
        startedAt: 1,
        expiresAt: 2
      };
      return takeover;
    });
    const compensateHumanPageOpen = vi.fn(async (opened: NonNullable<typeof takeover>, previous?: { readonly pageId: string; readonly assertCurrent: () => void }) => {
      expect(opened).toBe(takeover);
      expect(previous).toBeUndefined();
      pageSnapshot?.dispose?.();
      takeover = undefined;
      return undefined;
    });
    const unsubscribeReadOwner = vi.fn();
    const listPages = vi.fn(async () => [{ id: "page-opened", title: "Opened", url: "https://example.test/open", state: "ready" as const }]);
    const recordHumanPage = vi.fn();
    const mutate = vi.fn(async (input: { precondition?: () => void; effect?: () => Promise<void>; commit: () => unknown }) => {
      if (phase === "claim") invalidate();
      input.precondition?.();
      await input.effect?.();
      input.precondition?.();
      if (phase === "commit") {
        invalidate();
        input.commit();
      }
      throw new Error("The invalidated Browser target must not reach commit.");
    });
    const mutation = create(contract.OperationMutationSchema, {
      payload: { case: "openBrowserPage", value: create(contract.OpenBrowserPageMutationSchema, {
        browserProviderId: "browser",
        sessionId: "session-browser-target-race",
        presentationTarget: contract.BrowserAutomationTarget.EXTERNAL,
        workspaceHtml: {
          workspaceId: "workspace-html",
          relativePath: "index.html",
          expectedRevision: `workspace-html:${createHash("sha256").update(JSON.stringify(["workspace-authority", "index.html", "revision-html"])).digest("hex")}`
        }
      }) }
    });
    const services = createConnectServices(stubApplication({
      store: {
        findOperation: () => undefined,
        findPendingSessionLifecycleCleanup: () => undefined,
        getTarget: () => ({ descriptor: { id: "target-browser" }, metadata: { workspaceId: "workspace-html" }, revision: 1n }),
        findSetting: () => undefined,
        getSession: () => ({ descriptor: { id: "session-browser-target-race", targetId: "target-browser", binding: { generation: 0 }, archived: false } })
      },
      sessionHost: { mutate },
      workspaces: { capturePreviewAuthority: async () => ({ identity: "workspace-authority", assertCurrent: () => undefined, preview }) },
      browser: {
        id: "browser",
        get targetMode() { return providerTarget; },
        get generation() { return generation; },
        get running() { return generation > 0; },
        currentHumanTakeover: () => takeover,
        start,
        openHumanPage,
        compensateHumanPageOpen,
        listPages,
        assertHumanTakeover: () => undefined
      },
      browserSettings: {
        enabled: () => enabled,
        automationTarget: () => settingsTarget,
        takeoverTimeout: () => 42_000
      },
      browserState: { findRecoverablePage: () => undefined, recordHumanPage },
      connections: {
        authenticate: () => ({ id: "connection", authKeyDigest: "digest", state: "active" }),
        fence: () => undefined,
        onRevoked: () => unsubscribeReadOwner
      }
    }));

    await expect(invoke(services.operation.submitOperation, {
      operationId: `operation-browser-target-race-${phase}`,
      connectionId: "connection",
      mutation
    }, context())).rejects.toMatchObject({ code });

    expect(start).toHaveBeenCalledTimes(phase === "claim" ? 0 : 1);
    expect(preview).toHaveBeenCalledTimes(phase === "read" || phase === "open" || phase === "commit" ? 1 : 0);
    expect(openHumanPage).toHaveBeenCalledTimes(phase === "open" || phase === "commit" ? 1 : 0);
    expect(listPages).toHaveBeenCalledTimes(phase === "commit" ? 1 : 0);
    expect(recordHumanPage).not.toHaveBeenCalled();
    expect(compensateHumanPageOpen).toHaveBeenCalledTimes(phase === "open" || phase === "commit" ? 1 : 0);
    expect(unsubscribeReadOwner).toHaveBeenCalledTimes(phase === "read" || phase === "open" || phase === "commit" ? 1 : 0);
    expect(takeover).toBeUndefined();
  });

  it.each(["connection", "session", "target switch", "project disable"] as const)(
    "compensates an uncommitted HTML page without restoring its source after %s authority retires",
    async (retirement) => {
      const connection = { id: "connection", authKeyDigest: "digest", state: "active" as const };
      const sourceOwner = {
        browserProviderId: "browser",
        pageId: "page-source",
        generation: 1,
        sessionId: "session-browser-owner-race",
        targetId: "target-browser",
        bindingGeneration: 3,
        url: "https://example.test/source",
        title: "Source",
        state: "open" as const,
        updatedAt: 1
      };
      let connectionActive = true;
      let sessionActive = true;
      let settingsTarget: "sidebar" | "external" = "external";
      let providerTarget: "sidebar" | "external" = "external";
      let enabled = true;
      let pageSnapshot: Parameters<import("@joko/tool-browser").BrowserProvider["openHumanPage"]>[2];
      let takeover: {
        readonly providerId: string;
        readonly pageId: string;
        readonly generation: number;
        readonly owner: string;
        readonly takeoverId: string;
        readonly startedAt: number;
        readonly expiresAt: number;
      } | undefined = {
        providerId: "browser",
        pageId: sourceOwner.pageId,
        generation: 1,
        owner: connection.id,
        takeoverId: "takeover-source",
        startedAt: 1,
        expiresAt: 60_000
      };
      const retire = (): void => {
        switch (retirement) {
          case "connection": connectionActive = false; break;
          case "session": sessionActive = false; break;
          case "target switch": settingsTarget = "sidebar"; providerTarget = "sidebar"; break;
          case "project disable": enabled = false; break;
        }
      };
      const unsubscribeReadOwner = vi.fn();
      const recordHumanPage = vi.fn();
      const openHumanPage = vi.fn(async (binding: {
        readonly providerId: string;
        readonly generation: number;
        readonly owner: string;
      }, _ttl?: number, snapshot?: Parameters<import("@joko/tool-browser").BrowserProvider["openHumanPage"]>[2]) => {
        pageSnapshot = snapshot;
        takeover = {
          providerId: binding.providerId,
          pageId: "page-opened",
          generation: binding.generation,
          owner: binding.owner,
          takeoverId: "takeover-opened",
          startedAt: 2,
          expiresAt: 60_001
        };
        return takeover;
      });
      const compensateHumanPageOpen = vi.fn(async (
        opened: NonNullable<typeof takeover>,
        previous?: { readonly pageId: string; readonly assertCurrent: () => void }
      ) => {
        expect(opened).toBe(takeover);
        expect(previous?.pageId).toBe(sourceOwner.pageId);
        expect(() => previous?.assertCurrent()).toThrow();
        pageSnapshot?.dispose?.();
        takeover = undefined;
        return undefined;
      });
      const connections = {
        authenticate: () => connection,
        fence: () => {
          if (!connectionActive) throw new ConnectionAuthenticationError("AUTH_REVOKED", "revoked");
          return connection;
        },
        onRevoked: () => unsubscribeReadOwner
      };
      const mutation = create(contract.OperationMutationSchema, {
        payload: { case: "openBrowserPage", value: create(contract.OpenBrowserPageMutationSchema, {
          browserProviderId: "browser",
          sessionId: sourceOwner.sessionId,
          expectedGeneration: 1n,
          currentPageId: sourceOwner.pageId,
          takeoverId: "takeover-source",
          presentationTarget: contract.BrowserAutomationTarget.EXTERNAL,
          workspaceHtml: {
            workspaceId: "workspace-html",
            relativePath: "index.html",
            expectedRevision: `workspace-html:${createHash("sha256").update(JSON.stringify(["workspace-authority", "index.html", "revision-html"])).digest("hex")}`
          }
        }) }
      });
      const mutate = vi.fn(async (input: {
        precondition?: () => void;
        effect?: () => Promise<void>;
      }) => {
        input.precondition?.();
        await input.effect?.();
        retire();
        if (retirement === "connection") connections.fence();
        input.precondition?.();
        throw new Error("Retired authority reached the Browser page-open commit.");
      });
      const services = createConnectServices(stubApplication({
        store: {
          findOperation: () => undefined,
          findPendingSessionLifecycleCleanup: () => undefined,
          getTarget: () => ({ descriptor: { id: sourceOwner.targetId }, metadata: { workspaceId: "workspace-html" }, revision: 1n }),
          findSetting: () => undefined,
          getSession: () => ({ descriptor: {
            id: sourceOwner.sessionId,
            targetId: sourceOwner.targetId,
            binding: { generation: sourceOwner.bindingGeneration },
            archived: false
          } })
        },
        sessionHost: { mutate },
        workspaces: { capturePreviewAuthority: async () => ({
          identity: "workspace-authority",
          assertCurrent: () => undefined,
          preview: async () => ({
            entry: { path: "index.html", revision: "revision-html" },
            mediaType: "text/html",
            text: "<title>Private</title>",
            truncated: false
          })
        }) },
        browser: {
          id: "browser",
          get targetMode() { return providerTarget; },
          generation: 1,
          running: true,
          currentHumanTakeover: () => takeover,
          assertHumanTakeover: (expected: NonNullable<typeof takeover>) => {
            if (takeover?.takeoverId !== expected.takeoverId || takeover.pageId !== expected.pageId) {
              throw new Error("stale takeover");
            }
            return takeover;
          },
          start: async () => undefined,
          openHumanPage,
          compensateHumanPageOpen,
          listPages: async () => [{
            id: "page-opened",
            title: "Private",
            url: "http://workspace.preview.joko.localhost/index.html",
            state: "ready" as const
          }]
        },
        browserSettings: {
          enabled: () => enabled,
          automationTarget: () => settingsTarget,
          takeoverTimeout: () => 42_000
        },
        browserState: {
          findRecoverablePage: (_providerId: string, pageId: string) => pageId === sourceOwner.pageId ? sourceOwner : undefined,
          assertSessionAuthority: () => {
            if (!sessionActive) throw new Error("retired session");
          },
          assertPageAuthority: () => {
            if (!sessionActive) throw new Error("retired page owner");
            return sourceOwner;
          },
          recordHumanPage
        },
        connections
      }));

      await expect(invoke(services.operation.submitOperation, {
        operationId: `operation-browser-owner-retirement-${retirement}`,
        connectionId: connection.id,
        mutation
      }, context())).rejects.toThrow();

      expect(openHumanPage).toHaveBeenCalledOnce();
      expect(compensateHumanPageOpen).toHaveBeenCalledOnce();
      expect(recordHumanPage).not.toHaveBeenCalled();
      expect(unsubscribeReadOwner).toHaveBeenCalledOnce();
      expect(takeover).toBeUndefined();
    }
  );

  it("replays a completed targeted Browser open without repeating settings, Workspace, or Provider effects", async () => {
    const mutation = create(contract.OperationMutationSchema, {
      payload: { case: "openBrowserPage", value: create(contract.OpenBrowserPageMutationSchema, {
        browserProviderId: "browser",
        sessionId: "session-browser-replay",
        presentationTarget: contract.BrowserAutomationTarget.EXTERNAL,
        workspaceHtml: { workspaceId: "workspace", relativePath: "index.html", expectedRevision: "workspace-html:recorded" }
      }) }
    });
    const record = {
      id: "operation-browser-target-replay",
      connectionId: "connection",
      kind: "openBrowserPage",
      body: mutation,
      bodyHash: operationBodyHash(mutation),
      completionMode: "external_effect",
      status: "completed",
      response: { accepted: true, resultCase: "browserTakeover", entityId: "takeover-recorded" },
      createdAt: 1,
      updatedAt: 2,
      revision: 1n
    } as const;
    const getSession = vi.fn();
    const preview = vi.fn();
    const start = vi.fn();
    const openHumanPage = vi.fn();
    const automationTarget = vi.fn();
    const services = createConnectServices(stubApplication({
      store: { findOperation: () => record, getSession },
      workspaces: { capturePreviewAuthority: preview },
      browser: { id: "browser", targetMode: "sidebar", generation: 99, start, openHumanPage },
      browserSettings: { automationTarget },
      connections: { authenticate: () => ({ id: "connection", authKeyDigest: "digest", state: "active" }) }
    }));

    const response = await invoke(services.operation.submitOperation, {
      operationId: record.id,
      connectionId: "connection",
      mutation
    }, context());

    expect(response).toMatchObject({ operation: {
      state: contract.OperationState.SUCCEEDED,
      result: { payload: { case: "acknowledgement" } }
    } });
    expect(getSession).not.toHaveBeenCalled();
    expect(preview).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    expect(openHumanPage).not.toHaveBeenCalled();
    expect(automationTarget).not.toHaveBeenCalled();
  });

  it.each([["request", undefined], ["connection", undefined], ["request", 1n], ["connection", 1n]] as const)(
    "cancels an in-flight HTML snapshot read with its original %s and releases the subscription (source generation %s)", async (cause, sourceSessionGeneration) => {
    const connections = revocableConnections();
    const unsubscribe = vi.fn();
    const onRevoked = connections.onRevoked;
    connections.onRevoked = vi.fn((id, listener) => {
      const remove = onRevoked(id, listener);
      return () => { unsubscribe(); return remove(); };
    });
    const request = new AbortController();
    let started!: () => void;
    const reading = new Promise<void>((resolve) => { started = resolve; });
    let readSignal: AbortSignal | undefined;
    const services = createConnectServices(stubApplication({
      connections,
      store: {
        findPendingSessionLifecycleCleanup: () => undefined,
        findSetting: () => undefined,
        getSession: () => ({ descriptor: { id: "session-html", targetId: "target-html", binding: { generation: 1 }, archived: false } }),
        getTarget: () => ({ descriptor: { id: "target-html" }, metadata: { workspaceId: "workspace-html" }, revision: 1n })
      },
      workspaces: { capturePreviewAuthority: async () => ({
        identity: "workspace-authority", assertCurrent: () => undefined,
        preview: async (_path: string, _textBytes: number, _fileBytes: number, signal: AbortSignal) => {
          readSignal = signal;
          started();
          await new Promise<void>((_resolve, reject) => { signal.addEventListener("abort", () => reject(signal.reason), { once: true }); });
        }
      }) }
    }));
    const pending = invoke(services.workspace.readWorkspaceHtmlSnapshot, {
      sessionId: "session-html", file: { workspaceId: "workspace-html", relativePath: "index.html", expectedRevision: "" }, sourceSessionGeneration
    }, context(request.signal));
    const rejected = expect(pending).rejects.toThrow();
    await reading;
    if (cause === "request") request.abort(); else connections.revoke();
    expect(readSignal?.aborted).toBe(true);
    await rejected;
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it("rejects URL-only Workspace HTML recovery before observing or mutating the Provider", async () => {
    const currentHumanTakeover = vi.fn();
    const start = vi.fn();
    const openHumanPage = vi.fn();
    const mutate = vi.fn();
    const findRecoverablePage = vi.fn();
    const mutation = create(contract.OperationMutationSchema, {
      payload: { case: "openBrowserPage", value: create(contract.OpenBrowserPageMutationSchema, {
        browserProviderId: "browser",
        sessionId: "session-browser-html-recovery",
        url: "http://retired-source.preview.joko.localhost/private.html",
        presentationTarget: contract.BrowserAutomationTarget.EXTERNAL
      }) }
    });
    const services = createConnectServices(stubApplication({
      store: {
        findOperation: () => undefined,
        findPendingSessionLifecycleCleanup: () => undefined,
        getSession: () => ({ descriptor: {
          id: "session-browser-html-recovery",
          targetId: "target-browser",
          binding: { generation: 1 },
          archived: false
        } })
      },
      sessionHost: { mutate },
      browser: {
        id: "browser",
        targetMode: "external",
        generation: 7,
        currentHumanTakeover,
        start,
        openHumanPage
      },
      browserSettings: { enabled: () => true, automationTarget: () => "external" },
      browserState: { findRecoverablePage },
      connections: { authenticate: () => ({ id: "connection", authKeyDigest: "digest", state: "active" }) }
    }));

    await expect(invoke(services.operation.submitOperation, {
      operationId: "operation-browser-html-url-recovery",
      connectionId: "connection",
      mutation
    }, context())).rejects.toMatchObject({ code: Code.FailedPrecondition });

    expect(findRecoverablePage).not.toHaveBeenCalled();
    expect(currentHumanTakeover).not.toHaveBeenCalled();
    expect(mutate).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    expect(openHumanPage).not.toHaveBeenCalled();
  });

  it("rejects cross-task Browser page recovery before observing or mutating the provider", async () => {
    const currentHumanTakeover = vi.fn(() => undefined);
    const start = vi.fn(async () => undefined);
    const openHumanPage = vi.fn(async () => undefined);
    const listPages = vi.fn(async () => []);
    const mutate = vi.fn(async () => {
      throw new Error("Browser recovery must fail before claiming an external effect.");
    });
    const recordHumanPage = vi.fn();
    const mutation = create(contract.OperationMutationSchema, {
      payload: { case: "openBrowserPage", value: create(contract.OpenBrowserPageMutationSchema, {
        browserProviderId: "browser",
        sessionId: "session-browser-b",
        recoveryPageId: "page-browser-a",
        url: "https://example.test/recover",
        presentationTarget: contract.BrowserAutomationTarget.SIDEBAR
      }) }
    });
    const services = createConnectServices(stubApplication({
      store: {
        findOperation: () => undefined,
        findPendingSessionLifecycleCleanup: () => undefined,
        getSession: () => ({ descriptor: {
          targetId: "target-browser-b",
          id: "session-browser-b",
          binding: { generation: 0 },
          archived: false,
          deletedAt: undefined
        } })
      },
      sessionHost: { mutate },
      browser: {
        id: "browser",
        targetMode: "sidebar",
        generation: 0,
        running: false,
        currentHumanTakeover,
        start,
        openHumanPage,
        listPages
      },
      browserState: {
        findRecoverablePage: () => ({
          browserProviderId: "browser",
          pageId: "page-browser-a",
          generation: 7,
          sessionId: "session-browser-a",
          targetId: "target-browser-a",
          bindingGeneration: 0,
          url: "https://example.test/recover",
          title: "Recovered page",
          state: "open" as const,
          updatedAt: 10
        }),
        recordHumanPage
      },
      browserSettings: { enabled: () => true, automationTarget: () => "sidebar" },
      connections: { authenticate: () => ({ id: "connection", authKeyDigest: "digest", state: "active" }) }
    }));

    let failure: unknown;
    try {
      await invoke(services.operation.submitOperation, {
        operationId: "operation-browser-cross-task-recovery",
        connectionId: "connection",
        mutation
      }, context());
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(ConnectError);
    expect((failure as ConnectError).code).toBe(Code.FailedPrecondition);
    expect((failure as ConnectError).message).toMatch(/another task/u);
    expect(currentHumanTakeover).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    expect(openHumanPage).not.toHaveBeenCalled();
    expect(listPages).not.toHaveBeenCalled();
    expect(recordHumanPage).not.toHaveBeenCalled();
    expect(mutate).not.toHaveBeenCalled();
  });

  it("rejects Browser page opens for archived, deleted, and lifecycle-fenced tasks", async () => {
    const blockedStates = [
      { name: "archived", descriptor: { targetId: "target-browser", archived: true }, pending: undefined },
      { name: "deleted", descriptor: { targetId: "target-browser", archived: false, deletedAt: 20 }, pending: undefined },
      { name: "lifecycle-fenced", descriptor: { targetId: "target-browser", archived: false }, pending: { state: "pending" } }
    ] as const;

    for (const blocked of blockedStates) {
      const currentHumanTakeover = vi.fn(() => undefined);
      const mutate = vi.fn();
      const mutation = create(contract.OperationMutationSchema, {
        payload: { case: "openBrowserPage", value: create(contract.OpenBrowserPageMutationSchema, {
          browserProviderId: "browser",
          sessionId: `session-browser-${blocked.name}`,
          url: "https://example.test/open",
          presentationTarget: contract.BrowserAutomationTarget.SIDEBAR
        }) }
      });
      const services = createConnectServices(stubApplication({
        store: {
          findOperation: () => undefined,
          findPendingSessionLifecycleCleanup: () => blocked.pending,
          getSession: () => ({ descriptor: blocked.descriptor })
        },
        sessionHost: { mutate },
        browser: { id: "browser", targetMode: "sidebar", generation: 0, currentHumanTakeover },
        browserSettings: { enabled: () => true, automationTarget: () => "sidebar" },
        connections: { authenticate: () => ({ id: "connection", authKeyDigest: "digest", state: "active" }) }
      }));

      let failure: unknown;
      try {
        await invoke(services.operation.submitOperation, {
          operationId: `operation-browser-${blocked.name}`,
          connectionId: "connection",
          mutation
        }, context());
      } catch (error) {
        failure = error;
      }

      expect(failure, blocked.name).toBeInstanceOf(ConnectError);
      expect((failure as ConnectError).code, blocked.name).toBe(Code.FailedPrecondition);
      expect(currentHumanTakeover, blocked.name).not.toHaveBeenCalled();
      expect(mutate, blocked.name).not.toHaveBeenCalled();
    }
  });

  it("focuses and closes Workspace HTML pages without persisting their private document titles", async () => {
    const previewUrls = {
      "page-7-1": "http://workspace-one.preview.joko.localhost/private-one.html",
      "page-7-2": "http://workspace-two.preview.joko.localhost/private-two.html"
    } as const;
    let current: {
      readonly providerId: string;
      readonly pageId: string;
      readonly generation: number;
      readonly owner: string;
      readonly takeoverId: string;
      readonly startedAt: number;
      readonly expiresAt: number;
    } | undefined = {
      providerId: "browser",
      pageId: "page-7-1",
      generation: 7,
      owner: "connection",
      takeoverId: "takeover-1",
      startedAt: 1,
      expiresAt: 60_000
    };
    const focusHumanPage = vi.fn(async (_fence: NonNullable<typeof current>, pageId: string) => {
      current = { ...current!, pageId, takeoverId: "takeover-2" };
      return current;
    });
    const closeHumanPage = vi.fn(async (...[, , , guard]: Parameters<BrowserProvider["closeHumanPage"]>) => {
      guard?.assertCurrent();
      expect(guard?.canFocusReplacement("page-7-unregistered")).toBe(false);
      expect(guard?.canFocusReplacement("page-7-foreign")).toBe(false);
      expect(guard?.canFocusReplacement("page-7-1")).toBe(true);
      current = { ...current!, pageId: "page-7-1", takeoverId: "takeover-3" };
      return current;
    });
    const recordHumanPage = vi.fn();
    const recordClosedPage = vi.fn();
    const mutate = async (input: {
      operationId: string;
      connection: { id: string };
      kind: string;
      body: contract.OperationMutation;
      precondition?: () => void;
      effect?: () => Promise<void>;
      commit: () => unknown;
    }) => {
      input.precondition?.();
      await input.effect?.();
      input.precondition?.();
      const outcome = input.commit();
      return { replayed: false, value: outcome, operation: {
        id: input.operationId,
        connectionId: input.connection.id,
        kind: input.kind,
        body: input.body,
        bodyHash: operationBodyHash(input.body),
        completionMode: "external_effect",
        status: "completed",
        response: outcome,
        createdAt: 1,
        updatedAt: 2,
        revision: 1n
      } };
    };
    const provider = {
      id: "browser",
      generation: 7,
      currentHumanTakeover: () => current,
      assertHumanTakeover: (fence: NonNullable<typeof current>) => {
        if (current?.takeoverId !== fence.takeoverId || current.pageId !== fence.pageId) throw new Error("stale fence");
        return current;
      },
      focusHumanPage,
      closeHumanPage,
      listPages: async () => [
        { id: "page-7-1", title: "Private title one", url: previewUrls["page-7-1"], state: "ready" as const },
        { id: "page-7-2", title: "Private title two", url: previewUrls["page-7-2"], state: "ready" as const }
      ]
    };
    const services = createConnectServices(stubApplication({
      store: { findOperation: () => undefined },
      sessionHost: { mutate },
      browser: provider,
      browserState: {
        findRecoverablePage: (_providerId: string, pageId: string) => pageId === "page-7-unregistered" ? undefined : ({
          browserProviderId: "browser",
          pageId,
          sessionId: pageId === "page-7-foreign" ? "session-2" : "session-1",
          targetId: "target-1",
          bindingGeneration: 1,
          generation: 7,
          url: previewUrls[pageId as keyof typeof previewUrls],
          title: "HTML preview",
          state: "open" as const,
          updatedAt: 10
        }),
        recordHumanPage,
        closeHumanPage: recordClosedPage
      },
      browserSettings: { takeoverTimeout: () => 42_000 },
      now: () => 20,
      connections: { authenticate: () => ({ id: "connection", authKeyDigest: "digest", state: "active" }) }
    }));

    const focus = create(contract.OperationMutationSchema, { payload: { case: "focusBrowserPage", value: create(contract.FocusBrowserPageMutationSchema, {
      browserProviderId: "browser",
      pageId: "page-7-2",
      currentPageId: "page-7-1",
      takeoverId: "takeover-1",
      generation: 7n
    }) } });
    await invoke(services.operation.submitOperation, { operationId: "focus-page", connectionId: "connection", mutation: focus }, context());
    expect(focusHumanPage).toHaveBeenCalledWith(expect.objectContaining({ takeoverId: "takeover-1" }), "page-7-2", 42_000);
    expect(recordHumanPage).toHaveBeenCalledWith(expect.objectContaining({
      pageId: "page-7-2",
      sessionId: "session-1",
      url: previewUrls["page-7-2"],
      title: "HTML preview"
    }), { active: true });

    const close = create(contract.OperationMutationSchema, { payload: { case: "closeBrowserPage", value: create(contract.CloseBrowserPageMutationSchema, {
      browserProviderId: "browser",
      pageId: "page-7-2",
      currentPageId: "page-7-2",
      takeoverId: "takeover-2",
      generation: 7n
    }) } });
    await invoke(services.operation.submitOperation, { operationId: "close-page", connectionId: "connection", mutation: close }, context());
    expect(closeHumanPage).toHaveBeenCalledWith(expect.objectContaining({ takeoverId: "takeover-2" }), "page-7-2", 42_000,
      expect.objectContaining({ assertCurrent: expect.any(Function), canFocusReplacement: expect.any(Function) }));
    expect(recordClosedPage).toHaveBeenCalledWith("browser", "page-7-2", 7, "page-7-1");
    expect(recordHumanPage).toHaveBeenLastCalledWith(expect.objectContaining({
      pageId: "page-7-1",
      sessionId: "session-1",
      url: previewUrls["page-7-1"],
      title: "HTML preview"
    }), { active: true });
    expect(JSON.stringify(recordHumanPage.mock.calls)).not.toContain("Private title");
  });

  it("rejects a cross-Session Browser focus before dispatch", async () => {
    const takeover = {
      providerId: "browser",
      pageId: "page-a",
      generation: 7,
      owner: "connection",
      takeoverId: "takeover-a",
      startedAt: 1,
      expiresAt: 60_000
    } as const;
    const focusHumanPage = vi.fn();
    const mutate = vi.fn();
    const services = createConnectServices(stubApplication({
      store: { findOperation: () => undefined },
      sessionHost: { mutate },
      browser: {
        id: "browser",
        generation: 7,
        currentHumanTakeover: () => takeover,
        focusHumanPage
      },
      browserState: {
        findRecoverablePage: (_providerId: string, pageId: string) => ({
          browserProviderId: "browser",
          pageId,
          generation: 7,
          sessionId: pageId === "page-a" ? "session-a" : "session-b",
          targetId: pageId === "page-a" ? "target-a" : "target-b",
          bindingGeneration: 1,
          url: `https://${pageId}.example.test/`,
          title: pageId,
          state: "open" as const,
          updatedAt: 1
        })
      },
      connections: { authenticate: () => ({ id: "connection", authKeyDigest: "digest", state: "active" }) }
    }));
    const mutation = create(contract.OperationMutationSchema, {
      payload: { case: "focusBrowserPage", value: create(contract.FocusBrowserPageMutationSchema, {
        browserProviderId: "browser",
        pageId: "page-b",
        currentPageId: "page-a",
        takeoverId: "takeover-a",
        generation: 7n
      }) }
    });

    await expect(invoke(services.operation.submitOperation, {
      operationId: "focus-cross-session",
      connectionId: "connection",
      mutation
    }, context())).rejects.toThrow(/authority/u);
    expect(mutate).not.toHaveBeenCalled();
    expect(focusHumanPage).not.toHaveBeenCalled();
  });

  it("authenticates and exact-fences every typed remote Browser takeover input", async () => {
    const connections = revocableConnections();
    const takeover = {
      providerId: "browser",
      pageId: "page-1",
      takeoverId: "takeover-1",
      generation: 7,
      owner: connections.authenticated.id,
      startedAt: 1,
      expiresAt: 60_000
    } as const;
    const performHumanTakeoverAction = vi.fn(async (
      _fence: typeof takeover,
      _input: unknown,
      assertCurrent: () => void
    ) => { assertCurrent(); });
    const recordHumanPage = vi.fn();
    const store = { findOperation: () => undefined };
    const mutate = vi.fn(async (input: {
      operationId: string;
      connection: { id: string };
      kind: string;
      body: contract.OperationMutation;
      precondition?: () => void;
      effect?: () => Promise<void>;
      commit: () => unknown;
    }) => {
      input.precondition?.();
      await input.effect?.();
      const outcome = input.commit() as { accepted: boolean; resultCase?: string };
      return {
        replayed: false,
        value: outcome,
        operation: {
          id: input.operationId,
          connectionId: input.connection.id,
          kind: input.kind,
          body: input.body,
          bodyHash: operationBodyHash(input.body),
          completionMode: "external_effect",
          status: "completed",
          response: outcome,
          createdAt: 1,
          updatedAt: 2,
          revision: 1n
        }
      };
    });
    const services = createConnectServices(stubApplication({
      store,
      sessionHost: { mutate },
      browser: {
        id: "browser",
        generation: 7,
        currentHumanTakeover: () => takeover,
        assertHumanTakeover: () => takeover,
        performHumanTakeoverAction,
        listPages: async () => [{ id: takeover.pageId, title: "Owned", url: "https://example.test/docs", state: "ready" as const }]
      },
      browserState: {
        findRecoverablePage: () => ({
          browserProviderId: "browser",
          pageId: "page-1",
          sessionId: "session-owner",
          targetId: "target-owner",
          bindingGeneration: 1,
          generation: 7,
          url: "https://example.test/docs",
          title: "Owned",
          state: "open" as const,
          updatedAt: 1
        }),
        recordHumanPage
      },
      connections
    }));
    const actions: readonly contract.BrowserTakeoverActionMutation["action"][] = [
      {
        case: "mouseClick",
        value: create(contract.BrowserTakeoverMouseClickSchema, {
          normalizedX: 0.25,
          normalizedY: 0.75,
          button: contract.BrowserTakeoverMouseButton.SECONDARY
        })
      },
      {
        case: "scroll",
        value: create(contract.BrowserTakeoverScrollSchema, { deltaXCssPixels: -10, deltaYCssPixels: 120 })
      },
      {
        case: "keyPress",
        value: create(contract.BrowserTakeoverKeyPressSchema, {
          character: "c",
          modifiers: [contract.BrowserTakeoverKeyModifier.CONTROL, contract.BrowserTakeoverKeyModifier.SHIFT]
        })
      },
      {
        case: "textInput",
        value: create(contract.BrowserTakeoverTextInputSchema, { text: "typed remotely" })
      },
      {
        case: "navigate",
        value: create(contract.BrowserTakeoverNavigateSchema, { url: "https://example.test/docs" })
      },
      {
        case: "navigationCommand",
        value: create(contract.BrowserTakeoverNavigationCommandSchema, {
          command: contract.BrowserTakeoverNavigationCommandKind.BACK
        })
      },
      {
        case: "navigationCommand",
        value: create(contract.BrowserTakeoverNavigationCommandSchema, {
          command: contract.BrowserTakeoverNavigationCommandKind.FORWARD
        })
      },
      {
        case: "navigationCommand",
        value: create(contract.BrowserTakeoverNavigationCommandSchema, {
          command: contract.BrowserTakeoverNavigationCommandKind.RELOAD
        })
      },
      {
        case: "navigationCommand",
        value: create(contract.BrowserTakeoverNavigationCommandSchema, {
          command: contract.BrowserTakeoverNavigationCommandKind.STOP
        })
      }
    ];

    for (const [index, action] of actions.entries()) {
      const mutation = create(contract.OperationMutationSchema, {
        payload: {
          case: "browserTakeoverAction",
          value: create(contract.BrowserTakeoverActionMutationSchema, {
            browserProviderId: takeover.providerId,
            pageId: takeover.pageId,
            takeoverId: takeover.takeoverId,
            generation: BigInt(takeover.generation),
            action
          })
        }
      });
      await invoke(services.operation.submitOperation, {
        operationId: `operation-human-input-${index}`,
        connectionId: takeover.owner,
        mutation
      }, { requestHeader: new Headers({ authorization: "Bearer fixture-original-owner" }), signal: new AbortController().signal });
    }

    expect(performHumanTakeoverAction.mock.calls.map((call) => call[0])).toEqual([
      takeover, takeover, takeover, takeover, takeover, takeover, takeover, takeover, takeover
    ]);
    expect(performHumanTakeoverAction.mock.calls.map((call) => call[1])).toEqual([
      { type: "mouseClick", normalizedX: 0.25, normalizedY: 0.75, button: "secondary" },
      { type: "scroll", deltaX: -10, deltaY: 120 },
      { type: "keyPress", key: "c", modifiers: ["Control", "Shift"] },
      { type: "textInput", text: "typed remotely" },
      { type: "navigate", url: "https://example.test/docs" },
      { type: "navigationCommand", command: "back" },
      { type: "navigationCommand", command: "forward" },
      { type: "navigationCommand", command: "reload" },
      { type: "navigationCommand", command: "stop" }
    ]);
    expect(recordHumanPage).toHaveBeenLastCalledWith(expect.objectContaining({
      pageId: "page-1",
      sessionId: "session-owner",
      url: "https://example.test/docs"
    }), { active: true });
    const admittedFence = performHumanTakeoverAction.mock.calls[0]![2];
    connections.revoke();
    expect(admittedFence).toThrow(ConnectionAuthenticationError);
  });

  it("keeps Browser keyboard values and document anchors private across durable replay, Get, List and Watch", async () => {
    const directory = mkdtempSync(join(tmpdir(), "joko-browser-private-input-"));
    const store = new OperationalStore(":memory:");
    cleanups.push(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
    const connections = new ConnectionManager(store);
    const original = "fixture-authenticated-owner-key", observer = "fixture-authenticated-observer-key";
    const owner = store.createConnection({ id: "browser-input-owner", name: "Browser owner", authKeyDigest: digestAuthKey(original) });
    store.createConnection({ id: "browser-input-observer", name: "Observer", authKeyDigest: digestAuthKey(observer) });
    const artifacts = new ArtifactStore({ rootDirectory: join(directory, "artifacts"), repository: new OperationalArtifactRepository(store), ingestRoots: [] });
    const host = new SessionHost(store, artifacts, []);
    const takeover = { providerId: "browser", pageId: "page-1", takeoverId: "takeover-1", generation: 7, owner: owner.id, startedAt: 1, expiresAt: 60_000 };
    const perform = vi.fn(async (_takeover: typeof takeover, _input: unknown, assertCurrent: () => void) => { assertCurrent(); });
    const application = { ...stubApplication({ store,
      browser: { id: "browser", generation: 7, currentHumanTakeover: () => takeover, assertHumanTakeover: () => takeover,
        performHumanTakeoverAction: perform, listPages: async () => [] },
      browserState: { findRecoverablePage: () => ({ browserProviderId: "browser", pageId: "page-1", sessionId: "session-owner",
        targetId: "target-owner", bindingGeneration: 1, generation: 7, state: "open" }) }
    }), connections, sessionHost: host };
    const makeClient = () => createClient(contract.OperationService, createRouterTransport(router => registerConnectServices(router, application)));
    const auth = (token: string) => ({ headers: { authorization: `Bearer ${token}` } });
    const mutation = (action: contract.BrowserTakeoverActionMutation["action"]) => create(contract.OperationMutationSchema, {
      payload: { case: "browserTakeoverAction", value: create(contract.BrowserTakeoverActionMutationSchema, {
        browserProviderId: takeover.providerId, pageId: takeover.pageId, takeoverId: takeover.takeoverId, generation: 7n, action
      }) }
    });
    const password = "K7!m2.zW8qD4";
    const text = (value: string) => mutation({ case: "textInput", value: create(contract.BrowserTakeoverTextInputSchema, { text: value }) });
    const request = { operationId: "browser-private-input", connectionId: owner.id, mutation: text(password) };
    const base = "https://example.test/help", navigate = (anchor: string) => mutation({ case: "navigate",
      value: create(contract.BrowserTakeoverNavigateSchema, { url: `${base}#${anchor}` }) });
    const anchored = { operationId: "browser-document-anchor", connectionId: owner.id, mutation: navigate("install") };
    try {
      const client = makeClient();
      const accepted = await client.submitOperation(request, auth(original));
      expect(accepted.operation?.mutation?.payload).toMatchObject({ case: "browserTakeoverAction", value: { action: { case: "textInput", value: { text: "" } } } });
      const key = await client.submitOperation({ operationId: "browser-private-character", connectionId: owner.id,
        mutation: mutation({ case: "keyPress", value: create(contract.BrowserTakeoverKeyPressSchema, { character: "q" }) }) }, auth(original));
      expect(key.operation?.mutation?.payload).toMatchObject({ value: { action: { case: "keyPress", value: { character: "" } } } });
      const navigation = await client.submitOperation(anchored, auth(original));
      expect(navigation.operation?.mutation?.payload).toMatchObject({ value: { action: { case: "navigate", value: { url: base } } } });
      expect(perform.mock.calls.map((call) => call[1])).toEqual([{ type: "textInput", text: password }, { type: "keyPress", key: "q", modifiers: [] },
        { type: "navigate", url: `${base}#install` }]);
      expect(store.getOperation(anchored.operationId).body).toMatchObject({ browserNavigationFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/u),
        payload: { value: { action: { case: "navigate", value: { url: base } } } } });
      expect(JSON.stringify(store.getOperation(anchored.operationId).body)).not.toContain("#install");
      const durable = JSON.stringify(store.getOperation(request.operationId).body);
      expect(durable).toContain("browserKeyboardFingerprint");
      expect(durable).not.toContain(password);
      expect(durable).not.toContain(original);
      expect(store.getOperation("browser-private-character").body).toMatchObject({ payload: { value: { action: { value: { character: "" } } } } });

      store.runAuthorizedOperation(owner.id, owner.authKeyDigest,
        { id: "legacy-browser-input", kind: "browserTakeoverAction", body: request.mutation }, () => ({ accepted: true }));
      const cold = makeClient();
      await expect(cold.submitOperation(request, auth(original))).resolves.toMatchObject({ operation: { operationId: request.operationId } });
      await expect(cold.submitOperation({ ...request, mutation: text("changed password") }, auth(original)))
        .rejects.toMatchObject({ code: Code.AlreadyExists });
      await expect(cold.submitOperation({ ...request, operationId: "legacy-browser-input" }, auth(original)))
        .resolves.toMatchObject({ operation: { operationId: "legacy-browser-input" } });
      await expect(cold.submitOperation(anchored, auth(original))).resolves.toMatchObject({ operation: { operationId: anchored.operationId } });
      await expect(cold.submitOperation({ ...anchored, mutation: navigate("usage") }, auth(original))).rejects.toMatchObject({ code: Code.AlreadyExists });
      expect(perform).toHaveBeenCalledTimes(3);

      const operations = (await client.listOperations({}, auth(observer))).operations;
      const retained = (await cold.getOperation({ operationId: "legacy-browser-input" }, auth(observer))).operation!;
      const retainedAnchor = (await cold.getOperation({ operationId: anchored.operationId }, auth(observer))).operation!;
      for await (const update of cold.watchOperation({ operationId: request.operationId }, auth(observer))) operations.push(update.operation!);
      for await (const update of cold.watchOperation({ operationId: anchored.operationId }, auth(observer))) operations.push(update.operation!);
      expect(operations.length).toBeGreaterThan(3);
      for (const operation of [...operations, retained, retainedAnchor]) {
        const bytes = Buffer.from(toBinary(contract.OperationSchema, operation));
        expect(bytes.includes(Buffer.from(password))).toBe(false);
        expect(bytes.includes(Buffer.from("browserKeyboardFingerprint"))).toBe(false);
        expect(bytes.includes(Buffer.from("#install"))).toBe(false);
        expect(bytes.includes(Buffer.from("browserNavigationFingerprint"))).toBe(false);
      }
    } finally { await host.dispose(); }
  });

  it("rejects stale, foreign-owner, and out-of-range Browser takeover input before dispatch", async () => {
    const takeover = {
      providerId: "browser",
      pageId: "page-1",
      takeoverId: "takeover-1",
      generation: 7,
      owner: "connection-owner",
      startedAt: 1,
      expiresAt: 60_000
    } as const;
    const performHumanTakeoverAction = vi.fn(async (
      _fence: typeof takeover,
      _input: unknown
    ) => undefined);
    let authenticatedId: string = takeover.owner;
    const services = createConnectServices(stubApplication({
      store: { findOperation: () => undefined },
      sessionHost: { mutate: vi.fn() },
      browser: {
        id: "browser",
        generation: 7,
        currentHumanTakeover: () => takeover,
        performHumanTakeoverAction
      },
      connections: { authenticate: () => ({ id: authenticatedId, authKeyDigest: "digest", state: "active" }) }
    }));
    const mutation = (overrides: Partial<{
      pageId: string;
      takeoverId: string;
      generation: bigint;
      normalizedX: number;
    }> = {}) => create(contract.OperationMutationSchema, {
      payload: {
        case: "browserTakeoverAction",
        value: create(contract.BrowserTakeoverActionMutationSchema, {
          browserProviderId: takeover.providerId,
          pageId: overrides.pageId ?? takeover.pageId,
          takeoverId: overrides.takeoverId ?? takeover.takeoverId,
          generation: overrides.generation ?? BigInt(takeover.generation),
          action: {
            case: "mouseClick",
            value: create(contract.BrowserTakeoverMouseClickSchema, {
              normalizedX: overrides.normalizedX ?? 0.5,
              normalizedY: 0.5,
              button: contract.BrowserTakeoverMouseButton.PRIMARY
            })
          }
        })
      }
    });

    for (const [index, value] of [
      mutation({ pageId: "page-stale" }),
      mutation({ takeoverId: "takeover-stale" }),
      mutation({ generation: 8n })
    ].entries()) {
      await expect(invoke(services.operation.submitOperation, {
        operationId: `operation-stale-human-input-${index}`,
        connectionId: authenticatedId,
        mutation: value
      }, context())).rejects.toMatchObject({ code: Code.FailedPrecondition });
    }

    authenticatedId = "connection-foreign";
    await expect(invoke(services.operation.submitOperation, {
      operationId: "operation-foreign-human-input",
      connectionId: authenticatedId,
      mutation: mutation()
    }, context())).rejects.toMatchObject({ code: Code.FailedPrecondition });
    authenticatedId = takeover.owner;
    await expect(invoke(services.operation.submitOperation, {
      operationId: "operation-invalid-human-input",
      connectionId: authenticatedId,
      mutation: mutation({ normalizedX: Number.POSITIVE_INFINITY })
    }, context())).rejects.toThrow(/normalized x coordinate/u);
    expect(performHumanTakeoverAction).not.toHaveBeenCalled();
  });

  it("does not commit a Browser screenshot outcome when the claimed effect fails", async () => {
    const order: string[] = [];
    const commit = vi.fn();
    const mutate = vi.fn(async (input: { effect?: () => Promise<void>; commit: () => unknown }) => {
      order.push("claim");
      await input.effect?.();
      order.push("commit");
      commit();
      return { replayed: false, value: input.commit(), operation: {} };
    });
    const operationMutation = create(contract.OperationMutationSchema, {
      preconditions: [],
      payload: { case: "captureBrowserScreenshot", value: create(contract.CaptureBrowserScreenshotMutationSchema, {
        browserProviderId: "browser",
        pageId: "page-1"
      }) }
    });
    const services = createConnectServices(stubApplication({
      store: { findOperation: () => undefined },
      sessionHost: { mutate },
      browser: {
        id: "browser",
        generation: 1,
        currentHumanTakeover: () => undefined,
        acquireAgentLease: () => ({ id: "lease", generation: 1 }),
        releaseAgentLease: async () => undefined,
        snapshot: async () => { order.push("effect"); throw new Error("capture failed"); }
      },
      browserState: {
        findRecoverablePage: () => ({
          browserProviderId: "browser",
          pageId: "page-1",
          generation: 1,
          sessionId: "session-1",
          targetId: "target-1",
          bindingGeneration: 1,
          url: "about:blank",
          title: "Page",
          state: "open" as const,
          updatedAt: 1
        })
      },
      connections: { authenticate: () => ({ id: "connection", authKeyDigest: "digest", state: "active" }) }
    }));

    await expect(invoke(
      services.operation.submitOperation,
      { operationId: "operation-screenshot-failure", connectionId: "connection", mutation: operationMutation },
      context()
    )).rejects.toThrow("capture failed");
    expect(order).toEqual(["claim", "effect"]);
    expect(commit).not.toHaveBeenCalled();
  });

  it("honors full-page capture and projects the generation-fenced durable screenshot", async () => {
    const screenshot = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);
    const snapshot = vi.fn(async (
      _pageId: string,
      _lease: Readonly<Record<string, unknown>>,
      options: { fullPage?: boolean }
    ) => ({
      page: { id: "page-1", title: "Example", url: "https://example.test/", state: "ready" as const },
      screenshot,
      aria: "document"
    }));
    const durable = {
      browserProviderId: "browser",
      pageId: "page-1",
      generation: 4,
      artifactId: "artifact-screenshot",
      blob: {
        id: "artifact-screenshot",
        sha256: "a".repeat(64),
        byteLength: screenshot.byteLength,
        mimeType: "image/png",
        fileName: "page-1.png"
      },
      capturedAt: 20
    };
    let recorded: typeof durable | undefined;
    const browserState = {
      recordScreenshot: vi.fn((value: typeof durable) => { recorded = value; }),
      findScreenshot: (_providerId: string, _pageId: string, generation: number) => generation === 4 ? recorded : undefined,
      findRecoverablePage: () => ({
        browserProviderId: "browser",
        pageId: "page-1",
        sessionId: "session-browser-page",
        targetId: "target-browser-page",
        bindingGeneration: 4,
        generation: 4,
        url: "https://example.test/",
        title: "Example",
        state: "open" as const,
        updatedAt: 20
      })
    };
    const browser = {
      id: "browser",
      generation: 4,
      running: true,
      currentHumanTakeover: () => undefined,
      acquireAgentLease: () => ({ id: "lease", generation: 4 }),
      releaseAgentLease: async () => undefined,
      snapshot,
      listPages: async () => [{ id: "page-1", title: "Example", url: "https://example.test/", state: "ready", canGoBack: true, canGoForward: false }],
      leases: { current: () => undefined }
    };
    const operationMutation = create(contract.OperationMutationSchema, {
      preconditions: [],
      payload: { case: "captureBrowserScreenshot", value: create(contract.CaptureBrowserScreenshotMutationSchema, {
        browserProviderId: "browser",
        pageId: "page-1",
        fullPage: true
      }) }
    });
    const response = { accepted: true, resultCase: "screenshot", entityId: "artifact-screenshot" };
    const record = {
      id: "operation-full-page-screenshot",
      connectionId: "connection",
      kind: "captureBrowserScreenshot",
      body: operationMutation,
      bodyHash: operationBodyHash(operationMutation),
      completionMode: "external_effect",
      status: "completed",
      response,
      createdAt: 10,
      updatedAt: 20,
      revision: 1n
    } as const;
    const services = createConnectServices(stubApplication({
      store: { findOperation: () => undefined },
      sessionHost: {
        mutate: async (input: { precondition?: () => void; effect?: () => Promise<void>; commit: () => unknown }) => {
          input.precondition?.();
          await input.effect?.();
          return { replayed: false, value: input.commit(), operation: record };
        }
      },
      browser,
      browserState,
      blobTransfers: {
        beginUpload: async () => ({ ticketId: "ticket", relativeEndpoint: "/v1/blobs/upload/ticket/secret" }),
        acceptUpload: async (_ticketId: string, _secret: string, source: AsyncIterable<Uint8Array>) => {
          const chunks: Uint8Array[] = [];
          for await (const chunk of source) { expect(chunk).toBeInstanceOf(Uint8Array); chunks.push(chunk); }
          expect(Buffer.concat(chunks)).toEqual(Buffer.from(screenshot));
          return durable.blob;
        }
      },
      now: () => 20,
      connections: { authenticate: () => ({ id: "connection", authKeyDigest: "digest", state: "active" }) }
    }));

    await invoke(services.operation.submitOperation, {
      operationId: record.id,
      connectionId: "connection",
      mutation: operationMutation
    }, context());
    const pageResponse = await invoke(services.browser.getBrowserPage, { browserProviderId: "browser", pageId: "page-1" }, context()) as {
      page?: contract.BrowserPage;
    };
    const wirePage = pageResponse.page === undefined
      ? undefined
      : fromBinary(contract.BrowserPageSchema, toBinary(contract.BrowserPageSchema, pageResponse.page));

    expect(snapshot).toHaveBeenCalledWith(
      "page-1",
      { id: "lease", generation: 4 },
      { fullPage: true }
    );
    expect(browserState.recordScreenshot).toHaveBeenCalledWith(expect.objectContaining({
      browserProviderId: "browser",
      pageId: "page-1",
      generation: 4,
      artifactId: "artifact-screenshot",
      blob: durable.blob
    }));
    expect(pageResponse.page?.latestScreenshot?.blob?.blobId).toBe("artifact-screenshot");
    expect(wirePage?.latestScreenshot?.blob?.blobId).toBe("artifact-screenshot");
    expect(wirePage?.canGoBack).toBe(true);
    expect(wirePage?.canGoForward).toBe(false);
    expect(wirePage?.sessionId).toBe("session-browser-page");
  });
});

function sessionUsageRecord(id: string, backendId: string, providerId: string, totalTokens: number) {
  return {
    descriptor: { id, backendId, providerId, createdAt: 1 },
    runtimeState: {
      usage: {
        inputTokens: totalTokens,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens,
        cost: 0
      },
      updatedAt: 2
    }
  };
}

function piContractTreeDepth(root: contract.PiSessionTreeNestedNode | undefined): number {
  let current = root;
  let depth = 0;
  while (current !== undefined) {
    if (current.children.length > 1) throw new Error("Pi Session tree is not linear.");
    depth += 1;
    current = current.children[0];
  }
  return depth;
}

type TestEventQuery = NonNullable<Parameters<OperationalStore["listEvents"]>[0]>;

function syntheticEventPage(
  total: number,
  query: TestEventQuery = {},
  factory: (cursor: bigint) => PersistedEvent = persistedStatus
): PersistedEvent[] {
  const after = query.afterCursor ?? 0n;
  const before = query.beforeCursor ?? BigInt(total + 1);
  const first = Math.max(1, Number(after + 1n));
  const last = Math.min(total, Number(before - 1n));
  if (first > last) return [];
  const limit = query.limit ?? 1_000;
  const length = Math.min(limit, last - first + 1);
  return Array.from({ length }, (_, index) => factory(BigInt(
    query.order === "desc" ? last - index : first + index
  )));
}
