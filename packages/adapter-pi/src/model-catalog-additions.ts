import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { clampThinkingLevel } from "@earendil-works/pi-ai";
import { buildBaseOptions } from "@earendil-works/pi-ai/api/simple-options";
import { catalogModelReferencePricing, claudeDefaultWorkingContext, type ProviderModel } from "@joko/core";

type NativeProvider = ReturnType<ModelRuntime["getProviders"]>[number];
type NativeModel = ReturnType<NativeProvider["getModels"]>[number];
type CatalogMetadata = Readonly<{
  declared?: Pick<ProviderModel, "contextWindowMax" | "declaredInputModalities" | "declaredOutputModalities" | "supportsTools">;
  cost?: ProviderModel["cost"];
  pricing?: ProviderModel["pricing"];
  defaultVisible?: boolean;
  supportsFastMode?: boolean;
  defaultEffort?: string;
  displayThinkingLevels?: readonly string[];
}>;

/**
 * Fixed-runtime catalog additions. The shared factory below is also loaded by
 * the managed extension, so discovery, selection and native dispatch use the
 * same exact Provider routes. Unlisted Providers and models remain native.
 */
export function createPiModelCatalogAdditions() {
  const additions = createPiModelCatalogAdditionsFactory({ buildBaseOptions, clampThinkingLevel });
  return { ...additions, referenceCatalogMetadata(model: Parameters<typeof additions.referenceCatalogMetadata>[0]): CatalogMetadata | undefined {
    const metadata = additions.referenceCatalogMetadata(model);
    const route = referencePriceRoutes[model.provider ?? ""];
    if (route === undefined || model.baseUrl?.replace(/\/+$/, "") !== route.baseUrl) return metadata;
    const id = route.family === "anthropic" ? model.id.replace(/-\d{8}$/, "")
      : route.family === "deepseek" && model.id === "deepseek-v4-flash" ? "deepseek-v4.1-flash" : model.id;
    const pricing = id.includes("/") && !id.startsWith(`${route.family}/`) ? undefined
      : catalogModelReferencePricing(id.includes("/") ? id : `${route.family}/${id}`, route.group);
    return pricing === undefined ? metadata : { ...metadata, pricing: { ...metadata?.pricing, ...pricing } };
  } };
}

const referencePriceRoutes: Readonly<Record<string, { readonly baseUrl: string; readonly family: string; readonly group: string }>> = {
  openai: { baseUrl: "https://api.openai.com/v1", family: "openai", group: "global" },
  "openai-codex": { baseUrl: "https://chatgpt.com/backend-api", family: "openai", group: "global" },
  anthropic: { baseUrl: "https://api.anthropic.com", family: "anthropic", group: "global" },
  google: { baseUrl: "https://generativelanguage.googleapis.com/v1beta", family: "google", group: "global" },
  xai: { baseUrl: "https://api.x.ai/v1", family: "xai", group: "global" },
  deepseek: { baseUrl: "https://api.deepseek.com", family: "deepseek", group: "global" },
  moonshotai: { baseUrl: "https://api.moonshot.ai/v1", family: "moonshotai", group: "global" },
  "moonshotai-cn": { baseUrl: "https://api.moonshot.cn/v1", family: "moonshotai", group: "cn" },
  xiaomi: { baseUrl: "https://api.xiaomimimo.com/v1", family: "xiaomi", group: "cn" },
  "xiaomi-token-plan-cn": { baseUrl: "https://token-plan-cn.xiaomimimo.com/v1", family: "xiaomi", group: "cn" }
};

