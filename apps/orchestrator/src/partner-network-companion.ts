import { lstat } from "node:fs/promises";
import type { PartnerWorkbenchLocalProjectIdentity } from "@joko/core";
import { currentPartnerWorkbenchProjectRoot } from "./partner-workbench-project.js";
import type { PartnerNetworkPlanWorkspaces } from "./partner-network-plan-workspaces.js";
import { create, toJson } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import { networkHash, type OperationalStore, type PartnerModelRouteRecord, type PartnerProfileRecord } from "@joko/store";
import type { PartnerManager } from "./partner-manager.js";
import { companionCatalog, type CompanionRouting, type CompanionSource } from "./partner-network-models.js";

const scope = "partner-network-companions";
type Models = ReturnType<PartnerManager["routineModels"]>;
export interface LocalCompanionSettings {
  readonly version: 1;
  readonly revision: number;
  readonly systemPrompt: string;
  readonly route?: PartnerModelRouteRecord;
  readonly source?: CompanionSource;
  readonly taskModelGroupId?: string;
  readonly groupSource?: Pick<CompanionSource, "controllerDeviceId" | "key">;
  readonly project?: "none" | ProjectGrant;
}

interface ProjectGrant {
  readonly key: string;
  readonly targetId: string;
  readonly path: string;
  readonly localIdentity: PartnerWorkbenchLocalProjectIdentity;
}

function projectOption(target: ReturnType<OperationalStore["getTarget"]>, identity: PartnerWorkbenchLocalProjectIdentity) {
  const { descriptor, metadata } = target;
  if (!descriptor.trusted || descriptor.managed || descriptor.remoteWorkspace || !descriptor.workspaceRoot) return;
  if (metadata && typeof metadata === "object" && ("deletedAt" in metadata
    || "kind" in metadata && String(metadata.kind).startsWith("partner_"))) return;
  return { key: networkHash([descriptor.id, descriptor.workspaceRoot, String(target.revision), identity.device, identity.inode]),
    name: descriptor.displayName, directory: descriptor.workspaceRoot, targetId: descriptor.id };
}

export function assertCompanionProject(store: OperationalStore, project: ProjectGrant) {
  const target = store.findTarget(project.targetId);
  if (!target || projectOption(target, project.localIdentity)?.key !== project.key
    || currentPartnerWorkbenchProjectRoot(project, process.platform !== "linux") !== project.path) {
    throw new ConnectError("The chosen group project is no longer available.", Code.FailedPrecondition);
  }
}

export function companionKey(room: contract.PartnerNetworkRoom, actor: contract.PartnerNetworkActor, joinId: string): string {
  return networkHash([room.hostServerId, room.id, joinId, room.selfId, actor.id, actor.partnerId]);
}

export function localCompanion(store: OperationalStore, key: string): LocalCompanionSettings {
  const saved = store.findSetting<LocalCompanionSettings>("service", scope, key)?.value;
  if (saved === undefined) return { version: 1, revision: 0, systemPrompt: "" };
  if (saved.version !== 1 || !Number.isSafeInteger(saved.revision) || saved.revision < 1
    || typeof saved.systemPrompt !== "string" || saved.systemPrompt.length > 8000
    || saved.source && (!saved.route || !saved.source.key || !saved.source.controllerDeviceId || !saved.source.executionDeviceId)
    || saved.groupSource && (!saved.taskModelGroupId || !saved.groupSource.key || !saved.groupSource.controllerDeviceId)
    || saved.taskModelGroupId !== undefined && (!saved.taskModelGroupId || saved.route)) throw new Error("Invalid local companion settings.");
  return saved;
}

function encodeRoute(route: PartnerModelRouteRecord) {
  return { backendId: route.backendId, selection: { model: { providerId: route.providerId, modelId: route.modelId },
    effortId: route.effort, ...contract.encodeModelSpeed(route.fastMode) } };
}

