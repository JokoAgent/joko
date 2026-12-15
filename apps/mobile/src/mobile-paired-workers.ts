import { create, equals } from "@bufbuild/protobuf";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { CollaborationInterruptStopOutcome, DevicePeerRouteIdentitySchema, DevicePeerCapabilityKind, ManagePairedWorkerRequestSchema, PairedWorkerOperationState, PermissionMode,
  encodeModelSpeed, pairedWorkerOpenCommand, pairedWorkerPermission, pairedWorkerRequestBody, type CollaborationGoal, type DevicePeerDescriptor, type DevicePeerRouteIdentity,
  type GetPairedWorkerOperationResponse, type ListCollaborationExecutionTargetsResponse, type ManagePairedWorkerRequest, type PairedWorker } from "@joko/contracts";
import type { MobileWorkerForm, MobileWorkerPartner, MobileWorkerTarget } from "./mobile-collaboration";
import type { MobileConnectionProfile } from "./connection-storage";

export interface MobileWorkerPlacement {
  readonly deviceId: string; readonly relationId: string; readonly deviceRevision: string; readonly relationRevision: string; readonly routeGeneration: string;
  readonly serverId: string; readonly backendId: string; readonly backendGeneration: string; readonly targetRevision: string;
  readonly supportsWorkingDirectory?: true;
}
export type MobilePairedAction = { readonly kind: "send" | "interrupt"; readonly message: string } | { readonly kind: "stop" | "archive" | "release" | "retry" };
export interface MobilePairedOperation {
  readonly goalId: string; readonly requestDigest: string; readonly workerId: string; readonly ownerDigest: string;
  readonly action: "open" | MobilePairedAction["kind"];
}
export interface MobileWorkerDiscovery {
  devices(signal: AbortSignal): Promise<readonly DevicePeerDescriptor[]>;
  projects(device: DevicePeerRouteIdentity, signal: AbortSignal): Promise<readonly MobileWorkerTarget[]>;
}
const id = (value: unknown): value is string => typeof value === "string" && value.trim() === value && value.length > 0 && value.length <= 512 && !/[\u0000-\u001f\u007f]/u.test(value);
const counter = (value: unknown) => typeof value === "string" && /^[1-9][0-9]{0,19}$/u.test(value) && BigInt(value) <= 18_446_744_073_709_551_615n;

