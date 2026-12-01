import { Code, ConnectError } from "@connectrpc/connect";
import { create } from "@bufbuild/protobuf";
import { publicProviderModelReference, SetupBaseModelDisplayEntriesSchema, SetupLocalModelCatalogSchema, type SetupBaseModelDisplayEntries, type SetupLocalModelCatalog, type SetupLocalModelDisplayPatch } from "@joko/contracts";
import { localCatalogRegistry, modelNamesEqual, publicModelReferenceForAlias, type LocalCatalogModel, type LocalCatalogPresentation } from "@joko/local-model-runtime";
import type { OperationalStore } from "@joko/store";
import { parseLocalCatalogSection, portableLocalCatalogSection } from "./local-model-catalog-validation.js";
import { readBaseModelDisplay, type BaseModelDisplay, type BaseModelDisplayOverrides } from "./model-catalog-base-display.js";
import { SetupProfileFile } from "./setup-profile-file.js";

function setupModel(modelId: string, patch: Partial<LocalCatalogModel>) {
  const { modelRef, variants, llamacpp } = patch;
  return { modelId, name: patch.name, aliases: patch.aliases && { values: [...patch.aliases] },
    descriptions: patch.descriptions && { values: { ...patch.descriptions } },
    packages: modelRef !== undefined || variants || llamacpp ? { modelRef,
      ollama: variants && { entries: variants.map(({ libraryName, minUnifiedMemoryGb, sizeBytes, appleSiliconOnly }) =>
        ({ libraryName, minimumMemoryGb: minUnifiedMemoryGb, sizeBytes: BigInt(sizeBytes), appleSiliconOnly })) },
      gguf: llamacpp && { entries: llamacpp.map(({ repo, file, quantization, sizeBytes, verifiedAt }) =>
        ({ repository: repo, file, quantization, sizeBytes: BigInt(sizeBytes), verifiedAt })) }
    } : undefined };
}

export function toSetupLocalModelCatalog(value: LocalCatalogPresentation): SetupLocalModelCatalog {
  return create(SetupLocalModelCatalogSchema, {
    featuredIds: value.featuredIds && { values: [...value.featuredIds] },
    removedIds: value.removedIds && { values: [...value.removedIds] },
    patches: value.patches && { entries: Object.entries(value.patches).sort(([a], [b]) => a.localeCompare(b)).map(([id, patch]) => setupModel(id, patch)) },
    additions: value.additions && { entries: value.additions.map(row => setupModel(row.id, row)) }
  });
}

function storedModel(row: SetupLocalModelDisplayPatch) {
  return { name: row.name, aliases: row.aliases?.values, descriptions: row.descriptions?.values,
    modelRef: row.packages?.modelRef,
    variants: row.packages?.ollama?.entries.map(item => ({ libraryName: item.libraryName, minUnifiedMemoryGb: item.minimumMemoryGb,
      sizeBytes: Number(item.sizeBytes), appleSiliconOnly: item.appleSiliconOnly })),
    llamacpp: row.packages?.gguf?.entries.map(item => ({ repo: item.repository, file: item.file, quantization: item.quantization,
      sizeBytes: Number(item.sizeBytes), verifiedAt: item.verifiedAt })) };
}

function fromSetupLocalModelCatalog(value: SetupLocalModelCatalog) {
  const rows = value.patches?.entries;
  if (rows && new Set(rows.map(row => row.modelId)).size !== rows.length) throw new ConnectError("Duplicate local model display entry.", Code.InvalidArgument);
  return {
    featuredIds: value.featuredIds?.values, removedIds: value.removedIds?.values,
    patches: rows && Object.fromEntries(rows.map(row => [row.modelId, storedModel(row)])),
    additions: value.additions?.entries.map(row => ({ id: row.modelId, ...storedModel(row) }))
  };
}

