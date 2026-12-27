import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { Code, ConnectError, createClient, createRouterTransport } from "@connectrpc/connect";
import { create } from "@bufbuild/protobuf";
import * as contract from "@joko/contracts";
import { createInProcessDevicePeerHarness, NodeDevicePeerAgentExecutor } from "@joko/device-peer";
import { activePairedWorkerCount, PairedWorkerController, pairedWorkers } from "./paired-worker-controller.js";
import { SchedulePullRequestAuthorization } from "./schedule-pull-request-watcher.js";
import { ScheduleCoordinator } from "./schedule-coordinator.js";
import { SCHEDULE_PULL_REQUEST_WATCH_SETTING_KEY } from "@joko/store";
import { PairedWorkerExecution, incomingPairedWorker } from "./paired-worker-execution.js";
import { listCollaborationExecutionTargets, withCollaborationWorkerCatalog } from "./collaboration-peer-catalog.js";
import { DevicePeerOwner } from "./device-peer-owner.js";
import { HostedAgentSettings } from "./hosted-agent-settings.js";
import { CollaborationToolBridgeProvider } from "./collaboration-tool-provider.js";
import { COLLABORATION_WORKER_HARD_LIMIT_CODE, CollaborationService, CollaborationWorkerStatus, ErrorInfoSchema, PermissionMode } from "@joko/contracts";
import { DEFAULT_COLLABORATION_SETTINGS, WorkerHardLimitError } from "@joko/runtime-governance";
import { OperationalStore, OperationPreviouslyFailedError, RevisionConflictError, collaborationWorkerSessionOperationId, operationBodyHash } from "@joko/store";
import { FakeBackendAdapter, PI_LIKE_PROFILE } from "@joko/testkit";
import { afterEach, describe, expect, it, vi } from "vitest";

