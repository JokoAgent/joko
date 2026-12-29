import { isProviderLoopbackHost } from "@joko/contracts";
import { fetchProviderModelCatalog, parseProviderModels, ProviderModelDiscoveryError, readBoundedResponse, safeDiscoveryBaseUrl,
  type DiscoveredProviderModel } from "./provider-model-discovery.js";

const checks = [
  ["greeting", "/lmstudio-greeting", "public"],
  ["properties", "/props", "optional"],
  ["version", "/version", "public"],
  ["settings", "/api/v1/settings/public", "public"],
  ["instances", "/api/v1/models", "optional"],
  ["readiness", "/health/readiness/details", "required"],
  ["billing", "/v1/sub2api/billing", "required"],
  ["modelInfo", "/v1/model/info", "required"]
] as const;
type Evidence = Partial<Record<typeof checks[number][0] | "directory", unknown>>;
type Row = Record<string, unknown>;
const row = (value: unknown): value is Row => typeof value === "object" && !!value && !Array.isArray(value);
const object = (value: unknown): Row => row(value) ? value : {};
const text = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
function records(value: unknown, key = "data"): Row[] | undefined {
  const source = object(value), items = source[key];
  return !source["error"] && Array.isArray(items) && items.every(row) ? items : undefined;
}

export function deploymentRoot(raw: string): string | undefined {
  const url = safeDiscoveryBaseUrl(raw);
  if (!url || url.search || /[{}?#]/u.test(raw)) return;
  const path = url.pathname.replace(/\/+$/u, "");
  if (/\/(?:messages|completions|responses|models)$/u.test(path)) return;
  return url.origin + path.replace(/\/v1$/u, "");
}

// Keep every supported identity. A shared response shape or a well-known port
// alone cannot identify the operator's deployment.
function matches(evidence: Evidence): string[] {
  const result: string[] = [];
  const settings = object(evidence.settings), flags = object(settings["data"]), billing = object(evidence.billing);
  if (settings["code"] === 0 && text(flags["version"]) && ["subscription_enabled", "hide_ccs_import_button", "backend_mode_enabled"]
    .every(key => typeof flags[key] === "boolean") && billing["object"] === "sub2api.key_billing" && billing["schema_version"] === 1) {
    result.push("sub2api");
  }
  const ready = object(evidence.readiness), info = records(evidence.modelInfo);
  if (text(ready["litellm_version"]) && ready["status"] === "healthy" && Array.isArray(ready["success_callbacks"]) && info?.length
    && info.every(item => text(item["model_name"]) && row(item["litellm_params"]) && row(item["model_info"]))) result.push("litellm");
  const instances = records(evidence.instances, "models");
  if (instances && (instances.length || object(evidence.greeting)["lmstudio"] === true)
    && instances.every(item => text(item["key"]) && (item["type"] === "llm" || item["type"] === "embedding")
      && typeof item["publisher"] === "string" && Array.isArray(item["loaded_instances"]))) result.push("lmstudio");
  const listed = records(evidence.directory), properties = object(evidence.properties);
  if (listed?.every(item => text(item["id"]))) {
    const slots = properties["total_slots"];
    if (row(properties["default_generation_settings"]) && text(properties["build_info"])
      && typeof slots === "number" && Number.isInteger(slots) && slots >= 0) result.push("llamacpp");
    if (listed.length && text(object(evidence.version)["version"]) && listed.every(item => item["owned_by"] === "vllm" && text(item["root"])
      && typeof item["max_model_len"] === "number" && Number.isInteger(item["max_model_len"]) && item["max_model_len"] > 0)) result.push("vllm");
  }
  return result;
}

// Provider-specific directories can describe the account's models, never add
// membership. Multiple LiteLLM deployments must agree on each inherited field.
function enrich(models: readonly DiscoveredProviderModel[], id: string, evidence: Evidence): readonly DiscoveredProviderModel[] {
  const native = id === "lmstudio";
  const details = native ? records(evidence.instances, "models") : id === "litellm" ? records(evidence.modelInfo) : undefined;
  if (!details) return models;
  const byId = new Map<string, Set<Row>>();
  for (const item of details) {
    const names = native ? [item["key"], ...Array.isArray(item["loaded_instances"])
      ? item["loaded_instances"].map(instance => object(instance)["id"]) : []] : [item["model_name"]];
    for (const name of names) if (text(name)) {
      const entries = byId.get(name) ?? new Set<Row>();
      entries.add(item);
      byId.set(name, entries);
    }
  }
  return models.map(model => {
    const entries = byId.get(model.id);
    if (!entries || native && entries.size !== 1) return model;
    const sources = [...entries].map(item => parseProviderModels({ data: [{ ...item, id: model.id,
      ...(native ? { mode: item["type"] === "embedding" ? "embedding" : "chat" } : {}) }] }, undefined, true)[0]);
    const facts: Row[] = sources.map(source => ({ ...source?.metadata }));
    const agreed = Object.fromEntries(Object.entries(facts[0]!).filter(([key, value]) =>
      facts.every(source => JSON.stringify(source[key]) === JSON.stringify(value))));
    const shared = sources.every(source => source?.contextWindow === sources[0]?.contextWindow) ? sources[0]?.contextWindow : undefined;
    return { ...model, contextWindow: model.contextWindow ?? shared, metadata: { ...agreed, ...model.metadata } };
  });
}

export async function detectProviderDeployment(input: {
  endpoint: string; api: string; apiKey?: string; signal: AbortSignal; assertCurrent: () => void;
}, fetchImpl: typeof fetch = fetch) {
  const root = deploymentRoot(input.endpoint);
  if (!root || !input.apiKey && !isProviderLoopbackHost(new URL(root).hostname)) throw new ProviderModelDiscoveryError("unsafe_endpoint");
  const evidence: Evidence = {};
  const budget = AbortSignal.any([input.signal, AbortSignal.timeout(8_000)]);
  const catalogUrl = root + "/v1/models";
  const checkedFetch: typeof fetch = async (url, init) => {
    input.assertCurrent();
    const target = new URL(String(url));
    if (target.origin !== new URL(root).origin || target.pathname !== new URL(catalogUrl).pathname) throw new ProviderModelDiscoveryError("unsafe_endpoint");
    return fetchImpl(url, { ...init, redirect: "error" });
  };
  input.assertCurrent();
  const catalog = fetchProviderModelCatalog({
    baseUrl: root + "/v1", modelsEndpoint: catalogUrl, api: input.api, apiKey: input.apiKey, signal: input.signal,
    inspectDeploymentDirectory: value => { evidence.directory = value; }
  }, checkedFetch).catch((error: unknown) => {
    if (!(error instanceof ProviderModelDiscoveryError)) throw error;
    return undefined;
  });
  let next = 0;
  const worker = async () => {
    while (next < checks.length && !budget.aborted) {
      const [key, path, auth] = checks[next++]!;
      if (auth === "required" && !input.apiKey) continue;
      input.assertCurrent();
      const headers = new Headers();
      if (auth !== "public" && input.apiKey) headers.set("authorization", "Bearer " + input.apiKey);
      try {
        const response = await fetchImpl(root + path, { method: "GET", headers, redirect: "error",
          signal: AbortSignal.any([budget, AbortSignal.timeout(3_000)]) });
        if (!response.ok) { await response.body?.cancel(); continue; }
        const value: unknown = JSON.parse(await readBoundedResponse(response));
        if (row(value) && !value["error"]) evidence[key] = value;
      } catch {
        // A missing, slow or malformed product endpoint proves no identity.
      }
    }
  };
  const [directory] = await Promise.all([catalog, worker(), worker()]);
  input.signal.throwIfAborted();
  input.assertCurrent();
  const detectedPresetIds = matches(evidence);
  const models = directory?.models ?? [];
  return { detectedPresetIds, catalogUnavailable: !directory,
    models: detectedPresetIds.length === 1 ? enrich(models, detectedPresetIds[0]!, evidence) : models };
}
