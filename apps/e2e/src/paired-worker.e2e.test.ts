import { randomUUID } from "node:crypto";
import { mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { create, type MessageInitShape } from "@bufbuild/protobuf";
import { Code } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import { NodeDevicePeerAgentExecutor, runNodeDevicePeerAgentRoute, type DevicePeerNativeAgentPort } from "@joko/device-peer";
import { startServiceDevicePeerAgent } from "@joko/orchestrator";
import { makeWindowsDirectoryPrivate, writePrivateFixture } from "@joko/testkit";
import { expect, it, vi } from "vitest";
import type { PairedClient } from "./connect-clients.js";
import { waitFor } from "./fixture.js";
import { createSessionMutation, pauseQueueMutation, queueRunIdFrom, resolvePermissionMutation, sendInputMutation, sessionIdFrom, submit } from "./operations.js";
import { REAL_PI_MODEL_ID, REAL_PI_PROVIDER_ID, RealPiSystemFixture } from "./real-pi-fixture.js";
import { startPairedWorkerService } from "./paired-worker-service-process.js";

async function mutate(actor: PairedClient, payload: MessageInitShape<typeof contract.OperationMutationSchema>["payload"]) {
  const operation = await submit(actor.clients.operation, actor.connectionId, create(contract.OperationMutationSchema, { payload }));
  expect(operation.state, operation.error?.message).toBe(contract.OperationState.SUCCEEDED);
}

function holdReceipt() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

const targetId = "workspace-real-pi";
const model = { backendId: "pi", providerId: REAL_PI_PROVIDER_ID };
const reportTool = "mcp__joko_collaboration__send_to_lead";

async function allowPeer(owner: PairedClient, peer: PairedClient) {
  await mutate(owner, { case: "setDeviceControlTargetEnabled", value: { targetDeviceId: peer.deviceId, enabled: true } });
  await mutate(peer, { case: "setDeviceRemoteControlEnabled", value: { enabled: true } });
  await mutate(peer, { case: "setDeviceControllerAllowed", value: { controllerDeviceId: owner.deviceId, allowed: true } });
}

async function allowWorkerModel(operator: PairedClient) {
  const settings = operator.clients.hostedAgent;
  let revision = (await settings.getHostedAgentSettings({})).settings!.revision;
  revision = (await settings.updateHostedAgentSettings({ expectedRevision: revision, update: { case: "remoteControl", value: { enabled: true } } })).settings!.revision;
  revision = (await settings.updateHostedAgentSettings({ expectedRevision: revision, update: { case: "provider", value: { ...model, enabled: true } } })).settings!.revision;
  await settings.updateHostedAgentSettings({ expectedRevision: revision, update: { case: "modelAccess", value: { ...model, access: { modelIds: [REAL_PI_MODEL_ID] } } } });
}

it("keeps the original Lead, Worker project and native model in three independent services across a lost command receipt", { timeout: 240_000 }, async () => {
  const lead = await RealPiSystemFixture.start({ enableInternalServer: true });
  let project: Awaited<ReturnType<typeof startPairedWorkerService>> | undefined, physical: Awaited<ReturnType<typeof startPairedWorkerService>> | undefined;
  const errors: unknown[] = [];
  try {
    project = await startPairedWorkerService("execution"); physical = await startPairedWorkerService("model");
    const execution = project, modelNode = physical;
    expect(new Set([process.pid, execution.pid, modelNode.pid]).size).toBe(3);
    const owner = await lead.pair("Lead operator", contract.DeviceKind.DESKTOP), peer = await lead.pair("Execution computer", contract.DeviceKind.SERVICE);
    for (const actor of [owner, execution.owner]) await mutate(actor, { case: "setWorkspaceTrust", value: { workspaceId: targetId, trusted: true } });
    await allowPeer(owner, peer); await allowPeer(execution.owner, execution.peer);
    await allowWorkerModel(execution.owner); await allowWorkerModel(modelNode.owner);
    await modelNode.connect(execution.origin, execution.serverId, execution.peer);
    const groups = execution.owner.clients.providerGroup;
    const source = (await waitFor(async () => {
      await execution.owner.clients.backend.listBackends({});
      const sources = await groups.listProviderGroupCandidates({ key: model });
      return sources.candidates.find(row => row.available && row.member?.nodeId === modelNode.serverId && row.member?.kind === contract.ProviderGroupMemberKind.DEVICE);
    }, Boolean, "E's directly authorized native model computer", 45_000))!.member!;
    const selection = await groups.updateProviderGroup({ key: model, expectedRevision: 0n,
      update: { case: "config", value: { strategy: contract.ProviderGroupStrategy.ORDERED, autoSwitch: false, members: [source] } } });
    expect(selection.group?.config?.members.map(member => member.nodeId)).toEqual([modelNode.serverId]);
    await execution.connect(lead.baseUrl, lead.application.serverId, peer);
    const leadId = sessionIdFrom(await submit(owner.clients.operation, owner.connectionId,
      createSessionMutation({ ...model, targetId, modelId: REAL_PI_MODEL_ID, displayName: "Original Lead C" })));
    const native = (await owner.clients.session.getSession({ sessionId: leadId })).session!.nativeBinding!;
    const api = owner.clients.collaboration, goal = (await api.createCollaborationGoal({ operationId: "three-node-goal", leadSessionId: leadId,
      expectedSessionGeneration: native.runtimeGeneration, title: "Verify project E", objective: "Read the original project and original Lead." })).tree!.goal!;
    const paused = await submit(owner.clients.operation, owner.connectionId, pauseQueueMutation((await owner.clients.queue.getQueueControl({ sessionId: leadId })).queueControl!));
    expect(paused.state, paused.error?.message).toBe(contract.OperationState.SUCCEEDED);
    const scope = { goalId: goal.goalId, callerLeadSessionId: leadId };
    const devices = await waitFor(() => api.listCollaborationExecutionTargets(scope), result => result.devices.some(row => row.route?.targetDeviceId === peer.deviceId), "C's execution route", 35_000);
    expect(devices.devices.map(row => row.route?.targetDeviceId)).toEqual([peer.deviceId]);
    const device = devices.devices[0]!.route!, catalog = (await api.listCollaborationExecutionTargets({ ...scope, device })).catalog!;
    const target = catalog.targets.find(row => row.targetId === targetId && row.backendId === "pi")!;
    expect(target.models).toContainEqual(expect.objectContaining({ providerId: model.providerId, modelId: REAL_PI_MODEL_ID }));
    const open = create(contract.ManagePairedWorkerRequestSchema, { ...scope, operationId: "three-node-open", command: { case: "open", value: {
      expectedGoalRevision: goal.revision, device, label: "Three-node reviewer", role: "verification", initialTask: "Read proof.txt and the original Lead, then report.",
      project: { ...model, modelId: REAL_PI_MODEL_ID, serverId: catalog.serverId, targetId, targetRevision: target.revision, backendGeneration: target.backendGeneration } } } });
    const opening = api.managePairedWorker(open); void opening.catch(() => {});
    const readWorker = async () => (await api.getCollaborationGoal({ goalId: goal.goalId, viewerSessionId: leadId })).tree?.pairedWorkers[0];
    const pending = (await waitFor(readWorker, row => row?.state === "opening", "C's pending original Worker"))!;
    const sessionId = pending.sessionId;
    await waitFor(async () => (await execution.owner.clients.session.listSessions({ targetId })).sessions.some(row => row.sessionId === sessionId), Boolean, "E's native Worker Session");
    const workerOnE = (await execution.owner.clients.session.getSession({ sessionId })).session!;
    expect(workerOnE.backendId).toBe(source.backendId); expect(workerOnE.targetId).toBe(targetId);
    expect(lead.application.store.findSession(sessionId)).toBeUndefined();
    expect((await modelNode.owner.clients.session.listSessions({})).sessions.some(row => row.sessionId === sessionId)).toBe(false);
    const approvals = new Set<string>();
    const report = await waitFor(async () => {
      const pending = await execution.owner.clients.interaction.listInteractions({ sessionId, state: contract.InteractionState.PENDING });
      for (const permission of pending.interactions) {
        expect(permission.request.case).toBe("permission"); approvals.add(permission.interactionId);
        const answer = await submit(execution.owner.clients.operation, execution.owner.connectionId, resolvePermissionMutation({
          connectionId: execution.owner.connectionId, interactionId: permission.interactionId, generation: permission.generation }));
        expect(answer.state, answer.error?.message).toBe(contract.OperationState.SUCCEEDED);
      }
      return lead.application.store.listQueueItems({ sessionId: leadId }).find(item => item.body.text.includes("MODEL_VERIFIED"))?.body.text;
    }, Boolean, "M's native report through E to C before the open receipt", 60_000);
    expect(approvals.size).toBeGreaterThan(0); expect(report).toContain(execution.marker); expect(report).toContain(leadId); expect(report).not.toContain(modelNode.marker);
    expect((await readWorker())?.state).toBe("opening"); expect(await execution.count()).toBe(0);
    expect(lead.providerRequests).toHaveLength(0); expect(await modelNode.count()).toBeGreaterThanOrEqual(3);
    const retiring = execution.disconnect(); void retiring.catch(() => {});
    await waitFor(() => api.listCollaborationExecutionTargets(scope), result => !result.devices.some(row => row.route?.targetDeviceId === peer.deviceId), "retirement of the original connection");
    await execution.releaseReceipt(); await retiring; await opening.catch(() => {});
    expect((await readWorker())?.state).toBe("opening");
    await execution.connect(lead.baseUrl, lead.application.serverId, peer);
    const recovered = (await waitFor(readWorker, row => row?.state === "ready", "original E receipt across reconnection", 40_000))!;
    expect(recovered).toMatchObject({ workerId: pending.workerId, sessionId });
    expect((await api.managePairedWorker(open)).worker).toEqual(recovered);
    const items = await waitFor(async () => (await execution.owner.clients.queue.listQueueItems({ sessionId })).queueItems,
      items => items.length === 1 && items[0]!.state === contract.QueueItemState.COMPLETED, "the native model to complete E's original assignment", 30_000);
    expect(items.map(item => item.queueItemId)).toEqual([recovered.lastQueueItemId]);
    expect(lead.application.store.listQueueItems({ sessionId: leadId })).toHaveLength(1);
    const archived = await api.managePairedWorker({ ...scope, operationId: "three-node-archive", command: { case: "update",
      value: { workerId: recovered.workerId, expectedRevision: recovered.revision, action: { case: "archive", value: true } } } });
    expect(archived.worker?.state).toBe("archived");
  } catch (error) { errors.push(error); }
  for (const dispose of [() => project?.releaseReceipt(), () => project?.close(), () => physical?.close(), () => lead.close()]) {
    try { await dispose(); } catch (error) { errors.push(error); }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw new AggregateError(errors, errors.map(error => error instanceof Error ? error.message : "Service fixture failed.").join(" / "));
});

async function waitForNativeReport(fixture: RealPiSystemFixture, operator: PairedClient, workerSessionId: string, callId: string) {
  const store = fixture.application.store;
  await waitFor(async () => {
    if (!store.findSession(workerSessionId)) return false;
    const approval = store.listInteractions({ sessionId: workerSessionId, status: "open" })[0];
    if (approval) {
      expect(approval.payload).toMatchObject({ kind: "permission", toolName: reportTool });
      const result = await submit(operator.clients.operation, operator.connectionId, resolvePermissionMutation({
        connectionId: operator.connectionId, interactionId: approval.id, generation: BigInt(approval.generation)
      }));
      expect(result.state, result.error?.message).toBe(contract.OperationState.SUCCEEDED);
    }
    const outcome = store.listEvents({ sessionId: workerSessionId }).find(event => event.payload.type === "tool_result" && event.payload.callId === callId)?.payload;
    if (outcome?.type === "tool_result") expect(outcome.isError, outcome.output).toBe(false);
    return outcome?.type === "tool_result";
  }, Boolean, "the native Worker's report " + callId, 40_000);
}

it("returns native root Worker reports over a paired Service route before the original open and send receipts", { timeout: 180_000 }, async () => {
  const lead = await RealPiSystemFixture.start({ enableInternalServer: true });
  let workerNode: RealPiSystemFixture | undefined, agent: Awaited<ReturnType<typeof startServiceDevicePeerAgent>> | undefined;
  const openReceipt = holdReceipt(), sendReceipt = holdReceipt();
  const tasks = ["Inspect the first assignment", "Inspect the second assignment"] as const;
  try {
    workerNode = await RealPiSystemFixture.start({ enableInternalServer: true, providerResponder: ({ request }) => {
      const messages = request.body["messages"] as Array<{ role: string; content: unknown }>;
      if (messages.at(-1)?.role !== "user") return { kind: "text", text: "Report delivered." };
      const prompt = JSON.stringify(messages);
      const workerId = /Worker \((worker-[a-f0-9]{64})\)/u.exec(prompt)?.[1];
      const task = tasks.findIndex(value => JSON.stringify(messages.at(-1)).includes(value));
      if (!workerId || task < 0) return { kind: "text", text: "No assignment." };
      return { kind: "tool", name: reportTool, callId: "native-report-" + task, arguments: { worker_id: workerId, message: "original report " + task } };
    } });
    const execution = workerNode;
    const owner = await lead.pair("Lead owner", contract.DeviceKind.DESKTOP);
    const peer = await lead.pair("Worker computer", contract.DeviceKind.SERVICE);
    const operator = await execution.pair("Worker operator", contract.DeviceKind.DESKTOP);
    for (const actor of [owner, operator]) await mutate(actor, { case: "setWorkspaceTrust", value: { workspaceId: targetId, trusted: true } });
    await allowPeer(owner, peer);
    await allowWorkerModel(operator);

    const directory = join(await realpath(execution.rootDirectory), "agent");
    await mkdir(directory, { mode: 0o700 });
    if (process.platform === "win32") await makeWindowsDirectoryPrivate(directory);
    const config = { controllerOrigin: lead.baseUrl, controllerServerId: lead.application.serverId, connectionId: peer.connectionId,
      deviceId: peer.deviceId, stateDirectory: directory, credentialPath: join(directory, "credential") };
    await writePrivateFixture(config.credentialPath, peer.authKey);
    agent = await startServiceDevicePeerAgent(execution.application, config);
    const sessionId = sessionIdFrom(await submit(owner.clients.operation, owner.connectionId, createSessionMutation({
      ...model, targetId, modelId: REAL_PI_MODEL_ID, displayName: "Original Lead"
    })));
    const generation = (await owner.clients.session.getSession({ sessionId })).session!.nativeBinding!.runtimeGeneration;
    const api = owner.clients.collaboration;
    const goal = (await api.createCollaborationGoal({ operationId: "create-goal", leadSessionId: sessionId, expectedSessionGeneration: generation,
      title: "Remote review", objective: "Inspect both assignments" })).tree!.goal!;
    const control = (await owner.clients.queue.getQueueControl({ sessionId })).queueControl!;
    const paused = await submit(owner.clients.operation, owner.connectionId, pauseQueueMutation(control));
    expect(paused.state, paused.error?.message).toBe(contract.OperationState.SUCCEEDED);
    const scope = { goalId: goal.goalId, callerLeadSessionId: sessionId };
    const devices = await waitFor(() => api.listCollaborationExecutionTargets(scope), list => list.devices.some(item => item.route?.targetDeviceId === peer.deviceId), "the Service device route", 35_000);
    const device = devices.devices.find(item => item.route?.targetDeviceId === peer.deviceId)!.route!;
    const catalog = (await api.listCollaborationExecutionTargets({ ...scope, device })).catalog!;
    expect(catalog).toMatchObject({ serverId: execution.application.serverId, supportsWorkerCommands: true });
    const project = catalog.targets.find(item => item.targetId === targetId && item.backendId === "pi");
    expect(project?.models).toContainEqual(expect.objectContaining({ providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID }));
    const executor = execution.application.pairedWorkerExecution!;
    const execute = executor.execute.bind(executor);
    vi.spyOn(executor, "execute").mockImplementation(async (...args) => {
      const receipt = await execute(...args);
      if (args[2].kind === "open") await openReceipt.promise;
      if (args[2].kind === "send") await sendReceipt.promise;
      return receipt;
    });
    const open = create(contract.ManagePairedWorkerRequestSchema, { ...scope, operationId: "open-assigned", command: { case: "open", value: {
      expectedGoalRevision: goal.revision, device, label: "Reviewer", role: "review", initialTask: tasks[0],
      project: { ...model, modelId: REAL_PI_MODEL_ID, targetId, targetRevision: project!.revision, backendGeneration: project!.backendGeneration, serverId: catalog.serverId }
    } } });
    const readWorker = async () => (await api.getCollaborationGoal({ goalId: goal.goalId, viewerSessionId: sessionId })).tree?.pairedWorkers[0];
    const opening = api.managePairedWorker(open);
    void opening.catch(() => {});
    const worker = await waitFor(readWorker, row => row?.state === "opening", "the original opening Worker");
    expect(lead.application.store.findSession(worker!.sessionId)).toBeUndefined();
    const observeReport = async (index: number) => {
      await waitForNativeReport(execution, operator, worker!.sessionId, "native-report-" + index);
      expect(lead.application.store.listQueueItems({ sessionId }).map(item => item.body.text)).toContain("[From Reviewer]\noriginal report " + index);
    };
    await observeReport(0);
    expect((await readWorker())?.state).toBe("opening");
    openReceipt.resolve();
    const ready = (await opening).worker!;
    const send = create(contract.ManagePairedWorkerRequestSchema, { ...scope, operationId: "send-original", command: { case: "update", value: {
      workerId: ready.workerId, expectedRevision: ready.revision, action: { case: "send", value: tasks[1] }
    } } });
    const sending = api.managePairedWorker(send);
    void sending.catch(() => {});
    await observeReport(1);
    expect((await readWorker())?.state).toBe("sending");
    const closed = agent.close();
    await waitFor(() => api.listCollaborationExecutionTargets(scope),
      list => !list.devices.some(item => item.route?.targetDeviceId === peer.deviceId), "the interrupted route to retire", 15_000);
    sendReceipt.resolve();
    await closed;
    await sending.catch(() => {});
    expect((await readWorker())?.state).toBe("sending");
    agent = await startServiceDevicePeerAgent(execution.application, config);
    const restored = await waitFor(readWorker, row => row?.state === "ready" && row.lastQueueItemId !== ready.lastQueueItemId, "the original assignment receipt after reconnect", 35_000);
    expect((await api.managePairedWorker(send)).worker).toEqual(restored);
    expect(execution.application.store.listQueueItems({ sessionId: ready.sessionId }).map(item => item.body.text).sort()).toEqual([...tasks].sort());
    expect(lead.application.store.listQueueItems({ sessionId })).toHaveLength(2);
  } finally {
    openReceipt.resolve(); sendReceipt.resolve();
    try { await agent?.close(); } finally { try { await workerNode?.close(); } finally { await lead.close(); } }
  }
});

it("recovers only the original paired Worker's final reply after both services restart offline", { timeout: 180_000 }, async () => {
  const task = "Produce the assigned public result", assignedReply = "Result of the original Lead assignment.";
  const localInput = "A separate question from the execution operator", localReply = "Only the execution operator receives this answer.";
  const executing = holdReceipt(), release = holdReceipt(), loseOpenReceipt = holdReceipt();
  let lead = await RealPiSystemFixture.start({ enableInternalServer: true });
  let execution: RealPiSystemFixture | undefined, agent: Awaited<ReturnType<typeof startServiceDevicePeerAgent>> | undefined;
  try {
    execution = await RealPiSystemFixture.start({ enableInternalServer: true, providerResponder: async ({ request }) => {
      const last = JSON.stringify((request.body["messages"] as unknown[]).at(-1));
      if (last.includes(task)) { executing.resolve(); await release.promise; return { kind: "text", text: assignedReply }; }
      if (last.includes(localInput)) return { kind: "text", text: localReply };
      throw new Error("Unexpected native Worker input.");
    } });
    const owner = await lead.pair("Lead owner", contract.DeviceKind.DESKTOP), peer = await lead.pair("Worker node", contract.DeviceKind.SERVICE);
    const operator = await execution.pair("Worker operator", contract.DeviceKind.DESKTOP);
    for (const actor of [owner, operator]) await mutate(actor, { case: "setWorkspaceTrust", value: { workspaceId: targetId, trusted: true } });
    await allowPeer(owner, peer); await allowWorkerModel(operator);
    const directory = join(await realpath(execution.rootDirectory), "agent");
    await mkdir(directory, { mode: 0o700 });
    if (process.platform === "win32") await makeWindowsDirectoryPrivate(directory);
    const config = { controllerOrigin: lead.baseUrl, controllerServerId: lead.application.serverId, connectionId: peer.connectionId,
      deviceId: peer.deviceId, stateDirectory: directory, credentialPath: join(directory, "credential") };
    await writePrivateFixture(config.credentialPath, peer.authKey);
    agent = await startServiceDevicePeerAgent(execution.application, config);
    const sessionId = sessionIdFrom(await submit(owner.clients.operation, owner.connectionId,
      createSessionMutation({ ...model, targetId, modelId: REAL_PI_MODEL_ID, displayName: "Lead" })));
    const generation = (await owner.clients.session.getSession({ sessionId })).session!.nativeBinding!.runtimeGeneration;
    const api = owner.clients.collaboration;
    const goal = (await api.createCollaborationGoal({ operationId: "settlement-goal", leadSessionId: sessionId, expectedSessionGeneration: generation,
      title: "Offline result", objective: task })).tree!.goal!;
    const paused = await submit(owner.clients.operation, owner.connectionId, pauseQueueMutation((await owner.clients.queue.getQueueControl({ sessionId })).queueControl!));
    expect(paused.state).toBe(contract.OperationState.SUCCEEDED);
    const scope = { goalId: goal.goalId, callerLeadSessionId: sessionId };
    const devices = await waitFor(() => api.listCollaborationExecutionTargets(scope), list => list.devices.some(item => item.route?.targetDeviceId === peer.deviceId), "the Service device route", 35_000);
    const device = devices.devices.find(item => item.route?.targetDeviceId === peer.deviceId)!.route!;
    const catalog = (await api.listCollaborationExecutionTargets({ ...scope, device })).catalog!;
    const project = catalog.targets.find(item => item.targetId === targetId && item.backendId === "pi")!;
    const open = create(contract.ManagePairedWorkerRequestSchema, { ...scope, operationId: "settlement-assignment", command: { case: "open", value: {
      expectedGoalRevision: goal.revision, device, label: "Reviewer", role: "review", initialTask: task,
      project: { ...model, modelId: REAL_PI_MODEL_ID, targetId, targetRevision: project.revision, backendGeneration: project.backendGeneration, serverId: catalog.serverId }
    } } });
    const executor = execution.application.pairedWorkerExecution!, apply = executor.execute.bind(executor);
    vi.spyOn(executor, "execute").mockImplementation(async (...args) => {
      const observed = await apply(...args);
      if (args[2].operationId === open.operationId) await loseOpenReceipt.promise;
      return observed;
    });
    const opening = api.managePairedWorker(open); void opening.catch(() => {});
    const worker = (await waitFor(async () => (await api.getCollaborationGoal({ goalId: goal.goalId, viewerSessionId: sessionId })).tree?.pairedWorkers[0],
      value => value?.state === "opening", "the unconfirmed original Worker"))!;
    await executing.promise;
    const closed = agent.close();
    await waitFor(() => api.listCollaborationExecutionTargets(scope), list => !list.devices.some(row => row.route?.targetDeviceId === peer.deviceId), "the offline route", 15_000);
    loseOpenReceipt.resolve(); await closed; await opening.catch(() => {}); agent = undefined; release.resolve();
    const before = execution.application.store;
    const [assigned] = before.listQueueItems({ sessionId: worker.sessionId });
    if (!assigned) throw new Error("Missing original Worker assignment.");
    await waitFor(async () => before.getRun(assigned.runId).descriptor.state, state => state === "completed", "the offline original native turn", 25_000);
    const generationB = (await operator.clients.session.getSession({ sessionId: worker.sessionId })).session!.nativeBinding!.runtimeGeneration;
    const human = queueRunIdFrom(await submit(operator.clients.operation, operator.connectionId, sendInputMutation(worker.sessionId, generationB, localInput)));
    await waitFor(async () => before.getRun(human).descriptor.state, state => state === "completed", "the independent operator turn", 25_000);
    expect(before.listEvents({ sessionId: worker.sessionId }).some(event => event.runId === human && event.payload.type === "message_complete"
      && event.payload.blocks.some(block => block.kind === "text" && block.text === localReply))).toBe(true);
    expect(lead.application.store.listQueueItems({ sessionId })).toHaveLength(0);
    const reopen = async (fixture: RealPiSystemFixture) => {
      await fixture.close({ removeRoot: false });
      return RealPiSystemFixture.start({ rootDirectory: fixture.rootDirectory, persistedProviderPort: fixture.providerPort, enableInternalServer: true });
    };
    lead = await reopen(lead); execution = await reopen(execution);
    const query = { workerId: worker.workerId, goalId: goal.goalId, leadSessionId: sessionId, executionServerId: execution.application.serverId,
      sessionId: worker.sessionId, queueItemId: assigned.id, operationId: open.operationId };
    const restored = await lead.clients(owner.authKey).collaboration.getCollaborationGoal({ goalId: goal.goalId, viewerSessionId: sessionId });
    expect(restored.tree!.pairedWorkers[0]).toMatchObject({ state: "opening", lastQueueItemId: "" });
    expect(execution.application.pairedWorkerExecution!.settlement(config.controllerServerId, owner.deviceId, query))
      .toMatchObject({ state: "reply", body: assignedReply });
    agent = await startServiceDevicePeerAgent(execution.application, { ...config, controllerOrigin: lead.baseUrl });
    const received = await waitFor(async () => lead.application.store.listQueueItems({ sessionId }), rows => rows.length > 0, "the reconciled native Worker reply", 35_000);
    expect(received.map(row => row.body.text)).toEqual(["[From Reviewer]\n" + assignedReply]);
    expect(lead.application.store.getOperation(received[0]!.operationId).body).toMatchObject({ pairedWorkerReport: { assignmentOperationId: open.operationId },
      collaborationReportOrigin: { workerId: worker.workerId, workerSessionId: worker.sessionId, body: assignedReply } });
    expect((await lead.clients(owner.authKey).collaboration.managePairedWorker(open)).worker!.lastQueueItemId).toBe(assigned.id);
    expect(execution.application.store.listQueueItems({ sessionId: worker.sessionId })).toHaveLength(2);
    expect(execution.providerRequests).toHaveLength(0);
    await agent.close(); agent = undefined;
    lead = await reopen(lead);
    agent = await startServiceDevicePeerAgent(execution.application, { ...config, controllerOrigin: lead.baseUrl });
    await waitFor(() => lead.clients(owner.authKey).devicePeer.listDevicePeers({}), list => list.peers.some(row => row.route?.targetDeviceId === peer.deviceId), "the restored settled route", 35_000);
    expect(lead.application.store.listQueueItems({ sessionId }).map(row => row.id)).toEqual([received[0]!.id]);
    expect(lead.application.store.listSettings("service", "paired-worker-awaiting-reports-v1")).toHaveLength(0);
  } finally {
    release.resolve(); loseOpenReceipt.resolve();
    try { await agent?.close(); } finally { try { await execution?.close({ removeRoot: true }); } finally { await lead.close({ removeRoot: true }); } }
  }
});

it("executes Workers through Desktop Main and the original Lead's native device tools", { timeout: 180_000 }, async () => {
  const task = "Inspect the Desktop assignment";
  let leadCall: { prompt: string; tool: string; callId: string; args: Record<string, unknown> } | undefined;
  const fixture = await RealPiSystemFixture.start({ enableInternalServer: true, providerResponder: ({ request }) => {
    const messages = request.body["messages"] as Array<{ role: string; content: unknown }>;
    if (leadCall && messages.at(-1)?.role === "user" && JSON.stringify(messages.at(-1)).includes(leadCall.prompt)) {
      return { kind: "tool", name: leadCall.tool, callId: leadCall.callId, arguments: leadCall.args };
    }
    const workerId = /Worker \((worker-[a-f0-9]{64})\)/u.exec(JSON.stringify(messages))?.[1];
    if (workerId && messages.at(-1)?.role === "user" && JSON.stringify(messages.at(-1)).includes(task)) {
      return { kind: "tool", name: reportTool, callId: "desktop-native-report", arguments: { worker_id: workerId, message: "Desktop result" } };
    }
    return { kind: "text", text: "Done." };
  } });
  const abort = new AbortController();
  let route: Promise<unknown> | undefined;
  try {
    const owner = await fixture.pair("Lead owner");
    const connections = fixture.application.connections;
    const hostKey = "h".repeat(43);
    const issued = connections.issueTrustedDesktopConnection({ desktopInstanceId: randomUUID(), desktopDeviceId: randomUUID(),
      defaultDeviceName: "Managed Desktop", platform: process.platform, appVersion: "0.1.0", desktopHostAuthKey: hostKey });
    connections.confirmTrustedDesktopConnection(issued.connection.id, issued.authKey);
    const desktop = { deviceId: issued.connection.deviceId, connectionId: issued.connection.id, authKey: issued.authKey, clients: fixture.clients(issued.authKey) };
    await mutate(owner, { case: "setWorkspaceTrust", value: { workspaceId: targetId, trusted: true } });
    await allowPeer(owner, desktop);
    await allowWorkerModel(desktop);
    const profile = { profileId: desktop.connectionId, deviceId: desktop.deviceId, serverId: fixture.application.serverId, origin: fixture.baseUrl, name: "Managed Desktop" };
    const { createDesktopHostedAgentDelegate } = await vi.importActual<{ createDesktopHostedAgentDelegate(options: {
      connection: typeof profile; readAuthKey(id: string): Promise<string | undefined>; readHostKey(id: string): Promise<string | undefined>;
      isAuthorityCurrent(connection: typeof profile): boolean;
    }): Promise<DevicePeerNativeAgentPort> }>("../../desktop/src/hosted-agent-delegate.js");
    const readAuthKey = async (id: string) => id === desktop.connectionId ? desktop.authKey : undefined;
    const readHostKey = async (id: string) => id === desktop.connectionId ? hostKey : undefined;
    const nativeAgents = await createDesktopHostedAgentDelegate({ connection: profile, readAuthKey, readHostKey,
      isAuthorityCurrent: candidate => !abort.signal.aborted && candidate.profileId === profile.profileId });
    expect(nativeAgents.supportsCollaborationWorkers).toBe(true);
    const executor = new NodeDevicePeerAgentExecutor({ recentDirectoriesPath: join(fixture.rootDirectory, "desktop-recent.json"), nativeAgents });
    route = runNodeDevicePeerAgentRoute({ connection: { credentialId: desktop.connectionId, deviceId: desktop.deviceId,
      serverId: profile.serverId, origin: profile.origin, expectedDeviceKind: contract.DeviceKind.DESKTOP }, signal: abort.signal, executor,
      readAuthKey, readRouteAuthorization: readHostKey, readDefaultDeviceName: () => profile.name,
      isAuthorityCurrent: candidate => !abort.signal.aborted && candidate.credentialId === profile.profileId
    });
    void route.catch(() => {});
    const sessionId = sessionIdFrom(await submit(owner.clients.operation, owner.connectionId, createSessionMutation({
      ...model, targetId, modelId: REAL_PI_MODEL_ID, displayName: "Desktop Lead", permissionMode: contract.PermissionMode.BYPASS_PERMISSIONS
    })));
    const generation = (await owner.clients.session.getSession({ sessionId })).session!.nativeBinding!.runtimeGeneration;
    const api = owner.clients.collaboration;
    const goal = (await api.createCollaborationGoal({ operationId: "desktop-goal", leadSessionId: sessionId, expectedSessionGeneration: generation,
      title: "Desktop review", objective: task })).tree!.goal!;
    const scope = { goalId: goal.goalId, callerLeadSessionId: sessionId };
    const list = await waitFor(() => api.listCollaborationExecutionTargets(scope), data => data.devices.some(row => row.route?.targetDeviceId === desktop.deviceId),
      "the committed Desktop device route", 30_000);
    const device = list.devices.find(row => row.route?.targetDeviceId === desktop.deviceId)!.route!;
    const catalog = (await api.listCollaborationExecutionTargets({ ...scope, device })).catalog!;
    expect(catalog).toMatchObject({ serverId: profile.serverId, supportsWorkerCommands: true });
    const project = catalog.targets.find(row => row.targetId === targetId && row.backendId === "pi")!;
    const open = create(contract.ManagePairedWorkerRequestSchema, { ...scope, operationId: "desktop-worker", command: { case: "open", value: {
      expectedGoalRevision: goal.revision, device, label: "Desktop reviewer", role: "review", initialTask: task,
      project: { ...model, serverId: profile.serverId, modelId: REAL_PI_MODEL_ID, targetId, targetRevision: project.revision, backendGeneration: project.backendGeneration }
    } } });
    const worker = (await api.managePairedWorker(open)).worker!;
    expect(worker).toMatchObject({ state: "ready", deviceId: desktop.deviceId });
    const forwarded = { executionServerId: profile.serverId, workerSessionId: worker.sessionId, workerId: worker.workerId, goalId: goal.goalId,
      leadSessionId: sessionId, tool: "send_to_lead", assignmentOperationId: open.operationId, requestId: "a".repeat(64),
      argumentsJson: new TextEncoder().encode(JSON.stringify({ worker_id: worker.workerId, message: "unauthorized renderer" })) };
    await expect(desktop.clients.collaboration.forwardPairedWorkerTool(forwarded)).rejects.toMatchObject({ code: Code.Unauthenticated });
    await waitForNativeReport(fixture, desktop, worker.sessionId, "desktop-native-report");
    expect(fixture.application.store.listQueueItems({ sessionId }).map(item => item.body.text)).toEqual(["[From Desktop reviewer]\nDesktop result"]);
    let serial = 0;
    const nativeLead = async (actor: PairedClient, name: string, args: Record<string, unknown>) => {
      const callId = "desktop-lead-" + ++serial;
      const prompt = "Use the requested Lead tool for step " + serial;
      leadCall = { callId, prompt, args, tool: "mcp__joko_collaboration__" + name };
      const sent = await submit(actor.clients.operation, actor.connectionId, sendInputMutation(sessionId, generation, prompt));
      expect(sent.state, sent.error?.message).toBe(contract.OperationState.SUCCEEDED);
      const runId = queueRunIdFrom(sent);
      await waitFor(async () => fixture.application.store.getRun(runId).descriptor, run => run.endedAt !== undefined, "Lead tool " + name, 25_000);
      const receipt = fixture.application.store.listEvents({ sessionId, order: "desc", limit: 150 }).flatMap(event =>
        event.runId === runId && event.payload.type === "tool_result" && event.payload.callId === callId ? [event.payload] : [])[0];
      expect(receipt, name).toBeDefined();
      expect(receipt!.isError, receipt!.output).toBe(false);
      return JSON.parse(receipt!.output) as Record<string, unknown>;
    };
    const other = await fixture.pair("Other Lead viewer");
    await mutate(desktop, { case: "setDeviceControllerAllowed", value: { controllerDeviceId: other.deviceId, allowed: false } });
    expect(await nativeLead(other, "list_execution_targets", {})).toEqual({ devices: [] });
    const devices = (await nativeLead(owner, "list_execution_targets", {})).devices as { device: { targetDeviceId: string } }[];
    expect(devices.map(item => item.device.targetDeviceId)).toEqual([desktop.deviceId]);
    const nativeDevice = devices[0]!.device;
    const nativeCatalog = await nativeLead(owner, "list_execution_targets", { device: nativeDevice });
    const targets = nativeCatalog.targets as { projects: {
      targetId: string; modelId: string }[] }[];
    const selected = targets.flatMap(row => row.projects).find(item => item.targetId === targetId && item.modelId === REAL_PI_MODEL_ID);
    expect(selected).toBeDefined();
    const newWorker = (await nativeLead(owner, "create_paired_worker", { device: nativeDevice, project: selected,
      expected_goal_revision: nativeCatalog.goal_revision, label: "Standby", role: "review" })).worker as {
      state: string; workerId: string; revision: { value: string } };
    expect(newWorker.state).toBe("ready");
    const released = await nativeLead(owner, "manage_paired_worker", { worker_id: newWorker.workerId, expected_revision: newWorker.revision.value, action: "release" });
    expect(released.worker).toMatchObject({ workerId: newWorker.workerId, state: "released" });
    await mutate(desktop, { case: "setDeviceControllerAllowed", value: { controllerDeviceId: owner.deviceId, allowed: false } });
    await expect(api.listCollaborationExecutionTargets({ ...scope, device })).rejects.toBeDefined();
    expect((await api.getCollaborationGoal({ goalId: goal.goalId, viewerSessionId: sessionId })).tree?.pairedWorkers).toHaveLength(2);
  } finally {
    abort.abort();
    try { await route?.catch(() => {}); } finally { await fixture.close(); }
  }
});
