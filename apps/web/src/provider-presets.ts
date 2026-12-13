import { capabilityNames, preferredPublicProviderInterface, publicProviderCatalogId, publicProviderInterfaces, publicProviderModel, type PublicProviderInterface, type PublicProviderModelDefaults } from "@joko/contracts";
import type { BackendView, ProviderCompatibilityView, ProviderModelConfigurationView, ProviderRuntimeConfigurationView } from "./model.js";
import { emptyProviderModel, emptyProviderRuntime, providerEndpointOrigin, supportsProviderField } from "./provider-runtime-draft.js";
import presets from "./provider-presets.json" with { type: "json" };
import catalog from "./provider-preset-catalog.json" with { type: "json" };

type PresetBackend = "claude-code" | "codex" | "pi";

interface PresetModelOptions {
  readonly supportsImageInput?: boolean;
  readonly maxOutputTokens?: number;
  readonly reasoning?: boolean;
  readonly reasoningEfforts?: readonly string[];
  readonly disabledReasoningEfforts?: readonly string[];
  readonly piEffortAliases?: Readonly<Record<string, string>>;
  readonly reasoningDefaultEffort?: string;
  readonly piApi?: string;
  readonly route?: { readonly baseUrl: string; readonly wireProtocol: string };
}

interface PresetModel extends PresetModelOptions {
  readonly id: string;
  readonly name: string;
  readonly engines?: readonly string[];
  readonly defaultEnabled?: boolean;
  readonly requiredInterfaceId?: string;
  readonly contextWindow?: number;
  readonly maxOutput?: number;
  readonly engineOverrides?: Partial<Record<PresetBackend, PresetModelOptions>>;
}

interface PresetRuntime {
  readonly baseUrl: string;
  readonly wireProtocol?: string;
  readonly modelsUrl?: string;
  readonly modelSource?: PresetBackend;
}

export interface ProviderPreset {
  readonly id: string;
  readonly name: string;
  readonly nameEn?: string;
  readonly nameZhTW?: string;
  readonly regionHint?: string;
  readonly docsUrl?: string;
  readonly authMethod?: string;
  readonly runtimes: Partial<Record<PresetBackend, PresetRuntime>>;
  readonly models: readonly PresetModel[];
}

type CatalogModel = readonly [id: string, name: string, context: number, output: number,
  image: boolean, reasoning: boolean, efforts: readonly string[], piEffortAliases?: Readonly<Record<string, string>>, defaultEffort?: string];
interface CatalogGroup {
  readonly source: string;
  readonly endpoint: string;
  readonly api: string;
  readonly models: readonly CatalogModel[];
}

const modelCatalog = new Map<string, CatalogGroup[]>();
for (const group of catalog as unknown as readonly CatalogGroup[]) {
  const rows = modelCatalog.get(group.source) ?? [];
  rows.push(group);
  modelCatalog.set(group.source, rows);
}
const connectionIds: Readonly<Record<string, string>> = {
  anthropic: "anthropic-api", openai: "openai-api", xai: "xai-api", google: "google-gemini-api",
  minimax: "minimax-global", moonshotai: "moonshot-kimi-global", "moonshotai-cn": "moonshot-kimi-cn",
  "kimi-coding": "moonshot-kimi-code", zai: "zai-coding-plan-global", "zai-coding-cn": "zhipu-coding-plan-cn",
  xiaomi: "xiaomi-mimo-api-cn", "xiaomi-token-plan-cn": "xiaomi-mimo-token-plan-cn",
  "qwen-token-plan-cn": "aliyun-bailian-token-plan-cn"
};
const catalogSources = new Map(Object.entries(connectionIds).map(([source, id]) => [id, source]));
const catalogNames: Readonly<Record<string, string>> = {
  "anthropic-api": "Anthropic API", "openai-api": "OpenAI API", "xai-api": "xAI API",
  "ant-ling": "蚂蚁百灵", "azure-openai-responses": "Azure OpenAI", baseten: "Baseten", cerebras: "Cerebras",
  "cloudflare-ai-gateway": "Cloudflare AI Gateway", "cloudflare-workers-ai": "Cloudflare Workers AI",
  fireworks: "Fireworks AI", "github-copilot": "GitHub Copilot", groq: "Groq", huggingface: "Hugging Face",
  meta: "Meta", nvidia: "NVIDIA NIM", opencode: "OpenCode Zen", together: "Together AI",
  "qwen-token-plan": "Qwen Token Plan (Global)", "qwen-token-plan-individual": "Qwen Token Plan (Individual)",
  "qwen-token-plan-individual-cn": "Qwen Token Plan (Individual, China)",
  "xiaomi-token-plan-ams": "MiMo Token Plan (Amsterdam)", "xiaomi-token-plan-sgp": "MiMo Token Plan (Singapore)"
};
const staticPresetIds = new Set(presets.map(preset => preset.id));
const huggingFaceRoot = "https://router.huggingface.co/v1";
const huggingFaceHy4 = "tencent/Hy4-preview";

