import type { AppSnapshot, BackendView, ModelView, NewSessionDraftSelection, PermissionMode, TargetView } from "../model.js";
import { isRoutableConversationModel } from "../model-capabilities.js";
import { isModelVisible, type ModelPickerOwnerPreferences } from "../model-picker-preferences.js";
import { modelSourceAccess } from "../model-source-access.js";
import { modelSourceSelectable } from "../model-source-catalog.js";
import { advertisedPermissionModes } from "./backend-control-capabilities.js";

export interface NewSessionExecutionOptions {
  readonly availableModels: readonly ModelView[];
  readonly selectedModel?: ModelView;
  readonly modelSwitchSupported: boolean;
  readonly modelSelectable: boolean;
  readonly effortSupported: boolean;
  readonly effortSelectable: boolean;
  readonly fastModeSupported: boolean;
  readonly fastModeSelectable: boolean;
  readonly permissionModes: readonly PermissionMode[];
  readonly permissionSelectable: boolean;
  readonly planModeSupported: boolean;
}

type BackendNewTaskSettings = AppSnapshot["settings"]["backendSettings"];

export function resolveNewSessionExecutionOptions(backend: BackendView | undefined, models: readonly ModelView[], modelKey: string): NewSessionExecutionOptions {
  const availableModels = backend === undefined
    ? []
    : models.filter((model) => model.backendId === backend.id && isRoutableConversationModel(model) && modelSourceSelectable(model));
  const modelSwitchSupported = backend?.capabilities.get("model.switch")?.supported === true;
  const selectedModel = modelSwitchSupported ? availableModels.find((model) => modelKeyFor(model.providerId, model.modelId) === modelKey) : undefined;
  const effortSupported = backend?.capabilities.get("model.effort")?.supported === true;
  const fastModeSupported = backend?.capabilities.get("model.fast_mode")?.supported === true;
  const permissionModes = newSessionPermissionModes(backend);
  return {
    availableModels,
    ...(selectedModel === undefined ? {} : { selectedModel }),
    modelSwitchSupported,
    modelSelectable: modelSwitchSupported && availableModels.length > 0,
    effortSupported,
    effortSelectable: effortSupported && (selectedModel?.efforts.length ?? 0) > 0,
    fastModeSupported,
    fastModeSelectable: fastModeSupported && (selectedModel?.supportsFast === true || selectedModel?.supportsUltrafast === true),
    permissionModes,
    permissionSelectable: backend?.capabilities.get("permission.modes")?.supported === true && permissionModes.length > 1,
    planModeSupported: backend?.capabilities.get("plan_mode")?.supported === true
  };
}

const nativeSubscriptionDefaults = [
  { backendId: "codex", providerId: "openai", models: ["gpt-6.3-astra", "gpt-6.2-astra", "gpt-6-astra", "gpt-6.2-sol"]
    .flatMap(id => [id, "chatgpt/" + id]) },
  { backendId: "claude-code", providerId: "claude-code", models: ["claude-opus-5-5", "anthropic/claude-opus-5-5"] }
];

/** Suggestions for fresh tasks only. Keep the actual provider and model ID from this Home. */
export function newSessionModelDefaults(snapshot: Pick<AppSnapshot, "models" | "providers" | "backends" | "settings">,
  preferences: Pick<ModelPickerOwnerPreferences, "visibility">) {
  const available = dialogueBackends(snapshot.backends, snapshot.settings.backendSettings)
    .filter(backend => backend.capabilities.get("model.switch")?.supported);
  const candidates = new Map(available.map(backend => [backend.id, resolveNewSessionExecutionOptions(backend, snapshot.models, "")
    .availableModels.filter(model => isModelVisible(preferences, backend.id, model.providerId, model.modelId, model.defaultVisible)
      && modelSourceAccess(backend, model, model, snapshot.providers).available)]));
  const byBackend = new Map<string, ModelView>();
  let preferredBackendId: string | undefined;
  for (const { backendId, providerId, models } of nativeSubscriptionDefaults) {
    const source = snapshot.providers.find(provider => provider.backendId === backendId && provider.id === providerId);
    if (!source || source.kind !== "subscription" || source.ownerManaged || source.routingEnabled === false
      || source.authenticationState !== "authenticated") continue;
    const entries = candidates.get(backendId)?.filter(model => model.providerId === providerId
      && (model.source === undefined || model.source.kind === "local")
      && (model.providerAccessKind === undefined || model.providerAccessKind === "subscription"));
    if (!entries?.length) continue;
    const selected = models.map(id => entries.find(model => model.modelId === id)).find(model => model !== undefined) ?? entries[0]!;
    byBackend.set(backendId, selected);
    preferredBackendId ??= backendId;
  }
  for (const [backendId, entries] of candidates) {
    if (!byBackend.has(backendId) && entries[0]) byBackend.set(backendId, entries[0]);
  }
  return { byBackend, preferredBackendId };
}

