import { create, toJson } from "@bufbuild/protobuf";
import * as contract from "@joko/contracts";
import { AuthorizationError } from "@joko/store";
import { z } from "zod";
import { listCollaborationExecutionTargets } from "./collaboration-peer-catalog.js";
import type { BridgeToolCallContext, McpToolDescriptor } from "./mcp-router.js";
import type { PairedWorkerController } from "./paired-worker-controller.js";
import type { SessionHost } from "./session-host.js";
import { recordWorkerDispatch } from "./worker-dispatch-receipts.js";

const id = z.string().min(1).max(256);
const counter = z.string().regex(/^(0|[1-9]\d{0,18})$/u);
const revision = z.strictObject({ value: counter, etag: z.string().max(128).optional() });
const device = z.strictObject({ targetDeviceId: id, relationId: id, targetDeviceRevision: revision, relationRevision: revision, routeGeneration: counter });
const catalog = z.strictObject({ device: device.optional() });
const queueStatus = z.strictObject({ worker_id: id });
const project = z.strictObject({ serverId: id, targetId: id, targetRevision: revision, backendId: id, backendGeneration: counter, providerId: id, modelId: id });
const partner = z.strictObject({ id, profileVersion: counter, displayName: z.string().trim().min(1).max(256) });
const open = z.strictObject({ device, project, expected_goal_revision: counter, label: z.string().trim().min(1).max(64),
  role: z.string().trim().min(1).max(128), assignment: z.string().trim().max(32_000).optional(),
  working_directory: z.string().min(1).max(4096).optional().describe("An absolute directory within the selected project on the execution computer, when supported."),
  effort: id.optional(), speed: z.enum(["standard", "fast", "ultrafast"]).optional(), partner: partner.optional() });
const update = z.strictObject({ worker_id: id, expected_revision: counter, action: z.enum(["send", "interrupt", "stop", "retry", "release", "archive"]),
  message: z.string().trim().min(1).max(32_000).optional() });

export function pairedLeadTools(serverId: string): readonly McpToolDescriptor[] {
  const tool = (name: string, schema: z.ZodType, description: string, requiresPermission: boolean) => ({
    serverId, name, inputSchema: z.toJSONSchema(schema), description, requiresPermission, requiresNativeRoot: true as const
  });
  return [
    tool("list_execution_targets", catalog, "List computers authorized by the device that sent the current Lead input, including its bound Workers' reachability and live turns when available. Pass a returned device to read its trusted projects and permitted native models.", false),
    tool("get_paired_worker_queue_status", queueStatus, "Read an original paired Worker's reachability and live turn state. Queue depth fields are null when the remote queue snapshot is unavailable rather than reported as empty.", false),
    tool("create_paired_worker", open, "Create a Worker on the selected computer. Use the exact device and project from list_execution_targets and the current Goal revision.", true),
    tool("manage_paired_worker", update, "Send an assignment, interrupt the original assigned turn with a replacement message, stop the current assigned turn without queuing a replacement message, retry the original operation, release the binding (detaches the Lead without stopping the remote runtime), or archive an idle Worker after confirming runtime shutdown. Use its last reported revision.", true)
  ];
}

function routeIdentity(value: z.infer<typeof device>): contract.DevicePeerRouteIdentity {
  return create(contract.DevicePeerRouteIdentitySchema, { ...value, routeGeneration: BigInt(value.routeGeneration),
    relationRevision: { ...value.relationRevision, value: BigInt(value.relationRevision.value) },
    targetDeviceRevision: { ...value.targetDeviceRevision, value: BigInt(value.targetDeviceRevision.value) } });
}

/** Transport, permission and receipts are shared with the Lead panel. Only
 * the original owner's native turn can supply the controlling Device. */
export class PairedWorkerLeadTools {
  constructor(readonly controller: PairedWorkerController, readonly host: Pick<SessionHost, "captureOwnerInputConnection">) {}

