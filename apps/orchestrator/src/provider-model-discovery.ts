import { copilotClientHeaders, copilotModelsUrl, type PiModelDiscoveryMetadata } from "@joko/adapter-pi";
import { isProviderLoopbackHost, resolveProviderCatalogEndpoint, TOKENHUB_MEDIA_MODELS } from "@joko/contracts";
import { GLM_API_BASE, GLM_REALTIME_MODEL } from "./voice-conversation/realtime-protocol.js";

export interface DiscoveredProviderModel {
  readonly id: string;
  readonly name: string;
  readonly magpie?: true;
  readonly contextWindow?: number;
  readonly metadata?: DiscoveredProviderModelMetadata;
  readonly tokenQuote?: PiModelDiscoveryMetadata["tokenQuote"];
}

export interface DiscoveredProviderModelMetadata {
  readonly mode?: string;
  readonly name?: string;
  readonly contextWindowMax?: number;
  readonly maxOutputTokens?: number;
  readonly description?: string;
  readonly nativeApi?: "anthropic-messages" | "openai-responses" | "openai-completions" | "google-generative-ai" | null;
  readonly inputModalities?: readonly string[];
  readonly outputModalities?: readonly string[];
  readonly efforts?: readonly string[];
  readonly reasoningOffEffort?: "none";
  readonly defaultEffort?: string | null;
  readonly supportsImages?: boolean;
  readonly supportsAudioInput?: boolean;
  readonly supportsReasoning?: boolean;
  readonly supportsTools?: boolean;
  readonly supportsFastMode?: boolean;
}

export interface ProviderModelDiscoverySpec {
  readonly baseUrl: string;
  readonly modelsEndpoint?: string;
  readonly sub2apiClientVersion?: string;
  readonly api?: string;
  readonly apiKey?: string;
  readonly headers?: Readonly<Record<string, string>>;
  /** Retain purpose facts for speech configuration and capability withdrawals. */
  readonly includeNonChat?: boolean;
  /** Inspect the first directory page once, before protocol filtering, during new-connection detection. */
  readonly inspectDeploymentDirectory?: (value: unknown) => void;
  readonly signal?: AbortSignal;
}

export type ProviderModelDiscoveryErrorCode =
  | "unsafe_endpoint"
  | "unauthorized"
  | "unavailable"
  | "invalid_response";

export class ProviderModelDiscoveryError extends Error {
  constructor(readonly code: ProviderModelDiscoveryErrorCode) {
    super(discoveryErrorMessage(code));
    this.name = "ProviderModelDiscoveryError";
  }
}

const DISCOVERY_TIMEOUT_MS = 10_000;
const MAXIMUM_RESPONSE_BYTES = 1024 * 1024;
const MAXIMUM_DISCOVERY_PAGES = 100;
const MAXIMUM_DISCOVERED_MODELS = 10_000;
const COMMAND_CODE_DIRECTORY = "https://api.commandcode.ai/provider/v1/models";
const commandCodePaths: Readonly<Record<string, string>> = {
  "anthropic-messages": "/messages", "openai-responses": "/responses", "openai-completions": "/chat/completions"
};
function commandCodePage(value: unknown, api: string | undefined) {
  const path = commandCodePaths[api ?? "openai-completions"];
  if (!path || !isRecord(value) || value["error"] != null || !Array.isArray(value["data"])
    || !value["data"].every(row => isRecord(row) && validIdentity(row["id"]) && Array.isArray(row["supported_endpoints"])
      && row["supported_endpoints"].every((endpoint: unknown) => typeof endpoint === "string"))) throw new ProviderModelDiscoveryError("invalid_response");
  return { ...value, data: value["data"].filter(row => row.supported_endpoints.includes(path)) };
}
const CATALOG_PAGE_PARAMETERS = new Set(["after_id", "before_id", "cursor", "page", "page_token", "pageToken"]);

export function deriveProviderModelsUrl(baseUrl: string, api?: string): string {
  const copilot = copilotModelsUrl(baseUrl);
  if (copilot) return copilot.href;
  const url = new URL(baseUrl);
  url.hash = "";
  let pathname = url.pathname;
  while (pathname.length > 1 && pathname.endsWith("/")) pathname = pathname.slice(0, -1);
  const basePath = pathname === "/" ? "" : pathname;
  url.pathname = api === "google-generative-ai" || /\/v\d+$/iu.test(pathname)
    ? `${basePath}/models`
    : `${basePath}/v1/models`;
  return url.toString();
}

function tokenHubDirectory(sourceUrl: string | undefined): boolean {
  const url = sourceUrl && safeCatalogUrl(sourceUrl);
  return !!url && !url.hash && (url.origin === "https://tokenhub.tencentmaas.com" || url.origin === "https://tokenhub.tencentmaas.cn")
    && (url.pathname === "/v1/models" || url.pathname === "/v1/models/");
}

// Unavailable and media-only rows cannot keep a stale chat model alive during sync.
function activeTokenHubModel(item: unknown, id: string): boolean {
  if (!isRecord(item) || (item["status"] !== undefined && item["status"] !== "online")
    || TOKENHUB_MEDIA_MODELS.some(model => model.id === id)) return false;
  const output = item["max_output_tokens"];
  return typeof output === "number" && Number.isFinite(output) && output > 0;
}