export function checkCompanionRoute(route: PartnerModelRouteRecord, models: Models) {
  const choice = models.find(({ route: current }) => current.backendId === route.backendId && current.providerId === route.providerId && current.modelId === route.modelId);
  if (!choice || route.effort !== undefined && !choice.efforts.includes(route.effort) && route.effort !== choice.route.effort
    || !contract.supportsModelSpeed(choice, route.fastMode)) throw new ConnectError("The chosen companion model or settings are unavailable.", Code.FailedPrecondition);
}

function decodeSettings(request: contract.ConfigurePartnerNetworkCompanionRequest, before: LocalCompanionSettings,
  catalog: ReturnType<typeof companionCatalog>, controllerDeviceId: string): LocalCompanionSettings {
  const { models, modelSources, modelGroups, modelGroupRevision } = catalog;
  const input = request.replacement!;
  if (!request.supportsModelSources && (input.modelSourceKey || input.executionDeviceId || input.taskModelGroupId || before.source || before.taskModelGroupId)
    || !request.supportsGroupModelSources && (input.groupModelSourceKey || before.groupSource)) {
    throw new ConnectError("Update this client to edit the original group model.", Code.FailedPrecondition);
  }
  if (!!input.taskModelGroupId !== (request.expectedModelGroupRevision !== undefined)
    || input.groupModelSourceKey && !input.taskModelGroupId
    || !input.modelOverride && (input.modelSourceKey || input.executionDeviceId)
    || input.taskModelGroupId && input.modelOverride) throw new ConnectError("Select one group model.", Code.InvalidArgument);
  if (input.systemPrompt.length > 8000 || input.systemPrompt.includes("\0")) throw new ConnectError("Invalid group instructions.", Code.InvalidArgument);
  const base = { version: 1 as const, revision: before.revision + 1, systemPrompt: input.systemPrompt.trim() };
  if (input.taskModelGroupId) {
    if (modelGroupRevision !== request.expectedModelGroupRevision || !modelGroups.some(item =>
      item.groupId === input.taskModelGroupId && item.modelSourceKey === input.groupModelSourceKey)) {
      throw new ConnectError("The selected model group or an execution computer changed.", Code.Aborted);
    }
    return { ...base, taskModelGroupId: input.taskModelGroupId,
      ...(input.groupModelSourceKey && { groupSource: { key: input.groupModelSourceKey, controllerDeviceId } }) };
  }
  if (!input.modelOverride) return base;
  const { backendId, selection } = input.modelOverride;
  if (!selection?.model || selection.fastMode && selection.ultrafastMode) throw new ConnectError("Invalid companion model.", Code.InvalidArgument);
  const route: PartnerModelRouteRecord = { backendId, providerId: selection.model.providerId, modelId: selection.model.modelId,
    ...(selection.effortId ? { effort: selection.effortId } : {}), fastMode: contract.decodeModelSpeed(selection) };
  checkCompanionRoute(route, models);
  const device = modelSources.find(source => source.backendId === backendId);
  if ((device?.key ?? "") !== input.modelSourceKey || (device?.executionDeviceId ?? "") !== input.executionDeviceId) {
    throw new ConnectError("The chosen group model computer changed.", Code.FailedPrecondition);
  }
  return { ...base, route, ...(device && { source: { key: device.key, executionDeviceId: device.executionDeviceId, controllerDeviceId } }) };
}

