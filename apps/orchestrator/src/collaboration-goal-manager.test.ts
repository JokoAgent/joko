import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { Code, ConnectError, createClient, createRouterTransport } from "@connectrpc/connect";
import { create } from "@bufbuild/protobuf";
import * as contract from "@joko/contracts";
import { createInProcessDevicePeerHarness, NodeDevicePeerAgentExecutor } from "@joko/device-peer";
import { PairedWorkerController, pairedWorkers } from "./paired-worker-controller.js";
import { PairedWorkerExecution, incomingPairedWorker } from "./paired-worker-execution.js";
import { listCollaborationExecutionTargets, withCollaborationWorkerCatalog } from "./collaboration-peer-catalog.js";
import { DevicePeerOwner } from "./device-peer-owner.js";
import { HostedAgentSettings } from "./hosted-agent-settings.js";
import { CollaborationToolBridgeProvider } from "./collaboration-tool-provider.js";
import { COLLABORATION_WORKER_HARD_LIMIT_CODE, CollaborationService, CollaborationWorkerStatus, ErrorInfoSchema, PermissionMode } from "@joko/contracts";
import { DEFAULT_COLLABORATION_SETTINGS, WorkerHardLimitError } from "@joko/runtime-governance";
import { OperationalStore, RevisionConflictError, collaborationWorkerSessionOperationId, operationBodyHash } from "@joko/store";
import { FakeBackendAdapter, PI_LIKE_PROFILE } from "@joko/testkit";
import { afterEach, describe, expect, it, vi } from "vitest";