export class LocalModelCatalogSettings {
  readonly #file: SetupProfileFile;
  #cached?: { readonly revision?: string; readonly raw: Record<string, unknown>; readonly base: ReturnType<typeof readBaseModelDisplay>;
    readonly local: ReturnType<typeof parseLocalCatalogSection>; readonly baseNames: Readonly<Record<string, string>> };
  constructor(dataDirectory: string, store: OperationalStore) {
    this.#file = new SetupProfileFile(dataDirectory, "model-catalog-overrides.json", store, { maxBytes: 1_048_576, strictRoot: true });
  }
  #read() {
    const revision = this.#file.revision();
    if (this.#cached && this.#cached.revision === revision) return this.#cached;
    const raw = this.#file.read();
    if (raw.version !== undefined && raw.version !== 1) throw new Error("Unsupported model catalog override version.");
    const base = Object.hasOwn(raw, "baseModels") ? readBaseModelDisplay(raw.baseModels) : { partial: false };
    const local = parseLocalCatalogSection(raw.localModels);
    const baseNames = Object.fromEntries(Object.entries(base.values ?? {}).flatMap(([id, row]) => row.name === undefined ? [] : [[id, row.name]]));
    return this.#cached = { revision, raw, base, local, baseNames };
  }
  snapshot(): { readonly values?: LocalCatalogPresentation; readonly customized: boolean; readonly partial: boolean } {
    const { raw, base, local: selected } = this.#read();
    const partial = base.partial || Object.keys(raw).some(key => key !== "version" && key !== "localModels" && key !== "baseModels");
    if (!Object.hasOwn(raw, "localModels")) return { customized: false, partial };
    if (!selected.valid || !selected.values) return { customized: true, partial: true };
    const portable = portableLocalCatalogSection(selected.values);
    return { customized: true, partial: partial || portable.partial, ...(portable.values ? { values: portable.values } : {}) };
  }
  current(): LocalCatalogPresentation | undefined {
    try {
      const { local, baseNames } = this.#read();
      return Object.keys(baseNames).length ? { ...local.values, baseNames } : local.values;
    }
    catch { return undefined; }
  }
  baseSnapshot() {
    const { raw, base } = this.#read();
    return { ...base, customized: Object.hasOwn(raw, "baseModels") };
  }
  baseDisplay(): BaseModelDisplayOverrides | undefined {
    try { return this.#read().base.values; } catch { return undefined; }
  }
  modelDisplay(backend: string | undefined, modelId: string, source: { readonly publicProviderId?: string; readonly managedOllama?: boolean; readonly explicit?: BaseModelDisplay }): BaseModelDisplay | undefined {
    const values = this.baseDisplay();
    if (!values) return undefined;
    const identity = (source.publicProviderId && publicProviderModelReference(source.publicProviderId, modelId, backend))
      ?? (source.managedOllama ? localCatalogRegistry(this.current()).models.find(row =>
        row.variants.some(variant => modelNamesEqual(variant.libraryName, modelId)))?.modelRef : undefined)
      ?? publicModelReferenceForAlias(modelId);
    const patch = identity && values[identity];
    if (!patch) return undefined;
    return { ...(patch.name !== undefined && source.explicit?.name === undefined ? { name: patch.name } : {}),
      ...(patch.description !== undefined && source.explicit?.description === undefined ? { description: patch.description } : {}) };
  }
  apply(operationId: string, input: SetupLocalModelCatalog) {
    return this.applySections(operationId, input);
  }
  applySections(operationId: string, localModels?: SetupLocalModelCatalog, baseModels?: SetupBaseModelDisplayEntries) {
    const selected: Record<string, unknown> = {};
    if (localModels) {
      const local = parseLocalCatalogSection(fromSetupLocalModelCatalog(localModels));
      if (!local.valid || !local.values || portableLocalCatalogSection(local.values).partial) throw new ConnectError("Invalid local model catalog settings.", Code.InvalidArgument);
      selected.localModels = local.values;
    }
    if (baseModels) {
      const entries = baseModels.entries.map(({modelRef, name, description}) =>
        [modelRef, { ...(name !== undefined ? { name } : {}), ...(description !== undefined ? { description } : {}) }] as const);
      if (new Set(entries.map(([id]) => id)).size !== entries.length) throw new ConnectError("Duplicate public model display entry.", Code.InvalidArgument);
      const base = readBaseModelDisplay(Object.fromEntries(entries));
      if (base.partial || !base.values) throw new ConnectError("Invalid public model display settings.", Code.InvalidArgument);
      selected.baseModels = base.values;
    }
    const keys = Object.keys(selected);
    if (!keys.length) throw new ConnectError("Choose explicit model catalog settings.", Code.InvalidArgument);
    return this.#file.apply(operationId, raw => {
      if (raw.version !== undefined && raw.version !== 1) throw new ConnectError("Unsupported local model catalog settings.", Code.FailedPrecondition);
      const available = Object.entries(selected).filter(([key]) => !Object.hasOwn(raw, key));
      return available.length ? { version: 1, ...Object.fromEntries(available) } : undefined;
    }, keys);
  }
  recover() { this.#file.recover(); }
}

export function toSetupBaseModelDisplay(values: BaseModelDisplayOverrides): SetupBaseModelDisplayEntries {
  return create(SetupBaseModelDisplayEntriesSchema, { entries: Object.entries(values).sort(([a], [b]) => a.localeCompare(b))
    .map(([modelRef, fields]) => ({ modelRef, ...fields })) });
}
