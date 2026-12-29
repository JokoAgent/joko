import { capabilityNames, isProviderLoopbackHost, preferredPublicProviderInterface, publicPresetLimits, publicProviderCatalogId, publicProviderInterfaces, publicProviderModel, type PublicProviderInterface, type PublicProviderModelDefaults } from "@joko/contracts";
import type { BackendView, ProviderCompatibilityView, ProviderLoginMethodView, ProviderModelConfigurationView, ProviderRuntimeConfigurationView } from "./model.js";
import { compatibilityForWireProtocol, emptyProviderModel, emptyProviderRuntime, providerEndpointOrigin, supportsProviderField } from "./provider-runtime-draft.js";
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

// A preset is editable. Only the exact native account route can offer sign-in,
// never a draft endpoint, display name or matching model family.
export function providerPresetLogin(preset: ProviderPreset): {
  readonly providerId: string;
  readonly method: ProviderLoginMethodView;
} | undefined {
  switch (preset.id) {
    case "openrouter": return { providerId: "openrouter", method: "oauthBrowser" };
    case "github-copilot": return { providerId: "github-copilot", method: "subscription" };
    case "moonshot-kimi-code": return { providerId: "kimi-coding", method: "subscription" };
    case "minimax-cn": return { providerId: "minimax-cn-plan", method: "deviceCode" };
    case "minimax-global": return { providerId: "minimax-plan", method: "deviceCode" };
    case "nous": return { providerId: "nous-portal", method: "deviceCode" };
    default: return undefined;
  }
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
  meta: "Meta", nvidia: "NVIDIA NIM", together: "Together AI",
  "qwen-token-plan": "Qwen Token Plan (Global)", "qwen-token-plan-individual": "Qwen Token Plan (Individual)",
  "qwen-token-plan-individual-cn": "Qwen Token Plan (Individual, China)",
  "xiaomi-token-plan-ams": "MiMo Token Plan (Amsterdam)", "xiaomi-token-plan-sgp": "MiMo Token Plan (Singapore)"
};
const staticPresetIds = new Set(presets.map(preset => preset.id));
const huggingFaceRoot = "https://router.huggingface.co/v1";
const huggingFaceHy4 = "tencent/Hy4-preview";

const zenRoot = "https://opencode.ai/zen/v1";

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
  if (preset.runtimes["claude-code"] !== undefined || preset.id === "tencent-tokenhub") return preset;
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
      runtimes: everyBackend({ baseUrl: first.endpoint, wireProtocol: first.api }), models: [] }] : [];
  }),
  { id: "nous", name: "Nous Research (Hermes)", regionHint: "global", docsUrl: "https://hermes-agent.nousresearch.com/docs/integrations/nous-portal",
    runtimes: everyBackend({ baseUrl: "https://inference-api.nousresearch.com/v1", wireProtocol: "openai-chat",
      modelsUrl: "https://inference-api.nousresearch.com/v1/models" }), models: [] }
].sort((a, b) => vendorKey(a).localeCompare(vendorKey(b), "en") || globalRegionRank(a) - globalRegionRank(b));

const selfHostedEndpoint = "https://{endpoint}/v1";
const deployments = new Set(["lmstudio", "litellm", "vllm", "llamacpp", "sub2api"]);