export function openAiDefaultWorkingContext(model: { readonly id: string; readonly api?: string; readonly baseUrl?: string },
  contextWindow: number): number | undefined {
  const baseUrl = model.baseUrl?.replace(/\/+$/u, "");
  const subscription = baseUrl === referencePriceRoutes["openai-codex"]!.baseUrl && model.api === "openai-codex-responses";
  const apiKey = baseUrl === referencePriceRoutes["openai"]!.baseUrl && (model.api === "openai-responses" || model.api === "openai-completions");
  const id = model.id.replace(/^(?:openai|chatgpt)\//u, "");
  if ((!subscription && !apiKey) || id.includes("/") || !/^(?:gpt-|codex-|o\d+(?:[.-]|$))/u.test(id)) return undefined;
  const window = subscription && /^gpt-6\.[12]-sol(?:\[1m\])?$/u.test(id) ? 500_000 : 272_000;
  return contextWindow > window ? window : undefined;
}

export function defaultWorkingContextForPiModel(
  model: { readonly id: string; readonly api?: string; readonly baseUrl?: string; readonly mode?: string },
  contextWindow: number
): number | undefined {
  return openAiDefaultWorkingContext(model, contextWindow)
    ?? claudeDefaultWorkingContext({ id: model.id, ...(model.mode === undefined ? {} : { mode: model.mode }) }, contextWindow);
}

/** Explicit helpers keep the provisioned factory independent of module closures. */
export function createPiModelCatalogAdditionsFactory(nativeOptions: {
  readonly buildBaseOptions: typeof buildBaseOptions;
  readonly clampThinkingLevel: typeof clampThinkingLevel;
}) {
  const legacyAzureResponsesId = "azure-openai-responses";
  const routes = {
    openai: { baseUrl: "https://api.openai.com/v1" },
    "openai-codex": { baseUrl: "https://chatgpt.com/backend-api" },
    openrouter: { baseUrl: "https://openrouter.ai/api/v1" },
    "opencode-go": { baseUrl: "https://opencode.ai/zen/go/v1" },
    "github-copilot": { baseUrl: "https://api.individual.githubcopilot.com" },
    google: { baseUrl: "https://generativelanguage.googleapis.com/v1beta" },
    "google-vertex": { baseUrl: "https://{location}-aiplatform.googleapis.com" },
    opencode: { baseUrl: "https://opencode.ai/zen/v1" },
    "vercel-ai-gateway": { baseUrl: "https://ai-gateway.vercel.sh" },
    xai: { baseUrl: "https://api.x.ai/v1" },
    deepseek: { baseUrl: "https://api.deepseek.com" },
    "kimi-coding": { baseUrl: "https://api.kimi.com/coding" },
    minimax: { baseUrl: "https://api.minimax.io/anthropic" },
    "minimax-cn": { baseUrl: "https://api.minimaxi.com/anthropic" },
    moonshotai: { baseUrl: "https://api.moonshot.ai/v1" },
    "moonshotai-cn": { baseUrl: "https://api.moonshot.cn/v1" },
    xiaomi: { baseUrl: "https://api.xiaomimimo.com/v1" },
    "xiaomi-token-plan-cn": { baseUrl: "https://token-plan-cn.xiaomimimo.com/v1" }
  } as const;
  const zeroCost = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  const exactBaseUrl = (value: string | undefined, providerId?: string) => {
    const clean = value?.replace(/\/+$/, "");
    return providerId === "kimi-coding" && clean === routes["kimi-coding"].baseUrl + "/v1" ? routes["kimi-coding"].baseUrl : clean;
  };
  const routeFor = (provider: { readonly id: string; readonly baseUrl?: string }) => {
    const route = routes[provider.id as keyof typeof routes];
    return route !== undefined && (exactBaseUrl(provider.baseUrl, provider.id) === route.baseUrl
      || provider.id === "google-vertex" && provider.baseUrl === undefined) ? route : undefined;
  };

  function isAstra(model: { readonly id: string; readonly api?: string }): boolean {
    return (model.api === "openai-responses" || model.api === "openai-codex-responses")
      && /(^|\/)gpt-6-astra(?:\[1m\])?$/i.test(model.id);
  }

  function isSingleEffortHy4(model: { id: string; provider?: string; baseUrl?: string; api?: string; reasoning?: boolean }): boolean {
    if (model.reasoning !== true || !["tencent/hy4", "tencent/hy4-preview", "tencent/hy4-flash"].includes(model.id)) return false;
    return model.provider === "openrouter" && model.api === "openai-completions" && exactBaseUrl(model.baseUrl) === routes.openrouter.baseUrl
      || model.provider === "vercel-ai-gateway" && model.api === "anthropic-messages" && exactBaseUrl(model.baseUrl) === routes["vercel-ai-gateway"].baseUrl;
  }

  function withServiceTier<T>(options: T, priority: boolean): T & { readonly serviceTier: "priority" | "default" } {
    return { ...options, serviceTier: priority ? "priority" : "default" };
  }

  function exactModel(model: NativeModel, values: Partial<NativeModel>): NativeModel {
    return { ...model, ...values } as NativeModel;
  }

  function grokModel(seed?: NativeModel): NativeModel {
    return exactModel(seed ?? ({ id: "grok-4.7" } as NativeModel), {
      id: "grok-4.7",
      name: "Grok 4.7",
      provider: "xai",
      api: "openai-responses",
      baseUrl: routes.xai.baseUrl,
      contextWindow: 500_000,
      maxTokens: 500_000,
      reasoning: true,
      input: ["text", "image"],
      cost: zeroCost(),
      thinkingLevelMap: {
        off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: null
      }
    });
  }

  function deepSeekFlashModel(seed?: NativeModel): NativeModel {
    return exactModel(seed ?? ({ id: "deepseek-flash" } as NativeModel), {
      id: "deepseek-flash",
      name: "DeepSeek-Flash",
      provider: "deepseek",
      api: "openai-completions",
      baseUrl: routes.deepseek.baseUrl,
      contextWindow: 1_048_576,
      maxTokens: 384_000,
      reasoning: true,
      input: ["text", "image"],
      cost: { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 },
      thinkingLevelMap: {
        off: null, minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: "max"
      }
    });
  }

  function minimaxM4Model(
    providerId: "minimax" | "minimax-cn",
    seed?: NativeModel,
    limitsSeed?: NativeModel
  ): NativeModel {
    const inputLimits = (seed as { readonly inputLimits?: unknown } | undefined)?.inputLimits
      ?? (limitsSeed as { readonly inputLimits?: unknown } | undefined)?.inputLimits;
    return exactModel(seed ?? ({ id: "MiniMax-M4" } as NativeModel), {
      id: "MiniMax-M4",
      name: "MiniMax M4",
      provider: providerId,
      api: "anthropic-messages",
      baseUrl: routes[providerId].baseUrl,
      contextWindow: 1_000_000,
      maxTokens: providerId === "minimax-cn"
        ? (seed?.maxTokens === undefined ? 262_144 : Math.min(seed.maxTokens, 262_144))
        : (seed?.maxTokens ?? 524_288),
      reasoning: true,
      input: ["text", "image"],
      cost: seed?.cost ?? zeroCost(),
      compat: { ...seed?.compat, forceAdaptiveThinking: true },
      thinkingLevelMap: {
        off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max"
      },
      ...(inputLimits === undefined ? {} : { inputLimits } as Partial<NativeModel>)
    });
  }

  function xiaomiModel(
    providerId: "xiaomi" | "xiaomi-token-plan-cn",
    id: string,
    name: string,
    images: boolean,
    seed?: NativeModel
  ): NativeModel {
    return exactModel(seed ?? ({ id } as NativeModel), {
      id,
      name,
      provider: providerId,
      api: "openai-completions",
      baseUrl: routes[providerId].baseUrl,
      contextWindow: 1_048_576,
      maxTokens: 131_072,
      reasoning: true,
      input: images ? ["text", "image"] : ["text"],
      cost: zeroCost(),
      // The Provider accepts only an on/off thinking switch. Null every
      // product effort so no reasoning_effort value can reach the wire.
      thinkingLevelMap: {
        off: null, minimal: null, low: null, medium: null, high: null, xhigh: null, max: null
      }
    });
  }

  function projectModels(provider: NativeProvider): readonly NativeModel[] {
    if (routeFor(provider) === undefined) return provider.getModels();
    const models = provider.getModels();
    const native = provider.id === "openrouter" || provider.id === "vercel-ai-gateway"
      ? models.map(model => model.provider === provider.id && isSingleEffortHy4(model) ? exactModel(model, {
        thinkingLevelMap: { ...model.thinkingLevelMap, minimal: null, low: null, medium: null, high: "high", xhigh: null, max: null }
      }) : model) : models;
    if (provider.id === "openai" || provider.id === "openai-codex") {
      return native.map(model => {
        if (model.id !== "gpt-6-astra" || !isAstra(model)) return model;
        const contextWindow = provider.id === "openai" && model.contextWindow === 272_000 ? 1_050_000 : model.contextWindow;
        if (contextWindow === model.contextWindow && model.thinkingLevelMap?.off === null && model.thinkingLevelMap?.minimal === null) return model;
        // The product catalog exposes reasoning efforts only. Native off ->
        // low is not an additional selectable effort in that catalog.
        return exactModel(model, { contextWindow, thinkingLevelMap: { ...model.thinkingLevelMap, off: null, minimal: null } });
      });
    }
    if (["github-copilot", "google", "google-vertex", "opencode", "vercel-ai-gateway"].includes(provider.id)) {
      if (provider.id === "github-copilot") return native.map(model => {
        if (exactBaseUrl(model.baseUrl) !== routes["github-copilot"].baseUrl) return model;
        if (model.api === "openai-completions" && ["gemini-3.8-flash", "gemini-4-argon", "kimi-k3"].includes(model.id)) {
          const kimi = model.id === "kimi-k3";
          return exactModel(model, { thinkingLevelMap: { off: null, minimal: null, low: "low", medium: kimi ? null : "medium",
            high: "high", xhigh: null, max: kimi ? "max" : null } });
        }
        return model.id === "gemini-3.8-flash" ? exactModel(model, { thinkingLevelMap: { ...model.thinkingLevelMap, minimal: null } }) : model;
      });
      return native.map(model => ["gemini-3.8-flash", "google/gemini-3.8-flash"].includes(model.id)
        && exactBaseUrl(model.baseUrl) === routes[provider.id as keyof typeof routes].baseUrl
        ? exactModel(model, { thinkingLevelMap: { ...model.thinkingLevelMap, minimal: null } }) : model);
    }
    if (provider.id === "openrouter") {
      return native.map(model => model.id === "deepseek/deepseek-v4-flash" ? exactModel(model, {
        cost: { input: 0.08498, output: 0.16996, cacheRead: 0.016996, cacheWrite: 0 }
      }) : model.id === "deepseek/deepseek-v4-pro" ? exactModel(model, {
        cost: { input: 0.880266, output: 1.760532, cacheRead: 0.073356, cacheWrite: 0 }
      }) : model);
    }
    if (provider.id === "opencode-go") {
      const id = "deepseek-v4.1-flash";
      if (native.some(model => model.id === id)) return native;
      return [...native, exactModel({ id } as NativeModel, {
        id, name: "DeepSeek V4.1 Flash", provider: provider.id, baseUrl: routes["opencode-go"].baseUrl,
        api: "openai-completions", contextWindow: 1_000_000, maxTokens: 384_000, reasoning: true, input: ["text", "image"],
        cost: { input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0 },
        thinkingLevelMap: { minimal: null, low: null, medium: null, high: "high", max: "max" },
        compat: { supportsStore: false, supportsDeveloperRole: false, maxTokensField: "max_tokens",
          requiresReasoningContentOnAssistantMessages: true, thinkingFormat: "deepseek" }
      })];
    }
    if (provider.id === "xai") {
      const projected = native.map((model) => model.id === "grok-4.7" ? grokModel(model)
        : model.id === "grok-4.6" ? exactModel(model, { compat: { ...model.compat, supportsReasoningEffort: true } }) : model);
      if (!projected.some(model => model.id === "grok-4.7")) projected.push(grokModel());
      if (!projected.some(model => model.id === "grok-build-0.1")) projected.push(exactModel({ id: "grok-build-0.1" } as NativeModel, {
        id: "grok-build-0.1", name: "Grok Build 0.1", provider: "xai", baseUrl: routes.xai.baseUrl,
        api: "openai-responses", contextWindow: 256_000, maxTokens: 256_000, reasoning: true, input: ["text", "image"],
        cost: { input: 1, output: 2, cacheRead: 0.2, cacheWrite: 0 },
        thinkingLevelMap: { off: null, minimal: null }, compat: { supportsLongCacheRetention: false }
      }));
      return projected;
    }
    if (provider.id === "deepseek") {
      const current = native.find((model) => model.id === "deepseek-flash")
        ?? native.find((model) => model.id === "deepseek-v4-flash");
      const projected = native
        .filter((model) => model.id !== "deepseek-flash" && model.id !== "deepseek-v4-flash")
        .map((model) => model.id === "deepseek-v4-pro" ? exactModel(model, {
          contextWindow: 1_048_576,
          maxTokens: 384_000,
          cost: { input: 1.32, output: 3.96, cacheRead: 0.044, cacheWrite: 0 }
        }) : model);
      return [...projected, deepSeekFlashModel(current)];
    }
    if (provider.id === "kimi-coding") {
      return native.map((model) => model.id === "kimi-for-coding" ? exactModel(model, {
        name: "Kimi K2.8 Preview",
        contextWindow: 1_048_576,
        reasoning: true,
        input: ["text", "image"],
        cost: zeroCost(),
        thinkingLevelMap: {
          off: null, minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: "max"
        }
      }) : model);
    }
    if (provider.id === "minimax" || provider.id === "minimax-cn") {
      const existing = native.find((model) => model.id === "MiniMax-M4");
      const limitsSeed = native.find((model) => model.id === "MiniMax-M3.1-Flash" || model.id === "MiniMax-M3");
      const m4 = minimaxM4Model(provider.id, existing, limitsSeed);
      return existing
        ? native.map((model) => model.id === "MiniMax-M4" ? m4 : model)
        : [m4, ...native];
    }
    if (provider.id === "moonshotai" || provider.id === "moonshotai-cn") {
      return native.map((model) => model.id === "kimi-k3" ? exactModel(model, {
        cost: provider.id === "moonshotai"
          ? { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3 }
          : zeroCost()
      }) : model);
    }
    if (provider.id === "xiaomi" || provider.id === "xiaomi-token-plan-cn") {
      const ids = new Set(["mimo-v2.6-pro", "mimo-v2.6-flash", "mimo-v2.6-pro-ultraspeed"]);
      const projected = [
        ...native.filter((model) => !ids.has(model.id)),
        xiaomiModel(provider.id, "mimo-v2.6-pro", "MiMo-V2.6-Pro", true,
          native.find((model) => model.id === "mimo-v2.5-pro")),
        xiaomiModel(provider.id, "mimo-v2.6-flash", "MiMo-V2.6-Flash", true,
          native.find((model) => model.id === "mimo-v2.5"))
      ];
      return provider.id === "xiaomi"
        ? [...projected, xiaomiModel(provider.id, "mimo-v2.6-pro-ultraspeed", "MiMo-V2.6-Pro-UltraSpeed", false,
          native.find((model) => model.id === "mimo-v2.5-pro-ultraspeed"))]
        : projected;
    }
    return native;
  }

  function isGrok47ResponsesModel(
    model: { readonly id: string; readonly api?: string; readonly provider?: string; readonly baseUrl?: string } | undefined
  ): boolean {
    if (!model || model.api !== "openai-responses") return false;
    if (model.id !== "grok-4.7" && model.id !== "xai/grok-4.7" && model.id !== "grok-4.7-build-fast") return false;
    return model.provider === "xai" || exactBaseUrl(model.baseUrl) === routes.xai.baseUrl;
  }

  function grokSmallPngNotice(base64Data: string): string | undefined {
    const header = Buffer.from(base64Data.slice(0, 32), "base64");
    if (header.length !== 24 || header.toString("hex", 0, 16) !== "89504e470d0a1a0a0000000d49484452") return undefined;
    const width = header.readUInt32BE(16);
    const height = header.readUInt32BE(20);
    if (!width || !height || width * height >= 512) return undefined;
    return `[PNG omitted: ${width} × ${height} pixels, below the 512-pixel minimum for Grok 4.7.]`;
  }

  function sanitizeGrokImageContext<T>(
    model: { readonly id: string; readonly api?: string; readonly provider?: string; readonly baseUrl?: string } | undefined,
    context: T
  ): T {
    if (!isGrok47ResponsesModel(model) || context === null || typeof context !== "object" || Array.isArray(context)) return context;
    const record = context as { readonly messages?: unknown };
    if (!Array.isArray(record.messages)) return context;
    let changed = false;
    const messages = record.messages.map((message: unknown) => {
      if (message === null || typeof message !== "object" || Array.isArray(message)) return message;
      const item = message as { readonly role?: unknown; readonly content?: unknown };
      if ((item.role !== "user" && item.role !== "toolResult") || !Array.isArray(item.content)) return message;
      let replaced = false;
      const content = item.content.map((block: unknown) => {
        if (block === null || typeof block !== "object" || Array.isArray(block)) return block;
        const part = block as { readonly type?: unknown; readonly mimeType?: unknown; readonly data?: unknown };
        if (part.type !== "image" || part.mimeType !== "image/png" || typeof part.data !== "string") return block;
        const notice = grokSmallPngNotice(part.data);
        if (notice === undefined) return block;
        replaced = true;
        changed = true;
        return { type: "text", text: notice };
      });
      return replaced ? { ...item, content } : message;
    });
    return changed ? ({ ...record, messages } as T) : context;
  }

  function sanitizeGrokResponsesInput(value: unknown): unknown {
    if (!Array.isArray(value)) return value;
    const prefix = "data:image/png;base64,";
    const sanitizeBlock = (block: unknown): { readonly value: unknown; readonly replaced: boolean } => {
      if (block === null || typeof block !== "object" || Array.isArray(block)) return { value: block, replaced: false };
      const part = block as { readonly type?: unknown; readonly image_url?: unknown };
      if (part.type !== "input_image" || typeof part.image_url !== "string"
        || !part.image_url.toLowerCase().startsWith(prefix)) {
        return { value: block, replaced: false };
      }
      const notice = grokSmallPngNotice(part.image_url.slice(prefix.length));
      if (notice === undefined) return { value: block, replaced: false };
      return { value: { type: "input_text", text: notice }, replaced: true };
    };
    let changed = false;
    const next = value.map((item: unknown) => {
      if (item === null || typeof item !== "object" || Array.isArray(item)) return item;
      const record = item as { readonly content?: unknown; readonly output?: unknown };
      let itemChanged = false;
      let nextContent = record.content;
      if (Array.isArray(record.content)) {
        const mapped = record.content.map(sanitizeBlock);
        if (mapped.some((entry) => entry.replaced)) {
          itemChanged = true;
          nextContent = mapped.map((entry) => entry.value);
        }
      }
      let nextOutput = record.output;
      if (Array.isArray(record.output)) {
        const mapped = record.output.map(sanitizeBlock);
        if (mapped.some((entry) => entry.replaced)) {
          itemChanged = true;
          nextOutput = mapped.map((entry) => entry.value);
        }
      }
      if (!itemChanged) return item;
      changed = true;
      return {
        ...record,
        ...(nextContent === record.content ? {} : { content: nextContent }),
        ...(nextOutput === record.output ? {} : { output: nextOutput })
      };
    });
    return changed ? next : value;
  }

  function extendProvider(provider: NativeProvider, fastMode?: (model: NativeModel) => boolean): NativeProvider {
    if (routeFor(provider) === undefined) return provider;
    const extended = {
      ...provider,
      getModels() {
        return projectModels(provider);
      }
    } as NativeProvider;
    if (provider.id === "xai") {
      return {
        ...extended,
        stream(model, context, options) {
          return provider.stream(model, sanitizeGrokImageContext(model, context), options);
        },
        streamSimple(model, context, options) {
          return provider.streamSimple(model, sanitizeGrokImageContext(model, context), options);
        }
      };
    }
    if (provider.id !== "openai" && provider.id !== "openai-codex") return extended;
    return {
      ...extended,
      // Pass the tier into native stream options as well as the wire payload.
      // The native runtime then prices Astra from actual response usage.
      stream(model, context, options) {
        return provider.stream(model, context, isAstra(model) && fastMode
          ? withServiceTier(options, fastMode(model))
          : options);
      },
      streamSimple(model, context, options) {
        if (!isAstra(model) || fastMode === undefined) return provider.streamSimple(model, context, options);
        const reasoning = options?.reasoning ? nativeOptions.clampThinkingLevel(model, options.reasoning) : undefined;
        return provider.stream(model, context, withServiceTier({
          ...nativeOptions.buildBaseOptions(model, context, options, options?.apiKey),
          toolChoice: options?.toolChoice,
          reasoningEffort: reasoning === "off" ? undefined : reasoning
        }, fastMode(model)));
      }
    };
  }

  function priced(
    cost: ProviderModel["cost"],
    updatedAt: number,
    values: Omit<NonNullable<ProviderModel["pricing"]>, "source" | "currencyCode" | "updatedAt"> = {},
    currencyCode = "USD"
  ): CatalogMetadata {
    return {
      cost,
      pricing: { source: "providerReference", currencyCode, updatedAt, ...values }
    };
  }

  function referenceCatalogMetadata(
    model: { readonly id: string; readonly api?: string; readonly provider?: string; readonly baseUrl?: string; readonly reasoning?: boolean;
      readonly contextWindow?: number; readonly maxTokens?: number }
  ): CatalogMetadata | undefined {
    const provider = model.provider ?? "";
    const route = routes[provider as keyof typeof routes];
    const endpoint = exactBaseUrl(model.baseUrl, provider);
    if (model.api === "anthropic-messages" && (
      provider === "minimax-cn-plan" && endpoint === routes["minimax-cn"].baseUrl
      || provider === "minimax-plan" && endpoint === routes.minimax.baseUrl)) {
      if (provider === "minimax-cn-plan" && (model.id === "MiniMax-M2.7" || model.id === "MiniMax-M2.7-highspeed")
        && model.contextWindow !== undefined && model.contextWindow > 0 && model.contextWindow <= 1_000_000 && model.maxTokens === 524_288) {
        // The plan declares video. The installed Pi transport only accepts text and images.
        return { cost: {}, declared: { contextWindowMax: model.contextWindow, supportsTools: true,
          declaredInputModalities: ["text", "image", "video"], declaredOutputModalities: ["text"] } };
      }
      return { cost: {}, ...(model.id === "MiniMax-M4" ? { defaultEffort: "max" } : {}) };
    }
    if (provider === "opencode-go" && model.id === "hy4-preview" && model.reasoning === true && model.api === "openai-completions"
      && (endpoint === routes["opencode-go"].baseUrl || endpoint === "https://opencode.ai/inference/go/openai/v1")) {
      return { defaultEffort: "high", displayThinkingLevels: ["high"] };
    }
    if (route === undefined || endpoint !== route.baseUrl) return undefined;
    if (isSingleEffortHy4(model)) return { defaultEffort: "high", displayThinkingLevels: ["high"] };
    if (model.id === "gpt-6-astra" && (provider === "openai" || provider === "openai-codex")) {
      return {
        ...priced(
          { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 },
          Date.UTC(2026, 8, 8),
          {
            cacheReadAvailable: true,
            cacheWriteAvailable: true,
            fastModeMultiplier: 2,
            longContext: {
              inputTokenThreshold: 272_000,
              inputMultiplier: 2,
              outputMultiplier: 1.5,
              cacheReadMultiplier: 2,
              cacheWriteMultiplier: 2
            }
          }
        ),
        supportsFastMode: true
      };
    }
    if (provider === "xai" && model.id === "grok-4.7") {
      return {
        defaultEffort: "high",
        ...priced({ input: 2, output: 6, cacheRead: 0.5, cacheWrite: 0 }, Date.UTC(2026, 8, 24), {
          cacheReadAvailable: true,
          cacheWriteAvailable: false,
          fastModeMultiplier: 2,
          longContext: {
            inputTokenThreshold: 199_999,
            fastInputTokenThreshold: 200_000,
            fastModeMultiplier: 1.5,
            inputMultiplier: 2,
            outputMultiplier: 2,
            cacheReadMultiplier: 2,
            cacheWriteMultiplier: 1
          }
        }),
        supportsFastMode: true
      };
    }
    if (provider === "deepseek" && model.id === "deepseek-v4-pro") {
      return { defaultEffort: "high", ...priced(
        { input: 1.32, output: 3.96, cacheRead: 0.044, cacheWrite: 0 },
        Date.UTC(2026, 7, 16),
        { cacheReadAvailable: true, cacheWriteAvailable: false }
      ) };
    }
    if (provider === "deepseek" && model.id === "deepseek-flash") {
      return { defaultEffort: "high", ...priced(
        { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 },
        Date.UTC(2026, 8, 11),
        { cacheReadAvailable: true, cacheWriteAvailable: false }
      ) };
    }
    if (provider === "kimi-coding" && model.id === "kimi-for-coding") return { cost: {}, defaultEffort: "max" };
    if ((provider === "minimax" || provider === "minimax-cn") && model.id === "MiniMax-M4") return { cost: {}, defaultEffort: "max" };
    if (provider === "opencode-go" && model.id === "deepseek-v4.1-flash") return { defaultEffort: "high" };
    if (provider === "openrouter" && ["deepseek/deepseek-v4-flash", "deepseek/deepseek-v4-pro"].includes(model.id)) return { defaultEffort: "high" };
    if (provider === "xai" && model.id === "grok-build-0.1") return { defaultVisible: false };
    if (provider === "moonshotai" && model.id === "kimi-k3") {
      return priced(
        { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3 },
        Date.UTC(2026, 8, 23),
        { cacheReadAvailable: true, cacheWriteAvailable: true }
      );
    }
    if (provider === "moonshotai-cn" && model.id === "kimi-k3") {
      return priced(
        { input: 20, output: 100, cacheRead: 2, cacheWrite: 20 },
        Date.UTC(2026, 8, 23),
        { cacheReadAvailable: true, cacheWriteAvailable: true },
        "CNY"
      );
    }
    if (provider === "xiaomi" || provider === "xiaomi-token-plan-cn") {
      if (model.id === "mimo-v2.5" || model.id === "mimo-v2.5-pro"
        || (provider === "xiaomi" && model.id === "mimo-v2.5-pro-ultraspeed")) {
        return { defaultVisible: false };
      }
      const cost = model.id === "mimo-v2.6-pro"
        ? { input: 3, output: 6, cacheRead: 0.025, cacheWrite: 0 }
        : model.id === "mimo-v2.6-flash"
          ? { input: 1, output: 2, cacheRead: 0.02, cacheWrite: 0 }
          : provider === "xiaomi" && model.id === "mimo-v2.6-pro-ultraspeed"
            ? { input: 30, output: 60, cacheRead: 0.25, cacheWrite: 0 }
            : undefined;
      if (cost !== undefined) {
        return priced(cost, Date.UTC(2026, 8, 22), {
          cacheReadAvailable: true,
          cacheWriteAvailable: false
        }, "CNY");
      }
    }
    return undefined;
  }

  function normalizeResponsesPayload(model: { readonly id: string; readonly api?: string } | undefined, value: unknown): unknown {
    if (!model || model.api !== "openai-responses" || !isAstra(model)
      || value === null || typeof value !== "object" || Array.isArray(value)) return value;
    const payload = { ...value } as Record<string, unknown>;
    for (const key of ["temperature", "top_p", "top_logprobs", "prompt_cache_retention"]) delete payload[key];
    if (Array.isArray(payload.include)) {
      payload.include = payload.include.filter((item) => item !== "message.output_text.logprobs");
    }
    const cacheOptions = payload.prompt_cache_options;
    payload.prompt_cache_options = {
      ttl: "30m",
      ...(cacheOptions && typeof cacheOptions === "object" && !Array.isArray(cacheOptions) ? cacheOptions : {})
    };
    const reasoning = payload.reasoning;
    if (reasoning && typeof reasoning === "object" && !Array.isArray(reasoning)) {
      const record = reasoning as Record<string, unknown>;
      if (record.effort === "none" || record.effort === "minimal") payload.reasoning = { ...record, effort: "low" };
    }
    return payload;
  }

  function prepareProviderPayload(
    model: { readonly id: string; readonly api?: string; readonly provider?: string; readonly baseUrl?: string } | undefined,
    value: unknown,
    fastMode: boolean
  ): unknown {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
    const payload = { ...value } as Record<string, unknown>;
    if (model?.provider === "xai" && exactBaseUrl(model.baseUrl) === routes.xai.baseUrl) {
      if (fastMode && model.id === "grok-4.7") payload.model = "grok-4.7-build-fast";
      delete payload.service_tier;
    } else if (fastMode) {
      payload.service_tier = "priority";
    } else {
      delete payload.service_tier;
    }
    if (isGrok47ResponsesModel(model) && Array.isArray(payload.input)) {
      payload.input = sanitizeGrokResponsesInput(payload.input);
    }
    return normalizeResponsesPayload(model, payload);
  }

  function legacyAzureResponsesProvider(provider: NativeProvider | undefined): NativeProvider | undefined {
    if (provider?.id !== "azure") return undefined;
    const models = provider.getModels()
      .filter(model => model.provider === "azure" && model.api === "azure-openai-responses")
      .map(model => ({ ...model, provider: legacyAzureResponsesId }));
    if (models.length === 0) return undefined;
    return {
      id: legacyAzureResponsesId,
      name: "Azure OpenAI",
      auth: provider.auth,
      getModels: () => models,
      stream: (model, context, options) => provider.stream(model, context, options),
      streamSimple: (model, context, options) => provider.streamSimple(model, context, options)
    };
  }

  return {
    extendProvider,
    legacyAzureResponsesId,
    legacyAzureResponsesProvider,
    referenceCatalogMetadata,
    normalizeResponsesPayload,
    prepareProviderPayload,
    sanitizeGrokImageContext
  };
}
