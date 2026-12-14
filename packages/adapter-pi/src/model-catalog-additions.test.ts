import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { zstdDecompressSync } from "node:zlib";
import { clampThinkingLevel, normalizeContext, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import { buildBaseOptions } from "@earendil-works/pi-ai/api/simple-options";
import { modelTokenPricesAt } from "@joko/core";
import { describe, expect, it, vi } from "vitest";
import { createPiModelCatalogAdditions, openAiDefaultWorkingContext, type createPiModelCatalogAdditionsFactory } from "./model-catalog-additions.js";
import { piProviderModel } from "./config.js";
import { MANAGED_MODEL_CATALOG_RUNTIME_SOURCE } from "./model-catalog-runtime.js";

type NativeProvider = ReturnType<ModelRuntime["getProviders"]>[number];
type NativeModel = ReturnType<NativeProvider["getModels"]>[number];

async function nativeRuntime() {
  return await ModelRuntime.create({
    modelsPath: null, allowModelNetwork: false, refreshOnCreate: false,
    credentials: { read: async () => undefined, list: async () => [], modify: async () => undefined, delete: async () => {} }
  });
}

describe("Pi model catalog additions", () => {
  it("uses high as the only enabled Hy4 reasoning effort on both native gateways", async () => {
    const runtime = await nativeRuntime(), additions = createPiModelCatalogAdditions();
    for (const providerId of ["openrouter", "vercel-ai-gateway"]) {
      const provider = runtime.getProvider(providerId)!;
      const models = additions.extendProvider(provider).getModels();
      for (const id of ["tencent/hy4", "tencent/hy4-preview"]) {
        const model = models.find(row => row.id === id)!;
        const original = provider.getModels().find(row => row.id === id)!;
        expect(model.thinkingLevelMap).toMatchObject({ minimal: null, low: null, medium: null, high: "high", xhigh: null, max: null });
        expect(model.thinkingLevelMap?.off).toBe(original.thinkingLevelMap?.off);
        expect(additions.referenceCatalogMetadata(model)).toMatchObject({ defaultEffort: "high", displayThinkingLevels: ["high"] });
        expect(additions.referenceCatalogMetadata({ ...model, baseUrl: "https://custom.test" })).toBeUndefined();
      }
    }
  });
  it("uses high for the OpenCode Go Hy4 preview on its catalog routes and preserves the published wire mapping", async () => {
    const runtime = await nativeRuntime(), additions = createPiModelCatalogAdditions();
    const models = runtime.getProvider("opencode-go")!.getModels();
    const preview = models.find(row => row.id === "hy4-preview")!;
    expect(preview).toMatchObject({ provider: "opencode-go", api: "openai-completions",
      baseUrl: "https://opencode.ai/inference/go/openai/v1", input: ["text"], thinkingLevelMap: { off: "none", high: "high" } });
    const high = { defaultEffort: "high", displayThinkingLevels: ["high"] };
    expect(additions.referenceCatalogMetadata(preview)).toEqual(high);
    expect(additions.referenceCatalogMetadata({ ...preview, baseUrl: "https://opencode.ai/zen/go/v1" })).toEqual(high);
    expect(additions.referenceCatalogMetadata({ ...preview, baseUrl: "https://opencode.ai/inference/openai/v1" })).toBeUndefined();
    expect(additions.referenceCatalogMetadata({ ...preview, baseUrl: "https://relay.example.test" })).toBeUndefined();
    expect(additions.referenceCatalogMetadata(models.find(row => row.id === "hy4")!)).toBeUndefined();
  });
  it("provides exact native routes for the additional public models and preserves provider-specific prices", async () => {
    const runtime = await nativeRuntime(), additions = createPiModelCatalogAdditions();
    const models = (providerId: string) => additions.extendProvider(runtime.getProvider(providerId)!).getModels();
    // Exercise the admitted route independently of the installed subscription
    // catalog's endpoint and membership. No credential or request is created.
    const go: NativeProvider = { ...runtime.getProvider("opencode-go")!, baseUrl: "https://opencode.ai/zen/go/v1", getModels: () => [] };
    expect(additions.extendProvider(go).getModels().find(model => model.id === 'deepseek-v4.1-flash')).toMatchObject({
      provider: 'opencode-go', baseUrl: 'https://opencode.ai/zen/go/v1', api: 'openai-completions', contextWindow: 1_000_000,
      maxTokens: 384_000, input: ['text', 'image'], cost: { input: 0.15, output: 0.6, cacheRead: 0.003 },
      compat: { supportsStore: false, maxTokensField: 'max_tokens', requiresReasoningContentOnAssistantMessages: true }
    });
    expect(go.getModels()).toEqual([]);
    for (const excluded of [
      { ...go, baseUrl: "https://custom.test/api" },
      { ...go, baseUrl: undefined },
      { ...go, id: "unlisted-provider" }
    ]) {
      expect(additions.extendProvider(excluded)).toBe(excluded);
      expect(excluded.getModels()).toEqual([]);
    }
    const build = models('xai').find(model => model.id === 'grok-build-0.1')!;
    expect(build).toMatchObject({ api: 'openai-responses', contextWindow: 256_000, maxTokens: 256_000 });
    expect(additions.referenceCatalogMetadata(build)).toMatchObject({ defaultVisible: false, pricing: { source: "providerReference" } });
    expect(models('openrouter').find(model => model.id === 'deepseek/deepseek-v4-flash')?.cost)
      .toEqual({ input: 0.08498, output: 0.16996, cacheRead: 0.016996, cacheWrite: 0 });
    expect(models('openrouter').find(model => model.id === 'deepseek/deepseek-v4-pro')?.cost)
      .toEqual({ input: 0.880266, output: 1.760532, cacheRead: 0.073356, cacheWrite: 0 });
    expect(additions.referenceCatalogMetadata(models('kimi-coding').find(model => model.id === 'kimi-for-coding')!)).toMatchObject({ defaultEffort: 'max' });
    expect(additions.referenceCatalogMetadata(models('deepseek').find(model => model.id === 'deepseek-flash')!)).toMatchObject({ defaultEffort: 'high' });
  });
  it("preserves both native Astra routes and their fixed installed-runtime metadata", async () => {
    const runtime = await nativeRuntime();
    const additions = createPiModelCatalogAdditions();
    for (const [providerId, api] of [
      ["openai", "openai-responses"],
      ["openai-codex", "openai-codex-responses"]
    ] as const) {
      const provider = runtime.getProvider(providerId)!;
      const extended = additions.extendProvider(provider);
      expect(extended.auth).toBe(provider.auth);
      expect(extended.filterModels).toBe(provider.filterModels);
      expect(extended.refreshModels).toBe(provider.refreshModels);
      expect(extended.getModels().filter(model => model.id !== "gpt-6-astra"))
        .toEqual(provider.getModels().filter(model => model.id !== "gpt-6-astra"));
      runtime.registerNativeProvider(extended);
      const astra = runtime.getModel(providerId, "gpt-6-astra")!;
      expect(astra).toMatchObject({ api, contextWindow: providerId === "openai" ? 1_050_000 : 272_000, maxTokens: 128_000, input: ["text", "image"],
        thinkingLevelMap: { off: null, minimal: null, xhigh: "xhigh", max: "max" },
        cost: { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5,
          tiers: [{ inputTokensAbove: 272_000, input: 20, output: 75, cacheRead: 2, cacheWrite: 25 }] } });
      const future = { ...astra, contextWindow: 872_000, maxTokens: 160_000 };
      const refreshed = additions.extendProvider({ ...provider, getModels: () => [future] });
      expect(refreshed.getModels()).toEqual([future]);
      expect(refreshed.getModels()[0]).toBe(future);
      const custom = { ...provider, baseUrl: "https://gateway.example.test/v1" };
      expect(additions.extendProvider(custom)).toBe(custom);
    }
  });

  it("projects different API-key and subscription working defaults on the exact OpenAI connection", () => {
    const id = "gpt-6.2-sol", capacity = 1_050_000;
    const official = { id, api: "openai-responses" as const, baseUrl: "https://api.openai.com/v1" };
    const subscription = { id, api: "openai-codex-responses", baseUrl: "https://chatgpt.com/backend-api" };
    expect(openAiDefaultWorkingContext(official, capacity)).toBe(272_000);
    expect(openAiDefaultWorkingContext(subscription, capacity)).toBe(500_000);
    expect(openAiDefaultWorkingContext(subscription, 128_000)).toBeUndefined();
    expect(openAiDefaultWorkingContext({ ...official, baseUrl: "https://proxy.example.test/v1" }, capacity)).toBeUndefined();
    expect(openAiDefaultWorkingContext({ ...official, id: "other-vendor/gpt-6.2-sol" }, capacity)).toBeUndefined();
    const provider = { id: "configured-key", api: official.api, baseUrl: official.baseUrl, models: [] };
    const discovered = { id, contextWindow: capacity, discoveredMetadata: { contextWindow: capacity }, metadataOverrides: [] };
    expect(piProviderModel(provider, discovered)).toMatchObject({ contextWindow: capacity, defaultWorkingContextTokens: 272_000 });
    expect(piProviderModel(provider, { ...discovered, contextWindow: 630_000, metadataOverrides: ["contextWindow"] }))
      .toMatchObject({ contextWindow: 630_000 });
    expect(piProviderModel(provider, { ...discovered, metadataOverrides: ["contextWindow"] }).defaultWorkingContextTokens).toBeUndefined();
  });

  it.each([
    ["github-copilot", "https://api.individual.githubcopilot.com"],
    ["google", "https://generativelanguage.googleapis.com/v1beta"],
    ["google-vertex", "https://{location}-aiplatform.googleapis.com"],
    ["opencode", "https://opencode.ai/zen/v1"],
    ["vercel-ai-gateway", "https://ai-gateway.vercel.sh"]
  ])("withdraws Gemini minimal effort on its exact %s route", async (providerId, baseUrl) => {
    const runtime = await nativeRuntime(), additions = createPiModelCatalogAdditions();
    const model: NativeModel = {
      id: providerId === "vercel-ai-gateway" ? "google/gemini-3.8-flash" : "gemini-3.8-flash",
      name: "Synthetic Gemini catalog entry", provider: providerId, baseUrl, api: "google-generative-ai",
      reasoning: true, input: ["text", "image"], contextWindow: 100_000, maxTokens: 1024,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, thinkingLevelMap: { minimal: "minimal", low: "low" }
    };
    const provider: NativeProvider = { ...runtime.getProvider(providerId)!, baseUrl, getModels: () => [model] };
    const extended = additions.extendProvider(provider);
    expect(extended.getModels()).toEqual([{ ...model, thinkingLevelMap: { minimal: null, low: "low" } }]);
    expect(model.thinkingLevelMap?.minimal).toBe("minimal");
    expect(extended.auth).toBe(provider.auth);
    expect(extended.filterModels).toBe(provider.filterModels);
    expect(additions.extendProvider({ ...provider, getModels: () => [] }).getModels()).toEqual([]);
    const custom = { ...provider, baseUrl: 'https://custom.test/api' };
    expect(additions.extendProvider(custom)).toBe(custom);
    const otherEndpoint = { ...model, baseUrl: "https://custom.test/api" };
    expect(additions.extendProvider({ ...provider, getModels: () => [otherEndpoint] }).getModels()).toEqual([otherEndpoint]);
    const absentRoute = { ...provider, id: "unlisted-provider" };
    expect(additions.extendProvider(absentRoute)).toBe(absentRoute);
  });

  it("keeps the Copilot account membership and projects the native Gemini and Kimi efforts", async () => {
    const runtime = await nativeRuntime(), native = runtime.getProvider("github-copilot")!;
    const models = createPiModelCatalogAdditions().extendProvider(native).getModels();
    expect(models.map(model => model.id)).toEqual(native.getModels().map(model => model.id));
    for (const id of ["gemini-3.8-flash", "gemini-4-argon", "kimi-k3"]) {
      const model = models.find(row => row.id === id);
      expect(model?.thinkingLevelMap).toEqual({ off: null, minimal: null, low: "low", medium: id === "kimi-k3" ? null : "medium",
        high: "high", xhigh: null, max: id === "kimi-k3" ? "max" : null });
    }
  });

  it("leaves installed OpenCode provider membership and source model records intact", async () => {
    const runtime = await nativeRuntime(), additions = createPiModelCatalogAdditions();
    const providerIds = runtime.getProviders().map(provider => provider.id);
    for (const providerId of ["opencode-go", "opencode"]) {
      const provider = runtime.getProvider(providerId)!;
      expect(provider).toBeDefined();
      const original = structuredClone(provider.getModels());
      const extended = additions.extendProvider(provider);
      expect(provider.getModels()).toEqual(original);
      expect(extended.getModels().map(model => model.id)).toEqual(expect.arrayContaining(original.map(model => model.id)));
      expect(extended.auth).toBe(provider.auth);
      expect(extended.filterModels).toBe(provider.filterModels);

    }
    expect(runtime.getProviders().map(provider => provider.id)).toEqual(providerIds);
  });

  it("projects only the admitted exact provider routes and keeps unknown subscription pricing unknown", async () => {
    const runtime = await nativeRuntime();
    const additions = createPiModelCatalogAdditions();
    const models = (providerId: string) => additions.extendProvider(runtime.getProvider(providerId)!).getModels();

    expect(models("kimi-coding").find((model) => model.id === "kimi-for-coding")).toMatchObject({
      name: "Kimi K2.8 Preview",
      contextWindow: 1_048_576,
      maxTokens: 32_768,
      input: ["text", "image"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      thinkingLevelMap: { low: "low", high: "high", max: "max" }
    });
    expect(additions.referenceCatalogMetadata(models("kimi-coding").find((model) => model.id === "kimi-for-coding")!))
      .toEqual({ cost: {}, defaultEffort: "max" });

    const deepSeek = models("deepseek");
    expect(deepSeek.some((model) => model.id === "deepseek-v4-flash")).toBe(false);
    expect(deepSeek.find((model) => model.id === "deepseek-flash")).toMatchObject({
      contextWindow: 1_048_576,
      maxTokens: 384_000,
      input: ["text", "image"],
      cost: { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 }
    });
    expect(deepSeek.find((model) => model.id === "deepseek-v4-pro")?.cost)
      .toEqual({ input: 1.32, output: 3.96, cacheRead: 0.044, cacheWrite: 0 });

    const xiaomi = models("xiaomi");
    expect(xiaomi.filter((model) => model.id.startsWith("mimo-v2.6")).map((model) => model.id)).toEqual([
      "mimo-v2.6-pro", "mimo-v2.6-flash", "mimo-v2.6-pro-ultraspeed"
    ]);
    expect(xiaomi.find((model) => model.id === "mimo-v2.6-pro")).toMatchObject({
      contextWindow: 1_048_576,
      maxTokens: 131_072,
      reasoning: true,
      input: ["text", "image"],
      thinkingLevelMap: { off: null, minimal: null, low: null, medium: null, high: null, xhigh: null, max: null }
    });
    expect(xiaomi.find((model) => model.id === "mimo-v2.6-pro-ultraspeed")?.input).toEqual(["text"]);
    expect(additions.referenceCatalogMetadata(xiaomi.find((model) => model.id === "mimo-v2.6-flash")!))
      .toMatchObject({
        cost: { input: 1, output: 2, cacheRead: 0.02, cacheWrite: 0 },
        pricing: { currencyCode: "CNY" }
      });
    expect(xiaomi.some(model => model.id === "mimo-v2.5")).toBe(false);
    const savedXiaomi = { ...xiaomi.find((model) => model.id === "mimo-v2.6-flash")!, id: "mimo-v2.5" };
    expect(additions.referenceCatalogMetadata(savedXiaomi))
      .toMatchObject({ defaultVisible: false });

    const xiaomiTokenPlan = models("xiaomi-token-plan-cn");
    expect(xiaomiTokenPlan.filter((model) => model.id.startsWith("mimo-v2.6")).map((model) => model.id)).toEqual([
      "mimo-v2.6-pro", "mimo-v2.6-flash"
    ]);
    expect(xiaomiTokenPlan.find((model) => model.id === "mimo-v2.6-pro")).toMatchObject({
      provider: "xiaomi-token-plan-cn",
      baseUrl: "https://token-plan-cn.xiaomimimo.com/v1",
      input: ["text", "image"]
    });
    expect(additions.referenceCatalogMetadata(
      xiaomiTokenPlan.find((model) => model.id === "mimo-v2.6-pro")!
    )).toMatchObject({ pricing: { currencyCode: "CNY" } });

    const globalK3 = models("moonshotai").find((model) => model.id === "kimi-k3")!;
    const chinaK3 = models("moonshotai-cn").find((model) => model.id === "kimi-k3")!;
    expect(globalK3.cost).toEqual({ input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3 });
    expect(additions.referenceCatalogMetadata(chinaK3)).toMatchObject({
      cost: { input: 20, output: 100, cacheRead: 2, cacheWrite: 20 },
      pricing: { currencyCode: "CNY" }
    });
    const at = Date.UTC(2026, 10, 5);
    const globalQuote = additions.referenceCatalogMetadata(globalK3);
    const chinaQuote = additions.referenceCatalogMetadata(chinaK3);
    expect(modelTokenPricesAt({ cost: globalK3.cost, pricing: globalQuote?.pricing }, { at, cacheWriteTtl: "1h" }))
      .toMatchObject({ currencyCode: "USD", cost: { cacheWrite: 6 } });
    expect(modelTokenPricesAt({ cost: chinaK3.cost, pricing: chinaQuote?.pricing }, { at, cacheWriteTtl: "1h" }))
      .toMatchObject({ currencyCode: "CNY", cost: { cacheWrite: 40 } });

    const custom = { ...runtime.getProvider("xiaomi")!, baseUrl: "https://gateway.example.test/v1" };
    expect(additions.extendProvider(custom)).toBe(custom);
    expect(additions.referenceCatalogMetadata({ ...xiaomi.find(model => model.id === "mimo-v2.6-pro")!, baseUrl: custom.baseUrl })).toBeUndefined();
    expect(additions.referenceCatalogMetadata(xiaomi.find(model => model.id === "mimo-v2.6-pro")!)?.pricing?.tariffs)
      .toEqual(expect.arrayContaining([expect.objectContaining({ currencyCode: "CNY", variant: "standard" })]));
  });

  it("exposes the fixed xAI Fast target and rewrites that exact route without a service tier", async () => {
    const runtime = await nativeRuntime();
    const additions = createPiModelCatalogAdditions();
    const native = runtime.getProvider("xai")!;
    const projected = additions.extendProvider(native).getModels();
    const parent = projected.find((model) => model.id === "grok-4.7")!;
    expect(parent).toMatchObject({ contextWindow: 500_000, maxTokens: 500_000, input: ["text", "image"] });
    expect(projected.some((model) => model.id === "grok-4.7-build-fast")).toBe(false);
    expect(additions.referenceCatalogMetadata(parent)).toMatchObject({
      supportsFastMode: true,
      pricing: {
        fastModeMultiplier: 2,
        longContext: { inputTokenThreshold: 199_999, fastInputTokenThreshold: 200_000, fastModeMultiplier: 1.5 }
      }
    });
    expect(additions.prepareProviderPayload(parent, {
      model: "grok-4.7", service_tier: "priority", input: "hello"
    }, true)).toEqual({ model: "grok-4.7-build-fast", input: "hello" });
    expect(additions.prepareProviderPayload({ ...parent, baseUrl: "https://gateway.example.test/v1" }, {
      model: "grok-4.7", input: "hello"
    }, true)).toEqual({ model: "grok-4.7", input: "hello", service_tier: "priority" });
  });

  it("loads the provisioned module and normalizes only Astra Responses requests without mutating caller options", async () => {
    const { createPiModelCatalogAdditions: provisioned } = await import(
      `data:text/javascript;base64,${Buffer.from(MANAGED_MODEL_CATALOG_RUNTIME_SOURCE).toString("base64")}`
    ) as { createPiModelCatalogAdditions: typeof createPiModelCatalogAdditionsFactory };
    const normalize = provisioned({ buildBaseOptions, clampThinkingLevel }).normalizeResponsesPayload;
    const input = {
      temperature: 0.2, top_p: 0.8, top_logprobs: 2, prompt_cache_retention: "24h",
      prompt_cache_options: { mode: "explicit", ttl: "5m" },
      include: ["message.output_text.logprobs", "reasoning.encrypted_content"],
      reasoning: { effort: "minimal", summary: "auto" }, service_tier: "priority"
    };
    expect(normalize({ id: "openai/gpt-6-astra[1m]", api: "openai-responses" }, input)).toEqual({
      prompt_cache_options: { mode: "explicit", ttl: "5m" }, include: ["reasoning.encrypted_content"],
      reasoning: { effort: "low", summary: "auto" }, service_tier: "priority"
    });
    expect(input.reasoning.effort).toBe("minimal");
    expect(input.temperature).toBe(0.2);
    expect(normalize({ id: "gpt-6-astra", api: "openai-responses" }, {})).toEqual({ prompt_cache_options: { ttl: "30m" } });
    for (const model of [{ id: "gpt-5.5", api: "openai-responses" }, { id: "gpt-6-astra", api: "openai-codex-responses" }]) {
      expect(normalize(model, input)).toBe(input);
    }
  });

  it.each([
    ["openai", true], ["openai", false], ["openai-codex", true], ["openai-codex", false]
  ] as const)("uses the provisioned native %s stream to price actual long-context usage with Fast=%s", async (providerId, fast) => {
    const runtime = await nativeRuntime();
    const { createPiModelCatalogAdditions: provisioned } = await import(
      `data:text/javascript;base64,${Buffer.from(MANAGED_MODEL_CATALOG_RUNTIME_SOURCE).toString("base64")}`
    ) as { createPiModelCatalogAdditions: typeof createPiModelCatalogAdditionsFactory };
    const additions = provisioned({ buildBaseOptions, clampThinkingLevel });
    const provider = additions.extendProvider(runtime.getProvider(providerId)!, () => fast);
    const model = provider.getModels().find((candidate) => candidate.id === "gpt-6-astra")!;
    let request: Record<string, unknown> | undefined;
    const stream = provider.streamSimple(model, normalizeContext({ messages: [] }), {
      apiKey: providerId === "openai-codex" ? testSubscriptionToken() : "test-placeholder",
      reasoning: "low",
      transport: "sse",
      fetch: async (_url, init) => {
        request = await requestPayload(init);
        return new Response('event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","output":[],"usage":{"input_tokens":300000,"output_tokens":1000,"input_tokens_details":{"cached_tokens":100000}}}}\n\n', {
          status: 200, headers: { "content-type": "text/event-stream" }
        });
      },
      onPayload: (payload) => additions.normalizeResponsesPayload(model, payload)
    });
    const message = await stream.result();
    expect(message.stopReason, message.errorMessage).not.toBe("error");
    expect(request).toMatchObject({ model: "gpt-6-astra", service_tier: fast ? "priority" : "default" });
    if (providerId === "openai") expect(request).toMatchObject({ prompt_cache_options: { ttl: "30m" } });
    expect(request).not.toHaveProperty("prompt_cache_retention");
    expect(message.usage).toMatchObject({ input: 200_000, cacheRead: 100_000, output: 1_000 });
    expect(message.usage.cost.input).toBeCloseTo(fast ? 8 : 4);
    expect(message.usage.cost.cacheRead).toBeCloseTo(fast ? 0.4 : 0.2);
    expect(message.usage.cost.output).toBeCloseTo(fast ? 0.15 : 0.075);
    expect(message.usage.cost.total).toBeCloseTo(fast ? 8.55 : 4.275);
  });

  it.each(["openai", "openai-codex"] as const)("preserves native %s simple-option, auth and callback semantics", async (providerId) => {
    const runtime = await nativeRuntime();
    const native = runtime.getProvider(providerId)!;
    const extended = createPiModelCatalogAdditions().extendProvider(native, () => true);
    const astra = extended.getModels().find((model) => model.id === "gpt-6-astra")!;
    const model = { ...astra, contextWindow: 8_192, maxTokens: 32_768,
      thinkingLevelMap: { off: null, minimal: null, low: null, medium: null, high: "high", xhigh: null, max: null },
      samplingParams: { top_p: 0.4, temperature: 0.5 } };
    const requests: Record<string, unknown>[] = [];
    const headers: Headers[] = [];
    const onPayload = vi.fn((payload: unknown) => payload);
    const onResponse = vi.fn();
    const options: SimpleStreamOptions = {
      ...(providerId === "openai-codex" ? { apiKey: testSubscriptionToken() } : {}),
      headers: { Authorization: "Bearer header-placeholder", "X-Request-Context": "test" },
      reasoning: "max", maxTokens: 32_768, temperature: 0.2, samplingParams: { top_p: 0.7 },
      transport: "sse", toolChoice: "none", cacheRetention: "long", sessionId: "catalog-session",
      signal: new AbortController().signal, timeoutMs: 5_000, maxRetries: 0, maxRetryDelayMs: 0,
      onPayload, onResponse,
      fetch: async (_url, init) => {
        requests.push(await requestPayload(init));
        headers.push(new Headers(init?.headers));
        return new Response('event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","output":[],"usage":{"input_tokens":10,"output_tokens":1}}}\n\n', {
          status: 200, headers: { "content-type": "text/event-stream" }
        });
      }
    };
    const context = normalizeContext({ messages: [{ role: "user", content: "Check options.", timestamp: 0 }] });
    for (const provider of [native, extended]) {
      const message = await provider.streamSimple(model, context, options).result();
      expect(message.stopReason, message.errorMessage).not.toBe("error");
    }
    expect(requests).toHaveLength(2);
    const { service_tier: serviceTier, ...request } = requests[1]!;
    expect(serviceTier).toBe("priority");
    expect(request).toEqual(requests[0]);
    expect(request.tool_choice).toBe("none");
    if (providerId === "openai") {
      expect(request.reasoning).toMatchObject({ effort: "medium" });
      expect(request.input).toEqual(expect.arrayContaining([{ type: "configuration_update", reasoning: { effort: "high" } }]));
      expect(request.max_output_tokens).toBeLessThan(8_192);
      expect(request).toMatchObject({ top_p: 0.7, temperature: 0.5 });
      expect(headers.map((value) => value.get("authorization"))).toEqual(["Bearer header-placeholder", "Bearer header-placeholder"]);
    } else {
      expect(request.reasoning).toMatchObject({ effort: "high" });
    }
    expect(headers.map((value) => value.get("x-request-context"))).toEqual(["test", "test"]);
    expect(onPayload).toHaveBeenCalledTimes(2);
    expect(onResponse).toHaveBeenCalledTimes(2);
    const invalidOptions = { ...options, apiKey: undefined, headers: {} };
    const errors = await Promise.all([native, extended].map(async (provider) =>
      (await provider.streamSimple(model, context, invalidOptions).result()).errorMessage));
    expect(errors[0]).toContain("No API key");
    expect(errors[1]).toBe(errors[0]);
    expect(requests).toHaveLength(2);
  });

  it("replaces sub-512-pixel PNG images with a text notice for Grok 4.7 while keeping larger PNGs and other models intact", () => {
    const additions = createPiModelCatalogAdditions();
    const makePngBase64 = (width: number, height: number): string => {
      const buf = Buffer.alloc(24);
      Buffer.from("89504e470d0a1a0a0000000d49484452", "hex").copy(buf, 0);
      buf.writeUInt32BE(width, 16);
      buf.writeUInt32BE(height, 20);
      return buf.toString("base64");
    };
    const tinyPng = makePngBase64(16, 16);
    const okPng = makePngBase64(32, 32);
    const grok = { id: "grok-4.7", api: "openai-responses", provider: "xai", baseUrl: "https://api.x.ai/v1" };
    const other = { id: "gpt-5.4", api: "openai-responses", provider: "openai", baseUrl: "https://api.openai.com/v1" };
    const context = {
      messages: [
        { role: "user", content: [{ type: "image", mimeType: "image/png", data: tinyPng }, { type: "image", mimeType: "image/png", data: okPng }] },
        { role: "toolResult", content: [{ type: "image", mimeType: "image/png", data: tinyPng }] }
      ]
    };
    const sanitized = additions.sanitizeGrokImageContext(grok, context) as { messages: Array<{ content: unknown[] }> };
    expect(sanitized.messages[0]!.content[0]).toEqual({
      type: "text",
      text: "[PNG omitted: 16 × 16 pixels, below the 512-pixel minimum for Grok 4.7.]"
    });
    expect(sanitized.messages[0]!.content[1]).toEqual({ type: "image", mimeType: "image/png", data: okPng });
    expect(sanitized.messages[1]!.content[0]).toEqual({
      type: "text",
      text: "[PNG omitted: 16 × 16 pixels, below the 512-pixel minimum for Grok 4.7.]"
    });
    expect(additions.sanitizeGrokImageContext(other, context)).toBe(context);

    const payload = additions.prepareProviderPayload(grok, {
      input: [
        { role: "user", content: [{ type: "input_image", image_url: `data:image/png;base64,${tinyPng}` }, { type: "input_image", image_url: `data:image/png;base64,${okPng}` }] }
      ]
    }, false) as { input: Array<{ content: unknown[] }> };
    expect(payload.input[0]!.content[0]).toEqual({
      type: "input_text",
      text: "[PNG omitted: 16 × 16 pixels, below the 512-pixel minimum for Grok 4.7.]"
    });
    expect(payload.input[0]!.content[1]).toEqual({ type: "input_image", image_url: `data:image/png;base64,${okPng}` });
  });

  it("projects MiniMax-M4 with adaptive required thinking on built-in minimax and minimax-cn OAuth catalogs", async () => {
    const runtime = await nativeRuntime();
    const additions = createPiModelCatalogAdditions();
    for (const [providerId, baseUrl, expectedMaxTokens] of [
      ["minimax", "https://api.minimax.io/anthropic", 524_288],
      ["minimax-cn", "https://api.minimaxi.com/anthropic", 262_144]
    ] as const) {
      const native = runtime.getProvider(providerId)!;
      const extended = additions.extendProvider(native);
      const m4 = extended.getModels().find((model) => model.id === "MiniMax-M4");
      expect(m4).toMatchObject({
        id: "MiniMax-M4",
        name: "MiniMax M4",
        provider: providerId,
        api: "anthropic-messages",
        baseUrl,
        contextWindow: 1_000_000,
        maxTokens: expectedMaxTokens,
        reasoning: true,
        input: ["text", "image"],
        compat: { forceAdaptiveThinking: true },
        thinkingLevelMap: {
          off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max"
        }
      });
      expect(additions.referenceCatalogMetadata(m4!)).toEqual({ cost: {}, defaultEffort: "max" });
      const custom = { ...native, baseUrl: "https://relay.example.test/anthropic" };
      expect(additions.extendProvider(custom)).toBe(custom);
    }
  });
});

function testSubscriptionToken(): string {
  return `test.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" } })).toString("base64url")}.signature`;
}

async function requestPayload(init?: RequestInit): Promise<Record<string, unknown>> {
  const bytes = Buffer.from(await new Response(init?.body).arrayBuffer());
  const body = new Headers(init?.headers).get("content-encoding") === "zstd" ? zstdDecompressSync(bytes) : bytes;
  return JSON.parse(body.toString("utf8")) as Record<string, unknown>;
}