// These seeds belong to the existing, catalog-derived Zen wizard only. They
// do not identify a saved endpoint or declare a discovery route for the host.
const zenRoot = "https://opencode.ai/inference/anthropic";
const zenCodexRoot = "https://opencode.ai/zen/v1";
const zenCodexRuntime = { baseUrl: zenCodexRoot, wireProtocol: "openai-chat", modelsUrl: zenCodexRoot + "/models" };
const zenSeeds = [
  { id: "amazon-ergo-1.0", name: "Amazon Ergo 1.0", api: "openai-completions", defaultEnabled: true,
    contextWindow: 1_048_576, maxOutputTokens: 131_072, supportsImageInput: false },
  { id: "deepseek-v4.1-flash-ultra-fast", name: "DeepSeek V4.1 Flash Ultra Fast", api: "openai-completions", defaultEnabled: false,
    contextWindow: 1_000_000, maxOutputTokens: 384_000, supportsImageInput: true, engineOverrides: { codex: { supportsImageInput: false } } },
  { id: "tinsel-alpha-free", name: "Tinsel Alpha Free", api: "openai-responses", defaultEnabled: false,
    contextWindow: 1_048_576, maxOutputTokens: 524_288, supportsImageInput: true },
  { id: "subq-savant-1.4-free", name: "SubQ Savant 1.4 Free", api: "openai-responses", defaultEnabled: false,
    contextWindow: 4_194_304, maxOutputTokens: 4_194_304, supportsImageInput: true }
] as const;

function everyBackend(runtime: PresetRuntime): ProviderPreset["runtimes"] {
  return { "claude-code": runtime, codex: runtime, pi: runtime };
}

function vendorKey(preset: ProviderPreset): string {
  const vendor = preset.id.replace(/-(cn|global)$/u, "");
  return vendor === "zai-coding-plan" ? "zhipu-coding-plan" : vendor;
}

function globalRegionRank(preset: ProviderPreset): number {
  return preset.regionHint === "global" ? 0 : preset.regionHint === "cn" ? 2 : 1;
}

function withPortableClaudeRuntime(preset: ProviderPreset): ProviderPreset {
  if (preset.runtimes["claude-code"] !== undefined) return preset;
  const modelSource = preset.runtimes.codex === undefined ? "pi" : "codex";
  const portable = preset.runtimes[modelSource];
  if (portable === undefined) return preset;
  const profiles = publicProviderInterfaces(preset.id, portable.baseUrl);
  const route = preferredPublicProviderInterface(profiles, portable.baseUrl, "claude-code");
  return { ...preset, runtimes: { ...preset.runtimes, "claude-code": {
    ...portable, baseUrl: route?.baseUrl ?? portable.baseUrl, wireProtocol: route?.api ?? portable.wireProtocol ?? "openai-responses", modelSource
  } } };
}

