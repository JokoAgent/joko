import {
  PI_EDITABLE_MODEL_METADATA_FIELDS, PI_MODEL_METADATA_FIELDS, supportedPiThinkingLevels,
  type PiManagedModel, type PiModelDiscoveryMetadata, type PiModelMetadataField, type PiSupportedApi
} from "@joko/adapter-pi";
import { CODEX_RESPONSES_EFFORTS } from "@joko/adapter-codex/cli-version";
import {
  MODEL_EFFORT_ORDER, publicBaseReasoning, publicModelNativeApi, publicPresetLimits, publicProviderCatalogId,
  publicProviderInterfaces, publicProviderModel, type PublicProviderModelDefaults
} from "@joko/contracts";
import { publicModelReferenceForAlias } from "@joko/local-model-runtime";

const thinkingLevels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** Project the public ceiling only on its declared route, without storing it as a user setting. */
export function withPresetCapacity(model: PiManagedModel, presetId: string | undefined, endpoint: string | undefined,
  api: PiSupportedApi | undefined): PiManagedModel {
  if (!presetId || !endpoint || !api || model.contextWindowMax !== undefined || model.discoveredMetadata !== undefined) return model;
  const limits = publicPresetLimits(presetId, model.id);
  if (!limits || !publicProviderInterfaces(presetId, endpoint, model.id)
    .some(profile => profile.api === api && profile.baseUrl === endpoint.replace(/\/+$/u, ""))) return model;
  return { ...model, contextWindowMax: limits.contextWindow };
}

/** Project defaults for discovered members of the exact public connection. */
export function publicDiscoveryDefaults(model: PiManagedModel, endpoint: string | undefined, backend: string,
  api: PiSupportedApi | undefined): PiManagedModel {
  const route = catalogMetadata(model, endpoint, backend, api);
  const effective = route ? materializeDiscoveredModel(model, route) : model;
  const live = route ?? model.discoveredMetadata;
  if (backend !== "codex" || (effective.api ?? api) !== "openai-responses"
    || !live?.efforts || live.supportsReasoning === false || live.nativeApi && live.nativeApi !== "openai-responses"
    || effective.metadataOverrides?.includes("thinkingLevelMap")
    || effective.metadataOverrides?.includes("reasoning") && !effective.reasoning) return effective;
  // Raw catalog evidence survives storage independently of Pi's selectable enum.
  const extra = CODEX_RESPONSES_EFFORTS.filter(level => live.efforts!.includes(level));
  if (!extra.length) return effective;
  const preferred = live.defaultEffort;
  return { ...effective, reasoning: true,
    thinkingLevelMap: { ...effective.thinkingLevelMap, ...Object.fromEntries(extra.map(level => [level, level])) },
    ...(preferred && extra.includes(preferred) && !effective.metadataOverrides?.includes("defaultEffort") ? { defaultEffort: preferred } : {})
  };
}

function resolveReasoning(live: PiModelDiscoveryMetadata,
  defaults: Pick<PublicProviderModelDefaults, "efforts" | "defaultEffort">): PiModelDiscoveryMetadata {
  // Some relays advertise only the wire spelling of Off. A real empty list or a
  // separate capability declaration still controls the offered levels.
  const noneOnly = !!defaults.efforts?.length && live.reasoningOffEffort === "none"
    && live.efforts?.length === 0 && live.supportsReasoning === undefined;
  const efforts = noneOnly ? defaults.efforts : live.efforts ?? defaults.efforts;
  const intent = defaults.defaultEffort !== undefined ? defaults.defaultEffort : live.defaultEffort;
  const offered = efforts === undefined ? undefined : MODEL_EFFORT_ORDER.filter(value => efforts.includes(value));
  const defaultEffort = !intent || offered === undefined || offered.includes(intent) ? intent
    : offered.filter(value => MODEL_EFFORT_ORDER.indexOf(value) <= MODEL_EFFORT_ORDER.indexOf(intent)).at(-1) ?? offered[0];
  return { ...live, efforts, defaultEffort, ...(noneOnly && { reasoningOffEffort: undefined }) };
}

function baseMetadata(model: PiManagedModel): PiModelDiscoveryMetadata {
  const ref = publicModelReferenceForAlias(model.id);
  const defaults = ref && publicBaseReasoning(ref);
  return defaults ? resolveReasoning(model.discoveredMetadata!, defaults) : model.discoveredMetadata!;
}

