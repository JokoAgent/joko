import { Code, ConnectError } from "@connectrpc/connect";
import { selectableTaskModelGroupConfig } from "@joko/contracts";
import { networkHash, type OperationalStore, type PartnerModelRouteRecord } from "@joko/store";
import type { DevicePeerOwner } from "./device-peer-owner.js";
import type { HostedAgentSources } from "./hosted-agent-sources.js";
import type { PartnerManager } from "./partner-manager.js";
import type { TaskModelGroups } from "./task-model-groups.js";

type Models = ReturnType<PartnerManager["routineModels"]>;
export interface CompanionRouting {
  readonly groups?: Pick<TaskModelGroups, "list" | "localFallbackReader" | "savedSelection" | "resolve" | "commitBoundRotation">;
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
function captureSource(store: OperationalStore, routing: CompanionRouting | undefined, controllerDeviceId: string,
  route: PartnerModelRouteRecord) {
  const { backendId, providerId, modelId } = route;
  if (store.getBackend(backendId).descriptor.adapterKind !== "hosted") return;
  const entry = routing?.hosted?.groupCatalog().find(item => item.backendId === backendId && item.available);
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
  const active = captureSource(store, routing, source?.controllerDeviceId ?? "", route);
  if (source?.key !== active?.key || source?.executionDeviceId !== active?.executionDeviceId) throw unavailable();
  return active?.check;
}

const matches = (route: PartnerModelRouteRecord, backendId: string, providerId: string, modelId: string) =>
  route.backendId === backendId && route.providerId === providerId && route.modelId === modelId;

export function companionCatalog(store: OperationalStore, routing: CompanionRouting | undefined, controllerDeviceId: string, offered: Models) {
  const sources = new Map<string, { backendId: string; executionDeviceId: string; name: string; key: string }>();
  const models = offered.filter(({ route }) => {
    try {
      const active = captureSource(store, routing, controllerDeviceId, route);
      if (active) {
        const { key, executionDeviceId, backendId, name } = active;
        sources.set(backendId, { key, executionDeviceId, backendId, name });
      }
      return true;
    } catch { return false; }
  });
  const groups = routing?.groups, config = groups && selectableTaskModelGroupConfig(groups.list());
  const local = groups?.localFallbackReader();
  const modelGroups = config?.groups.filter(group => local?.(group.groupId)?.some(candidate =>
    models.some(({ route }) => matches(route, candidate.backendId, candidate.providerId, candidate.modelId))))
    .map(({ groupId, name }) => ({ groupId, name })) ?? [];
  return { models, modelSources: [...sources.values()], modelGroups, modelGroupRevision: config?.revision };
}

/** Use the same Home-local service admission boundary as saved Partner groups.
 * The selected route is concrete so that the lane never schedules it a second time. */
export async function resolveCompanionGroup(routing: CompanionRouting | undefined, models: Models, id: string, hasImages: boolean,
  signal: AbortSignal) {
  const groups = routing?.groups, selection = groups?.savedSelection(id);
  if (!groups || !selection) throw unavailable();
  const assignment = await groups.resolve({ ...selection, hasImages }, { signal, requireReady: true,
    accepts: (source, model) => source.kind === "local" && (!hasImages || model.supportsImages)
      && models.some(({ route }) => matches(route, source.backendId, source.providerId, model.modelId)) });
  if (!assignment) throw unavailable();
  assignment.assertCurrent();
  const profile = assignment.profile;
  const exact = models.find(({ route }) => matches(route, profile.backendId, profile.providerId, profile.modelId));
  if (!exact) throw unavailable();
  const route: PartnerModelRouteRecord = { ...profile, effort: profile.effort ?? exact.route.effort };
  return { route, check: assignment.assertCurrent, commitIsolated: assignment.commitIsolated,
    bind: (sessionId: string) => { assignment.bind(sessionId); groups.commitBoundRotation(sessionId); } };
}
