import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create } from "@bufbuild/protobuf";
import * as contract from "@joko/contracts";
import { createInProcessDevicePeerHarness, NodeDevicePeerAgentExecutor } from "@joko/device-peer";
import { OperationalStore } from "@joko/store";
import { expect, it, vi } from "vitest";
import { listCollaborationExecutionTargets, withCollaborationWorkerCatalog } from "./collaboration-peer-catalog.js";
import type { ConnectionManager } from "./connection-manager.js";
import { DevicePeerOwner } from "./device-peer-owner.js";
import { createHostedAgentPeerPort } from "./hosted-agent-peer-port.js";
import { HostedAgentRuntime } from "./hosted-agent-runtime.js";

it("reads the executing node's trusted project and permitted native models over the selected Device route", async () => {
  const root = await mkdtemp(join(tmpdir(), "joko-worker-catalog-"));
  const leadStore = new OperationalStore(join(root, "lead.sqlite")), executionStore = new OperationalStore(join(root, "worker.sqlite"));
  const pair = (deviceId: string) => leadStore.createConnection({ id: deviceId + "-connection", deviceId, name: deviceId, authKeyDigest: deviceId + "-digest",
    device: { defaultName: deviceId, kind: "service", platform: process.platform } });
  const controller = pair("controller"), agent = pair("worker-node");
  leadStore.setDeviceRemoteControlEnabled(agent.deviceId, true);
  const models = ["allowed", "withheld", "image-only", "audio-only"].map(modelId => ({ providerId: "provider", modelId, displayName: modelId,
    ...(modelId === "image-only" && { outputModalities: ["image"] as const }),
    ...(modelId === "audio-only" && { declaredOutputModalities: ["audio"] as const }),
    api: "openai-completions", contextWindow: 2048, maxOutputTokens: 512, supportsImages: false, thinkingLevels: ["low"],
    supportsFastMode: false, supportsUltrafastMode: true,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }));
  executionStore.upsertBackend({ id: "native", adapterKind: "native", instanceGeneration: 3, displayName: "Native", version: "1",
    health: "healthy", installationState: "installed", authenticationState: "authenticated", capabilities: new Map(), models, tools: [], diagnostics: [] });
  for (const trusted of [true, false]) executionStore.upsertTarget({ id: trusted ? "trusted" : "private", backendId: "native",
    displayName: trusted ? "Project" : "Private", workspaceRoot: root, managed: true, trusted });
  const openNative = vi.fn(() => { throw new Error("Observation must not open a native Session."); });
  const runtime = new HostedAgentRuntime({ store: executionStore, nodeId: "independent-service", root, artifactCapacityBytes: 1024,
    connections: {} as ConnectionManager, factories: [{ backendId: "native", providerIds: () => ["provider"], models: () => models, create: openNative }] });
  const port = withCollaborationWorkerCatalog(createHostedAgentPeerPort(runtime, "original-lead-service"), "independent-service", runtime.settings);
  const executor = new NodeDevicePeerAgentExecutor({ recentDirectoriesPath: join(root, "recent.json"), nativeAgents: port });
  const peers = new DevicePeerOwner({ store: leadStore });
  const harness = createInProcessDevicePeerHarness({ targetDeviceId: agent.deviceId, capabilities: ["files", "process", "native_agents", "collaboration_workers"],
    agent: { async handle(frame, signal) {
      let value: contract.DevicePeerAgentResult["payload"] | undefined;
      await executor.execute(frame.payload as contract.DevicePeerCommand, signal, async result => {
        if (result.phase === contract.DevicePeerResponsePhase.COMPLETED) value = result.payload;
      });
      return { outcome: "completed", value };
    }, retire: () => executor.retire() } });
  peers.registerRoute(agent, harness.transport);
  const read = (device?: contract.DevicePeerRouteIdentity) => listCollaborationExecutionTargets(peers, controller,
    create(contract.ListCollaborationExecutionTargetsRequestSchema, { goalId: "goal", callerLeadSessionId: "lead", device }),
    new AbortController().signal, () => {});
  try {
    const listed = await read();
    expect(listed.devices.map(item => item.route?.targetDeviceId)).toEqual([agent.deviceId]);
    const route = listed.devices[0]!.route!;
    await expect(read(route)).rejects.toThrow();
    let settings = runtime.settings.update({ kind: "remote_control", enabled: true }, 0n);
    settings = runtime.settings.update({ kind: "provider", backendId: "native", providerId: "provider", enabled: true }, settings.revision);
    runtime.settings.update({ kind: "model_access", backendId: "native", providerId: "provider", modelIds: ["allowed", "image-only", "audio-only"] }, settings.revision);
    const { catalog, supportsWorkerDirectory } = await read(route);
    expect(supportsWorkerDirectory).toBe(false);
    expect(catalog?.supportsWorkerDirectory).toBe(false);
    expect(catalog).toMatchObject({ serverId: "independent-service", targets: [{ targetId: "trusted", backendGeneration: 3n,
      permissionModes: [], models: [{ providerId: "provider", modelId: "allowed", effortIds: [], supportsFastMode: false, supportsUltrafastMode: false }] }] });
    const native = executionStore.getBackend("native").descriptor;
    executionStore.upsertBackend({ ...native, capabilities: new Map([
      ["model.effort", { key: "model.effort", supported: true }],
      ["model.fast_mode", { key: "model.fast_mode", supported: true }],
      ["permission.modes", { key: "permission.modes", supported: true, options: ["ask", "auto", "acceptEdits"] }]
    ]) });
    expect((await read(route)).catalog?.targets).toMatchObject([{ permissionModes: [contract.PermissionMode.ASK, contract.PermissionMode.AUTO],
      models: [{ modelId: "allowed", effortIds: ["low"], supportsFastMode: false, supportsUltrafastMode: true }] }]);
    expect(JSON.stringify(catalog, (_key, value) => typeof value === "bigint" ? String(value) : value)).not.toContain(root);
    leadStore.setDeviceControlRelation({ controllerDeviceId: controller.deviceId, targetDeviceId: agent.deviceId, inboundAllowed: false });
    await expect(read(route)).rejects.toThrow();
    expect((await read()).devices).toEqual([]);
    expect(openNative).not.toHaveBeenCalled();
  } finally { peers.shutdown(); await executor.retire(); await runtime.close(); leadStore.close(); executionStore.close(); await rm(root, { recursive: true, force: true }); }
});
