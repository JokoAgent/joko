import { networkHash, type MessagingChatOverrides, type MessagingRouteRecord, type OperationalStore } from "@joko/store";
import { captureCompanionModel, companionCatalog, resolveCompanionGroup, type CompanionRouting } from "./partner-network-models.js";
import type { SessionHost } from "./session-host.js";

export interface MessagingModelSources extends CompanionRouting {
  readonly models: SessionHost["listSelectableTaskModels"];
}

export interface ChatAdmission {
  readonly route: MessagingRouteRecord;
  readonly runtime?: { runtimeBackendId: string; explicitModelSourceKey: string };
  readonly check?: () => void;
  readonly bind?: (sessionId: string) => void;
}

function unavailable(): never {
  throw new Error("The selected chat model or computer is no longer available. Review the chat settings.");
}

// Only publish names and opaque, controller-specific choices. Never take
// a remote identity or an assignment supplied by the settings client.
export class MessagingModelDirectory {
  constructor(private readonly store: OperationalStore, private readonly owner: MessagingModelSources) {}

  private catalog(controller: string) {
    if (!controller) return unavailable();
    const offered = this.store.listBackends().flatMap(({ descriptor: backend }) =>
      this.owner.models(backend.id).map(model => ({
        route: { backendId: backend.id, providerId: model.providerId, modelId: model.modelId,
          effort: model.defaultEffortUnknown ? undefined : model.defaultEffort ?? model.thinkingLevels[0], fastMode: false },
        name: model.displayName, efforts: [...model.thinkingLevels],
        supportsFastMode: model.supportsFastMode === true && backend.capabilities.get("model.fast_mode")?.supported === true,
        supportsUltrafastMode: model.supportsUltrafastMode === true && backend.capabilities.get("model.fast_mode")?.supported === true
      })));
    const catalog = companionCatalog(this.store, this.owner, controller, offered, true);
    const groups = catalog.modelGroups.map(group => ({ ...group, key: networkHash([
      "messaging", controller, group.groupId, String(catalog.modelGroupRevision), group.modelSourceKey
    ]) }));
    return { ...catalog, groups };
  }

  list(controller: string) {
    const { groups, modelSources } = this.catalog(controller);
    return [
      ...modelSources.map(({ key, name, backendId }) => ({ key, name, backendId, computers: [] as string[] })),
      ...groups.map(({ key, name, groupId, sourceBackendIds }) => ({ key, name, taskModelGroupId: groupId,
        computers: modelSources.filter(item => sourceBackendIds.includes(item.backendId)).map(item => item.name) }))
    ];
  }

  review(input: MessagingChatOverrides, targetId?: string) {
    if (!targetId || !input.modelSource) return unavailable();
    const { descriptor: target, metadata } = this.store.getTarget(targetId);
    if (!target.trusted || target.remoteWorkspace || metadata && typeof metadata === "object" && "deletedAt" in metadata) return unavailable();
    const { key, controllerDeviceId } = input.modelSource;
    const { groups, models, modelSources } = this.catalog(controllerDeviceId);
    const group = groups.find(item => item.key === key);
    if (group) {
      if (input.modelId !== undefined || input.providerId !== undefined || input.effort !== undefined || input.fastMode) return unavailable();
      return { group, models };
    }
    const source = modelSources.find(item => item.key === key);
    const selected = source && models.find(({ route }) => route.backendId === source.backendId
      && route.providerId === input.providerId && route.modelId === input.modelId);
    if (!source || !selected || input.effort !== undefined && !selected.efforts.includes(input.effort)
      || input.fastMode === true && !selected.supportsFastMode
      || input.fastMode === "ultrafast" && !selected.supportsUltrafastMode) return unavailable();
    const route = { ...selected.route, effort: input.effort, fastMode: input.fastMode };
    const check = captureCompanionModel(this.store, this.owner, route, { ...source, controllerDeviceId });
    if (!check) return unavailable();
    check();
    return { route, check };
  }

  async admit(base: MessagingRouteRecord, hasImages: boolean, signal: AbortSignal): Promise<ChatAdmission> {
    const { modelSource } = base;
    if (!modelSource) return { route: base };
    const { key, controllerDeviceId } = modelSource;
    const reviewed = this.review(base, base.targetId);
    const group = reviewed.group;
    const assignment = group ? await resolveCompanionGroup(this.owner, reviewed.models, group.groupId, hasImages, signal,
      group.modelSourceKey ? { store: this.store, controllerDeviceId, key: group.modelSourceKey } : undefined) : undefined;
    const model = assignment?.route ?? reviewed.route;
    if (!model) return unavailable();
    const check = () => {
      signal.throwIfAborted();
      this.review(base, base.targetId);
      assignment?.check();
      reviewed.check?.();
    };
    check();
    return { route: { ...base, ...model }, runtime: { runtimeBackendId: model.backendId, explicitModelSourceKey: key },
      check, bind: assignment?.bind };
  }
}