export const providerPresets: readonly ProviderPreset[] = [...presets.map(withPortableClaudeRuntime),
  ...[...modelCatalog].flatMap(([source, [first]]) => {
    const id = connectionIds[source] ?? source;
    return first && !staticPresetIds.has(id) ? [{ id, name: catalogNames[id] ?? id, regionHint: source.endsWith("-cn") ? "cn" : "global",
      runtimes: { ...everyBackend({ baseUrl: first.endpoint, wireProtocol: first.api }),
        ...(source === "opencode" ? { codex: zenCodexRuntime } : {}) }, models: source === "opencode" ? zenSeeds : [] }] : [];
  }),
  { id: "nous", name: "Nous Research (Hermes)", regionHint: "global", docsUrl: "https://hermes-agent.nousresearch.com/docs/integrations/nous-portal",
    runtimes: everyBackend({ baseUrl: "https://inference-api.nousresearch.com/v1", wireProtocol: "openai-chat",
      modelsUrl: "https://inference-api.nousresearch.com/v1/models" }), models: [] }
].sort((a, b) => vendorKey(a).localeCompare(vendorKey(b), "en") || globalRegionRank(a) - globalRegionRank(b));

const selfHostedEndpoint = "https://{endpoint}/v1";
const defaultProtocol: Readonly<Record<PresetBackend, string>> = {
  "claude-code": "anthropic-messages",
  codex: "openai-responses",
  pi: "openai-chat"
};

function presetBackend(backendId: string): PresetBackend | undefined {
  return backendId === "claude-code" || backendId === "codex" || backendId === "pi" ? backendId : undefined;
}

function compatibilityForWireProtocol(protocol: string | undefined): ProviderCompatibilityView | undefined {
  switch (protocol) {
    case "anthropic-messages": return "anthropic";
    case "openai-responses": return "openaiResponses";
    case "openai-chat":
    case "openai-completions": return "openaiCompletions";
    case "google-generative-ai": return "google";
    default: return undefined;
  }
}

export function providerModelInterfaceOptions(backend: BackendView, endpoint: string, modelId: string, catalogId = publicProviderCatalogId(endpoint)) {
  const origin = providerEndpointOrigin(endpoint);
  if (catalogId === undefined || origin === undefined) return [];
  return publicProviderInterfaces(catalogId, endpoint, modelId).flatMap(profile => {
    const compatibility = compatibilityForWireProtocol(profile.api);
    if (compatibility === undefined || backend.providerRuntimeSupport?.protocols.includes(compatibility) !== true
      || providerEndpointOrigin(profile.baseUrl) !== origin
      || (profile.baseUrl !== endpoint && !supportsProviderField(backend, "modelEndpoint"))) return [];
    return [{ profile, compatibility, endpoint: profile.baseUrl === endpoint ? undefined : profile.baseUrl }];
  });
}

export function modelInterfaceConfiguration(profile: PublicProviderInterface, endpoint: string): Pick<ProviderModelConfigurationView, "compatibility" | "endpoint"> {
  return { compatibility: compatibilityForWireProtocol(profile.api),
    endpoint: profile.baseUrl.replace(/\/+$/u, "") === endpoint.replace(/\/+$/u, "") ? undefined : profile.baseUrl };
}

// A model override selects an existing, supported interface; it never creates a new route.
function presetRouteInterface(route: PresetModelOptions["route"], candidates: ReturnType<typeof providerModelInterfaceOptions>) {
  if (route === undefined) return undefined;
  const compatibility = compatibilityForWireProtocol(route.wireProtocol);
  return candidates.find(item => item.compatibility === compatibility && item.profile.baseUrl === route.baseUrl)?.profile;
}