export function validWorkerPlacement(value: unknown): value is MobileWorkerPlacement {
  const place = value as MobileWorkerPlacement | undefined;
  return !!place && Object.keys(place).length === (place.supportsWorkingDirectory === true ? 10 : 9) && (place.supportsWorkingDirectory === undefined || place.supportsWorkingDirectory === true)
    && [place.deviceId, place.relationId, place.serverId, place.backendId].every(id)
    && [place.deviceRevision, place.relationRevision, place.routeGeneration, place.targetRevision].every(counter)
    && typeof place.backendGeneration === "string" && /^(?:0|[1-9][0-9]{0,15})$/u.test(place.backendGeneration) && BigInt(place.backendGeneration) <= BigInt(Number.MAX_SAFE_INTEGER);
}
export function validPairedOperation(value: unknown): value is MobilePairedOperation {
  const record = value as MobilePairedOperation | undefined;
  return !!record && Object.keys(record).every(key => ["goalId", "requestDigest", "action", "workerId", "ownerDigest"].includes(key))
    && id(record.goalId) && [record.requestDigest, record.ownerDigest].every(value => typeof value === "string" && /^sha256:[0-9a-f]{64}$/u.test(value))
    && ["open", "send", "interrupt", "stop", "archive", "release", "retry"].includes(record.action)
    && id(record.workerId);
}
export function placementRoute(place: MobileWorkerPlacement): DevicePeerRouteIdentity {
  if (!validWorkerPlacement(place)) throw new Error("The original Worker execution route is invalid.");
  return create(DevicePeerRouteIdentitySchema, { targetDeviceId: place.deviceId, relationId: place.relationId, relationRevision: { value: BigInt(place.relationRevision) },
    targetDeviceRevision: { value: BigInt(place.deviceRevision) }, routeGeneration: BigInt(place.routeGeneration) });
}
export function sameWorkerPlacement(left: MobileWorkerPlacement | undefined, right: MobileWorkerPlacement | undefined): boolean {
  return left && right ? validWorkerPlacement(left) && validWorkerPlacement(right) && left.serverId === right.serverId && left.backendId === right.backendId
    && left.backendGeneration === right.backendGeneration && left.targetRevision === right.targetRevision && equals(DevicePeerRouteIdentitySchema, placementRoute(left), placementRoute(right))
    : left === right;
}
export function assertExecutionSelection(form: MobileWorkerForm, targets: readonly MobileWorkerTarget[]): void {
  const model = form.model, target = targets.find(item => item.id === form.targetId && sameWorkerPlacement(item.placement, form.placement));
  const route = target?.models.find(value => value.providerId === model?.providerId && value.modelId === model?.modelId);
  if (!target?.permissionModes.includes(form.permissionMode) || form.workingDirectory && !target.placement?.supportsWorkingDirectory || !model || !route
    || form.partner && !target.partners?.some(partner => partner.partnerId === form.partner!.partnerId && partner.profileVersion === form.partner!.profileVersion)
    || model.effortId && !route.efforts.some(effort => effort.id === model.effortId) || model.fastMode === true && !route.supportsFastMode
    || model.fastMode === "ultrafast" && !route.supportsUltrafastMode) throw new Error("The selected execution project or model changed. Review the Worker form.");
}
export function mobileExecutionDevices(response: ListCollaborationExecutionTargetsResponse): readonly DevicePeerDescriptor[] {
  const devices = new Set<string>();
  if (response.catalog || response.devices.some(device => {
    const route = device.route;
    if (!route || !id(route.targetDeviceId) || !id(route.relationId) || !counter(route.targetDeviceRevision?.value.toString())
      || !counter(route.relationRevision?.value.toString()) || !counter(route.routeGeneration.toString()) || devices.has(route.targetDeviceId)
      || ![DevicePeerCapabilityKind.COLLABORATION_WORKERS, DevicePeerCapabilityKind.NATIVE_AGENTS, DevicePeerCapabilityKind.FILES,
        DevicePeerCapabilityKind.PROCESS].every(capability => device.capabilities.includes(capability))) return true;
    devices.add(route.targetDeviceId); return false;
  })) throw new Error("The execution computer list is invalid.");
  return response.devices;
}
export function mobileExecutionTargets(response: ListCollaborationExecutionTargetsResponse, device: DevicePeerRouteIdentity): readonly MobileWorkerTarget[] {
  const catalog = response.catalog;
  if (!catalog || !id(catalog.serverId) || response.devices.length) throw new Error("The original execution computer did not return its projects.");
  if (!catalog.supportsWorkerCommands) return [];
  const partnerIds = new Set<string>();
  const partners: MobileWorkerPartner[] = catalog.partners.map(partner => {
    const version = partner.profileVersion.toString();
    if (!id(partner.id) || !id(partner.displayName) || !counter(version) || partnerIds.has(partner.id)) {
      throw new Error("A Worker Partner is invalid.");
    }
    partnerIds.add(partner.id);
    return { partnerId: partner.id, displayName: partner.displayName, profileVersion: version };
  });
  const targets = new Set<string>();
  return catalog.targets.map(target => {
    const placement: MobileWorkerPlacement = { deviceId: device.targetDeviceId, relationId: device.relationId,
      deviceRevision: device.targetDeviceRevision?.value.toString() ?? "", relationRevision: device.relationRevision?.value.toString() ?? "", routeGeneration: device.routeGeneration.toString(),
      serverId: catalog.serverId, backendId: target.backendId, backendGeneration: target.backendGeneration.toString(), targetRevision: target.revision?.value.toString() ?? "",
      ...(response.supportsWorkerDirectory && { supportsWorkingDirectory: true }) };
    if (!validWorkerPlacement(placement) || !id(target.targetId) || targets.has(target.targetId) || !target.models.length) throw new Error("A Worker project is invalid.");
    targets.add(target.targetId);
    const keys = new Set<string>();
    const models = target.models.map(model => {
      const key = JSON.stringify([model.providerId, model.modelId]);
      if (!id(model.providerId) || !id(model.modelId) || keys.has(key) || !model.effortIds.every(id)) throw new Error("A Worker model is invalid.");
      keys.add(key);
      return { key, providerId: model.providerId, providerName: model.providerId, modelId: model.modelId, displayName: model.displayName || model.modelId,
        efforts: model.effortIds.map((effort, order) => ({ id: effort, label: effort, order, default: false })), supportsFastMode: model.supportsFastMode, supportsUltrafastMode: model.supportsUltrafastMode };
    });
    target.permissionModes.forEach(pairedWorkerPermission);
    return { id: target.targetId, name: target.displayName || target.targetId, backendId: target.backendId, backendName: target.backendId, models,
      placement, ...(partners.length ? { partners } : {}), permissionModes: [...new Set([PermissionMode.ASK, ...target.permissionModes])], canSetEffort: true, canSetFastMode: true };
  });
}

