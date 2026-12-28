import { Code, ConnectError } from "@connectrpc/connect";
import { selectableTaskModelGroupConfig } from "@joko/contracts";
import { networkHash, type OperationalStore, type PartnerModelRouteRecord } from "@joko/store";
import type { DevicePeerOwner } from "./device-peer-owner.js";
import type { HostedAgentSources } from "./hosted-agent-sources.js";
import type { PartnerManager } from "./partner-manager.js";
import type { TaskModelGroups } from "./task-model-groups.js";

type Models = ReturnType<PartnerManager["routineModels"]>;
export interface CompanionRouting {
  readonly groups?: Pick<TaskModelGroups, "list" | "fallbackReader" | "savedSelection" | "resolve" | "commitBoundRotation">;
  readonly hosted?: Pick<HostedAgentSources, "groupCatalog" | "captureCardModelTarget">;
  readonly peers?: Pick<DevicePeerOwner, "captureBinding">;
}
export interface CompanionSource {
  readonly executionDeviceId: string;
  readonly key: string;
  readonly controllerDeviceId: string;
}
const unavailable = () => new ConnectError("The chosen group model source is no longer available.", Code.FailedPrecondition);

/** An execution computer is owned by the original controller. Never infer it
 * from a display name, Provider id, a guest's identity or a replacement peer. */
export function captureCompanionSource(store: OperationalStore, routing: CompanionRouting | undefined, controllerDeviceId: string,
  route: PartnerModelRouteRecord, catalog?: ReturnType<HostedAgentSources["groupCatalog"]>) {
  const { backendId, providerId, modelId } = route;
  if (store.getBackend(backendId).descriptor.adapterKind !== "hosted") return;
  const entry = (catalog ?? routing?.hosted?.groupCatalog())?.find(item => item.backendId === backendId && item.available);
  if (!entry || !controllerDeviceId || !entry.catalog.nodeId) throw unavailable();
  const executionDeviceId = entry.received ? entry.catalog.nodeId : entry.source.targetDeviceId;
  const authority = !entry.received && routing?.peers?.captureBinding(controllerDeviceId, executionDeviceId, ["native_agents"]);
  if (!entry.received && (!authority || entry.source.controllerDeviceId !== controllerDeviceId)) throw unavailable();
  const pin = entry.received ? [entry.received.joinId, entry.received.shareId, entry.received.memberId, String(entry.received.generation)]
    : authority && [authority.identity.relationId, String(authority.identity.relationRevision)];
  const key = networkHash([controllerDeviceId, backendId, entry.source.backendId, executionDeviceId, entry.catalog.nodeId, pin]);
  const check = routing?.hosted?.captureCardModelTarget(backendId, providerId, modelId, controllerDeviceId);
  if (!check) throw unavailable();
  return { key, executionDeviceId, backendId, name: entry.name || executionDeviceId, check };
}

export function captureCompanionModel(store: OperationalStore, routing: CompanionRouting | undefined,
  route: PartnerModelRouteRecord, source?: CompanionSource) {
  const active = captureCompanionSource(store, routing, source?.controllerDeviceId ?? "", route);
  if (source?.key !== active?.key || source?.executionDeviceId !== active?.executionDeviceId) throw unavailable();
  return active?.check;
}

const matches = (route: Pick<PartnerModelRouteRecord, "backendId" | "providerId" | "modelId">, backendId: string, providerId: string, modelId: string) =>
  route.backendId === backendId && route.providerId === providerId && route.modelId === modelId;