export async function configureLocalCompanion(store: OperationalStore, serverId: string, room: contract.PartnerNetworkRoom,
  request: contract.ConfigurePartnerNetworkCompanionRequest, profile: PartnerProfileRecord, models: () => Models, assertCurrent: () => void,
  controllerDeviceId: string, workspaces?: PartnerNetworkPlanWorkspaces, routing?: CompanionRouting) {
  const actor = room.members.find(member => member.id === request.actorId);
  const owner = room.members.find(member => member.id === room.selfId);
  if (!actor || actor.kind !== "partner" || actor.state !== "joined" || actor.ownerId !== room.selfId || actor.homeServerId !== serverId
    || actor.homeAuthorizationRequired || actor.partnerId !== profile.id || request.partnerId !== profile.id || profile.lifecycle !== "active"
    || profile.initializationState !== "ready" || room.state !== "active" || room.availability !== "available" || owner?.state !== "joined"
    || room.id !== request.roomId || room.hostServerId !== request.hostServerId || room.joinId !== request.joinId) {
    throw new ConnectError("The companion is unavailable on this Home.", Code.PermissionDenied);
  }
  if (actor.accessRevision !== request.accessRevision) throw new ConnectError("The original companion membership changed.", Code.Aborted);
  const key = companionKey(room, actor, request.joinId);
  const save = request.replacement;
  if (save && (!request.operationId || request.operationId.length > 160) || !save && (request.operationId || request.expectedRevision)) {
    throw new ConnectError("Invalid companion settings request.", Code.InvalidArgument);
  }
  assertCurrent();
  const projects = workspaces ? (await Promise.all(store.listTargets().map(async target => {
    const { workspaceRoot: root, trusted, managed, remoteWorkspace } = target.descriptor;
    if (!trusted || managed || remoteWorkspace || !root) return;
    const info = await lstat(root, { bigint: true }).catch(() => undefined);
    if (!info?.isDirectory()) return;
    return projectOption(target, { root, device: String(info.dev), inode: String(info.ino) });
  }))).filter(option => option !== undefined) : [];
  assertCurrent();
  let project: LocalCompanionSettings["project"];
  if (save && (!["", "none", "project"].includes(save.projectMode) || (save.projectMode === "project") !== !!save.projectKey)) {
    throw new ConnectError("Invalid group project selection.", Code.InvalidArgument);
  }
  const operationId = "network-companion:" + networkHash([key, request.operationId]);
  if (save?.projectMode === "none") project = "none";
  if (save?.projectMode === "project" && !store.findOperation(operationId)) {
    const option = projects.find(row => row.key === save.projectKey);
    if (!workspaces || !option) throw new ConnectError("Unknown group project.", Code.FailedPrecondition);
    const path = await workspaces.validateProject(option.directory, assertCurrent);
    const info = await lstat(path, { bigint: true });
    if (path !== option.directory || !info.isDirectory()) throw new ConnectError("The group project changed.", Code.Aborted);
    project = { key: option.key, targetId: option.targetId, path, localIdentity: { root: path, device: String(info.dev), inode: String(info.ino) } };
    assertCompanionProject(store, project);
    assertCurrent();
  }
  const catalog = companionCatalog(store, request.supportsModelSources ? routing : undefined, controllerDeviceId, models(),
    request.supportsGroupModelSources);
  const settings = !save ? localCompanion(store, key) : store.runOperation({
    id: operationId, kind: "partner_network_companion",
    body: { key, hash: networkHash(toJson(contract.ConfigurePartnerNetworkCompanionRequestSchema, request)) }
  }, storage => {
    assertCurrent();
    const before = localCompanion(storage, key);
    if (request.expectedRevision !== BigInt(before.revision)) throw new ConnectError("The companion settings changed. Refresh them first.", Code.Aborted);
    const next = { ...decodeSettings(request, before, catalog, controllerDeviceId), ...(project ? { project } : {}) };
    storage.setSetting("service", scope, key, next);
    return next;
  }).value;
  return create(contract.ConfigurePartnerNetworkCompanionResponseSchema, { revision: BigInt(settings.revision), supportsModelSources: true,
    modelSources: catalog.modelSources, modelGroups: catalog.modelGroups, modelGroupRevision: catalog.modelGroupRevision,
    projects: projects.map(({ key, name, directory }) => ({ key, name, directory })), groupDirectory: workspaces?.project(room) ?? "",
    settings: { systemPrompt: settings.systemPrompt, projectMode: !settings.project ? "" : settings.project === "none" ? "none" : "project",
      taskModelGroupId: settings.taskModelGroupId, modelSourceKey: settings.source?.key, executionDeviceId: settings.source?.executionDeviceId,
      groupModelSourceKey: settings.groupSource?.key,
      projectKey: settings.project && settings.project !== "none" ? settings.project.key : "", modelOverride: settings.route ? encodeRoute(settings.route) : undefined },
    models: catalog.models.map(model => ({ ...model, route: encodeRoute(model.route) })) });
}
