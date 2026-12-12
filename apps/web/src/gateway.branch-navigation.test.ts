import { create } from "@bufbuild/protobuf";
import { Code, ConnectError, type Transport } from "@connectrpc/connect";
import {
  BackendHealth,
  CapabilitySupport,
  EntityKind,
  GetOperationResponseSchema,
  GetSessionResponseSchema,
  GetSnapshotResponseSchema,
  OperationState,
  SessionState,
  SnapshotSchema,
  SubmitOperationResponseSchema
} from "@joko/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createOrchestratorGateway } from "./gateway.js";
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

  it("submits a dialogue-only rewind once and reconciles only the original acknowledged mutation", async () => {
    const calls: string[] = [];
    let request: any;
    let mismatch = "event";
    let snapshot: AppSnapshot | undefined;
    const transport = {
      unary: vi.fn(async (method: any, _signal: unknown, _timeout: unknown, _headers: unknown, input: any) => {
        if (method.localName === "getSnapshot") return response(method, create(GetSnapshotResponseSchema, {
          snapshot: create(SnapshotSchema, { generation: 1n, resumeCursor: { generation: 1n, sequence: 0n },
            backends: [{ backendId: "native", capabilities: {} }, { backendId: "missing" },
              { backendId: "duplicate", capabilities: { capabilities: [
                { name: "session.rewind", support: CapabilitySupport.SUPPORTED },
                { name: "session.rewind", support: CapabilitySupport.NOT_IMPLEMENTED }] } }],
            sessions: [{ sessionId: "task", backendId: "native", targetId: "project", state: SessionState.IDLE,
              location: { kind: { case: "serviceNode", value: {} } }, historyRewindAllowed: true,
              nativeBinding: { backendId: "native", opaqueReference: "thread", runtimeGeneration: 7n } }] })
        }));
        calls.push(method.localName);
        if (method.localName === "submitOperation") {
          request = input;
          throw new ConnectError("Response lost", Code.Unavailable);
        }
        if (method.localName !== "getOperation") throw new Error("Unexpected RPC: " + method.localName);
        expect(input.operationId).toBe("original-rewind");
        const mutation = request.mutation;
        const payload = mutation.payload;
        return response(method, create(GetOperationResponseSchema, { operation: {
          operationId: mismatch === "operation" ? "other" : request.operationId,
          connectionId: mismatch === "connection" ? "other" : request.connectionId,
          mutation: { payload: { case: "navigateSessionBranch", value: { ...payload.value,
            ...(mismatch === "event" ? { sourceEventId: "other" } : {}),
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
    const options = { expectedGeneration: 7n, sourceMessage: { messageId: "prompt", eventId: "event" },
      historyRewind: { operationId: "original-rewind", checkOnly: false } };
    const read = () => gateway.navigateSessionBranch("task", undefined, { ...options, historyRewind: { ...options.historyRewind, checkOnly: true } });
    try {
      await gateway.connect();
      expect(snapshot?.backends.map(backend => backend.rewindCapabilityKnown)).toEqual([true, false, false]);
      await expect(gateway.navigateSessionBranch("task", { kind: "session_start" }, options)).rejects.toThrow();
      await expect(gateway.navigateSessionBranch("task", undefined, { ...options, expectedGeneration: 6n })).rejects.toThrow();
      expect(calls).toEqual([]);
      await expect(gateway.navigateSessionBranch("task", undefined, options)).rejects.toMatchObject({ code: "RESULT_UNKNOWN" });
      expect(calls).toEqual(["submitOperation", "getOperation"]);
      expect(request).toMatchObject({ operationId: "original-rewind", connectionId: "connection", mutation: {
        payload: { case: "navigateSessionBranch", value: { sessionId: "task", sourceMessageId: "prompt", sourceEventId: "event",
          rebuildFromHistory: true, summarize: false, customInstructions: "", requireLatestUser: false } },
        preconditions: [{ entity: { kind: EntityKind.SESSION, id: "task" }, expectedGeneration: 7n }] } });
      expect(request.mutation.payload.value.target).toBeUndefined();
      for (mismatch of ["operation", "connection", "task", "message", "generation", "duplicate", "native", "mode", "rejected", "pending"]) {
        await expect(read()).rejects.toMatchObject({ code: "RESULT_UNKNOWN" });
      }
      mismatch = "";
      await expect(read()).resolves.toBeUndefined();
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