export function newSessionTargets(
  targets: readonly TargetView[],
  settings: BackendNewTaskSettings
): readonly TargetView[] {
  return targets.filter((target) => !target.archived && backendAcceptsNewTasks(target.backendId, settings));
}

export function dialogueBackends(
  backends: readonly BackendView[],
  settings?: BackendNewTaskSettings
): readonly BackendView[] {
  return backends.filter((backend) => backend.health !== "unavailable"
    && backend.capabilities.get("input.text")?.supported === true
    && (settings === undefined || backendAcceptsNewTasks(backend.id, settings)));
}

export function unavailableRemoteDialogueBackend(
  backends: readonly BackendView[],
  settings: BackendNewTaskSettings,
  backendId: string
): BackendView | undefined {
  if (!backendAcceptsNewTasks(backendId, settings)) return undefined;
  return backends.find(backend => backend.id === backendId && backend.health === "unavailable"
    && backend.capabilities.get("model.remote_execution")?.supported === true
    && backend.capabilities.get("input.text")?.supported === true);
}

export function newSessionSelectionValue(selection: NewSessionDraftSelection): string {
  return selection.kind === "target" ? `target:${selection.targetId}` : `dialogue:${selection.backendId}`;
}

export function parseNewSessionSelection(
  value: string,
  targets: readonly TargetView[],
  backends: readonly BackendView[]
): NewSessionDraftSelection | undefined {
  const separator = value.indexOf(":");
  if (separator < 0) return undefined;
  const kind = value.slice(0, separator);
  const id = value.slice(separator + 1);
  if (kind === "target" && targets.some((target) => target.id === id && !target.archived)) return { kind: "target", targetId: id };
  if (kind === "dialogue" && dialogueBackends(backends).some((backend) => backend.id === id)) return { kind: "dialogue", backendId: id };
  return undefined;
}

export function defaultNewSessionSelection(
  targets: readonly TargetView[],
  backends: readonly BackendView[],
  preferredBackendId?: string
): NewSessionDraftSelection | undefined {
  if (preferredBackendId !== undefined) {
    const preferredTarget = targets.find(candidate => !candidate.archived && candidate.backendId === preferredBackendId);
    if (preferredTarget) return { kind: "target", targetId: preferredTarget.id };
    const preferredBackend = dialogueBackends(backends).find(candidate => candidate.id === preferredBackendId);
    return preferredBackend === undefined ? undefined : { kind: "dialogue", backendId: preferredBackend.id };
  }
  const target = targets.find((candidate) => !candidate.archived);
  if (target !== undefined) return { kind: "target", targetId: target.id };
  const backend = dialogueBackends(backends)[0];
  return backend === undefined ? undefined : { kind: "dialogue", backendId: backend.id };
}

function newSessionPermissionModes(backend: AppSnapshot["backends"][number] | undefined): readonly PermissionMode[] {
  const modes = advertisedPermissionModes(backend);
  // Ask remains the safe creation default. Other modes require an exact
  // option advertised by the current Backend instance.
  return modes.length > 0 ? modes : ["ask"];
}

function modelKeyFor(providerId: string, modelId: string): string {
  return `${providerId}\u0000${modelId}`;
}

function backendAcceptsNewTasks(backendId: string, settings: BackendNewTaskSettings): boolean {
  const entry = settings.find(setting => setting.backendId === backendId);
  return entry?.enabled !== false && !entry?.pluginEngine?.preferences?.hidden;
}
