import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create } from "@bufbuild/protobuf";
import * as contract from "@joko/contracts";
import { createInProcessDevicePeerHarness, NodeDevicePeerAgentExecutor } from "@joko/device-peer";
import { OperationalStore } from "@joko/store";
import { expect, it, vi } from "vitest";
import { listCollaborationExecutionTargets, withCollaborationWorkerCatalog } from "./collaboration-peer-catalog.js";
import { prepareWorkerRuntimeWorkspace, reviewPairedWorkerDirectory } from "./collaboration-worker-workspace.js";
import type { ConnectionManager } from "./connection-manager.js";
import { DevicePeerOwner } from "./device-peer-owner.js";
import { createHostedAgentPeerPort } from "./hosted-agent-peer-port.js";
import { HostedAgentRuntime } from "./hosted-agent-runtime.js";
import { PairedWorkerExecution } from "./paired-worker-execution.js";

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
  const project = join(root, "trusted"), folder = join(project, "review");
  await mkdir(folder, { recursive: true });
  for (const trusted of [true, false]) executionStore.upsertTarget({ id: trusted ? "trusted" : "private", backendId: "native",
    displayName: trusted ? "Project" : "Private", workspaceRoot: trusted ? project : root, managed: true, trusted });
  const openNative = vi.fn(() => { throw new Error("Observation must not open a native Session."); });
  const runtime = new HostedAgentRuntime({ store: executionStore, nodeId: "independent-service", root, artifactCapacityBytes: 1024,
    connections: {} as ConnectionManager, factories: [{ backendId: "native", providerIds: () => ["provider"], models: () => models, create: openNative }] });
  let directoriesEnabled = false;
  const owner = new PairedWorkerExecution("independent-service", runtime.settings, { supportsLocalWorkerWorkspace: () => directoriesEnabled,
    createServiceSession: openNative, enqueueServiceInput: openNative, closeIfActive: openNative, assertSessionLifecycleIdle: openNative });
  const port = withCollaborationWorkerCatalog(createHostedAgentPeerPort(runtime, "original-lead-service"), "independent-service", runtime.settings,
    { owner, controllerServerId: "original-lead-service" });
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
  const read = (device?: contract.DevicePeerRouteIdentity, directory?: contract.PreviewPairedWorkerDirectory) => listCollaborationExecutionTargets(peers, controller,
    create(contract.ListCollaborationExecutionTargetsRequestSchema, { goalId: "goal", callerLeadSessionId: "lead", device, directory }),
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
    const selection = { serverId: "independent-service", targetId: "trusted", targetRevision: catalog!.targets[0]!.revision,
      backendId: "native", backendGeneration: 3n, providerId: "provider", modelId: "allowed" };
    const preview = (workingDirectory: string, change = {}) => create(contract.PreviewPairedWorkerDirectorySchema,
      { workingDirectory, project: { ...selection, ...change } });
    await expect(read(undefined, preview(folder))).rejects.toThrow();
    await expect(read(route, preview(folder))).rejects.toThrow();
    directoriesEnabled = true;
    const initial = await read(route, preview(folder));
    const fingerprint = initial.catalog!.directoryFingerprint;
    expect(fingerprint).toMatch(/^sha256:[a-f0-9]{64}$/u);
    const admission = await reviewPairedWorkerDirectory(executionStore, { ...selection, targetRevision: selection.targetRevision!.value.toString(),
      backendGeneration: 3 }, folder, () => {});
    expect(admission.fingerprint).toBe(fingerprint);
    expect(JSON.stringify(initial, (_key, value) => typeof value === "bigint" ? String(value) : value)).not.toContain(root);
    expect((await read(route, preview(folder))).catalog?.directoryFingerprint).toBe(fingerprint);
    expect((await read(route)).catalog?.directoryFingerprint).toBeUndefined();
    await writeFile(join(project, "document"), "not a directory");
    const outside = join(root, "another-project");
    await mkdir(outside);
    await symlink(outside, join(project, "link"), process.platform === "win32" ? "junction" : "dir");
    for (const path of [outside, join(project, "missing"), join(project, "document"), join(project, "link"), "review"]) {
      await expect(read(route, preview(path))).rejects.toThrow();
    }
    for (const change of [{ serverId: "other-service" }, { targetId: "private" }, { targetRevision: { value: 42n } },
      { backendGeneration: 4n }, { providerId: "other" }, { modelId: "withheld" }]) {
      await expect(read(route, preview(folder, change))).rejects.toThrow();
    }
    await rename(folder, join(project, "previous"));
    await mkdir(folder);
    expect((await read(route, preview(folder))).catalog?.directoryFingerprint).not.toBe(fingerprint);
    await expect(prepareWorkerRuntimeWorkspace(executionStore, admission.plan, "unopened")).rejects.toThrow("directory changed");
    expect(executionStore.listSessions({ targetId: "trusted" })).toHaveLength(0);
    leadStore.setDeviceControlRelation({ controllerDeviceId: controller.deviceId, targetDeviceId: agent.deviceId, inboundAllowed: false });
    await expect(read(route, preview(folder))).rejects.toThrow();
    await expect(read(route)).rejects.toThrow();
    expect((await read()).devices).toEqual([]);
    expect(openNative).not.toHaveBeenCalled();
  } finally { peers.shutdown(); await executor.retire(); await runtime.close(); leadStore.close(); executionStore.close(); await rm(root, { recursive: true, force: true }); }
});