export function parseProviderModels(value: unknown, sourceUrl?: string, includeNonChat = false): readonly DiscoveredProviderModel[] {
  const list = modelList(value);
  if (list === undefined) return [];
  const result: DiscoveredProviderModel[] = [];
  const seen = new Set<string>();
  const tokenHub = tokenHubDirectory(sourceUrl);
  const openRouter = officialModelsEndpoint(sourceUrl, "https://openrouter.ai/api/v1/models");
  const nous = officialModelsEndpoint(sourceUrl, "https://inference-api.nousresearch.com/v1/models");
  const glmCatalog = officialModelsEndpoint(sourceUrl, GLM_API_BASE + "/models");
  const vercel = officialModelsEndpoint(sourceUrl, "https://ai-gateway.vercel.sh/v1/models");
  const openCode = openCodeDirectory(sourceUrl);
  const copilot = copilotModelsUrl(sourceUrl) !== undefined;
  const magpieCatalog = list.some(item => isRecord(item) && isMagpieRecord(item));
  const priceDirectory = sourceUrl && (openRouter || nous || vercel || openCode || magpieCatalog) ? safeCatalogUrl(sourceUrl) : undefined;
  const priceBase = priceDirectory && priceDirectory.origin + priceDirectory.pathname.replace(/\/models\/*$/u, "/");
  for (const item of list) {
    const record = isRecord(item) ? item : undefined;
    const google = typeof record?.["name"] === "string" && record["name"].startsWith("models/")
      && Array.isArray(record["supportedGenerationMethods"]) && record["supportedGenerationMethods"].includes("generateContent") ? record : undefined;
    const id = modelIdentity(item, google !== undefined);
    if (!validIdentity(id) || seen.has(id) || (tokenHub && !activeTokenHubModel(item, id))) continue;
    seen.add(id);
    const info = isRecord(record?.["model_info"]) ? record["model_info"] : {};
    const architecture = isRecord(record?.["architecture"]) ? record["architecture"] : {};
    const elevenLabsMode = record?.["model_id"] === id && typeof record?.["can_do_text_to_speech"] === "boolean"
      ? record["can_do_text_to_speech"] ? "audio_speech" : "other" : undefined;
    const catalogSpeech = (openRouter || nous)
      && Array.isArray(architecture["output_modalities"]) && architecture["output_modalities"].includes("speech");
    const openRouterSpeech = openRouter && catalogSpeech;
    const glm = glmCatalog && id === GLM_REALTIME_MODEL;
    const mode = record?.["mode"] ?? info["mode"] ?? (glm ? "realtime" : undefined) ?? elevenLabsMode ?? (openRouterSpeech ? "audio_speech" : undefined)
      ?? (google === undefined ? inferredNonChatMode(id) : undefined);
    // Importing a media/embedding model as a chat route would make it appear usable in the task picker.
    if (!includeNonChat && typeof mode === "string" && mode !== "chat" && mode !== "responses"
      || vercel && record?.["type"] !== undefined && record["type"] !== "language") continue;
    const name = typeof google?.["displayName"] === "string" && validLabel(google["displayName"]) ? google["displayName"]
      : typeof record?.["display_name"] === "string" && validLabel(record["display_name"])
      ? record["display_name"]
      : google === undefined && typeof record?.["name"] === "string" && validLabel(record["name"])
        ? record["name"]
        : undefined;
    const limits = isRecord(record?.["limit"]) ? record["limit"] : {};
    const workingWindow = [record?.["context_length"], record?.["context_window"], record?.["max_context_length"],
      record?.["max_input_tokens"], google?.["inputTokenLimit"], info["max_input_tokens"], record?.["contextWindow"]]
      .map(value => contextTokens(value, true)).find(value => value !== undefined) ?? contextTokens(limits["context"]);
    const speechModalities = openRouterSpeech ? stringList(architecture["output_modalities"]) : undefined;
    const metadata = {
      ...(glm && mode === "realtime" && record?.["modalities"] === undefined && !architecture["input_modalities"] && !architecture["output_modalities"]
        && record?.["input_modalities"] === undefined && record?.["output_modalities"] === undefined
        ? { inputModalities: ["audio", "text"], outputModalities: ["audio", "text"] } : {}),
      ...discoveredMetadata(record ?? {}, info, architecture, google, vercel, openCode, copilot, workingWindow),
      ...(typeof mode === "string" && /^[a-z][a-z0-9_]{0,63}$/u.test(mode) ? { mode } : {}),
      // OpenRouter's speech modality is its TTS catalog contract. Generic audio
      // output, custom endpoint paths and model names do not establish purpose.
      ...(speechModalities === undefined ? {} : { outputModalities: speechModalities.map(value => value === "speech" ? "audio" : value) }),
      ...(name === undefined ? {} : { name })
    };
    const textPricing = (mode === undefined || mode === "chat" || mode === "responses")
      && !catalogSpeech && (metadata.outputModalities?.includes("text") ?? !openRouter);
    const prices = priceBase && textPricing && record
      ? catalogTokenPrices(record, openCode !== undefined, vercel) : undefined;
    result.push({
      id,
      name: name ?? id,
      ...(workingWindow === undefined ? {} : { contextWindow: workingWindow }),
      ...(priceBase && prices ? { tokenQuote: { baseUrl: priceBase, prices } } : {}),
      ...(Object.keys(metadata).length ? { metadata } : {})
    });
  }
  return result;
}

function modelList(value: unknown): readonly unknown[] | undefined {
  if (Array.isArray(value)) return value;
  if (!isRecord(value)) return undefined;
  if (Array.isArray(value["data"])) return value["data"];
  return Array.isArray(value["models"]) ? value["models"] : undefined;
}

function modelIdentity(item: unknown, google: boolean): string | undefined {
  if (typeof item === "string") return item;
  if (!isRecord(item)) return undefined;
  for (const field of ["id", "slug", "key", "model_name", "model_id"]) {
    const value = item[field];
    if (typeof value === "string") return value;
  }
  const name = item["name"];
  return google && typeof name === "string" && name.startsWith("models/") ? name.slice("models/".length) : undefined;
}

function catalogTokenPrices(record: Record<string, unknown>, openCode: boolean, vercel: boolean) {
  let rates: Record<string, unknown>;
  if (openCode) {
    if (record["type"] !== undefined && record["type"] !== "chat" && record["type"] !== "decision") return undefined;
    const cost = record["cost"];
    if (!isRecord(cost) || !isRecord(cost["text"])) return undefined;
    const input = cost["text"]["input"], output = cost["text"]["output"];
    const inputRate = isRecord(input) && (input["unit"] === undefined || input["unit"] === "mtok") ? input : undefined;
    const outputRate = isRecord(output) && (output["unit"] === undefined || output["unit"] === "mtok") ? output : undefined;
    const cache = inputRate?.["cache"];
    rates = { input: inputRate?.["price"], output: outputRate?.["price"],
      cacheRead: isRecord(cache) ? cache["read"] : undefined, cacheWrite: isRecord(cache) ? cache["write"] : undefined };
  } else {
    const pricing = record["pricing"];
    if (!isRecord(pricing) || vercel && record["type"] !== "language") return undefined;
    rates = { input: pricing[vercel ? "input" : "prompt"], output: pricing[vercel ? "output" : "completion"],
      cacheRead: pricing["input_cache_read"], cacheWrite: pricing["input_cache_write"] };
  }
  const prices = Object.fromEntries(Object.entries(rates).flatMap(([key, raw]) => {
    const price = pricePerMillion(raw, openCode ? 1 : 1_000_000);
    return price === undefined ? [] : [[key, price]];
  }));
  return Object.keys(prices).length ? prices : undefined;
}

function pricePerMillion(value: unknown, scale: number): number | undefined {
  const unitPrice = typeof value === "number" ? value : typeof value === "string" && value.length <= 64
    && /^[0-9]+(?:\.[0-9]+)?(?:e[+-]?[0-9]+)?$/iu.test(value) ? Number(value) : NaN;
  const price = unitPrice * scale;
  if (price === 0 && typeof value === "string" && /[1-9]/u.test(value.split(/[eE]/u, 1)[0]!)) return undefined;
  const micros = Math.round(price * 1_000_000);
  return price >= 0 && Number.isSafeInteger(micros) && (price === 0 || micros > 0) ? price : undefined;
}

function discoveredMetadata(record: Readonly<Record<string, unknown>>, info: Readonly<Record<string, unknown>>,
  architecture: Readonly<Record<string, unknown>>, google: Readonly<Record<string, unknown>> | undefined, vercel: boolean,
  openCode: "zen" | "go" | undefined, copilot: boolean, workingWindow: number | undefined): DiscoveredProviderModelMetadata {
  const result: Record<string, unknown> = {};
  const capabilities = isRecord(record["capabilities"]) ? record["capabilities"] : {};
  const reasoning = isRecord(record["reasoning"]) ? record["reasoning"] : {};
  const modalities = isRecord(record["modalities"]) ? record["modalities"] : {};
  const declaredImages = record["supports_image_input"] ?? info["supports_vision"] ?? capabilities["vision"];
  const declaredAudio = record["supports_audio_input"] ?? info["supports_audio_input"];
  const inputTypes = catalogModalities(modalities["input"] !== undefined ? modalities["input"]
    : architecture["input_modalities"] ?? record["input_modalities"], openCode !== undefined);
  const input = openCode ? inputTypes?.filter(type => !(declaredImages === false && type === "image")
    && !(declaredAudio === false && type === "audio")) : inputTypes;
  const output = catalogModalities(modalities["output"] ?? architecture["output_modalities"] ?? record["output_modalities"], openCode !== undefined);
  if (input) result["inputModalities"] = input;
  if (typeof declaredAudio === "boolean") result["supportsAudioInput"] = declaredAudio;
  if (output) result["outputModalities"] = output;
  const maximum = contextTokens(record["max_context_window"] ?? record["contextWindowMax"]);
  if (maximum !== undefined && (workingWindow === undefined || maximum >= workingWindow)) result["contextWindowMax"] = maximum;
  const top = isRecord(record["top_provider"]) ? record["top_provider"] : {};
  const limit = record["max_output_tokens"] ?? info["max_output_tokens"] ?? google?.["outputTokenLimit"]
    ?? record["maxOutputTokens"] ?? (vercel ? record["max_tokens"] : undefined) ?? top["max_completion_tokens"];
  const nested = isRecord(record["limit"]) ? record["limit"]["output"] : undefined;
  if (validPositiveInteger(limit)) result["maxOutputTokens"] = Math.floor(limit);
  else if (typeof nested === "number" && Number.isSafeInteger(nested) && nested > 0) result["maxOutputTokens"] = nested;
  if (typeof record["description"] === "string" && validLabel(record["description"])) result["description"] = record["description"];
  const api = record["nativeApi"] !== undefined ? record["nativeApi"] : record["native_api"] !== undefined ? record["native_api"]
    : copilot ? copilotEndpointApi(record["supported_endpoints"]) : undefined;
  if (api === null || typeof api === "string" && ["anthropic-messages", "openai-responses", "openai-completions", "google-generative-ai"].includes(api)) result["nativeApi"] = api;
  const parameters = Array.isArray(record["supported_parameters"]) ? record["supported_parameters"] : undefined;
  const go = openCode === "go" && isRecord(capabilities["reasoning"]) ? capabilities["reasoning"] : undefined;
  const supportsReasoning = go?.["supported"] ?? record["supportsReasoning"];
  if (typeof supportsReasoning === "boolean") result["supportsReasoning"] = supportsReasoning;
  const effortList = discoveredEfforts(record, reasoning, info, go, vercel);
  if (effortList) {
    result["efforts"] = effortList.levels;
    if (effortList.off) result["reasoningOffEffort"] = "none";
  }
  const defaultEffort = [reasoning["defaultEffort"], reasoning["default_effort"], record["default_effort"], record["default_reasoning_level"], record["reasoningEffort"]]
    .find(value => value !== undefined);
  if (defaultEffort === null || defaultEffort === "none") result["defaultEffort"] = null;
  else if (typeof defaultEffort === "string" && EFFORTS.includes(defaultEffort)) result["defaultEffort"] = defaultEffort;
  const tiers = record["service_tiers"], additional = record["additional_speed_tiers"];
  const validTiers = Array.isArray(tiers) && tiers.every(row => isRecord(row) && typeof row["id"] === "string");
  const fast = record["supports_fast_mode"] ?? record["supportsServiceTier"]
    ?? (validTiers ? [...tiers.map(row => row["id"]), ...(Array.isArray(additional) ? additional : [])].some(tier => tier === "fast" || tier === "priority")
      : Array.isArray(additional) ? additional.includes("fast") : undefined);
  const images = declaredImages ?? (input ? input.includes("image") : undefined);
  const tools = parameters ? parameters.includes("tools") : info["supports_function_calling"] ?? capabilities["trained_for_tool_use"];
  for (const [key, value] of [["supportsImages", images], ["supportsTools", tools], ["supportsFastMode", fast]] as const) if (typeof value === "boolean") result[key] = value;
  return result as DiscoveredProviderModelMetadata;
}

interface EffortList {
  readonly levels: string[];
  readonly off: boolean;
}

// Unknown additions can coexist with recognized levels. A malformed list supplies no evidence.
function readEfforts(value: unknown, key?: "effort" | "value"): EffortList | undefined {
  if (!Array.isArray(value)) return undefined;
  const names = value.map(row => key && isRecord(row) ? row[key] : row);
  if (!names.every(name => typeof name === "string")) return undefined;
  const levels = [...new Set(names.filter(name => EFFORTS.includes(name)))];
  const off = names.includes("none");
  return levels.length || off || names.length === 0 ? { levels, off } : undefined;
}

function discoveredEfforts(record: Record<string, unknown>, reasoning: Record<string, unknown>, info: Record<string, unknown>,
  go: Record<string, unknown> | undefined, vercel: boolean): EffortList | undefined {
  const disabled = { levels: [], off: false };
  if (go?.["supported"] === false) return disabled;
  const goEffort = go?.["supported"] === true ? go["effort"] : undefined;
  const offered = readEfforts(goEffort);
  if (offered) return offered.off ? { levels: ["off", ...offered.levels], off: true } : offered;

  const explicit = (value: unknown, key?: "effort") => {
    const list = readEfforts(value, key);
    return list && { levels: list.levels, off: false };
  };
  if (reasoning["supportedEfforts"] != null) return explicit(reasoning["supportedEfforts"]);
  if (Array.isArray(reasoning["supported_efforts"])) return explicit(reasoning["supported_efforts"], "effort");
  if (record["supported_efforts"] != null) return explicit(record["supported_efforts"]);
  const supported = record["supported_reasoning_levels"];
  const list = readEfforts(supported, "effort");
  const deny = record["reasoning"] === false || info["supports_reasoning"] === false;
  if (list) return { levels: list.levels, off: list.off && !list.levels.length && !deny && record["supportsReasoningEffort"] !== false };
  if (record["supportsReasoningEffort"] === false) return disabled;
  const declared = readEfforts(record["reasoningEfforts"], "value");
  if (declared) return { levels: declared.levels, off: false };
  if (vercel && Array.isArray(record["reasoning_options"])) {
    const values = record["reasoning_options"].find(row => isRecord(row) && row["type"] === "effort")?.["values"];
    if (values != null) return explicit(values);
  }
  if (deny) return disabled;
  if (record["efforts"] !== undefined) return explicit(record["efforts"]);
  if (goEffort != null || supported != null || record["reasoningEfforts"] != null || record["supportsReasoning"] === false) return undefined;
  const levels = readEfforts(record["reasoning_levels"]);
  return levels && (levels.levels.length || !levels.off) ? { levels: levels.levels, off: false } : undefined;
}

const EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"];
function copilotEndpointApi(endpoints: unknown): DiscoveredProviderModelMetadata["nativeApi"] {
  if (!Array.isArray(endpoints)) return undefined;
  if (endpoints.includes("/responses")) return "openai-responses";
  if (endpoints.length === 1 && endpoints[0] === "/chat/completions") return "openai-completions";
  if (endpoints.length === 1 && endpoints[0] === "/v1/messages") return "anthropic-messages";
  return null;
}

function contextTokens(value: unknown, truncate = false): number | undefined {
  const tokens = typeof value === "string" && /^\d+$/u.test(value.trim()) ? Number(value) : value;
  if (typeof tokens !== "number") return undefined;
  const count = truncate ? Math.floor(tokens) : tokens;
  return Number.isSafeInteger(count) && count > 0 ? count : undefined;
}

function openCodeDirectory(value: string | undefined): "zen" | "go" | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    if (url.origin !== "https://opencode.ai" || url.username || url.password) return undefined;
    const path = url.pathname.replace(/\/$/u, "");
    if (path === "/zen/go/v1/models" || path === "/inference/go/v1/models" || path === "/inference/go/openai/v1/models") return "go";
    if (path === "/zen/v1/models" || path === "/inference/v1/models" || path === "/inference/openai/v1/models") return "zen";
    return undefined;
  } catch { return undefined; }
}

function catalogModalities(value: unknown, mimeTypes: boolean): readonly string[] | undefined {
  if (!mimeTypes) return stringList(value);
  if (!Array.isArray(value) || value.length > 128 || !value.every(item => typeof item === "string")) return undefined;
  const types = value.flatMap(item => {
    const mime = /^([a-z0-9.+-]+)\/[a-z0-9.+-]+$/u.exec(item);
    return mime ? (["image", "audio", "video"].includes(mime[1]!) ? [mime[1]!] : []) : [item];
  });
  return stringList([...new Set(types)]);
}

function stringList(value: unknown): readonly string[] | undefined {
  return Array.isArray(value) && value.length <= 16 && value.every(item => typeof item === "string" && /^[a-z][a-z0-9_]{0,63}$/u.test(item))
    && new Set(value).size === value.length ? [...value] : undefined;
}
function officialModelsEndpoint(value: string | undefined, endpoint: string): boolean {
  try { const url = new URL(value ?? ""), expected = new URL(endpoint); return !url.username && !url.password && url.origin === expected.origin && url.pathname.replace(/\/+$/u, "") === expected.pathname; } catch { return false; }
}

export function shouldAppendCodexClientVersion(baseUrl: string, api?: string): boolean {
  if ((api ?? "openai-responses") !== "openai-responses") return false;
  const parsed = safeDiscoveryBaseUrl(baseUrl);
  if (parsed === undefined || isProviderLoopbackHost(parsed.hostname)) return false;
  if (parsed.origin === "https://api.elevenlabs.io" || googleGeminiCatalogUrl(parsed, undefined) !== undefined) return false;
  if (copilotModelsUrl(parsed) !== undefined) return false;
  const defaultCatalog = deriveProviderModelsUrl(parsed.toString(), api);
  if (officialModelsEndpoint(defaultCatalog, "https://openrouter.ai/api/v1/models")) return false;
  return true;
}

function googleGeminiCatalogUrl(baseUrl: URL, explicitModelsEndpoint: string | undefined): URL | undefined {
  if (baseUrl.origin !== "https://generativelanguage.googleapis.com"
    || !/^\/v1(?:beta)?(?:\/openai)?\/?$/u.test(baseUrl.pathname)) return undefined;
  if (explicitModelsEndpoint !== undefined
    && !/^https:\/\/generativelanguage\.googleapis\.com\/v1(?:beta)?\/openai\/models\/?$/u.test(explicitModelsEndpoint)) {
    return undefined;
  }
  const versionBase = baseUrl.pathname.replace(/\/openai\/?$/u, "").replace(/\/+$/u, "");
  return new URL(`${baseUrl.origin}${versionBase}/models`);
}

function isMagpieRecord(record: Record<string, unknown>): boolean {
  const nonEmpty = (v: unknown, max: number): v is string =>
    typeof v === "string" && v.trim().length > 0 && v.length <= max && !/[\u0000-\u001f\u007f]/u.test(v);
  return nonEmpty(record["magpie_label"], 4096) && nonEmpty(record["owned_by"], 256);
}

function safeCatalogUrl(raw: string): URL | undefined {
  try {
    const url = new URL(raw);
    return !url.username && !url.password && (url.protocol === "https:" || (url.protocol === "http:" && isProviderLoopbackHost(url.hostname)))
      ? url
      : undefined;
  } catch {
    return undefined;
  }
}

function inferredNonChatMode(rawId: string): string | undefined {
  const id = rawId.toLocaleLowerCase("en-US");
  const idx = id.lastIndexOf("/");
  const leaf = idx === -1 ? id : id.slice(idx + 1);
  if (id.startsWith("claude-") || leaf.startsWith("claude-")) return undefined;
  if (id.includes("embedding") || id.startsWith("voyage/") || id.startsWith("embed-") || leaf.startsWith("embed-")) {
    return "embedding";
  }
  if (/^dall-e(?:$|-)|^(?:chat)?gpt-image-|^imagen-/u.test(leaf)) {
    return "image_generation";
  }
  if (/^sora(?:$|[-_0-9.])|^veo-/u.test(leaf)) {
    return "video_generation";
  }
  if (leaf.startsWith("whisper") || leaf.includes("transcribe") || id.includes("asr")) {
    return "audio_transcription";
  }
  if (id.includes("moderation")) {
    return "moderation";
  }
  if (id.includes("rerank")) {
    return "rerank";
  }
  if (leaf === "gpt-5-search-api") {
    return "web_search";
  }
  if (/^(?:babbage-002|davinci-002|gpt-3\.5-turbo-instruct|text-davinci-\d{3}|text-curie-001|text-babbage-001|text-ada-001|code-davinci-002)$/u.test(leaf)) {
    return "completion";
  }
  return undefined;
}

export async function fetchProviderModels(
  spec: ProviderModelDiscoverySpec,
  fetchImpl: typeof fetch = fetch
): Promise<readonly DiscoveredProviderModel[]> {
  const catalog = await fetchProviderModelCatalog(spec, fetchImpl);
  if (catalog.models.length === 0 && !catalog.protocolFiltered && !catalog.emptyAllowed) throw new ProviderModelDiscoveryError("invalid_response");
  return catalog.models;
}

export async function fetchProviderModelCatalog(
  spec: ProviderModelDiscoverySpec,
  fetchImpl: typeof fetch = fetch
): Promise<{ readonly models: readonly DiscoveredProviderModel[]; readonly listedIds: ReadonlySet<string>; readonly complete: boolean; readonly protocolFiltered?: true; readonly emptyAllowed?: true }> {
  const baseUrl = safeDiscoveryBaseUrl(spec.baseUrl);
  if (baseUrl === undefined) throw new ProviderModelDiscoveryError("unsafe_endpoint");
  const defaultCatalog = deriveProviderModelsUrl(baseUrl.toString(), spec.api);
  const configured = resolveProviderCatalogEndpoint(baseUrl, spec.modelsEndpoint ?? defaultCatalog);
  if (configured === undefined) throw new ProviderModelDiscoveryError("unavailable");
  const googleCatalog = googleGeminiCatalogUrl(baseUrl, spec.modelsEndpoint === undefined ? undefined : configured.toString());
  const legacySub2api = googleCatalog === undefined && configured.toString() === defaultCatalog + "?client_version=0.147.0";
  if (googleCatalog === undefined && spec.sub2apiClientVersion !== undefined && (spec.modelsEndpoint === undefined || legacySub2api)
    && /^\d{1,5}\.\d{1,5}\.\d{1,5}$/u.test(spec.sub2apiClientVersion)) {
    configured.searchParams.set("client_version", spec.sub2apiClientVersion);
  }
  let endpoint = googleCatalog ?? copilotModelsUrl(configured) ?? configured;
  const ordinaryCatalog = new URL(endpoint);
  ordinaryCatalog.search = "";
  const canRetryWithoutVersion = googleCatalog === undefined && endpoint.searchParams.size === 1 && endpoint.searchParams.has("client_version")
    && ordinaryCatalog.href === defaultCatalog;
  const sourceUrl = endpoint.toString();
  const tokenHub = tokenHubDirectory(sourceUrl);
  const commandCode = officialModelsEndpoint(sourceUrl, COMMAND_CODE_DIRECTORY);
  const openHubs = officialModelsEndpoint(sourceUrl, "https://openhubs.zhidemai.com/v1/models");
  const isGoogleProtocol = googleCatalog !== undefined || spec.api === "google-generative-ai";
  const headers = discoveryHeaders(spec, endpoint, isGoogleProtocol);
  const authenticated = hasAuthentication(headers, spec.api, isGoogleProtocol);
  if (!authenticated && !isProviderLoopbackHost(baseUrl.hostname)) {
    throw new ProviderModelDiscoveryError("unsafe_endpoint");
  }
  const timeout = AbortSignal.timeout(DISCOVERY_TIMEOUT_MS);
  const signal = spec.signal === undefined ? timeout : AbortSignal.any([spec.signal, timeout]);
  const listedIds = new Set<string>();
  const magpieIds = new Set<string>();
  const models = new Map<string, DiscoveredProviderModel>();
  const visited = new Set<string>([sourceUrl]);
  const bounds = { pages: 0, models: 0 };
  let validListing = true;
  let complete = false;
  let current = endpoint;
  let firstPageValue: unknown;
  for (let count = 1; count <= MAXIMUM_DISCOVERY_PAGES; count += 1) {
    let page: Awaited<ReturnType<typeof fetchModelPage>>;
    try {
      page = await fetchModelPage(current.toString(), headers, signal, fetchImpl, count === 1 && canRetryWithoutVersion ? ordinaryCatalog.href : undefined,
        count === 1 ? spec.inspectDeploymentDirectory : undefined);
      if (count === 1 && page.url !== sourceUrl) {
        endpoint = current = new URL(page.url);
        visited.add(page.url);
      }
      if (commandCode) page = { ...page, value: commandCodePage(page.value, spec.api) };
      if (openHubs) {
        const body = page.value;
        if (!isRecord(body) || body["error"] != null || body["error_code"] !== undefined && body["error_code"] !== 0
          || !Array.isArray(body["data"]) || !body["data"].every(row => isRecord(row) && validIdentity(row["id"]))) {
          throw new ProviderModelDiscoveryError("invalid_response");
        }
      }
      if (count === 1) firstPageValue = page.value;
    } catch (error) {
      if (count === 1 || spec.signal?.aborted) throw error;
      break;
    }
    const list = modelList(page.value);
    const invalidAnthropicPage = spec.api === "anthropic-messages" && (current.searchParams.has("after_id") || current.searchParams.has("before_id"))
      && (!isRecord(page.value) || !Array.isArray(page.value["data"]) || typeof page.value["has_more"] !== "boolean");
    if (list === undefined || invalidAnthropicPage) {
      if (count === 1) throw new ProviderModelDiscoveryError("invalid_response");
      break;
    }
    const pageIds = new Set<string>();
    for (const item of list) {
      const isGoogleResource = isRecord(item) && typeof item["name"] === "string"
        && item["name"].startsWith("models/") && Array.isArray(item["supportedGenerationMethods"]);
      const id = modelIdentity(item, isGoogleProtocol || isGoogleResource);
      if (!validIdentity(id)) { validListing = false; continue; }
      if (tokenHub && !activeTokenHubModel(item, id)) continue;
      // Check every occurrence before aliases and repeated pages are merged.
      if (!isRecord(item) || !isMagpieRecord(item)) magpieIds.delete(id);
      else if (!listedIds.has(id) && !pageIds.has(id)) magpieIds.add(id);
      if (!listedIds.has(id)) pageIds.add(id);
    }
    if (listedIds.size + pageIds.size > MAXIMUM_DISCOVERED_MODELS) {
      if (count === 1) throw new ProviderModelDiscoveryError("invalid_response");
      break;
    }
    for (const id of pageIds) listedIds.add(id);
    for (const model of parseProviderModels(page.value, sourceUrl, spec.includeNonChat)) {
      const previous = models.get(model.id);
      models.set(model.id, previous === undefined ? model : {
        ...previous, ...model, name: model.metadata?.name ?? previous.name,
        ...(previous.tokenQuote && model.tokenQuote ? { tokenQuote: { baseUrl: model.tokenQuote.baseUrl,
          prices: { ...previous.tokenQuote.prices, ...model.tokenQuote.prices } } } : {}),
        ...(previous.metadata === undefined && model.metadata === undefined ? {} : { metadata: { ...previous.metadata, ...model.metadata } })
      });
    }
    const hasContinuation = catalogHasContinuation(page.value, bounds);
    const next = nextCatalogPage(page.value, page.link, endpoint, current);
    if (next === undefined) {
      complete = validListing && !hasNextLink(page.link) && !hasContinuation && count >= bounds.pages && listedIds.size >= bounds.models
        && ![...endpoint.searchParams.keys()].some(key => CATALOG_PAGE_PARAMETERS.has(key));
      break;
    }
    if (visited.has(next.toString())) break;
    visited.add(next.toString());
    current = next;
  }
  if (spec.includeNonChat && endpoint.search === "" && officialModelsEndpoint(sourceUrl, "https://openrouter.ai/api/v1/models")) {
    const speechEndpoint = new URL(endpoint);
    speechEndpoint.searchParams.set("output_modalities", "speech");
    try {
      const { value, link } = await fetchModelPage(speechEndpoint.toString(), headers, signal, fetchImpl);
      const rows = modelList(value);
      if (rows === undefined) throw new ProviderModelDiscoveryError("invalid_response");
      const speechBounds = { pages: 0, models: 0 };
      if (rows.length > MAXIMUM_DISCOVERED_MODELS || rows.some(row => !validIdentity(modelIdentity(row, false)))
        || hasNextLink(link) || catalogHasContinuation(value, speechBounds)
        || speechBounds.pages > 1 || speechBounds.models > rows.length) complete = false;
      const speech = parseProviderModels(value, speechEndpoint.toString(), true);
      for (const model of speech.filter(model => model.metadata?.mode === "audio_speech")) {
        const previous = models.get(model.id);
        if (previous === undefined && models.size >= MAXIMUM_DISCOVERED_MODELS) { complete = false; break; }
        models.set(model.id, { ...previous, ...model, tokenQuote: undefined,
          name: model.metadata?.name ?? previous?.metadata?.name ?? model.name,
          metadata: { ...previous?.metadata, ...model.metadata } });
      }
    } catch (error) {
      if (spec.signal?.aborted) throw error;
      complete = false;
    }
  }
  const filteredAccount = endpoint.search !== "" && (openHubs || copilotModelsUrl(endpoint) !== undefined);
  let emptyAllowed = false;
  if (models.size === 0 && !commandCode && isRecord(firstPageValue)
    && Array.isArray(firstPageValue["data"]) && firstPageValue["data"].length === 0
    && (firstPageValue["error"] === undefined || firstPageValue["error"] === null || firstPageValue["error"] === "")
    && (firstPageValue["error_code"] === undefined || firstPageValue["error_code"] === 0)) {
    const staticEmptyAllowed = endpoint.search === "" && (
      officialModelsEndpoint(endpoint.href, "https://ollama.com/v1/models")
      || officialModelsEndpoint(endpoint.href, "https://inference.hinoki.security/v1/models")
    );
    if (staticEmptyAllowed || spec.inspectDeploymentDirectory) {
      emptyAllowed = true;
    } else if (listedIds.size === 0 && endpoint.pathname === "/v1/models" && endpoint.search === "") {
      try {
        const hello = await fetchImpl(new URL("/api/hello", endpoint).toString(), {
          method: "GET",
          redirect: "error",
          signal
        });
        if (hello.ok) {
          const raw = await readBoundedResponse(hello, 16 * 1024);
          const identity = JSON.parse(raw) as unknown;
          emptyAllowed = isRecord(identity) && identity["name"] === "magpie" && !identity["error"];
        } else {
          await hello.body?.cancel().catch(() => undefined);
        }
      } catch {
        if (spec.signal?.aborted) throw new ProviderModelDiscoveryError("unavailable");
      }
    }
  }
  return {
    models: [...models.values()].map(model => magpieIds.has(model.id) ? { ...model, magpie: true as const } : model),
    listedIds,
    complete: !commandCode && !filteredAccount && complete && endpoint.href === sourceUrl,
    ...(commandCode ? { protocolFiltered: true as const } : {}),
    ...(emptyAllowed ? { emptyAllowed: true as const } : {})
  };
}

function nextCatalogPage(value: unknown, linkHeader: string, endpoint: URL, current: URL): URL | undefined {
  const continuation = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 4096;
  if (isRecord(value)) {
    for (const scope of [value, value["pagination"]].filter(isRecord)) {
      for (const [field, param] of [["nextPageToken", "pageToken"], ["next_page_token", "page_token"], ["next_cursor", "cursor"]] as const) {
        const token = scope[field];
        if (!continuation(token)) continue;
        const next = new URL(endpoint);
        next.searchParams.set(param, token);
        return next;
      }
      const reverse = current.searchParams.has("before_id");
      const cursor = scope[reverse ? "first_id" : "last_id"];
      if (scope["has_more"] === true && validIdentity(cursor)) {
        const next = new URL(endpoint);
        next.searchParams.set(reverse ? "before_id" : "after_id", cursor);
        return next;
      }
    }
  }
  const links = isRecord(value) && isRecord(value["links"]) ? value["links"] : undefined;
  const link = isRecord(value) && continuation(value["next"]) ? value["next"] : links?.["next"];
  const target = link ?? [...linkHeader.matchAll(/<([^>]*)>([^<]*)/gu)].find(match => hasNextLink(match[2] ?? ""))?.[1];
  if (!continuation(target)) return undefined;
  try {
    const next = new URL(target, current);
    if (next.origin !== endpoint.origin || next.pathname !== endpoint.pathname || next.username || next.password || next.hash) return undefined;
    // A query-only link may omit configured filters or an API version.
    // Keep those parameters fixed across the original catalog.
    for (const key of new Set(endpoint.searchParams.keys())) {
      if (CATALOG_PAGE_PARAMETERS.has(key)) continue;
      const original = endpoint.searchParams.getAll(key), offered = next.searchParams.getAll(key);
      if (offered.length === 0) for (const value of original) next.searchParams.append(key, value);
      else if (original.length !== offered.length || original.some((value, index) => value !== offered[index])) return undefined;
    }
    return next;
  } catch { /* An invalid link keeps the catalog partial. */ }
  return undefined;
}

