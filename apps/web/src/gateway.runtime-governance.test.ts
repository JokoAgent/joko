import { create } from "@bufbuild/protobuf";
import type { Transport } from "@connectrpc/connect";
import {
  GetSnapshotResponseSchema,
  GitSafetyMode,
  ListManagedModelRuntimesResponseSchema,
  ManagedProcessPriority,
  OperationState,
  toAuxiliaryTextRef,
  SnapshotSchema,
  SubmitOperationResponseSchema
} from "@joko/contracts";
import { describe, expect, it, vi } from "vitest";

import { createOrchestratorGateway, mapSnapshot } from "./gateway.js";

describe("runtime governance gateway", () => {
  it("sends a catalog-fenced local subagent group without a model or reset flag", async () => {
    const incoming = create(SnapshotSchema, { settings: {
      auxiliaryText: { revision: { value: 0n }, runtimeRevision: "epoch:1" },
      subagentModels: [{ backendId: "claude", taskModelGroupId: "local", groupRevision: { value: 9n },
        revision: { value: 4n }, availableGroups: [{ groupId: "local", name: "Team" }] }],
      agentResource: { processPriority: ManagedProcessPriority.LOW }, collaboration: {},
      gitSafety: { mode: GitSafetyMode.ALL_PROJECTS }, modelFavorites: { revision: { value: 0n } }
    } });
    const row = mapSnapshot(incoming).settings.subagentModels[0]!;
    expect(row).toMatchObject({ model: { taskModelGroupId: "local", groupRevision: 9n }, groups: [{ id: "local", name: "Team" }] });
    const payloads: { value: { model?: unknown } }[] = [];
    const gateway = createOrchestratorGateway(
      { id: "connection-1", deviceId: "device-test", name: "Desktop", origin: "https://orchestrator.example", serverId: "server-test" },
      "secret", {}, () => operationTransport(payloads));
    await gateway.connect();
    await gateway.updateSubagentModelSettings(row.backendId, row.model, row.revision);
    expect(payloads).toMatchObject([{ case: "updateSubagentModelSettings", value: { backendId: "claude",
      taskModelGroup: { groupId: "local", expectedRevision: 9n, hasImages: false }, expectedRevision: { value: 4n }, clearDefaultModel: false } }]);
    expect(payloads[0]!.value.model).toBeUndefined();
    gateway.disconnect();
  });
  it("preserves approved auxiliary group and account revisions across settings and submissions", async () => {
    const group = { backendId: "", providerId: "", modelId: "", taskModelGroupId: "team", sourceRuntimeRevision: "epoch:1" };
    const account = { backendId: "codex", providerId: "openai", modelId: "mini", nativeAccount: true, sourceRuntimeRevision: "epoch:1" } as const;
    const encoded = [toAuxiliaryTextRef(group), toAuxiliaryTextRef(account)];
    const incoming = create(SnapshotSchema, { settings: {
      auxiliaryText: { revision: { value: 3n }, runtimeRevision: "epoch:1", models: encoded,
        options: [{ route: encoded[0]!, sourceName: "Local routes", available: true }] },
      agentResource: { processPriority: ManagedProcessPriority.LOW }, collaboration: {},
      gitSafety: { mode: GitSafetyMode.ALL_PROJECTS }, modelFavorites: { revision: { value: 0n } }
    } });
    const settings = mapSnapshot(incoming).settings.auxiliaryText;
    expect(settings.models).toEqual([group, account]);
    expect(settings.options[0]).toMatchObject({ route: group, sourceName: "Local routes" });
    const payloads: unknown[] = [];
    const gateway = createOrchestratorGateway(
      { id: "connection-1", deviceId: "device-test", name: "Desktop", origin: "https://orchestrator.example", serverId: "server-test" },
      "secret", {}, () => operationTransport(payloads));
    await gateway.connect();
    await gateway.updateAuxiliaryTextSettings(settings.models, settings.revision);
    expect(payloads).toMatchObject([{ case: "updateAuxiliaryTextSettings", value: { models: encoded, expectedRevision: { value: 3n } } }]);
    incoming.settings!.auxiliaryText!.runtimeRevision = "epoch:2";
    expect(() => mapSnapshot(incoming)).toThrow(/stale auxiliary/u);
    gateway.disconnect();
  });
  it("projects resource, collaboration, and savepoint settings without losing versions or status", () => {
    const snapshot = mapSnapshot(create(SnapshotSchema, {
      settings: {
        auxiliaryText: { revision: { value: 0n }, runtimeRevision: "fixture:0" }, agentResource: {
          maxConcurrentCommands: 4,
          maxDelegationDepth: 16,
          processPriority: ManagedProcessPriority.LOW,
          capToolchainThreads: true,
          customized: true,
          version: { revision: { value: 7n } }
        },
        collaboration: {
          workerSoftLimit: 3,
          workerHardLimit: 6,
          workerIdleReleaseMinutes: 15,
          defaultWorkerPermissionMode: "auto",
          version: { revision: { value: 8n } }
        },
        gitSafety: {
          mode: GitSafetyMode.ALL_PROJECTS,
          pendingTurns: 1,
          trackedSessions: 2,
          trackedRepositories: 1,
          cleanupAvailable: false,
          customized: true,
          version: { revision: { value: 9n } }
        },
        modelFavorites: { revision: { value: 0n } }
      }
    }));

    expect(snapshot.settings.agentResource).toEqual({
      maxConcurrentCommands: 4,
      maxDelegationDepth: 16,
      processPriority: "low",
      capToolchainThreads: true,
      customized: true,
      revision: 7n
    });
    expect(snapshot.settings.collaboration).toMatchObject({
      workerSoftLimit: 3,
      workerHardLimit: 6,
      workerIdleReleaseMinutes: 15,
      defaultWorkerPermissionMode: "auto",
      revision: 8n
    });
    expect(snapshot.settings.gitSafety).toMatchObject({
      mode: "all-projects",
      pendingTurns: 1,
      trackedSessions: 2,
      trackedRepositories: 1,
      cleanupAvailable: false,
      revision: 9n
    });
  });

  it("submits every governance mutation with typed patch presence", async () => {
    const payloads: any[] = [];
    const gateway = createOrchestratorGateway(
      { id: "connection-1", deviceId: "device-test", name: "Desktop", origin: "https://orchestrator.example" , serverId: "server-test" },
      "secret",
      {},
      () => operationTransport(payloads)
    );
    await gateway.connect();

    await gateway.updateAgentResourceSettings({
      maxConcurrentCommands: 2,
      maxDelegationDepth: 0,
      processPriority: "lowest",
      capToolchainThreads: true
    });
    await gateway.updateAgentResourceSettings({ resetAll: true });
    await gateway.updateCollaborationSettings({
      workerSoftLimit: 4,
      workerHardLimit: 9,
      workerIdleReleaseMinutes: 20,
      defaultWorkerPermissionMode: "bypassPermissions"
    });
    await gateway.updateCollaborationSettings({
      defaultWorkerPermissionMode: null
    });
    await gateway.updateGitSafetySettings({ mode: "all-projects" });
    await gateway.cleanupGitSafetySavepoints();

    expect(payloads).toEqual([
      expect.objectContaining({
        case: "updateAgentResourceSettings",
        value: expect.objectContaining({ patch: expect.objectContaining({
          maxConcurrentCommands: 2,
          maxDelegationDepth: 0,
          processPriority: ManagedProcessPriority.LOWEST,
          capToolchainThreads: true,
          resetAll: false
        }) })
      }),
      expect.objectContaining({
        case: "updateAgentResourceSettings",
        value: expect.objectContaining({ patch: expect.objectContaining({ resetAll: true }) })
      }),
      expect.objectContaining({
        case: "updateCollaborationSettings",
        value: expect.objectContaining({ patch: expect.objectContaining({
          workerSoftLimit: 4,
          workerHardLimit: 9,
          workerIdleReleaseMinutes: 20,
          defaultWorkerPermissionMode: "bypassPermissions",
          resetAll: false
        }) })
      }),
      expect.objectContaining({
        case: "updateCollaborationSettings",
        value: expect.objectContaining({ patch: expect.objectContaining({
          defaultWorkerPermissionMode: "",
          resetAll: false
        }) })
      }),
      expect.objectContaining({
        case: "updateGitSafetySettings",
        value: expect.objectContaining({ patch: expect.objectContaining({ mode: GitSafetyMode.ALL_PROJECTS, resetAll: false }) })
      }),
      expect.objectContaining({ case: "cleanupGitSafetySavepoints" })
    ]);
    gateway.disconnect();
  });
});

