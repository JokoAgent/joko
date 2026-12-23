import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create } from "@bufbuild/protobuf";
import * as contract from "@joko/contracts";
import type { AdapterContext, PromptInput } from "@joko/core";
import { createInProcessDevicePeerHarness, NodeDevicePeerAgentExecutor } from "@joko/device-peer";
import { DEFAULT_COLLABORATION_SETTINGS } from "@joko/runtime-governance";
import { OperationalStore } from "@joko/store";
import { FakeBackendAdapter, PI_LIKE_PROFILE } from "@joko/testkit";
import { afterEach, expect, it } from "vitest";
import { OperationalArtifactRepository } from "./artifact-repository.js";
import { ArtifactStore } from "./artifact-store.js";
import { CollaborationGoalManager } from "./collaboration-goal-manager.js";
import { listCollaborationExecutionTargets, withCollaborationWorkerCatalog } from "./collaboration-peer-catalog.js";
import { DevicePeerOwner, deviceInboundReplyBlockReason } from "./device-peer-owner.js";
import { ConnectionManager } from "./connection-manager.js";
import { createHostedAgentPeerPort } from "./hosted-agent-peer-port.js";
import { HostedAgentRuntime } from "./hosted-agent-runtime.js";
import { PairedWorkerController } from "./paired-worker-controller.js";
import { PairedWorkerExecution } from "./paired-worker-execution.js";
import { PairedWorkerLeadTools } from "./paired-worker-lead-tools.js";
import { SessionHost } from "./session-host.js";
import { mkdtempSync } from "./test-paths.js";
import { readWorkerDispatches } from "./worker-dispatch-receipts.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function createNode(adapter = new FakeBackendAdapter(PI_LIKE_PROFILE)) {
  const root = mkdtempSync(join(tmpdir(), "joko-paired-reply-access-"));
  const store = new OperationalStore(join(root, "store.db"));
  const artifacts = new ArtifactStore({
    rootDirectory: join(root, "artifacts"),
    repository: new OperationalArtifactRepository(store),
    ingestRoots: [root],
  });
  await artifacts.initialize();
  const host = new SessionHost(store, artifacts, [adapter]);
  await host.initialize();
  await host.registerTarget({
    id: "target-one",
    backendId: PI_LIKE_PROFILE.id,
    displayName: "Workspace",
    workspaceRoot: root,
    managed: true,
    trusted: true,
  });
  const connection = store.createConnection({
    id: "bootstrap-connection",
    name: "Bootstrap",
    authKeyDigest: "bootstrap-digest",
  });
  const created = await host.createSession({
    operationId: "lead-session-create",
    connection,
    targetId: "target-one",
    title: "Lead Task",
    fastMode: false,
    permissionMode: "ask",
    planMode: false,
  });
  const leadSessionId = created.value.sessionId;
  const leadGeneration = store.getSession(leadSessionId).descriptor.binding.generation;
  const manager = new CollaborationGoalManager({ store, sessionHost: host, readSettings: () => DEFAULT_COLLABORATION_SETTINGS });
  await manager.initialize();
  cleanups.push(async () => {
    await manager.close().catch(() => undefined);
    await host.dispose();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  return {
    root,
    store,
    host,
    manager,
    leadSessionId,
    leadGeneration,
  };
}

it.each([
  [null, "ask"],
  ["auto", "auto"],
  ["bypassPermissions", "ask"]
] as const)("enforces pre-send task/device authority, projects inbound reply blocks on unilateral dispatch, and clears on explicit recovery (saved %s)", async (saved, expected) => {
  let resolveLeadTurn!: () => void;
  const leadTurnHold = new Promise<void>(resolve => { resolveLeadTurn = resolve; });
  let markLeadTurnStarted!: () => void;
  const leadTurnStarted = new Promise<void>(resolve => { markLeadTurnStarted = resolve; });
  const aAdapter = new class extends FakeBackendAdapter {
    override async send(input: PromptInput, context: AdapterContext) {
      markLeadTurnStarted();
      await leadTurnHold;
      return super.send(input, context);
    }
  }(PI_LIKE_PROFILE);
  const a = await createNode(aAdapter);
  const b = await createNode(new FakeBackendAdapter({
    ...PI_LIKE_PROFILE,
    capabilities: PI_LIKE_PROFILE.capabilities.map(item => item.key === "permission.modes" ? { ...item, options: ["ask", "auto"] } : item)
  }));
  cleanups.push(resolveLeadTurn);
  const { goal } = a.manager.createGoal({
    operationId: "goal-reply-access",
    leadSessionId: a.leadSessionId,
    expectedSessionGeneration: a.leadGeneration,
    title: "Cross-node handoff",
    objective: "Verify unilateral send and reply access projection.",
  });

  const pair = (deviceId: string) =>
    a.store.createConnection({
      id: deviceId,
      deviceId,
      name: deviceId,
      authKeyDigest: deviceId,
      device: { defaultName: deviceId, kind: "desktop", platform: process.platform },
    });
  const controller = pair("controller-device");
  const agent = pair("execution-device");
  // Execution device accepts remote control; controller device initially does NOT (default false).
  a.store.setDeviceRemoteControlEnabled(agent.deviceId, true);

  const peers = new DevicePeerOwner({ store: a.store });
  const nodeId = "lead-node";
  const executionId = "execution-node";
  const target = b.store.getTarget("target-one");
  const backend = b.store.getBackend(target.descriptor.backendId).descriptor;
  const model = backend.models[0]!;
  const runtime = new HostedAgentRuntime({
    store: b.store, nodeId: executionId, root: b.root, artifactCapacityBytes: 1024, connections: new ConnectionManager(b.store),
    factories: [{ backendId: backend.id, providerIds: () => [model.providerId], models: () => [model],
      create: () => { throw new Error("Reading a Worker catalog must not open another session."); } }]
  });
  cleanups.push(() => runtime.close());
  const settings = runtime.settings;
  let updated = settings.update({ kind: "remote_control", enabled: true }, 0n);
  updated = settings.update({ kind: "provider", backendId: backend.id, providerId: model.providerId, enabled: true }, updated.revision);
  settings.update({ kind: "model_access", backendId: backend.id, providerId: model.providerId, modelIds: [model.modelId] }, updated.revision);

  let preference: "auto" | "bypassPermissions" | null = saved;
  const owner = new PairedWorkerController(a.store, peers, a.manager,
    () => ({ ...DEFAULT_COLLABORATION_SETTINGS, defaultWorkerPermissionMode: preference }), nodeId, a.host);
  cleanups.push(async () => {
    await owner.close();
    peers.shutdown();
  });

  let dispatchedCommands = 0;
  const execution = new PairedWorkerExecution(executionId, settings, b.host);
  execution.recoverAfterBackendStartup();
  const port = withCollaborationWorkerCatalog(
    createHostedAgentPeerPort(runtime, nodeId),
    executionId,
    settings,
    { owner: execution, controllerServerId: nodeId },
  );
  const executor = new NodeDevicePeerAgentExecutor({
    recentDirectoriesPath: join(target.descriptor.workspaceRoot, "recent.json"),
    nativeAgents: port,
  });
  const harness = createInProcessDevicePeerHarness({
    targetDeviceId: agent.deviceId,
    capabilities: ["files", "process", "native_agents", "collaboration_workers"],
    agent: {
      async handle(frame, active) {
        let value: contract.DevicePeerAgentResult["payload"] | undefined;
        const command = frame.payload as contract.DevicePeerCommand;
        if (command.action.case === "invokeHostedAgent" && command.action.value.method === contract.HostedAgentPeerMethod.WORKER_COMMAND) {
          dispatchedCommands += 1;
        }
        await executor.execute(command, active, async result => {
          if (result.phase === contract.DevicePeerResponsePhase.COMPLETED) value = result.payload;
        });
        return { outcome: "completed", value };
      },
      retire: () => executor.retire(),
    },
  });
  peers.registerRoute(agent, harness.transport);

  const signal = () => AbortSignal.timeout(10_000);
  const listed = await listCollaborationExecutionTargets(
    peers,
    controller,
    create(contract.ListCollaborationExecutionTargetsRequestSchema, { goalId: goal.id, callerLeadSessionId: a.leadSessionId }),
    signal(),
    () => {},
  );
  const deviceRoute = listed.devices[0]!.route!;
  const projectSpec = {
    serverId: executionId,
    targetId: target.descriptor.id,
    targetRevision: { value: target.revision.toString() },
    backendId: backend.id,
    backendGeneration: backend.instanceGeneration.toString(),
    providerId: model.providerId,
    modelId: model.modelId,
  };

  // Seed a live user Lead input turn so recordWorkerDispatch & readWorkerDispatches verify authentic receipts.
  const queuedInput = a.host.enqueueInput({
    operationId: "lead-user-input-1",
    sessionId: a.leadSessionId,
    connection: controller,
    prompt: { text: "Delegate to execution device", disposition: "prompt", images: [], files: [], mentions: [] },
  }).value;
  await leadTurnStarted;
  const queueItem = a.store.getQueueItem(queuedInput.queueItemId);
  const run = a.store.getRun(queueItem.runId).descriptor;
  const attemptId = run.activeAttemptId ?? a.store.listAttempts(run.id)[0]!.descriptor.id;

  const leadTools = new PairedWorkerLeadTools(owner, a.host);
  const effectIdentity = "a".repeat(64);
  const toolContext = {
    sessionId: a.leadSessionId,
    targetId: "target-one",
    generation: a.leadGeneration,
    localProductScope: true as const,
    effectIdentity,
    inputQueueItem: { id: queueItem.id, runId: run.id, attemptId },
    assertNativeRoot: () => {},
  };

  // Case 1: Send failed when outbound authorization is revoked BEFORE dispatch — zero commands reach execution device!
  const relAB = a.store.setDeviceControlRelation({
    controllerDeviceId: controller.deviceId,
    targetDeviceId: agent.deviceId,
    outboundEnabled: false,
  });
  await expect(
    leadTools.call(
      "create_paired_worker",
      {
        device: {
          targetDeviceId: deviceRoute.targetDeviceId,
          relationId: deviceRoute.relationId,
          targetDeviceRevision: { value: deviceRoute.targetDeviceRevision!.value.toString() },
          relationRevision: { value: deviceRoute.relationRevision!.value.toString() },
          routeGeneration: deviceRoute.routeGeneration.toString(),
        },
        project: projectSpec,
        expected_goal_revision: goal.revision.toString(),
        label: "Builder",
        role: "Build",
        assignment: "Run checks",
      },
      goal.id,
      toolContext,
      signal(),
    ),
  ).rejects.toThrow();
  expect(dispatchedCommands).toBe(0);
  expect(readWorkerDispatches(a.store, a.leadSessionId, BigInt(a.leadGeneration), [run.id], new Set([goal.id]))).toEqual([]);

  // Re-enable outbound relation (A -> B), while A.remoteControlEnabled remains FALSE (replies blocked!).
  a.store.setDeviceControlRelation({
    controllerDeviceId: controller.deviceId,
    targetDeviceId: agent.deviceId,
    outboundEnabled: true,
    expectedRevision: relAB.revision,
  });
  const refreshedList = await listCollaborationExecutionTargets(
    peers,
    controller,
    create(contract.ListCollaborationExecutionTargetsRequestSchema, { goalId: goal.id, callerLeadSessionId: a.leadSessionId }),
    signal(),
    () => {},
  );
  const freshRoute = refreshedList.devices[0]!.route!;

  // Case 2a: Unilateral send succeeds while A.remoteControlEnabled === false, projecting REMOTE_CONTROL block!
  const revision = a.store.getCollaborationGoal(goal.id).revision.toString();
  const open = () => leadTools.call(
    "create_paired_worker",
    {
      device: {
        targetDeviceId: freshRoute.targetDeviceId,
        relationId: freshRoute.relationId,
        targetDeviceRevision: { value: freshRoute.targetDeviceRevision!.value.toString() },
        relationRevision: { value: freshRoute.relationRevision!.value.toString() },
        routeGeneration: freshRoute.routeGeneration.toString(),
      },
      project: projectSpec,
      expected_goal_revision: revision,
      label: "Builder",
      role: "Build",
      assignment: "Run checks",
    },
    goal.id,
    { ...toolContext, effectIdentity: "b".repeat(64) },
    signal(),
  );
  const createdToolResult = await open();
  expect(dispatchedCommands).toBe(1);
  expect(createdToolResult).toMatchObject({ reply_access_block: "remote-control" });
  expect(deviceInboundReplyBlockReason(a.store, controller.deviceId, agent.deviceId)).toBe("remote_control");

  const receiptsOff = readWorkerDispatches(a.store, a.leadSessionId, BigInt(a.leadGeneration), [run.id], new Set([goal.id]));
  expect(receiptsOff).toHaveLength(1);
  const worker = (await owner.readGoal(controller, goal.id, a.leadSessionId, signal())).pairedWorkers![0]!;
  expect(worker.openedProfile?.permissionMode).toBe(contract.pairedWorkerPermissionModes[expected]);
  expect(b.store.getSession(worker.sessionId).descriptor.permissionMode).toBe(expected);
  preference = saved === "auto" ? null : "auto";
  expect(await open()).toMatchObject({ worker: { workerId: worker.workerId, sessionId: worker.sessionId } });
  expect(dispatchedCommands).toBe(1);
  expect(b.store.getSession(worker.sessionId).descriptor.permissionMode).toBe(expected);
  expect(receiptsOff[0]).toMatchObject({
    deviceId: agent.deviceId,
    delivered: true,
    replyAccessBlock: contract.ReplyAccessBlockReason.REMOTE_CONTROL,
  });

  // Case 2b: Enable A.remoteControlEnabled, but explicitly revoke B's inbound control of A -> CONTROLLER_REVOKED!
  a.store.setDeviceRemoteControlEnabled(controller.deviceId, true);
  const relBA = a.store.setDeviceControlRelation({
    controllerDeviceId: agent.deviceId,
    targetDeviceId: controller.deviceId,
    inboundAllowed: false,
  });
  expect(deviceInboundReplyBlockReason(a.store, controller.deviceId, agent.deviceId)).toBe("controller_revoked");
  const receiptsRevoked = readWorkerDispatches(a.store, a.leadSessionId, BigInt(a.leadGeneration), [run.id], new Set([goal.id]));
  expect(receiptsRevoked[0]).toMatchObject({
    deviceId: agent.deviceId,
    delivered: true,
    replyAccessBlock: contract.ReplyAccessBlockReason.CONTROLLER_REVOKED,
  });
  const treeRevoked = await owner.readGoal(controller, goal.id, a.leadSessionId, signal());
  expect(treeRevoked.pairedWorkers?.[0]?.replyAccessBlock).toBe(contract.ReplyAccessBlockReason.CONTROLLER_REVOKED);

  // Case 3: Explicit user recovery restores B's control of A -> replyAccessBlock immediately clears to UNSPECIFIED!
  a.store.setDeviceControlRelation({
    controllerDeviceId: agent.deviceId,
    targetDeviceId: controller.deviceId,
    inboundAllowed: true,
    expectedRevision: relBA.revision,
  });
  expect(deviceInboundReplyBlockReason(a.store, controller.deviceId, agent.deviceId)).toBeUndefined();
  const receiptsRestored = readWorkerDispatches(a.store, a.leadSessionId, BigInt(a.leadGeneration), [run.id], new Set([goal.id]));
  expect(receiptsRestored[0]).toMatchObject({
    deviceId: agent.deviceId,
    delivered: true,
    replyAccessBlock: contract.ReplyAccessBlockReason.UNSPECIFIED,
  });
  const treeRestored = await owner.readGoal(controller, goal.id, a.leadSessionId, signal());
  expect(treeRestored.pairedWorkers?.[0]?.replyAccessBlock).toBe(contract.ReplyAccessBlockReason.UNSPECIFIED);
});