function hasNextLink(value: string): boolean {
  return /;\s*rel\s*=\s*(?:"[^"]*\bnext\b[^"]*"|next\b)/iu.test(value);
}

function catalogHasContinuation(value: unknown, bounds: { pages: number; models: number }): boolean {
  if (!isRecord(value)) return false;
  let hasHint = false;
  const scan = (scope: Record<string, unknown>, depth: number): void => {
    for (const [key, hint] of Object.entries(scope)) {
      if (depth === 0 && (key === "data" || key === "models")) continue;
      if (/^(?:next.*|has_?(?:more|next).*|.*cursor.*|.*page_?token.*)$/iu.test(key)
        && hint !== undefined && hint !== null && hint !== "" && hint !== false && hint !== 0) hasHint = true;
      if (typeof hint === "number" && Number.isFinite(hint)) {
        if (/^(?:total_?pages|page_?count|pages|last_?page|num_?pages|current_?page|page|page_?number)$/iu.test(key)) {
          bounds.pages = Math.max(bounds.pages, hint);
        }
        if (/^(?:total|total_?count|total_?items|total_?results|count_?total)$/iu.test(key)) bounds.models = Math.max(bounds.models, hint);
      }
      if (depth < 2 && isRecord(hint)) scan(hint, depth + 1);
    }
  };
  scan(value, 0);
  return hasHint;
}

