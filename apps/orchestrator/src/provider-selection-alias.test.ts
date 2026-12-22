import { describe, expect, it } from "vitest";
import type { PiManagedModel, PiSupportedApi } from "@joko/adapter-pi";
import type { ManagedProviderEntry } from "./credential-manager.js";
import { flashChoice, flashSelection } from "./provider-selection-alias.js";

const old = "deepseek-v4-flash";
const origin = "https://api.deepseek.com";
const current: PiManagedModel = { id: flashChoice, discoveredMetadata: {
  contextWindow: 1_048_576, maxOutputTokens: 384_000, supportsImages: false
}, metadataOverrides: [] };
const previous: PiManagedModel = { id: old, discoveredMetadata: {
  contextWindow: 1_000_000, maxOutputTokens: 393_216, tokenQuote: {
    baseUrl: origin, prices: { input: 0.14, output: 0.28, cacheRead: 0.0028 }
  }
}, metadataOverrides: [] };

function runtime(models: readonly PiManagedModel[], adapter = "pi", api: PiSupportedApi = "openai-completions",
  baseUrl = origin, id = "connection") {
  const entry: ManagedProviderEntry = {
    backendId: adapter, enabled: true, credentialOrigin: origin, displayName: "Connection",
    kind: "custom_endpoint", credentialBindings: {}, supportsLogin: false, supportsLogout: true,
    supportsRefresh: false, version: 1n, updatedAt: 1, provider: { id, api, baseUrl, models }
  };
  return { entry, adapter };
}

describe("verified model selections", () => {
  it.each(["openai-completions", "openai-responses", "anthropic-messages"] as const)("projects both real %s members without changing the saved catalog", api => {
    const base = api === "anthropic-messages" ? origin + "/anthropic/" : origin + "/";
    const config = runtime([previous, current], "pi", api, base);
    const before = structuredClone(config);
    const result = flashSelection([config]);
    expect(result?.key).toBe(flashChoice);
    const members = result?.byBackend.get("pi");
    expect(members?.get(old)).toMatchObject({ id: old, maxTokens: 393_216, contextWindow: 1_000_000, input: ["text", "image"] });
    expect(members?.get(old)?.discoveredMetadata?.tokenQuote).toBeUndefined();
    expect(members?.get(flashChoice)).toMatchObject({ id: flashChoice, contextWindow: 1_048_576, maxTokens: 393_216 });
    expect(config).toEqual(before);
  });

  it("allows different Backend capabilities without inventing a missing route or joining providers", () => {
    const one = runtime([current]);
    const two = runtime([{ ...previous, discoveredMetadata: { contextWindow: 512_000 } }], "codex", "openai-responses");
    expect(flashSelection([one])).toBeUndefined();
    const result = flashSelection([two, one]);
    expect(result?.key).toBe(flashChoice);
    expect(result?.byBackend.get("pi")?.has(old)).toBe(false);
    expect(result?.byBackend.get("codex")?.has(flashChoice)).toBe(false);
    expect(flashSelection([one, runtime([previous], "codex", "openai-responses", origin, "other")])).toBeUndefined();
    expect(flashSelection([one, one, two])).toBeUndefined();
    expect(flashSelection([runtime([current, previous, current])])).toBeUndefined();
  });

  it("never promotes a proxy, unverified path, disabled route or explicit metadata", () => {
    for (const address of ["https://other.invalid", origin + "/v1", origin + "?a=1", origin + "#x",
      origin.replace("https:", "http:"), origin.replace("//", "//name@"), origin + "/anthropic"]) {
      expect(flashSelection([runtime([current, previous], "pi", "openai-completions", address)])).toBeUndefined();
    }
    const original = runtime([current, previous]);
    for (const overrides of [{ requestPath: "/chat/completions" }, { enabled: false }, { kind: "managed" as const },
      { credentialOrigin: "https://example.com" }]) {
      expect(flashSelection([{ ...original, entry: { ...original.entry, ...overrides } }])).toBeUndefined();
    }
    for (const row of [{ id: old, name: "Custom" }, { ...previous, metadataOverrides: ["contextWindow"] },
      { ...previous, api: "anthropic-messages" }, { ...previous, samplingParams: { temperature: 0.5 } },
      { ...previous, cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } }] satisfies PiManagedModel[]) {
      expect(flashSelection([runtime([current, row])])).toBeUndefined();
    }
  });

  it("separates changed prices, output limits, tools and real context differences", () => {
    for (const change of [{ maxOutputTokens: 12_345 }, { supportsTools: false }, { contextWindow: 512_000 },
      { tokenQuote: { baseUrl: origin, prices: { input: 0.01, output: 0.02 } } }]) {
      const row = { ...previous, discoveredMetadata: { ...previous.discoveredMetadata, ...change } };
      expect(flashSelection([runtime([current, row])])?.key).toBeUndefined();
    }
  });
});
