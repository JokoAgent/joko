import { create } from "@bufbuild/protobuf";
import * as contract from "@joko/contracts";
import type { BackendDescriptor } from "@joko/core";
import type { OperationalStore } from "@joko/store";
import type { HostedAgentSources } from "./hosted-agent-sources.js";
import type { ProviderCatalogManager } from "./credential-manager.js";
import type { LocalModelCatalogSettings } from "./local-model-catalog-settings.js";
import type { ProviderGroupRuntime } from "./provider-group-runtime.js";
import { isLocalOpenAiPool } from "./local-openai-pool.js";

export interface ModelSourceCatalogDependencies {
  readonly store: OperationalStore;
  readonly hostedAgentSources?: Pick<HostedAgentSources, "groupCatalog" | "modelAvailable"> & Partial<Pick<HostedAgentSources, "subscriptionModelCoverage">>;
  readonly providerGroups?: Pick<ProviderGroupRuntime, "store" | "sharedProvider">;
  readonly providers?: Pick<ProviderCatalogManager, "modelCatalogDisplay">;
  readonly localModelCatalogSettings?: LocalModelCatalogSettings;
}

function selectedThroughProviderGroup(dependencies: ModelSourceCatalogDependencies, backendId: string, providerId: string): boolean {
  return dependencies.providerGroups?.store.list().some(group => !isLocalOpenAiPool(group)
    && (group.backendId !== backendId || group.providerId !== providerId)
    && group.config?.members.some(member => member.backendId === backendId && member.providerId === providerId)) === true;
}

/** Public source facts are composed from authenticated source identities and
 * the owning group settings. No native paths or credentials enter the view. */
export function projectModelSource(
  dependencies: ModelSourceCatalogDependencies,
  model: contract.ModelDescriptor,
  catalogBackend?: BackendDescriptor
): contract.ModelDescriptor {
  const providerId = model.key?.providerId;
  if (!providerId) return model;
  const backend = catalogBackend?.id === model.backendId ? catalogBackend
    : dependencies.store.listBackends().find(row => row.descriptor.id === model.backendId)?.descriptor;
  if (!backend) return model;
  const entry = dependencies.hostedAgentSources?.groupCatalog().find(row => row.backendId === model.backendId);
  const provider = entry?.catalog.providers.find(row => row.providerId === providerId);
  const group = dependencies.providerGroups?.store.snapshot({ backendId: model.backendId, providerId }).config;
  const remoteGroup = provider?.group;
  const grouped = selectedThroughProviderGroup(dependencies, model.backendId, providerId);
  const kind = entry?.received ? contract.ModelSourceKind.SHARE : group || remoteGroup ? contract.ModelSourceKind.GROUP
    : entry ? contract.ModelSourceKind.DEVICE : contract.ModelSourceKind.LOCAL;
  const source = create(contract.ModelSourceDescriptorSchema, {
    kind,
    displayName: provider?.displayName ?? backend.providers?.find(row => row.providerId === providerId)?.displayName ?? providerId,
    nodeId: entry?.catalog.nodeId ?? "",
    nodeName: entry?.name ?? "",
    nativeAdapterKind: entry?.catalog.nativeAdapterKind ?? backend.adapterKind,
    groupMemberCount: group ? new Set(group.members.map(member => member.nodeId)).size : remoteGroup?.memberCount ?? 0,
    grouped,
    ...(kind === contract.ModelSourceKind.DEVICE && !grouped
      ? dependencies.hostedAgentSources?.subscriptionModelCoverage?.(model.backendId, providerId, model.key!.modelId) : undefined)
  });
  const available = group ? dependencies.providerGroups?.sharedProvider(model.backendId, providerId)?.models.some(row => row.modelId === model.key!.modelId) === true
    : model.available && dependencies.hostedAgentSources?.modelAvailable(model.backendId, providerId, model.key!.modelId) !== false;
  const adapter = backend.adapterKind === "claude-agent-sdk-stdio" ? "claude-code" : backend.adapterKind;
  const display = kind === contract.ModelSourceKind.LOCAL && dependencies.localModelCatalogSettings && ["pi", "claude-code", "codex"].includes(adapter)
    ? dependencies.providers?.modelCatalogDisplay(dependencies.localModelCatalogSettings, backend.id, adapter, providerId, model.key!.modelId) : undefined;
  return { ...model, source, available, ...(kind === contract.ModelSourceKind.LOCAL ? {} : { ownerWorkingContextTokens: undefined }),
    ...(display?.name === undefined ? {} : { displayName: display.name }),
    ...(display?.description === undefined ? {} : { description: display.description }) };
}

/** Group catalogs retain the anchor route while including the exact model
 * union already owned by the scheduler. Ordinary routes retain their catalog. */
export function modelSourceCatalogModels(dependencies: ModelSourceCatalogDependencies, backend: BackendDescriptor): BackendDescriptor["models"] {
  const models = new Map(backend.models.map(model => [JSON.stringify([model.providerId, model.modelId]), model]));
  for (const group of dependencies.providerGroups?.store.list().filter(row => row.backendId === backend.id) ?? []) {
    for (const [key, model] of models) if (model.providerId === group.providerId) models.delete(key);
    for (const model of dependencies.providerGroups?.sharedProvider(backend.id, group.providerId)?.models ?? []) {
      models.set(JSON.stringify([model.providerId, model.modelId]), model);
    }
  }
  return [...models.values()];
}

export function modelSourceFavoriteUnavailableReason(
  dependencies: ModelSourceCatalogDependencies,
  backendId: string,
  providerId: string,
  modelId: string
): string | undefined {
  if (dependencies.providerGroups?.store.snapshot({ backendId, providerId }).config) {
    return dependencies.providerGroups.sharedProvider(backendId, providerId)?.models.some(row => row.modelId === modelId)
      ? "" : "The Provider group has no available source for this model.";
  }
  if (dependencies.hostedAgentSources?.modelAvailable(backendId, providerId, modelId) === false) return "Model source is unavailable.";
  if (selectedThroughProviderGroup(dependencies, backendId, providerId)) {
    return "This model source is now selected through its Provider group.";
  }
  return dependencies.hostedAgentSources?.modelAvailable(backendId, providerId, modelId) === true ? "" : undefined;
}
