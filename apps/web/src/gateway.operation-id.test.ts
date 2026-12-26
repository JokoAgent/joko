import { create } from "@bufbuild/protobuf";
import { Code, ConnectError, type Transport } from "@connectrpc/connect";
import {
  EntityKind,
  GetSnapshotResponseSchema,
  GitSafetyMode,
  ListManagedModelRuntimesResponseSchema,
  OperationState,
  PrepareTargetWorkspaceResponseSchema,
  SnapshotSchema,
  SubmitOperationResponseSchema
} from "@joko/contracts";
import { describe, expect, it, vi } from "vitest";
import { createOrchestratorGateway, mapSnapshot } from "./gateway.js";
import type { NewSessionDraft } from "./model.js";

const DRAFT: NewSessionDraft = {
  targetId: "target-1",
  name: "New task",
  nativeStart: { kind: "fresh" },
  providerId: "",
  modelId: "",
  fastMode: false,
  permissionMode: "ask",
  planMode: false
};

describe("operation ID lifecycle", () => {
  it("maps language tools off by default and preserves an explicit owner opt-in", () => {
    expect(mapSnapshot(create(SnapshotSchema, {})).settings.languageTools).toEqual({ enabled: false });
    expect(mapSnapshot(create(SnapshotSchema, {
      settings: { auxiliaryText: { revision: { value: 0n }, runtimeRevision: "fixture:0" }, modelFavorites: { revision: { value: 0n } }, agentResource: {}, collaboration: {}, gitSafety: { mode: GitSafetyMode.EXISTING_GIT }, languageTools: { enabled: true } }
    })).settings.languageTools).toEqual({ enabled: true });
  });

  it("maps navigation placement independently from immutable runtime identity", () => {
    const snapshot = mapSnapshot(create(SnapshotSchema, {
      sessions: [{
        sessionId: "session-1",
        backendId: "backend-1",
        targetId: "runtime-target",
        projectId: "navigation-project",
        displayName: "Movable task",
        location: { kind: { case: "sshHost", value: {
          hostTargetId: "runtime-target", hostId: "host-1", workspaceRootDisplay: "/srv/work"
        } } }
      }]
    }));
    expect(snapshot.sessions[0]).toMatchObject({
      id: "session-1",
      targetId: "runtime-target",
      projectId: "navigation-project",
      remoteWorkspace: {
        kind: "ssh",
        hostTargetId: "runtime-target",
        hostId: "host-1",
        workspaceRoot: "/srv/work"
      }
    });
  });

  it("sends the personalization snapshot only for a fresh native task", async () => {
    const createMutations: any[] = [];
    const createPreconditions: any[] = [];
    const gateway = createOrchestratorGateway(
      { id: "connection-1", deviceId: "device-test", name: "Desktop", origin: "https://orchestrator.example" , serverId: "server-test" },
      "secret",
      {},
      () => operationTransport(async (method, input) => {
        createMutations.push(input.mutation.payload.value);
        createPreconditions.push(input.mutation.preconditions);
        return successfulSessionResponse(method, input, `session-${createMutations.length}`);
      })
    );
    await gateway.connect();

    await gateway.createSession({ ...DRAFT, appendSystemPrompt: "Prefer concise replies." });
    await gateway.createSession({
      ...DRAFT,
      nativeStart: { kind: "attach", reference: "native-existing" },
      appendSystemPrompt: "Must be ignored when attaching."
    });
    await gateway.createSession({
      ...DRAFT,
      nativeStart: { kind: "attach", reference: "native-import" },
      catalogImport: { projectId: "project-target", archived: true, createdAt: 120_000, modifiedAt: 123_456, snapshotToken: "snapshot-token" }
    });

    expect(createMutations[0]?.appendSystemPrompt).toBe("Prefer concise replies.");
    expect(createMutations[1]?.appendSystemPrompt).toBeUndefined();
    expect(createMutations[2]?.catalogImport).toMatchObject({
      projectId: "project-target",
      archived: true,
      createdAt: { seconds: 120n, nanos: 0 },
      modifiedAt: { seconds: 123n, nanos: 456_000_000 },
      snapshotToken: "snapshot-token"
    });
    expect(createPreconditions[0]).toMatchObject([{
      entity: { kind: EntityKind.TARGET, id: "target-1" },
      expectedRevision: { value: 1n }
    }]);
    gateway.disconnect();
  });

  it("reuses one operation ID and rejects untyped create results instead of guessing existing entities", async () => {
    const operationIds: string[] = [];
    let submissions = 0;
    const gateway = createOrchestratorGateway(
      { id: "connection-1", deviceId: "device-test", name: "Desktop", origin: "https://orchestrator.example" , serverId: "server-test" },
      "secret",
      {},
      () => operationTransport(async (method, input) => {
        operationIds.push(input.operationId);
        submissions += 1;
        if (submissions === 1) {
          throw new ConnectError("response was lost", Code.Unavailable);
        }
        return response(method, create(SubmitOperationResponseSchema, {
          operation: {
            operationId: input.operationId,
            connectionId: input.connectionId,
            state: OperationState.SUCCEEDED,
            result: { payload: { case: "acknowledgement", value: { accepted: true } } }
          }
        }));
      }, [{
        sessionId: "session-existing",
        backendId: "pi",
        targetId: "target-1",
        displayName: "Existing task",
        location: { kind: { case: "serviceNode", value: {} } }
      }])
    );
    await gateway.connect();

    await expect(gateway.createSession(DRAFT)).rejects.toThrow("without a typed task result");
    await expect(gateway.createTarget({
      backendId: "pi",
      name: "Local workspace",
      workspaceKind: "userProject",
      serverPath: "D:\\existing",
      createIfMissing: false
    })).rejects.toThrow("without a typed project result");
    expect(operationIds).toHaveLength(3);
    expect(operationIds[1]).toBe(operationIds[0]);
    expect(operationIds[2]).not.toBe(operationIds[1]);
    gateway.disconnect();
  });

  it("does not replay a viewed acknowledgement after an exact cursor conflict", async () => {
    const operationIds: string[] = [];
    const conflict = new ConnectError("The attention projection changed.", Code.Aborted);
    const gateway = createOrchestratorGateway(
      { id: "connection-1", deviceId: "device-test", name: "Desktop", origin: "https://orchestrator.example", serverId: "server-test" },
      "secret",
      {},
      () => operationTransport(async (_method, input) => {
        operationIds.push(input.operationId);
        throw conflict;
      })
    );
    await gateway.connect();
    try {
      await expect(gateway.acknowledgeSessionAttention("session-1", {
        opaqueToken: "viewed-159", sequence: 159n, generation: 2n
      })).rejects.toBe(conflict);
      expect(operationIds).toHaveLength(1);
    } finally {
      gateway.disconnect();
    }
  });

  it("refreshes a committed managed Target past a stale in-flight snapshot before creating its task", async () => {
    let snapshotReads = 0;
    const createdTarget = { ...targetDescriptor(false), targetId: "target-created", workspaceId: "workspace-created" };
    const gateway = createOrchestratorGateway(
      { id: "connection-1", deviceId: "device-test", name: "Desktop", origin: "https://orchestrator.example", serverId: "server-test" },
      "secret",
      {},
      () => operationTransport(async (method, input) => input.mutation.payload.case === "createTarget"
        ? response(method, create(SubmitOperationResponseSchema, {
          operation: {
            operationId: input.operationId,
            connectionId: input.connectionId,
            state: OperationState.SUCCEEDED,
            result: { payload: { case: "target", value: { targetId: createdTarget.targetId } } }
          }
        }))
        : successfulSessionResponse(method, input, "session-created"), [],
      () => ++snapshotReads < 3 ? [targetDescriptor(false)] : [targetDescriptor(false), createdTarget])
    );
    await gateway.connect();

    const targetId = await gateway.createTarget({
      backendId: "pi", name: "Managed dialogue", workspaceKind: "managedDialogue",
      serverPath: "", createIfMissing: true
    });
    expect(targetId).toBe("target-created");
    expect(snapshotReads).toBeGreaterThanOrEqual(3);
    await expect(gateway.createSession({ ...DRAFT, targetId })).resolves.toMatchObject({ sessionId: "session-created" });
    gateway.disconnect();
  });

  it("mints a fresh operation ID for a new user attempt after a confirmed failure", async () => {
    const operationIds: string[] = [];
    let submissions = 0;
    const gateway = createOrchestratorGateway(
      { id: "connection-1", deviceId: "device-test", name: "Desktop", origin: "https://orchestrator.example" , serverId: "server-test" },
      "secret",
      {},
      () => operationTransport(async (method, input) => {
        operationIds.push(input.operationId);
        submissions += 1;
        if (submissions === 1) {
          return response(method, create(SubmitOperationResponseSchema, {
            operation: {
              operationId: input.operationId,
              connectionId: input.connectionId,
              state: OperationState.FAILED,
              error: {
                code: "PI_PROCESS_IDENTITY_UNAVAILABLE",
                message: "Pi startup failed."
              }
            }
          }));
        }
        return successfulSessionResponse(method, input, "session-after-user-retry");
      })
    );
    await gateway.connect();

    await expect(gateway.createSession(DRAFT)).rejects.toThrow("Pi startup failed.");
    await expect(gateway.createSession(DRAFT)).resolves.toEqual({ sessionId: "session-after-user-retry", generation: 7n });
    expect(operationIds).toHaveLength(2);
    expect(operationIds[1]).not.toBe(operationIds[0]);
    gateway.disconnect();
  });

  it("submits background cancellation with both ownership keys and waits for confirmation", async () => {
    const payloads: any[] = [];
    const gateway = createOrchestratorGateway(
      { id: "connection-1", deviceId: "device-test", name: "Desktop", origin: "https://orchestrator.example" , serverId: "server-test" },
      "secret",
      {},
      () => operationTransport(async (method, input) => {
        payloads.push(input.mutation.payload);
        return response(method, create(SubmitOperationResponseSchema, {
          operation: {
            operationId: input.operationId,
            connectionId: input.connectionId,
            state: OperationState.SUCCEEDED,
            result: { payload: { case: "acknowledgement", value: { accepted: true } } }
          }
        }));
      })
    );
    await gateway.connect();

    await gateway.cancelBackgroundTask("session-background", "task-owned");

    expect(payloads).toHaveLength(1);
    expect(payloads[0]).toMatchObject({
      case: "cancelBackgroundTask",
      value: { sessionId: "session-background", backgroundTaskId: "task-owned" }
    });
    gateway.disconnect();
  });

  it("submits the language tool opt-in as a typed owner setting", async () => {
    const payloads: any[] = [];
    const gateway = createOrchestratorGateway(
      { id: "connection-1", deviceId: "device-test", name: "Desktop", origin: "https://orchestrator.example" , serverId: "server-test" },
      "secret",
      {},
      () => operationTransport(async (method, input) => {
        payloads.push(input.mutation.payload);
        return response(method, create(SubmitOperationResponseSchema, {
          operation: {
            operationId: input.operationId,
            connectionId: input.connectionId,
            state: OperationState.SUCCEEDED,
            result: { payload: { case: "settings", value: { languageTools: { enabled: true } } } }
          }
        }));
      })
    );
    await gateway.connect();

    await gateway.updateLanguageToolSettings(true);

    expect(payloads).toEqual([expect.objectContaining({
      case: "updateLanguageToolSettings",
      value: expect.objectContaining({ patch: expect.objectContaining({ enabled: true }) })
    })]);
    gateway.disconnect();
  });

  it("keeps default-model set/reset and smart routing as three unambiguous typed mutations", async () => {
    const payloads: any[] = [];
    const gateway = createOrchestratorGateway(
      { id: "connection-1", deviceId: "device-test", name: "Desktop", origin: "https://orchestrator.example", serverId: "server-test" },
      "secret",
      {},
      () => operationTransport(async (method, input) => {
        payloads.push(input.mutation.payload);
        return response(method, create(SubmitOperationResponseSchema, {
          operation: {
            operationId: input.operationId,
            connectionId: input.connectionId,
            state: OperationState.SUCCEEDED,
            result: { payload: { case: "settings", value: {} } }
          }
        }));
      })
    );
    await gateway.connect();

    await gateway.updateSubagentModelSettings("codex", { providerId: "openai", modelId: "gpt-test" }, 2n);
    await gateway.updateSubagentModelSettings("codex", undefined, 3n);
    await gateway.updateSubagentSmartRouting("codex", false, 4n);

    expect(payloads).toHaveLength(3);
    expect(payloads[0]).toMatchObject({
      case: "updateSubagentModelSettings",
      value: {
        backendId: "codex",
        model: { providerId: "openai", modelId: "gpt-test" },
        clearDefaultModel: false,
        expectedRevision: { value: 2n }
      }
    });
    expect(payloads[0].value.smartRoutingEnabled).toBeUndefined();
    expect(payloads[1]).toMatchObject({
      case: "updateSubagentModelSettings",
      value: { backendId: "codex", clearDefaultModel: true, expectedRevision: { value: 3n } }
    });
    expect(payloads[1].value.model).toBeUndefined();
    expect(payloads[1].value.smartRoutingEnabled).toBeUndefined();
    expect(payloads[2]).toMatchObject({
      case: "updateSubagentModelSettings",
      value: {
        backendId: "codex",
        clearDefaultModel: false,
        smartRoutingEnabled: false,
        expectedRevision: { value: 4n }
      }
    });
    expect(payloads[2].value.model).toBeUndefined();
    gateway.disconnect();
  });

  it("maps model favorites and submits one exact favorite change per operation", async () => {
    const mapped = mapSnapshot(create(SnapshotSchema, {
      settings: {
        auxiliaryText: { revision: { value: 0n }, runtimeRevision: "fixture:0" },
        modelFavorites: {
          seeded: true,
          revision: { value: 7n },
          modelGroups: { ids: ["reviews"] },
          favorites: [{
            favoriteId: "favorite-a",
            backendId: "backend-a",
            selection: {
              model: { providerId: "provider-a", modelId: "model-a" },
              effortId: "high",
              fastMode: true
            }
          }]
        },
        agentResource: {}, collaboration: {}, gitSafety: { mode: GitSafetyMode.EXISTING_GIT }
      }
    }));
    expect(mapped.settings.modelFavorites).toEqual({
      modelGroupIds: ["reviews"],
      favorites: [{
        uid: "favorite-a", backendId: "backend-a", providerId: "provider-a", modelId: "model-a",
        effort: "high", fast: true
      }],
      seeded: true,
      revision: 7n
    });

    const payloads: any[] = [];
    const gateway = createOrchestratorGateway(
      { id: "connection-1", deviceId: "device-test", name: "Desktop", origin: "https://orchestrator.example", serverId: "server-test" },
      "secret",
      {},
      () => operationTransport(async (method, input) => {
        payloads.push(input.mutation.payload);
        return response(method, create(SubmitOperationResponseSchema, {
          operation: {
            operationId: input.operationId,
            connectionId: input.connectionId,
            state: OperationState.SUCCEEDED,
            result: { payload: { case: "settings", value: {} } }
          }
        }));
      })
    );
    await gateway.connect();
    const item = mapped.settings.modelFavorites.favorites[0]!;
    await gateway.updateModelFavorites({ kind: "add", item }, 7n);
    await gateway.updateModelFavorites({ kind: "replace", item: { ...item, effort: "low", fast: undefined } }, 8n);
    await gateway.updateModelFavorites({ kind: "remove", favoriteId: item.uid }, 9n);
    await gateway.updateModelFavorites({ kind: "modelGroup", groupId: "reviews", groupRevision: 15n, saved: false }, 10n);

    expect(payloads).toMatchObject([
      { case: "updateModelFavorites", value: { expectedRevision: { value: 7n }, change: { case: "add", value: {
        favoriteId: "favorite-a", backendId: "backend-a",
        selection: { model: { providerId: "provider-a", modelId: "model-a" }, effortId: "high", fastMode: true }
      } } } },
      { case: "updateModelFavorites", value: { expectedRevision: { value: 8n }, change: { case: "replace", value: {
        favoriteId: "favorite-a", selection: { effortId: "low", fastMode: false }
      } } } },
      { case: "updateModelFavorites", value: { expectedRevision: { value: 9n }, change: {
        case: "removeFavoriteId", value: "favorite-a"
      } } },
      { case: "updateModelFavorites", value: { expectedRevision: { value: 10n }, change: {
        case: "modelGroup", value: { groupId: "reviews", expectedGroupRevision: { value: 15n }, saved: false }
      } } }
    ]);
    gateway.disconnect();
  });

  it("maps smart-routing desired, pending, applied, and generation state without backend inference", () => {
    const snapshot = mapSnapshot(create(SnapshotSchema, {
      settings: {
        auxiliaryText: { revision: { value: 0n }, runtimeRevision: "fixture:0" },
        modelFavorites: { revision: { value: 0n } },
        agentResource: {}, collaboration: {}, gitSafety: { mode: GitSafetyMode.EXISTING_GIT },
        subagentModels: [{
          backendId: "codex",
          defaultModelSupported: false,
          smartRoutingSupported: true,
          smartRoutingEnabled: true,
          smartRoutingAvailable: true,
          smartRoutingApplied: true,
          smartRoutingRestartPending: true,
          runtimeGeneration: 9n,
          runtimeRevision: "catalog-nine",
          revision: { value: 5n }
        }]
      }
    }));
    expect(snapshot.settings.subagentModels).toEqual([{
      backendId: "codex",
      defaultModelSupported: false,
      available: false,
      unavailableReason: "",
      smartRoutingSupported: true,
      smartRoutingEnabled: true,
      smartRoutingAvailable: true,
      smartRoutingUnavailableReason: "",
      smartRoutingApplied: true,
      smartRoutingRestartPending: true,
      runtimeGeneration: 9n,
      runtimeRevision: "catalog-nine",
      revision: 5n
    }]);
  });

  it("submits automatic and Provider-scoped model catalog refresh intent", async () => {
    const payloads: any[] = [];
    const gateway = createOrchestratorGateway(
      { id: "connection-1", deviceId: "device-test", name: "Desktop", origin: "https://orchestrator.example" , serverId: "server-test" },
      "secret",
      {},
      () => operationTransport(async (method, input) => {
        payloads.push(input.mutation.payload);
        return response(method, create(SubmitOperationResponseSchema, {
          operation: {
            operationId: input.operationId,
            connectionId: input.connectionId,
            state: OperationState.SUCCEEDED,
            result: { payload: { case: "acknowledgement", value: { accepted: true } } }
          }
        }));
      })
    );
    await gateway.connect();

    await gateway.refreshProviderModels("backend-one", undefined, true);
    await gateway.refreshProviderModels("backend-one", "provider-one", false);

    expect(payloads).toEqual([
      expect.objectContaining({
        case: "refreshProviderModels",
        value: expect.objectContaining({ backendId: "backend-one", providerId: "", automatic: true })
      }),
      expect.objectContaining({
        case: "refreshProviderModels",
        value: expect.objectContaining({ backendId: "backend-one", providerId: "provider-one", automatic: false })
      })
    ]);
    gateway.disconnect();
  });

  it("preserves project placement presence in typed task moves", async () => {
    const payloads: any[] = [];
    const gateway = createOrchestratorGateway(
      { id: "connection-1", deviceId: "device-test", name: "Desktop", origin: "https://orchestrator.example" , serverId: "server-test" },
      "secret",
      {},
      () => operationTransport(async (method, input) => {
        payloads.push(input.mutation.payload);
        return response(method, create(SubmitOperationResponseSchema, {
          operation: {
            operationId: input.operationId,
            connectionId: input.connectionId,
            state: OperationState.SUCCEEDED,
            result: { payload: { case: "session", value: { sessionId: "session-1" } } }
          }
        }));
      })
    );
    await gateway.connect();

    await gateway.moveSessionProject("session-1", "target-2");
    await gateway.moveSessionProject("session-1");
    await gateway.moveSessionProject("session-1", "target-3", {
      archived: true,
      modifiedAt: 123_456,
      snapshotToken: "snapshot-token"
    });

    expect(payloads).toHaveLength(3);
    expect(payloads[0]).toMatchObject({
      case: "moveSessionProject",
      value: { sessionId: "session-1", projectId: "target-2" }
    });
    expect(payloads[1]).toMatchObject({
      case: "moveSessionProject",
      value: { sessionId: "session-1" }
    });
    expect(Object.prototype.hasOwnProperty.call(payloads[1].value, "projectId")).toBe(false);
    expect(payloads[2]).toMatchObject({
      case: "moveSessionProject",
      value: {
        sessionId: "session-1",
        projectId: "target-3",
        catalogImport: {
          archived: true,
          modifiedAt: { seconds: 123n, nanos: 456_000_000 },
          snapshotToken: "snapshot-token"
        }
      }
    });
    gateway.disconnect();
  });

  it("returns the exact Target from the authoritative snapshot after an archive mutation", async () => {
    let targets: any[] = [targetDescriptor(true)];
    const payloads: any[] = [];
    const gateway = createOrchestratorGateway(
      { id: "connection-1", deviceId: "device-test", name: "Desktop", origin: "https://orchestrator.example", serverId: "server-test" },
      "secret",
      {},
      () => operationTransport(async (method, input) => {
        payloads.push(input.mutation.payload);
        targets = [targetDescriptor(false, 2n)];
        return response(method, create(SubmitOperationResponseSchema, {
          operation: {
            operationId: input.operationId,
            connectionId: input.connectionId,
            state: OperationState.SUCCEEDED
          }
        }));
      }, [], () => targets)
    );
    await gateway.connect();

    await expect(gateway.archiveTarget("target-1", false)).resolves.toMatchObject({
      id: "target-1",
      archived: false,
      revision: 2n
    });
    expect(payloads).toEqual([expect.objectContaining({
      case: "archiveTarget",
      value: expect.objectContaining({ targetId: "target-1", archived: false })
    })]);
    gateway.disconnect();
  });
});

