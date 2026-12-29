import { describe, expect, it, vi } from "vitest";
import { piProviderModel, validatePiManagedProvider } from "@joko/adapter-pi";
import { MULTILINGUAL_FIXTURES } from "./i18n/multilingual-fixtures.js";
import { publicDiscoveryDefaults, refreshDiscoveredModel, saveDiscoveredModelConfiguration, withPresetCapacity } from "./provider-model-metadata.js";

import {
  ProviderModelDiscoveryError,
  deriveProviderModelsUrl,
  fetchProviderModelCatalog,
  fetchProviderModels,
  parseProviderModels,
  shouldAppendCodexClientVersion
} from "./provider-model-discovery.js";

describe("Provider model discovery", () => {
  it.each([
    ["k3.2-flash", "https://api.kimi.com/coding", "anthropic-messages", 1_048_576, 1_048_576],
    ["gemini-helium", "https://generativelanguage.googleapis.com/v1beta", "google-generative-ai", 1_048_576, 65_536],
    ["claude-opus-5-6", "https://api.anthropic.com", "anthropic-messages", 1_000_000, 128_000],
    ["claude-sonnet-5-6", "https://api.anthropic.com", "anthropic-messages", 1_000_000, 128_000]
  ] as const)("keeps %s catalog metadata scoped to the endpoint, native format and owner overrides", (id, endpoint, api, contextWindow, maxTokens) => {
    const row = { id, discoveredMetadata: {} };
    expect(publicDiscoveryDefaults(row, endpoint, "pi", api)).toMatchObject({
      referenceApi: api, contextWindow, maxTokens, input: ["text", "image"], defaultEffort: "high", discoveredMetadata: {}
    });
    expect(publicDiscoveryDefaults(row, endpoint + "/relay", "pi", api)).toBe(row);
    const edited = { id, discoveredMetadata: { contextWindowMax: 96_000, supportsImages: false },
      maxTokens: 7_000, metadataOverrides: ["maxTokens"] as const };
    expect(publicDiscoveryDefaults(edited, endpoint, "pi", api)).toMatchObject({
      contextWindow: 96_000, maxTokens: 7_000, input: ["text"]
    });
  });

  it("restores discovery after clearing a manual window without promoting the last runtime estimate", () => {
    const estimate = refreshDiscoveredModel({ id: "my-model" }, {});
    expect(estimate).toMatchObject({ contextWindow: 128_000, contextWindowSource: "estimated" });
    const manual = saveDiscoveredModelConfiguration(estimate, { id: estimate.id, contextWindow: 256_000,
      metadataOverrides: ["contextWindow", "name"], name: "Mine" });
    expect(manual).toMatchObject({ contextWindow: 256_000, contextWindowSource: "declared" });
    const restored = saveDiscoveredModelConfiguration(manual, { id: estimate.id, name: "Mine" });
    expect(restored).toMatchObject({ contextWindow: 128_000, contextWindowSource: "estimated" });
    expect(restored.metadataOverrides).not.toContain("contextWindow");
    expect(refreshDiscoveredModel(restored, { contextWindow: 524_288, name: "Upstream" }))
      .toMatchObject({ contextWindow: 524_288, contextWindowSource: "declared", name: "Mine" });
  });

  it("binds a read-only preset ceiling to the original API, model and exact product without replacing live facts", () => {
    const endpoint = "https://opencode.ai/inference/go/openai/v1";
    const model = { id: "glm-5.4", contextWindow: 96_000, supportsTools: false };
    expect(withPresetCapacity(model, "opencode-go", endpoint, "openai-completions"))
      .toEqual({ ...model, contextWindowMax: 1_000_000 });
    expect(withPresetCapacity(model, "opencode", endpoint, "openai-completions")).toBe(model);
    expect(withPresetCapacity(model, "opencode-go", endpoint, "openai-responses")).toBe(model);
    expect(withPresetCapacity(model, "opencode-go", endpoint + "/relay", "openai-completions")).toBe(model);
    expect(withPresetCapacity(model, "opencode-go", "https://opencode.ai/zen/go/v1", "openai-completions")).toBe(model);
    for (const live of [{ ...model, contextWindowMax: 128_000 }, { ...model, discoveredMetadata: { contextWindow: 64_000 } }]) {
      expect(withPresetCapacity(live, "opencode-go", endpoint, "openai-completions")).toBe(live);
    }
    const vercel = { id: "openai/gpt-5.4" };
    expect(withPresetCapacity(vercel, "vercel-ai-gateway", "https://ai-gateway.vercel.sh/v1", "openai-responses"))
      .toMatchObject({ contextWindowMax: 1_050_000 });
    expect(withPresetCapacity(vercel, "vercel-ai-gateway", "https://relay.example/v1", "openai-responses")).toBe(vercel);
  });

  it.each(["com", "cn"])("filters Tencent TokenHub .%s only on its own catalog before duplicate and removal accounting", async suffix => {
    const baseUrl = "https://tokenhub.tencentmaas." + suffix + "/v1";
    const body = { data: [
      { id: "inactive", status: "offline", max_output_tokens: 100 }, { id: "missing" }, "bare",
      { id: "bad", max_output_tokens: "512" }, { id: "zero", max_output_tokens: 0 },
      { id: "live", status: "paused", max_output_tokens: 50 }, { id: "live", status: "online", max_output_tokens: 64_000 },
      { id: "minimax-speech-2.8-hd", status: "online", max_output_tokens: 128 },
      { id: "seedream-image-v5.5", status: "online", max_output_tokens: 128 },
      { id: "wand-vega-video-1.0-rtc", status: "online", max_output_tokens: 128 },
      { id: "implicit", max_output_tokens: 348_000 }
    ] };
    const catalog = await fetchProviderModelCatalog({ baseUrl, api: "openai-completions", apiKey: "fixture" },
      async () => Response.json(body));
    expect(catalog.models).toMatchObject([{ id: "live", metadata: { maxOutputTokens: 64_000 } },
      { id: "implicit", metadata: { maxOutputTokens: 348_000 } }]);
    expect([...catalog.listedIds]).toEqual(["live", "implicit"]);
    expect(parseProviderModels(body, baseUrl + "/models/?page=1")).toEqual(catalog.models);
    for (const other of [baseUrl + "/custom/models", baseUrl.replace("/v1", ".example/v1") + "/models",
      baseUrl.replace("/v1", ":9443/v1") + "/models", baseUrl.replace("https:", "http:") + "/models"]) {
      expect(parseProviderModels(body, other).map(row => row.id)).toEqual(["inactive", "missing", "bare", "bad", "zero", "live",
        "minimax-speech-2.8-hd", "seedream-image-v5.5", "wand-vega-video-1.0-rtc", "implicit"]);
    }
  });

  it("uses the current Sub2API client version and retries only a rejected versioned directory", async () => {
    const baseUrl = "https://sub2api.example.test/service/v1";
    const legacy = baseUrl + "/models?client_version=0.147.0";
    const versioned = baseUrl + "/models?client_version=0.166.0";
    const ordinary = baseUrl + "/models";
    const spec = { baseUrl, api: "openai-responses", apiKey: "fixture-key", modelsEndpoint: legacy, sub2apiClientVersion: "0.166.0" };
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 405 }))
      .mockResolvedValueOnce(Response.json({ data: [{ id: "first" }], next_cursor: "next" }))
      .mockResolvedValueOnce(Response.json({ data: [{ id: "second" }] }));
    await expect(fetchProviderModelCatalog(spec, request)).resolves.toMatchObject({ complete: false,
      models: [{ id: "first" }, { id: "second" }] });
    expect(request.mock.calls.map(([url]) => url)).toEqual([versioned, ordinary, ordinary + "?cursor=next"]);
    for (const [, init] of request.mock.calls) {
      expect(init?.redirect).toBe("error");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture-key");
    }

    const denied = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 401 }));
    await expect(fetchProviderModelCatalog(spec, denied)).rejects.toMatchObject({ code: "unauthorized" });
    expect(denied).toHaveBeenCalledOnce();
    const custom = ordinary + "?client_version=0.148.0&group=custom";
    const explicit = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 404 }));
    await expect(fetchProviderModelCatalog({ ...spec, modelsEndpoint: custom }, explicit)).rejects.toMatchObject({ code: "unavailable" });
    expect(explicit.mock.calls.map(([url]) => url)).toEqual([custom]);
  });
  it("discovers official Copilot account protocols and uses its published public client identity", async () => {
    const baseUrl = "https://api.business.githubcopilot.com/v1";
    const rows = [
      { id: "both", supported_endpoints: ["/chat/completions", "/responses"] },
      { id: "chat", supported_endpoints: ["/chat/completions"] }, { id: "messages", supported_endpoints: ["/v1/messages"] },
      { id: "mixed", supported_endpoints: ["/v1/messages", "/chat/completions"] },
      { id: "explicit", native_api: "openai-completions", supported_endpoints: ["/responses"] }
    ];
    const request = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe("https://api.business.githubcopilot.com/models?view=enabled");
      const headers = new Headers(init?.headers);
      expect(Object.fromEntries(headers)).toMatchObject({ authorization: "Bearer chosen", "user-agent": "owner-client",
        "editor-version": expect.stringMatching(/^vscode\//u), "copilot-integration-id": "vscode-chat" });
      expect(headers.has("anthropic-beta") || headers.has("x-api-key")).toBe(false);
      return Response.json({ data: rows });
    });
    const models = await fetchProviderModels({ baseUrl, modelsEndpoint: "/v1/models/?view=enabled", apiKey: "chosen",
      api: "anthropic-messages", headers: { "User-Agent": "owner-client", "anthropic-beta": "inference-only" } }, request);
    expect(models.map(model => model.metadata?.nativeApi)).toEqual(["openai-responses", "openai-completions", "anthropic-messages", null, "openai-completions"]);
    for (const account of ["api", "api.individual", "api.enterprise"]) expect(deriveProviderModelsUrl(`https://${account}.githubcopilot.com/v1`))
      .toBe(`https://${account}.githubcopilot.com/models`);
    const custom = "https://api.business.githubcopilot.com:8443";
    expect(deriveProviderModelsUrl(custom)).toBe(custom + "/v1/models");
    expect(parseProviderModels(rows, custom + "/v1/models")[0]?.metadata?.nativeApi).toBeUndefined();
    await expect(fetchProviderModels({ baseUrl, modelsEndpoint: "https://api.enterprise.githubcopilot.com/models", apiKey: "chosen" }, request))
      .rejects.toMatchObject({ code: "unavailable" });
    expect(request).toHaveBeenCalledOnce();
  });

  it("reads Responses models, nested limits and partial capability lists from the account directory", async () => {
    const data = [
      { id: "agent", mode: "responses", context_window: " 128000 ", max_context_window: "256000",
        limit: { context: 32_000, output: 8192 }, supported_parameters: ["tools"],
        service_tiers: [{ id: "default" }], additional_speed_tiers: ["fast"] },
      { id: "nested", context_length: "128k", limit: { context: "64000", output: 2048 }, reasoning: false },
      { id: "malformed", context_length: "1e9", limit: { context: -1, output: "1k" } }
    ];
    const models = await fetchProviderModels({ baseUrl: "https://gateway.example/v1", apiKey: "chosen" },
      async () => Response.json({ data }));
    expect(models).toEqual([
      { id: "agent", name: "agent", contextWindow: 128000, metadata: { mode: "responses", contextWindowMax: 256000,
        maxOutputTokens: 8192, supportsTools: true, supportsFastMode: true } },
      { id: "nested", name: "nested", contextWindow: 64000, metadata: { maxOutputTokens: 2048, efforts: [] } },
      { id: "malformed", name: "malformed" }
    ]);
  });

  it("does not offer withdrawals from an OpenHubs business error or malformed inventory", async () => {
    const spec = { baseUrl: "https://openhubs.zhidemai.com/v1", apiKey: "chosen" };
    for (const body of [{ data: [], error_code: 9 }, { data: [], error: "temporarily unavailable" }, { data: ["incomplete"] }]) {
      await expect(fetchProviderModelCatalog(spec, async () => Response.json(body))).rejects.toMatchObject({ code: "invalid_response" });
    }
    expect(await fetchProviderModelCatalog(spec, async () => Response.json({ data: [], error_code: 0 })))
      .toMatchObject({ complete: true, models: [] });
    expect(await fetchProviderModelCatalog({ ...spec, modelsEndpoint: "/v1/models?category=chat" }, async () => Response.json({ data: [] })))
      .toMatchObject({ complete: false });
  });

  it.each(["pi", "claude-code", "codex"])("resolves none-only reasoning against the exact public identity for %s", backend => {
    const api = backend === "claude-code" ? "anthropic-messages" : "openai-responses";
    const baseUrl = "https://custom.example/v1";
    const id = "gpt-6.3-astra";
    const read = (modelId: string, levels: string[], fields: Record<string, unknown> = {}) => {
      const live = parseProviderModels({ data: [{ id: modelId, default_reasoning_level: "none",
        supported_reasoning_levels: levels.map(effort => ({ effort })), ...fields }] })[0]!.metadata!;
      return refreshDiscoveredModel({ id: modelId, metadataOverrides: [],
        discoveredMetadata: { efforts: [], defaultEffort: null } }, live);
    };
    const visible = (model: ReturnType<typeof read>) => {
      const resolved = publicDiscoveryDefaults(model, baseUrl, backend, api);
      return piProviderModel({ id: "relay", api, baseUrl, models: [resolved] },
        resolved, backend === "pi" ? undefined : api);
    };
    for (const modelId of [id, "openai/" + id]) for (const levels of [["none"], ["none", "future"]]) {
      const found = read(modelId, levels);
      expect(found.discoveredMetadata).toEqual({ efforts: [], defaultEffort: null, reasoningOffEffort: "none" });
      expect(visible(found)).toMatchObject({ thinkingLevels: ["low", "medium", "high", "xhigh", "max"],
        defaultEffort: "high", contextWindow: 128_000, maxOutputTokens: 16_384 });
      expect(found.referenceApi).toBeUndefined();
      expect(found.supportsFastMode).toBeUndefined();
      expect(found.cost).toBeUndefined();
      const saved = saveDiscoveredModelConfiguration(found, { id: modelId, name: "Pinned", metadataOverrides: ["name"] });
      expect(visible(saved)).toMatchObject({ displayName: "Pinned", defaultEffort: "high" });
      expect(visible(saveDiscoveredModelConfiguration(found, {
        id: modelId, reasoning: false, metadataOverrides: ["reasoning"]
      })).thinkingLevels).toEqual([]);
      expect(visible(saveDiscoveredModelConfiguration(found, {
        id: modelId, thinkingLevelMap: Object.fromEntries(["off", "minimal", "low", "medium", "high", "xhigh", "max"].map(key => [key, null])),
        metadataOverrides: ["thinkingLevelMap"]
      })).thinkingLevels).toEqual([]);
    }
    for (const found of [read("unknown", ["none"]), read("private/" + id, ["none"]), read(id, []),
      read(id, ["none"], { supportsReasoning: false }), read(id, ["none"], { reasoning: false })]) {
      expect(visible(found).thinkingLevels).toEqual([]);
      expect(visible(found).defaultEffort).toBeUndefined();
    }
    expect(visible(read(id, ["none", "low", "high"]))).toMatchObject({ thinkingLevels: ["low", "high"], defaultEffort: "high" });
    expect(visible(read(id, ["low", "medium", "xhigh"])).defaultEffort).toBe("medium");
    expect(visible(read("qwen/qwen3.8-flash-next", ["none"]))).toMatchObject({
      thinkingLevels: ["low", "medium", "xhigh"], defaultEffort: "medium"
    });
    const official = publicDiscoveryDefaults(read(id, ["none"]), "https://api.openai.com/v1", backend, api);
    expect(official).toMatchObject({ reasoning: true, defaultEffort: "high" });
    expect(official.thinkingLevelMap?.ultra).toBe(backend === "codex" ? "ultra" : undefined);
  });

  it("imports reasoning_levels without turning unknown or partial lists into an explicit withdrawal", () => {
    const read = (fields: Record<string, unknown>, url?: string) =>
      parseProviderModels({ data: [{ id: "learned", reasoning_levels: ["ultra"], ...fields }] }, url)[0]!.metadata;
    expect(read({ reasoning_levels: ["low", "persistent", "ultra", "low", "next"] })?.efforts).toEqual(["low", "persistent", "ultra"]);
    for (const fields of [
      { supported_reasoning_levels: [{ effort: "high" }, { effort: "next" }] },
      { supported_reasoning_levels: ["next"], reasoningEfforts: [{ value: "high" }] },
      { efforts: ["high"] }, { reasoning: { supportedEfforts: ["high"] } }
    ]) expect(read(fields)?.efforts).toEqual(["high"]);
    for (const fields of [{ reasoning: false }, { model_info: { supports_reasoning: false } },
      { supportsReasoningEffort: false }, { supported_reasoning_levels: [] }, { reasoning_levels: [] },
      { reasoning: false, supported_reasoning_levels: ["next"] }]) expect(read(fields)?.efforts).toEqual([]);
    const previous = refreshDiscoveredModel({ id: "learned" }, { efforts: ["low", "high"], defaultEffort: "high" });
    for (const fields of [{ reasoning_levels: ["none", "next"] }, { reasoning_levels: ["next"] },
      { reasoning_levels: ["medium", { effort: "high" }] }, { supported_reasoning_levels: ["future"] },
      { supported_reasoning_levels: [{ other: "high" }] }, { reasoningEfforts: [{ value: "future" }] },
      { reasoning: { supportedEfforts: ["next"] } }, { reasoning: { supported_efforts: ["next"] } },
      { supported_efforts: ["next"] }]) {
      const metadata = read(fields);
      expect(metadata?.efforts).toBeUndefined();
      expect(refreshDiscoveredModel(previous, metadata ?? {}).discoveredMetadata).toMatchObject({ efforts: ["low", "high"], defaultEffort: "high" });
    }
    expect(read({ supportsReasoning: false })?.efforts).toBeUndefined();
    expect(read({ type: "language", reasoning_options: [{ type: "effort", values: ["future"] }] },
      "https://ai-gateway.vercel.sh/v1/models")?.efforts).toBeUndefined();
    for (const effort of [["future"], ["low", 1]]) expect(read({ capabilities: { reasoning: { supported: true, effort } } },
      "https://opencode.ai/inference/go/openai/v1/models")?.efforts).toBeUndefined();
  });

  it("reads declared Go efforts and media MIME types only from the official OpenCode directories", () => {
    const row = { id: "go-model", modalities: { input: ["text", "application/pdf", "image/png", "image/jpeg"], output: ["text"] },
      capabilities: { reasoning: { supported: true, effort: ["none", "low", "high"] } }, supported_parameters: ["tools"] };
    const read = (url: string, value = row) => parseProviderModels({ data: [value] }, url)[0]?.metadata;
    for (const path of ["zen/go", "inference/go", "inference/go/openai"]) {
      const url = `https://opencode.ai/${path}/v1/models`;
      expect(read(url)).toMatchObject({ efforts: ["off", "low", "high"], inputModalities: ["text", "image"], supportsImages: true });
      const managed = refreshDiscoveredModel({ id: row.id }, read(url)!);
      expect(managed.thinkingLevelMap).toMatchObject({ off: "none", low: "low", medium: null, high: "high" });
      expect(refreshDiscoveredModel(managed, { efforts: ["off", "high"] }).thinkingLevelMap?.off).toBe("off");
      expect(read(url, { ...row, capabilities: { reasoning: { supported: false, effort: [] } } })).toMatchObject({ efforts: [] });
    }
    expect(read("https://opencode.ai/zen/v1/models")).toMatchObject({ inputModalities: ["text", "image"] });
    expect(read("https://opencode.ai/zen/v1/models")).not.toHaveProperty("efforts");
    const relay = read("https://relay.example/inference/go/v1/models");
    expect(relay).not.toHaveProperty("inputModalities");
    expect(relay).not.toHaveProperty("efforts");
  });

  it.each(["zen", "zen/go", "inference", "inference/go", "inference/openai", "inference/go/openai"])(
    "folds long OpenCode MIME lists before applying the modality limit at %s", product => {
      const baseUrl = "https://opencode.ai/" + product + "/v1";
      const source = baseUrl + "/models";
      const formats = Array.from({ length: 124 }, (_, i) => "image/fmt-" + i);
      const input = ["text", ...formats, "audio/wav", "video/mp4", "application/pdf"];
      const read = (fields: Record<string, unknown>, types: unknown = input) =>
        parseProviderModels({ data: [{ id: "multimedia", modalities: { input: types, output: ["text", ...formats, "video/mp4"] },
          input_modalities: ["text"], ...fields }] }, source)[0]!.metadata;
      const full = read({})!;
      expect(full).toMatchObject({ supportsImages: true, inputModalities: ["text", "image", "audio", "video"],
        outputModalities: ["text", "image", "video"] });
      const initial = refreshDiscoveredModel({ id: "multimedia" }, full);
      expect(initial).toMatchObject({ input: ["text", "image"], declaredInputModalities: ["text", "image", "audio", "video"] });
      for (const fields of [{ supports_audio_input: false }, { model_info: { supports_audio_input: false } }]) {
        expect(read(fields)?.inputModalities).toEqual(["text", "image", "video"]);
        expect(read({ ...fields, supports_image_input: false })?.inputModalities).toEqual(["text", "video"]);
        const withdrawal = parseProviderModels({ data: [{ id: "multimedia", ...fields }] }, source)[0]!.metadata!;
        const updated = refreshDiscoveredModel(initial, withdrawal);
        expect(updated.declaredInputModalities).toEqual(["text", "image", "video"]);
        const saved = JSON.parse(JSON.stringify(updated)) as typeof updated;
        const provider = { id: "opencode-discovery", baseUrl, api: "openai-completions" as const,
          apiKeyEnv: "OPENCODE_TEST_KEY", models: [saved] };
        validatePiManagedProvider(provider);
        expect(piProviderModel(provider, saved)).toMatchObject({ supportsImages: true, declaredInputModalities: ["text", "image", "video"] });
        const reloaded = refreshDiscoveredModel(saved, full);
        expect(reloaded.declaredInputModalities).toEqual(["text", "image", "audio", "video"]);
      }
      for (const list of [[...input, "image/jpg"], Array.from({ length: 17 }, (_, i) => "modality_" + i), ["text", 1], null]) {
        expect(read({}, list)?.inputModalities).toBeUndefined();
        expect(read({}, list)?.supportsImages).toBeUndefined();
      }
      expect(read({}, Array.from({ length: 16 }, (_, i) => "modality_" + i))?.inputModalities).toHaveLength(16);
    });

  it.each([["anthropic-messages", "messages"], ["openai-responses", "responses"], ["openai-completions", "chat"]])(
    "filters every Command Code model page by the selected %s interface without deriving withdrawals", async (api, expected) => {
      const baseUrl = "https://api.commandcode.ai/provider/v1";
      const request = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        expect(Object.fromEntries(new Headers(init?.headers))).toEqual({ authorization: "Bearer chosen" });
        return Response.json({ data: [{ id: "messages", supported_endpoints: ["/messages"] }, { id: "responses", supported_endpoints: ["/responses"] },
          { id: "chat", supported_endpoints: ["/chat/completions"] }] });
      });
      const spec = { baseUrl, api, apiKey: "chosen", headers: { "anthropic-beta": "chat-only" } };
      expect(await fetchProviderModelCatalog(spec, request)).toMatchObject({ models: [{ id: expected }], listedIds: new Set([expected]), complete: false });
      await expect(fetchProviderModels(spec, async () => Response.json({ data: [{ id: "none", supported_endpoints: [] }] }))).resolves.toEqual([]);
      await expect(fetchProviderModels(spec, async () => Response.json({ data: [{ id: "missing-paths" }] }))).rejects.toMatchObject({ code: "invalid_response" });
    });

  it("uses the vendor's exact model-directory credential header for ElevenLabs", async () => {
    const request = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      expect(Object.fromEntries(new Headers(init?.headers))).toEqual({ "xi-api-key": "chosen" });
      return Response.json([{ model_id: "voice", can_do_text_to_speech: true }]);
    });
    expect(await fetchProviderModels({ baseUrl: "https://api.elevenlabs.io/v1", apiKey: "chosen", api: "anthropic-messages", includeNonChat: true }, request))
      .toMatchObject([{ id: "voice", metadata: { mode: "audio_speech" } }]);
  });
  it("retains known OpenRouter text token prices, including explicit zeros, from its official model catalogue", () => {
    const architecture = { input_modalities: ["text"], output_modalities: ["text"] };
    const pricing = { prompt: "0.00001", completion: "2e-5", input_cache_read: "0", input_cache_write: "0" };
    const payload = { data: [
      { id: "priced", architecture, pricing },
      { id: "free", architecture, pricing: { ...pricing, prompt: "0", completion: "0" } },
      { id: "invalid", architecture, pricing: { ...pricing, prompt: "-0.00001" } },
      { id: "unquoted-cache", architecture, pricing: { prompt: "0", completion: "0" } },
      { id: "speech", architecture: { ...architecture, output_modalities: ["speech"] }, pricing }
    ] };
    const rows = parseProviderModels(payload, "https://openrouter.ai/api/v1/models", true);
    expect(rows.map(row => row.tokenQuote?.prices)).toEqual([
      { input: 10, output: 20, cacheRead: 0, cacheWrite: 0 },
      { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, { output: 20, cacheRead: 0, cacheWrite: 0 },
      { input: 0, output: 0 }, undefined
    ]);
    expect(parseProviderModels(payload, "https://relay.example/api/v1/models", true).every(row => row.tokenQuote === undefined)).toBe(true);
  });

  it("binds Nous, Vercel and OpenCode text rates to the declared directory and unit", () => {
    const read = (url: string, fields: Record<string, unknown>) =>
      parseProviderModels([{ id: "sku", ...fields }], url, true)[0]?.tokenQuote;
    const nous = "https://inference-api.nousresearch.com/v1/models/";
    const vercel = "https://ai-gateway.vercel.sh/v1/models";
    const pricing = { prompt: "0.000002", completion: "0.000008", input_cache_read: "0" };
    expect(read(nous, { pricing })).toEqual({ baseUrl: "https://inference-api.nousresearch.com/v1/", prices: { input: 2, output: 8, cacheRead: 0 } });
    expect(read(nous, { pricing, architecture: { output_modalities: ["text", "speech"] } })).toBeUndefined();
    expect(read(vercel, { type: "language", pricing: { input: "2e-6", output: "8e-6" } })?.prices).toEqual({ input: 2, output: 8 });
    expect(read(vercel, { type: "embedding", pricing })).toBeUndefined();
    const text = { input: { price: 2, unit: "mtok", cache: { read: 0, write: 3 } }, output: { price: "8" } };
    for (const product of ["zen", "zen/go", "inference", "inference/go", "inference/openai", "inference/go/openai"]) {
      const base = "https://opencode.ai/" + product + "/v1/";
      expect(read(base + "models", { type: "decision", cost: { text } })).toEqual({ baseUrl: base, prices: { input: 2, output: 8, cacheRead: 0, cacheWrite: 3 } });
      expect(read(base + "models", { cost: { text: { ...text, input: { ...text.input, unit: "seconds" } } } })?.prices).toEqual({ output: 8 });
      expect(read(base + "models", { type: "image", cost: { text } })).toBeUndefined();
    }
    for (const url of ["https://user@inference-api.nousresearch.com/v1/models", "https://opencode.ai/other/v1/models", "https://relay.test/v1/models"]) {
      expect(read(url, { pricing, cost: { text } })).toBeUndefined();
    }
  });

  it("retains speech purpose, explicit withdrawals and source-specific modalities without guessing from generic audio or names", () => {
    const rows = parseProviderModels({ data: [
      { id: "manual-kind", mode: "audio_speech", modalities: { input: ["text"], output: [] } },
      { id: "transcription", model_info: { mode: "audio_transcription" } },
      { model_id: "eleven", can_do_text_to_speech: true },
      { model_id: "withdrawn", can_do_text_to_speech: false },
      { id: "tts-sounding-name", architecture: { output_modalities: ["audio"] } }
    ] }, "https://proxy.example/v1/models", true);
    expect(rows.map(row => row.metadata)).toEqual([
      { mode: "audio_speech", inputModalities: ["text"], outputModalities: [], supportsImages: false },
      { mode: "audio_transcription" }, { mode: "audio_speech" }, { mode: "other" }, { outputModalities: ["audio"] }
    ]);
    const speech = { data: [{ id: "opaque", architecture: { input_modalities: ["text"], output_modalities: ["speech"] } }] };
    expect(parseProviderModels(speech, "https://openrouter.ai/api/v1/models?output_modalities=speech", true)[0]?.metadata)
      .toEqual({ mode: "audio_speech", inputModalities: ["text"], outputModalities: ["audio"], supportsImages: false });
    expect(parseProviderModels(speech, "https://proxy.example/api/v1/models", true)[0]?.metadata)
      .toEqual({ inputModalities: ["text"], outputModalities: ["speech"], supportsImages: false });
  });

  it.each(["complete", "unavailable", "malformed", "partial"] as const)("keeps OpenRouter chat results and accounts for its %s speech list", async speech => {
    const request = vi.fn(async (value: string | URL | Request, init?: RequestInit) => {
      expect(init?.headers).toMatchObject({ authorization: "Bearer original-key" });
      expect(init?.redirect).toBe("error");
      const url = new URL(String(value));
      if (url.search === "") return Response.json({ data: [{ id: "chat", name: "Chat" }] });
      if (speech === "unavailable") return new Response("unavailable", { status: 503 });
      if (speech === "malformed") return Response.json({ data: {} });
      return Response.json({ data: [{ id: "speech", architecture: { input_modalities: ["text"], output_modalities: ["speech"] } }],
        ...(speech === "partial" ? { next_cursor: "more" } : {}) });
    });
    const result = await fetchProviderModelCatalog({ baseUrl: "https://openrouter.ai/api/v1", apiKey: "original-key", includeNonChat: true }, request as typeof fetch);
    expect(result.models.map(row => row.id)).toEqual(speech === "complete" || speech === "partial" ? ["chat", "speech"] : ["chat"]);
    expect(result.complete).toBe(speech === "complete");
    expect([...result.listedIds]).toEqual(["chat"]);
    expect(request.mock.calls.map(([url]) => String(url))).toEqual([
      "https://openrouter.ai/api/v1/models", "https://openrouter.ai/api/v1/models?output_modalities=speech"
    ]);
    expect(request.mock.calls[0]?.[1]?.signal).toBe(request.mock.calls[1]?.[1]?.signal);
  });

  it.each(["https://openrouter.ai/api/v1/models?output_modalities=text", "https://relay.example/api/v1/models"])(
    "keeps the explicit scope of %s", async modelsEndpoint => {
      const request = vi.fn(async () => Response.json({ data: [{ id: "chat" }] }));
      const result = await fetchProviderModelCatalog({ baseUrl: new URL("..", modelsEndpoint).toString(), modelsEndpoint,
        apiKey: "scoped-key", includeNonChat: true }, request as typeof fetch);
      expect(result.models.map(model => model.id)).toEqual(["chat"]);
      expect(result.complete).toBe(true);
      expect(request).toHaveBeenCalledExactlyOnceWith(modelsEndpoint,
        expect.objectContaining({ headers: expect.objectContaining({ authorization: "Bearer scoped-key" }) }));
    });

  it("derives versioned endpoints and parses supported response shapes", () => {
    expect(deriveProviderModelsUrl("https://api.example.test/v1")).toBe("https://api.example.test/v1/models");
    expect(deriveProviderModelsUrl("https://api.example.test/root/")).toBe("https://api.example.test/root/v1/models");
    expect(deriveProviderModelsUrl("https://api.example.test/root?region=west"))
      .toBe("https://api.example.test/root/v1/models?region=west");
    expect(parseProviderModels({
      data: [
        { id: "kept", display_name: "Kept", context_length: 128_000 },
        { id: "kept", name: "Duplicate" },
        { slug: "new", name: "New", max_input_tokens: 1_000_000 },
        { id: "bad id" }
      ]
    })).toEqual([
      { id: "kept", name: "Kept", contextWindow: 128_000, metadata: { name: "Kept" } },
      { id: "new", name: "New", contextWindow: 1_000_000, metadata: { name: "New" } }
    ]);
  });

  it("uses bounded authenticated discovery without exposing upstream bodies", async () => {
    const request = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => new Response(JSON.stringify({
      models: ["model-a", { id: "model-b", name: "Model B" }]
    }), { status: 200, headers: { "content-type": "application/json" } }));
    await expect(fetchProviderModels({
      baseUrl: "https://api.example.test/v1",
      api: "anthropic-messages",
      apiKey: "test-secret-value",
      headers: { "X-Tenant": "tenant-secret", Authorization: "stale" }
    }, request as typeof fetch)).resolves.toEqual([
      { id: "model-a", name: "model-a" },
      { id: "model-b", name: "Model B", metadata: { name: "Model B" } }
    ]);
    expect(request).toHaveBeenCalledWith("https://api.example.test/v1/models", expect.objectContaining({
      headers: expect.objectContaining({
        authorization: "Bearer test-secret-value",
        "x-api-key": "test-secret-value",
        "anthropic-version": "2023-06-01",
        "x-tenant": "tenant-secret"
      })
    }));
  });

  it("accepts native catalog identities and explicit capability denials without inventing a wire protocol", () => {
    expect(parseProviderModels(["plain", { key: "local", model_info: { max_input_tokens: 48_000, max_output_tokens: 8_000, supports_vision: false, supports_function_calling: false } }, {
      name: "models/gemini-test", displayName: "Gemini Test", supportedGenerationMethods: ["generateContent"], inputTokenLimit: 256_000, outputTokenLimit: 32_000
    }])).toEqual([
      { id: "plain", name: "plain" },
      { id: "local", name: "local", contextWindow: 48_000, metadata: { maxOutputTokens: 8_000, supportsImages: false, supportsTools: false } },
      { id: "gemini-test", name: "Gemini Test", contextWindow: 256_000, metadata: { maxOutputTokens: 32_000, name: "Gemini Test" } }
    ]);
    expect(parseProviderModels({ data: [{ id: "explicit", reasoning: { supportedEfforts: [], defaultEffort: null },
      supports_fast_mode: false, native_api: "openai-responses", context_window: 64_000, max_context_window: 32_000 }] })[0])
      .toEqual({ id: "explicit", name: "explicit", contextWindow: 64_000,
        metadata: { efforts: [], defaultEffort: null, supportsFastMode: false, nativeApi: "openai-responses" } });
    expect(parseProviderModels({ data: [{ id: "bad", max_output_tokens: 1e30, max_context_window: 0.5, reasoning: { supportedEfforts: ["unknown"] }, capabilities: { vision: "true" } }] }))
      .toEqual([{ id: "bad", name: "bad" }]);
  });

  it("keeps exact source-specific chat discovery separate from media and declared non-chat models", () => {
    const data = [{ id: "speech", architecture: { input_modalities: ["text"], output_modalities: ["speech"] } },
      { id: "language", type: "language", max_tokens: 8_192, supported_parameters: ["tools", "reasoning"], reasoning_options: [{ type: "effort", values: ["low", "high"] }] },
      { id: "picture", type: "image" }, { model_id: "tts", can_do_text_to_speech: true }, { id: "embedding", mode: "embedding" }];
    expect(parseProviderModels({ data }, "https://openrouter.ai/api/v1/models").map(model => model.id)).not.toContain("speech");
    const vercel = parseProviderModels({ data }, "https://ai-gateway.vercel.sh/v1/models");
    expect(vercel.map(model => model.id)).not.toContain("picture");
    expect(vercel.find(model => model.id === "language")).toMatchObject({ metadata: { maxOutputTokens: 8_192, supportsTools: true, efforts: ["low", "high"] } });
    const custom = parseProviderModels({ data }, "https://relay.example/v1/models");
    expect(custom.find(model => model.id === "language")?.metadata).not.toHaveProperty("maxOutputTokens");
    expect(custom.map(model => model.id)).toContain("speech");
    expect(custom.map(model => model.id)).not.toContain("tts");
    expect(custom.map(model => model.id)).not.toContain("embedding");
  });

  it("fails closed for unauthenticated remote endpoints and invalid payloads", async () => {
    await expect(fetchProviderModels({ baseUrl: "https://api.example.test/v1" }, vi.fn() as typeof fetch))
      .rejects.toMatchObject({ code: "unsafe_endpoint" });
    await expect(fetchProviderModels({
      baseUrl: "http://127.0.0.1:11434/v1"
    }, vi.fn(async () => new Response("upstream secret detail", { status: 500 })) as typeof fetch))
      .rejects.toEqual(new ProviderModelDiscoveryError("unavailable"));
  });

  it("retains a stored custom authorization header when no primary API key replaces it", async () => {
    const request = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      expect(init?.headers).toMatchObject({ authorization: "Custom safe-vault-value" });
      return new Response(JSON.stringify({ data: [{ id: "custom-model" }] }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    });
    await expect(fetchProviderModels({
      baseUrl: "https://api.example.test/v1",
      headers: { Authorization: "Custom safe-vault-value" }
    }, request as typeof fetch)).resolves.toEqual([{ id: "custom-model", name: "custom-model" }]);
  });

  it("honors an explicit same-origin Google catalog and an owner-configured Google key header", async () => {
    const baseUrl = "https://google-proxy.example.test/service/v1beta/";
    const modelsEndpoint = "https://google-proxy.example.test/catalog";
    const request = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      expect(new Headers(init?.headers).get("x-goog-api-key")).toBe("configured-key");
      expect(new Headers(init?.headers).has("authorization")).toBe(false);
      return Response.json({ models: [{ name: "models/new-model", supportedGenerationMethods: ["generateContent"] }] });
    });
    const spec = { api: "google-generative-ai", baseUrl, headers: { "X-Goog-API-Key": "configured-key" } };
    await expect(fetchProviderModels({ ...spec, modelsEndpoint }, request as typeof fetch))
      .resolves.toEqual([{ id: "new-model", name: "new-model" }]);
    expect(request).toHaveBeenCalledExactlyOnceWith(modelsEndpoint, expect.objectContaining({ method: "GET", redirect: "error" }));
    await expect(fetchProviderModels({ ...spec, modelsEndpoint: "https://different.example.test/catalog" }, request as typeof fetch))
      .rejects.toMatchObject({ code: "unavailable" });
    expect(request).toHaveBeenCalledOnce();
  });

  it("bounds Anthropic pagination to the original catalog, deadline and unique cursors", async () => {
    const modelsEndpoint = "https://api.example.test/model-catalog";
    const cursor = "https://unrelated.example.test/v1/models";
    const request = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
      Response.json({ data: [{ id: "listed-model" }], has_more: true, last_id: cursor }));
    await expect(fetchProviderModelCatalog({ baseUrl: "https://api.example.test/v1", modelsEndpoint,
      api: "anthropic-messages", apiKey: "test-key" }, request as typeof fetch)).resolves.toMatchObject({
      listedIds: new Set(["listed-model"]), complete: false
    });
    expect(request.mock.calls.map(([url]) => url)).toEqual([modelsEndpoint, `${modelsEndpoint}?after_id=${encodeURIComponent(cursor)}`]);
    expect(request.mock.calls[0]?.[1]?.signal).toBe(request.mock.calls[1]?.[1]?.signal);
  });

  it("keeps an Anthropic before_id listing partial and pages backwards with first_id", async () => {
    const baseUrl = "https://api.example.test/v1";
    const modelsEndpoint = `${baseUrl}/models?before_id=anchor&scope=team`;
    const request = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      expect(new Headers(init?.headers).get("x-api-key")).toBe("test-key");
      const query = new URL(String(input)).searchParams;
      if (query.has("after_id")) return new Response(null, { status: 400 });
      return query.get("before_id") === "anchor"
        ? Response.json({ data: [{ id: "b" }, { id: "c" }], has_more: true, first_id: "b", last_id: "c" })
        : Response.json({ data: [{ id: "a" }], has_more: false, first_id: "a", last_id: "a" });
    });
    const catalog = await fetchProviderModelCatalog({ api: "anthropic-messages", apiKey: "test-key", baseUrl, modelsEndpoint }, request);
    expect(request.mock.calls.map(([url]) => String(url))).toEqual([modelsEndpoint, `${baseUrl}/models?before_id=b&scope=team`]);
    expect(catalog.listedIds).toEqual(new Set(["a", "b", "c"]));
    expect(catalog.complete).toBe(false);
  });

  it.each([
    { fields: { next_cursor: "second" }, query: "cursor" },
    { fields: { nextPageToken: "second" }, query: "pageToken" },
    { fields: { next_page_token: "second" }, query: "page_token" },
    { fields: { next: "?page=second" }, query: "page" }
  ])("collects a second page via $query on the original endpoint", async ({ fields, query }) => {
    const baseUrl = "https://api.example.test/v1";
    const request = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer catalog-key");
      expect(init?.redirect).toBe("error");
      return url === `${baseUrl}/models`
        ? Response.json({ data: [{ id: "a" }, { id: "b" }], ...fields, pagination: { totalPages: 2 } })
        : Response.json({ data: [{ id: "c" }] });
    });
    const catalog = await fetchProviderModelCatalog({ baseUrl, apiKey: "catalog-key" }, request);
    expect(catalog.complete).toBe(true);
    expect(catalog.listedIds).toEqual(new Set(["a", "b", "c"]));
    expect(catalog.models.map(model => model.id)).toEqual(["a", "b", "c"]);
    expect(request.mock.calls.map(([url]) => url)).toEqual([`${baseUrl}/models`, `${baseUrl}/models?${query}=second`]);
  });

  it.each(["https://unrelated.example.test/v1/models", "/v1/account"])("retains a partial catalog for a next link to %s", async next => {
    const request = vi.fn(async () => Response.json({ data: [{ id: "a" }] }, { headers: { link: `<${next}>; rel="next"` } }));
    await expect(fetchProviderModelCatalog({ baseUrl: "https://api.example.test/v1", apiKey: "catalog-key" }, request))
      .resolves.toMatchObject({ listedIds: new Set(["a"]), complete: false });
    expect(request).toHaveBeenCalledOnce();
  });

  it("retains a complete token quote when a duplicate on the next page omits pricing", async () => {
    const baseUrl = "https://openrouter.ai/api/v1";
    const architecture = { output_modalities: ["text"] };
    const pricing = { prompt: "0.00001", completion: "0.00002", input_cache_read: "0.000003", input_cache_write: "0.000004" };
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ data: [{ id: "priced", architecture, pricing }], next_cursor: "second" }))
      .mockResolvedValueOnce(Response.json({ data: [{ id: "priced", name: "Named model", architecture }] }));
    const catalog = await fetchProviderModelCatalog({ baseUrl, apiKey: "catalog-key" }, request);
    expect(catalog.complete).toBe(true);
    expect(catalog.models).toEqual([expect.objectContaining({
      id: "priced", name: "Named model", tokenQuote: { baseUrl: "https://openrouter.ai/api/v1/", prices: { input: 10, output: 20, cacheRead: 3, cacheWrite: 4 } }
    })]);
  });

  it("follows an HTTP next link without switching the configured catalog filter", async () => {
    const endpoint = "https://api.example.test/v1/models";
    const spec = { baseUrl: "https://api.example.test/v1", modelsEndpoint: `${endpoint}?scope=approved`, apiKey: "catalog-key" };
    const request = vi.fn(async (url: string | URL | Request) => {
      if (url === spec.modelsEndpoint) return Response.json({ data: [{ id: "first" }] }, { headers: { link: '<?page=2>; rel="next"' } });
      expect(url).toBe(`${endpoint}?page=2&scope=approved`);
      return Response.json({ data: [{ id: "second" }] });
    });
    expect(await fetchProviderModelCatalog(spec, request)).toMatchObject({ complete: true, listedIds: new Set(["first", "second"]) });
    const differentScope = vi.fn(async () => Response.json({ data: [{ id: "first" }], next: "?page=2&scope=other" }));
    expect(await fetchProviderModelCatalog(spec, differentScope)).toMatchObject({ complete: false, listedIds: new Set(["first"]) });
    expect(differentScope).toHaveBeenCalledOnce();
    const relative = vi.fn(async (url: string | URL | Request) => {
      expect(url).toBe(`${endpoint}?scope=approved`);
      return Response.json({ data: [{ id: "relative" }] });
    });
    await expect(fetchProviderModels({ ...spec, modelsEndpoint: "/v1/models?scope=approved" }, relative))
      .resolves.toMatchObject([{ id: "relative" }]);
    for (const path of ["//other.example.test/v1/models?scope=approved", `${endpoint}?api_key=unsafe`, `${endpoint}?client_version=wrong`]) {
      await expect(fetchProviderModels({ ...spec, modelsEndpoint: path }, relative)).rejects.toMatchObject({ code: "unavailable" });
    }
    expect(relative).toHaveBeenCalledOnce();
  });

  it("cancels an oversized streaming response without buffering the remaining upstream body", async () => {
    const cancel = vi.fn();
    let pulls = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        controller.enqueue(new Uint8Array(256 * 1024));
      },
      cancel
    }, { highWaterMark: 0 });
    await expect(fetchProviderModels({
      baseUrl: "http://127.0.0.1:11434/v1"
    }, vi.fn(async () => new Response(body)) as typeof fetch))
      .rejects.toEqual(new ProviderModelDiscoveryError("invalid_response"));
    expect(pulls).toBe(5);
    expect(cancel).toHaveBeenCalledOnce();
    expect(body.locked).toBe(false);
  });

  it("parses UTF-8 model names split across bounded response chunks", async () => {
    const bytes = new TextEncoder().encode(JSON.stringify({ data: [{ id: "model", name: MULTILINGUAL_FIXTURES.modelName }] }));
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      }
    });
    await expect(fetchProviderModels({
      baseUrl: "http://127.0.0.1:11434/v1"
    }, vi.fn(async () => new Response(body)) as typeof fetch)).resolves.toEqual([{ id: "model", name: MULTILINGUAL_FIXTURES.modelName, metadata: { name: MULTILINGUAL_FIXTURES.modelName } }]);
    expect(body.locked).toBe(false);
  });

  it("rewrites Google Gemini OpenAI compatibility endpoints to native /models with x-goog-api-key", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      expect(String(input)).toBe("https://generativelanguage.googleapis.com/v1beta/models");
      const headers = new Headers(init?.headers);
      expect(headers.get("x-goog-api-key")).toBe("gemini-secret");
      expect(headers.get("xi-api-key")).toBeNull();
      expect(headers.get("authorization")).toBeNull();
      return Response.json({
        models: [
          {
            name: "models/gemini-2.5-pro",
            displayName: "Gemini 2.5 Pro",
            inputTokenLimit: 1_048_576,
            outputTokenLimit: 65_536,
            supportedGenerationMethods: ["generateContent", "countTokens"]
          },
          {
            name: "models/text-embedding-004",
            displayName: "Text Embedding 004",
            supportedGenerationMethods: ["embedContent"]
          }
        ]
      });
    });

    for (const modelsEndpoint of [undefined, "https://generativelanguage.googleapis.com/v1beta/openai/models"]) {
      const catalog = await fetchProviderModelCatalog({
        baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
        modelsEndpoint,
        api: "openai-completions",
        apiKey: "gemini-secret",
        headers: { "X-Goog-Api-Key": "stale", "XI-Api-Key": "stale-xi", "X-Custom": "kept" }
      }, fetchMock);
      expect(catalog.complete).toBe(true);
      expect(catalog.models).toEqual([{
        id: "gemini-2.5-pro",
        name: "Gemini 2.5 Pro",
        contextWindow: 1_048_576,
        metadata: { name: "Gemini 2.5 Pro", maxOutputTokens: 65_536 }
      }]);
    }
  });

  it("allows empty { data: [] } catalogs on Ollama, Hinoki, and Magpie gateways, and parses Magpie pricing", async () => {
    const emptyFetch = vi.fn<typeof fetch>(async () => Response.json({ data: [] }));
    await expect(fetchProviderModels({ baseUrl: "https://ollama.com/v1", apiKey: "k" }, emptyFetch)).resolves.toEqual([]);
    await expect(fetchProviderModels({ baseUrl: "https://inference.hinoki.security/v1", apiKey: "k" }, emptyFetch)).resolves.toEqual([]);

    const magpieEmptyFetch = vi.fn<typeof fetch>(async (input) => {
      if (String(input) === "https://magpie.example.test/api/hello") return Response.json({ name: "magpie" });
      return Response.json({ data: [] });
    });
    await expect(fetchProviderModels({ baseUrl: "https://magpie.example.test/v1", apiKey: "k" }, magpieEmptyFetch)).resolves.toEqual([]);

    const nonMagpieEmptyFetch = vi.fn<typeof fetch>(async (input) => {
      if (String(input) === "https://other.example.test/api/hello") return new Response("not found", { status: 404 });
      return Response.json({ data: [] });
    });
    await expect(fetchProviderModels({ baseUrl: "https://other.example.test/v1", apiKey: "k" }, nonMagpieEmptyFetch))
      .rejects.toMatchObject({ code: "invalid_response" });

    const magpieModels = parseProviderModels({
      data: [{
        id: "claude-sonnet-4-6",
        display_name: "Claude Sonnet 4.6",
        owned_by: "anthropic",
        magpie_label: "Claude Sonnet 4.6 · Anthropic",
        pricing: { prompt: "0.000003", completion: "0.000015", input_cache_read: "0.0000003", input_cache_write: "0.00000375" }
      }]
    }, "https://magpie.example.test/v1/models");
    expect(magpieModels[0]?.tokenQuote).toEqual({
      baseUrl: "https://magpie.example.test/v1/",
      prices: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }
    });
  });

  it("classifies ID-only non-chat /v1/models entries and scopes Codex client_version helpers", () => {
    const nonChatIds = [
      "text-embedding-3-large", "openai/text-embedding-ada-002",
      "dall-e-3", "gpt-image-1", "imagen-3.0-generate-002",
      "sora-2", "veo-3.0-generate-preview",
      "whisper-1", "gpt-4o-transcribe", "qwen-asr-turbo",
      "omni-moderation-latest",
      "babbage-002", "davinci-002", "gpt-3.5-turbo-instruct",
      "gpt-5-search-api",
      "cohere-rerank-v3.5"
    ];
    const payload = { data: [...nonChatIds.map(id => ({ id })), { id: "gpt-5.4" }] };
    expect(parseProviderModels(payload, "https://api.openai.com/v1/models", false).map(m => m.id)).toEqual(["gpt-5.4"]);
    const withNonChat = parseProviderModels(payload, "https://api.openai.com/v1/models", true);
    for (const id of nonChatIds) {
      const mode = withNonChat.find(m => m.id === id)?.metadata?.mode;
      expect(mode, id).toBeDefined();
      expect(["chat", "responses"]).not.toContain(mode);
    }

    expect(shouldAppendCodexClientVersion("https://relay.example.test/v1", "openai-responses")).toBe(true);
    expect(shouldAppendCodexClientVersion("http://127.0.0.1:8080/v1", "openai-responses")).toBe(false);
    expect(shouldAppendCodexClientVersion("https://openrouter.ai/api/v1", "openai-responses")).toBe(false);
    expect(shouldAppendCodexClientVersion("https://api.elevenlabs.io/v1", "openai-responses")).toBe(false);
    expect(shouldAppendCodexClientVersion("https://generativelanguage.googleapis.com/v1beta/openai", "openai-responses")).toBe(false);
    expect(shouldAppendCodexClientVersion("https://relay.example.test/v1", "openai-completions")).toBe(false);
  });
});