function catalogMetadata(model: PiManagedModel, endpoint: string | undefined, backend: string,
  api: PiSupportedApi | undefined): PiModelDiscoveryMetadata | undefined {
  const live = model.discoveredMetadata;
  if (live === undefined || endpoint === undefined) return undefined;
  const catalog = publicProviderCatalogId(endpoint);
  if (catalog === undefined) return undefined;
  const declaration = publicProviderModel(catalog, model.id);
  if (declaration === undefined || declaration.status === "retired"
    || (backend !== "pi" && !declaration.agents.includes(backend))) return undefined;
  const stripTrailingSlash = (value: string): string => {
    let end = value.length;
    while (end > 0 && value.charCodeAt(end - 1) === 47) end -= 1;
    return value.slice(0, end);
  };
  const profile = publicProviderInterfaces(catalog, endpoint, model.id).find(item => item.api === api
    && stripTrailingSlash(item.baseUrl) === stripTrailingSlash(endpoint));
  const defaults = { ...declaration.baseDefaults, ...declaration.defaults, ...profile?.defaults, ...declaration.perBackend?.[backend] };
  const nativeApi = publicModelNativeApi(catalog, model.id, live.mode ?? defaults.mode);
  // Pi tracks total API capacity and applies its working budget separately.
  const capacity = catalog === "openai" && backend === "pi"
    ? declaration.baseDefaults.contextWindow ?? defaults.contextWindow : defaults.contextWindow;
  const ceiling = live.contextWindowMax;
  const contextWindow = declaration.forceOverrides?.contextWindow ?? live.contextWindow
    ?? (capacity === undefined || ceiling === undefined ? capacity ?? ceiling : Math.min(capacity, ceiling));
  return {
    mode: defaults.mode, name: defaults.name,
    maxOutputTokens: defaults.maxOutputTokens,
    nativeApi: nativeApi === "anthropic-messages" || nativeApi === "openai-responses" || nativeApi === "openai-completions"
      || nativeApi === "google-generative-ai" ? nativeApi : undefined,
    inputModalities: defaults.modalities?.input,
    outputModalities: defaults.modalities?.output,
    supportsImages: defaults.supportsImageInput,
    supportsTools: defaults.supportsToolCalls,
    supportsFastMode: defaults.supportsFastMode,
    ...resolveReasoning(live, defaults),
    contextWindow,
    ...(live.inputModalities === undefined || live.supportsImages !== undefined ? {} : { supportsImages: live.inputModalities.includes("image") })
  };
}

/** Keep facts separate from the values explicitly declared by the owner. */
export function refreshDiscoveredModel(model: PiManagedModel, update: PiModelDiscoveryMetadata): PiManagedModel {
  const discoveredMetadata = { ...model.discoveredMetadata, ...update };
  if (Object.hasOwn(update, "tokenQuote") && !update.tokenQuote) delete discoveredMetadata.tokenQuote;
  if (Object.hasOwn(update, "magpieBaseUrl") && !update.magpieBaseUrl) delete discoveredMetadata.magpieBaseUrl;
  if (update.reasoningOffEffort === undefined) delete discoveredMetadata.reasoningOffEffort;
  if (update.supportsReasoning === undefined) delete discoveredMetadata.supportsReasoning;
  if (update.efforts === undefined && (update.supportsReasoning !== undefined
    || model.discoveredMetadata?.supportsReasoning !== undefined || model.discoveredMetadata?.efforts?.length === 0)) {
    delete discoveredMetadata.efforts;
  }
  if (update.inputModalities !== undefined && update.supportsAudioInput === undefined) delete discoveredMetadata.supportsAudioInput;
  if (update.supportsAudioInput === false && discoveredMetadata.inputModalities !== undefined) {
    discoveredMetadata.inputModalities = discoveredMetadata.inputModalities.filter(value => value !== "audio");
  }
  if (update.supportsImages === false && update.inputModalities === undefined && discoveredMetadata.inputModalities !== undefined) {
    discoveredMetadata.inputModalities = discoveredMetadata.inputModalities.filter(value => value !== "image");
  }
  if (discoveredMetadata.contextWindow !== undefined && discoveredMetadata.contextWindowMax !== undefined
    && discoveredMetadata.contextWindowMax < discoveredMetadata.contextWindow) delete discoveredMetadata.contextWindowMax;
  const metadataOverrides = model.discoveredMetadata === undefined
    ? PI_MODEL_METADATA_FIELDS.filter(field => model[field] !== undefined)
    : model.metadataOverrides!;
  return materializeDiscoveredModel({ ...model, discoveredMetadata, metadataOverrides });
}

export function saveDiscoveredModelConfiguration(current: PiManagedModel | undefined, input: PiManagedModel): PiManagedModel {
  const preservedEndpoint = !Object.hasOwn(input, "baseUrl") && current?.baseUrl !== undefined ? { baseUrl: current.baseUrl } : {};
  if (current?.discoveredMetadata === undefined) {
    const { metadataOverrides: _metadataOverrides, discoveredMetadata: _discoveredMetadata, contextWindowMax: _contextWindowMax,
      declaredInputModalities: _declaredInputModalities, ...manual } = input;
    return { ...preservedEndpoint, ...manual };
  }
  const editable = new Set<PiModelMetadataField>(PI_EDITABLE_MODEL_METADATA_FIELDS);
  const privateOverrides = current.metadataOverrides!.filter(field => !editable.has(field));
  if (input.defaultEffort !== undefined && !privateOverrides.includes("defaultEffort")) privateOverrides.push("defaultEffort");
  // A cleared limit follows the original discovery again. Omitting the
  // value must not retain an old override through the object spread below.
  const editableOverrides = (input.metadataOverrides ?? PI_EDITABLE_MODEL_METADATA_FIELDS)
    .filter(field => editable.has(field) && (field !== "contextWindow" || input.contextWindow !== undefined));
  return materializeDiscoveredModel({ ...current, ...preservedEndpoint, ...input, api: input.api, discoveredMetadata: current.discoveredMetadata,
    ...(editableOverrides.includes("contextWindow") && input.contextWindow !== undefined ? { contextWindowSource: "declared" as const } : {}),
    ...(editableOverrides.includes("maxTokens") && input.maxTokens !== undefined ? { maxOutputTokensSource: "declared" as const } : {}),
    metadataOverrides: [...privateOverrides, ...editableOverrides] });
}

