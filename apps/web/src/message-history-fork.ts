import { dialogueBackends, resolveNewSessionExecutionOptions } from "./components/new-session-options.js";
import type { AppSnapshot, MessageHistoryForkTarget } from "./model.js";
import type { ModelSelection } from "@joko/contracts";

/** Hosted Backends carry the approved device route in their catalog identity. */
export function messageHistoryForkRoutes(snapshot: AppSnapshot) {
  return dialogueBackends(snapshot.backends, snapshot.settings.backendSettings).flatMap(backend => {
    const options = resolveNewSessionExecutionOptions(backend, snapshot.models, "");
    const providers = new Set(snapshot.providers.filter(provider => provider.backendId === backend.id && provider.routingEnabled !== false
      && (provider.authenticationState === "authenticated" || provider.authenticationState === "notRequired")).map(provider => provider.id));
    const remote = backend.capabilities.get("model.remote_execution")?.supported === true;
    const models = options.availableModels.filter(model => providers.has(model.providerId)
      && (model.source?.kind === "device" || !remote && (model.source === undefined || model.source.kind === "local")));
    return options.modelSwitchSupported && models.length ? [{ backend, models, options }] : [];
  });
}

export function currentHistoryForkTarget(snapshot: AppSnapshot, target: MessageHistoryForkTarget): boolean {
  const route = messageHistoryForkRoutes(snapshot).find(candidate => candidate.backend.id === target.backendId);
  const model = route?.models.find(candidate => candidate.providerId === target.providerId && candidate.modelId === target.modelId);
  return !!route && !!model && (!target.effort || route.options.effortSupported && model.efforts.includes(target.effort))
    && (!target.fastMode || route.options.fastModeSupported && (target.fastMode === "ultrafast" ? model.supportsUltrafast === true : model.supportsFast));
}

export function historyForkSelectionMatches(target: MessageHistoryForkTarget, selection: ModelSelection | undefined): boolean {
  return selection?.model?.providerId === target.providerId && selection.model.modelId === target.modelId
    && selection.effortId === (target.effort ?? "") && selection.fastMode === (target.fastMode === true)
    && selection.ultrafastMode === (target.fastMode === "ultrafast");
}