  async call(name: string, args: Readonly<Record<string, unknown>>, goalId: string, context: BridgeToolCallContext, signal: AbortSignal) {
    if (!context.assertNativeRoot || !context.inputQueueItem
      || context.nativeRootQueueInput && context.nativeRootQueueInput.queueItemId !== context.inputQueueItem.id) {
      throw new AuthorizationError("The original native Lead input is required.");
    }
    const owner = this.host.captureOwnerInputConnection(context.sessionId, context.inputQueueItem);
    const lead = this.controller.goals.captureLeadForExecutionDevice(goalId, context.sessionId);
    const assertCurrent = () => {
      signal.throwIfAborted(); context.assertCurrent?.(); context.assertNativeRoot!(); context.nativeRootQueueInput?.assertCurrent(); owner.assertCurrent(); lead();
    };
    assertCurrent();
    const scope = { goalId, callerLeadSessionId: context.sessionId };
    if (name === "get_paired_worker_queue_status") {
      const selected = queueStatus.parse(args);
      const tree = await this.controller.readGoal(owner.connection, goalId, context.sessionId, signal);
      assertCurrent();
      const worker = tree.pairedWorkers?.find(worker => worker.workerId === selected.worker_id || worker.sessionId === selected.worker_id);
      if (!worker || worker.executionDeviceReachable === undefined) throw new AuthorizationError("The original execution device is unavailable.");
      return { worker_id: worker.workerId, worker_session_id: worker.sessionId, status: worker.state,
        ...(worker.executionTurnRunning !== undefined && { is_working: worker.executionTurnRunning, will_queue: worker.executionTurnRunning }),
        reachable: worker.executionDeviceReachable, queue_available: false, queued_count: null, queue_paused: null, queue: null, next_position: null,
        queue_notice: "Remote execution queue snapshot is unavailable; check is_working and reachable instead of assuming the queue is empty." };
    }
    if (name === "list_execution_targets") {
      const choice = catalog.parse(args);
      const result = await listCollaborationExecutionTargets(this.controller.peers, owner.connection,
        create(contract.ListCollaborationExecutionTargetsRequestSchema, { ...scope, device: choice.device && routeIdentity(choice.device) }), signal, assertCurrent);
      if (!result.catalog) {
        const tree = await this.controller.readGoal(owner.connection, goalId, context.sessionId, signal);
        assertCurrent();
        const workers = (tree.pairedWorkers ?? []).flatMap(worker => worker.executionDeviceReachable === undefined ? [] : [{
          worker_id: worker.workerId, device_id: worker.deviceId, reachable: worker.executionDeviceReachable,
          ...(worker.openedProfile && { working_directory: worker.openedProfile.workingDirectory }),
          ...(worker.executionTurnRunning !== undefined && { is_working: worker.executionTurnRunning, will_queue: worker.executionTurnRunning })
        }]);
        return { devices: result.devices.map(peer => ({ name: peer.displayName, platform: peer.platform,
          device: toJson(contract.DevicePeerRouteIdentitySchema, peer.route!, { alwaysEmitImplicit: true }) })), ...(workers.length > 0 ? { workers } : {}) };
      }
      return { server_id: result.catalog.serverId, goal_revision: this.controller.store.getCollaborationGoal(goalId).revision.toString(),
        supports_commands: result.catalog.supportsWorkerCommands, supports_working_directory: result.supportsWorkerDirectory,
        ...(result.catalog.partners.length > 0 ? { partners: result.catalog.partners.map(item => ({ id: item.id, profileVersion: item.profileVersion.toString(), displayName: item.displayName })) } : {}),
        targets: result.catalog.targets.map(target => ({
          name: target.displayName,
          model_options: target.models.map(model => ({ providerId: model.providerId, modelId: model.modelId, efforts: model.effortIds,
            fast: model.supportsFastMode, ultrafast: model.supportsUltrafastMode })),
          projects: target.models.map(model => ({ serverId: result.catalog!.serverId, backendId: target.backendId, targetId: target.targetId,
            targetRevision: { value: target.revision!.value.toString() }, backendGeneration: target.backendGeneration.toString(), providerId: model.providerId, modelId: model.modelId }))
        })) };
    }
    if (!/^[a-f0-9]{64}$/u.test(context.effectIdentity ?? "")) throw new AuthorizationError("The original native operation identity is required.");
    const request = create(contract.ManagePairedWorkerRequestSchema, { ...scope, operationId: `collaboration-tool:${name}:${context.effectIdentity}` });
    let managedAction: string | undefined;
    if (name === "create_paired_worker") {
      const selection = open.parse(args), project = selection.project;
      request.command = contract.pairedWorkerOpenCommand({
        device: routeIdentity(selection.device), expectedGoalRevision: { value: BigInt(selection.expected_goal_revision) },
        role: selection.role, label: selection.label, initialTask: selection.assignment ?? "",
        project: { ...project, targetRevision: { value: BigInt(project.targetRevision.value) }, backendGeneration: BigInt(project.backendGeneration),
          effort: selection.effort, fastMode: selection.speed === "fast", ultrafastMode: selection.speed === "ultrafast",
          ...(selection.partner ? { partner: { id: selection.partner.id, profileVersion: BigInt(selection.partner.profileVersion), displayName: selection.partner.displayName } } : {}) }
      }, selection.working_directory);
    } else if (name === "manage_paired_worker") {
      const selection = update.parse(args);
      managedAction = selection.action;
      const assigns = selection.action === "send" || selection.action === "interrupt";
      if (assigns !== (selection.message !== undefined)) throw new Error("Provide a message when sending or replacing an assignment.");
      request.command = { case: "update", value: create(contract.PairedWorkerActionSchema, { workerId: selection.worker_id,
        expectedRevision: { value: BigInt(selection.expected_revision) },
        action: selection.action === "send" || selection.action === "interrupt" ? { case: selection.action, value: selection.message! } : { case: selection.action, value: true } }) };
    } else throw new Error("Unknown paired Worker action.");
    const result = await this.controller.manage(owner.connection, request, signal, assertCurrent, "lead-tool");
    assertCurrent();
    const dispatched = managedAction === "send" || managedAction === "interrupt";
    if ((dispatched || name === "create_paired_worker") && result.worker?.sessionId) {
      recordWorkerDispatch(this.controller.store, this.host, context, {
        kind: dispatched ? "paired-send" : "paired-create", operationId: request.operationId, goalId,
        workerId: result.worker.workerId, workerSessionId: result.worker.sessionId, deviceId: result.worker.deviceId
      });
    }
    const queuedMessageId = dispatched
      ? (this.controller.operationQueueItemId?.(request.operationId)
        ?? result.interruptReceipt?.queueItemId
        ?? (result.worker?.lastQueueItemId || undefined))
      : undefined;
    const replyAccessBlock = contract.replyAccessBlockKind(result.replyAccessBlock);
    return {
      ...(dispatched && result.worker ? {
        worker_id: result.worker.workerId,
        ...(result.worker.sessionId ? { worker_session_id: result.worker.sessionId } : {}),
        ...(result.worker.label ? { worker_label: result.worker.label } : {}),
        ...(result.worker.role ? { worker_role: result.worker.role } : {}),
        ...(queuedMessageId ? { queued_message_id: queuedMessageId } : {})
      } : {}),
      worker: toJson(contract.PairedWorkerSchema, result.worker!, { alwaysEmitImplicit: true }),
      ...((dispatched || name === "create_paired_worker") && replyAccessBlock ? {
        reply_access_block: replyAccessBlock
      } : {}),
      ...(managedAction === "release" ? {
        remote_runtime_retained: true,
        notice: "Only the Lead binding was released; the remote Worker session and runtime on the execution computer were not stopped or archived."
      } : {}),
      ...(result.interruptReceipt && { interrupt_receipt: toJson(contract.PairedWorkerInterruptReceiptSchema, result.interruptReceipt) })
    };
  }
}