import { OperationalArtifactRepository } from "./artifact-repository.js";
import { ArtifactStore } from "./artifact-store.js";
import { createCollaborationConnectService } from "./collaboration-connect-service.js";
import { CollaborationGoalManager } from "./collaboration-goal-manager.js";
import { toProtoRevision } from "./proto-mapper.js";
import { SessionHost } from "./session-host.js";
import { SessionWorktreeCoordinator } from "./session-worktree-coordinator.js";
import { WorkspaceService } from "./workspace-service.js";
import { JokoError, type AdapterContext, type NativeTurnOwner, type PromptInput } from "@joko/core";
import { mkdtempSync } from "./test-paths.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe("CollaborationGoalManager", () => {
  it("rejects a paired Worker before opening if an authorized model loses text output after discovery", async () => {
    const node = await createFixture();
    const settings = new HostedAgentSettings(node.store);
    const target = node.store.getTarget("target-one");
    const backend = node.store.getBackend(target.descriptor.backendId).descriptor;
    const model = backend.models[0]!;
    let updated = settings.update({ kind: "remote_control", enabled: true }, 0n);
    updated = settings.update({ kind: "provider", backendId: backend.id, providerId: model.providerId, enabled: true }, updated.revision);
    settings.update({ kind: "model_access", backendId: backend.id, providerId: model.providerId, modelIds: [model.modelId] }, updated.revision);
    const execution = new PairedWorkerExecution("execution", settings, node.host);
    const open = {
      kind: "open" as const, operationId: "open-media", workerId: "media-worker", executionServerId: "execution",
      goalId: "goal", leadSessionId: "lead", label: "Builder", role: "Build", initialTask: "",
      project: { serverId: "execution", targetId: target.descriptor.id, targetRevision: target.revision.toString(),
        backendId: backend.id, backendGeneration: backend.instanceGeneration, providerId: model.providerId, modelId: model.modelId }
    };
    node.store.upsertBackend({ ...backend, models: [{ ...model, declaredOutputModalities: ["image"] }] });
    const issue = () => execution.execute("controller", "device", open, () => {});
    const rejected = await issue();
    expect(rejected.state).toBe("released");
    expect(node.store.findSession(rejected.sessionId)).toBeUndefined();
    node.store.upsertBackend(backend);
    expect(await issue()).toEqual(rejected);
    expect(node.store.findSession(rejected.sessionId)).toBeUndefined();
    const admitted = await execution.execute("controller", "device", {
      ...open, workerId: "text-worker", operationId: "open-text"
    }, () => {});
    expect(admitted.state).toBe("ready");
    expect(node.store.getSession(admitted.sessionId).descriptor).toMatchObject({ providerId: model.providerId, modelId: model.modelId });
  });

  it("reconciles an unacknowledged Worker on the original executing node, fences reports and separates release from archive", async () => {
    let finishTurn!: () => void;
    const activeTurn = new Promise<void>(resolve => { finishTurn = resolve; });
    let finishUnknown!: () => void;
    const unknownTurn = new Promise<void>(resolve => { finishUnknown = resolve; });
    const bAdapter = new class extends FakeBackendAdapter {
      override async send(input: PromptInput, context: AdapterContext) {
        await (input.text === "Unconfirmed manual report" ? unknownTurn : activeTurn); return super.send(input, context);
      }
    }({ ...PI_LIKE_PROFILE, capabilities: PI_LIKE_PROFILE.capabilities.map(capability => capability.key === "model.fast_mode"
      ? { key: capability.key, supported: true } : capability), models: PI_LIKE_PROFILE.models.map(model => ({
        ...model, supportsFastMode: true, supportsUltrafastMode: true
      })) });
    const a = await createFixture(), b = await createFixture(DEFAULT_COLLABORATION_SETTINGS, bAdapter);
    cleanups.push(finishTurn, finishUnknown);
    const { goal } = a.manager.createGoal({ operationId: "paired-goal", leadSessionId: a.leadSessionId, expectedSessionGeneration: a.leadGeneration,
      title: "Team", objective: "Review on the execution computer." });
    const pair = (deviceId: string) => a.store.createConnection({ id: deviceId, deviceId, name: deviceId, authKeyDigest: deviceId,
      device: { defaultName: deviceId, kind: "service", platform: process.platform } });
    const controller = pair("owner-device"), agent = pair("executing-device"), different = pair("unrelated-device");
    a.store.setDeviceRemoteControlEnabled(agent.deviceId, true);
    const peers = new DevicePeerOwner({ store: a.store }), settings = new HostedAgentSettings(b.store);
    const target = b.store.getTarget("target-one"), backend = b.store.getBackend(target.descriptor.backendId).descriptor, model = backend.models[0]!;
    let updated = settings.update({ kind: "remote_control", enabled: true }, 0n);
    updated = settings.update({ kind: "provider", backendId: backend.id, providerId: model.providerId, enabled: true }, updated.revision);
    settings.update({ kind: "model_access", backendId: backend.id, providerId: model.providerId, modelIds: [model.modelId] }, updated.revision);
    const nodeId = "original-lead-node", executionId = "execution-node";
    let owner = new PairedWorkerController(a.store, peers, a.manager, () => DEFAULT_COLLABORATION_SETTINGS, nodeId, a.host);
    cleanups.push(async () => { await owner.close(); peers.shutdown(); });
    const signal = () => AbortSignal.timeout(10_000);
    let loseResponse = true;
    let beforePeerCall: ((command: contract.DevicePeerCommand) => Promise<void>) | undefined;
    let execution: PairedWorkerExecution;
    const attach = () => {
      execution = new PairedWorkerExecution(executionId, settings, b.host);
      execution.recoverAfterBackendStartup();
      const port = withCollaborationWorkerCatalog({ invoke: async () => { throw Error("Unexpected native catalog call"); }, retire: async () => {} },
        executionId, settings, { owner: execution, controllerServerId: nodeId });
      const executor = new NodeDevicePeerAgentExecutor({ recentDirectoriesPath: join(target.descriptor.workspaceRoot, "recent.json"), nativeAgents: port });
      const harness = createInProcessDevicePeerHarness({ targetDeviceId: agent.deviceId, capabilities: ["files", "process", "native_agents", "collaboration_workers"],
        agent: { async handle(frame, active) {
          let value: contract.DevicePeerAgentResult["payload"] | undefined;
          const command = frame.payload as contract.DevicePeerCommand;
          if (beforePeerCall) await beforePeerCall(command);
          await executor.execute(command, active, async result => { if (result.phase === contract.DevicePeerResponsePhase.COMPLETED) value = result.payload; });
          if (loseResponse) return { outcome: "outcome_unknown", errorCode: "ACK_LOST" };
          return { outcome: "completed", value };
        }, retire: () => executor.retire() } });
      return peers.registerRoute(agent, harness.transport);
    };
    const lease = attach();
    const listed = await listCollaborationExecutionTargets(peers, controller, create(contract.ListCollaborationExecutionTargetsRequestSchema,
      { goalId: goal.id, callerLeadSessionId: a.leadSessionId }), signal(), () => {});
    const request = create(contract.ManagePairedWorkerRequestSchema, { goalId: goal.id, callerLeadSessionId: a.leadSessionId, operationId: "remote-create",
      command: { case: "open", value: { expectedGoalRevision: { value: goal.revision }, device: listed.devices[0]!.route, label: "Reviewer", role: "review", initialTask: "",
        project: { serverId: executionId, targetId: target.descriptor.id, targetRevision: { value: target.revision }, backendId: backend.id,
          backendGeneration: BigInt(backend.instanceGeneration), providerId: model.providerId, modelId: model.modelId, effort: "medium", ultrafastMode: true } } } });
    const leadProject = a.store.getTarget(goal.targetId);
    a.store.upsertTarget({ ...leadProject.descriptor, remoteWorkspace: { kind: "ssh", hostTargetId: goal.targetId, hostId: "ssh-lead", workspaceRoot: "/project" } }, leadProject.metadata);
    await expect(owner.manage(controller, request, signal())).rejects.toThrow("SSH host");
    expect(pairedWorkers(a.store, goal.id)).toHaveLength(0);
    a.store.upsertTarget(leadProject.descriptor, leadProject.metadata);
    const first = (await owner.manage(controller, request, signal())).worker!;
    expect(first.state).toBe("opening"); expect(a.store.findSession(first.sessionId)).toBeUndefined();
    expect(b.store.getSession(first.sessionId).descriptor).toMatchObject({ effort: "medium", fastMode: "ultrafast", permissionMode: "ask" });
    const opening = request.command.value as contract.OpenPairedWorker;
    await expect(owner.manage(controller, create(contract.ManagePairedWorkerRequestSchema, { ...request, operationId: "overlapping-open" }), signal()))
      .rejects.toMatchObject({ name: "CollaborationWorkerLabelConflictError", reason: "creating" });
    await expect(a.manager.createWorker(workerInput(goal.id, a.store.getCollaborationGoal(goal.id).revision, a.leadSessionId,
      { operationId: "local-overlapping-open", label: first.label.toUpperCase(), role: "review", assignment: "" })))
      .rejects.toMatchObject({ name: "CollaborationWorkerLabelConflictError", reason: "creating" });
    expect(pairedWorkers(a.store, goal.id)).toHaveLength(1);
    await expect(owner.manage(controller, create(contract.ManagePairedWorkerRequestSchema, { ...request, command: { case: "open", value: {
      ...opening, project: { ...opening.project!, ultrafastMode: false, fastMode: true }
    } } }), signal())).rejects.toThrow("already belongs to another request");
    expect(incomingPairedWorker(b.store, first.sessionId)).toMatchObject({ state: "ready", controllerDeviceId: controller.deviceId, controllerServerId: nodeId });
    expect(() => b.manager.createGoal({ operationId: "nested-goal", leadSessionId: first.sessionId,
      expectedSessionGeneration: b.store.getSession(first.sessionId).descriptor.binding.generation, title: "Nested", objective: "Unauthorized team" })).toThrow("nested Goal");
    peers.retireRoute(lease, "connection_closed"); await owner.close();
    owner = new PairedWorkerController(a.store, peers, a.manager, () => DEFAULT_COLLABORATION_SETTINGS, nodeId, a.host); loseResponse = false; attach();
    await vi.waitFor(() => expect(pairedWorkers(a.store, goal.id)[0]?.worker.state).toBe("ready"));
    expect((await owner.manage(controller, request, signal())).worker?.openedProfile).toMatchObject({
      workingDirectory: target.descriptor.workspaceRoot, effort: "medium", fastMode: false, ultrafastMode: true
    });
    expect(b.store.listSessions().filter(item => item.descriptor.id === first.sessionId)).toHaveLength(1);
    const changeRequest = (operationId: string, action: contract.PairedWorkerAction["action"]) =>
      create(contract.ManagePairedWorkerRequestSchema, { goalId: goal.id, callerLeadSessionId: a.leadSessionId, operationId,
        command: { case: "update", value: { workerId: first.workerId, expectedRevision: { value: pairedWorkers(a.store, goal.id)[0]!.revision }, action } } });
    const change = (operationId: string, action: contract.PairedWorkerAction["action"]) => owner.manage(controller, changeRequest(operationId, action), signal());
    const secondary = a.store.createConnection({ id: "second-lead-connection", deviceId: controller.deviceId,
      name: "Second connection on Lead computer", authKeyDigest: "second-lead-digest" });
    const blockPeerCall = (matches: (request: { kind: string; operationId?: string }) => boolean) => {
      let markEntered!: () => void, finish!: () => void;
      const entered = new Promise<void>(resolve => { markEntered = resolve; });
      const released = new Promise<void>(resolve => { finish = resolve; });
      beforePeerCall = async command => {
        if (command.action.case !== "invokeHostedAgent") return;
        if (!matches(JSON.parse(new TextDecoder().decode(command.action.value.requestBytes)))) return;
        markEntered(); await released;
      };
      cleanups.push(finish);
      return { entered, finish };
    };
    const interruptCheck = blockPeerCall(call => call.kind === "interrupt_target");
    const revokedRequest = changeRequest("revoked-interrupt", { case: "interrupt", value: "Updated assignment" });
    const revokedResult = expect(owner.manage(secondary, revokedRequest, signal())).rejects.toThrow(/revoked/u);
    await interruptCheck.entered;
    a.store.revokeConnection(secondary.id);
    interruptCheck.finish();
    await revokedResult;
    expect(a.store.findSetting("service", "paired-collaboration-operations-v1", revokedRequest.operationId)).toBeUndefined();
    expect(a.store.getConnection(controller.id).state).toBe("active");
    const sendCheck = blockPeerCall(call => call.kind === "send" && call.operationId === "original-assignment");
    const send = changeRequest("original-assignment", { case: "send", value: "Review the execution directory." });
    const firstObserver = new AbortController();
    const canceled = expect(owner.manage(controller, send, firstObserver.signal)).rejects.toThrow(/aborted/u);
    await sendCheck.entered;
    const secondObserver = owner.manage(controller, send, signal());
    firstObserver.abort();
    await canceled;
    sendCheck.finish();
    const sent = await secondObserver;
    beforePeerCall = undefined;
    expect(b.store.getQueueItem(sent.worker!.lastQueueItemId).sessionId).toBe(first.sessionId);
    const report = create(contract.ForwardPairedWorkerToolRequestSchema, { tool: "send_to_lead", workerId: first.workerId, workerSessionId: first.sessionId,
      goalId: goal.id, leadSessionId: goal.leadSessionId, executionServerId: executionId, requestId: "a".repeat(64), assignmentOperationId: "original-assignment",
      argumentsJson: new TextEncoder().encode(JSON.stringify({ worker_id: first.workerId, message: "Review finished." })) });
    const forward = (actor = agent, req = report) => owner.forward(actor, req, signal(), a.host, () => { throw Error("Unexpected read"); });
    expect(() => forward(different)).toThrow();
    expect(() => forward(agent, create(contract.ForwardPairedWorkerToolRequestSchema, { ...report, assignmentOperationId: "a-human-turn" })))
      .toThrow("The paired Worker no longer owns this assignment.");
    const tools = new CollaborationToolBridgeProvider({ store: b.store, manager: b.manager, paired: execution! });
    expect(tools.toolsForSession(first.sessionId).find(tool => tool.name === "send_to_lead")?.requiresNativeRoot).toBe(true);
    const leadTools = new CollaborationToolBridgeProvider({ store: a.store, manager: a.manager });
    const assigned = b.store.getQueueItem(sent.worker!.lastQueueItemId);
    await vi.waitFor(() => expect(["dispatching", "backend_accepted"]).toContain(b.store.getQueueItem(assigned.id).state));
    const turn = { sessionId: first.sessionId, targetId: target.descriptor.id, generation: b.store.getSession(first.sessionId).descriptor.binding.generation,
      inputQueueItem: { id: assigned.id, runId: assigned.runId, attemptId: assigned.attemptId! }, effectIdentity: report.requestId };
    const args = { worker_id: first.workerId, message: "Review finished." };
    expect((await tools.callTool("send_to_lead", args, signal(), turn)).isError).toBe(true);
    const query = { workerId: first.workerId, sessionId: first.sessionId, goalId: goal.id, leadSessionId: goal.leadSessionId,
      queueItemId: assigned.id, executionServerId: executionId, operationId: "original-assignment" };
    expect(execution!.settlement(nodeId, controller.deviceId, query)).toEqual({ ...query, state: "pending" });
    expect(() => execution!.settlement(nodeId, different.deviceId, query)).toThrow();
    expect(() => execution!.settlement(nodeId, controller.deviceId, { ...query, operationId: "other-input" })).toThrow();
    expect(() => execution!.settlement(nodeId, controller.deviceId, query, "other-desktop")).toThrow();
    execution!.bindBridge(async () => { throw new Error("Manual delivery outcome unknown"); });
    const rootInput = { ...turn, assertNativeRoot: () => {} };
    expect(await tools.callTool("send_to_lead", args, signal(), rootInput))
      .toMatchObject({ isError: true, structuredContent: { errorCode: "DELIVERY_UNKNOWN", message: expect.stringMatching(/before sending again/u) } });
    expect(a.store.listQueueItems({ sessionId: goal.leadSessionId })).toHaveLength(0);
    expect(new PairedWorkerExecution(executionId, settings, b.host).settlement(nodeId, controller.deviceId, query))
      .toEqual({ ...query, state: "manual", requestId: report.requestId });
    execution!.bindBridge(async req => {
      if (req.tool === "send_to_lead") {
        expect(req.requestSameTurn).toBe(true);
        expect(JSON.parse(new TextDecoder().decode(req.argumentsJson))).toEqual(args);
      }
      // The previous v1 controller reads the same argument bytes and ignores field 10.
      const oldRequest = create(contract.ForwardPairedWorkerToolRequestSchema, { ...req, requestSameTurn: false });
      const response = await owner.forward(agent, oldRequest, signal(), a.host, (tool, values, workerId, leadId) =>
        leadTools.readBoundLead(tool, values, workerId, leadId, a.host.isSessionActive(leadId)));
      return create(contract.ForwardPairedWorkerToolResponseSchema, { resultJson: response.resultJson });
    });
    expect((await tools.callTool("call_tool", { name: "lead_status", args: { worker_id: first.workerId } }, signal(), turn)).structuredContent)
      .toMatchObject({ data: { lead_session_id: goal.leadSessionId, worker_id: first.workerId } });
    const legacy = await tools.callTool("send_to_lead", { ...args, delivery: "steer" }, signal(), { ...turn, assertNativeRoot: () => {} });
    expect(legacy.isError).toBe(false);
    const queue = a.store.listQueueItems({ sessionId: goal.leadSessionId })[0]!;
    expect(legacy.structuredContent).toMatchObject({ data: { delivery: "queue", queue_item_id: queue.id, steer_fallback_reason: "STEER_UNSUPPORTED" } });
    const receipt = await forward();
    expect(receipt.reportReceiptId).toBeTruthy();
    expect(await forward()).toEqual(receipt);
    const originalReceipt = JSON.parse(new TextDecoder().decode(receipt.resultJson));
    for (const invalid of [
      { resultJson: new Uint8Array([0xff]) },
      { resultJson: receipt.resultJson, reportReceiptId: "different-assignment" },
      ...[{ worker_id: "another" }, { lead_session_id: "another" }, { queue_item_id: "another" }, { delivery: "steered" },
        { delivery: "unknown" }, { unrelated: "do not leak" }].map(patch => ({
          resultJson: new TextEncoder().encode(JSON.stringify({ ...originalReceipt, ...patch }))
        }))
    ]) {
      execution!.bindBridge(async () => create(contract.ForwardPairedWorkerToolResponseSchema, invalid));
      const unconfirmed = await tools.callTool("send_to_lead", args, signal(), rootInput);
      expect(unconfirmed).toMatchObject({ isError: true, structuredContent: { errorCode: "DELIVERY_UNKNOWN" } });
      expect(JSON.stringify(unconfirmed)).not.toContain("do not leak");
      expect(execution!.settlement(nodeId, controller.deviceId, query))
        .toMatchObject({ state: "manual", requestId: report.requestId });
    }
    execution!.bindBridge(async req => forward(agent, req));
    expect(await tools.callTool("send_to_lead", args, signal(), rootInput))
      .toMatchObject({ isError: false, structuredContent: { data: { queue_item_id: queue.id } } });
    expect(a.store.listQueueItems({ sessionId: goal.leadSessionId })).toHaveLength(1);
    finishTurn();
    const unknown = (await change("unconfirmed-assignment", { case: "send", value: "Unconfirmed manual report" })).worker!;
    const pending = b.store.getQueueItem(unknown.lastQueueItemId);
    await vi.waitFor(() => expect(["dispatching", "backend_accepted"]).toContain(b.store.getQueueItem(pending.id).state));
    const nativeReport = { ...turn, inputQueueItem: { id: pending.id, runId: pending.runId, attemptId: pending.attemptId! }, effectIdentity: "b".repeat(64), assertNativeRoot: () => {} };
    let originalReport!: contract.ForwardPairedWorkerToolRequest;
    execution!.bindBridge(async req => { originalReport = req; throw new Error("Report receipt unavailable"); });
    expect((await tools.callTool("send_to_lead", args, signal(), nativeReport)).isError).toBe(true);
    const newerRequestId = "c".repeat(64), marker = "paired-manual-report:" + pending.id;
    let duringRefusal: unknown;
    const refuse = vi.spyOn(a.host, "enqueueServiceInput").mockImplementationOnce(() => {
      duringRefusal = b.store.findSetting("service", first.sessionId, marker)?.value;
      throw new Error("Refused before queue admission.");
    });
    execution!.bindBridge(async req => forward(agent, req));
    try {
      const result = await tools.callTool("send_to_lead", args, signal(), { ...nativeReport, effectIdentity: newerRequestId });
      expect(result).toMatchObject({ isError: true, structuredContent: { errorCode: "REPORT_NOT_ADMITTED" } });
      expect(duringRefusal).toBe(newerRequestId);
      expect(b.store.findSetting("service", first.sessionId, marker)?.value).toBe(nativeReport.effectIdentity);
      expect(execution!.settlement(nodeId, controller.deviceId, { ...query, queueItemId: pending.id, operationId: "unconfirmed-assignment" }))
        .toMatchObject({ state: "manual", requestId: nativeReport.effectIdentity });
    } finally { refuse.mockRestore(); }
    finishUnknown();
    await vi.waitFor(() => expect(b.store.getRun(pending.runId).descriptor.state).toBe("completed"));
    await owner.close();
    const project = vi.spyOn(execution!, "settlement");
    owner = new PairedWorkerController(a.store, peers, a.manager, () => DEFAULT_COLLABORATION_SETTINGS, nodeId, a.host);
    await vi.waitFor(() => expect(project.mock.results.some(result => result.value.state === "manual" && result.value.operationId === "unconfirmed-assignment")).toBe(true));
    expect(a.store.listQueueItems({ sessionId: goal.leadSessionId })).toHaveLength(1);
    expect(forward(agent, originalReport)).toEqual(forward(agent, originalReport));
    expect(a.store.listQueueItems({ sessionId: goal.leadSessionId })).toHaveLength(2);
    const release = await change("remote-release", { case: "release", value: true });
    expect(release.worker?.state).toBe("released"); expect(() => forward()).toThrow();
    expect(incomingPairedWorker(b.store, first.sessionId)?.state).toBe("released");
    expect(b.store.getSession(first.sessionId).descriptor.archived).toBe(false);
    await expect(change("archive-after-release", { case: "archive", value: true })).rejects.toThrow();
    const second = create(contract.ManagePairedWorkerRequestSchema, { goalId: goal.id, callerLeadSessionId: a.leadSessionId, operationId: "another-open",
      command: { case: "open", value: { project: { ...opening.project!, ultrafastMode: false, fastMode: true },
        role: "review", label: "Archive me",
        expectedGoalRevision: { value: a.store.getCollaborationGoal(goal.id).revision },
        device: (await listCollaborationExecutionTargets(peers, controller, create(contract.ListCollaborationExecutionTargetsRequestSchema,
          { goalId: goal.id, callerLeadSessionId: a.leadSessionId }), signal(), () => {})).devices[0]!.route } } });
    // A v1 executor can confirm the original open without supporting the profile read.
    const oldExecutor = vi.spyOn(execution!, "openProfile").mockImplementation(() => { throw new Error("Unsupported observation"); });
    const archiveWorker = (await owner.manage(controller, second, signal())).worker!;
    expect(oldExecutor).toHaveBeenCalledOnce();
    expect(archiveWorker.state).toBe("ready");
    expect(archiveWorker.openedProfile).toBeUndefined();
    expect((await owner.manage(controller, second, signal())).worker).toEqual(archiveWorker);
    oldExecutor.mockRestore();
    expect(b.store.getSession(archiveWorker.sessionId).descriptor).toMatchObject({ effort: "medium", fastMode: true, permissionMode: "ask" });
    const archived = await owner.manage(controller, create(contract.ManagePairedWorkerRequestSchema, { goalId: goal.id, callerLeadSessionId: a.leadSessionId,
      operationId: "confirmed-archive", command: { case: "update", value: { workerId: archiveWorker.workerId, expectedRevision: archiveWorker.revision,
        action: { case: "archive", value: true } } } }), signal());
    expect(archived.worker?.state).toBe("archived"); expect(b.host.isSessionActive(archiveWorker.sessionId)).toBe(false);
    expect(b.store.getSession(archiveWorker.sessionId).descriptor.deletedAt).toBeUndefined();
    const replacement = await a.manager.createWorker(workerInput(goal.id, a.store.getCollaborationGoal(goal.id).revision, a.leadSessionId,
      { operationId: "local-reuses-remote-archived-name", label: archiveWorker.label, role: "review", assignment: "" }));
    expect(replacement.worker.sessionId).not.toBe(archiveWorker.sessionId);
    const reopen = (operationId: string) => owner.manage(controller, create(contract.ManagePairedWorkerRequestSchema, { ...second, operationId,
      command: { case: "open", value: { ...second.command.value as contract.OpenPairedWorker, label: archiveWorker.label.toUpperCase(),
        expectedGoalRevision: create(contract.RevisionSchema, { value: a.store.getCollaborationGoal(goal.id).revision }) } } }), signal());
    await expect(reopen("remote-collides-with-admitted-local")).rejects.toMatchObject({ name: "CollaborationWorkerLabelConflictError", reason: "duplicate" });
    const stopped = await a.manager.stopWorker({ operationId: "stop-local-replacement", workerId: replacement.worker.id, callerLeadSessionId: a.leadSessionId,
      expectedRevision: replacement.worker.revision, expectedSessionGeneration: replacement.worker.sessionGeneration });
    await a.manager.archiveWorker({ operationId: "archive-local-replacement", workerId: replacement.worker.id, callerLeadSessionId: a.leadSessionId,
      expectedRevision: stopped.worker.revision });
    const restoredWorker = (await reopen("remote-reuses-retired-local-label")).worker!;
    expect(restoredWorker).toMatchObject({ label: archiveWorker.label.toUpperCase(), state: "ready" });
    expect(pairedWorkers(a.store, goal.id)).toHaveLength(3);

    const restarting = new PairedWorkerExecution(executionId, settings, b.host);
    const startupBackend = b.store.getBackend(backend.id).descriptor;
    const replacementBackend = b.store.reserveBackendInstanceGeneration({ backendId: backend.id, adapterKind: backend.adapterKind });
    expect(b.store.publishBackendInstanceDescriptor({ descriptor: { ...startupBackend, instanceGeneration: replacementBackend.generation },
      expectedCurrentGeneration: startupBackend.instanceGeneration }).status).toBe("published");
    const interruptTarget = { kind: "interrupt_target" as const, goalId: goal.id, leadSessionId: goal.leadSessionId,
      executionServerId: executionId, workerId: restoredWorker.workerId, sessionId: restoredWorker.sessionId };
    expect(() => restarting.interruptPlan(nodeId, controller.deviceId, interruptTarget)).toThrow("authority changed");
    restarting.recoverAfterBackendStartup();
    expect(restarting.interruptPlan(nodeId, controller.deviceId, interruptTarget)).toEqual({ target: null });

    const releaseAfterRestart = create(contract.ManagePairedWorkerRequestSchema, {
      goalId: goal.id, callerLeadSessionId: a.leadSessionId, operationId: "release-before-execution-control-is-disabled",
      command: { case: "update", value: { workerId: restoredWorker.workerId, expectedRevision: restoredWorker.revision,
        action: { case: "release", value: true } } }
    });
    loseResponse = true;
    expect((await owner.manage(controller, releaseAfterRestart, signal())).worker?.state).toBe("releasing");
    expect(incomingPairedWorker(b.store, restoredWorker.sessionId)?.state).toBe("released");
    expect(activePairedWorkerCount(a.store, goal.id)).toBe(1);
    settings.update({ kind: "remote_control", enabled: false }, settings.snapshot().revision);
    loseResponse = false;
    const observedRelease = vi.spyOn(execution!, "commandReceipt");
    const recovered = (await owner.manage(controller, releaseAfterRestart, signal())).worker;
    expect(observedRelease).toHaveReturnedWith({ workerId: restoredWorker.workerId, sessionId: restoredWorker.sessionId,
      operationId: releaseAfterRestart.operationId, state: "released" });
    expect(recovered).toMatchObject({ workerId: restoredWorker.workerId, sessionId: restoredWorker.sessionId, state: "released" });
    expect(activePairedWorkerCount(a.store, goal.id)).toBe(0);
  });

  it("supports stop-only cross-machine Worker commands and ordered Goal end retirement", async () => {
    const bAdapter = new FakeBackendAdapter(PI_LIKE_PROFILE);
    const a = await createFixture(), b = await createFixture(DEFAULT_COLLABORATION_SETTINGS, bAdapter);
    const { goal } = a.manager.createGoal({ operationId: "paired-stop-goal", leadSessionId: a.leadSessionId, expectedSessionGeneration: a.leadGeneration,
      title: "Stop Team", objective: "Verify stop-only command and Goal end retirement." });
    const pair = (deviceId: string) => a.store.createConnection({ id: deviceId, deviceId, name: deviceId, authKeyDigest: deviceId,
      device: { defaultName: deviceId, kind: "service", platform: process.platform } });
    const controller = pair("owner-stop-device"), agent = pair("exec-stop-device"), foreign = pair("foreign-stop-device");
    a.store.setDeviceRemoteControlEnabled(agent.deviceId, true);
    const peers = new DevicePeerOwner({ store: a.store }), settings = new HostedAgentSettings(b.store);
    const target = b.store.getTarget("target-one"), backend = b.store.getBackend(target.descriptor.backendId).descriptor, model = backend.models[0]!;
    let updated = settings.update({ kind: "remote_control", enabled: true }, 0n);
    updated = settings.update({ kind: "provider", backendId: backend.id, providerId: model.providerId, enabled: true }, updated.revision);
    settings.update({ kind: "model_access", backendId: backend.id, providerId: model.providerId, modelIds: [model.modelId] }, updated.revision);
    const nodeId = "lead-stop-node", executionId = "exec-stop-node";
    const owner = new PairedWorkerController(a.store, peers, a.manager, () => DEFAULT_COLLABORATION_SETTINGS, nodeId, a.host);
    cleanups.push(async () => { await owner.close(); peers.shutdown(); });
    const signal = () => AbortSignal.timeout(10_000);
    const execution = new PairedWorkerExecution(executionId, settings, b.host);
    execution.recoverAfterBackendStartup();
    const port = withCollaborationWorkerCatalog({ invoke: async () => { throw Error("Unexpected catalog"); }, retire: async () => {} },
      executionId, settings, { owner: execution, controllerServerId: nodeId });
    const executor = new NodeDevicePeerAgentExecutor({ recentDirectoriesPath: join(target.descriptor.workspaceRoot, "recent.json"), nativeAgents: port });
    const harness = createInProcessDevicePeerHarness({ targetDeviceId: agent.deviceId, capabilities: ["files", "process", "native_agents", "collaboration_workers"],
      agent: { async handle(frame, active) {
        let value: contract.DevicePeerAgentResult["payload"] | undefined;
        await executor.execute(frame.payload as contract.DevicePeerCommand, active, async result => {
          if (result.phase === contract.DevicePeerResponsePhase.COMPLETED) value = result.payload;
        });
        return { outcome: "completed", value };
      }, retire: () => executor.retire() } });
    peers.registerRoute(agent, harness.transport);

    const listed = await listCollaborationExecutionTargets(peers, controller, create(contract.ListCollaborationExecutionTargetsRequestSchema,
      { goalId: goal.id, callerLeadSessionId: a.leadSessionId }), signal(), () => {});
    const opened = await owner.manage(controller, create(contract.ManagePairedWorkerRequestSchema, {
      goalId: goal.id, callerLeadSessionId: a.leadSessionId, operationId: "open-stop-worker",
      command: { case: "open", value: { expectedGoalRevision: { value: goal.revision }, device: listed.devices[0]!.route, label: "Builder", role: "developer", initialTask: "",
        project: { serverId: executionId, targetId: target.descriptor.id, targetRevision: { value: target.revision }, backendId: backend.id,
          backendGeneration: BigInt(backend.instanceGeneration), providerId: model.providerId, modelId: model.modelId } } }
    }), signal());
    const worker = opened.worker!;
    expect(worker.state).toBe("ready");

    // Stop while idle returns NOT_RUNNING without enqueuing a replacement message
    const idleStopReq = create(contract.ManagePairedWorkerRequestSchema, {
      goalId: goal.id, callerLeadSessionId: a.leadSessionId, operationId: "stop-when-idle",
      command: { case: "update", value: { workerId: worker.workerId, expectedRevision: worker.revision, action: { case: "stop", value: true } } }
    });
    const idleStop = await owner.manage(controller, idleStopReq, signal());
    expect(idleStop.interruptReceipt).toMatchObject({
      operationId: "stop-when-idle",
      queueItemId: "",
      stopOutcome: contract.CollaborationInterruptStopOutcome.NOT_RUNNING
    });
    expect(b.store.listQueueItems({ sessionId: worker.sessionId })).toHaveLength(0);
    // Replay returns the exact original stop receipt
    expect((await owner.manage(controller, idleStopReq, signal())).interruptReceipt).toEqual(idleStop.interruptReceipt);

    // Start an in-flight turn on the remote Worker and stop only the active turn
    vi.spyOn(bAdapter, "send").mockResolvedValueOnce(undefined);
    const sent = await owner.manage(controller, create(contract.ManagePairedWorkerRequestSchema, {
      goalId: goal.id, callerLeadSessionId: a.leadSessionId, operationId: "send-blocking-turn",
      command: { case: "update", value: { workerId: worker.workerId, expectedRevision: idleStop.worker!.revision, action: { case: "send", value: "Hold this turn" } } }
    }), signal());
    const runningItem = b.store.getQueueItem(sent.worker!.lastQueueItemId);
    await vi.waitFor(() => expect(b.store.getQueueItem(runningItem.id).state).toBe("backend_accepted"));

    expect(sent.worker!.lastInterrupt).toBeUndefined();
    const activeStop = await owner.manage(controller, create(contract.ManagePairedWorkerRequestSchema, {
      goalId: goal.id, callerLeadSessionId: a.leadSessionId, operationId: "stop-active-turn",
      command: { case: "update", value: { workerId: worker.workerId, expectedRevision: sent.worker!.revision, action: { case: "stop", value: true } } }
    }), signal());
    expect(activeStop.interruptReceipt).toMatchObject({
      operationId: "stop-active-turn",
      queueItemId: ""
    });
    expect([contract.CollaborationInterruptStopOutcome.STOPPED, contract.CollaborationInterruptStopOutcome.REQUESTED])
      .toContain(activeStop.interruptReceipt?.stopOutcome);
    expect(b.store.listQueueItems({ sessionId: worker.sessionId })).toHaveLength(1);
    await vi.waitFor(() => expect(["aborted", "failed"]).toContain(b.store.getRun(runningItem.runId).descriptor.state));

    // Foreign controller device cannot retire another device's paired Worker when ending Goal
    const currentGoalRev = a.store.getCollaborationGoal(goal.id).revision;
    await expect(a.manager.setGoalStatus({
      operationId: "foreign-end-goal",
      goalId: goal.id,
      callerLeadSessionId: a.leadSessionId,
      expectedRevision: currentGoalRev,
      status: "stopped",
      retirePairedWorkers: (options, check) => owner.retireGoalWorkers(foreign, options, check)
    })).rejects.toThrow("Release or archive the paired Workers");
    expect(a.store.getCollaborationGoal(goal.id).status).toBe("active");

    const retirement = vi.spyOn(owner, "manage");
    const ended = await a.manager.setGoalStatus({
      operationId: "owner-end-goal",
      goalId: goal.id,
      callerLeadSessionId: a.leadSessionId,
      expectedRevision: currentGoalRev,
      status: "stopped",
      retirePairedWorkers: (options, check) => owner.retireGoalWorkers(controller, options, check)
    });
    expect(ended.goal.status).toBe("stopped");
    expect(retirement.mock.calls.map(([actor, request]) => [actor.id, request.goalId,
      request.command.case === "update" && request.command.value.workerId,
      request.command.case === "update" && request.command.value.action.case])).toEqual([
      [controller.id, goal.id, worker.workerId, "stop"], [controller.id, goal.id, worker.workerId, "archive"]
    ]);
    expect(activePairedWorkerCount(a.store, goal.id)).toBe(0);
    expect(incomingPairedWorker(b.store, worker.sessionId)?.state).toBe("archived");
    expect(b.host.isSessionActive(worker.sessionId)).toBe(false);
  });

  it("blocks plugin and model group Worker routes for an SSH Lead before claiming a creation", async () => {
    const { manager, store, leadSessionId, leadGeneration } = await createFixture();
    const { goal } = manager.createGoal({ operationId: "ssh-goal", leadSessionId, expectedSessionGeneration: leadGeneration,
      title: "SSH", objective: "Keep SSH execution on the selected runtime." });
    const original = store.getTarget(goal.targetId);
    const engine = "plugin-acp-" + "a".repeat(32);
    const backend = store.getBackend(original.descriptor.backendId).descriptor;
    store.upsertBackend({ ...backend, id: engine, adapterKind: "plugin-acp" });
    store.upsertTarget({ ...original.descriptor, id: "plugin-project", backendId: engine }, original.metadata);
    store.upsertTarget({ ...original.descriptor, remoteWorkspace: { kind: "ssh", hostTargetId: goal.targetId,
      hostId: "ssh-lead", workspaceRoot: "/project" } }, original.metadata);
    const draft = workerInput(goal.id, goal.revision, leadSessionId, {
      operationId: "ssh-plugin", label: "Reviewer", role: "review", assignment: ""
    });
    await expect(manager.createWorker({ ...draft, route: { ...draft.route, targetId: "plugin-project" } })).rejects.toThrow("SSH");
    await expect(manager.createWorker({ ...draft, operationId: "ssh-group", taskModelGroupId: "group" })).rejects.toThrow("SSH");
    expect(store.findCollaborationWorkerByCreateOperation("ssh-plugin")).toBeUndefined();
    expect(store.findCollaborationWorkerByCreateOperation("ssh-group")).toBeUndefined();
  });

  it("previews a draft Worker without creating a Goal and fences its checkout, permission and project before reservation", async () => {
    const settings = { ...DEFAULT_COLLABORATION_SETTINGS, defaultWorkerPermissionMode: "ask" as "ask" | "auto" };
    const { manager, store, leadSessionId, leadGeneration } = await createFixture(settings, undefined, true);
    const client = createClient(CollaborationService, createRouterTransport(router => {
      router.service(CollaborationService, createCollaborationConnectService(manager, () => undefined));
    }));
    const target = store.getTarget("target-one"), { backendId, workspaceRoot, id: targetId } = target.descriptor;
    const lead = { targetId, backendId, expectedTargetRevision: toProtoRevision(target.revision),
      expectedBackendGeneration: BigInt(store.getBackend(backendId).descriptor.instanceGeneration) };
    const preview = (workspace = { createWorktree: false }) => client.previewCollaborationWorkerProject({ lead, targetId, workspace });
    const roster = { draftLead: lead, draftWorkerTargetId: targetId };
    expect((await client.listCollaborationPartners(roster)).partners).toEqual([]);
    await expect(client.listCollaborationPartners({ ...roster, leadSessionId })).rejects.toBeDefined();
    await expect(client.listCollaborationPartners({ ...roster, draftWorkerTargetId: "" })).rejects.toBeDefined();
    const git = (...args: string[]) => execFileSync("git", ["-c", "commit.gpgSign=false", ...args], { cwd: workspaceRoot, stdio: "pipe" });
    git("init");
    const commit = () => git("-c", "user.name=Worker", "-c", "user.email=worker@example.invalid", "commit", "--allow-empty", "-m", "source");
    commit();
    const base = await preview(), branch = await preview({ createWorktree: true });
    expect(base).toMatchObject({ targetId, backendId, defaultPermissionMode: PermissionMode.ASK });
    expect(branch.sourceCommit).toMatch(/^[a-f0-9]{40,64}$/u);
    expect(store.listCollaborationGoals({ leadSessionId })).toHaveLength(0);
    expect(store.listSessions({ includeArchived: true, includeDeleted: true })).toHaveLength(1);
    await expect(client.previewCollaborationWorkerProject({ lead, targetId,
      workspace: { createWorktree: false, workingDirectory: dirname(workspaceRoot) } })).rejects.toBeDefined();
    const { goal } = manager.createGoal({ operationId: "draft-goal", leadSessionId, expectedSessionGeneration: leadGeneration,
      title: "Team", objective: "Check the reviewed project." });
    const open = (operationId: string, expectedProjectFingerprint: string, createWorktree = false) => client.createCollaborationWorker({
      operationId, expectedProjectFingerprint, workspace: { createWorktree }, goalId: goal.id, callerLeadSessionId: leadSessionId,
      expectedGoalRevision: toProtoRevision(goal.revision), targetId, label: "Draft", role: "builder", permissionMode: PermissionMode.ASK
    });
    commit();
    await expect(open("stale-branch", branch.projectFingerprint, true)).rejects.toBeDefined();
    settings.defaultWorkerPermissionMode = "auto";
    await expect(open("stale-permission", base.projectFingerprint)).rejects.toBeDefined();
    settings.defaultWorkerPermissionMode = "ask";
    const created = await open("exact-worker", base.projectFingerprint);
    expect(created.worker?.sessionId).toBeTruthy();
    expect((await open("exact-worker", base.projectFingerprint)).worker?.workerId).toBe(created.worker?.workerId);
    store.upsertTarget({ ...target.descriptor, trusted: false }, target.metadata);
    await expect(preview()).rejects.toBeDefined();
    await expect(client.listCollaborationPartners(roster)).rejects.toBeDefined();
    await expect(open("stale-project", base.projectFingerprint)).rejects.toBeDefined();
    for (const id of ["stale-permission", "stale-branch", "stale-project"]) expect(store.findOperation(id)).toBeUndefined();
  });

  it("binds execution computer discovery to the active Lead and its trusted project revision", async () => {
    const { manager, store, leadSessionId, leadGeneration } = await createFixture();
    const { goal } = manager.createGoal({ operationId: "catalog-goal", leadSessionId, expectedSessionGeneration: leadGeneration,
      title: "Team", objective: "Select an execution computer." });
    const { worker } = await manager.createWorker(workerInput(goal.id, goal.revision, leadSessionId, {
      operationId: "catalog-worker", label: "Reviewer", role: "review", assignment: ""
    }));
    expect(() => manager.captureLeadForExecutionDevice(goal.id, worker.sessionId!)).toThrow("owning Lead");
    const current = manager.captureLeadForExecutionDevice(goal.id, leadSessionId);
    current();
    const target = store.getTarget(goal.targetId);
    store.upsertTarget({ ...target.descriptor, trusted: false }, target.metadata);
    expect(current).toThrow("no longer owns");
  });

  it.each([
    ["report", "retired", "new"], ["report", "rejected", "new"], ["report", "unknown", "new"],
    ["assignment", "retired", "new"], ["assignment", "rejected", "new"],
    ["assignment", "unknown", "new"], ["assignment", "independent", "new"],
    ["report", "retired", "selected"], ["report", "rejected", "selected"], ["report", "unknown", "selected"],
    ["assignment", "retired", "selected"], ["assignment", "rejected", "selected"],
    ["assignment", "unknown", "selected"], ["assignment", "independent", "selected"]
  ] as const)("keeps the original %s receipt when the native steer is %s (%s input)", async (direction, outcome, mode) => {
    let active: AdapterContext | undefined, captures = 0;
    const sent: string[] = [];
    const foreground = "Inspect the active task.";
    const adapter = new class extends FakeBackendAdapter {
      captureSteerTurnId(sessionId: string, owner: NativeTurnOwner) {
        if (active?.sessionId !== sessionId || active.inputQueueItemId !== owner.queueItemId || active.inputAttemptId !== owner.attemptId) return undefined;
        captures++;
        return outcome === "retired" && captures > 1 ? undefined : "original-foreground-turn";
      }
      override async send(input: PromptInput, context: AdapterContext) {
        if (input.text === foreground) { active = context; return; }
        sent.push(input.disposition);
        if (input.disposition === "steer") throw new JokoError({
          code: "NATIVE_STEER_NOT_ACTIVE", message: "The original turn ended.", phase: "dispatch",
          retryable: false, stateMayHaveChanged: outcome === "unknown", recovery: "Read the original queue receipt."
        });
        await super.send(input, context);
      }
    }(PI_LIKE_PROFILE);
    const { host, manager, store, leadSessionId, leadGeneration } = await createFixture(DEFAULT_COLLABORATION_SETTINGS, adapter);
    const { goal } = manager.createGoal({ operationId: "report-race-goal", leadSessionId, expectedSessionGeneration: leadGeneration,
      title: "Verify reports", objective: "Deliver each original input once." });
    const { worker } = await manager.createWorker(workerInput(goal.id, goal.revision, leadSessionId, {
      label: "Reviewer", role: "review", assignment: "", operationId: "report-race-worker" }));
    const receiver = direction === "report" ? leadSessionId : worker.sessionId!;
    const assignment = { goalId: goal.id, workerId: worker.id, callerLeadSessionId: leadSessionId, expectedSessionGeneration: worker.sessionGeneration!,
      expectedWorkerRevision: store.getCollaborationWorker(worker.id).revision };
    const originalId = direction === "assignment" && outcome !== "independent"
      ? (await manager.sendMessage({ ...assignment, operationId: "foreground-inspection", message: foreground })).dispatch.queueItemId!
      : host.enqueueServiceInput({ sessionId: receiver, source: "system", operationId: "foreground-inspection",
        prompt: { text: foreground, disposition: "prompt", images: [], files: [], mentions: [] } }).value.queueItemId;
    await vi.waitFor(() => expect(store.getQueueItem(originalId).state).toBe("backend_accepted"));
    const input = { ...assignment, callerWorkerSessionId: worker.sessionId!, expectedWorkerRevision: store.getCollaborationWorker(worker.id).revision,
      expectedWorkerSessionGeneration: worker.sessionGeneration!, operationId: "report-race-input", message: "Reviewed the task.", delivery: "steer" as const };
    const send = async (delivery: "queue" | "steer") => {
      if (direction === "report") {
        const { queueItemId } = manager.sendWorkerReport({ ...input, delivery });
        return { queueItemId, delivery: await manager.workerReportDelivery(worker.id, worker.sessionId!, queueItemId) };
      }
      const { dispatch } = await manager.sendMessage({ ...input, delivery });
      return { queueItemId: dispatch.queueItemId!, delivery: await manager.assignmentDelivery(dispatch) };
    };
    const selected = mode === "selected" ? await send("queue") : undefined;
    let message = input.message;
    if (selected && direction === "report") {
      message = "Reviewed the task and checked the result.";
      store.changeWorkerReport({ action: "update", operationId: "edit-report-before-selection", leadSessionId,
        goalId: goal.id, workerId: worker.id, workerSessionId: worker.sessionId!, ids: [selected.queueItemId], message });
    }
    const submit = async () => {
      if (!selected) return send("steer");
      const result = await manager.steerLeadQueueMessage({ operationId: "select-original-already-queued", goalId: goal.id, leadId: leadSessionId,
        ...(direction === "assignment" && { workerRef: worker.id }), queueItemId: selected.queueItemId }, () => {});
      return { queueItemId: result.queued_message_id, delivery: result.delivery };
    };
    const receipt = await submit();
    expect(receipt.delivery).toBe(outcome === "unknown" ? "dispatch_unknown" : selected ? "queued" : "queue");
    if (selected) expect(receipt.queueItemId).toBe(selected.queueItemId);
    const row = store.getQueueItem(receipt.queueItemId);
    expect(row).toMatchObject(outcome === "unknown" ? { state: "dispatch_unknown", disposition: "steer" } : { state: "accepted", disposition: "prompt" });
    if (direction === "report") expect(store.readQueuedReportOrigin(row.id)).toMatchObject({ workerId: worker.id, leadSessionId, body: message });
    else {
      expect(store.findCollaborationDispatchByQueueItem(row.id)).toMatchObject({ workerId: worker.id, callerLeadSessionId: leadSessionId, message: input.message });
      await expect(manager.sendMessage({ ...input, delivery: selected ? "steer" : "queue" })).rejects.toThrow("different collaboration input");
    }
    expect(await submit()).toEqual(receipt);
    expect(store.listQueueItems({ sessionId: receiver })).toHaveLength(2);
    expect(sent).toEqual(outcome === "retired" || outcome === "independent" ? [] : ["steer"]);
    await active!.emit({ type: "done", outcome: "completed" });
    if (outcome !== "unknown") {
      await vi.waitFor(() => expect(store.getQueueItem(row.id).state).toBe("completed"));
      expect(sent.filter(mode => mode === "prompt")).toHaveLength(1);
    } else {
      expect(store.getQueueItem(row.id).state).toBe("dispatch_unknown");
      expect(sent).toEqual(["steer"]);
    }
    if (selected) expect(await submit()).toEqual(receipt);
  });

  it("persists a worker report's exact service origin before publishing canonical lead input", async () => {
    const adapter = new class extends FakeBackendAdapter {
      override async send(input: PromptInput, context: AdapterContext): Promise<void> {
        await context.emit({ type: "message_complete", role: "user", blocks: [{ kind: "text", text: input.text }],
          collaborationReportOrigin: { goalId: "forged", workerId: "forged", leadSessionId: "forged", workerSessionId: "other", workerLabel: "Spoofed", body: "Spoofed" } });
        await super.send(input, context);
      }
    }(PI_LIKE_PROFILE);
    const fixture = await createFixture(DEFAULT_COLLABORATION_SETTINGS, adapter);
    const goal = fixture.manager.createGoal({ operationId: "report-goal", leadSessionId: fixture.leadSessionId,
      expectedSessionGeneration: fixture.leadGeneration, title: "Team", objective: "Coordinate work." }).goal;
    const { worker } = await fixture.manager.createWorker(workerInput(goal.id, goal.revision, fixture.leadSessionId, {
      operationId: "report-worker", label: "Developer", role: "developer", assignment: ""
    }));
    const input = { operationId: "worker-report", workerId: worker.id, callerWorkerSessionId: worker.sessionId!,
      expectedWorkerRevision: worker.revision, expectedWorkerSessionGeneration: worker.sessionGeneration!, message: "Completed the assigned work.\nConcrete evidence." };
    fixture.store.setQueuePaused({ sessionId: fixture.leadSessionId, paused: true, traceId: "pause-reports" });
    const report = fixture.manager.sendWorkerReport(input);
    const origin = { goalId: goal.id, workerId: worker.id, leadSessionId: fixture.leadSessionId,
      workerSessionId: worker.sessionId!, workerLabel: "Developer", body: input.message };
    expect(fixture.store.getOperation(input.operationId).body).toMatchObject({ collaborationReportOrigin: origin });
    expect(fixture.store.getQueueItem(report.queueItemId).body.text).toBe(`[From Developer]\n${input.message}`);
    const updated = "Completed the assigned work.\nVerified the result.";
    fixture.store.changeWorkerReport({ ...origin, ids: [report.queueItemId], action: "update", message: updated, operationId: "edit-report" });
    const replaced = fixture.manager.sendWorkerReport({ ...input, operationId: "second-report" });
    const other = fixture.store.getQueueItem(replaced.queueItemId);
    fixture.store.editQueueItem({ queueItemId: other.id, body: { ...other.body, text: "Owner replacement" }, traceId: "owner-edit" });
    fixture.store.setQueuePaused({ sessionId: fixture.leadSessionId, paused: false, traceId: "resume-reports" });
    fixture.host.requestQueueDrain(fixture.leadSessionId);
    await vi.waitFor(() => expect(fixture.store.listEvents({ sessionId: fixture.leadSessionId, order: "asc", limit: 1_000 })
      .filter(event => event.payload.type === "message_complete" && event.payload.role === "user")).toHaveLength(2));
    const events = fixture.store.listEvents({ sessionId: fixture.leadSessionId, order: "asc", limit: 1_000 });
    const messages = events.flatMap(event => event.payload.type === "message_complete" && event.payload.role === "user" ? [event.payload] : []);
    expect(messages[0]).toMatchObject({ acceptedInput: { text: "[From Developer]\n" + updated }, collaborationReportOrigin: { ...origin, body: updated } });
    expect(messages[1]).toMatchObject({ acceptedInput: { text: "Owner replacement" } });
    expect(messages[1]?.collaborationReportOrigin).toBeUndefined();
    expect(fixture.store.getOperation(input.operationId).body).toMatchObject({ collaborationReportOrigin: origin });
    expect(events.filter(event => event.payload.type === "message_complete" && event.payload.role === "assistant")
      .every(event => event.payload.type === "message_complete" && event.payload.collaborationReportOrigin === undefined)).toBe(true);
    expect(() => fixture.manager.sendWorkerReport({ ...input, operationId: "report-impostor", callerWorkerSessionId: fixture.leadSessionId })).toThrow("selected worker");
    expect(() => fixture.host.enqueueServiceInput({ operationId: "report-forged-target", sessionId: worker.sessionId!, source: "system",
      originSessionId: fixture.leadSessionId, collaborationReportOrigin: origin,
      prompt: { text: input.message, images: [], files: [], mentions: [], disposition: "prompt" } })).toThrow("original worker and lead");
  });
  it.each(["trust revoked", "Backend instance replaced", "Worker released"])("fences new reports at Queue admission after %s", async change => {
    const fixture = await createFixture();
    const { store, manager, leadSessionId } = fixture;
    const goal = manager.createGoal({ operationId: "bound-goal", leadSessionId,
      expectedSessionGeneration: fixture.leadGeneration, title: "Team", objective: "Check report ownership." }).goal;
    const { worker } = await manager.createWorker(workerInput(goal.id, goal.revision, leadSessionId, {
      operationId: "bound-worker", label: "Reviewer", role: "review", assignment: ""
    }));
    const send = (operationId: string) => manager.sendWorkerReport({ operationId, workerId: worker.id, callerWorkerSessionId: worker.sessionId!,
      expectedWorkerRevision: store.getCollaborationWorker(worker.id).revision, expectedWorkerSessionGeneration: worker.sessionGeneration!, message: "Ready." });
    const lead = store.getSession(leadSessionId).descriptor;
    // The Goal follows a resumed generation of the same product Lead Session.
    const resumed = store.updateSession(leadSessionId, { binding: { ...lead.binding, generation: lead.binding.generation + 1 } });
    expect(manager.leadForWorkerRead(worker.id, worker.sessionId!)).toMatchObject({
      sessionId: leadSessionId, generation: resumed.descriptor.binding.generation
    });
    const receipt = send("report-current");
    expect(send("report-current")).toEqual(receipt);
    if (change === "trust revoked") {
      const target = store.getTarget(lead.targetId);
      store.upsertTarget({ ...target.descriptor, trusted: false }, target.metadata);
    } else if (change === "Backend instance replaced") {
      const backend = store.getBackend(lead.backendId).descriptor;
      const successor = store.reserveBackendInstanceGeneration({ backendId: backend.id, adapterKind: backend.adapterKind });
      expect(store.publishBackendInstanceDescriptor({ descriptor: { ...backend, instanceGeneration: successor.generation },
        expectedCurrentGeneration: backend.instanceGeneration }).status).toBe("published");
    } else {
      await manager.releaseWorker({ operationId: "release-bound-worker", workerId: worker.id, callerLeadSessionId: leadSessionId,
        expectedRevision: store.getCollaborationWorker(worker.id).revision, expectedSessionGeneration: worker.sessionGeneration! });
    }
    expect(() => send("report-stale")).toThrow();
    expect(store.listQueueItems({ sessionId: leadSessionId }).map(item => item.id)).toEqual([receipt.queueItemId]);
  });
  it("authorizes a saved PR watch only for the current local worker and never grants general script reads", async () => {
    const { store, host, manager, leadSessionId, leadGeneration } = await createFixture();
    const goal = manager.createGoal({ operationId: "pr-goal", leadSessionId, expectedSessionGeneration: leadGeneration,
      title: "PR review", objective: "Track the pull request." }).goal;
    const { worker } = await manager.createWorker(workerInput(goal.id, goal.revision, leadSessionId, {
      operationId: "pr-worker", label: "Reviewer", role: "review", assignment: ""
    }));
    const current = () => store.getSession(worker.sessionId!);
    const canWatch = () => host.canFollowPullRequestInTask(current(), "schedule");
    expect(host.canFollowPullRequestInTask(current())).toBe(false);
    expect(canWatch()).toBe(true);
    const watch = store.upsertSchedule({
      id: "worker-watch", name: "Review PR", kind: "manual", timezone: "UTC", enabled: true,
      sessionMode: "bound", sessionId: worker.sessionId!, targetId: worker.targetId, backendId: worker.backendId,
      prompt: { text: "Check PR", images: [], files: [], mentions: [], disposition: "prompt" },
      overlapPolicy: "skip", misfirePolicy: "skip",
      executionSnapshot: { useWorktree: false, refreshWorktreeRemote: false, scheduler: { format: 1, silentWhenIdle: false, notify: { desktop: false }, executionMode: "agent",
        followPullRequest: { url: "https://github.com/acme/app/pull/42", change: "any" } } }
    });
    const authority = new SchedulePullRequestAuthorization(store, host, Date.now);
    const { reference } = authority.current(watch.id)!;
    const grant = authority.authorize(watch.id, reference)!;
    expect(authority.isCurrent(grant, reference)).toBe(true);
    expect(authority.authorize(watch.id, { ...reference, webUrl: "https://github.com/acme/app/pull/43" })).toBeUndefined();
    expect(() => host.enqueueScheduledInput({ operationId: "elevated-watch",
      schedule: { ...watch, executionSnapshot: { ...watch.executionSnapshot as object, permissionMode: "bypassPermissions" } },
      sessionId: worker.sessionId!, scheduledAt: Date.now(), pullRequestUrl: reference.webUrl })).toThrow(/permission mode/);
    store.updateSession(leadSessionId, { archived: true });
    expect(canWatch()).toBe(false);
    expect(authority.isCurrent(grant, reference)).toBe(false);
    store.updateSession(leadSessionId, { archived: false });
    expect(canWatch()).toBe(true);
    const released = await manager.releaseWorker({ operationId: "pr-release", workerId: worker.id, callerLeadSessionId: leadSessionId,
      expectedRevision: worker.revision, expectedSessionGeneration: worker.sessionGeneration! });
    expect(released.worker.runtimeReleased).toBe(true);
    expect(canWatch()).toBe(false);
    expect(authority.isCurrent(grant, reference)).toBe(false);
    expect(() => host.enqueueScheduledInput({ operationId: "released-watch", schedule: watch, sessionId: worker.sessionId!,
      scheduledAt: Date.now(), pullRequestUrl: reference.webUrl })).toThrow(/lost its original task/);
    expect(store.listQueueItems({ sessionId: worker.sessionId! })).toEqual([]);
    expect(host.canFollowPullRequestInTask(current())).toBe(false);
  });

  it.each(["skip", "run"] as const)("prechecks a busy local worker's independent PR gate and preserves the %s decision", async decision => {
    const { store, host, manager, leadSessionId, leadGeneration } = await createFixture();
    const goal = manager.createGoal({ operationId: "watch-goal", leadSessionId, expectedSessionGeneration: leadGeneration,
      title: "PR follow", objective: "Review changes." }).goal;
    const { worker } = await manager.createWorker(workerInput(goal.id, goal.revision, leadSessionId, {
      operationId: "watch-worker", label: "Reviewer", role: "review", assignment: ""
    }));
    const url = "https://github.com/acme/app/pull/42";
    const file = join(store.getTarget(worker.targetId).descriptor.workspaceRoot, "pr-heartbeat-gate.mjs");
    const watch = store.upsertSchedule({
      id: "busy-watch", name: "Review PR", kind: "manual", timezone: "UTC", enabled: true,
      sessionMode: "bound", sessionId: worker.sessionId!, targetId: worker.targetId, backendId: worker.backendId,
      prompt: { text: "Check PR", images: [], files: [], mentions: [], disposition: "prompt" },
      overlapPolicy: "skip", misfirePolicy: "skip",
      executionSnapshot: { useWorktree: false, refreshWorktreeRemote: false, scheduler: { format: 1, silentWhenIdle: false, notify: { desktop: false }, executionMode: "agent",
        preRunHook: { filePath: "", command: `joko-node "${file}" ${url} --json` }, followPullRequest: { url, change: "any" } } }
    });
    const busy = vi.spyOn(host, "assertSessionLifecycleIdle").mockImplementation(() => { throw new Error("busy"); });
    const enqueue = vi.spyOn(host, "enqueueScheduledInput");
    let clock = Date.now(), draft = true;
    const checks: string[] = [];
    const coordinator = new ScheduleCoordinator(store, host, {
      now: () => clock, tickMs: 60_000, heartbeatLeaseMs: 24 * 60 * 60_000,
      pullRequestProviders: () => [{ capability: "code-host.pull-request", supports: () => true, minimumTimeToLiveMs: 60_000,
        getPullRequest: async () => ({ state: "open", draft, title: "Review", headBranch: "review", activity: { headSha: "abc123" } }) }],
      executePreRunHook: async input => {
        expect(input.cwd).toBeUndefined();
        expect(input.independentPullRequestUrl).toBe(url);
        expect(input.stdinPayload.workingDir).toBeUndefined();
        checks.push(input.stdinPayload.runId);
        return { status: decision === "run" ? "passed" : "skipped", decision, exitCode: decision === "run" ? 0 : 2,
          durationMs: 1, stdout: "", stderr: "", stdoutTruncated: false, stderrTruncated: false, timedOut: false, aborted: false };
      }
    });
    cleanups.push(() => coordinator.stop());
    const state = () => store.findSetting<{ pending?: { operationId: string; retryAt?: number } }>(
      "service", watch.id, SCHEDULE_PULL_REQUEST_WATCH_SETTING_KEY)?.value;
    coordinator.start();
    await vi.waitFor(() => expect(state()).toBeDefined());
    draft = false;
    clock += 65_000;
    await coordinator.tick();
    await vi.waitFor(() => expect(checks).toHaveLength(1));
    expect(enqueue).not.toHaveBeenCalled();
    expect(store.listQueueItems({ sessionId: worker.sessionId! })).toEqual([]);
    if (decision === "skip") {
      expect(store.listScheduleRuns(watch.id)).toMatchObject([{ status: "skipped" }]);
      expect(state()?.pending).toBeFalsy();
    } else {
      const pending = state()?.pending;
      expect(pending?.retryAt).toBeGreaterThan(clock);
      expect(store.listScheduleRuns(watch.id)).toEqual([]);
      busy.mockRestore();
      clock = pending!.retryAt!;
      await coordinator.tick();
      await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
      expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ sessionId: worker.sessionId, operationId: pending!.operationId }));
      expect(checks).toEqual([checks[0], checks[0]]);
      expect(state()?.pending).toBeFalsy();
      await vi.waitFor(() => expect(store.listScheduleRuns(watch.id)).toMatchObject([{ runId: checks[0], status: "success" }]));
      expect(store.listQueueItems({ sessionId: worker.sessionId! })).toMatchObject([{ operationId: pending!.operationId, state: "completed" }]);
    }
  });

  it("creates a ready worker with no initial input and never dispatches edited metadata during recovery", async () => {
    const fixture = await createFixture();
    const goal = fixture.manager.createGoal({ operationId: "ready-goal", leadSessionId: fixture.leadSessionId,
      expectedSessionGeneration: fixture.leadGeneration, title: "Task team", objective: "Collaborate on the lead task." }).goal;
    const created = await fixture.manager.createWorker(workerInput(goal.id, goal.revision, fixture.leadSessionId, {
      operationId: "ready-worker", label: "Developer", role: "developer", assignment: ""
    }));
    expect(created.worker).toMatchObject({ status: "idle", assignment: "", runtimeReleased: false });
    expect(fixture.store.listCollaborationDispatches({ workerId: created.worker.id })).toEqual([]);
    expect(fixture.store.listQueueItems({ sessionId: created.worker.sessionId! })).toEqual([]);
    fixture.manager.updateWorker({ operationId: "ready-worker-note", workerId: created.worker.id,
      callerLeadSessionId: fixture.leadSessionId, expectedRevision: created.worker.revision, assignment: "Updated role notes." });
    await fixture.manager.close();
    const recovered = new CollaborationGoalManager({ store: fixture.store, sessionHost: fixture.host,
      readSettings: () => DEFAULT_COLLABORATION_SETTINGS });
    fixture.managers.push(recovered); await recovered.initialize();
    const worker = recovered.getTree(goal.id).workers[0]!;
    expect(worker.assignment).toBe("Updated role notes.");
    expect(recovered.initialTaskReceipt(worker)).toEqual({ state: "none" });
    expect(fixture.store.listCollaborationDispatches({ workerId: worker.id })).toEqual([]);
    await recovered.sendMessage({ operationId: "ready-worker-explicit-message", goalId: goal.id, workerId: worker.id,
      callerLeadSessionId: fixture.leadSessionId, expectedWorkerRevision: worker.revision,
      expectedSessionGeneration: worker.sessionGeneration!, message: "Run the requested verification." });
    expect(fixture.store.listCollaborationDispatches({ workerId: worker.id })).toMatchObject([{ message: "Run the requested verification." }]);
  });
  it("creates a durable Goal and worker, then admits the initial assignment through the exact worker Queue", async () => {
    const fixture = await createFixture();
    const goal = fixture.manager.createGoal({
      operationId: "goal-create-one",
      leadSessionId: fixture.leadSessionId,
      expectedSessionGeneration: fixture.leadGeneration,
      title: "Ship the release",
      objective: "Complete the release with independently verifiable evidence."
    }).goal;

    const created = await fixture.manager.createWorker(workerInput(goal.id, goal.revision, fixture.leadSessionId, {
      operationId: "worker-create-one",
      label: "Verifier",
      role: "verification",
      assignment: "Run the focused verification and report concrete evidence."
    }));

    expect(created.worker).toMatchObject({
      goalId: goal.id,
      label: "Verifier",
      role: "verification",
      assignment: "Run the focused verification and report concrete evidence.",
      runtimeReleased: false
    });
    expect(created.worker.sessionId).toBeDefined();
    expect(created.worker.sessionGeneration).toBe(1);
    const dispatches = fixture.store.listCollaborationDispatches({ workerId: created.worker.id });
    expect(dispatches).toHaveLength(1);
    expect(dispatches[0]).toMatchObject({
      goalId: goal.id,
      workerId: created.worker.id,
      message: created.worker.assignment,
      status: "queued"
    });
    const queueItem = fixture.store.getQueueItem(dispatches[0]!.queueItemId!);
    expect(queueItem).toMatchObject({
      sessionId: created.worker.sessionId,
      operationId: dispatches[0]!.operationId,
      body: { text: created.worker.assignment }
    });
    expect(fixture.store.getOperation(dispatches[0]!.operationId).status).toBe("completed");
    expect(fixture.store.getOperation(dispatches[0]!.operationId).body).toMatchObject({ taskMessageOrigin: {
      senderSessionId: fixture.leadSessionId, senderSessionTitle: "Lead"
    } });
    await vi.waitFor(() => expect(fixture.manager.initialTaskReceipt(created.worker)).toEqual({ state: "delivered" }));

    await vi.waitFor(() => {
      expect(["idle", "completed"]).toContain(fixture.manager.getTree(goal.id).workers[0]!.status);
    });
  });

  it("rejects the hard-limit worker before another native Session is created and restores admitted workers after restart", async () => {
    const settings = {
      ...DEFAULT_COLLABORATION_SETTINGS,
      workerSoftLimit: 1,
      workerHardLimit: 1
    };
    const fixture = await createFixture(settings);
    const goal = fixture.manager.createGoal({
      operationId: "goal-hard-limit",
      leadSessionId: fixture.leadSessionId,
      expectedSessionGeneration: fixture.leadGeneration,
      title: "Bounded work",
      objective: "Never exceed the configured worker capacity."
    }).goal;
    const first = await fixture.manager.createWorker(workerInput(
      goal.id,
      goal.revision,
      fixture.leadSessionId,
      { operationId: "worker-hard-limit-first", label: "One", role: "builder", assignment: "Build one." }
    ));
    expect(first.worker.softLimitWarning).toBe(true);
    const sessionCount = fixture.store.listSessions({ includeArchived: true, includeDeleted: true }).length;

    const currentGoal = fixture.manager.getTree(goal.id).goal;
    await expect(fixture.manager.createWorker(workerInput(
      goal.id,
      currentGoal.revision,
      fixture.leadSessionId,
      { operationId: "worker-hard-limit-second", label: "Two", role: "builder", assignment: "Build two." }
    ))).rejects.toBeInstanceOf(WorkerHardLimitError);
    const client = createClient(CollaborationService, createRouterTransport(router => {
      router.service(CollaborationService, createCollaborationConnectService(fixture.manager, () => undefined));
    }));
    const rejected = await client.createCollaborationWorker({ operationId: "worker-hard-limit-connect", goalId: goal.id,
      callerLeadSessionId: fixture.leadSessionId, expectedGoalRevision: toProtoRevision(currentGoal.revision),
      targetId: "target-one", label: "Three", role: "builder", permissionMode: PermissionMode.ASK }).catch(ConnectError.from);
    expect(rejected).toMatchObject({ code: Code.ResourceExhausted });
    expect(ConnectError.from(rejected).findDetails(ErrorInfoSchema)).toMatchObject([{ code: COLLABORATION_WORKER_HARD_LIMIT_CODE }]);
    expect(fixture.store.findOperation("worker-hard-limit-connect")).toBeUndefined();
    expect(fixture.store.listSessions({ includeArchived: true, includeDeleted: true })).toHaveLength(sessionCount);
    expect(fixture.store.findOperation("worker-hard-limit-second")).toBeUndefined();

    await fixture.manager.close();
    const recovered = new CollaborationGoalManager({
      store: fixture.store,
      sessionHost: fixture.host,
      readSettings: () => settings
    });
    fixture.managers.push(recovered);
    await recovered.initialize();
    const tree = recovered.getTree(goal.id);
    expect(tree.workers).toHaveLength(1);
    expect(tree.workers[0]).toMatchObject({
      id: first.worker.id,
      sessionId: first.worker.sessionId,
      softLimitWarning: true
    });
    await expect(recovered.createWorker(workerInput(
      goal.id,
      tree.goal.revision,
      fixture.leadSessionId,
      { operationId: "worker-hard-limit-after-restart", label: "Three", role: "builder", assignment: "Build three." }
    ))).rejects.toBeInstanceOf(WorkerHardLimitError);
  });

  it("keeps collaboration Queue edits, cancellation, and contiguous merge revision-fenced and atomic", async () => {
    const fixture = await createFixture();
    const goal = fixture.manager.createGoal({
      operationId: "goal-queue",
      leadSessionId: fixture.leadSessionId,
      expectedSessionGeneration: fixture.leadGeneration,
      title: "Queue work",
      objective: "Coordinate a deterministic pending work queue."
    }).goal;
    const created = await fixture.manager.createWorker(workerInput(
      goal.id,
      goal.revision,
      fixture.leadSessionId,
      { operationId: "worker-queue", label: "Queue owner", role: "builder", assignment: "Finish setup." }
    ));
    const workerSessionId = created.worker.sessionId!;
    await vi.waitFor(() => {
      const initial = fixture.store.listCollaborationDispatches({ workerId: created.worker.id })[0]!;
      expect(["completed", "failed", "cancelled"]).toContain(
        fixture.store.getQueueItem(initial.queueItemId!).state
      );
    });
    fixture.store.setQueuePaused({
      sessionId: workerSessionId,
      paused: true,
      reason: "test deterministic merge",
      traceId: "collaboration-test:pause"
    });

    const send = async (operationId: string, message: string, images?: Parameters<typeof fixture.manager.sendMessage>[0]["images"]) => {
      const worker = fixture.store.getCollaborationWorker(created.worker.id);
      return (await fixture.manager.sendMessage({
        operationId,
        goalId: goal.id,
        workerId: worker.id,
        callerLeadSessionId: fixture.leadSessionId,
        expectedWorkerRevision: worker.revision,
        expectedSessionGeneration: worker.sessionGeneration!,
        message,
        ...(images === undefined ? {} : { images })
      })).dispatch;
    };
    let first = await send("queue-send-one", "one");
    const second = await send("queue-send-two", "two");
    const staged = await fixture.artifacts.ingestBytes(Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64"),
      { fileName: "merge-fixture.gif", mimeType: "image/gif", expiresAt: Date.now() + 60_000 });
    const blob = fixture.store.getArtifact(staged.id).blob;
    const third = await send("queue-send-three", "three", { digest: operationBodyHash([blob]), assertCurrent: () => undefined,
      stage: async () => ({ images: [{ blob }], release: () => fixture.store.releaseArtifactStaging([blob.id]) }) });
    expect([first, second, third].map((dispatch) =>
      fixture.store.getQueueItem(dispatch.queueItemId!).state)).toEqual(["accepted", "accepted", "accepted"]);

    first = fixture.manager.editDispatch({
      operationId: "queue-edit-one",
      dispatchId: first.id,
      callerLeadSessionId: fixture.leadSessionId,
      expectedDispatchRevision: first.revision,
      expectedQueueRevision: fixture.store.getQueueItem(first.queueItemId!).revision,
      message: "one edited"
    }).dispatch;
    const merged = fixture.manager.mergeDispatches({
      operationId: "queue-merge-one-two",
      goalId: goal.id,
      workerId: created.worker.id,
      callerLeadSessionId: fixture.leadSessionId,
      dispatches: [first, second].map((dispatch) => ({
        dispatchId: dispatch.id,
        expectedDispatchRevision: dispatch.revision,
        expectedQueueRevision: fixture.store.getQueueItem(dispatch.queueItemId!).revision
      }))
    }).dispatches;
    expect(merged).toEqual([
      expect.objectContaining({ id: first.id, message: "one edited\n\ntwo", status: "queued" }),
      expect.objectContaining({ id: second.id, status: "merged", mergedIntoDispatchId: first.id })
    ]);
    expect(fixture.store.getQueueItem(first.queueItemId!)).toMatchObject({
      state: "accepted",
      body: { text: "one edited\n\ntwo" }
    });
    expect(fixture.store.getQueueItem(second.queueItemId!).state).toBe("cancelled");
    expect(() => fixture.manager.mergeDispatches({
      operationId: "queue-merge-with-images", goalId: goal.id, workerId: created.worker.id, callerLeadSessionId: fixture.leadSessionId,
      dispatches: [merged[0]!, third].map(dispatch => ({ dispatchId: dispatch.id, expectedDispatchRevision: dispatch.revision,
        expectedQueueRevision: fixture.store.getQueueItem(dispatch.queueItemId!).revision }))
    })).toThrow("cannot discard images");
    expect(fixture.store.getQueueItem(third.queueItemId!)).toMatchObject({ state: "accepted", body: { images: [{ blob }] } });

    const cancelled = fixture.manager.cancelDispatch({
      operationId: "queue-cancel-three",
      dispatchId: third.id,
      callerLeadSessionId: fixture.leadSessionId,
      expectedDispatchRevision: third.revision,
      expectedQueueRevision: fixture.store.getQueueItem(third.queueItemId!).revision
    }).dispatch;
    expect(cancelled.status).toBe("cancelled");
    expect(fixture.store.getQueueItem(third.queueItemId!).state).toBe("cancelled");
  });

  it("persists an interrupt replacement before cancelling older pending collaboration work and replays it exactly", async () => {
    const fixture = await createFixture();
    const goal = fixture.manager.createGoal({
      operationId: "goal-interrupt",
      leadSessionId: fixture.leadSessionId,
      expectedSessionGeneration: fixture.leadGeneration,
      title: "Interrupt work",
      objective: "Replace obsolete queued work without losing the replacement."
    }).goal;
    const created = await fixture.manager.createWorker(workerInput(
      goal.id,
      goal.revision,
      fixture.leadSessionId,
      { operationId: "worker-interrupt", label: "Interruptible", role: "builder", assignment: "Finish setup." }
    ));
    await vi.waitFor(() => {
      expect(fixture.store.listRuns({ sessionId: created.worker.sessionId!, activeOnly: true })).toHaveLength(0);
    });
    fixture.store.setQueuePaused({
      sessionId: created.worker.sessionId!,
      paused: true,
      reason: "test interrupt ordering",
      traceId: "collaboration-test:interrupt-pause"
    });
    const independentRunId = "interrupt-independent-user-run";
    fixture.store.createRun({ id: independentRunId, sessionId: created.worker.sessionId!, source: "user", state: "running", createdAt: Date.now() });
    const abort = vi.spyOn(fixture.host, "abort");
    const send = async (operationId: string, message: string) => {
      const worker = fixture.store.getCollaborationWorker(created.worker.id);
      return (await fixture.manager.sendMessage({
        operationId,
        goalId: goal.id,
        workerId: worker.id,
        callerLeadSessionId: fixture.leadSessionId,
        expectedWorkerRevision: worker.revision,
        expectedSessionGeneration: worker.sessionGeneration!,
        message
      })).dispatch;
    };
    const obsoleteOne = await send("interrupt-obsolete-one", "obsolete one");
    const obsoleteTwo = await send("interrupt-obsolete-two", "obsolete two");
    const worker = fixture.store.getCollaborationWorker(created.worker.id);
    const interruptInput = {
      operationId: "interrupt-replacement",
      goalId: goal.id,
      workerId: worker.id,
      callerLeadSessionId: fixture.leadSessionId,
      expectedWorkerRevision: worker.revision,
      expectedSessionGeneration: worker.sessionGeneration!,
      message: "replacement instruction"
    };
    const interrupted = await fixture.manager.interruptWorker(interruptInput);
    expect(interrupted.stopOutcome).toBe("not_running");
    expect(abort).not.toHaveBeenCalled();
    expect(fixture.store.getRun(independentRunId).descriptor.state).toBe("running");
    expect(fixture.store.getQueueItem(obsoleteOne.queueItemId!).state).toBe("cancelled");
    expect(fixture.store.getQueueItem(obsoleteTwo.queueItemId!).state).toBe("cancelled");
    expect(fixture.store.getQueueItem(interrupted.dispatch.queueItemId!)).toMatchObject({
      state: "accepted",
      body: { text: "replacement instruction" }
    });
    expect(fixture.store.listQueueItems({
      sessionId: worker.sessionId!,
      states: ["accepted"]
    }).map((item) => item.id)).toEqual([interrupted.dispatch.queueItemId]);

    const replay = await fixture.manager.interruptWorker(interruptInput);
    expect(replay).toMatchObject({
      dispatch: { id: interrupted.dispatch.id },
      stopOutcome: "not_running"
    });
    await expect(fixture.manager.interruptWorker({
      ...interruptInput,
      message: "different replacement"
    })).rejects.toThrow(/different collaboration input or authority/u);
  });

  it("refreshes runtime generations across release and wake, then stops and archives the durable worker task", async ({ signal, onTestFailed, onTestFinished }) => {
    const startedAt = performance.now();
    let phase = "fixture";
    const completedPhases: Array<{ phase: string; elapsedMs: number }> = [];
    const advance = (next: string) => {
      completedPhases.push({ phase, elapsedMs: Math.round(performance.now() - startedAt) });
      phase = next;
    };
    const snapshot = () => ({ phase, elapsedMs: Math.round(performance.now() - startedAt), completedPhases: [...completedPhases] });
    let aborted: ReturnType<typeof snapshot> | undefined;
    const captureAbort = () => { aborted ??= snapshot(); };
    signal.addEventListener("abort", captureAbort, { once: true });
    onTestFinished(() => signal.removeEventListener("abort", captureAbort));
    onTestFailed(() => {
      try { console.error("[worker-lifecycle-boundary]", JSON.stringify(aborted ?? snapshot())); }
      catch { /* Diagnostic failure must not replace the original assertion. */ }
    });
    const fixture = await createFixture();
    advance("goal");
    const goal = fixture.manager.createGoal({
      operationId: "goal-lifecycle",
      leadSessionId: fixture.leadSessionId,
      expectedSessionGeneration: fixture.leadGeneration,
      title: "Lifecycle work",
      objective: "Exercise worker release, wake, stop, and archive."
    }).goal;
    advance("create-worker");
    const created = await fixture.manager.createWorker(workerInput(
      goal.id,
      goal.revision,
      fixture.leadSessionId,
      { operationId: "worker-lifecycle", label: "Lifecycle", role: "operator", assignment: "Finish setup." }
    ));
    advance("initial-settlement");
    await vi.waitFor(() => {
      expect(["idle", "completed"]).toContain(
        fixture.store.getCollaborationWorker(created.worker.id).status
      );
      expect(fixture.store.listRuns({ sessionId: created.worker.sessionId!, activeOnly: true })).toHaveLength(0);
    });

    let worker = fixture.store.getCollaborationWorker(created.worker.id);
    const generationBeforeRelease = worker.sessionGeneration!;
    advance("release");
    worker = (await fixture.manager.releaseWorker({
      operationId: "worker-release",
      workerId: worker.id,
      callerLeadSessionId: fixture.leadSessionId,
      expectedRevision: worker.revision,
      expectedSessionGeneration: generationBeforeRelease
    })).worker;
    expect(worker.runtimeReleased).toBe(true);

    advance("wake");
    worker = (await fixture.manager.wakeWorker({
      operationId: "worker-wake",
      workerId: worker.id,
      callerLeadSessionId: fixture.leadSessionId,
      expectedRevision: worker.revision,
      expectedSessionGeneration: generationBeforeRelease
    })).worker;
    expect(worker.runtimeReleased).toBe(false);
    expect(worker.sessionGeneration).toBeGreaterThan(generationBeforeRelease);
    expect(worker.sessionGeneration).toBe(
      fixture.store.getSession(worker.sessionId!).descriptor.binding.generation
    );
    const afterWakeTree = fixture.manager.getTree(goal.id);
    expect(afterWakeTree.workers[0]).toMatchObject({
      status: "idle",
      sessionGeneration: worker.sessionGeneration,
      revision: worker.revision
    });

    advance("send-after-wake");
    const sent = await fixture.manager.sendMessage({
      operationId: "worker-after-wake-send",
      goalId: goal.id,
      workerId: worker.id,
      callerLeadSessionId: fixture.leadSessionId,
      expectedWorkerRevision: worker.revision,
      expectedSessionGeneration: worker.sessionGeneration!,
      message: "Confirm the resumed runtime."
    });
    expect(sent.dispatch.queueItemId).toBeDefined();
    advance("resumed-settlement");
    await vi.waitFor(() => {
      expect(fixture.store.listRuns({ sessionId: worker.sessionId!, activeOnly: true })).toHaveLength(0);
    });
    expect(fixture.manager.getTree(goal.id).workers[0]).toMatchObject({
      status: "completed",
      sessionGeneration: worker.sessionGeneration
    });
    advance("stale-input-fence");
    await expect(fixture.manager.sendMessage({
      operationId: "worker-stale-after-wake",
      goalId: goal.id,
      workerId: worker.id,
      callerLeadSessionId: fixture.leadSessionId,
      expectedWorkerRevision: worker.revision,
      expectedSessionGeneration: worker.sessionGeneration!,
      message: "This stale message must not be admitted."
    })).rejects.toBeInstanceOf(RevisionConflictError);
    expect(fixture.store.findOperation("worker-stale-after-wake")).toBeUndefined();

    worker = fixture.store.getCollaborationWorker(worker.id);
    advance("stop");
    worker = (await fixture.manager.stopWorker({
      operationId: "worker-stop",
      workerId: worker.id,
      callerLeadSessionId: fixture.leadSessionId,
      expectedRevision: worker.revision,
      expectedSessionGeneration: worker.sessionGeneration
    })).worker;
    expect(worker).toMatchObject({ status: "stopped", runtimeReleased: true });
    advance("archive");
    worker = (await fixture.manager.archiveWorker({
      operationId: "worker-archive",
      workerId: worker.id,
      callerLeadSessionId: fixture.leadSessionId,
      expectedRevision: worker.revision
    })).worker;
    expect(worker.status).toBe("archived");
    expect(fixture.store.getSession(worker.sessionId!).descriptor.archived).toBe(true);
    advance("complete");
  });

  it("archives a completed worker through Connect only after its original runtime closes", async () => {
    const adapter = new FakeBackendAdapter(PI_LIKE_PROFILE);
    const fixture = await createFixture(DEFAULT_COLLABORATION_SETTINGS, adapter);
    const goal = fixture.manager.createGoal({
      operationId: "archive-live-goal",
      leadSessionId: fixture.leadSessionId,
      expectedSessionGeneration: fixture.leadGeneration,
      title: "Archive finished work",
      objective: "Archive the original worker after it finishes."
    }).goal;
    const created = await fixture.manager.createWorker(workerInput(goal.id, goal.revision, fixture.leadSessionId, {
      operationId: "archive-live-worker", label: "Verifier", role: "verification", assignment: "Verify the work and report."
    }));
    const sessionId = created.worker.sessionId!;
    const worker = await vi.waitFor(() => {
      const current = fixture.store.getCollaborationWorker(created.worker.id);
      expect(current).toMatchObject({ status: "completed", runtimeReleased: false });
      expect(fixture.store.listQueueItems({ sessionId, states: ["accepted", "dispatching", "backend_accepted", "dispatch_unknown"] })).toEqual([]);
      expect(fixture.store.listRuns({ sessionId, activeOnly: true })).toEqual([]);
      return current;
    });
    expect(fixture.host.isSessionActive(sessionId)).toBe(true);
    const client = createClient(CollaborationService, createRouterTransport(router => {
      router.service(CollaborationService, createCollaborationConnectService(fixture.manager, () => undefined));
    }));
    const request = { operationId: "archive-live-native", workerId: worker.id, callerLeadSessionId: fixture.leadSessionId,
      expectedRevision: toProtoRevision(worker.revision) };
    const close = vi.spyOn(adapter, "closeSession").mockRejectedValueOnce(new Error("Original runtime has not closed."));
    await expect(client.archiveCollaborationWorker({ ...request, operationId: "archive-live-close-failed" })).rejects.toBeDefined();
    expect(fixture.store.getOperation("archive-live-close-failed").status).toBe("failed");
    expect(fixture.store.getCollaborationWorker(worker.id)).toMatchObject({ status: "completed", runtimeReleased: false });
    expect(fixture.store.getSession(sessionId).descriptor.archived).toBe(false);
    expect(fixture.host.isSessionActive(sessionId)).toBe(true);

    let finishClose!: () => void;
    const closing = new Promise<void>(resolve => { finishClose = resolve; });
    close.mockImplementationOnce(() => closing);
    const pending = client.archiveCollaborationWorker(request);
    try {
      await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(2));
      expect(fixture.store.getOperation(request.operationId).status).toBe("started");
      expect(fixture.store.getCollaborationWorker(worker.id)).toMatchObject({ status: "completed", runtimeReleased: false });
      expect(fixture.store.getSession(sessionId).descriptor.archived).toBe(false);
    } finally {
      finishClose();
    }
    const archived = await pending;
    expect(archived.worker).toMatchObject({ workerId: worker.id, status: CollaborationWorkerStatus.ARCHIVED, runtimeReleased: true });
    expect(fixture.host.isSessionActive(sessionId)).toBe(false);
    expect(fixture.store.getSession(sessionId).descriptor.archived).toBe(true);
    await expect(client.archiveCollaborationWorker(request)).resolves.toEqual(archived);
    expect(close).toHaveBeenCalledTimes(2);
  });

  it("stops a Goal by durably stopping and archiving every worker before committing the Goal terminal state", async () => {
    const fixture = await createFixture();
    const goal = fixture.manager.createGoal({
      operationId: "goal-stop-all-create",
      leadSessionId: fixture.leadSessionId,
      expectedSessionGeneration: fixture.leadGeneration,
      title: "Stop all work",
      objective: "Retire every worker before the Goal reports that it stopped."
    }).goal;
    const first = await fixture.manager.createWorker(workerInput(
      goal.id,
      goal.revision,
      fixture.leadSessionId,
      { operationId: "goal-stop-all-first", label: "First", role: "builder", assignment: "Build the first part." }
    ));
    const afterFirst = fixture.manager.getTree(goal.id).goal;
    const second = await fixture.manager.createWorker(workerInput(
      goal.id,
      afterFirst.revision,
      fixture.leadSessionId,
      { operationId: "goal-stop-all-second", label: "Second", role: "verifier", assignment: "Verify the second part." }
    ));
    const current = fixture.manager.getTree(goal.id).goal;
    const input = {
      operationId: "goal-stop-all",
      goalId: goal.id,
      callerLeadSessionId: fixture.leadSessionId,
      expectedRevision: current.revision,
      status: "stopped" as const
    };

    const stopped = await fixture.manager.setGoalStatus(input);
    expect(stopped.goal.status).toBe("stopped");
    expect(stopped.workers).toEqual([
      expect.objectContaining({ id: first.worker.id, status: "archived", runtimeReleased: true }),
      expect.objectContaining({ id: second.worker.id, status: "archived", runtimeReleased: true })
    ]);
    expect(stopped.workers.map((worker) => fixture.store.getSession(worker.sessionId!).descriptor.archived))
      .toEqual([true, true]);
    expect(fixture.store.getOperation(input.operationId)).toMatchObject({ status: "completed" });

    const replay = await fixture.manager.setGoalStatus(input);
    expect(replay.goal).toMatchObject({ id: goal.id, status: "stopped" });
    expect(replay.workers.every((worker) => worker.status === "archived")).toBe(true);
  });

  it("rejects waking a released worker after its Goal completes without touching the native runtime", async () => {
    const fixture = await createFixture();
    const goal = fixture.manager.createGoal({
      operationId: "goal-terminal-wake-create",
      leadSessionId: fixture.leadSessionId,
      expectedSessionGeneration: fixture.leadGeneration,
      title: "Terminal wake",
      objective: "Never revive worker execution after Goal completion."
    }).goal;
    const created = await fixture.manager.createWorker(workerInput(
      goal.id,
      goal.revision,
      fixture.leadSessionId,
      { operationId: "goal-terminal-wake-worker", label: "Settled", role: "verifier", assignment: "Finish setup." }
    ));
    await vi.waitFor(() => {
      expect(["completed", "failed"]).toContain(
        fixture.store.getCollaborationWorker(created.worker.id).status
      );
      expect(fixture.store.listRuns({ sessionId: created.worker.sessionId!, activeOnly: true })).toHaveLength(0);
    });
    let worker = fixture.store.getCollaborationWorker(created.worker.id);
    worker = (await fixture.manager.releaseWorker({
      operationId: "goal-terminal-wake-release",
      workerId: worker.id,
      callerLeadSessionId: fixture.leadSessionId,
      expectedRevision: worker.revision,
      expectedSessionGeneration: worker.sessionGeneration!
    })).worker;
    const currentGoal = fixture.manager.getTree(goal.id).goal;
    await fixture.manager.setGoalStatus({
      operationId: "goal-terminal-wake-complete",
      goalId: goal.id,
      callerLeadSessionId: fixture.leadSessionId,
      expectedRevision: currentGoal.revision,
      status: "completed"
    });
    const resume = vi.spyOn(fixture.host, "resume");

    await expect(fixture.manager.wakeWorker({
      operationId: "goal-terminal-wake-rejected",
      workerId: worker.id,
      callerLeadSessionId: fixture.leadSessionId,
      expectedRevision: worker.revision,
      expectedSessionGeneration: worker.sessionGeneration!
    })).rejects.toThrow(/active collaboration lead/u);
    expect(resume).not.toHaveBeenCalled();
    expect(fixture.store.findOperation("goal-terminal-wake-rejected")).toBeUndefined();
    expect(fixture.store.getCollaborationWorker(worker.id)).toMatchObject({
      status: worker.status,
      runtimeReleased: true
    });
  });

  it.each([false, true])("rejects late work and archives the Goal with an original settled worker (released=%s)", async alreadyReleased => {
    const fixture = await createFixture();
    const goal = fixture.manager.createGoal({ operationId: "late-worker-goal", leadSessionId: fixture.leadSessionId,
      expectedSessionGeneration: fixture.leadGeneration, title: "Finish before archiving", objective: "Retire the finished worker." }).goal;
    const created = await fixture.manager.createWorker(workerInput(goal.id, goal.revision, fixture.leadSessionId, {
      operationId: "late-worker-create", label: "Reviewer", role: "reviewer", assignment: "Complete the original work."
    }));
    const worker = await vi.waitFor(() => {
      const current = fixture.store.getCollaborationWorker(created.worker.id);
      expect(current).toMatchObject({ status: "completed", runtimeReleased: false });
      return current;
    });
    const sessionId = worker.sessionId!;
    const queue = fixture.store.listQueueItems({ sessionId });
    const common = { goalId: goal.id, callerLeadSessionId: fixture.leadSessionId };
    const completed = await fixture.manager.setGoalStatus({ ...common, operationId: "late-worker-complete-goal",
      expectedRevision: fixture.store.getCollaborationGoal(goal.id).revision, status: "completed" });

    await expect(fixture.manager.sendMessage({ ...common, operationId: "late-worker-send", workerId: worker.id,
      expectedWorkerRevision: worker.revision, expectedSessionGeneration: worker.sessionGeneration!, message: "This old panel lost its authority." }))
      .rejects.toThrow(/collaboration Goal dispatch/u);
    expect(fixture.store.getCollaborationWorker(worker.id)).toMatchObject({ revision: worker.revision, status: "completed", runtimeReleased: false });
    expect(fixture.store.findOperation("late-worker-send")).toBeUndefined();
    expect(fixture.store.listQueueItems({ sessionId })).toEqual(queue);
    if (alreadyReleased) {
      const released = (await fixture.manager.releaseWorker({ workerId: worker.id, callerLeadSessionId: fixture.leadSessionId,
        operationId: "late-worker-release", expectedRevision: worker.revision, expectedSessionGeneration: worker.sessionGeneration! })).worker;
      fixture.store.updateCollaborationWorkerState({ workerId: worker.id, expectedRevision: released.revision,
        status: "idle", runtimeReleased: true });
    }
    const archived = await fixture.manager.setGoalStatus({ ...common, operationId: "late-worker-archive-goal",
      expectedRevision: completed.goal.revision, status: "archived" });
    expect(archived.goal.status).toBe("archived");
    expect(archived.workers[0]).toMatchObject({ id: worker.id, status: "archived", runtimeReleased: true, sessionId });
    expect(fixture.host.isSessionActive(sessionId)).toBe(false);
  });

  it.each([false, true])("binds the original successfully created worker Session during a cold recovery (initial image=%s)", async withImage => {
    const fixture = await createFixture();
    const goal = fixture.manager.createGoal({ operationId: "worker-committed-session-goal", leadSessionId: fixture.leadSessionId,
      expectedSessionGeneration: fixture.leadGeneration, title: "Continue original creation", objective: "Bind the committed worker session." }).goal;
    const expiresAt = Date.now() + 60_000;
    const originalImage = withImage ? await fixture.artifacts.ingestBytes(Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64"),
      { fileName: "held.gif", mimeType: "image/gif", expiresAt }) : undefined;
    const images = originalImage && [{ blob: fixture.store.getArtifact(originalImage.id).blob }];
    const stage = vi.fn(async () => ({ images: images ?? [], release: () => { if (images) fixture.store.releaseArtifactStaging(images.map(image => image.blob.id)); } }));
    const input = { ...workerInput(goal.id, goal.revision, fixture.leadSessionId, {
      operationId: "worker-committed-session-create", label: "Verifier", role: "verification", assignment: withImage ? "Inspect the original image." : ""
    }), ...(images && { images: { digest: operationBodyHash(["original-image-selection"]), stage, assertCurrent: () => {} } }) };
    const sessionOperationId = collaborationWorkerSessionOperationId(input.operationId);
    const directory = dirname(fixture.store.filePath);
    const coldPath = `${fixture.store.filePath}.history-maintenance.work`;
    const createService = fixture.host.createServiceSession.bind(fixture.host);
    vi.spyOn(fixture.host, "createServiceSession").mockImplementationOnce(async request => {
      const result = await createService(request);
      expect(request.operationId).toBe(sessionOperationId);
      expect(fixture.store.getOperation(input.operationId).status).toBe("started");
      expect(fixture.store.getOperation(sessionOperationId)).toMatchObject({ status: "completed", response: result.value });
      expect(fixture.store.findCollaborationWorkerByCreateOperation(input.operationId)).toMatchObject({ status: "provisioning" });
      if (images) fixture.store.setQueuePaused({ sessionId: result.value.sessionId, paused: true, traceId: "hold-first-worker-input" });
      const revision = fixture.store.health().revision;
      await expect(fixture.store.createHistoryMaintenanceCopy({ workingPath: coldPath, expectedRevision: revision })).resolves.toBe(true);
      return result;
    });
    const original = await fixture.manager.createWorker(input);
    const sessionId = original.worker.sessionId!;

    const reopened = new OperationalStore(coldPath);
    const artifacts = new ArtifactStore({ rootDirectory: join(directory, "cold-artifacts"),
      repository: new OperationalArtifactRepository(reopened), ingestRoots: [directory] });
    const adapter = new FakeBackendAdapter(PI_LIKE_PROFILE);
    const nativeCreate = vi.spyOn(adapter, "createSession");
    const host = new SessionHost(reopened, artifacts, [adapter]);
    const recovered = new CollaborationGoalManager({ store: reopened, sessionHost: host, readSettings: () => DEFAULT_COLLABORATION_SETTINGS });
    cleanups.push(async () => { await recovered.close(); await host.dispose(); reopened.close(); });
    await artifacts.initialize();
    await host.initialize();
    expect(reopened.getOperation(input.operationId).status).toBe("started");
    if (originalImage) {
      expect(reopened.expireArtifacts(expiresAt + 1)).toEqual([]);
      expect(reopened.findArtifact(originalImage.id)?.sessionId).toBeUndefined();
    }
    const sessionIds = reopened.listSessions({ includeArchived: true }).map(session => session.descriptor.id);
    await recovered.initialize();
    const worker = recovered.getTree(goal.id).workers[0]!;
    expect(worker).toMatchObject({ id: original.worker.id, status: images ? "queued" : "idle", sessionId, sessionGeneration: original.worker.sessionGeneration });
    expect(reopened.getOperation(input.operationId)).toMatchObject({ status: "completed", response: { workerId: worker.id } });
    expect((await recovered.createWorker(input)).worker.id).toBe(worker.id);
    expect(reopened.listSessions({ includeArchived: true }).map(session => session.descriptor.id)).toEqual(sessionIds);
    if (!images) expect(reopened.listQueueItems({ sessionId })).toEqual([]);
    else {
      const expected = fixture.store.listQueueItems({ sessionId })[0]!;
      expect(reopened.listQueueItems({ sessionId })).toMatchObject([{ id: expected.id, runId: expected.runId, state: "accepted", body: { images } }]);
      expect(reopened.findArtifact(images[0]!.blob.id)).toMatchObject({ sessionId, runId: expected.runId });
      expect(stage).toHaveBeenCalledOnce();
    }
    expect(nativeCreate).not.toHaveBeenCalled();
  });

  it("closes and archives the exact unadopted Session and replays a failed Worker creation", async () => {
    const fixture = await createFixture();
    const goal = fixture.manager.createGoal({ operationId: "worker-admission-failure-goal", leadSessionId: fixture.leadSessionId,
      expectedSessionGeneration: fixture.leadGeneration, title: "Worker admission", objective: "Retire a Session if Worker admission fails." }).goal;
    const input = workerInput(goal.id, goal.revision, fixture.leadSessionId,
      { operationId: "worker-admission-failure", label: "Verifier", role: "verification", assignment: "" });
    vi.spyOn(fixture.store, "bindCollaborationWorkerSession").mockImplementationOnce(() => { throw new Error("Worker admission failed."); });
    const release = vi.spyOn(fixture.host, "closeIfActive");

    await expect(fixture.manager.createWorker(input)).rejects.toThrow("Worker admission failed.");
    const child = fixture.store.getOperation<{ sessionId: string }>(collaborationWorkerSessionOperationId(input.operationId)).response!;
    expect(release).toHaveBeenCalledExactlyOnceWith(child.sessionId);
    expect(fixture.store.getSession(child.sessionId).descriptor.archived).toBe(true);
    expect(fixture.host.isSessionActive(child.sessionId)).toBe(false);
    expect(fixture.store.findCollaborationWorkerByCreateOperation(input.operationId)).toMatchObject({ status: "failed", runtimeReleased: true });
    await expect(fixture.manager.createWorker(input)).rejects.toBeInstanceOf(OperationPreviouslyFailedError);
  });

  it.each([false, true])("recovers a Worker creation after service startup without replaying the Session effect (child admitted=%s)", async childAdmitted => {
    const fixture = await createFixture();
    const goal = fixture.manager.createGoal({
      operationId: "goal-create-recovery",
      leadSessionId: fixture.leadSessionId,
      expectedSessionGeneration: fixture.leadGeneration,
      title: "Creation recovery",
      objective: "Never replay a native Session creation whose outcome is unknown."
    }).goal;
    await fixture.manager.close();
    fixture.store.claimDeferredEffectOperation({
      id: "worker-create-recovery",
      kind: "create_collaboration_worker",
      body: { goalId: goal.id }
    });
    const reserved = fixture.store.reserveCollaborationWorker({
      id: "worker:recovery-create",
      goalId: goal.id,
      callerLeadSessionId: fixture.leadSessionId,
      expectedGoalRevision: goal.revision,
      createOperationId: "worker-create-recovery",
      backendId: PI_LIKE_PROFILE.id,
      targetId: "target-one",
      fastMode: false,
      permissionMode: "ask",
      planMode: false,
      label: "Uncertain creator",
      role: "builder",
      assignment: "Preserve an uncertain native creation outcome.",
      softLimit: 4,
      hardLimit: 8
    });
    const nativeOperationId = collaborationWorkerSessionOperationId(reserved.createOperationId);
    if (childAdmitted) {
      fixture.store.claimDeferredEffectOperation({ id: nativeOperationId, kind: "create_collaboration_worker_session",
        body: { workerId: reserved.id } });
    }
    fixture.store.recoverStartup();

    const recovered = new CollaborationGoalManager({
      store: fixture.store,
      sessionHost: fixture.host,
      readSettings: () => DEFAULT_COLLABORATION_SETTINGS
    });
    fixture.managers.push(recovered);
    await recovered.initialize();
    expect(fixture.store.getCollaborationWorker(reserved.id)).toMatchObject(childAdmitted
      ? { status: "dispatch_unknown", runtimeReleased: false, lastError: { code: "COLLABORATION_WORKER_CREATE_UNKNOWN", retryable: true } }
      : { status: "failed", runtimeReleased: true, lastError: { code: "COLLABORATION_WORKER_CREATE_FAILED" } });
    expect(fixture.store.getCollaborationWorker(reserved.id).sessionId).toBeUndefined();
    expect(fixture.store.findOperation(nativeOperationId)?.status).toBe(childAdmitted ? "failed" : undefined);
    expect(fixture.store.listSessions({ includeArchived: true, includeDeleted: true })
      .filter((session) => session.descriptor.id !== fixture.leadSessionId)).toHaveLength(0);
  });

  it.each([false, true])("recovers an interrupted stop after service startup (native work remains=%s)", async nativeWorkRemains => {
    const fixture = await createFixture();
    const goal = fixture.manager.createGoal({
      operationId: "goal-stop-recovery",
      leadSessionId: fixture.leadSessionId,
      expectedSessionGeneration: fixture.leadGeneration,
      title: "Stop recovery",
      objective: "Do not report a stopped worker while native work may still be running."
    }).goal;
    const created = await fixture.manager.createWorker(workerInput(
      goal.id,
      goal.revision,
      fixture.leadSessionId,
      { operationId: "worker-stop-recovery", label: "Stop uncertain", role: "builder", assignment: "Finish setup." }
    ));
    await vi.waitFor(() => expect(fixture.store.listRuns({ sessionId: created.worker.sessionId!, activeOnly: true })).toHaveLength(0));
    await fixture.manager.close();
    await fixture.host.closeIfActive(created.worker.sessionId!);
    if (nativeWorkRemains) {
      fixture.store.createRun({ id: "run-stop-recovery", sessionId: created.worker.sessionId!, source: "system", state: "running", createdAt: Date.now() });
    }
    fixture.store.claimDeferredEffectOperation({
      id: "stop-worker-recovery",
      kind: "stop_collaboration_worker",
      body: { workerId: created.worker.id }
    });
    const current = fixture.store.getCollaborationWorker(created.worker.id);
    fixture.store.updateCollaborationWorkerState({
      workerId: current.id,
      callerLeadSessionId: fixture.leadSessionId,
      expectedRevision: current.revision,
      expectedSessionGeneration: current.sessionGeneration,
      status: "stopping",
      runtimeReleased: false
    });
    fixture.store.recoverStartup();

    const recovered = new CollaborationGoalManager({
      store: fixture.store,
      sessionHost: fixture.host,
      readSettings: () => DEFAULT_COLLABORATION_SETTINGS
    });
    fixture.managers.push(recovered);
    await recovered.initialize();
    expect(fixture.store.getCollaborationWorker(created.worker.id)).toMatchObject(nativeWorkRemains
      ? { status: "dispatch_unknown", runtimeReleased: false, lastError: { code: "COLLABORATION_WORKER_STOP_UNKNOWN", retryable: true } }
      : { status: "stopped", runtimeReleased: true });
    expect(fixture.store.getOperation("stop-worker-recovery").status).toBe(nativeWorkRemains ? "started" : "completed");
    if (nativeWorkRemains) expect(fixture.store.getRun("run-stop-recovery").descriptor.state).toBe("dispatch_unknown");
  });

  it("keeps a dispatched run and its assignment intact if native stop is unconfirmed", async () => {
    const adapter = new FakeBackendAdapter(PI_LIKE_PROFILE);
    const fixture = await createFixture(DEFAULT_COLLABORATION_SETTINGS, adapter);
    const goal = fixture.manager.createGoal({ operationId: "goal-stop-order", leadSessionId: fixture.leadSessionId,
      expectedSessionGeneration: fixture.leadGeneration, title: "Stop order", objective: "Verify the stop receipt." }).goal;
    const { worker: created } = await fixture.manager.createWorker(workerInput(goal.id, goal.revision, fixture.leadSessionId,
      { operationId: "worker-stop-order", label: "Worker", role: "reviewer", assignment: "Finish setup." }));
    const sessionId = created.sessionId!;
    await vi.waitFor(() => expect(fixture.store.listRuns({ sessionId, activeOnly: true })).toHaveLength(0));
    vi.spyOn(adapter, "send").mockResolvedValueOnce(undefined);
    const { dispatch } = await fixture.manager.sendMessage({ operationId: "worker-stop-order-input", goalId: goal.id,
      workerId: created.id, callerLeadSessionId: fixture.leadSessionId, expectedSessionGeneration: created.sessionGeneration!, message: "Review the changes." });
    await vi.waitFor(() => expect(fixture.store.getQueueItem(dispatch.queueItemId!).state).toBe("backend_accepted"));
    const original = fixture.store.getQueueItem(dispatch.queueItemId!);
    const stopRun = vi.spyOn(fixture.host, "abort");
    const abort = vi.spyOn(adapter, "abort").mockRejectedValueOnce(new Error("Native stop could not be confirmed."));
    const current = fixture.store.getCollaborationWorker(created.id);
    await expect(fixture.manager.stopWorker({ operationId: "stop-worker-unconfirmed", workerId: current.id,
      callerLeadSessionId: fixture.leadSessionId, expectedRevision: current.revision,
      expectedSessionGeneration: current.sessionGeneration })).rejects.toThrow("Native stop could not be confirmed");
    expect(stopRun).toHaveBeenCalledExactlyOnceWith(sessionId, original.runId);
    expect(abort).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId }));
    expect(fixture.store.getQueueItem(original.id).state).toBe("backend_accepted");
    expect(fixture.store.getRun(original.runId).descriptor.state).toBe("running");
    expect(fixture.store.getCollaborationWorker(created.id)).toMatchObject({ status: "dispatch_unknown", runtimeReleased: false });
  });

  it("conservatively restores interrupted wake and release effects as capacity-occupying unknown workers", async () => {
    const settings = {
      ...DEFAULT_COLLABORATION_SETTINGS,
      workerSoftLimit: 2,
      workerHardLimit: 2
    };
    const fixture = await createFixture(settings);
    const goal = fixture.manager.createGoal({
      operationId: "goal-lifecycle-recovery",
      leadSessionId: fixture.leadSessionId,
      expectedSessionGeneration: fixture.leadGeneration,
      title: "Lifecycle recovery",
      objective: "Conservatively account for uncertain runtime wake and release effects."
    }).goal;
    const first = await fixture.manager.createWorker(workerInput(
      goal.id,
      goal.revision,
      fixture.leadSessionId,
      { operationId: "worker-wake-recovery", label: "Wake uncertain", role: "builder", assignment: "Finish setup." }
    ));
    const goalAfterFirst = fixture.manager.getTree(goal.id).goal;
    const second = await fixture.manager.createWorker(workerInput(
      goal.id,
      goalAfterFirst.revision,
      fixture.leadSessionId,
      { operationId: "worker-release-recovery", label: "Release uncertain", role: "builder", assignment: "Finish setup." }
    ));
    await vi.waitFor(() => {
      expect(fixture.store.listRuns({ sessionId: first.worker.sessionId!, activeOnly: true })).toHaveLength(0);
      expect(fixture.store.listRuns({ sessionId: second.worker.sessionId!, activeOnly: true })).toHaveLength(0);
    });
    let firstCurrent = fixture.store.getCollaborationWorker(first.worker.id);
    firstCurrent = (await fixture.manager.releaseWorker({
      operationId: "worker-wake-recovery-release-first",
      workerId: firstCurrent.id,
      callerLeadSessionId: fixture.leadSessionId,
      expectedRevision: firstCurrent.revision,
      expectedSessionGeneration: firstCurrent.sessionGeneration!
    })).worker;
    expect(firstCurrent.runtimeReleased).toBe(true);
    await fixture.manager.close();
    fixture.store.claimDeferredEffectOperation({
      id: "worker-wake-recovery-started",
      kind: "wake_collaboration_worker",
      body: { workerId: firstCurrent.id }
    });
    fixture.store.claimDeferredEffectOperation({
      id: "worker-release-recovery-started",
      kind: "release_collaboration_worker",
      body: { workerId: second.worker.id }
    });
    fixture.store.recoverStartup();

    const recovered = new CollaborationGoalManager({
      store: fixture.store,
      sessionHost: fixture.host,
      readSettings: () => settings
    });
    fixture.managers.push(recovered);
    await recovered.initialize();
    expect(fixture.store.getCollaborationWorker(first.worker.id)).toMatchObject({
      status: "dispatch_unknown",
      runtimeReleased: false,
      lastError: { code: "COLLABORATION_WORKER_WAKE_UNKNOWN", retryable: true }
    });
    expect(fixture.store.getCollaborationWorker(second.worker.id)).toMatchObject({
      status: "dispatch_unknown",
      runtimeReleased: false,
      lastError: { code: "COLLABORATION_WORKER_RELEASE_UNKNOWN", retryable: true }
    });
    const currentGoal = recovered.getTree(goal.id).goal;
    await expect(recovered.createWorker(workerInput(
      goal.id,
      currentGoal.revision,
      fixture.leadSessionId,
      { operationId: "worker-after-unknown-effects", label: "Blocked", role: "builder", assignment: "Must not over-admit." }
    ))).rejects.toBeInstanceOf(WorkerHardLimitError);
  });

  it("binds a proven completed Queue admission on restart and marks an unproven one unknown", async () => {
    const fixture = await createFixture();
    const goal = fixture.manager.createGoal({
      operationId: "goal-dispatch-recovery",
      leadSessionId: fixture.leadSessionId,
      expectedSessionGeneration: fixture.leadGeneration,
      title: "Dispatch recovery",
      objective: "Recover only Queue admissions with durable completion evidence."
    }).goal;
    const created = await fixture.manager.createWorker(workerInput(
      goal.id,
      goal.revision,
      fixture.leadSessionId,
      { operationId: "worker-dispatch-recovery", label: "Queue recovery", role: "builder", assignment: "Finish setup." }
    ));
    await vi.waitFor(() => expect(fixture.store.listRuns({ sessionId: created.worker.sessionId!, activeOnly: true })).toHaveLength(0));
    fixture.store.setQueuePaused({
      sessionId: created.worker.sessionId!,
      paused: true,
      reason: "recovery fixture",
      traceId: "collaboration:test:dispatch-recovery"
    });
    const worker = fixture.store.getCollaborationWorker(created.worker.id);
    const completedOperation = fixture.store.claimDeferredEffectOperation({
      id: "dispatch-recovery-completed",
      kind: "service_send_input",
      body: { workerId: worker.id, message: "durably admitted" }
    }).operation;
    const proven = fixture.store.createCollaborationDispatch({
      id: "dispatch:recovery-completed",
      goalId: goal.id,
      workerId: worker.id,
      callerLeadSessionId: fixture.leadSessionId,
      expectedWorkerRevision: worker.revision,
      expectedSessionGeneration: worker.sessionGeneration!,
      operationId: completedOperation.id,
      message: "durably admitted"
    });
    const queueItemId = enqueueRecoveryQueueItem(
      fixture.store,
      worker.sessionId!,
      worker.sessionGeneration!,
      completedOperation.id,
      "durably admitted"
    );
    fixture.store.completeDeferredEffectOperation(
      completedOperation.id,
      completedOperation.bodyHash,
      () => ({ queueItemId, runId: "run:dispatch-recovery-completed" })
    );
    const unknownOperation = fixture.store.claimDeferredEffectOperation({
      id: "dispatch-recovery-unknown",
      kind: "service_send_input",
      body: { workerId: worker.id, message: "outcome unknown" }
    }).operation;
    const uncertain = fixture.store.createCollaborationDispatch({
      id: "dispatch:recovery-unknown",
      goalId: goal.id,
      workerId: worker.id,
      callerLeadSessionId: fixture.leadSessionId,
      expectedWorkerRevision: worker.revision,
      expectedSessionGeneration: worker.sessionGeneration!,
      operationId: unknownOperation.id,
      message: "outcome unknown"
    });
    await fixture.manager.close();

    const recovered = new CollaborationGoalManager({
      store: fixture.store,
      sessionHost: fixture.host,
      readSettings: () => DEFAULT_COLLABORATION_SETTINGS
    });
    fixture.managers.push(recovered);
    await recovered.initialize();
    expect(fixture.store.getCollaborationDispatch(proven.id)).toMatchObject({
      status: "queued",
      queueItemId
    });
    expect(fixture.store.getCollaborationDispatch(uncertain.id)).toMatchObject({
      status: "dispatch_unknown"
    });
    expect(fixture.store.getCollaborationDispatch(uncertain.id).queueItemId).toBeUndefined();
    expect(fixture.store.getOperation(unknownOperation.id).status).toBe("started");
  });
});

