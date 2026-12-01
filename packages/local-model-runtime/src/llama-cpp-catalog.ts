import type { LlamaCppCatalogEntry, LlamaCppSnapshot } from "./llama-cpp-types.js";
import { recommendedModelsForHost, type LocalCatalogPresentation } from "./curated-catalog.js";
import { localCatalogRegistry } from "./local-catalog-registry.js";
import type { LocalCatalogModel } from "./local-catalog-overrides.js";

function ggufEntries(model: LocalCatalogModel): LlamaCppCatalogEntry[] {
  if (!model.llamacpp?.length) return [];
  return [{ id: model.id, name: model.name, aliases: model.aliases, descriptions: model.descriptions,
    variants: model.llamacpp.map(({ repo, ...variant }) => ({ repository: repo, ...variant })) }];
}

export const LLAMA_CPP_CATALOG: readonly LlamaCppCatalogEntry[] = localCatalogRegistry().models.flatMap(ggufEntries);

export function llamaCppCatalog(settings?: LocalCatalogPresentation): readonly LlamaCppCatalogEntry[] {
  const { models, featuredIds } = localCatalogRegistry(settings);
  const ordered = [...featuredIds.flatMap(id => models.find(model => model.id === id) ?? []), ...models.filter(model => !featuredIds.includes(model.id))];
  return ordered.flatMap(ggufEntries);
}

export function llamaCppRecommendation(platform: NodeJS.Platform, arch: string, totalMemoryBytes: number, chip?: string,
  settings?: LocalCatalogPresentation): LlamaCppSnapshot["recommendation"] {
  const memoryGb = Number.isFinite(totalMemoryBytes) && totalMemoryBytes > 0 ? Math.floor(totalMemoryBytes / 1024 ** 3) : 0;
  const catalog = llamaCppCatalog(settings);
  const featuredIds = recommendedModelsForHost({ platform, arch, totalMemoryBytes }, settings)
    .map(model => model.id).filter(id => catalog.find(row => row.id === id)?.variants.some(variant => variant.sizeBytes < totalMemoryBytes));
  return { featuredIds, memoryGb, appleSilicon: platform === "darwin" && arch === "arm64", ...(chip === undefined ? {} : { chip }) };
}