function providerAddress(raw: string): string | undefined {
  if (!providerEndpointOrigin(raw) || /[{}?#]/u.test(raw)) return;
  return new URL(raw).href.replace(/\/+$/u, "");
}

function matchesResource(template: string, address: string): boolean {
  if (!template.includes("{") || template.includes("{endpoint}") || new URL(address).port) return false;
  if (template === "https://{resource}.openai.azure.com/openai/v1") {
    return /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?\.(?:openai|cognitiveservices)\.azure\.com\/openai(?:\/v1)?$/u.test(address);
  }
  const expected = template.split("/"), actual = address.split("/");
  return expected.length === actual.length && expected.every((segment, i) =>
    /^\{\w+\}$/u.test(segment) ? /^[a-zA-Z0-9_-]+$/u.test(actual[i]!) : segment === actual[i]);
}

function templateRuntime(preset: ProviderPreset, address: string): PresetRuntime | undefined {
  const source = catalogSources.get(preset.id) ?? preset.id;
  const group = modelCatalog.get(source)?.find(entry => matchesResource(entry.endpoint, address));
  if (group) return { baseUrl: address, wireProtocol: group.api };
  const runtime = Object.values(preset.runtimes).find(item => matchesResource(item.baseUrl, address));
  return runtime && { ...runtime, baseUrl: address };
}

export function officialProviderMatches(raw: string, presets: readonly ProviderPreset[] = providerPresets): readonly ProviderPreset[] {
  const address = providerAddress(raw);
  if (!address || isProviderLoopbackHost(new URL(address).hostname)) return [];
  return presets.filter(preset => {
    const runtimes = Object.values(preset.runtimes);
    if (deployments.has(preset.id) || runtimes.some(spec => spec.baseUrl.includes("{endpoint}")
      || providerEndpointOrigin(spec.baseUrl) && isProviderLoopbackHost(new URL(spec.baseUrl).hostname))) return false;
    if (runtimes.some(spec => spec.baseUrl.includes("{"))) return !!templateRuntime(preset, address);
    if (preset.models.some(model => model.route && providerAddress(model.route.baseUrl) === address)) return true;
    return runtimes.some(spec => {
      const base = providerAddress(spec.baseUrl);
      if (!base) return false;
      if (base === address || preset.id === "together" && base === "https://api.together.ai/v1" && address === "https://api.together.xyz/v1") return true;
      const declared = publicProviderInterfaces(preset.id, base);
      return declared.length > 0 && publicProviderInterfaces(preset.id, address).some(profile => declared.some(item => item.baseUrl === profile.baseUrl));
    });
  });
}

/** Rebind only the selected runtime. A suggestion must never move a draft key
 * to a different origin, including a preset's default loopback address. */
export function detectedProviderPreset(preset: ProviderPreset, backend: BackendView, draft: ProviderRuntimeConfigurationView): ProviderPreset | undefined {
  const kind = presetBackend(backend.id);
  const address = providerAddress(draft.endpoint);
  const runtime = kind && preset.runtimes[kind];
  if (!kind || !runtime || !address) return;
  let bound = runtime;
  if (deployments.has(preset.id)) {
    if (/\/(?:messages|completions|responses|models)$/u.test(address)) return;
    const root = address.replace(/\/v1$/u, "");
    const template = new URL(runtime.baseUrl.replace("{endpoint}", "deployment.invalid"));
    if (!["/", "/v1"].includes(template.pathname)) return;
    const baseUrl = root + (template.pathname === "/" ? "" : template.pathname);
    bound = { ...runtime, baseUrl, modelsUrl: runtime.modelsUrl && baseUrl + "/models" };
  } else {
    if (!officialProviderMatches(address, [preset]).length) return;
    const template = templateRuntime(preset, address);
    if (template) bound = template;
    else if (preset.id === "together" && address === "https://api.together.xyz/v1") bound = { ...runtime, baseUrl: address };
    else {
      const profile = preferredPublicProviderInterface(publicProviderInterfaces(preset.id, address), address, kind);
      if (profile) bound = { ...runtime, baseUrl: profile.baseUrl, wireProtocol: profile.api };
    }
  }
  const origin = providerEndpointOrigin(address);
  if (origin !== providerEndpointOrigin(bound.baseUrl) || bound.modelsUrl && origin !== providerEndpointOrigin(bound.modelsUrl)) return;
  const result = { ...preset, authMethod: draft.keyless ? "none" : "apiKey", runtimes: { [kind]: bound } };
  return supportsProviderPreset(result, backend) ? result : undefined;
}
const defaultProtocol: Readonly<Record<PresetBackend, string>> = {
  "claude-code": "anthropic-messages",
  codex: "openai-responses",
  pi: "openai-chat"
};

function presetBackend(backendId: string): PresetBackend | undefined {
  return backendId === "claude-code" || backendId === "codex" || backendId === "pi" ? backendId : undefined;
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
  if (preset.id === "opencode" && (spec.baseUrl !== zenRoot
    || spec.wireProtocol !== "openai-chat" || spec.modelsUrl !== `${zenRoot}/models`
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
  const zen = preset.id === "opencode";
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
    authHeader: !zen && !keyless && supportsProviderField(backend, "authHeader") && compatibility !== "anthropic",
    models: [...models.map(model => {
      const configured = presetModel(model, preset.id, spec.baseUrl, compatibility, backend, backendId, spec.modelSource);
      const row = zen ? { ...configured, compatibility: configured.compatibility ?? compatibility } : configured;
      if (zen || preset.id === "opencode-go" && model.requiredInterfaceId) seeds.add(row);
      return row;
    }),
      ...(zen && backendId === "codex" ? [] : catalogSuggestions(preset.id, spec.baseUrl, compatibility, backend, backendId, new Set(preset.models.map(model => model.id)),
        spec.wireProtocol === "openai-completions" ? seeds : undefined))]
  };
  // Standalone previews are final. In the editor, do not copy this route's
  // recommendation into edited rows, transfers or a credential retry draft.
  return freshSeeds ? draft : applyFreshProviderPresetDefaults(draft, seeds);
}

export function applyFreshProviderPresetDefaults(runtime: ProviderRuntimeConfigurationView,
  freshSeeds: WeakSet<ProviderModelConfigurationView>): ProviderRuntimeConfigurationView {
  if (runtime.requestPath !== undefined) return runtime;
  const huggingFace = runtime.catalogPresetId === "huggingface" && runtime.backendId === "pi"
    && runtime.endpoint === huggingFaceRoot && runtime.compatibility === "openaiCompletions";
  if (!huggingFace) return runtime;
  const modelId = huggingFaceHy4;
  const endpoint = huggingFaceRoot;
  return { ...runtime, models: runtime.models.map(model => {
    if (!freshSeeds.has(model) || model.modelId !== modelId || !model.reasoning || model.defaultEffort !== undefined
      || (model.endpoint ?? runtime.endpoint) !== endpoint || (model.compatibility ?? runtime.compatibility) !== "openaiCompletions"
      || !model.thinkingLevels.some(level => level.effortId === "high" && level.nativeLevel === "high")) return model;
    return { ...model, defaultEffort: "high" };
  }) };
}

function catalogSuggestions(id: string, endpoint: string, compatibility: ProviderCompatibilityView,
  backend: BackendView, kind: PresetBackend, known: Set<string>, freshSeeds?: WeakSet<ProviderModelConfigurationView>): ProviderModelConfigurationView[] {
  if (id === "openai") return []; // The native Codex account has its own authenticated catalog.
  const zen = id === "opencode";
  const origin = providerEndpointOrigin(endpoint);
  const groups = modelCatalog.get(catalogSources.get(id) ?? id) ?? [];
  const suggestions: ProviderModelConfigurationView[] = [];
  for (const entry of groups) {
    const group = matchesResource(entry.endpoint, endpoint) ? { ...entry, endpoint } : entry;
    const exactEndpoint = group.endpoint.replace(/\/+$/u, "") === endpoint.replace(/\/+$/u, "");
    if (!exactEndpoint && (origin === undefined || providerEndpointOrigin(group.endpoint) !== origin
      || !supportsProviderField(backend, "modelEndpoint"))) continue;
    const protocol = compatibilityForWireProtocol(group.api);
    if (protocol === undefined || !backend.providerRuntimeSupport?.protocols.includes(protocol)
      || !zen && protocol !== compatibility && !supportsProviderField(backend, "modelCompatibility")) continue;
    // A connection ID can differ from its official catalog ID. Reconcile only the declared endpoint.
    const source = publicProviderCatalogId(group.endpoint);
    const catalogId = source && connectionIds[source] === id ? source : id;
    for (const [modelId, name, contextWindow, maxOutput, supportsImageInput, reasoning, reasoningEfforts, piEffortAliases, reasoningDefaultEffort] of group.models) {
      if (known.has(modelId) || publicProviderModel(catalogId, modelId)?.status === "retired") continue;
      const zenRoute = zen ? discoveredProviderModelInterface(modelId, backend, endpoint, id) : undefined;
      if (zen && zenRoute?.api !== group.api) continue;
      known.add(modelId);
      const selection = presetModel({ id: modelId, name, contextWindow, maxOutput, supportsImageInput, reasoning, reasoningEfforts, piEffortAliases, reasoningDefaultEffort,
        piApi: group.api, route: { baseUrl: group.endpoint, wireProtocol: group.api } },
      catalogId, endpoint, compatibility, backend, kind);
      const route = zenRoute ? modelInterfaceConfiguration(zenRoute, endpoint) : {
        compatibility: selection.compatibility ?? (protocol === compatibility ? undefined : protocol),
        endpoint: selection.endpoint ?? (exactEndpoint ? undefined : group.endpoint)
      };
      const row = { ...selection, ...route, defaultVisible: selection.defaultVisible ?? false };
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
  const missingRoute = route !== undefined && routed === undefined;
  const options = missingRoute ? model : { ...model, ...override };
  const api = compatibilityForWireProtocol(options.piApi);
  const preferred = kind === "pi" && declaration?.interfaces === undefined && api !== undefined
    ? interfaces.find(item => item.compatibility === api && (options.route === undefined || item.profile.baseUrl === options.route.baseUrl))?.profile
    : routed ?? preferredPublicProviderInterface(interfaces.map(item => item.profile), endpoint, kind, model.id);
  const maximumOutput = options.maxOutputTokens ?? model.maxOutput;
  const declared: PublicProviderModelDefaults = { ...declaration?.baseDefaults, ...publicPresetLimits(catalogId, model.id),
    ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
    ...(maximumOutput === undefined ? {} : { maxOutputTokens: maximumOutput }),
    ...(options.supportsImageInput === undefined ? {} : { supportsImageInput: options.supportsImageInput }),
    ...(options.reasoningEfforts === undefined ? {} : { efforts: options.reasoningEfforts }),
    ...(missingRoute ? undefined : declaration?.defaults), ...preferred?.defaults,
    ...declaration?.perBackend?.[kind], ...declaration?.forceOverrides };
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
    name: declaration?.defaults.name && declaration.defaults.name !== model.id ? declaration.defaults.name : model.name,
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
    // Drop unchanged route-specific suggestions when the wizard leaves their product.
    // Editing a row transfers it out of the seed set.
    if (freshSeeds && (preset.id === "opencode" || preset.id === "opencode-go")
      && runtime.endpoint.replace(/\/+$/u, "") === candidate.baseUrl && endpoint.replace(/\/+$/u, "") !== candidate.baseUrl) {
      runtime = { ...runtime, models: runtime.models.filter(model => !freshSeeds.has(model)) };
    }
    const oldDefault = preset.id === "opencode" && !freshSeeds ? undefined : candidate.modelsUrl;
    const modelsEndpoint = supportsCatalog && (runtime.modelsEndpoint === undefined || runtime.modelsEndpoint === oldDefault)
      ? endpoint.replace(/\/+$/u, "") === candidate.baseUrl.replace(/\/+$/u, "") ? oldDefault : undefined
      : runtime.modelsEndpoint;
    if (providerEndpointOrigin(runtime.endpoint) !== providerEndpointOrigin(endpoint)) {
      const wizardSeedIds = preset.id === "opencode" ? new Set(preset.models.map(model => model.id)) : undefined;
      const initialModels = providerPresetRuntime(preset, backend)?.models.filter(model => !wizardSeedIds?.has(model.modelId)) ?? [];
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