export function discoveredProviderModelInterface(modelId: string, backend: BackendView, endpoint: string, catalogId?: string): PublicProviderInterface | undefined {
  const candidates = providerModelInterfaceOptions(backend, endpoint, modelId, catalogId);
  const route = backend.id === "claude-code" && catalogId !== undefined
    ? providerPresets.find(preset => preset.id === catalogId)?.models.find(model => model.id === modelId)?.engineOverrides?.["claude-code"]?.route
    : undefined;
  return presetRouteInterface(route, candidates)
    ?? preferredPublicProviderInterface(candidates.map(item => item.profile), endpoint, backend.id, modelId)
    ?? (candidates.length === 1 && candidates[0]!.profile.modelIds?.includes(modelId) ? candidates[0]!.profile : undefined);
}

export function providerPresetName(preset: ProviderPreset, locale: string): string {
  if ((locale === "zh-TW" || locale === "zh-Hant") && preset.nameZhTW) return preset.nameZhTW;
  const chinese = locale.startsWith("zh");
  const brand = chinese ? "小米 MiMo" : "Xiaomi MiMo";
  switch (preset.id) {
    case "xiaomi-mimo-api-cn": return `${brand} API`;
    case "xiaomi-mimo-token-plan-cn": return `${brand} Token Plan (${chinese ? "中国大陆" : "Mainland China"})`;
    case "xiaomi-token-plan-ams": return `${brand} Token Plan (${chinese ? "阿姆斯特丹" : "Amsterdam"})`;
    case "xiaomi-token-plan-sgp": return `${brand} Token Plan (${chinese ? "新加坡" : "Singapore"})`;
    default: return chinese ? preset.name : preset.nameEn ?? preset.name;
  }
}

export function providerPresetMatches(preset: ProviderPreset, query: string): boolean {
  return [preset.id, preset.name, preset.nameZhTW, preset.nameEn, providerPresetName(preset, "en"), providerPresetName(preset, "zh-CN")]
    .some(value => value?.toLocaleLowerCase().includes(query));
}

function supportedPresetRuntime(preset: ProviderPreset, backend: BackendView) {
  const backendId = presetBackend(backend.id);
  if (backendId === undefined || backend.capabilities.get(capabilityNames.providerManagedCatalog)?.supported !== true) return undefined;
  const spec = preset.runtimes[backendId];
  if (spec === undefined) return undefined;
  if (preset.id === "opencode" && backendId === "codex" && (spec.baseUrl !== zenCodexRoot
    || spec.wireProtocol !== zenCodexRuntime.wireProtocol || spec.modelsUrl !== zenCodexRuntime.modelsUrl
    || !supportsProviderField(backend, "modelEndpoint"))) return undefined;
  const compatibility = compatibilityForWireProtocol(spec.wireProtocol ?? defaultProtocol[backendId]);
  if (compatibility === undefined || backend.providerRuntimeSupport?.protocols.includes(compatibility) !== true) return undefined;
  const keyless = preset.authMethod === "none";
  if (keyless && !supportsProviderField(backend, "keyless")) return undefined;
  return { backendId, spec, compatibility, keyless };
}

export function supportsProviderPreset(preset: ProviderPreset, backend: BackendView): boolean {
  return supportedPresetRuntime(preset, backend) !== undefined;
}

