import { isDeepStrictEqual } from "node:util";
import type { PiManagedModel } from "@joko/adapter-pi";
import { publicProviderModel } from "@joko/contracts";
import type { ManagedProviderEntry } from "./credential-manager.js";
import { publicDiscoveryDefaults } from "./provider-model-metadata.js";

export const flashChoice = "deepseek-flash";
const legacy = "deepseek-v4-flash";
export const isFlashChoice = (id: string): boolean => id === flashChoice || id === legacy;

interface Runtime {
  readonly entry: ManagedProviderEntry;
  readonly adapter: string;
}

interface Selection {
  readonly byBackend: ReadonlyMap<string, ReadonlyMap<string, PiManagedModel>>;
  readonly key?: string;
}

function official(runtime: Runtime, model: PiManagedModel): boolean {
  const { entry, adapter } = runtime;
  const { provider } = entry;
  if (!["pi", "codex", "claude-code"].includes(adapter) || !entry.enabled
    || (entry.kind !== "custom_endpoint" && entry.kind !== "api_key") || entry.nativeCredentialReferenceId
    || entry.credentialOrigin !== "https://api.deepseek.com"
    || provider.catalogPresetId && provider.catalogPresetId !== "deepseek"
    || entry.requestPath !== undefined || provider.requestPath !== undefined
    || provider.modelOverrides?.[model.id] !== undefined || model.catalogInterfaceId
    || model.logicalId && model.logicalId !== model.id || model.baseUrl || model.api
    || model.metadataOverrides?.length || model.cost || model.samplingParams || model.compat) return false;
  if (!model.discoveredMetadata && (model.name !== undefined || model.contextWindow !== undefined
    || model.maxTokens !== undefined || model.mode !== undefined || model.reasoning !== undefined
    || model.thinkingLevelMap !== undefined || model.input !== undefined || model.supportsFastMode !== undefined
    || model.supportsTools !== undefined || model.defaultEffort !== undefined)) return false;
  let url: URL;
  try { url = new URL(provider.baseUrl ?? ""); } catch { return false; }
  if (url.origin !== entry.credentialOrigin || url.username || url.password || url.search || url.hash) return false;
  const path = url.pathname.replace(/\/+$/u, "");
  return path === "/anthropic" ? provider.api === "anthropic-messages"
    : path === "" && (provider.api === "openai-completions" || provider.api === "openai-responses");
}

function project({ entry, adapter }: Runtime, original: PiManagedModel): PiManagedModel {
  const metadata = original.discoveredMetadata ?? {};
  const model = publicDiscoveryDefaults({ ...original, discoveredMetadata: metadata, metadataOverrides: [] },
    entry.provider.baseUrl, adapter, entry.provider.api);
  const prices = metadata.tokenQuote?.prices;
  const obsolete = prices?.input === 0.14 && prices.output === 0.28
    && (prices.cacheRead === undefined || prices.cacheRead === 0.0028) && !prices.cacheWrite;
  const { tokenQuote: _quote, ...withoutQuote } = metadata;
  return { ...model, input: ["text", "image"], declaredInputModalities: ["text", "image"],
    declaredOutputModalities: ["text"], discoveredMetadata: obsolete ? withoutQuote : metadata,
    ...(model.maxTokens === undefined || model.maxTokens === 384_000 ? { maxTokens: 393_216 } : {}) };
}

function equivalent(first: PiManagedModel, second: PiManagedModel): boolean {
  const comparable = (model: PiManagedModel) => {
    const { id, name, description, logicalId, discoveredMetadata, contextWindow, ...facts } = model;
    const cost = discoveredMetadata?.tokenQuote;
    const prices = cost?.prices;
    const standard = id === flashChoice && !second.discoveredMetadata?.tokenQuote && prices && !prices.cacheWrite
      && ((prices.input === 0.3 && prices.output === 1.2 && prices.cacheRead === 0.006)
        || (prices.input === 0.15 && prices.output === 0.6 && prices.cacheRead === 0.003));
    return { facts, contextWindow: contextWindow === 1_048_576 ? 1_000_000 : contextWindow, cost: standard ? undefined : cost };
  };
  return isDeepStrictEqual(comparable(first), comparable(second));
}

/** Only an observed pair on the same connection can acquire a presentation alias. */
export function flashSelection(runtimes: readonly Runtime[]): Selection | undefined {
  const registered = [flashChoice, legacy].every(id => publicProviderModel("deepseek", id)?.modelRef === "deepseek/deepseek-v4.1-flash");
  if (!registered) return undefined;
  const providers = new Set<string>();
  const members = new Set<string>();
  const byBackend = new Map<string, Map<string, PiManagedModel>>();
  let compatible = true;
  for (const runtime of runtimes) {
    const { entry } = runtime;
    const pair = new Map<string, PiManagedModel>();
    for (const model of entry.provider.models) {
      if (!isFlashChoice(model.id)) continue;
      if (!official(runtime, model) || pair.has(model.id)) return undefined;
      providers.add(entry.provider.id);
      members.add(model.id);
      pair.set(model.id, project(runtime, model));
    }
    if (!pair.size) continue;
    if (byBackend.has(entry.backendId)) return undefined;
    if (pair.size === 2 && !equivalent(pair.get(flashChoice)!, pair.get(legacy)!)) compatible = false;
    byBackend.set(entry.backendId, pair);
  }
  if (providers.size !== 1 || members.size !== 2) return undefined;
  return { byBackend, ...(compatible ? { key: flashChoice } : {}) };
}
