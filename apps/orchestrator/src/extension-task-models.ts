import { networkHash, type OperationalStore, type PartnerModelRouteRecord } from "@joko/store";
import { modelRoutingEnabled } from "./backend-model-access.js";
import { captureCompanionModel, companionCatalog, resolveCompanionGroup, type CompanionRouting } from "./partner-network-models.js";
import { boundTaskModelGroupId, clearTaskModelGroupBinding } from "./task-model-groups.js";

export interface ExtensionTaskRoute {
  readonly backendId: string; readonly providerId: string; readonly modelId: string;
  readonly effort?: string; readonly fastMode: boolean | "ultrafast";
  readonly agentDeviceId?: string; readonly modelGroup?: string; readonly selectionKey?: string;
}
export interface ExtensionTaskModel {
  readonly route: ExtensionTaskRoute;
  readonly efforts: readonly string[];
  readonly supportsFastMode: boolean;
  readonly supportsUltrafastMode: boolean;
  readonly name: string;
  readonly sourceName?: string;
}
/** Only the host stores the controller identity. It cannot be supplied by a
 * plugin, inferred from an execution backend, or recovered from a label. */
export interface ExtensionModelBinding {
  readonly modelGroup?: string;
  readonly agentDeviceId?: string;
  readonly selectionKey: string;
  readonly controllerDeviceId?: string;
}
export interface ExtensionModelAssignment {
  readonly route: ExtensionTaskRoute;
  readonly binding?: ExtensionModelBinding;
  readonly check: () => void;
  readonly bind: (sessionId: string) => void;
  readonly commitIsolated?: () => void;
}
type Profile = Pick<ExtensionTaskRoute, "backendId" | "providerId" | "modelId">;
export const sameTaskModel = (a: Profile, b: Profile) =>
  a.backendId === b.backendId && a.providerId === b.providerId && a.modelId === b.modelId;
const localGroupKey = (id: string) => networkHash(["extension-local-group", id]);
const deviceKey = (route: Profile, key: string) => networkHash([route.backendId, route.providerId, route.modelId, key]);

export class ExtensionTaskModels {
  constructor(readonly store: OperationalStore, readonly routing: CompanionRouting | undefined,
    readonly unavailable: () => never) {}