export function materializeDiscoveredModel(model: PiManagedModel, metadata = baseMetadata(model)): PiManagedModel {
  const live = model.discoveredMetadata!;
  const overrides = new Set(model.metadataOverrides);
  const user = Object.fromEntries(PI_MODEL_METADATA_FIELDS.filter(field => overrides.has(field)).map(field => [field, model[field]]));
  const base = Object.fromEntries(Object.entries(model).filter(([field]) => !PI_MODEL_METADATA_FIELDS.includes(field as PiModelMetadataField)
    && !["contextWindowSource", "maxOutputTokensSource", "declaredInputModalities"].includes(field)));
  const levels = metadata.supportsReasoning === false ? [] : metadata.efforts;
  const thinkingLevelMap = levels === undefined ? undefined : Object.fromEntries(
    thinkingLevels.map(level => [level, levels.includes(level) ? (level === "off" ? metadata.reasoningOffEffort ?? level : level) : null]));
  const declared = metadata.supportsAudioInput === false ? metadata.inputModalities?.filter(value => value !== "audio")
    : metadata.supportsAudioInput === true ? [...new Set([...(metadata.inputModalities ?? ["text"]), "audio"])] : metadata.inputModalities;
  const reportedInput = metadata.supportsImages === false ? declared?.filter(value => value !== "image")
    : metadata.supportsImages === true ? [...new Set([...(declared ?? ["text"]), "image"])] : declared;
  const input = reportedInput?.filter((value): value is "text" | "image" => value === "text" || value === "image");
  const result: PiManagedModel = {
    ...base, id: model.id, discoveredMetadata: live, metadataOverrides: model.metadataOverrides,
    name: metadata.name ?? model.id,
    contextWindow: metadata.contextWindow ?? metadata.contextWindowMax ?? 128_000,
    contextWindowSource: live.contextWindow === undefined ? "estimated" : "declared",
    maxTokens: metadata.maxOutputTokens ?? 16_384,
    maxOutputTokensSource: live.maxOutputTokens === undefined ? "estimated" : "declared",
    ...(metadata.mode === undefined ? {} : { mode: metadata.mode }),
    ...(metadata.contextWindowMax === undefined ? {} : { contextWindowMax: metadata.contextWindowMax }),
    ...(metadata.description === undefined ? {} : { description: metadata.description }),
    ...(metadata.nativeApi == null ? {} : { referenceApi: metadata.nativeApi }),
    ...(reportedInput === undefined && metadata.supportsImages === undefined ? {} : { input: input?.length ? input : ["text" as const],
      declaredInputModalities: reportedInput ?? ["text"] }),
    ...(metadata.outputModalities === undefined ? {} : { declaredOutputModalities: metadata.outputModalities }),
    ...(metadata.supportsTools === undefined ? {} : { supportsTools: metadata.supportsTools }),
    ...(metadata.supportsFastMode === undefined ? {} : { supportsFastMode: metadata.supportsFastMode }),
    ...(metadata.supportsReasoning === undefined ? {} : { reasoning: metadata.supportsReasoning }),
    ...(thinkingLevelMap === undefined ? {} : { reasoning: levels!.some(level => thinkingLevels.includes(level)), thinkingLevelMap }),
    ...(metadata.defaultEffort == null ? {} : { defaultEffort: metadata.defaultEffort }),
    ...user,
    ...(overrides.has("contextWindow") ? { contextWindowSource: model.contextWindowSource ?? "declared" } : {}),
    ...(overrides.has("maxTokens") ? { maxOutputTokensSource: model.maxOutputTokensSource ?? "declared" } : {}),
    ...(overrides.has("input") ? { declaredInputModalities: model.input } : {})
  };
  const { defaultEffort, contextWindowMax, ...effective } = result;
  return { ...effective,
    ...(contextWindowMax === undefined || contextWindowMax < result.contextWindow! ? {} : { contextWindowMax }),
    ...(defaultEffort === undefined || !supportedPiThinkingLevels(result.reasoning, result.thinkingLevelMap).includes(defaultEffort) ? {} : { defaultEffort }) };
}
