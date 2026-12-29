import type { OperationalStore } from "@joko/store";
import type { ProviderCatalogManager } from "./credential-manager.js";
import { isOwnedGgufProvider } from "./managed-gguf-provider.js";
import { ModelWorkingContextCoordinator, type ModelWorkingContextRoute } from "./model-working-context.js";
import type { SessionHost } from "./session-host.js";

export interface ModelWorkingContextSystemOptions {
  readonly store: OperationalStore;
  readonly providers: Pick<ProviderCatalogManager, "listConfigurations">;
  readonly currentOwner: () => { readonly ownerId: string; readonly generation: number } | undefined;
  readonly sessionHost: Pick<SessionHost, "refreshModelWorkingContexts">;
  readonly defaultAutoCompactionThreshold?: (backendId: string) => number | undefined;
}

/** Bind working budgets to the current node catalog without changing its capacities. */
export function composeModelWorkingContext(options: ModelWorkingContextSystemOptions): ModelWorkingContextCoordinator {
  return new ModelWorkingContextCoordinator({
    store: options.store,
    currentOwner: options.currentOwner,
    compactionRoutes: (target, logicalModelId) => options.store.listBackends().flatMap(({ descriptor }) => {
      if (!descriptor.capabilities.get("model.working_context")?.supported || options.defaultAutoCompactionThreshold?.(descriptor.id) === undefined) return [];
      return descriptor.models.flatMap(model => model.providerId === target.providerId
        && (model.logicalId ?? model.modelId) === logicalModelId && (model.declaredOutputModalities?.includes("text") ?? true)
        ? [{ backendId: descriptor.id, providerId: model.providerId, modelId: model.modelId }] : []);
    }),
    resolveRoute: target => {
      const backend = options.store.listBackends().find(item => item.descriptor.id === target.backendId);
      if (!backend) return undefined;
      const hosted = backend.descriptor.adapterKind === "hosted";
      const configuration = hosted ? undefined : options.providers.listConfigurations().find(item => item.providerId === target.providerId);
      if (configuration?.runtimes.some(runtime => isOwnedGgufProvider(runtime))) return undefined;
      const model = backend.descriptor.models.find(item => item.providerId === target.providerId && item.modelId === target.modelId);
      if (!model) return undefined;
      const supported = backend.descriptor.capabilities.get("model.working_context")?.supported === true;
      const textModel = model.declaredOutputModalities?.includes("text") ?? true;
      const defaultAutoCompactionThresholdPercent = supported && textModel ? options.defaultAutoCompactionThreshold?.(target.backendId) : undefined;
      const route: ModelWorkingContextRoute = {
        model,
        ...(hosted && { executionCeiling: model.contextWindowMax ?? (model.contextWindowSource !== "estimated" && model.contextWindow > 0 ? model.contextWindow : undefined) }),
        catalogRevision: backend.revision,
        instanceGeneration: backend.descriptor.instanceGeneration,
        ...(configuration === undefined ? {} : { providerRevision: configuration.version }),
        supported,
        ...(defaultAutoCompactionThresholdPercent === undefined ? {} : { defaultAutoCompactionThresholdPercent }),
        available: true
      };
      return route;
    },
    refresh: (targets, assertCurrent, signal) => options.sessionHost.refreshModelWorkingContexts(targets, assertCurrent, signal)
  });
}
