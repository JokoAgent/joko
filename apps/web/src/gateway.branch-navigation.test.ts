import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { Code, ConnectError, type Transport } from "@connectrpc/connect";
import {
  ActorKind,
  BackendHealth,
  CapabilitySupport,
  EntityKind,
  GetOperationResponseSchema,
  GetSessionResponseSchema,
  GetSnapshotResponseSchema,
  ListManagedModelRuntimesResponseSchema,
  type Operation,
  OperationSchema,
  OperationState,
  SessionState,
  SnapshotSchema,
  StateImpact,
  SubmitOperationResponseSchema
} from "@joko/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { createOrchestratorGateway, HistoryRewindUnchangedError } from "./gateway.js";
import { LocalState } from "./local-state.js";
import type { AppSnapshot } from "./model.js";

describe("Pi branch navigation gateway", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([false, true])("projects the generated native-session service-node scope: limited=%s", async (limited) => {
    let snapshot: AppSnapshot | undefined;
    const transport = {
      unary: vi.fn(async (method: any) => {
        if (method.localName !== "getSnapshot") throw new Error(`Unexpected method: ${method.localName}`);
        return response(method, create(GetSnapshotResponseSchema, { snapshot: create(SnapshotSchema, {
          generation: 1n,
          backends: [{ backendId: "backend-one", displayName: "Backend", health: BackendHealth.HEALTHY, capabilities: { capabilities: [{
            name: "session.rewind_to_start", support: CapabilitySupport.SUPPORTED,
            options: { kind: { case: "session", value: { serviceNodeOnly: limited } } }
          }] } }]
        }) }));
      }),
      stream: vi.fn(async (method: any) => response(method, idleStream(), true))
    } as unknown as Transport;
    const gateway = createOrchestratorGateway(
      { id: "connection-branch", deviceId: "device-test", name: "Browser", origin: "https://orchestrator.example", serverId: "server-test" },
      "secret", { onSnapshot: (value) => { snapshot = value; } }, () => transport
    );
    try {
      await gateway.connect();
      expect(snapshot?.backends[0]?.capabilities.get("session.rewind_to_start")).toMatchObject({ supported: true, options: limited ? ["service_node_only"] : [] });
    } finally { gateway.disconnect(); }
  });

  it("keeps a single body-free receipt in IndexedDB across app restarts and concurrent windows of the exact paired task", async () => {
    vi.stubGlobal("indexedDB", new IDBFactory());
    vi.stubGlobal("IDBKeyRange", IDBKeyRange);
    const profile = { id: "connection", deviceId: "device", name: "Browser", origin: "https://node.example", serverId: "server", endpointPublicKey: "pin" };
    const original = { sessionId: "task", backendId: "native", targetId: "project", generation: "7", sourceGeneration: "4",
      eventId: "event", messageId: "prompt", operationId: "12345678-9abc-4def-8012-3456789abcde" };
    const rival = { ...original, operationId: "abcdefab-9abc-4def-8012-3456789abcde" };
    const first = await LocalState.open(), second = await LocalState.open();
    const privateData = { ...original, text: "Never store this prompt" };
    await expect(first.claimHistoryRewind(profile, privateData)).rejects.toThrow();
    await expect(first.claimHistoryRewind(profile, { ...original, sourceGeneration: "8" })).rejects.toThrow();
    const claims = await Promise.all([first.claimHistoryRewind(profile, original), second.claimHistoryRewind(profile, rival)]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    const saved = claims[0] ? original : rival;
    const restarted = await LocalState.open();
    const read = () => restarted.readHistoryRewind(profile, "task", "native", "project");
    await expect(read()).resolves.toEqual(saved);
    for (const change of [{ id: "other" }, { origin: "https://other.example" }, { deviceId: "other" }, { serverId: "other" }, { endpointPublicKey: "different" }]) {
      await expect(restarted.readHistoryRewind({ ...profile, ...change }, "task", "native", "project")).resolves.toBeUndefined();
    }
    await expect(restarted.readHistoryRewind(profile, "task", "other", "project")).resolves.toBeUndefined();
    await expect(restarted.readHistoryRewind(profile, "task", "native", "other")).resolves.toBeUndefined();
    await expect(restarted.finishHistoryRewind(profile, { ...saved, eventId: "other" })).rejects.toThrow();
    await expect(read()).resolves.toEqual(saved);
    await Promise.all([first.finishHistoryRewind(profile, saved), restarted.finishHistoryRewind(profile, saved)]);
    await expect(read()).resolves.toBeUndefined();
    const next = { ...(claims[0] ? rival : original), historyFileRestore: {
      workspaceId: "workspace", changeSetId: "change", previewId: "history" } };
    const overshared = { ...next.historyFileRestore, paths: ["file"] };
    await expect(restarted.claimHistoryRewind(profile, { ...next, historyFileRestore: overshared })).rejects.toThrow();
    await expect(restarted.claimHistoryRewind(profile, next)).resolves.toBe(true);
    // A late unchanged receipt in the other window cannot retire a new confirmation.
    await expect(second.finishHistoryRewind(profile, saved)).rejects.toThrow();
    await expect(read()).resolves.toEqual(next);
    await restarted.discardDeletedSessionDrafts(profile.serverId, profile.id, [original.sessionId]);
    await expect(read()).resolves.toBeUndefined();
    await expect(second.claimHistoryRewind(profile, original)).resolves.toBe(false);
  });

  it("distinguishes an unchanged failed dialogue rewind from an unknown effect on submit and read-only recovery", async () => {
    const calls: string[] = [];
    let mode = "unchanged";
    let original: Operation;
    const transport = {
      unary: vi.fn(async (method: any, _signal: unknown, _timeout: unknown, _headers: unknown, input: any) => {
        if (method.localName === "getSnapshot") return response(method, create(GetSnapshotResponseSchema, {
          snapshot: { generation: 1n, resumeCursor: { generation: 1n, sequence: 0n },
            sessions: [{ sessionId: "task", backendId: "native", targetId: "project", state: SessionState.IDLE,
              location: { kind: { case: "serviceNode", value: {} } }, historyRewindAllowed: true,
              nativeBinding: { backendId: "native", opaqueReference: "thread", runtimeGeneration: 7n } }] }
        }));
        calls.push(method.localName);
        if (method.localName === "submitOperation") {
          original = create(OperationSchema, { operationId: input.operationId, connectionId: input.connectionId, mutation: input.mutation,
            actor: { kind: ActorKind.CONNECTION, id: input.connectionId }, state: OperationState.FAILED,
            error: { code: "store_error", queueImpact: StateImpact.UNCHANGED, workspaceImpact: StateImpact.UNCHANGED,
              nativeSessionImpact: StateImpact.UNCHANGED },
            result: { payload: { case: "acknowledgement", value: { accepted: false } } } });
          return response(method, create(SubmitOperationResponseSchema, { operation: original }));
        }
        if (method.localName !== "getOperation" || input.operationId !== original.operationId) throw new Error("Unexpected RPC");
        if (mode === "not found") throw new ConnectError("No receipt", Code.NotFound);
        const operation = fromBinary(OperationSchema, toBinary(OperationSchema, original));
        if (mode === "connection") operation.connectionId = "other";
        if (mode === "actor") operation.actor!.id = "other";
        if (mode === "no actor") operation.actor = undefined;
        if (mode === "absent") operation.error!.code = "NOT_FOUND";
        if (mode === "anchor" && operation.mutation?.payload.case === "navigateSessionBranch") operation.mutation.payload.value.sourceEventId = "other";
        if (mode === "queue") operation.error!.queueImpact = StateImpact.CHANGED;
        if (mode === "workspace") operation.error!.workspaceImpact = StateImpact.MAY_HAVE_CHANGED;
        if (mode === "native") operation.error!.nativeSessionImpact = StateImpact.UNKNOWN;
        if (mode === "omitted") operation.error!.queueImpact = StateImpact.UNSPECIFIED;
        if (mode === "no error") operation.error = undefined;
        if (mode === "no result") operation.result = undefined;
        if (mode === "conflict") operation.state = OperationState.CONFLICT;
        if (mode === "cancelled") operation.state = OperationState.CANCELLED;
        if (mode === "accepted" && operation.result?.payload.case === "acknowledgement") operation.result.payload.value.accepted = true;
        return response(method, create(GetOperationResponseSchema, { operation }));
      }),
      stream: vi.fn(async (method: any) => response(method, idleStream(), true))
    } as unknown as Transport;
    const gateway = createOrchestratorGateway(
      { id: "connection", deviceId: "device", name: "Browser", origin: "https://node.example", serverId: "server" },
      "secret", { onSnapshot: () => undefined }, () => transport
    );
    const rewind = (checkOnly: boolean) => gateway.navigateSessionBranch("task", undefined, {
      expectedGeneration: 7n, sourceMessage: { messageId: "prompt", eventId: "event" },
      historyRewind: { operationId: "original", checkOnly, binding: { backendId: "native", targetId: "project" } }
    });
    try {
      await gateway.connect();
      await expect(rewind(false)).rejects.toBeInstanceOf(HistoryRewindUnchangedError);
      for (mode of ["connection", "actor", "no actor", "absent", "anchor", "queue", "workspace", "native", "omitted", "no error",
        "no result", "conflict", "cancelled", "accepted"]) {
        await expect(rewind(true)).rejects.toMatchObject({ code: "RESULT_UNKNOWN" });
      }
      mode = "not found";
      await expect(rewind(true)).rejects.toMatchObject({ code: Code.NotFound });
      mode = "unchanged";
      await expect(rewind(true)).rejects.toMatchObject({ operationId: "original" });
      expect(calls.filter(method => method === "submitOperation")).toHaveLength(1);
    } finally { gateway.disconnect(); }
  });

  it.each([false, true])("submits a history rewind once and reconciles only the original acknowledged mutation (files=%s)", async combined => {
    const calls: string[] = [];
    let inventoryReads = 0;
    let request: any;
    let mismatch = "event";
    let runtimeGeneration = 7n;
    let targetId = "project";
    let snapshot: AppSnapshot | undefined;
    const transport = {
      unary: vi.fn(async (method: any, _signal: unknown, _timeout: unknown, _headers: unknown, input: any) => {
        if (method.localName === "getSnapshot") return response(method, create(GetSnapshotResponseSchema, {
          snapshot: create(SnapshotSchema, { generation: 1n, resumeCursor: { generation: 1n, sequence: 0n },
            backends: [{ backendId: "native", capabilities: {} }, { backendId: "missing" },
              { backendId: "duplicate", capabilities: { capabilities: [
                { name: "session.rewind", support: CapabilitySupport.SUPPORTED },
                { name: "session.rewind", support: CapabilitySupport.NOT_IMPLEMENTED }] } }],
            sessions: [{ sessionId: "task", backendId: "native", targetId, state: SessionState.IDLE,
              location: { kind: { case: "serviceNode", value: {} } }, historyRewindAllowed: true,
              nativeBinding: { backendId: "native", opaqueReference: "thread", runtimeGeneration } }] })
        }));
        if (method.parent.typeName === "joko.v1.ManagedModelRuntimeService" && method.localName === "listManagedModelRuntimes") {
          inventoryReads += 1;
          return response(method, create(ListManagedModelRuntimesResponseSchema));
        }
        calls.push(method.localName);
        if (method.localName === "submitOperation") {
          request = input;
          throw new ConnectError("Response lost", Code.Unavailable);
        }
        if (method.localName !== "getOperation") throw new Error("Unexpected RPC: " + method.localName);
        expect(input.operationId).toBe("original-rewind");
        if (mismatch === "replacement") targetId = "replacement";
        const mutation = request.mutation;
        const payload = mutation.payload;
        return response(method, create(GetOperationResponseSchema, { operation: {
          operationId: mismatch === "operation" ? "other" : request.operationId,
          connectionId: mismatch === "connection" ? "other" : request.connectionId,
          mutation: { payload: { case: "navigateSessionBranch", value: { ...payload.value,
            ...(mismatch === "event" ? { sourceEventId: "other" } : {}),
            ...(mismatch === "preview" ? { historyFileRestore: { ...payload.value.historyFileRestore, previewId: "other" } } : {}),
            ...(mismatch === "message" ? { sourceMessageId: "other" } : {}),
            ...(mismatch === "task" ? { sessionId: "other" } : {}),
            ...(mismatch === "native" ? { target: { kind: { case: "sessionStart", value: {} } } } : {}),
            ...(mismatch === "mode" ? { rebuildFromHistory: false } : {}) } },
            preconditions: mismatch === "duplicate" ? [...mutation.preconditions, ...mutation.preconditions]
              : mismatch === "generation" ? [{ ...mutation.preconditions[0], expectedGeneration: 8n }] : mutation.preconditions },
          state: mismatch === "pending" ? OperationState.RUNNING : OperationState.SUCCEEDED,
          result: { payload: { case: "acknowledgement", value: { accepted: mismatch !== "rejected" } } }
        } }));
      }),
      stream: vi.fn(async (method: any) => response(method, idleStream(), true))
    } as unknown as Transport;
    const gateway = createOrchestratorGateway(
      { id: "connection", deviceId: "device", name: "Browser", origin: "https://orchestrator.example", serverId: "server" },
      "secret", { onSnapshot: value => { snapshot = value; } }, () => transport
    );
    const restore = combined ? { historyFileRestore: { workspaceId: "workspace", changeSetId: "change", previewId: "history" } } : {};
    const options = { expectedGeneration: 7n, sourceMessage: { messageId: "prompt", eventId: "event" },
      historyRewind: { operationId: "original-rewind", checkOnly: false, binding: { backendId: "native", targetId: "project" }, ...restore } };
    const read = () => gateway.navigateSessionBranch("task", undefined, { ...options, historyRewind: { ...options.historyRewind, checkOnly: true } });
    try {
      await gateway.connect();
      expect(snapshot?.backends.map(backend => backend.rewindCapabilityKnown)).toEqual([true, false, false]);
      await expect(gateway.navigateSessionBranch("task", { kind: "session_start" }, options)).rejects.toThrow();
      await expect(gateway.navigateSessionBranch("task", undefined, { ...options, expectedGeneration: 6n })).rejects.toThrow();
      expect(inventoryReads).toBe(1);
      expect(calls).toEqual([]);
      await expect(gateway.navigateSessionBranch("task", undefined, options)).rejects.toMatchObject({ code: "RESULT_UNKNOWN" });
      expect(calls).toEqual(["submitOperation", "getOperation"]);
      expect(request).toMatchObject({ operationId: "original-rewind", connectionId: "connection", mutation: {
        payload: { case: "navigateSessionBranch", value: { sessionId: "task", sourceMessageId: "prompt", sourceEventId: "event",
          ...(combined ? restore : { rebuildFromHistory: true }), summarize: false, customInstructions: "", requireLatestUser: false } },
        preconditions: [{ entity: { kind: EntityKind.SESSION, id: "task" }, expectedGeneration: 7n }] } });
      expect(request.mutation.payload.value.target).toBeUndefined();
      if (combined) expect(request.mutation.payload.value.rebuildFromHistory).toBeUndefined();
      for (mismatch of ["operation", "connection", "task", "message", "generation", "duplicate", "native", "mode", "rejected", "pending", "preview"]) {
        await expect(read()).rejects.toMatchObject({ code: "RESULT_UNKNOWN" });
      }
      mismatch = "";
      runtimeGeneration = 8n;
      await gateway.refresh();
      expect(snapshot?.sessions[0]?.generation).toBe(8n);
      const before = calls.length;
      await expect(gateway.navigateSessionBranch("task", undefined, options)).rejects.toThrow();
      await expect(gateway.navigateSessionBranch("task", undefined, { ...options, historyRewind: {
        ...options.historyRewind, checkOnly: true, binding: { backendId: "other", targetId } } })).rejects.toThrow();
      expect(calls).toHaveLength(before);
      await expect(read()).resolves.toBeUndefined();
      mismatch = "replacement";
      await expect(read()).rejects.toMatchObject({ code: "RESULT_UNKNOWN" });
      const replaced = calls.length;
      await expect(read()).rejects.toThrow();
      expect(calls).toHaveLength(replaced);
      expect(calls.filter(method => method === "submitOperation")).toHaveLength(1);
    } finally { gateway.disconnect(); }
  });

  it("sends bounded summary options and bounds the optional focus", async () => {
    vi.stubGlobal("window", { location: { href: "https://joko.test/#/tasks/current" } });
    const payloads: any[] = [];
    const preconditions: any[] = [];
    let acknowledged = true;
    let confirmedGeneration: bigint | undefined = 7n;
    let continuedGeneration: bigint | undefined;
    let submittedOperationId: string | undefined;
    const continuationReads: string[] = [];
    let sessionReads = 0;
    const transport = {
      unary: vi.fn(async (method: any, _signal: unknown, _timeout: unknown, _headers: unknown, input: any) => {
        if (method.localName === "getSnapshot") {
          return response(method, create(GetSnapshotResponseSchema, {
            snapshot: create(SnapshotSchema, { generation: 1n, resumeCursor: { generation: 1n, sequence: 0n } })
          }));
        }
        if (method.localName === "submitOperation") {
          submittedOperationId = input.operationId;
          payloads.push(input.mutation?.payload);
          preconditions.push(input.mutation?.preconditions);
          return response(method, create(SubmitOperationResponseSchema, {
            operation: { operationId: input.operationId, connectionId: input.connectionId, state: OperationState.SUCCEEDED,
              result: { payload: { case: "acknowledgement", value: { accepted: acknowledged } } } }
          }));
        }
        if (method.localName === "getSession") {
          sessionReads += 1;
          if (confirmedGeneration === undefined) throw new Error("Task readback unavailable");
          if (input.messageRewindOperationId !== undefined) continuationReads.push(input.messageRewindOperationId);
          return response(method, create(GetSessionResponseSchema, {
            session: { sessionId: input.sessionId, nativeBinding: { runtimeGeneration: confirmedGeneration } },
            ...(input.messageRewindOperationId === submittedOperationId && continuedGeneration !== undefined
              ? { messageRewindContinuationGeneration: continuedGeneration } : {})
          }));
        }
        throw new Error(`Unexpected method: ${method.localName}`);
      }),
      stream: vi.fn(async (method: any) => response(method, idleStream(), true))
    } as unknown as Transport;
    const gateway = createOrchestratorGateway(
      { id: "connection-branch", deviceId: "device-test", name: "Browser", origin: "https://orchestrator.example" , serverId: "server-test" },
      "secret",
      {},
      () => transport
    );
    await gateway.connect();

    await gateway.navigateSessionBranch("session-one", { kind: "native_entry", entryId: "entry-two" }, {
      expectedGeneration: 1n,
      summarize: true,
      customInstructions: `  ${"x".repeat(4_100)}  `
    });
    await gateway.navigateSessionBranch("session-one", { kind: "native_entry", entryId: "entry-three" }, {
      expectedGeneration: 1n,
      summarize: false,
      customInstructions: "must not leak into an unsummarized navigation"
    });

    expect(payloads[0]).toMatchObject({
      case: "navigateSessionBranch",
      value: {
        sessionId: "session-one",
        target: { kind: { case: "nativeEntryId", value: "entry-two" } },
        summarize: true,
        customInstructions: "x".repeat(4_000)
      }
    });
    expect(payloads[1]).toMatchObject({
      case: "navigateSessionBranch",
      value: {
        sessionId: "session-one",
        target: { kind: { case: "nativeEntryId", value: "entry-three" } },
        summarize: false,
        customInstructions: ""
      }
    });
    await gateway.navigateSessionBranch("session-one", { kind: "session_start" }, { expectedGeneration: 7n });
    expect(payloads[2]).toMatchObject({ case: "navigateSessionBranch", value: { sessionId: "session-one", target: { kind: { case: "sessionStart", value: {} } } } });
    expect(preconditions[2]).toMatchObject([{ entity: { id: "session-one" }, expectedGeneration: 7n }]);
    await expect(gateway.navigateSessionBranch("session-one", { kind: "session_start" }, { expectedGeneration: 0n })).rejects.toThrow(/generation/u);
    expect(payloads).toHaveLength(3);
    expect(sessionReads).toBe(0);

    const target = { kind: "native_entry", entryId: "entry-two" } as const;
    const onSameGenerationConfirmed = vi.fn();
    const options = { expectedGeneration: 7n, onSameGenerationConfirmed };
    await gateway.navigateSessionBranch("session-one", target, options);
    expect(onSameGenerationConfirmed).toHaveBeenCalledOnce();
    expect(sessionReads).toBe(1);
    confirmedGeneration = 8n;
    await expect(gateway.navigateSessionBranch("session-one", target, options)).resolves.toBeUndefined();
    confirmedGeneration = undefined;
    await expect(gateway.navigateSessionBranch("session-one", target, options)).resolves.toBeUndefined();
    expect(onSameGenerationConfirmed).toHaveBeenCalledOnce();
    expect(sessionReads).toBe(3);

    acknowledged = false;
    await expect(gateway.navigateSessionBranch("session-one", target, options))
      .rejects.toMatchObject({ code: "NATIVE_NAVIGATION_SYNC_UNKNOWN" });
    await expect(gateway.navigateSessionBranch("session-one", target, { expectedGeneration: 7n })).resolves.toBeUndefined();
    expect(sessionReads).toBe(3);
    await gateway.navigateSessionBranch("session-one", target, { expectedGeneration: 7n,
      sourceMessage: { messageId: "original-user", eventId: "original-event", requireLatestUser: true } });
    expect(payloads.at(-1)).toMatchObject({ case: "navigateSessionBranch", value: {
      sourceMessageId: "original-user", sourceEventId: "original-event", requireLatestUser: true
    } });
    acknowledged = true;
    const onReplacementConfirmed = vi.fn<(generation: bigint, read: () => Promise<bigint | undefined>) => void>();
    confirmedGeneration = 9n;
    const originalSource = { messageId: "original-user", eventId: "original-event" };
    await gateway.navigateSessionBranch("session-one", target, { expectedGeneration: 7n, sourceMessage: originalSource, onReplacementConfirmed });
    expect(onReplacementConfirmed).not.toHaveBeenCalled();
    continuedGeneration = 9n;
    await gateway.navigateSessionBranch("session-one", target, { expectedGeneration: 7n, sourceMessage: originalSource, onReplacementConfirmed });
    expect(onReplacementConfirmed).toHaveBeenCalledExactlyOnceWith(9n, expect.any(Function));
    const read = onReplacementConfirmed.mock.calls[0]![1];
    confirmedGeneration = 10n;
    await expect(read()).resolves.toBeUndefined();
    continuedGeneration = 10n;
    await expect(read()).resolves.toBe(10n);
    expect(continuationReads.slice(1)).toEqual([submittedOperationId, submittedOperationId, submittedOperationId]);
    gateway.disconnect();
  });
});

function response(method: any, message: unknown, stream = false): any {
  return { stream, service: method.parent, method, header: new Headers(), trailer: new Headers(), message };
}

async function* idleStream(): AsyncIterable<never> {
  await new Promise<never>(() => undefined);
}
