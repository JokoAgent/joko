import { bundledFeaturedLocalModelIds, bundledLocalModels, bundledPublicModelIds } from "./bundled-local-catalog.js";
import { applyLocalCatalogOverrides, type LocalCatalogOverrides } from "./local-catalog-overrides.js";

export interface LocalCatalogPresentation extends LocalCatalogOverrides {
  readonly baseNames?: Readonly<Record<string, string>>;
}

export function isPublicLocalModelReference(id: string) { return bundledPublicModelIds.has(id); }

export function localCatalogRegistry(overrides?: LocalCatalogPresentation) {
  const bundled = { models: bundledLocalModels, featuredIds: bundledFeaturedLocalModelIds };
  if (!overrides) return bundled;
  const names = overrides.baseNames;
  const models = names ? bundledLocalModels.map(model => model.modelRef && names[model.modelRef] ? { ...model, name: names[model.modelRef]! } : model) : bundledLocalModels;
  const result = applyLocalCatalogOverrides(models, bundledFeaturedLocalModelIds, overrides, bundledPublicModelIds);
  return result.models.every(model => model.name.length <= 80 && model.name.trim().length) ? result : bundled;
}