async function createFixture(settings = DEFAULT_COLLABORATION_SETTINGS, adapter = new FakeBackendAdapter(PI_LIKE_PROFILE), withWorkspace = false) {
  const directory = mkdtempSync(join(tmpdir(), "joko-collaboration-goal-"));
  const store = new OperationalStore(join(directory, "operational.db"));
  const artifacts = new ArtifactStore({
    rootDirectory: join(directory, "artifacts"),
    repository: new OperationalArtifactRepository(store),
    ingestRoots: [directory]
  });
  await artifacts.initialize();
  const workspaces = withWorkspace ? new WorkspaceService() : undefined;
  const worktrees = workspaces && new SessionWorktreeCoordinator({ store, workspaces, storageRoot: join(directory, "worktrees") });
  const host = new SessionHost(store, artifacts, [adapter], { worktrees });
  await worktrees?.initialize();
  await host.initialize();
  await host.registerTarget({
    id: "target-one",
    backendId: PI_LIKE_PROFILE.id,
    displayName: "Collaboration target",
    workspaceRoot: directory,
    managed: true,
    trusted: true
  });
  const connection = store.createConnection({
    id: "collaboration-test-connection",
    name: "Collaboration test",
    authKeyDigest: "digest"
  });
  const leadSessionId = (await host.createSession({
    operationId: "create-collaboration-lead",
    connection,
    targetId: "target-one",
    title: "Lead",
    fastMode: false,
    permissionMode: "ask",
    planMode: false
  })).value.sessionId;
  const leadGeneration = store.getSession(leadSessionId).descriptor.binding.generation;
  const manager = new CollaborationGoalManager({ store, sessionHost: host, readSettings: () => settings });
  await manager.initialize();
  const managers = [manager];
  cleanups.push(async () => {
    for (const current of [...managers].reverse()) await current.close().catch(() => undefined);
    await host.dispose();
    worktrees?.dispose();
    await workspaces?.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { store, host, artifacts, manager, managers, leadSessionId, leadGeneration };
}

function workerInput(
  goalId: string,
  expectedGoalRevision: bigint,
  callerLeadSessionId: string,
  input: {
    readonly operationId: string;
    readonly label: string;
    readonly role: string;
    readonly assignment: string;
  }
) {
  return {
    ...input,
    goalId,
    callerLeadSessionId,
    expectedGoalRevision,
    route: {
      targetId: "target-one",
      fastMode: false,
      permissionMode: "ask" as const,
      planMode: false
    }
  };
}

function enqueueRecoveryQueueItem(
  store: OperationalStore,
  sessionId: string,
  generation: number,
  operationId: string,
  message: string
): string {
  const suffix = operationId.replace(/[^a-z0-9]+/giu, "-");
  const runId = `run:${suffix}`;
  const attemptId = `attempt:${suffix}`;
  const queueItemId = `queue:${suffix}`;
  store.createRun({ id: runId, sessionId, source: "system", state: "queued", createdAt: Date.now() }, { operationId });
  store.createAttempt({ id: attemptId, runId, ordinal: 1, generation, startedAt: Date.now() });
  const body = {
    text: message,
    images: [] as const,
    files: [] as const,
    mentions: [] as const,
    disposition: "prompt" as const
  };
  store.enqueueQueueItem({
    id: queueItemId,
    sessionId,
    runId,
    attemptId,
    operationId,
    disposition: "prompt",
    body,
    bodyHash: operationBodyHash(body),
    createdAt: Date.now()
  });
  return queueItemId;
}