export function pairedWorkerOpen(goal: CollaborationGoal, form: MobileWorkerForm, label: string, operationId: string): ManagePairedWorkerRequest {
  const place = form.placement, model = form.model;
  if (!place || !model || !goal.revision?.value) throw new Error("Select the execution computer's project and model.");
  const open = {
    device: placementRoute(place), expectedGoalRevision: goal.revision, role: form.role, label, initialTask: form.initialTask,
    project: { serverId: place.serverId, backendId: place.backendId, backendGeneration: BigInt(place.backendGeneration), targetId: form.targetId,
      targetRevision: { value: BigInt(place.targetRevision) }, providerId: model.providerId, modelId: model.modelId, effort: model.effortId,
      ...encodeModelSpeed(model.fastMode), permissionMode: form.permissionMode,
      ...(form.partner ? { partner: { id: form.partner.partnerId, displayName: form.partner.displayName, profileVersion: BigInt(form.partner.profileVersion) } } : {}) } };
  return create(ManagePairedWorkerRequestSchema, { operationId, goalId: goal.goalId, callerLeadSessionId: goal.leadSessionId,
    command: pairedWorkerOpenCommand(open, form.workingDirectory) });
}
export function pairedWorkerUpdate(goal: CollaborationGoal, worker: PairedWorker, action: MobilePairedAction, operationId: string): ManagePairedWorkerRequest {
  if (!mobilePairedActions(worker).includes(action.kind)) throw new Error("The original Worker cannot accept that action.");
  const change = action.kind === "send" || action.kind === "interrupt" ? { case: action.kind, value: action.message.trim() } : { case: action.kind, value: true };
  if (!worker.revision?.value || !change.value) throw new Error("Select a current Worker and enter its original assignment.");
  return create(ManagePairedWorkerRequestSchema, { operationId, goalId: goal.goalId, callerLeadSessionId: goal.leadSessionId,
    command: { case: "update", value: { workerId: worker.workerId, expectedRevision: worker.revision, action: change } } });
}
export function mobilePairedActions(worker: PairedWorker): readonly MobilePairedAction["kind"][] {
  if (worker.executionDeviceReachable === undefined || worker.state === "released" || worker.state === "archived") return [];
  if (worker.state === "archiving" || worker.state === "releasing") return ["retry"];
  if (worker.state !== "ready") return ["retry", "release", "archive"];
  if (worker.executionDeviceReachable && worker.executionTurnRunning === true) {
    return ["send", "interrupt", "stop", "release", "archive"];
  }
  return worker.executionDeviceReachable && worker.executionTurnRunning !== undefined ? ["send", "interrupt", "release", "archive"] : ["send", "release", "archive"];
}
const sha = (value: unknown) => bytesToHex(sha256(new TextEncoder().encode(JSON.stringify(value))));
type PairedOwner = Pick<MobileConnectionProfile, "profileId" | "serverId" | "deviceId" | "connectionId" | "origin" | "endpointPublicKey">;
export function pairedOwnerDigest(owner: PairedOwner): string {
  // A verified node can change routes. Unpinned legacy entries are confined to the original origin.
  return "sha256:" + sha([owner.profileId, owner.serverId, owner.deviceId, owner.connectionId,
    owner.endpointPublicKey ? ["key", owner.endpointPublicKey] : ["origin", owner.origin]]);
}
export function ownsMobilePairedOperation(record: MobilePairedOperation, owner: PairedOwner): boolean {
  return record.ownerDigest === pairedOwnerDigest(owner);
}
export function mobilePairedOperation(request: ManagePairedWorkerRequest, owner: PairedOwner): MobilePairedOperation {
  const requestDigest = "sha256:" + sha(["string", pairedWorkerRequestBody(request)]), ownerDigest = pairedOwnerDigest(owner);
  const command = request.command;
  if (command.case === "open" || command.case === "openInDirectory") {
    const workerId = "worker-" + sha([request.goalId, owner.deviceId, request.operationId]);
    return { goalId: request.goalId, action: "open", workerId, requestDigest, ownerDigest };
  }
  if (command.case !== "update" || !command.value.action.case) throw new Error("The original Worker action is missing.");
  return { goalId: request.goalId, action: command.value.action.case, workerId: command.value.workerId, requestDigest, ownerDigest };
}
export function mobilePairedOutcome(result: GetPairedWorkerOperationResponse, operationId: string, record: MobilePairedOperation): "pending" | "applied" | "rejected" {
  if (result.operationId !== operationId || result.workerId !== record.workerId) throw new Error("Another Worker operation returned a receipt.");
  if (result.state === PairedWorkerOperationState.PENDING) return "pending";
  if (result.state === PairedWorkerOperationState.REJECTED && record.action === "open") return "rejected";
  if (result.state !== PairedWorkerOperationState.APPLIED || (record.action === "send" || record.action === "interrupt") && !id(result.queueItemId)
    // The operation has an optional queue ID. Only the nested interruption
    // receipt uses an empty proto3 string for a stop without a replacement.
    || record.action === "stop" && result.queueItemId !== undefined
    || (record.action === "interrupt" || record.action === "stop") && (result.interruptReceipt?.operationId !== operationId
      || (record.action === "interrupt" ? result.interruptReceipt.queueItemId !== result.queueItemId : result.interruptReceipt.queueItemId !== "")
      || ![CollaborationInterruptStopOutcome.STOPPED, CollaborationInterruptStopOutcome.NOT_RUNNING, CollaborationInterruptStopOutcome.REQUESTED,
        CollaborationInterruptStopOutcome.UNCONFIRMED].includes(result.interruptReceipt.stopOutcome))) throw new Error("The execution computer did not confirm the original Worker effect.");
  return "applied";
}