async function fetchModelPage(url: string, headers: Readonly<Record<string, string>>, signal: AbortSignal, fetchImpl: typeof fetch,
  fallback?: string, inspect?: (value: unknown) => void): Promise<{ value: unknown; link: string; url: string }> {
  let response: Response;
  try {
    signal.throwIfAborted();
    response = await fetchImpl(url, {
      method: "GET",
      headers,
      redirect: "error",
      signal
    });
  } catch {
    throw new ProviderModelDiscoveryError("unavailable");
  }
  if (fallback !== undefined && (response.status === 404 || response.status === 405)) {
    await response.body?.cancel().catch(() => undefined);
    return fetchModelPage(fallback, headers, signal, fetchImpl, undefined, inspect);
  }
  if (response.status === 401 || response.status === 403) {
    throw new ProviderModelDiscoveryError("unauthorized");
  }
  if (!response.ok) throw new ProviderModelDiscoveryError("unavailable");
  let body: string;
  try {
    body = await readBoundedResponse(response, inspect ? 8 * MAXIMUM_RESPONSE_BYTES : MAXIMUM_RESPONSE_BYTES);
  } catch {
    throw new ProviderModelDiscoveryError("invalid_response");
  }
  try {
    const value: unknown = JSON.parse(body);
    if (inspect && Buffer.byteLength(body) <= MAXIMUM_RESPONSE_BYTES) inspect(value);
    return { value, link: response.headers.get("link") ?? "", url };
  } catch {
    throw new ProviderModelDiscoveryError("invalid_response");
  }
}