  #offered() {
    return this.store.listBackends().flatMap(({ descriptor: backend }) => backend.models.flatMap(model => {
      if (!modelRoutingEnabled(this.store, backend.id, model.providerId, model.modelId)) return [];
      const route: PartnerModelRouteRecord = { backendId: backend.id, providerId: model.providerId, modelId: model.modelId,
        ...(model.defaultEffort ? { effort: model.defaultEffort } : {}), fastMode: false };
      return [{ route, efforts: [...model.thinkingLevels], supportsFastMode: model.supportsFastMode === true,
        supportsUltrafastMode: model.supportsUltrafastMode === true, name: model.displayName }];
    }));
  }
  #catalog(controllerDeviceId = "") {
    return companionCatalog(this.store, this.routing, controllerDeviceId, this.#offered(), true);
  }
  list(controllerDeviceId = ""): ExtensionTaskModel[] {
    const { models, modelSources, modelGroups } = this.#catalog(controllerDeviceId);
    const result: ExtensionTaskModel[] = models.map(model => {
      const device = modelSources.find(source => source.backendId === model.route.backendId);
      return device ? { ...model, sourceName: device.name, route: { ...model.route, agentDeviceId: device.executionDeviceId,
        selectionKey: deviceKey(model.route, device.key) } } : model;
    });
    const read = this.routing?.groups?.fallbackReader(source =>
      source.kind === "local" || modelSources.some(device => device.backendId === source.backendId));
    for (const group of modelGroups) {
      const first = read?.(group.groupId)?.find(route => models.some(model => sameTaskModel(model.route, route)));
      if (!first) continue;
      const device = modelSources.find(source => source.backendId === first.backendId);
      const names = modelSources.filter(source => group.sourceBackendIds.includes(source.backendId)).map(source => source.name);
      result.push({ route: { ...first, modelGroup: group.groupId, selectionKey: group.modelSourceKey || localGroupKey(group.groupId),
        ...(device && { agentDeviceId: device.executionDeviceId }) }, name: group.name, efforts: [],
        supportsFastMode: false, supportsUltrafastMode: false, ...(names.length && { sourceName: [...new Set(names)].join(", ") }) });
    }
    return result;
  }

  /** Settings must use an offer from the authenticated controller. SDK calls
   * can also select a named group or device within their live call scope. */
  select(route: ExtensionTaskRoute, controllerDeviceId: string, requireKey: boolean): ExtensionModelBinding | undefined {
    const hosted = this.store.getBackend(route.backendId).descriptor.adapterKind === "hosted";
    if (hosted !== !!route.agentDeviceId) return this.unavailable();
    if (!route.modelGroup && !hosted) return route.selectionKey ? this.unavailable() : undefined;
    const { modelSources, modelGroups } = this.#catalog(controllerDeviceId);
    const source = modelSources.find(device => device.backendId === route.backendId);
    if (hosted && (!source || route.agentDeviceId !== source.executionDeviceId)) return this.unavailable();
    const group = modelGroups.find(item => item.groupId === route.modelGroup);
    if (route.modelGroup && !group) return this.unavailable();
    const key = group ? group.modelSourceKey || localGroupKey(group.groupId) : deviceKey(route, source!.key);
    if ((requireKey || route.selectionKey !== undefined) && route.selectionKey !== key) return this.unavailable();
    return { selectionKey: key, ...(group ? { modelGroup: group.groupId } : { agentDeviceId: source!.executionDeviceId }),
      ...((group ? group.modelSourceKey : source) && { controllerDeviceId }) };
  }

  async prepare(route: ExtensionTaskRoute, controllerDeviceId: string, signal: AbortSignal, localBackendId?: string,
    worker?: { readonly hasImages: boolean }): Promise<ExtensionModelAssignment> {
    if (localBackendId && (route.backendId !== localBackendId || route.agentDeviceId || controllerDeviceId)) return this.unavailable();
    // A caller can supply a concrete fallback along with a group name. The
    // fallback must be authorized on its own. Never drop a reviewed device key.
    if (!worker && route.modelGroup && !this.#catalog(controllerDeviceId).modelGroups.some(item => item.groupId === route.modelGroup)
        && (!route.selectionKey || !route.agentDeviceId && route.selectionKey === localGroupKey(route.modelGroup))) {
      const { modelGroup: _group, selectionKey: _key, ...concrete } = route;
      return this.prepare(concrete, controllerDeviceId, signal, localBackendId);
    }
    const binding = this.select(route, controllerDeviceId, false);
    if (!binding) return { route, check: () => {}, bind: id => clearTaskModelGroupBinding(this.store, id) };
    const { modelGroup, selectionKey } = binding;
    if (modelGroup) {
      const offered = this.#offered().filter(item => !localBackendId || item.route.backendId === localBackendId);
      const assignment = await resolveCompanionGroup(this.routing, offered, modelGroup, worker?.hasImages ?? false, signal,
        binding.controllerDeviceId ? { store: this.store, controllerDeviceId, key: selectionKey } : undefined, worker ? route : undefined);
      const check = () => {
        assignment.check();
        if (binding.controllerDeviceId && this.#catalog(controllerDeviceId).modelGroups
          .find(item => item.groupId === modelGroup)?.modelSourceKey !== selectionKey) this.unavailable();
      };
      return { route: assignment.route, binding, check, bind: id => { check(); assignment.bind(id); },
        commitIsolated: () => { check(); assignment.commitIsolated(); } };
    }
    const { backendId, providerId, modelId, fastMode, effort } = route;
    const exact = { backendId, providerId, modelId, fastMode, ...(effort && { effort }) };
    const active = this.#device(exact, binding);
    const check = () => { active(); this.#device(exact, binding)(); };
    return { route: exact, binding, check, bind: id => { check(); clearTaskModelGroupBinding(this.store, id); } };
  }

  #device(profile: Profile, binding: ExtensionModelBinding) {
    const controllerDeviceId = binding.controllerDeviceId ?? "";
    const device = this.#catalog(controllerDeviceId).modelSources.find(row => row.backendId === profile.backendId);
    if (!device || !binding.modelGroup && (device.executionDeviceId !== binding.agentDeviceId
      || deviceKey(profile, device.key) !== binding.selectionKey)) return this.unavailable();
    return captureCompanionModel(this.store, this.routing, { ...profile, fastMode: false },
      { controllerDeviceId, key: device.key, executionDeviceId: device.executionDeviceId }) ?? this.unavailable();
  }

  /** A queued input may follow a legitimate group rotation, never a new
   * pairing, a different group, or a switch to an unapproved computer. */
  assertBound(id: string, profile: Profile, binding?: ExtensionModelBinding) {
    const groupId = boundTaskModelGroupId(this.store, id, profile);
    const hosted = this.store.getBackend(profile.backendId).descriptor.adapterKind === "hosted";
    if (!binding) {
      if (hosted || groupId) this.unavailable();
      return;
    }
    if (binding.modelGroup !== groupId) this.unavailable();
    if (groupId) {
      const group = this.#catalog(binding.controllerDeviceId).modelGroups.find(item => item.groupId === groupId);
      if (!group || (group.modelSourceKey || localGroupKey(groupId)) !== binding.selectionKey
        || hosted && !group.sourceBackendIds.includes(profile.backendId)
        || !this.routing?.groups?.fallbackReader(source => source.kind === "local" || group.sourceBackendIds.includes(source.backendId))
          (groupId)?.some(candidate => sameTaskModel(candidate, profile))) this.unavailable();
    }
    if (hosted || !groupId) this.#device(profile, binding)();
  }
  view(id: string, profile: Profile, binding?: ExtensionModelBinding) {
    const group = boundTaskModelGroupId(this.store, id, profile);
    const device = binding?.controllerDeviceId && this.#catalog(binding.controllerDeviceId).modelSources
      .find(row => row.backendId === profile.backendId);
    return { ...(group && { modelGroup: group }), ...(device && { agentDeviceId: device.executionDeviceId }) };
  }
}
