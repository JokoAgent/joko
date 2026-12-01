import type { BackendDescriptor } from "@joko/core";
import type { ModelSourceCatalogDependencies } from "./model-source-catalog.js";

/** The native credential surface supplies membership and the original model ID. */
export function localMediaModelName(dependencies: Omit<ModelSourceCatalogDependencies, "store">, backend: BackendDescriptor, providerId: string, modelId: string) {
  if (!dependencies.localModelCatalogSettings || !dependencies.providers
    || !["pi", "codex", "claude-code", "claude-agent-sdk-stdio"].includes(backend.adapterKind)
    || dependencies.hostedAgentSources?.groupCatalog().some(source => source.backendId === backend.id)
    || dependencies.providerGroups?.store.snapshot({ backendId: backend.id, providerId }).config) return undefined;
  return dependencies.providers.modelCatalogDisplay(dependencies.localModelCatalogSettings, backend.id, undefined, providerId, modelId)?.name;
}
