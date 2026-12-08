import { describe, expect, it, vi } from "vitest";
import { catalogModelReferencePricing, modelTokenPricesAt } from "@joko/core";

import { claudeModelEstimate } from "./model-estimates.js";
import { providerModel, SafeProjection } from "./projection.js";

describe("Claude model estimates", () => {
  it("recognizes uppercase Haiku with Turkish casing and excludes inherited names from the native estimate catalog", () => {
    const nativeLower = String.prototype.toLocaleLowerCase;
    const turkishDefault = vi.spyOn(String.prototype, "toLocaleLowerCase").mockImplementation(function (this: string, locales) {
      return nativeLower.call(this, locales ?? "tr");
    });
    try {
      expect("HAIKU".toLocaleLowerCase()).toBe("haıku");
      expect(claudeModelEstimate("  CLAUDE-HAIKU-5-5  ")).toMatchObject({ contextWindow: 1_000_000, defaultEffort: "medium" });
    } finally { turkishDefault.mockRestore(); }
    expect(claudeModelEstimate("constructor")).toBeUndefined();
    expect(claudeModelEstimate("__proto__")).toBeUndefined();
  });

  it("projects Opus 5.5 only when the native catalog returns its exact model", () => {
    const estimate = claudeModelEstimate(" CLAUDE-OPUS-5-5 ");
    expect(estimate).toEqual({
      contextWindow: 1_000_000,
      maximumOutputTokens: 128_000,
      supportsImages: true,
      thinkingLevels: ["low", "medium", "high", "xhigh", "max"],
      defaultEffort: "medium",
      fastModeMultiplier: 2,
      updatedAt: Date.UTC(2026, 8, 23),
      price: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 }
    });
    expect(claudeModelEstimate("claude-opus-5-5-20260922")).toBeUndefined();
  });

  it("combines fixed Opus 5.5 metadata with runtime-owned membership", () => {
    const pricing = catalogModelReferencePricing("anthropic/claude-opus-5-5");
    expect(pricing?.tariffs).toEqual(expect.arrayContaining([
      expect.objectContaining({ variant: "standard", currencyCode: "USD",
        cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5, cacheWrite1h: 8 } }),
      expect.objectContaining({ variant: "fast", currencyCode: "USD",
        cost: { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10, cacheWrite1h: 16 } })
    ]));
    expect(providerModel({
      value: "claude-opus-5-5",
      displayName: "Opus 5.5",
      description: "",
      supportsEffort: false,
      supportsFastMode: false
    }, new SafeProjection([]))).toEqual({
      providerId: "claude-code",
      modelId: "claude-opus-5-5",
      displayName: "Opus 5.5",
      api: "anthropic-messages",
      referenceApi: "anthropic-messages",
      protocolMode: "matching",
      description: "",
      declaredSupportsFastMode: false,
      contextWindow: 1_000_000,
      defaultWorkingContextTokens: 400_000,
      contextWindowSource: "estimated",
      maxOutputTokens: 128_000,
      maxOutputTokensSource: "estimated",
      supportsImages: true,
      supportsFastMode: false,
      thinkingLevels: [],
      cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
      pricing
    });
    const model = { value: "opus", resolvedModel: "claude-opus-5-5", displayName: "Opus", description: "" };
    const projection = new SafeProjection([]);
    expect(providerModel(model, projection)).toMatchObject({ modelId: "opus", contextWindow: 1_000_000,
      maxOutputTokens: 128_000, supportsImages: true, defaultEffort: "medium", supportsFastMode: true, pricing });
    expect(providerModel({ ...model, supportsEffort: true, supportedEffortLevels: ["low", "high"], supportsFastMode: true }, projection))
      .toMatchObject({ modelId: "opus", thinkingLevels: ["low", "high"], defaultEffort: "high", declaredSupportsFastMode: true, supportsFastMode: true });
  });

  it.each(["claude-fable-5", "claude-opus-5", "claude-opus-4-8"])(
    "keeps superseded native model %s available but default-hidden",
    (modelId) => expect(claudeModelEstimate(modelId)).toEqual({ defaultVisible: false })
  );

  it.each([
    { modelId: "claude-sonnet-5-5", input: 2, output: 10 },
    { modelId: "claude-haiku-5-5", input: 0.1, output: 0.5 }
  ])("attaches public pricing to runtime-discovered $modelId", ({ modelId, input, output }) => {
    const projected = providerModel({ value: modelId, displayName: modelId, description: "", supportsEffort: true }, new SafeProjection([]));
    expect(projected).toMatchObject({ modelId, contextWindow: 1_000_000, maxOutputTokens: 128_000, supportsImages: true,
      thinkingLevels: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "medium" });
    expect(modelTokenPricesAt(projected, { at: Date.UTC(2026, 10, 5) }))
      .toMatchObject({ currencyCode: "USD", cost: { input, output } });
    expect(providerModel({ value: `private/${modelId}`, displayName: modelId, description: "" }, new SafeProjection([])).pricing)
      .toBeUndefined();
  });

  it.each(["claude-opus-4-6", "claude-sonnet-4-6", "claude-opus-4-7", "claude-sonnet-5"])(
    "defaults 1M Claude model %s to 400K working context with 1M physical capacity",
    (modelId) => {
      const projected = providerModel({ value: modelId, displayName: modelId, description: "" }, new SafeProjection([]));
      expect(projected).toMatchObject({
        modelId,
        contextWindow: 1_000_000,
        defaultWorkingContextTokens: 400_000,
        maxOutputTokens: 128_000
      });
    }
  );
});