function operationTransport(
  submit: (method: any, input: any) => Promise<any>,
  sessions: any[] = [],
  targets: readonly any[] | (() => readonly any[]) = [targetDescriptor(false)]
): Transport {
  return {
    unary: vi.fn(async (method: any, _signal: unknown, _timeout: unknown, _headers: unknown, input: any) => {
      if (method.localName === "getSnapshot") {
        return response(method, create(GetSnapshotResponseSchema, {
          snapshot: create(SnapshotSchema, {
            generation: 1n,
            resumeCursor: { generation: 1n, sequence: 0n },
            targets: typeof targets === "function" ? [...targets()] : [...targets],
            sessions
          })
        }));
      }
      if (method.localName === "listManagedModelRuntimes") {
        return response(method, create(ListManagedModelRuntimesResponseSchema, {}));
      }
      if (method.localName === "prepareTargetWorkspace") {
        return response(method, create(PrepareTargetWorkspaceResponseSchema, {
          workspace: {
            workspaceId: "workspace-1",
            targetId: input.targetId,
            displayName: "Local workspace",
            serverPathDisplay: "D:\\workspace",
            location: { kind: { case: "serviceNode", value: {} } },
            version: { revision: input.expectedTargetRevision }
          }
        }));
      }
      if (method.localName === "submitOperation") return submit(method, input);
      throw new Error(`Unexpected method: ${method.localName}`);
    }),
    stream: vi.fn(async (method: any) => response(method, idleStream(), true))
  } as unknown as Transport;
}

function targetDescriptor(archived: boolean, revision = 1n): any {
  return {
    targetId: "target-1",
    backendId: "pi",
    displayName: "Local workspace",
    workspaceId: "workspace-1",
    archived,
    location: { kind: { case: "serviceNode", value: {} } },
    version: { revision: { value: revision } }
  };
}

function successfulSessionResponse(method: any, input: any, sessionId: string): any {
  return response(method, create(SubmitOperationResponseSchema, {
    operation: {
      operationId: input.operationId,
      connectionId: input.connectionId,
      state: OperationState.SUCCEEDED,
      result: {
        payload: {
          case: "session",
          value: {
            sessionId,
            backendId: "pi",
            targetId: "target-1",
            displayName: "New task",
            location: { kind: { case: "serviceNode", value: {} } },
            nativeBinding: { runtimeGeneration: 7n }
          }
        }
      }
    }
  }));
}

function response(method: any, message: unknown, stream = false): any {
  return { stream, service: method.parent, method, header: new Headers(), trailer: new Headers(), message };
}

async function* idleStream(): AsyncIterable<never> {
  await new Promise<never>(() => undefined);
}