export function providerPresetRuntime(preset: ProviderPreset, backend: BackendView,
  freshSeeds?: WeakSet<ProviderModelConfigurationView>): ProviderRuntimeConfigurationView | undefined {
  const runtime = supportedPresetRuntime(preset, backend);
  if (runtime === undefined) return undefined;
  const { backendId, spec, compatibility, keyless } = runtime;
  const zenCodex = preset.id === "opencode" && backendId === "codex";
  const models = preset.models.filter(model => (model.engines === undefined || model.engines.includes(spec.modelSource ?? backendId))
    // A seed with a required route cannot fall back to the provider's default protocol or path.
    && (model.requiredInterfaceId === undefined
      || discoveredProviderModelInterface(model.id, backend, spec.baseUrl, preset.id)?.id === model.requiredInterfaceId)
    && publicProviderModel(preset.id, model.id)?.status !== "retired");
  const seeds = freshSeeds ?? new WeakSet<ProviderModelConfigurationView>();
  const draft: ProviderRuntimeConfigurationView = {
    ...emptyProviderRuntime(backend),
    catalogPresetId: preset.id,
    compatibility,
    endpoint: spec.baseUrl === selfHostedEndpoint ? "" : spec.baseUrl,
    ...(spec.modelsUrl !== undefined && spec.baseUrl !== selfHostedEndpoint && supportsProviderField(backend, "modelsEndpoint")
      ? { modelsEndpoint: spec.modelsUrl } : {}),
    keyless,
    authHeader: !keyless && supportsProviderField(backend, "authHeader") && compatibility !== "anthropic",
    models: [...models.flatMap(model => {
      const seed = preset.id === "opencode" && zenSeeds.find(item => item.id === model.id);
      if (!seed) return zenCodex ? [] : [presetModel(model, preset.id, spec.baseUrl, compatibility, backend, backendId, spec.modelSource)];
      // modelEndpoint and the supported API select a route. modelCompatibility
      // is for advanced wire options, which these explicit seeds do not set.
      if ((!zenCodex && (spec.baseUrl !== zenRoot || compatibility !== "anthropic"))
        || !supportsProviderField(backend, "modelEndpoint")) return [];
      const group = modelCatalog.get("opencode")?.find(item => item.api === seed.api
        && item.endpoint === "https://opencode.ai/inference/openai/v1");
      const protocol = group && compatibilityForWireProtocol(group.api);
      if (!group || !protocol || !backend.providerRuntimeSupport?.protocols.includes(protocol)) return [];
      const row = { ...presetModel(model, preset.id, spec.baseUrl, compatibility, backend, backendId),
        endpoint: group.endpoint, compatibility: protocol };
      freshSeeds?.add(row);
      return [row];
    }),
      ...(zenCodex ? [] : catalogSuggestions(preset.id, spec.baseUrl, compatibility, backend, backendId, new Set(preset.models.map(model => model.id)),
        spec.wireProtocol === "openai-completions" ? seeds : undefined))]
  };
  // Standalone previews are final. In the editor, do not copy this route's
  // recommendation into edited rows, transfers or a credential retry draft.
  return freshSeeds ? draft : applyFreshProviderPresetDefaults(draft, seeds);
}

export function applyFreshProviderPresetDefaults(runtime: ProviderRuntimeConfigurationView,
  freshSeeds: WeakSet<ProviderModelConfigurationView>): ProviderRuntimeConfigurationView {
  if (runtime.catalogPresetId !== "huggingface" || runtime.backendId !== "pi" || runtime.endpoint !== huggingFaceRoot
    || runtime.compatibility !== "openaiCompletions" || runtime.requestPath !== undefined) return runtime;
  return { ...runtime, models: runtime.models.map(model => {
    if (!freshSeeds.has(model) || model.modelId !== huggingFaceHy4 || !model.reasoning || model.defaultEffort !== undefined
      || (model.endpoint ?? runtime.endpoint) !== huggingFaceRoot || (model.compatibility ?? runtime.compatibility) !== "openaiCompletions"
      || !model.thinkingLevels.some(level => level.effortId === "high" && level.nativeLevel === "high")) return model;
    return { ...model, defaultEffort: "high" };
  }) };
}

