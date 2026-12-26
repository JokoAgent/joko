import { create } from "@bufbuild/protobuf";
import type { Transport } from "@connectrpc/connect";
import { AuthenticationState, BackendHealth, CapabilitySupport, EntityKind, GetOperationResponseSchema, GetSessionResponseSchema, GetSnapshotResponseSchema, ModelOutputModality, ModelSourceKind,
  OperationSchema, OperationState, SessionDerivationKind, SessionState, SnapshotSchema, SubmitOperationResponseSchema } from "@joko/contracts";
import { expect, it, vi } from "vitest";
import { createOrchestratorGateway } from "./gateway.js";
import type { PendingMessageFork } from "./model.js";

const record: PendingMessageFork = { operationId: "original-history-fork", sourceSessionId: "source", sourceGeneration: "3",
  backendId: "offline-source", targetId: "project", messageId: "message", eventId: "event", nativeEntryId: "", displayName: "History",
  historyTarget: { backendId: "paired", providerId: "studio", modelId: "m2", fastMode: false } };
const selection = { model: { providerId: "studio", modelId: "m2" }, effortId: "", fastMode: false, ultrafastMode: false };

it.each(["valid", "old-host", "provider-share", "wrong-operation-model", "wrong-child-model", "wrong-computer", "native-operation"] as const)(
  "submits an authorized history fork and checks its original destination on recovery (%s)", async mode => {
    const operation = create(OperationSchema, { operationId: record.operationId, connectionId: "connection", state: OperationState.SUCCEEDED,
      version: { revision: { value: 1n } }, mutation: { preconditions: [{ entity: { kind: EntityKind.SESSION, id: "source" }, expectedGeneration: 3n }],
        payload: { case: "forkSession", value: { sourceSessionId: "source", nativeEntryId: "", newDisplayName: "History",
          sourceMessageId: "message", sourceEventId: "event", ...(mode === "native-operation" ? {} : { historyTarget: { backendId: "paired",
            model: mode === "wrong-operation-model" ? { ...selection, model: { ...selection.model, providerId: "other" } } : selection } }) } } },
      result: { payload: { case: "session", value: { sessionId: "child", backendId: mode === "wrong-computer" ? "offline-source" : "paired",
        targetId: "project", location: { kind: { case: "serviceNode", value: {} } },
        nativeBinding: { backendId: "paired", opaqueReference: "fresh-native", runtimeGeneration: 1n },
        model: mode === "wrong-child-model" ? { ...selection, fastMode: true } : selection,
        derivationOrigin: { kind: SessionDerivationKind.FORK, sourceSessionId: "source", sourceMessageId: "message", sourceEventId: "event" } } } } });
    const submissions: unknown[] = [];
    const transport = {
      unary: vi.fn(async (method: any, _signal: unknown, _timeout: unknown, _headers: unknown, input: any) => {
        let message;
        if (method.localName === "getSnapshot") message = create(GetSnapshotResponseSchema, { snapshot: create(SnapshotSchema, {
          generation: 1n, resumeCursor: { generation: 1n }, sessions: [{ sessionId: "source", backendId: "offline-source", targetId: "project",
            state: SessionState.IDLE, nativeBinding: { runtimeGeneration: 3n }, location: { kind: { case: "serviceNode", value: {} } },
            ...(mode === "old-host" ? {} : { historyForkSourceAllowed: true }) }],
          backends: [{ backendId: "paired", displayName: "Paired computer", health: BackendHealth.HEALTHY, capabilities: { capabilities:
            ["input.text", "model.switch", "model.remote_execution"].map(name => ({ name, support: CapabilitySupport.SUPPORTED })) } }],
          providers: [{ backendId: "paired", providerId: "studio", authenticationState: AuthenticationState.NOT_REQUIRED }],
          models: [{ backendId: "paired", key: selection.model, available: true, outputModalities: [ModelOutputModality.TEXT],
            source: { kind: mode === "provider-share" ? ModelSourceKind.SHARE : ModelSourceKind.DEVICE, nodeId: "paired-node", nodeName: "Computer", displayName: "Computer", nativeAdapterKind: "pi" } }]
        }) });
        else if (method.localName === "getSession") {
          expect(mode).toBe("valid");
          expect(input).toMatchObject({ sessionId: "source", historyForkAnchor: { messageId: "message", eventId: "event", expectedGeneration: 3n } });
          message = create(GetSessionResponseSchema, {
            session: { sessionId: "source", historyForkSourceAllowed: true, nativeBinding: { runtimeGeneration: 3n } },
            historyForkAnchor: input.historyForkAnchor, historyForkSource: { backendId: "paired", model: { ...selection, effortId: "low" } }
          });
        }
        else if (method.localName === "submitOperation") { submissions.push(input); message = create(SubmitOperationResponseSchema, { operation }); }
        else if (method.localName === "getOperation") { expect(input.operationId).toBe(record.operationId); message = create(GetOperationResponseSchema, { operation }); }
        else throw new Error(`Unexpected method: ${method.localName}`);
        return { stream: false, service: method.parent, method, header: new Headers(), trailer: new Headers(), message };
      }), stream: vi.fn(async (method: any) => ({ stream: true, service: method.parent, method, header: new Headers(), trailer: new Headers(), message: idle() }))
    } as unknown as Transport;
    const gateway = createOrchestratorGateway({ id: "connection", deviceId: "device", name: "Browser", origin: "https://node.example", serverId: "server" },
      "token", {}, () => transport);
    try {
      await gateway.connect();
      const hint = (expectedGeneration: bigint) => gateway.readHistoryForkSource!({ sessionId: "source",
        eventId: "event", messageId: "message", expectedGeneration }, new AbortController().signal);
      await expect(hint(2n)).resolves.toBeUndefined();
      if (mode === "old-host") await expect(hint(3n)).resolves.toBeUndefined();
      if (mode === "valid") await expect(hint(3n)).resolves.toEqual({ ...record.historyTarget, effort: "low" });
      expect(submissions).toEqual([]);
      if (mode === "old-host" || mode === "provider-share") {
        await expect(gateway.submitMessageFork(record, () => undefined)).rejects.toThrow();
        expect(submissions).toEqual([]);
      } else if (mode === "valid") {
        await expect(gateway.submitMessageFork(record, () => undefined)).resolves.toMatchObject({ state: "succeeded", sessionId: "child" });
        expect(submissions).toMatchObject([{ operationId: record.operationId, mutation: { payload: { case: "forkSession", value: {
          sourceSessionId: "source", nativeEntryId: "", sourceMessageId: "message", sourceEventId: "event", historyTarget: { backendId: "paired", model: selection } } },
          preconditions: [{ expectedGeneration: 3n }] } }]);
        await expect(gateway.readMessageFork(record)).resolves.toMatchObject({ state: "succeeded", sessionId: "child" });
        expect(submissions).toHaveLength(1);
      } else {
        await expect(gateway.readMessageFork(record)).rejects.toMatchObject({ code: "RESULT_UNKNOWN" });
        expect(submissions).toEqual([]);
      }
    } finally { gateway.disconnect(); }
  });

async function* idle(): AsyncIterable<never> { await new Promise<never>(() => undefined); }
