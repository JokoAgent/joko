import { create, toJson } from "@bufbuild/protobuf";
import * as contract from "@joko/contracts";
import { AuthorizationError } from "@joko/store";
import { z } from "zod";
import { listCollaborationExecutionTargets } from "./collaboration-peer-catalog.js";
import type { BridgeToolCallContext, McpToolDescriptor } from "./mcp-router.js";
import type { PairedWorkerController } from "./paired-worker-controller.js";
import type { SessionHost } from "./session-host.js";

const id = z.string().min(1).max(256);
const counter = z.string().regex(/^(0|[1-9]\d{0,18})$/u);
const revision = z.strictObject({ value: counter, etag: z.string().max(128).optional() });
const device = z.strictObject({ targetDeviceId: id, relationId: id, targetDeviceRevision: revision, relationRevision: revision, routeGeneration: counter });
const catalog = z.strictObject({ device: device.optional() });
const project = z.strictObject({ serverId: id, targetId: id, targetRevision: revision, backendId: id, backendGeneration: counter, providerId: id, modelId: id });
const open = z.strictObject({ device, project, expected_goal_revision: counter, label: z.string().trim().min(1).max(64),
  role: z.string().trim().min(1).max(128), assignment: z.string().trim().max(32_000).optional() });
const update = z.strictObject({ worker_id: id, expected_revision: counter, action: z.enum(["send", "retry", "release", "archive"]),
  message: z.string().trim().min(1).max(32_000).optional() });

export function pairedLeadTools(serverId: string): readonly McpToolDescriptor[] {
  const tool = (name: string, schema: z.ZodType, description: string, requiresPermission: boolean) => ({
    serverId, name, inputSchema: z.toJSONSchema(schema), description, requiresPermission, requiresNativeRoot: true as const
  });
  return [
    tool("list_execution_targets", catalog, "List computers authorized by the device that sent the current Lead input. Pass a returned device to read its trusted projects and permitted native models.", false),
    tool("create_paired_worker", open, "Create a Worker on the selected computer. Use the exact device and project from list_execution_targets and the current Goal revision.", true),
    tool("manage_paired_worker", update, "Send an assignment, retry the original operation, release the binding, or archive an idle Worker. Use its last reported revision.", true)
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
    if (name === "list_execution_targets") {
      const choice = catalog.parse(args);
      const result = await listCollaborationExecutionTargets(this.controller.peers, owner.connection,
        create(contract.ListCollaborationExecutionTargetsRequestSchema, { ...scope, device: choice.device && routeIdentity(choice.device) }), signal, assertCurrent);
      if (!result.catalog) return { devices: result.devices.map(peer => ({ name: peer.displayName, platform: peer.platform,
        device: toJson(contract.DevicePeerRouteIdentitySchema, peer.route!, { alwaysEmitImplicit: true }) })) };
      return { server_id: result.catalog.serverId, goal_revision: this.controller.store.getCollaborationGoal(goalId).revision.toString(),
        supports_commands: result.catalog.supportsWorkerCommands,
        targets: result.catalog.targets.map(target => ({
          name: target.displayName,
          projects: target.models.map(model => ({ serverId: result.catalog!.serverId, backendId: target.backendId, targetId: target.targetId,
            targetRevision: { value: target.revision!.value.toString() }, backendGeneration: target.backendGeneration.toString(), providerId: model.providerId, modelId: model.modelId }))
        })) };
    }
    if (!/^[a-f0-9]{64}$/u.test(context.effectIdentity ?? "")) throw new AuthorizationError("The original native operation identity is required.");
    const request = create(contract.ManagePairedWorkerRequestSchema, { ...scope, operationId: `collaboration-tool:${name}:${context.effectIdentity}` });
    if (name === "create_paired_worker") {
      const selection = open.parse(args), project = selection.project;
      request.command = { case: "open", value: create(contract.OpenPairedWorkerSchema, {
        device: routeIdentity(selection.device), expectedGoalRevision: { value: BigInt(selection.expected_goal_revision) },
        role: selection.role, label: selection.label, initialTask: selection.assignment ?? "",
        project: { ...project, targetRevision: { value: BigInt(project.targetRevision.value) }, backendGeneration: BigInt(project.backendGeneration) }
      }) };
    } else if (name === "manage_paired_worker") {
      const selection = update.parse(args);
      if ((selection.action === "send") !== (selection.message !== undefined)) throw new Error("Provide a message only when sending an assignment.");
      request.command = { case: "update", value: create(contract.PairedWorkerActionSchema, { workerId: selection.worker_id,
        expectedRevision: { value: BigInt(selection.expected_revision) },
        action: selection.action === "send" ? { case: "send", value: selection.message! } : { case: selection.action, value: true } }) };
    } else throw new Error("Unknown paired Worker action.");
    const result = await this.controller.manage(owner.connection, request, signal);
    assertCurrent();
    return { worker: toJson(contract.PairedWorkerSchema, result.worker!, { alwaysEmitImplicit: true }) };
  }
}