function catalogSuggestions(id: string, endpoint: string, compatibility: ProviderCompatibilityView,
  backend: BackendView, kind: PresetBackend, known: Set<string>, freshSeeds?: WeakSet<ProviderModelConfigurationView>): ProviderModelConfigurationView[] {
  if (id === "openai") return []; // The native Codex account has its own authenticated catalog.
  const origin = providerEndpointOrigin(endpoint);
  const groups = modelCatalog.get(catalogSources.get(id) ?? id) ?? [];
  const suggestions: ProviderModelConfigurationView[] = [];
  for (const group of groups) {
    const exactEndpoint = group.endpoint.replace(/\/+$/u, "") === endpoint.replace(/\/+$/u, "");
    if (!exactEndpoint && (origin === undefined || providerEndpointOrigin(group.endpoint) !== origin
      || !supportsProviderField(backend, "modelEndpoint"))) continue;
    const protocol = compatibilityForWireProtocol(group.api);
    if (protocol === undefined || !backend.providerRuntimeSupport?.protocols.includes(protocol)
      || protocol !== compatibility && !supportsProviderField(backend, "modelCompatibility")) continue;
    for (const [modelId, name, contextWindow, maxOutput, supportsImageInput, reasoning, reasoningEfforts, piEffortAliases, reasoningDefaultEffort] of group.models) {
      if (known.has(modelId) || publicProviderModel(id, modelId)?.status === "retired") continue;
      known.add(modelId);
      const selection = presetModel({ id: modelId, name, contextWindow, maxOutput, supportsImageInput, reasoning, reasoningEfforts, piEffortAliases, reasoningDefaultEffort,
        piApi: group.api, route: { baseUrl: group.endpoint, wireProtocol: group.api } },
      id, endpoint, compatibility, backend, kind);
      const row = { ...selection,
        compatibility: selection.compatibility ?? (protocol === compatibility ? undefined : protocol),
        endpoint: selection.endpoint ?? (exactEndpoint ? undefined : group.endpoint), defaultVisible: selection.defaultVisible ?? false };
      if (kind === "pi" && id === "huggingface" && modelId === huggingFaceHy4 && group.api === "openai-completions"
        && group.endpoint === huggingFaceRoot && endpoint === huggingFaceRoot) freshSeeds?.add(row);
      suggestions.push(row);
    }
  }
  return suggestions;
}

