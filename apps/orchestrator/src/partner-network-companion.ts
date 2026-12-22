import { create, toJson } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import { networkHash, type OperationalStore, type PartnerModelRouteRecord, type PartnerProfileRecord } from "@joko/store";
import type { PartnerManager } from "./partner-manager.js";

const scope = "partner-network-companions";
type Models = ReturnType<PartnerManager["routineModels"]>;
export interface LocalCompanionSettings {
  readonly version: 1;
  readonly revision: number;
  readonly systemPrompt: string;
  readonly route?: PartnerModelRouteRecord;
}

export function companionKey(room: contract.PartnerNetworkRoom, actor: contract.PartnerNetworkActor, joinId: string): string {
  return networkHash([room.hostServerId, room.id, joinId, room.selfId, actor.id, actor.partnerId]);
}

export function localCompanion(store: OperationalStore, key: string): LocalCompanionSettings {
  const saved = store.findSetting<LocalCompanionSettings>("service", scope, key)?.value;
  if (saved === undefined) return { version: 1, revision: 0, systemPrompt: "" };
  if (saved.version !== 1 || !Number.isSafeInteger(saved.revision) || saved.revision < 1
    || typeof saved.systemPrompt !== "string" || saved.systemPrompt.length > 8000) throw new Error("Invalid local companion settings.");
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

function decodeSettings(input: contract.PartnerNetworkCompanionSettings, revision: number, models: Models): LocalCompanionSettings {
  if (input.systemPrompt.length > 8000 || input.systemPrompt.includes("\0")) throw new ConnectError("Invalid group instructions.", Code.InvalidArgument);
  const base = { version: 1 as const, revision, systemPrompt: input.systemPrompt.trim() };
  if (!input.modelOverride) return base;
  const { backendId, selection } = input.modelOverride;
  if (!selection?.model || selection.fastMode && selection.ultrafastMode) throw new ConnectError("Invalid companion model.", Code.InvalidArgument);
  const route: PartnerModelRouteRecord = { backendId, providerId: selection.model.providerId, modelId: selection.model.modelId,
    ...(selection.effortId === undefined ? {} : { effort: selection.effortId }), fastMode: contract.decodeModelSpeed(selection) };
  checkCompanionRoute(route, models);
  return { ...base, route };
}

export function configureLocalCompanion(store: OperationalStore, serverId: string, room: contract.PartnerNetworkRoom,
  request: contract.ConfigurePartnerNetworkCompanionRequest, profile: PartnerProfileRecord, models: Models, assertCurrent: () => void) {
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
  const settings = !save ? localCompanion(store, key) : store.runOperation({
    id: "network-companion:" + networkHash([key, request.operationId]), kind: "partner_network_companion",
    body: { key, hash: networkHash(toJson(contract.ConfigurePartnerNetworkCompanionRequestSchema, request)) }
  }, storage => {
    assertCurrent();
    const before = localCompanion(storage, key);
    if (request.expectedRevision !== BigInt(before.revision)) throw new ConnectError("The companion settings changed. Refresh them first.", Code.Aborted);
    const next = decodeSettings(save, before.revision + 1, models);
    storage.setSetting("service", scope, key, next);
    return next;
  }).value;
  return create(contract.ConfigurePartnerNetworkCompanionResponseSchema, { revision: BigInt(settings.revision),
    settings: { systemPrompt: settings.systemPrompt, modelOverride: settings.route ? encodeRoute(settings.route) : undefined },
    models: models.map(model => ({ ...model, route: encodeRoute(model.route) })) });
}
