import { validLlamaCppFile, validLlamaCppRepository } from "./llama-cpp-validation.js";

export interface LocalCatalogOllamaPackage {
  readonly libraryName: string;
  readonly sizeBytes: number;
  readonly minUnifiedMemoryGb: number;
  readonly appleSiliconOnly?: boolean;
}

export interface LocalCatalogGgufPackage {
  readonly repo: string;
  readonly file: string;
  readonly quantization: string;
  readonly sizeBytes: number;
  readonly verifiedAt: string;
}

export interface LocalCatalogEvidence {
  readonly url: string;
  readonly verifiedAt: string;
  readonly status: "measured" | "estimated" | "pending";
}

export interface LocalCatalogModel {
  readonly id: string;
  readonly name: string;
  readonly aliases: readonly string[];
  readonly descriptions?: Readonly<Record<string, string>>;
  readonly variants: readonly LocalCatalogOllamaPackage[];
  readonly llamacpp?: readonly LocalCatalogGgufPackage[];
  readonly runtimeProfile?: "plain" | "qwen-xhigh";
  readonly evidence?: readonly LocalCatalogEvidence[];
  readonly modelRef?: string;
}

export interface LocalCatalogOverrides {
  readonly featuredIds?: readonly string[];
  readonly removedIds?: readonly string[];
  readonly patches?: Readonly<Record<string, Partial<LocalCatalogModel>>>;
  readonly additions?: readonly LocalCatalogModel[];
}

const gib = 1024 ** 3;
export const isLocalCatalogId = (id: string) => /^[a-z0-9][a-z0-9._-]{0,63}$/u.test(id);
export const validLocalCatalogDate = (date: string) => /^\d{4}-\d{2}-\d{2}$/u.test(date)
  && Number.isFinite(Date.parse(date)) && new Date(date).toISOString().slice(0, 10) === date;
export const validLocalCatalogOllamaPackage = (value: LocalCatalogOllamaPackage) =>
  value.libraryName.length <= 256 && /^(?:[a-zA-Z0-9][a-zA-Z0-9._-]*\/)?[a-zA-Z0-9][a-zA-Z0-9._-]*:[a-zA-Z0-9][a-zA-Z0-9._-]*$/u.test(value.libraryName)
  && Number.isSafeInteger(value.sizeBytes) && value.sizeBytes >= gib && value.sizeBytes <= 512 * gib
  && Number.isInteger(value.minUnifiedMemoryGb) && value.minUnifiedMemoryGb >= 4 && value.minUnifiedMemoryGb <= 1024
  && (!/(?:^|[-_.])mlx(?:$|[-_.])/u.test(value.libraryName.split(":")[1]!) || value.appleSiliconOnly === true);
export const validLocalCatalogGgufPackage = (value: LocalCatalogGgufPackage) =>
  validLlamaCppRepository(value.repo) && validLlamaCppFile(value.file) && /^[A-Za-z0-9_]{1,24}$/u.test(value.quantization)
  && Number.isSafeInteger(value.sizeBytes) && value.sizeBytes > 0 && value.sizeBytes <= 512 * gib && validLocalCatalogDate(value.verifiedAt);

function unique<T>(values: readonly T[]) { return new Set(values).size === values.length; }
const qwenProfileTags = new Set(["qwen3.8:27b", "qwen3.8:27b-mlx", "qwen3.8:27b-mxfp8"]);

/** Revalidate each merged candidate as a registry before exposing it to either native runtime. */
export function applyLocalCatalogOverrides(bundled: readonly LocalCatalogModel[], bundledFeatured: readonly string[], overrides: LocalCatalogOverrides,
  knownBaseModels: ReadonlySet<string>) {
  let models = bundled.filter(model => !overrides.removedIds?.includes(model.id));
  function accepts(candidate: readonly LocalCatalogModel[], row: LocalCatalogModel) {
    return candidate.length <= 32 && (!row.modelRef || knownBaseModels.has(row.modelRef)) && row.variants.length > 0 && row.variants.length <= 8
      && row.variants.every(validLocalCatalogOllamaPackage) && unique(candidate.flatMap(model => model.variants.map(item => item.libraryName)))
      && (row.runtimeProfile !== "qwen-xhigh" || row.variants.every(item => qwenProfileTags.has(item.libraryName)))
      && (!row.llamacpp || row.llamacpp.length <= 8 && row.llamacpp.every(validLocalCatalogGgufPackage)
        && unique(row.llamacpp.map(item => `${item.repo}/${item.file}`)));
  }
  for (const [index, model] of models.entries()) {
    const patch = overrides.patches?.[model.id];
    if (!patch) continue;
    const next = { ...model, ...patch, id: model.id };
    const candidate = models.map((row, i) => i === index ? next : row);
    if (accepts(candidate, next)) models = candidate;
  }
  for (const next of overrides.additions ?? []) {
    const candidate = [...models.filter(row => row.id !== next.id), next];
    if (accepts(candidate, next)) models = candidate;
  }
  const ids = new Set(models.map(model => model.id));
  const featured = overrides.featuredIds;
  const featuredIds = featured && featured.length <= 8 && unique(featured) && featured.every(id => ids.has(id))
    ? featured : bundledFeatured.filter(id => ids.has(id));
  return { models, featuredIds };
}