export async function readBoundedResponse(response: Response, limit = MAXIMUM_RESPONSE_BYTES): Promise<string> {
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > limit) {
    await response.body?.cancel().catch(() => undefined);
    throw new ProviderModelDiscoveryError("invalid_response");
  }
  if (response.body === null) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let byteLength = 0;
  let completed = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        completed = true;
        return Buffer.concat(chunks, byteLength).toString("utf8");
      }
      byteLength += value.byteLength;
      if (byteLength > limit) {
        throw new ProviderModelDiscoveryError("invalid_response");
      }
      chunks.push(value);
    }
  } finally {
    if (!completed) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function discoveryHeaders(spec: ProviderModelDiscoverySpec, endpoint: URL, isGoogleProtocol = spec.api === "google-generative-ai"): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(spec.headers ?? {})) {
    const lower = name.toLocaleLowerCase("en-US");
    if (spec.apiKey === undefined || (lower !== "authorization" && lower !== "x-api-key" && lower !== "xi-api-key" && lower !== "x-goog-api-key")) {
      result[lower] = value;
    }
  }
  const elevenLabs = officialModelsEndpoint(endpoint.href, "https://api.elevenlabs.io/v1/models");
  const longCat = officialModelsEndpoint(endpoint.href, "https://api.longcat.chat/openai/v1/models");
  const copilot = copilotModelsUrl(endpoint) !== undefined;
  if (copilot) Object.assign(result, copilotClientHeaders(result));
  if (elevenLabs || longCat || copilot || officialModelsEndpoint(endpoint.href, COMMAND_CODE_DIRECTORY) || officialModelsEndpoint(endpoint.href, "https://openrouter.ai/api/v1/models")) {
    const bearer = spec.apiKey ?? (longCat && !result["authorization"] ? result["x-api-key"] : undefined);
    delete result["anthropic-version"]; delete result["anthropic-beta"]; delete result["x-api-key"];
    if (elevenLabs) {
      delete result["authorization"];
      if (spec.apiKey) result["xi-api-key"] = spec.apiKey;
    } else if (bearer) result["authorization"] = "Bearer " + bearer;
  } else if (isGoogleProtocol) {
    if (spec.apiKey !== undefined) result["x-goog-api-key"] = spec.apiKey;
  } else if (spec.api === "anthropic-messages") {
    result["anthropic-version"] ??= "2023-06-01";
    if (spec.apiKey !== undefined) {
      result["x-api-key"] = spec.apiKey;
      result["authorization"] = `Bearer ${spec.apiKey}`;
    }
  } else if (spec.apiKey !== undefined) {
    result["authorization"] = `Bearer ${spec.apiKey}`;
  }
  return result;
}