function presetModel(model: PresetModel, catalogId: string, endpoint: string, compatibility: ProviderCompatibilityView, backend: BackendView, kind: PresetBackend, modelSource = kind): ProviderModelConfigurationView {
  const defaults = emptyProviderModel(backend);
  const declaration = publicProviderModel(catalogId, model.id);
  const interfaces = providerModelInterfaceOptions(backend, endpoint, model.id, catalogId);
  const override = model.engineOverrides?.[modelSource];
  const route = kind === "claude-code" && modelSource === kind ? override?.route : undefined;
  const routed = presetRouteInterface(route, interfaces);
  const options = route !== undefined && routed === undefined ? model : { ...model, ...override };
  const api = compatibilityForWireProtocol(options.piApi);
  const preferred = kind === "pi" && declaration?.interfaces === undefined && api !== undefined
    ? interfaces.find(item => item.compatibility === api && (options.route === undefined || item.profile.baseUrl === options.route.baseUrl))?.profile
    : routed ?? preferredPublicProviderInterface(interfaces.map(item => item.profile), endpoint, kind, model.id);
  const maximumOutput = options.maxOutputTokens ?? model.maxOutput;
  const declared: PublicProviderModelDefaults = { ...declaration?.baseDefaults,
    ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
    ...(maximumOutput === undefined ? {} : { maxOutputTokens: maximumOutput }),
    ...(options.supportsImageInput === undefined ? {} : { supportsImageInput: options.supportsImageInput }),
    ...(options.reasoningEfforts === undefined ? {} : { efforts: options.reasoningEfforts }),
    ...declaration?.defaults, ...declaration?.perBackend?.[kind], ...preferred?.defaults };
  const thinking = supportsProviderField(backend, "modelThinkingLevels");
  const efforts = declared.efforts ?? options.reasoningEfforts ?? [];
  const canonicalEfforts = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
  const supportedEfforts = efforts.filter(effort => canonicalEfforts.includes(effort));
  const reasoning = thinking && (options.reasoning ?? supportedEfforts.some(effort => effort !== "off" && effort !== "minimal"));
  // The host fills omitted ordinary levels before projecting a managed Claude model.
  // Only an explicitly selected seed route may opt out of that inherited behavior.
  const disabledEfforts = routed && reasoning ? (override?.disabledReasoningEfforts ?? [])
    .filter(level => canonicalEfforts.includes(level) && !supportedEfforts.includes(level)) : [];
  const defaultEffort = options.reasoningDefaultEffort ?? declared.defaultEffort ?? undefined;
  const imageInput = preferred?.defaults?.modalities?.input?.includes("image") ?? preferred?.defaults?.supportsImageInput
    ?? options.supportsImageInput ?? declared.modalities?.input?.includes("image") ?? declared.supportsImageInput;
  const limits = supportsProviderField(backend, "modelLimits");
  const fallbackRoute: Pick<ProviderModelConfigurationView, "compatibility" | "endpoint"> =
    kind === "pi" && api !== undefined && backend.providerRuntimeSupport?.protocols.includes(api) && supportsProviderField(backend, "modelCompatibility")
    ? { compatibility: api, ...(options.route !== undefined && supportsProviderField(backend, "modelEndpoint")
      && providerEndpointOrigin(options.route.baseUrl) === providerEndpointOrigin(endpoint) ? { endpoint: options.route.baseUrl } : {}) }
    : {};
  const selected = preferred === undefined ? fallbackRoute : modelInterfaceConfiguration(preferred, endpoint);
  return {
    ...defaults,
    modelId: model.id,
    name: declaration?.defaults.name ?? model.name,
    mode: declared.mode ?? "chat",
    inputModalities: imageInput && supportsProviderField(backend, "modelInputModalities") ? ["text", "image"] : ["text"],
    contextWindowTokens: limits ? declared.contextWindow ?? model.contextWindow ?? defaults.contextWindowTokens : 0,
    maximumOutputTokens: limits ? declared.maxOutputTokens ?? model.maxOutputTokens ?? model.maxOutput ?? defaults.maximumOutputTokens : 0,
    reasoning,
    thinkingLevels: !thinking ? [] : kind === "pi" && reasoning && declared.efforts !== undefined
      // Pi enables its ordinary levels when a mapping is omitted. Explicitly disable the excluded levels.
      ? canonicalEfforts.map(effortId => supportedEfforts.includes(effortId)
        ? { effortId, nativeLevel: options.piEffortAliases?.[effortId] ?? effortId } : { effortId })
      : [...supportedEfforts.map(effortId => ({ effortId,
        ...(kind === "pi" || (effortId !== "off" && effortId !== "minimal") ? { nativeLevel: effortId } : {}) })),
        ...disabledEfforts.map(effortId => ({ effortId }))],
    defaultEffort: reasoning && defaultEffort !== undefined && supportedEfforts.includes(defaultEffort)
      && (kind !== "claude-code" || (defaultEffort !== "off" && defaultEffort !== "minimal")) ? defaultEffort : undefined,
    supportsFastMode: supportsProviderField(backend, "modelFastMode") && declared.supportsFastMode === true,
    supportsTools: declared.supportsToolCalls,
    defaultVisible: declared.defaultEnabled ?? model.defaultEnabled,
    compatibility: selected.compatibility === compatibility ? undefined : selected.compatibility,
    endpoint: selected.endpoint
  };
}