export function companionCatalog(store: OperationalStore, routing: CompanionRouting | undefined, controllerDeviceId: string,
  offered: Models, withRemoteGroups = false) {
  const sources = new Map<string, { backendId: string; executionDeviceId: string; name: string; key: string }>();
  const directory = routing?.hosted?.groupCatalog();
  const models = offered.filter(({ route }) => {
    try {
      const active = captureCompanionSource(store, routing, controllerDeviceId, route, directory);
      if (active) {
        const { key, executionDeviceId, backendId, name } = active;
        sources.set(backendId, { key, executionDeviceId, backendId, name });
      }
      return true;
    } catch { return false; }
  });
  const groups = routing?.groups, config = groups && selectableTaskModelGroupConfig(groups.list());
  const eligible = groups?.fallbackReader(source =>
    source.kind === "local" ? !sources.has(source.backendId) : withRemoteGroups && sources.has(source.backendId));
  const modelGroups = config?.groups.flatMap(({ groupId, name }) => {
    const members = eligible?.(groupId)?.filter(candidate =>
      models.some(({ route }) => matches(route, candidate.backendId, candidate.providerId, candidate.modelId)));
    if (!members?.length) return [];
    // Include scheduled alternatives as well as today's route. A new computer,
    // model or re-grant requires the controller to review this group again.
    const remote = members.filter(member => sources.has(member.backendId));
    const sourceBackendIds = [...new Set(remote.map(member => member.backendId))].sort();
    const grants = remote.map(({ backendId, providerId, modelId }) =>
      networkHash([backendId, providerId, modelId, sources.get(backendId)!.key]));
    const modelSourceKey = remote.length ? networkHash([groupId, controllerDeviceId, [...new Set(grants)].sort()]) : "";
    return [{ groupId, name, modelSourceKey, sourceBackendIds }];
  }) ?? [];
  return { models, modelSources: [...sources.values()], modelGroups, modelGroupRevision: config?.revision };
}

/** Saved Home-only groups never acquire another computer automatically.
 * A separately confirmed group must still have its exact approved sources. */
export async function resolveCompanionGroup(routing: CompanionRouting | undefined, models: Models, id: string, hasImages: boolean,
  signal: AbortSignal, remote?: { store: OperationalStore; controllerDeviceId: string; key: string },
  reservation?: Pick<PartnerModelRouteRecord, "backendId" | "providerId" | "modelId">) {
  const groups = routing?.groups, selection = groups?.savedSelection(id);
  if (!groups || !selection) throw unavailable();
  const catalog = remote && companionCatalog(remote.store, routing, remote.controllerDeviceId, models, true);
  const group = catalog?.modelGroups.find(row => row.groupId === id);
  if (remote && (!remote.key || group?.modelSourceKey !== remote.key)) throw unavailable();
  const offered = catalog?.models ?? models;
  const assignment = await groups.resolve({ ...selection, hasImages }, { signal, requireReady: true,
    accepts: (source, model) => (source.kind === "local" || group?.sourceBackendIds.includes(source.backendId) === true)
      && (!reservation || matches(reservation, source.backendId, source.providerId, model.modelId))
      && (!hasImages || model.supportsImages) && offered.some(({ route }) => matches(route, source.backendId, source.providerId, model.modelId)) });
  if (!assignment) throw unavailable();
  assignment.assertCurrent();
  const profile = assignment.profile;
  const exact = offered.find(({ route }) => matches(route, profile.backendId, profile.providerId, profile.modelId));
  if (!exact) throw unavailable();
  const route: PartnerModelRouteRecord = { ...profile, effort: profile.effort ?? exact.route.effort };
  const device = catalog?.modelSources.find(row => row.backendId === profile.backendId);
  const source = remote && device && { controllerDeviceId: remote.controllerDeviceId, executionDeviceId: device.executionDeviceId, key: device.key };
  if (!!source !== (assignment.source.kind !== "local")) throw unavailable();
  const checkSource = remote && captureCompanionModel(remote.store, routing, route, source);
  const check = () => { assignment.assertCurrent(); checkSource?.(); };
  return { route, source, check, commitIsolated: () => { check(); assignment.commitIsolated(); },
    bind: (sessionId: string) => { check(); assignment.bind(sessionId); groups.commitBoundRotation(sessionId); } };
}