function operationTransport(payloads: any[]): Transport {
  return {
    unary: vi.fn(async (method: any, _signal: unknown, _timeout: unknown, _headers: unknown, input: any) => {
      if (method.localName === "getSnapshot") {
        return response(method, create(GetSnapshotResponseSchema, {
          snapshot: create(SnapshotSchema, {
            generation: 1n,
            resumeCursor: { generation: 1n, sequence: 0n }
          })
        }));
      }
      if (method.localName === "listManagedModelRuntimes") {
        return response(method, create(ListManagedModelRuntimesResponseSchema, {}));
      }
      if (method.localName === "submitOperation") {
        payloads.push(input.mutation.payload);
        return response(method, create(SubmitOperationResponseSchema, {
          operation: {
            operationId: input.operationId,
            connectionId: input.connectionId,
            state: OperationState.SUCCEEDED,
            result: { payload: { case: "settings", value: {} } }
          }
        }));
      }
      throw new Error(`Unexpected method: ${method.localName}`);
    }),
    stream: vi.fn(async (method: any) => response(method, idleStream(), true))
  } as unknown as Transport;
}

function response(method: any, message: unknown, stream = false): any {
  return { stream, service: method.parent, method, header: new Headers(), trailer: new Headers(), message };
}

async function* idleStream(): AsyncIterable<never> {
  await new Promise<never>(() => undefined);
}