/** Changes only defaults derived from the current draft's endpoint. A manually entered catalog stays explicit. */
export function updateProviderPresetEndpoint(
  preset: ProviderPreset,
  runtime: ProviderRuntimeConfigurationView,
  backend: BackendView,
  endpoint: string,
  freshSeeds?: WeakSet<ProviderModelConfigurationView>
): ProviderRuntimeConfigurationView {
  const backendId = presetBackend(backend.id);
  const candidate = backendId === undefined ? undefined : preset.runtimes[backendId];
  if (candidate === undefined) return { ...runtime, endpoint };
  const supportsCatalog = supportsProviderField(backend, "modelsEndpoint");
  if (candidate.baseUrl !== selfHostedEndpoint) {
    // Same-origin products (including Go) must not inherit Zen-only defaults.
    // Only the original objects belong to this wizard. Edits replace the row.
    const originalZenRoot = backendId === "codex" ? zenCodexRoot : zenRoot;
    if (freshSeeds && preset.id === "opencode" && runtime.endpoint === originalZenRoot && endpoint !== originalZenRoot) {
      runtime = { ...runtime, models: runtime.models.filter(model => !freshSeeds.has(model)) };
    }
    const oldDefault = preset.id === "opencode" && backendId === "codex" && !freshSeeds ? undefined : candidate.modelsUrl;
    const modelsEndpoint = supportsCatalog && (runtime.modelsEndpoint === undefined || runtime.modelsEndpoint === oldDefault)
      ? endpoint.replace(/\/+$/u, "") === candidate.baseUrl.replace(/\/+$/u, "") ? oldDefault : undefined
      : runtime.modelsEndpoint;
    if (providerEndpointOrigin(runtime.endpoint) !== providerEndpointOrigin(endpoint)) {
      const initialModels = providerPresetRuntime(preset, backend)?.models.filter(model =>
        preset.id !== "opencode" || !zenSeeds.some(seed => seed.id === model.modelId)) ?? [];
      return { ...runtime, endpoint, modelsEndpoint, models: runtime.models.map(model => {
        const initial = initialModels.find(item => item.modelId === model.modelId);
        return initial !== undefined && model.endpoint === initial.endpoint && model.compatibility === initial.compatibility
          ? { ...model, endpoint: undefined, compatibility: undefined } : model;
      }) };
    }
    return { ...runtime, endpoint, modelsEndpoint };
  }
  if (!supportsCatalog) return { ...runtime, endpoint };
  const previous = selfHostedRoute(runtime.endpoint, candidate.modelsUrl);
  const legacySub2apiCatalog = preset.id === "sub2api" && isLegacySub2apiModelsEndpoint(runtime.endpoint, runtime.modelsEndpoint);
  if (runtime.modelsEndpoint !== previous.modelsEndpoint && !legacySub2apiCatalog) return { ...runtime, endpoint };
  return { ...runtime, endpoint, modelsEndpoint: selfHostedRoute(endpoint, candidate.modelsUrl).modelsEndpoint };
}

function isLegacySub2apiModelsEndpoint(endpoint: string, modelsEndpoint: string | undefined): boolean {
  if (modelsEndpoint === undefined || providerEndpointOrigin(endpoint) === undefined) return false;
  const base = selfHostedRoute(endpoint, undefined).endpoint.replace(/\/+$/u, "");
  return modelsEndpoint.trim() === `${base}/models?client_version=0.147.0`;
}

export function finalizeProviderPresetEndpoint(preset: ProviderPreset, runtime: ProviderRuntimeConfigurationView): ProviderRuntimeConfigurationView {
  const backend = presetBackend(runtime.backendId);
  const candidate = backend === undefined ? undefined : preset.runtimes[backend];
  if (candidate?.baseUrl !== selfHostedEndpoint) return runtime;
  const route = selfHostedRoute(runtime.endpoint, candidate.modelsUrl);
  return { ...runtime, endpoint: route.endpoint };
}

function selfHostedRoute(endpoint: string, modelsUrl: string | undefined): { endpoint: string; modelsEndpoint?: string } {
  if (providerEndpointOrigin(endpoint) === undefined) return { endpoint };
  const url = new URL(endpoint);
  const path = url.pathname.replace(/\/+$/u, "");
  url.pathname = /(?:\/v\d+|\/backend-api\/codex)$/iu.test(path) ? path : path + "/v1";
  const base = url.toString();
  return { endpoint: base, ...(modelsUrl === undefined ? {} : { modelsEndpoint: base + modelsUrl.slice(selfHostedEndpoint.length) }) };
}
