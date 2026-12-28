import { create, toJsonString } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { ModelKeySchema, SetupPluginEnginesSchema, type SetupPluginEngineEntry, type SetupPluginEngines } from "@joko/contracts";
import { operationBodyHash, type OperationalStore } from "@joko/store";
import { backendModelAccessSettingKey, readBackendModelAccess, replaceBackendModelAccess } from "./backend-model-access.js";
import type { ExtensionCatalogManager } from "./extension-catalog.js";
import { approvedPluginEngines, pluginEngineSettings, savePluginEnginePreferences } from "./plugin-engine-preferences.js";
import { pluginBindingKey, type PluginLocation } from "./setup-plugin-preferences.js";
import { checkSetupSettingsSize } from "./setup-settings-limits.js";

export interface SetupEngineCatalog {
  readonly store: OperationalStore;
  readonly catalog?: ExtensionCatalogManager;
  readonly locations: readonly PluginLocation[];
  readonly redact: (text: string) => string;
}

function key(row: Pick<SetupPluginEngineEntry, "binding" | "engineId" | "packageRevision">) {
  return row.binding && JSON.stringify([pluginBindingKey(row.binding), row.engineId, row.packageRevision]);
}

function candidates({ store, catalog, locations, redact }: SetupEngineCatalog) {
  const installed = new Map(locations.map(row => [row.extension.id, row]));
  const backends = new Map(store.listBackends().map(row => [row.descriptor.id, row.descriptor]));
  return [...approvedPluginEngines(catalog)].flatMap(([id, grant]) => {
    const location = installed.get(grant.extensionId), backend = backends.get(id);
    if (!location || !backend || backend.health === "unavailable" || location.extension.owner.kind !== "resource"
      || location.extension.owner.resourceId !== grant.binding.resourceId
      || location.extension.owner.discoveredRevision !== grant.binding.discoveredRevision
      || !backend.providers?.some(provider => provider.providerId === id)) return [];
    const settings = pluginEngineSettings(store, backend, grant, location.extension.revision);
    const identity = { binding: location.binding, engineId: grant.engine.id, packageRevision: grant.binding.discoveredRevision };
    const access = readBackendModelAccess(store, id);
    const preferences = settings.preferences!;
    const suspended = access.disabledProviderIds.includes(id);
    const disabledModelIds = access.disabledModels.filter(model => model.providerId === id).map(model => model.modelId);
    if ([identity.engineId, preferences.name ?? "", ...disabledModelIds, ...preferences.modelEfforts.map(row => row.modelId)]
      .some(text => redact(text) !== text)) return [];
    const receiverToken = operationBodyHash({ key: key(identity), editToken: settings.editToken,
      access: store.findSetting("service", "orchestrator", backendModelAccessSettingKey(id))?.revision ?? 0n });
    const availableModels = backend.models.filter(model => model.providerId === id && redact(model.modelId) === model.modelId)
      .map(model => ({ modelId: model.modelId, efforts: [...model.thinkingLevels] }));
    return [{ backend, access, receiverToken, availableModels, entry: { ...identity, preferences, suspended, disabledModelIds } }];
  });
}

export function setupPluginEngines(input: SetupEngineCatalog, receiving: boolean) {
  const group = create(SetupPluginEnginesSchema, {
    entries: candidates(input).flatMap(({ entry, receiverToken, availableModels }) => {
      if (receiving) return [{ ...entry, receiverToken, availableModels }];
      const { name, hidden, modelEfforts } = entry.preferences;
      return name || hidden || modelEfforts.length || entry.suspended || entry.disabledModelIds.length ? [entry] : [];
    })
  });
  checkSetupSettingsSize(Buffer.byteLength(toJsonString(SetupPluginEnginesSchema, group)));
  return group.entries.length ? group : undefined;
}

export function applySetupPluginEngines(input: SetupEngineCatalog, group: SetupPluginEngines) {
  checkSetupSettingsSize(Buffer.byteLength(toJsonString(SetupPluginEnginesSchema, group)));
  const invalid = () => new ConnectError("Review each plugin engine setting once.", Code.InvalidArgument);
  if (!group.entries.length) throw invalid();
  const targets = new Map(candidates(input).map(row => [key(row.entry), row]));
  const refreshEngines: string[] = [];
  let appliedFields = 0, retainedFields = 0;
  for (const row of group.entries) {
    const match = key(row), incoming = row.preferences;
    if (!match || !row.receiverToken || row.availableModels.length || !incoming
      || new Set(incoming.modelEfforts.map(model => model.modelId)).size !== incoming.modelEfforts.length
      || new Set(row.disabledModelIds).size !== row.disabledModelIds.length) throw invalid();
    const target = targets.get(match);
    if (!target) throw new ConnectError("The installed plugin engine no longer matches.", Code.FailedPrecondition);
    targets.delete(match);
    const { entry, access, backend } = target;
    const { name, hidden, modelEfforts } = entry.preferences;
    const addName = incoming.name !== undefined && name === undefined;
    const addHidden = incoming.hidden && !hidden;
    const efforts = incoming.modelEfforts.filter(row => !modelEfforts.some(local => local.modelId === row.modelId));
    const suspend = row.suspended && !entry.suspended;
    const disable = row.disabledModelIds.length > 0 && !entry.disabledModelIds.length;
    const requested = Number(incoming.name !== undefined) + Number(incoming.hidden) + incoming.modelEfforts.length
      + Number(row.suspended) + Number(row.disabledModelIds.length > 0);
    if (!requested) throw invalid();
    const applied = Number(addName) + Number(addHidden) + efforts.length + Number(suspend) + Number(disable);
    retainedFields += requested - applied;
    if (!applied) continue;
    if (target.receiverToken !== row.receiverToken) throw new ConnectError("Review the current engine and settings.", Code.Aborted);
    if (disable && row.disabledModelIds.some(id => !target.availableModels.some(model => model.modelId === id))) {
      throw new ConnectError("The plugin model is no longer available.", Code.FailedPrecondition);
    }
    if (addName || addHidden || efforts.length) {
      savePluginEnginePreferences(input.store, backend, { name: name ?? incoming.name, hidden: hidden || addHidden,
        modelEfforts: [...modelEfforts, ...efforts] }, input.redact);
      if (addName || efforts.length) refreshEngines.push(backend.id);
    }
    if (suspend || disable) {
      if (suspend) access.disabledProviderIds.push(backend.id);
      if (disable) for (const modelId of row.disabledModelIds) {
        access.disabledModels.push(create(ModelKeySchema, { providerId: backend.id, modelId }));
      }
      replaceBackendModelAccess(input.store, backend.id, access.disabledProviderIds, access.disabledModels);
    }
    appliedFields += applied;
  }
  return { appliedFields, retainedFields, refreshEngines };
}
