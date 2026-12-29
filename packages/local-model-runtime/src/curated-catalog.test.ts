import { describe, expect, it } from "vitest";

import { curatedModelsForHost, modelPreflight, recommendedModelsForHost } from "./curated-catalog.js";
import { LLAMA_CPP_CATALOG, llamaCppCatalog, llamaCppRecommendation } from "./llama-cpp-catalog.js";
import { publicModelReferenceForAlias } from "./public-model-reference.js";
import { isPublicLocalModelReference } from "./local-catalog-registry.js";

const GIB = 1024 ** 3;

describe("curated local model catalog", () => {
  it.each([
    ["claude-opus-5-6", "anthropic/claude-opus-5-6"],
    ["claude-sonnet-5-6", "anthropic/claude-sonnet-5-6"],
    ["kimi-k3.2-flash", "moonshotai/kimi-k3.2-flash"],
    ["k3.2-flash", "moonshotai/kimi-k3.2-flash"],
    ["mimo-v2.5-tts", "xiaomi/mimo-v2.5-tts"],
    ["mimo-v2.5-tts-voiceclone", "xiaomi/mimo-v2.5-tts-voiceclone"],
    ["mimo-v2.5-tts-voicedesign", "xiaomi/mimo-v2.5-tts-voicedesign"],
    ["gpt-6.2-cyber", "openai/gpt-6.2-cyber"],
    ["gpt-6.3-astra", "openai/gpt-6.3-astra"],
    ["MiniMax-M4-Highspeed", "minimax/minimax-m4-highspeed"],
    ["claude-mythos-5-2", "anthropic/claude-mythos-5-2"],
    ["qwen4-35b-a3b", "qwen/qwen4-35b-a3b"],
    ["muse-ember-1.1", "meta/muse-ember-1.1"]
  ])("recognizes %s in display and local catalog settings without accepting a private namespace", (alias, ref) => {
    expect(isPublicLocalModelReference(ref)).toBe(true);
    expect(isPublicLocalModelReference(alias)).toBe(false);
    expect(publicModelReferenceForAlias(ref)).toBe(ref);
    expect(publicModelReferenceForAlias(alias)).toBe(ref);
    expect(publicModelReferenceForAlias("private/" + alias)).toBeUndefined();
  });

  it("accepts the Hy4.1 Flash base reference without assigning a short name it does not advertise", () => {
    const ref = "tencent/hy4.1-flash";
    expect(isPublicLocalModelReference(ref)).toBe(true);
    expect(publicModelReferenceForAlias(ref)).toBe(ref);
    expect(publicModelReferenceForAlias("hy4.1-flash")).toBeUndefined();
  });

  it("uses the public base name before an explicit local name and preserves both native package catalogs", () => {
    const host = { platform: "linux" as const, arch: "x64" as const, totalMemoryBytes: 32 * GIB };
    const settings = { baseNames: { "qwen/qwen3.5-4b": "Public four" } };
    const ollama = (value?: Parameters<typeof curatedModelsForHost>[1]) => curatedModelsForHost(host, value).find(row => row.id === "qwen35-4b");
    const gguf = (value?: Parameters<typeof llamaCppCatalog>[0]) => llamaCppCatalog(value).find(row => row.id === "qwen35-4b");
    expect(ollama(settings)).toEqual({ ...ollama(), displayName: "Public four" });
    expect(gguf(settings)).toEqual({ ...gguf(), name: "Public four" });
    const edited = { ...settings, patches: { "qwen35-4b": { name: "Local four" } } };
    expect(ollama(edited)?.displayName).toBe("Local four"); expect(gguf(edited)?.name).toBe("Local four");
    const invalid = { baseNames: { "qwen/qwen3.5-4b": "a".repeat(81) }, removedIds: ["qwen35-9b"] };
    expect(curatedModelsForHost(host, invalid)).toEqual(curatedModelsForHost(host));
    expect(llamaCppCatalog(invalid)).toEqual(llamaCppCatalog());
  });
  it("uses explicit names, removals and the first two fitting featured models across both local runtimes", () => {
    const host = { platform: "linux" as const, arch: "x64" as const, totalMemoryBytes: 64 * GIB };
    const settings = { featuredIds: ["qwen38-flash-next", "qwen35-4b", "qwen35-9b", "gemma4-12b"], removedIds: ["qwen38-27b"],
      patches: { "qwen35-4b": { name: "Home model", aliases: ["home"], descriptions: { en: "Selected for this machine." } } } };
    const ollama = curatedModelsForHost(host, settings), gguf = llamaCppCatalog(settings);
    expect(curatedModelsForHost(host).find(row => row.id === "qwen35-4b")?.descriptions?.["zh-CN"])
      .toBe(LLAMA_CPP_CATALOG.find(row => row.id === "qwen35-4b")!.descriptions!["zh-CN"]);
    expect(ollama.find(row => row.id === "qwen35-4b")).toMatchObject({ displayName: "Home model", libraryName: "qwen3.5:4b-q4_K_M", aliases: ["home"] });
    expect(gguf.find(row => row.id === "qwen35-4b")).toMatchObject({ name: "Home model", aliases: ["home"], descriptions: { en: "Selected for this machine." },
      variants: LLAMA_CPP_CATALOG.find(row => row.id === "qwen35-4b")!.variants });
    expect([ollama, gguf].every(rows => !rows.some(row => row.id === "qwen38-27b"))).toBe(true);
    expect(recommendedModelsForHost(host, settings).map(row => row.id)).toEqual(["qwen35-4b", "qwen35-9b"]);
    expect(llamaCppRecommendation(host.platform, host.arch, host.totalMemoryBytes, undefined, settings).featuredIds).toEqual(["qwen35-4b", "qwen35-9b"]);
    expect(recommendedModelsForHost(host, { featuredIds: [] })).toEqual([]);
    expect(llamaCppRecommendation(host.platform, host.arch, host.totalMemoryBytes, undefined, { featuredIds: [] }).featuredIds).toEqual([]);
    expect(recommendedModelsForHost(host, { featuredIds: ["unknown"] })).toEqual(recommendedModelsForHost(host));
  });

  it("selects Apple packages and prioritizes recommendations that fit memory", () => {
    const host = { platform: "darwin" as const, arch: "arm64" as const, totalMemoryBytes: 64 * GIB };
    const catalog = curatedModelsForHost(host);
    expect(catalog.find((model) => model.id === "qwen38-27b")?.libraryName).toBe("qwen3.8:27b-mxfp8");
    expect(recommendedModelsForHost(host).map((model) => model.id)).toEqual(["qwen38-27b"]);
  });

  it("uses the smaller Apple package below the 64 GB threshold", () => {
    const catalog = curatedModelsForHost({ platform: "darwin", arch: "arm64", totalMemoryBytes: 32 * GIB });
    expect(catalog.find((model) => model.id === "qwen38-27b")).toMatchObject({
      libraryName: "qwen3.8:27b-mlx",
      minimumMemoryGb: 32,
      appleSiliconOnly: true
    });
  });

  it("keeps constrained models visible while disk preflight blocks unsafe pulls", () => {
    const host = { platform: "linux" as const, arch: "x64" as const, totalMemoryBytes: 8 * GIB };
    const catalog = curatedModelsForHost(host);
    const model = catalog.find((item) => item.id === "qwen35-9b")!;
    expect(catalog).toContain(model);
    expect(modelPreflight({ model, ...host, freeDiskBytes: 1 * GIB })).toMatchObject({
      allowed: false,
      memory: "constrained",
      disk: "insufficient",
      publicErrorCode: "DISK_SPACE_LOW"
    });
  });

  it("offers the high-memory recommendation in catalog order and retains exact platform downloads", () => {
    const host = { platform: "darwin" as const, arch: "arm64" as const, totalMemoryBytes: 192 * GIB };
    expect(recommendedModelsForHost(host).map(model => model.id)).toEqual(["qwen38-flash-next", "qwen38-27b"]);
    const generic = curatedModelsForHost({ ...host, platform: "win32", arch: "x64" });
    expect(generic.find(model => model.id === "qwen35-4b")).toMatchObject({
      libraryName: "qwen3.5:4b-q4_K_M", sizeBytes: 3_389_983_260, minimumMemoryGb: 8, appleSiliconOnly: false
    });
    expect(generic.find(model => model.id === "laguna-s21-118b")).toMatchObject({
      libraryName: "laguna-s-2.1:q4_K_M", sizeBytes: 96_031_832_391, minimumMemoryGb: 192
    });
    expect(generic.some(model => model.id === "gpt-oss-20b")).toBe(false);
  });
});