export function safeDiscoveryBaseUrl(raw: string): URL | undefined {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (url.username !== "" || url.password !== "" || url.hash !== "") return undefined;
  for (const key of url.searchParams.keys()) {
    if (/(?:token|secret|key|password|auth|credential)/iu.test(key)) return undefined;
  }
  if (url.protocol === "https:") return url;
  return url.protocol === "http:" && isProviderLoopbackHost(url.hostname) ? url : undefined;
}

function hasAuthentication(headers: Readonly<Record<string, string>>, api: string | undefined, isGoogleProtocol = api === "google-generative-ai"): boolean {
  return Object.keys(headers).some((name) => name === "authorization" || name === "x-api-key" || name === "xi-api-key"
    || isGoogleProtocol && name === "x-goog-api-key");
}

function validIdentity(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256 && !/[\u0000-\u001f\u007f\s]/u.test(value);
}

function validLabel(value: string): boolean {
  return value.trim().length > 0 && value.length <= 512 && !/[\u0000-\u001f\u007f]/u.test(value);
}

function validPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && Number.isSafeInteger(Math.floor(value)) && Math.floor(value) > 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function discoveryErrorMessage(code: ProviderModelDiscoveryErrorCode): string {
  if (code === "unauthorized") return "The Provider rejected model catalog access.";
  if (code === "unavailable") return "The Provider model catalog is temporarily unavailable.";
  if (code === "invalid_response") return "The Provider returned an invalid model catalog.";
  return "The Provider model catalog endpoint is not safe to access.";
}
