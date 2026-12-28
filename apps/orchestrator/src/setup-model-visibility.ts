import { create, toJsonString } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { isPluginAcpBackend, ModelKeySchema, ModelRouteRefSchema, SetupDisabledProviderSchema, SetupModelVisibilitySchema, type SetupModelVisibility } from "@joko/contracts";
import type { BackendDescriptor } from "@joko/core";
import type { OperationalStore } from "@joko/store";
import { readBackendModelAccess, replaceBackendModelAccess } from "./backend-model-access.js";
import { checkSetupSettingsSize } from "./setup-settings-limits.js";

export function setupModelVisibility(store: OperationalStore, backends: readonly BackendDescriptor[]): SetupModelVisibility {
  const portable = create(SetupModelVisibilitySchema);
  for (const backend of [...backends].sort((a, b) => a.id.localeCompare(b.id))) {
    // Installation-local engine and split account ids cannot identify a route on another computer.
    if (isPluginAcpBackend(backend.id)) continue;
    const current = readBackendModelAccess(store, backend.id);
    for (const providerId of current.disabledProviderIds) portable.disabledProviders.push(
      create(SetupDisabledProviderSchema, { backendId: backend.id, providerId }));
    for (const model of current.disabledModels) portable.disabledModels.push(
      create(ModelRouteRefSchema, { backendId: backend.id, providerId: model.providerId, modelId: model.modelId }));
    if (current.disabledProviderIds.length || current.disabledModels.length) {
      checkSetupSettingsSize(Buffer.byteLength(toJsonString(SetupModelVisibilitySchema, portable)));
    }
  }
  return portable;
}

export function applySetupModelVisibility(
  store: OperationalStore,
  backends: readonly BackendDescriptor[],
  group: SetupModelVisibility,
  validate: (backendId: string, providerId: string, modelId?: string) => boolean
) {
  checkSetupSettingsSize(Buffer.byteLength(toJsonString(SetupModelVisibilitySchema, group)));
  const current = setupModelVisibility(store, backends);
  const providerField = group.disabledProviders.length > 0, modelField = group.disabledModels.length > 0;
  if (!providerField && !modelField) throw new ConnectError("Choose an explicit model access setting.", Code.InvalidArgument);
  const providers = providerField && !current.disabledProviders.length ? group.disabledProviders : [];
  const models = modelField && !current.disabledModels.length ? group.disabledModels : [];
  const byBackend = new Map<string, ReturnType<typeof readBackendModelAccess>>();
  function settings(id: string) {
    if (isPluginAcpBackend(id)) throw new ConnectError("Review the installed plugin engine on this computer.", Code.FailedPrecondition);
    let value = byBackend.get(id);
    if (!value) {
      value = readBackendModelAccess(store, id);
      byBackend.set(id, value);
    }
    return value;
  }
  let refreshModelAccess = false;
  for (const { backendId, providerId } of providers) {
    const refresh = validate(backendId, providerId);
    refreshModelAccess ||= refresh;
    settings(backendId).disabledProviderIds.push(providerId);
  }
  for (const { backendId, providerId, modelId } of models) {
    const refresh = validate(backendId, providerId, modelId);
    refreshModelAccess ||= refresh;
    settings(backendId).disabledModels.push(create(ModelKeySchema, { providerId, modelId }));
  }
  for (const [id, value] of byBackend) {
    try { replaceBackendModelAccess(store, id, value.disabledProviderIds, value.disabledModels); }
    catch (error) {
      if (error instanceof Error && error.message.startsWith("The model access settings")) throw new ConnectError(error.message, Code.InvalidArgument);
      throw error;
    }
  }
  const appliedFields = Number(providers.length > 0) + Number(models.length > 0);
  return { appliedFields, retainedFields: Number(providerField) + Number(modelField) - appliedFields, refreshModelAccess };
}
