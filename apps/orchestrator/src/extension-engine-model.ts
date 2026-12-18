import type { ProviderCatalogManager } from "./credential-manager.js";

/** Only the display choice leaves the service. Original route generations are
 * retained alongside the other setup credential fences. */
export interface EngineModelRoute {
  readonly choice: string;
  readonly backendId: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly generationId: string;
}

export function engineModelChoices(providers: ProviderCatalogManager): readonly EngineModelRoute[] {
  const available = new Map<string, EngineModelRoute | undefined>();
  for (const entry of providers.list()) {
    if (!entry.enabled || !entry.credentialReferenceIds.length || entry.provider.keyless || entry.nativeCredentialReferenceId
      || (entry.kind !== "api_key" && entry.kind !== "custom_endpoint")) continue;
    const backendId = entry.backendId, providerId = entry.provider.id;
    for (const candidate of entry.provider.models) {
      const modelId = candidate.id;
      if (modelId === "default") continue;
      const model = providers.resolveSessionModel(backendId, providerId, modelId);
      if (!model || (model.api ?? entry.provider.api) !== "anthropic-messages") continue;
      const route = providers.describeInferenceRoute(backendId, providerId, modelId);
      if (!route) continue;
      const choice = [backendId, providerId, modelId].join(" / ");
      if (choice.length > 512 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(choice)) continue;
      available.set(choice, available.has(choice) ? undefined : { choice, backendId, providerId, modelId, generationId: route.generationId });
    }
  }
  return [...available.values()].filter((row): row is EngineModelRoute => !!row).slice(0, 128);
}

export function approvedEngineModel(models: readonly EngineModelRoute[], value: unknown, generation: unknown) {
  return models.find(item => item.choice === value && "sha256:" + item.generationId === generation);
}