import { OperationalArtifactRepository } from "./artifact-repository.js";
import { ArtifactStore } from "./artifact-store.js";
import { createCollaborationConnectService } from "./collaboration-connect-service.js";
import { CollaborationGoalManager } from "./collaboration-goal-manager.js";
import { toProtoRevision } from "./proto-mapper.js";
import { SessionHost } from "./session-host.js";
import type { AdapterContext, PromptInput } from "@joko/core";
import { mkdtempSync } from "./test-paths.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe("CollaborationGoalManager", () => {
  it("reconciles an unacknowledged Worker on the original executing node, fences reports and separates release from archive", async () => {
    let finishTurn!: () => void;
    const activeTurn = new Promise<void>(resolve => { finishTurn = resolve; });
    let finishUnknown!: () => void;
    const unknownTurn = new Promise<void>(resolve => { finishUnknown = resolve; });
    const bAdapter = new class extends FakeBackendAdapter {
      override async send(input: PromptInput, context: AdapterContext) {
        await (input.text === "Unconfirmed manual report" ? unknownTurn : activeTurn); return super.send(input, context);
      }
    }(PI_LIKE_PROFILE);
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
    let execution: PairedWorkerExecution;
    const attach = () => {
      execution = new PairedWorkerExecution(executionId, settings, b.host);
      const port = withCollaborationWorkerCatalog({ invoke: async () => { throw Error("Unexpected native catalog call"); }, retire: async () => {} },
        executionId, settings, { owner: execution, controllerServerId: nodeId });
      const executor = new NodeDevicePeerAgentExecutor({ recentDirectoriesPath: join(target.descriptor.workspaceRoot, "recent.json"), nativeAgents: port });
      const harness = createInProcessDevicePeerHarness({ targetDeviceId: agent.deviceId, capabilities: ["files", "process", "native_agents", "collaboration_workers"],
        agent: { async handle(frame, active) {
          let value: contract.DevicePeerAgentResult["payload"] | undefined;
          await executor.execute(frame.payload as contract.DevicePeerCommand, active, async result => { if (result.phase === contract.DevicePeerResponsePhase.COMPLETED) value = result.payload; });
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
          backendGeneration: BigInt(backend.instanceGeneration), providerId: model.providerId, modelId: model.modelId } } } });
    const leadProject = a.store.getTarget(goal.targetId);
    a.store.upsertTarget({ ...leadProject.descriptor, remoteWorkspace: { kind: "ssh", hostTargetId: goal.targetId, hostId: "ssh-lead", workspaceRoot: "/project" } }, leadProject.metadata);
    await expect(owner.manage(controller, request, signal())).rejects.toThrow("SSH host");
    expect(pairedWorkers(a.store, goal.id)).toHaveLength(0);
    a.store.upsertTarget(leadProject.descriptor, leadProject.metadata);
    const first = (await owner.manage(controller, request, signal())).worker!;
    expect(first.state).toBe("opening"); expect(a.store.findSession(first.sessionId)).toBeUndefined();
    expect(incomingPairedWorker(b.store, first.sessionId)).toMatchObject({ state: "ready", controllerDeviceId: controller.deviceId, controllerServerId: nodeId });
    expect(() => b.manager.createGoal({ operationId: "nested-goal", leadSessionId: first.sessionId,
      expectedSessionGeneration: b.store.getSession(first.sessionId).descriptor.binding.generation, title: "Nested", objective: "Unauthorized team" })).toThrow("nested Goal");
    peers.retireRoute(lease, "connection_closed"); await owner.close();
    owner = new PairedWorkerController(a.store, peers, a.manager, () => DEFAULT_COLLABORATION_SETTINGS, nodeId, a.host); loseResponse = false; attach();
    await vi.waitFor(() => expect(pairedWorkers(a.store, goal.id)[0]?.worker.state).toBe("ready"));
    expect(b.store.listSessions().filter(item => item.descriptor.id === first.sessionId)).toHaveLength(1);
    const change = (operationId: string, action: { case: "send"; value: string } | { case: "release" | "archive"; value: true }) =>
      owner.manage(controller, create(contract.ManagePairedWorkerRequestSchema, { goalId: goal.id, callerLeadSessionId: a.leadSessionId, operationId,
        command: { case: "update", value: { workerId: first.workerId, expectedRevision: { value: pairedWorkers(a.store, goal.id)[0]!.revision }, action } } }), signal());
    const sent = await change("original-assignment", { case: "send", value: "Review the execution directory." });
    expect(b.store.getQueueItem(sent.worker!.lastQueueItemId).sessionId).toBe(first.sessionId);
    const report = create(contract.ForwardPairedWorkerToolRequestSchema, { tool: "send_to_lead", workerId: first.workerId, workerSessionId: first.sessionId,
      goalId: goal.id, leadSessionId: goal.leadSessionId, executionServerId: executionId, requestId: "a".repeat(64), assignmentOperationId: "original-assignment",
      argumentsJson: new TextEncoder().encode(JSON.stringify({ worker_id: first.workerId, message: "Review finished." })) });
    const forward = (actor = agent, req = report) => owner.forward(actor, req, signal(), a.host, () => { throw Error("Unexpected read"); });
    expect(() => forward(different)).toThrow();
    expect(() => forward(agent, create(contract.ForwardPairedWorkerToolRequestSchema, { ...report, assignmentOperationId: "a-human-turn" }))).toThrow();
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
    expect((await tools.callTool("send_to_lead", args, signal(), { ...turn, assertNativeRoot: () => {} })).isError).toBe(true);
    expect(a.store.listQueueItems({ sessionId: goal.leadSessionId })).toHaveLength(0);
    expect(new PairedWorkerExecution(executionId, settings, b.host).settlement(nodeId, controller.deviceId, query))
      .toEqual({ ...query, state: "manual", requestId: report.requestId });
    execution!.bindBridge(async req => owner.forward(agent, req, signal(), a.host, (tool, values, workerId, leadId) =>
      leadTools.readBoundLead(tool, values, workerId, leadId, a.host.isSessionActive(leadId))));
    expect((await tools.callTool("call_tool", { name: "lead_status", args: { worker_id: first.workerId } }, signal(), turn)).structuredContent)
      .toMatchObject({ data: { lead_session_id: goal.leadSessionId, worker_id: first.workerId } });
    expect((await tools.callTool("send_to_lead", args, signal(), { ...turn, assertNativeRoot: () => {} })).isError).toBe(false);
    expect(forward()).toEqual(forward());
    expect(a.store.listQueueItems({ sessionId: goal.leadSessionId })).toHaveLength(1);
    finishTurn();
    const unknown = (await change("unconfirmed-assignment", { case: "send", value: "Unconfirmed manual report" })).worker!;
    const pending = b.store.getQueueItem(unknown.lastQueueItemId);
    await vi.waitFor(() => expect(["dispatching", "backend_accepted"]).toContain(b.store.getQueueItem(pending.id).state));
    const nativeReport = { ...turn, inputQueueItem: { id: pending.id, runId: pending.runId, attemptId: pending.attemptId! }, effectIdentity: "b".repeat(64), assertNativeRoot: () => {} };
    let originalReport!: contract.ForwardPairedWorkerToolRequest;
    execution!.bindBridge(async req => { originalReport = req; throw new Error("Report receipt unavailable"); });
    expect((await tools.callTool("send_to_lead", args, signal(), nativeReport)).isError).toBe(true);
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
      command: { case: "open", value: { project: (request.command.value as contract.OpenPairedWorker).project,
        role: "review", label: "Archive me",
        expectedGoalRevision: { value: a.store.getCollaborationGoal(goal.id).revision },
        device: (await listCollaborationExecutionTargets(peers, controller, create(contract.ListCollaborationExecutionTargetsRequestSchema,
          { goalId: goal.id, callerLeadSessionId: a.leadSessionId }), signal(), () => {})).devices[0]!.route } } });
    const archiveWorker = (await owner.manage(controller, second, signal())).worker!;
    const archived = await owner.manage(controller, create(contract.ManagePairedWorkerRequestSchema, { goalId: goal.id, callerLeadSessionId: a.leadSessionId,
      operationId: "confirmed-archive", command: { case: "update", value: { workerId: archiveWorker.workerId, expectedRevision: archiveWorker.revision,
        action: { case: "archive", value: true } } } }), signal());
    expect(archived.worker?.state).toBe("archived"); expect(b.host.isSessionActive(archiveWorker.sessionId)).toBe(false);
    expect(b.store.getSession(archiveWorker.sessionId).descriptor.deletedAt).toBeUndefined();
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
    let first = await send("queue-send-one", "one");
    const second = await send("queue-send-two", "two");
    const third = await send("queue-send-three", "three");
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
      stopOutcome: "already_queued"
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

  it("binds the original successfully created worker Session during a cold recovery", async () => {
    const fixture = await createFixture();
    const goal = fixture.manager.createGoal({ operationId: "worker-committed-session-goal", leadSessionId: fixture.leadSessionId,
      expectedSessionGeneration: fixture.leadGeneration, title: "Continue original creation", objective: "Bind the committed worker session." }).goal;
    const input = workerInput(goal.id, goal.revision, fixture.leadSessionId, {
      operationId: "worker-committed-session-create", label: "Verifier", role: "verification", assignment: ""
    });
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
    const sessionIds = reopened.listSessions({ includeArchived: true }).map(session => session.descriptor.id);
    await recovered.initialize();
    const worker = recovered.getTree(goal.id).workers[0]!;
    expect(worker).toMatchObject({ id: original.worker.id, status: "idle", sessionId, sessionGeneration: original.worker.sessionGeneration });
    expect(reopened.getOperation(input.operationId)).toMatchObject({ status: "completed", response: { workerId: worker.id } });
    expect((await recovered.createWorker(input)).worker.id).toBe(worker.id);
    expect(reopened.listSessions({ includeArchived: true }).map(session => session.descriptor.id)).toEqual(sessionIds);
    expect(reopened.listQueueItems({ sessionId })).toEqual([]);
    expect(nativeCreate).not.toHaveBeenCalled();
  });

  it("recovers an interrupted worker creation as unknown without replaying the native Session effect", async () => {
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
    const nativeOperationId = serviceOperationIdForTest(reserved.createOperationId, "session");
    fixture.store.claimDeferredEffectOperation({
      id: nativeOperationId,
      kind: "create_collaboration_worker_session",
      body: { workerId: reserved.id }
    });

    const recovered = new CollaborationGoalManager({
      store: fixture.store,
      sessionHost: fixture.host,
      readSettings: () => DEFAULT_COLLABORATION_SETTINGS
    });
    fixture.managers.push(recovered);
    await recovered.initialize();
    expect(fixture.store.getCollaborationWorker(reserved.id)).toMatchObject({
      status: "dispatch_unknown",
      runtimeReleased: false,
      lastError: { code: "COLLABORATION_WORKER_CREATE_UNKNOWN", retryable: true }
    });
    expect(fixture.store.getCollaborationWorker(reserved.id).sessionId).toBeUndefined();
    expect(fixture.store.getOperation(nativeOperationId).status).toBe("started");
    expect(fixture.store.listSessions({ includeArchived: true, includeDeleted: true })
      .filter((session) => session.descriptor.id !== fixture.leadSessionId)).toHaveLength(0);
  });

  it("recovers an interrupted stop with unconfirmed native work as unknown instead of claiming success", async () => {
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
    fixture.store.createRun({
      id: "run-stop-recovery",
      sessionId: created.worker.sessionId!,
      source: "system",
      state: "running",
      createdAt: Date.now()
    });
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

    const recovered = new CollaborationGoalManager({
      store: fixture.store,
      sessionHost: fixture.host,
      readSettings: () => DEFAULT_COLLABORATION_SETTINGS
    });
    fixture.managers.push(recovered);
    await recovered.initialize();
    expect(fixture.store.getCollaborationWorker(created.worker.id)).toMatchObject({
      status: "dispatch_unknown",
      runtimeReleased: false,
      lastError: { code: "COLLABORATION_WORKER_STOP_UNKNOWN", retryable: true }
    });
    expect(fixture.store.getOperation("stop-worker-recovery").status).toBe("started");
    expect(fixture.store.getRun("run-stop-recovery").descriptor.state).toBe("running");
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

async function createFixture(settings = DEFAULT_COLLABORATION_SETTINGS, adapter = new FakeBackendAdapter(PI_LIKE_PROFILE)) {
  const directory = mkdtempSync(join(tmpdir(), "joko-collaboration-goal-"));
  const store = new OperationalStore(join(directory, "operational.db"));
  const artifacts = new ArtifactStore({
    rootDirectory: join(directory, "artifacts"),
    repository: new OperationalArtifactRepository(store),
    ingestRoots: [directory]
  });
  await artifacts.initialize();
  const host = new SessionHost(store, artifacts, [adapter]);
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
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { store, host, manager, managers, leadSessionId, leadGeneration };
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

function serviceOperationIdForTest(seed: string, kind: string): string {
  return `${kind}:${createHash("sha256").update(seed).digest("hex")}`;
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
