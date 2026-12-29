import { capabilityNames, publicModelNativeApi, publicModelRecommendedBackend, publicProviderModel, providerInterfaceProfiles } from "@joko/contracts";
import { expect, it } from "vitest";
import type { BackendView, ProviderModelConfigurationView } from "./model.js";
import { detectedProviderPreset, officialProviderMatches } from "./provider-presets.js";
import { emptyProviderRuntime } from "./provider-runtime-draft.js";
import { applyFreshProviderPresetDefaults, discoveredProviderModelInterface, providerModelInterfaceOptions, providerPresetMatches, providerPresetName, providerPresetRuntime, providerPresets, updateProviderPresetEndpoint } from "./provider-presets.js";

const base: Omit<BackendView, "id" | "name"> = {
  version: "1", health: "healthy", capabilities: new Map([[capabilityNames.providerManagedCatalog, { name: capabilityNames.providerManagedCatalog, supported: true, options: [] }]])
};
const claude: BackendView = { ...base, id: "claude-code", name: "Claude Code", providerRuntimeSupport: {
  protocols: ["anthropic", "openaiResponses", "openaiCompletions"], fields: ["modelEndpoint", "modelLimits", "modelInputModalities", "modelThinkingLevels"]
} };
const pi: BackendView = { ...base, id: "pi", name: "Pi", providerRuntimeSupport: {
  protocols: ["anthropic", "openaiResponses", "openaiCompletions", "google"], fields: ["modelEndpoint", "modelCompatibility", "modelLimits", "modelInputModalities", "modelThinkingLevels"]
} };
const codex: BackendView = { ...base, id: "codex", name: "Codex", providerRuntimeSupport: {
  protocols: ["openaiResponses", "openaiCompletions"], fields: ["modelEndpoint", "modelInputModalities"]
} };

it("recognizes complete official preset addresses and conflicting plans without inferring an identity from a host or port", () => {
  const deepseek = providerPresets.find(item => item.id === "deepseek")!;
  expect(officialProviderMatches("https://API.DEEPSEEK.COM:443///", [deepseek, { ...deepseek, id: "another" }]).map(p => p.id))
    .toEqual(["deepseek", "another"]);
  for (const address of ["https://api.deepseek.com.evil.test", "https://api.deepseek.com/unknown", "https://api.deepseek.com/?token=x",
    "https://user@api.deepseek.com", "https://gateway.test/team/v1", "http://127.0.0.1:1234/v1"]) expect(officialProviderMatches(address)).toEqual([]);
  for (const preset of providerPresets) for (const runtime of Object.values(preset.runtimes)) {
    if (!runtime.baseUrl.startsWith("https://") || runtime.baseUrl.includes("{") || runtime.baseUrl.includes("?")) continue;
    expect(officialProviderMatches(runtime.baseUrl).map(p => p.id), runtime.baseUrl).toContain(preset.id);
  }
  for (const [endpoint, id] of [
    ["https://api.together.xyz/v1", "together"],
    ["https://acme.openai.azure.com/openai/v1", "azure-openai-responses"],
    ["https://gateway.ai.cloudflare.com/v1/account/team/compat", "cloudflare-ai-gateway"]
  ] as const) {
    const matches = officialProviderMatches(endpoint);
    expect(matches.map(item => item.id)).toEqual([id]);
    const bound = detectedProviderPreset(matches[0]!, codex, { ...emptyProviderRuntime(codex), endpoint })!;
    expect(providerPresetRuntime(bound, codex)?.endpoint).toBe(endpoint);
    expect(Object.keys(bound.runtimes)).toEqual(["codex"]);
  }
  expect(officialProviderMatches("https://acme.openai.azure.com:8443/openai/v1")).toEqual([]);
  for (const id of ["lmstudio", "litellm", "llamacpp", "vllm", "sub2api"]) {
    const item = providerPresets.find(p => p.id === id)!;
    const endpoint = "https://gateway.test/team/v1";
    const bound = detectedProviderPreset(item, codex, { ...emptyProviderRuntime(codex), endpoint })!;
    expect(providerPresetRuntime(bound, codex)).toMatchObject({ endpoint, keyless: false, catalogPresetId: id });
  }
});

it("keeps Ainestra Cloud and Open Design discovery on the declared runtime and never invents chat seeds", () => {
  for (const [id, root, protocols] of [
    ["ainestra-cloud", "https://api.ainestracloud.com", ["openaiResponses", "openaiResponses", "openaiCompletions"]],
    ["open-design", "https://amr-link.open-design.ai", ["anthropic", "openaiCompletions", "openaiCompletions"]]
  ] as const) {
    const preset = providerPresets.find(item => item.id === id)!;
    for (const [index, backend] of [claude, codex, pi].entries()) {
      const support = backend.providerRuntimeSupport!;
      const runtime = providerPresetRuntime(preset, { ...backend, providerRuntimeSupport: { ...support, fields: [...support.fields, "modelsEndpoint"] } });
      expect(runtime).toMatchObject({ catalogPresetId: id, compatibility: protocols[index], keyless: false, models: [],
        endpoint: protocols[index] === "anthropic" ? root : root + "/v1", modelsEndpoint: root + "/v1/models" });
      expect(providerPresetRuntime(preset, { ...backend, providerRuntimeSupport: { ...support,
        protocols: support.protocols.filter(protocol => protocol !== protocols[index]) } })).toBeUndefined();
    }
  }
});

it("offers Command Code through the selected Backend's native protocol with its shared model directory", () => {
  const preset = providerPresets.find(item => item.id === "command-code")!;
  for (const [backend, expected] of [[claude, "anthropic"], [codex, "openaiResponses"], [pi, "openaiCompletions"]] as const) {
    const runtime = providerPresetRuntime(preset, { ...backend, providerRuntimeSupport: { ...backend.providerRuntimeSupport!,
      fields: [...backend.providerRuntimeSupport!.fields, "modelsEndpoint"] } });
    expect(runtime).toMatchObject({ compatibility: expected, models: [], modelsEndpoint: "https://api.commandcode.ai/provider/v1/models" });
  }
});

it.each(["aliyun-bailian-token-plan-cn", "aliyun-bailian-token-plan-team-cn"])(
  "routes only the Claude Code DeepSeek V4.1 Flash model through the %s Chat Completions interface", id => {
    const preset = providerPresets.find(item => item.id === id)!;
    const origin = "https://token-plan.cn-beijing.maas.aliyuncs.com";
    const modelId = "deepseek-v4.1-flash";
    const runtime = providerPresetRuntime(preset, claude)!;
    expect(runtime).toMatchObject({ catalogPresetId: id, endpoint: origin + "/apps/anthropic", compatibility: "anthropic" });
    expect(runtime.models.filter(item => item.modelId === modelId)).toEqual([expect.objectContaining({
      endpoint: origin + "/compatible-mode/v1", compatibility: "openaiCompletions", contextWindowTokens: 1_000_000,
      inputModalities: ["text", "image"], reasoning: true, defaultEffort: "high",
      thinkingLevels: [...["low", "high", "max"].map(effortId => ({ effortId, nativeLevel: effortId })), { effortId: "medium" }]
    })]);
    const priorPreset = { ...preset, models: preset.models.map(model => {
      if (model.id !== modelId) return model;
      const { disabledReasoningEfforts, ...previous } = model.engineOverrides!["claude-code"]!;
      expect(disabledReasoningEfforts).toEqual(["medium"]);
      return { ...model, engineOverrides: { ...model.engineOverrides, "claude-code": previous } };
    }) };
    const prior = providerPresetRuntime(priorPreset, claude)!;
    expect(runtime).toEqual({ ...prior, models: prior.models.map(model => model.modelId !== modelId ? model
      : { ...model, thinkingLevels: [...model.thinkingLevels, { effortId: "medium" }] }) });
    expect(discoveredProviderModelInterface(modelId, claude, runtime.endpoint, id)).toMatchObject({
      api: "openai-completions", baseUrl: origin + "/compatible-mode/v1"
    });
    expect(runtime.models.find(item => item.modelId === "qwen3.8-max")).toMatchObject({ endpoint: undefined, compatibility: undefined });
    for (const backend of [codex, pi]) {
      expect(providerPresetRuntime(preset, backend)).toEqual(providerPresetRuntime(priorPreset, backend));
      const peer = providerPresetRuntime(preset, backend)!.models.find(item => item.modelId === modelId)!;
      expect(peer.inputModalities).toEqual(backend === codex ? ["text"] : ["text", "image"]);
      expect(peer.defaultEffort).toBe(backend === pi ? "high" : undefined);
      expect(peer.thinkingLevels.filter(level => level.nativeLevel).map(level => level.effortId))
        .toEqual(backend === pi ? ["low", "high", "max"] : []);
      expect(peer.endpoint).not.toBe(origin + "/apps/anthropic");
    }

    const limited = providerPresetRuntime(preset, { ...claude, providerRuntimeSupport: {
      protocols: ["anthropic"], fields: ["modelThinkingLevels"]
    } })!;
    expect(limited.models.find(item => item.modelId === modelId)).toMatchObject({
      endpoint: undefined, compatibility: undefined, thinkingLevels: [], defaultEffort: undefined
    });
    const changed = updateProviderPresetEndpoint(preset, runtime, claude, "https://replacement.example.test/v1");
    expect(changed.models.find(item => item.modelId === modelId)).toMatchObject({ endpoint: undefined, compatibility: undefined });
    expect(discoveredProviderModelInterface(modelId, claude, changed.endpoint, id)).toBeUndefined();
  }
);

it("offers the LongCat 2.5 image model and keeps 2.0 hidden by default on the original LongCat interfaces", () => {
  const preset = providerPresets.find(item => item.id === "longcat")!;
  for (const [backend, compatibility, endpoint] of [
    [claude, "anthropic", "https://api.longcat.chat/anthropic"],
    [codex, "openaiResponses", "https://api.longcat.chat/openai/v1"],
    [pi, "openaiCompletions", "https://api.longcat.chat/openai/v1"]
  ] as const) {
    const runtime = providerPresetRuntime(preset, backend)!;
    expect(runtime).toMatchObject({ catalogPresetId: "longcat", compatibility, endpoint });
    const contextWindowTokens = backend.providerRuntimeSupport!.fields.includes("modelLimits") ? 1_000_000 : 0;
    expect(runtime.models).toMatchObject([
      { modelId: "LongCat-2.5", name: "LongCat 2.5", contextWindowTokens, inputModalities: ["text", "image"] },
      { modelId: "LongCat-2.0", name: "LongCat 2.0", contextWindowTokens, inputModalities: ["text"], defaultVisible: false }
    ]);
    expect(runtime.models[0]!.defaultVisible).not.toBe(false);
    expect(runtime.models.every(model => model.compatibility === undefined && model.endpoint === undefined)).toBe(true);
  }
});

it("offers the optional Ark models on Agent Plan only, using the existing Backend routes", () => {
  const agent = providerPresets.find(item => item.id === "volcengine-agent-plan")!;
  const coding = providerPresets.find(item => item.id === "volcengine-coding-plan")!;
  const imageModels = [
    "doubao-seed-2.0-mini", "doubao-seed-2.1-lite", "glm-5.3-flash", "doubao-seed-2.1-pro", "doubao-seed-evolving",
    "glm-5.4", "kimi-k2.8-preview", "kimi-k3.1-pro", "deepseek-v4.1-flash", "minimax-m4", "deepseek-v4.1-flash-economy"
  ];
  const textModels = ["deepseek-v4-flash", "glm-5.3", "deepseek-v4-pro"];
  for (const [backend, protocol] of [[claude, "anthropic"], [codex, "openaiResponses"], [pi, "openaiCompletions"]] as const) {
    const runtime = providerPresetRuntime(agent, backend)!;
    expect(runtime.endpoint).toBe("https://ark.cn-beijing.volces.com/api/plan" + (backend === claude ? "" : "/v3"));
    expect(runtime.models.filter(model => model.defaultVisible !== false).map(model => model.modelId)).toEqual(["ark-code-latest"]);
    expect(runtime.models.filter(model => model.defaultVisible === false).map(model => model.modelId).sort())
      .toEqual([...imageModels, ...textModels].sort());
    for (const model of runtime.models) {
      expect(model.compatibility ?? runtime.compatibility).toBe(protocol);
      expect(model.endpoint).toBeUndefined();
      if (model.modelId === "ark-code-latest") continue;
      expect(model.inputModalities).toEqual(imageModels.includes(model.modelId) ? ["text", "image"] : ["text"]);
      const limit = model.modelId === "doubao-seed-2.0-mini" ? 262_144 : model.modelId === "minimax-m4" ? 1_049_000 : 1_048_576;
      if (model.modelId === "minimax-m4" && backend !== codex) expect(model.maximumOutputTokens).toBe(256_000);
      expect(model.contextWindowTokens).toBe(backend.providerRuntimeSupport!.fields.includes("modelLimits") ? limit : 0);
    }
    expect(providerPresetRuntime(coding, backend)!.models.map(model => model.modelId)).toEqual(["ark-code-latest"]);
  }
});

it("offers two optional iFLYTEK models only on Backends with the MaaS Chat protocol", () => {
  const preset = providerPresets.find(item => item.id === "iflytek-maas")!;
  for (const backend of [pi, codex, claude]) {
    const runtime = providerPresetRuntime(preset, backend)!;
    const contextWindowTokens = backend.providerRuntimeSupport!.fields.includes("modelLimits") ? 262_144 : 0;
    expect(runtime).toMatchObject({
      endpoint: "https://maas-api.cn-huabei-1.xf-yun.com/v2", compatibility: "openaiCompletions",
      models: [
        { modelId: "spark-x2.6" },
        { modelId: "spark-x2.6-preview", name: "Spark X2.6 Preview", defaultVisible: false, contextWindowTokens },
        { modelId: "xop3qwencodernext", name: "Qwen3-Coder-Next-FP8", defaultVisible: false, contextWindowTokens }
      ]
    });
    expect(runtime.models[0]!.defaultVisible).not.toBe(false);
    expect(runtime.models.every(model => model.compatibility === undefined && model.endpoint === undefined)).toBe(true);
  }
  expect(providerPresetRuntime(preset, { ...claude, providerRuntimeSupport: { protocols: ["anthropic"], fields: [] } })).toBeUndefined();
});

it("offers Tencent Cloud TokenHub only on its declared Chat runtimes and keeps the Pi effort map", () => {
  const preset = providerPresets.find(item => item.id === "tencent-tokenhub")!;
  expect(preset).toBeDefined();
  expect(providerPresetName(preset, "zh-CN")).toBe("腾讯云 TokenHub");
  expect(providerPresetName(preset, "en")).toBe("Tencent Cloud TokenHub");
  expect(providerPresetRuntime(preset, claude)).toBeUndefined();
  expect(providerPresetRuntime(preset, { ...pi, providerRuntimeSupport: { protocols: ["anthropic"], fields: [] } })).toBeUndefined();
  for (const backend of [pi, codex]) {
    const runtime = providerPresetRuntime(preset, { ...backend, providerRuntimeSupport: { ...backend.providerRuntimeSupport!,
      fields: [...backend.providerRuntimeSupport!.fields, "modelsEndpoint", "modelLimits"] } })!;
    expect(runtime).toMatchObject({ compatibility: "openaiCompletions", endpoint: "https://tokenhub.tencentmaas.com/v1",
      keyless: false, modelsEndpoint: "https://tokenhub.tencentmaas.com/v1/models" });
    expect(runtime.models.map(row => [row.modelId, row.maximumOutputTokens])).toEqual([["hy4-flash", 64_000], ["deepseek-v4.1-flash", 348_000]]);
    for (const row of runtime.models) {
      expect(row).toMatchObject({ contextWindowTokens: 1_024_000, inputModalities: ["text"], mode: "chat" });
      expect(row.defaultEffort).toBe(backend === pi ? "medium" : undefined);
      if (backend === pi) expect(row.thinkingLevels.flatMap(level => level.nativeLevel ?? [])).toEqual(["low", "medium", "high"]);
    }
  }
});

it("keeps Tencent Code Latest visible and GLM-5 optional on every Tencent Cloud Coding Plan runtime", () => {
  const preset = providerPresets.find(item => item.id === "tencentcloud-coding-plan")!;
  for (const backend of [claude, codex, pi]) {
    const runtime = providerPresetRuntime(preset, backend)!;
    expect(runtime.models.map(model => model.modelId)).toEqual(["tc-code-latest", "glm-5"]);
    expect(runtime.models.filter(model => model.defaultVisible !== false).map(model => model.modelId)).toEqual(["tc-code-latest"]);
  }
});

it("recommends high only on the native Pi Hugging Face Hy4 preview seed and keeps off mapped to none", () => {
  const preset = providerPresets.find(item => item.id === "huggingface")!;
  const endpoint = "https://router.huggingface.co/v1", modelId = "tencent/Hy4-preview";
  const runtime = providerPresetRuntime(preset, pi)!;
  expect(runtime).toMatchObject({ endpoint, compatibility: "openaiCompletions" });
  expect(runtime.models.filter(row => row.modelId === modelId)).toMatchObject([{
    defaultVisible: false, defaultEffort: "high", reasoning: true, inputModalities: ["text"],
    contextWindowTokens: 1_000_000, maximumOutputTokens: 64_000
  }]);
  expect(runtime.models.find(row => row.modelId === modelId)!.thinkingLevels).toEqual([
    { effortId: "off", nativeLevel: "none" }, { effortId: "minimal" }, { effortId: "low" }, { effortId: "medium" },
    { effortId: "high", nativeLevel: "high" }, { effortId: "xhigh" }, { effortId: "max" }
  ]);
  expect(runtime.models.find(row => row.modelId === "tencent/Hy3")!.defaultEffort).toBeUndefined();
  for (const backend of [claude, { ...codex, providerRuntimeSupport: pi.providerRuntimeSupport! },
    { ...pi, providerRuntimeSupport: { ...pi.providerRuntimeSupport!, fields: [] } }]) {
    expect(providerPresetRuntime(preset, backend)!.models.find(row => row.modelId === modelId)!.defaultEffort).toBeUndefined();
  }
  for (const spec of [{ wireProtocol: "openai-responses", baseUrl: endpoint },
    { wireProtocol: "openai-completions", baseUrl: endpoint + "/other" }]) {
    const retargeted = providerPresetRuntime({ ...preset, runtimes: { pi: spec } }, pi)!;
    expect(retargeted.models.find(row => row.modelId === modelId)!.defaultEffort).toBeUndefined();
  }
});

it("applies Hugging Face Hy4 only at save and never promotes copied, edited or retargeted rows", () => {
  const preset = providerPresets.find(item => item.id === "huggingface")!;
  const fresh = new WeakSet<ProviderModelConfigurationView>();
  const draft = providerPresetRuntime(preset, pi, fresh)!;
  const seed = draft.models.find(row => row.modelId === "tencent/Hy4-preview")!;
  const save = (runtime: typeof draft) => applyFreshProviderPresetDefaults(runtime, fresh).models.find(row => row.modelId === seed.modelId)!;
  expect(save(draft).defaultEffort).toBe("high");
  expect(seed.defaultEffort).toBeUndefined();
  for (const endpoint of [draft.endpoint + "/proxy", "https://relay.example.test/v1"]) {
    expect(save(updateProviderPresetEndpoint(preset, draft, pi, endpoint, fresh)).defaultEffort).toBeUndefined();
  }
  expect(save({ ...draft, requestPath: "/other" }).defaultEffort).toBeUndefined();
  expect(save({ ...draft, compatibility: "openaiResponses" }).defaultEffort).toBeUndefined();
  expect(save({ ...draft, backendId: "claude-code" }).defaultEffort).toBeUndefined();
  for (const row of [{ ...seed }, { ...seed, defaultEffort: "off" }, { ...seed, thinkingLevels: [] },
    { ...seed, endpoint: draft.endpoint + "/other" }, { ...seed, compatibility: "openaiResponses" as const }]) {
    expect(save({ ...draft, models: [row] })).toBe(row);
  }
});

it("configures the Hy4 native off mapping and high reasoning default on both Pi gateways", () => {
  for (const providerId of ["openrouter", "vercel-ai-gateway"]) {
    const runtime = providerPresetRuntime(providerPresets.find(item => item.id === providerId)!, pi)!;
    for (const id of ["tencent/hy4", "tencent/hy4-preview"]) {
      const model = runtime.models.find(item => item.modelId === id)!;
      expect(model.defaultEffort).toBe("high");
      expect(model.thinkingLevels.filter(item => item.nativeLevel !== undefined)).toEqual([
        { effortId: "off", nativeLevel: providerId === "openrouter" ? "none" : "off" }, { effortId: "high", nativeLevel: "high" }
      ]);
    }
  }
});

it("retires the Go Hy4 preview from fresh configurations without changing a manually saved route", () => {
  const preset = providerPresets.find(item => item.id === "opencode-go")!;
  for (const backend of [claude, pi, codex]) {
    const fresh = new WeakSet<ProviderModelConfigurationView>();
    const draft = providerPresetRuntime(preset, backend, fresh)!;
    expect(draft.models.some(model => model.modelId === "hy4-preview")).toBe(false);
    const edited = { ...draft.models[0]!, modelId: "hy4-preview", name: "Original user label",
      compatibility: "openaiCompletions" as const, endpoint: "https://opencode.ai/zen/go/v1", defaultEffort: "high" };
    expect(applyFreshProviderPresetDefaults({ ...draft, models: [edited] }, fresh).models[0]).toBe(edited);
    for (const other of ["https://opencode.ai/zen/v1", "https://relay.example.test/v1"]) {
      const moved = updateProviderPresetEndpoint(preset, draft, backend, other, fresh);
      expect(moved.models.some(row => row.modelId === "muse-ember-1.1-free")).toBe(false);
      expect(updateProviderPresetEndpoint(preset, { ...draft, models: [edited] }, backend, other, fresh).models[0]?.name).toBe(edited.name);
    }
  }
});

it("keeps the original suggested model first when expanding static preset rows", () => {
  for (const [id, first] of [["deepseek", "deepseek-v4-pro"], ["zhipu-glm-cn", "glm-5.3"],
    ["zhipu-glm-global", "glm-5.3"], ["openhubs", "kimi-k3.1-pro"]]) {
    const preset = providerPresets.find(item => item.id === id)!;
    expect(preset.models[0]?.id).toBe(first);
    for (const backend of [claude, codex, pi]) {
      const runtime = providerPresetRuntime(preset, backend);
      if (runtime) expect(runtime.models[0]?.modelId).toBe(first);
    }
  }
});

it("keeps optional Bailian vision models on their own plan and supplies the declared Pi defaults", () => {
  for (const backend of [claude, pi, codex]) {
    for (const plan of ["aliyun-bailian-token-plan-cn", "aliyun-bailian-token-plan-team-cn"]) {
      const runtime = providerPresetRuntime(providerPresets.find(item => item.id === plan)!, backend)!;
      const glm = runtime.models.find(item => item.modelId === "glm-5.4");
      expect(glm).toMatchObject({ defaultVisible: false, inputModalities: ["text", "image"] });
      const kimi = runtime.models.find(item => item.modelId === "kimi-k3.1-pro");
      if (plan.endsWith("team-cn")) expect(kimi).toMatchObject({ defaultVisible: false, inputModalities: ["text", "image"] });
      else expect(kimi).toBeUndefined();
    }
  }
  for (const id of ["agnes", "minimax-cn", "minimax-global"]) {
    const runtime = providerPresetRuntime(providerPresets.find(item => item.id === id)!, pi)!;
    const updated = runtime.models.filter(model => id === "agnes" ? model.modelId.startsWith("agnes-") : model.modelId === "MiniMax-M3.1-Flash");
    expect(updated).toHaveLength(id === "agnes" ? 4 : 1);
    for (const model of updated) expect(model.defaultEffort).toBe("high");
  }
});

it("offers Step plans, regional M4 limits and the OpenRouter visual model on their declared Backends", () => {
  const runtime = (id: string, backend = pi) => providerPresetRuntime(providerPresets.find(item => item.id === id)!, backend);
  for (const [id, endpoint] of [["stepfun", "https://api.stepfun.com"], ["stepfun-plan-cn", "https://api.stepfun.com/step_plan"]] as const) {
    expect(runtime(id, pi)).toMatchObject({ endpoint, compatibility: "anthropic",
      models: [expect.objectContaining({ modelId: "step-5", contextWindowTokens: 1_000_000, maximumOutputTokens: 64_000 })] });
    expect(runtime(id, claude)?.endpoint).toBe(endpoint);
    expect(runtime(id, codex)).toBeUndefined();
  }
  const model = (id: string, modelId: string, backend = pi) => runtime(id, backend)?.models.find(row => row.modelId === modelId);
  expect(model("minimax-cn", "MiniMax-M4")).toMatchObject({ defaultEffort: "max", maximumOutputTokens: 262_144, inputModalities: ["text", "image"] });
  expect(model("minimax-global", "MiniMax-M4")?.maximumOutputTokens).not.toBe(262_144);
  expect(model("minimax-cn", "MiniMax-M4", claude)?.maximumOutputTokens).not.toBe(262_144);
  expect(model("openrouter", "z-ai/glm-5.4")).toMatchObject({ contextWindowTokens: 1_048_576, maximumOutputTokens: 131_072, inputModalities: ["text", "image"] });
  expect(model("openrouter", "z-ai/glm-5.4", codex)).toBeUndefined();
});

it("offers published API-key directories with the selected protocol, explicit exclusions and native Pi values", () => {
  const runtime = (id: string, backend = pi) => providerPresetRuntime(providerPresets.find(item => item.id === id)!, backend);
  expect(runtime("meta")).toMatchObject({ endpoint: "https://api.meta.ai/v1", compatibility: "openaiResponses", keyless: false });
  expect(runtime("meta")?.models).toHaveLength(7);
  const individual = runtime("qwen-token-plan-individual-cn")!;
  expect(individual).toMatchObject({ endpoint: "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1", compatibility: "openaiCompletions" });
  expect(individual.models).toHaveLength(10);
  expect(individual.models.find(model => model.modelId === "deepseek-v4-pro")?.thinkingLevels).toEqual([
    { effortId: "off" }, { effortId: "minimal" }, { effortId: "low" }, { effortId: "medium" },
    { effortId: "high", nativeLevel: "high" }, { effortId: "xhigh" }, { effortId: "max", nativeLevel: "max" }
  ]);
  const models = runtime("baseten")!.models;
  expect(models.find(model => model.modelId === "deepseek-ai/DeepSeek-V4.1-Flash")?.thinkingLevels).toContainEqual({ effortId: "off", nativeLevel: "none" });
  expect(models.find(model => model.modelId === "openai/gpt-oss-120b")?.thinkingLevels).toContainEqual({ effortId: "low", nativeLevel: "low" });
  expect(runtime("meta", { ...pi, providerRuntimeSupport: { protocols: ["google"], fields: [] } })).toBeUndefined();
});

it("keeps both regional routes together and identifies each MiMo plan before selection", () => {
  const ids = providerPresets.map(preset => preset.id);
  expect(ids.indexOf("zhipu-glm-cn")).toBe(ids.indexOf("zhipu-glm-global") + 1);
  expect(ids.indexOf("zhipu-coding-plan-cn")).toBe(ids.indexOf("zai-coding-plan-global") + 1);
  const mainland = providerPresets.find(preset => preset.id === "xiaomi-mimo-token-plan-cn")!;
  expect(providerPresetName(mainland, "en-US")).toBe("Xiaomi MiMo Token Plan (Mainland China)");
  expect(providerPresetName(mainland, "zh-CN")).toBe("小米 MiMo Token Plan (中国大陆)");
  expect(providerPresetMatches(mainland, "mainland china")).toBe(true);
  expect(providerPresetMatches(providerPresets.find(preset => preset.id === "xiaomi-token-plan-sgp")!, "新加坡")).toBe(true);
});

it("keeps Zen catalog suggestions separately routed from all supported wizard seeds", () => {
  const zen = providerPresets.find(item => item.id === "opencode")!;
  const root = "https://opencode.ai/zen/v1", endpoint = "https://opencode.ai/inference/openai/v1";
  const ids = ["amazon-ergo-1.0", "gpt-6.3-astra", "deepseek-v4.1-flash-ultra-fast", "deepseek-v4.1-flash-fast", "tinsel-alpha-free", "muse-ember-1.1-free", "subq-savant-1.4-free"];
  // Local Claude can select per-model APIs without supporting advanced options.
  expect(claude.providerRuntimeSupport!.fields).toContain("modelEndpoint");
  expect(claude.providerRuntimeSupport!.fields).not.toContain("modelCompatibility");
  for (const backend of [claude, pi]) {
    const previous = providerPresetRuntime({ ...zen, models: [] }, backend)!;
    const fresh = new WeakSet<ProviderModelConfigurationView>();
    const runtime = providerPresetRuntime(zen, backend, fresh)!;
    expect(runtime.endpoint).toBe(root);
    expect(runtime.compatibility).toBe("openaiCompletions");
    const supported = [...ids, ...(backend === pi ? ["gemini-helium"] : []), "muse-ember-1.1", "glm-5.3-fast", "kimi-k3.1-pro-fast"];
    expect(runtime.models.slice(0, supported.length).map(row => row.modelId)).toEqual(supported);
    const oldModels = runtime.models.filter(model => !supported.includes(model.modelId));
    expect({ ...runtime, models: oldModels }).toEqual(previous);
    expect(oldModels.find(model => model.modelId === "claude-opus-4-7")).toMatchObject({
      endpoint: "https://opencode.ai/zen", compatibility: "anthropic", defaultVisible: false
    });
    const seeds = runtime.models.filter(model => ids.includes(model.modelId));
    expect(seeds.map(model => model.modelId)).toEqual(ids);
    expect(seeds.map(model => model.defaultVisible)).toEqual([true, false, false, false, false, false, false]);
    expect(seeds.map(model => model.inputModalities)).toEqual([["text"], ...Array(6).fill(["text", "image"])]);
    expect(seeds.map(model => model.compatibility)).toEqual(["openaiCompletions", "openaiResponses", "openaiCompletions", "openaiCompletions", "openaiResponses", "openaiResponses", "openaiResponses"]);
    for (const seed of seeds) {
      expect(seed.endpoint).toBe(endpoint);
      expect(seed.compatibilityOptions).toBeUndefined();
      expect(discoveredProviderModelInterface(seed.modelId, backend, root, zen.id)?.baseUrl).toBe(endpoint);
    }
    for (const other of ["https://opencode.ai/zen/go", "https://relay.example.test/v1"]) {
      const replacement = { ...seeds[0]!, name: "My edited row", endpoint: "https://opencode.ai/mine" };
      const moved = updateProviderPresetEndpoint(zen, { ...runtime, models: [replacement, ...seeds.slice(1), ...oldModels] }, backend, other, fresh);
      expect(moved.models.filter(model => ids.includes(model.modelId))).toEqual([replacement]);
      expect(updateProviderPresetEndpoint(zen, runtime, backend, other, fresh).models.some(model => supported.includes(model.modelId))).toBe(false);
      // Editing an existing binding has no new-wizard provenance.
      expect(updateProviderPresetEndpoint(zen, runtime, backend, other).models.filter(model => ids.includes(model.modelId))).toEqual(seeds);
      const retargeted = { ...zen, runtimes: { [backend.id]: { baseUrl: other, wireProtocol: "anthropic-messages" } } };
      expect(providerPresetRuntime(retargeted, backend)).toBeUndefined();
    }
  }
  for (const [protocols, fields, accepted] of [
    [["anthropic"], ["modelEndpoint"], undefined],
    [["anthropic", "openaiCompletions"], ["modelEndpoint"], [ids[0], ids[2], ids[3]]],
    [["anthropic", "openaiResponses"], ["modelEndpoint"], undefined],
    [["anthropic", "openaiResponses", "openaiCompletions"], ["modelEndpoint"], ids],
    [["anthropic", "openaiResponses", "openaiCompletions"], ["modelCompatibility"], undefined]
  ] as const) {
    const limited = providerPresetRuntime(zen, { ...claude, providerRuntimeSupport: { protocols, fields } });
    expect(limited?.models.filter(model => ids.includes(model.modelId)).map(model => model.modelId)).toEqual(accepted);
  }
});

it.each([claude, codex, pi])("uses the Zen directory and exact model routes for $name while keeping edited rows", original => {
  const zen = providerPresets.find(item => item.id === "opencode")!;
  const backendId = original.id as "claude-code" | "codex" | "pi";
  const backend: BackendView = { ...original, providerRuntimeSupport: { ...original.providerRuntimeSupport!,
    fields: [...original.providerRuntimeSupport!.fields, "modelsEndpoint"] } };
  const root = "https://opencode.ai/zen/v1", endpoint = "https://opencode.ai/inference/openai/v1";
  const fresh = new WeakSet<ProviderModelConfigurationView>();
  const runtime = providerPresetRuntime(zen, backend, fresh)!;
  const seedIds = ["amazon-ergo-1.0", "gpt-6.3-astra", "deepseek-v4.1-flash-ultra-fast", "deepseek-v4.1-flash-fast", "tinsel-alpha-free", "muse-ember-1.1-free", "subq-savant-1.4-free"];
  const seeds = runtime.models.filter(row => seedIds.includes(row.modelId));
  expect(runtime).toMatchObject({ endpoint: root, modelsEndpoint: root + "/models", compatibility: "openaiCompletions", authHeader: false });
  expect(seeds.map(row => row.modelId)).toEqual(seedIds);
  expect(seeds.map(row => row.defaultVisible)).toEqual([true, false, false, false, false, false, false]);
  expect(seeds.map(row => row.inputModalities)).toEqual([
    ["text"], ["text", "image"], ...Array(2).fill(backendId === "codex" ? ["text"] : ["text", "image"]), ...Array(3).fill(["text", "image"])
  ]);
  expect(seeds.map(row => row.compatibility)).toEqual(["openaiCompletions", "openaiResponses", "openaiCompletions", "openaiCompletions", "openaiResponses", "openaiResponses", "openaiResponses"]);
  const limits = backend.providerRuntimeSupport!.fields.includes("modelLimits");
  for (const [i, row] of seeds.entries()) {
    expect(row).toMatchObject({ endpoint, contextWindowTokens: limits ? [1_048_576, 1_050_000, 1_000_000, 1_000_000, 1_048_576, 1_048_576, 4_194_304][i] : 0,
      maximumOutputTokens: limits ? [131_072, 128_000, 384_000, 384_000, 524_288, 270_000, 4_194_304][i] : 0 });
    expect(discoveredProviderModelInterface(row.modelId, backend, root, zen.id)).toMatchObject({
      baseUrl: endpoint, api: [0, 2, 3].includes(i) ? "openai-completions" : "openai-responses"
    });
  }
  expect(updateProviderPresetEndpoint(zen, runtime, backend, root + "/", fresh)).toEqual({ ...runtime, endpoint: root + "/" });
  expect(providerPresetRuntime(zen, { ...backend, providerRuntimeSupport: { protocols: ["openaiCompletions"], fields: [] } })).toBeUndefined();
  expect(providerPresetRuntime(zen, { ...backend, providerRuntimeSupport: { ...backend.providerRuntimeSupport!, protocols: ["openaiCompletions"] } })!.models
    .filter(row => seedIds.includes(row.modelId))).toEqual([seeds[0], seeds[2], seeds[3]]);
  for (const other of ["https://opencode.ai/zen/go/v1", "https://relay.example.test/v1"]) {
    expect(providerPresetRuntime({ ...zen, runtimes: { [backendId]: { ...zen.runtimes[backendId]!, baseUrl: other } } }, backend)).toBeUndefined();
    expect(discoveredProviderModelInterface("subq-savant-1.4-free", backend, other, zen.id)).toBeUndefined();
    const edited = { ...seeds[0]!, name: "Custom model" };
    const moved = updateProviderPresetEndpoint(zen, { ...runtime, models: [edited, ...runtime.models.slice(1)] }, backend, other, fresh);
    expect(moved.modelsEndpoint).toBeUndefined();
    expect(moved.models.filter(row => seedIds.includes(row.modelId))).toEqual([edited]);
    const saved = updateProviderPresetEndpoint(zen, runtime, backend, other);
    expect(saved).toMatchObject({ endpoint: other, modelsEndpoint: runtime.modelsEndpoint });
    expect(saved.models.filter(row => seedIds.includes(row.modelId))).toEqual(seeds);
  }
});

it.each([pi, claude, codex])("keeps the added Zen and Go interfaces scoped to the original product and supported protocols on $name", backend => {
  const withLimits: BackendView = { ...backend, providerRuntimeSupport: { ...backend.providerRuntimeSupport!,
    fields: [...backend.providerRuntimeSupport!.fields, "modelLimits"] } };
  for (const [id, modelId, protocol, window, output, images, visible] of [
    ["opencode", "gemini-helium", "google", 1_048_576, 65_536, backend !== codex, undefined],
    ["opencode", "muse-ember-1.1", "openaiResponses", 1_048_576, 270_000, true, undefined],
    ["opencode", "glm-5.3-fast", "openaiCompletions", 1_000_000, 131_072, false, undefined],
    ["opencode", "kimi-k3.1-pro-fast", "openaiCompletions", 1_048_576, 1_048_576, backend !== codex, undefined],
    ["opencode-go", "kimi-k3.2-flash", "openaiCompletions", 1_048_576, 1_048_576, backend !== codex, undefined],
    ["opencode-go", "subq-savant-1.4", "openaiResponses", 4_194_304, 4_194_304, true, false],
    ["opencode-go", "subq-savant-1.5", "openaiResponses", 4_194_304, 4_194_304, true, false]
  ] as const) {
    const preset = providerPresets.find(item => item.id === id)!;
    const fresh = new WeakSet<ProviderModelConfigurationView>();
    const runtime = providerPresetRuntime(preset, withLimits, fresh)!;
    const selected = runtime.models.filter(model => model.modelId === modelId);
    const other = id === "opencode" ? "https://opencode.ai/zen/go/v1" : "https://opencode.ai/zen/v1";
    expect(discoveredProviderModelInterface(modelId, withLimits, other, id)).toBeUndefined();
    if (!backend.providerRuntimeSupport!.protocols.includes(protocol)) {
      expect(selected).toEqual([]);
      expect(discoveredProviderModelInterface(modelId, withLimits, runtime.endpoint, id)).toBeUndefined();
      continue;
    }
    const endpoint = protocol === "google" ? "https://opencode.ai/inference/google/v1beta"
      : id === "opencode" ? "https://opencode.ai/inference/openai/v1" : "https://opencode.ai/inference/go/openai/v1";
    expect(selected).toMatchObject([{ endpoint, contextWindowTokens: window, maximumOutputTokens: output,
      supportsTools: true, inputModalities: images ? ["text", "image"] : ["text"] }]);
    expect(selected[0]!.defaultVisible).toBe(visible);
    expect(selected[0]!.compatibility ?? runtime.compatibility).toBe(protocol);
    expect(discoveredProviderModelInterface(modelId, withLimits, runtime.endpoint, id)?.baseUrl).toBe(endpoint);
    expect(updateProviderPresetEndpoint(preset, runtime, withLimits, other, fresh).models.some(row => row.modelId === modelId)).toBe(false);
  }
});

it("requires each OpenCode Go seed's exact same-product inference interface for setup and discovery", () => {
  const go = providerPresets.find(item => item.id === "opencode-go")!;
  const endpoint = "https://opencode.ai/inference/go/openai/v1";
  const ids = ["glm-5.4", "minimax-m4", "beam-contributor", "muse-ember-1.1-free", "subq-savant-1.4-free"];
  for (const backend of [claude, codex, pi]) {
    const runtime = providerPresetRuntime(go, backend)!;
    expect(runtime.endpoint).toBe(backend === claude ? "https://opencode.ai/zen/go" : "https://opencode.ai/zen/go/v1");
    const seeds = runtime.models.filter(model => ids.includes(model.modelId));
    expect(seeds.map(model => model.modelId)).toEqual(ids);
    expect(seeds.filter(model => model.defaultVisible).map(model => model.modelId)).toEqual(["glm-5.4", "minimax-m4"]);
    for (const model of seeds) {
      const responses = model.modelId === "subq-savant-1.4-free" || model.modelId === "muse-ember-1.1-free";
      expect(model.endpoint).toBe(endpoint);
      expect(model.compatibility ?? runtime.compatibility).toBe(responses ? "openaiResponses" : "openaiCompletions");
      expect(model.inputModalities).toEqual(responses || backend !== codex && model.modelId !== "beam-contributor" ? ["text", "image"] : ["text"]);
      expect(discoveredProviderModelInterface(model.modelId, backend, runtime.endpoint)).toMatchObject({
        providerId: go.id, baseUrl: endpoint, api: responses ? "openai-responses" : "openai-completions"
      });
      expect(discoveredProviderModelInterface(model.modelId, backend, "https://opencode.ai/zen/v1", go.id)).toBeUndefined();
    }
    const moved = updateProviderPresetEndpoint(go, runtime, backend, "https://relay.example.test/v1");
    expect(moved.models.filter(model => ids.includes(model.modelId)).every(model =>
      model.endpoint === undefined && model.compatibility === undefined)).toBe(true);
  }
  for (const limited of [
    { ...claude, providerRuntimeSupport: { protocols: ["anthropic"], fields: ["modelEndpoint"] } },
    { ...pi, providerRuntimeSupport: { protocols: pi.providerRuntimeSupport!.protocols, fields: ["modelCompatibility"] } }
  ] satisfies BackendView[]) {
    expect(providerPresetRuntime(go, limited)!.models.some(model => ids.includes(model.modelId))).toBe(false);
  }
});

it("keeps provider defaults specific to the Backend and selects exact model interfaces within that origin", () => {
  expect(providerPresets.length).toBeGreaterThan(38);
  expect(providerInterfaceProfiles).toHaveLength(93);
  const router = providerPresets.find(item => item.id === "openrouter")!;
  expect(providerPresetRuntime(router, claude)).toMatchObject({ endpoint: "https://openrouter.ai/api", compatibility: "anthropic" });
  expect(providerPresetRuntime(router, codex)).toMatchObject({ endpoint: "https://openrouter.ai/api/v1", compatibility: "openaiResponses" });
  expect(providerPresetRuntime(router, pi)).toMatchObject({ endpoint: "https://openrouter.ai/api/v1", compatibility: "openaiCompletions" });
  const go = providerPresets.find(item => item.id === "opencode-go")!;
  const original = providerPresetRuntime(go, pi)!;
  expect(original.models.find(model => model.modelId === "minimax-m3")).toMatchObject({ endpoint: "https://opencode.ai/zen/go", compatibility: "anthropic" });
  expect(discoveredProviderModelInterface("gpt-5.6-luna", pi, original.endpoint)).toMatchObject({ api: "openai-responses", baseUrl: "https://opencode.ai/zen/go/v1" });
  expect(discoveredProviderModelInterface("glm-5.3-flash", claude, "https://opencode.ai/zen/go")).toMatchObject({ api: "openai-completions", baseUrl: original.endpoint });
  expect(providerModelInterfaceOptions(codex, original.endpoint, "minimax-m3")).toEqual([]);
  const edited = updateProviderPresetEndpoint(go, original, pi, "https://relay.example.test/v1");
  expect(edited.models.find(model => model.modelId === "minimax-m3")?.endpoint).toBeUndefined();
  expect(providerModelInterfaceOptions(pi, edited.endpoint, "minimax-m3")).toEqual([]);
});

it("discovers Token Rhythm models on the selected Backend and limits coding-plan models to their declared engines", () => {
  const token = providerPresets.find(preset => preset.id === "tokenrhythm")!;
  for (const [backend, compatibility, api] of [[claude, "anthropic", "anthropic-messages"], [codex, "openaiResponses", "openai-responses"],
    [pi, "openaiCompletions", "openai-completions"]] as const) {
    const endpoint = backend.id === "claude-code" ? "https://tokenrhythm.studio" : "https://tokenrhythm.studio/v1";
    const enabled: BackendView = { ...backend, providerRuntimeSupport: { ...backend.providerRuntimeSupport!, fields: [...backend.providerRuntimeSupport!.fields, "modelsEndpoint"] } };
    expect(providerPresetRuntime(token, enabled)).toMatchObject({ endpoint, compatibility, modelsEndpoint: "https://tokenrhythm.studio/v1/models", models: [] });
    expect(discoveredProviderModelInterface("discovered", enabled, endpoint)?.api).toBe(api);
    for (const id of ["zai-coding-plan-global", "zhipu-coding-plan-cn"]) {
      const models = providerPresetRuntime(providerPresets.find(preset => preset.id === id)!, backend)!.models;
      expect(models.filter(model => model.modelId.startsWith("glm-5.4")).map(model => model.modelId))
        .toEqual([backend.id === "claude-code" ? "glm-5.4[1m]" : "glm-5.4"]);
    }
  }
  const gemini = providerPresetRuntime(providerPresets.find(preset => preset.id === "google-gemini-api")!, pi)!;
  expect(gemini.models.find(model => model.modelId === "gemini-4-neon")).toMatchObject({ contextWindowTokens: 1_048_576, maximumOutputTokens: 65_536 });
  expect(gemini.models.find(model => model.modelId === "gemini-4-argon")?.defaultVisible).toBe(false);
  expect(gemini.models.find(model => model.modelId === "gemini-3.5-flash")?.defaultVisible).toBe(false);
});

it("finds published Groq and Nous presets without borrowing a different origin or unsupported runtime", () => {
  const groq = providerPresets.find(preset => providerPresetMatches(preset, "groq"))!;
  const nous = providerPresets.find(preset => providerPresetMatches(preset, "nous"))!;
  expect(providerPresetRuntime(groq, pi)).toMatchObject({ endpoint: "https://api.groq.com/openai/v1", compatibility: "openaiCompletions",
    credentialId: "", models: expect.arrayContaining([expect.objectContaining({ modelId: "llama-3.1-8b-instant", defaultVisible: false })]) });
  expect(providerPresetRuntime(groq, pi)?.models).toHaveLength(7);
  expect(providerPresetRuntime(groq, { ...pi, providerRuntimeSupport: { protocols: ["anthropic"], fields: [] } })).toBeUndefined();
  expect(providerPresetRuntime(nous, pi)).toMatchObject({ endpoint: "https://inference-api.nousresearch.com/v1", models: [] });
  expect(providerPresets.some(preset => preset.id === "openai-codex")).toBe(false);
  const router = providerPresets.find(preset => preset.id === "openrouter")!;
  expect(providerPresetRuntime(router, pi)!.models.length).toBeGreaterThan(router.models.length);
  expect(providerPresetRuntime({ ...groq, runtimes: { pi: { baseUrl: "https://relay.example/v1", wireProtocol: "openai-chat" } } }, pi)?.models).toEqual([]);
});

it("displays and searches the Traditional Chinese supplier labels", () => {
  const silicon = providerPresets.find(preset => preset.id === "siliconflow-cn")!;
  expect(providerPresetName(silicon, "zh-TW")).toBe("矽基流動（中國大陸）");
  expect(providerPresetName(silicon, "zh-CN")).toBe("硅基流动（中国大陆）");
  expect(providerPresetMatches(silicon, "矽基流動")).toBe(true);
});

it("offers portable presets through the protocols and credentials supported by the selected Claude Backend", () => {
  const enabled: BackendView = { ...claude, providerRuntimeSupport: { protocols: ["anthropic", "openaiResponses", "openaiCompletions"],
    fields: ["keyless", "modelEndpoint", "modelLimits", "modelsEndpoint"] } };
  const runtime = (id: string, backend = enabled) => providerPresetRuntime(providerPresets.find(preset => preset.id === id)!, backend);
  const gemini = runtime("google-gemini-api")!;
  expect(gemini).toMatchObject({ backendId: "claude-code", compatibility: "openaiCompletions", keyless: false,
    endpoint: "https://generativelanguage.googleapis.com/v1beta/openai", modelsEndpoint: "https://generativelanguage.googleapis.com/v1beta/openai/models" });
  expect(gemini.models.find(model => model.modelId === "gemini-4-neon")).toMatchObject({ contextWindowTokens: 1_048_576 });
  expect(runtime("iflytek-maas")?.models.map(model => model.modelId)).toContain("spark-x2.6");
  expect(runtime("litellm")).toMatchObject({ endpoint: "http://127.0.0.1:4000", compatibility: "anthropic", keyless: true });
  expect(runtime("llamacpp")).toMatchObject({ endpoint: "http://127.0.0.1:8080/v1", compatibility: "openaiCompletions", keyless: true });
  expect(runtime("vllm")).toMatchObject({ endpoint: "http://127.0.0.1:8000/v1", keyless: true });
  expect(runtime("open-design")?.modelsEndpoint).toBe("https://amr-link.open-design.ai/v1/models");
  expect(runtime("litellm", claude)).toBeUndefined();
  expect(runtime("google-gemini-api", { ...enabled, providerRuntimeSupport: { protocols: ["anthropic"], fields: [] } })).toBeUndefined();
});
it("keeps OpenCode and Vercel tool support, output limits and image restrictions on their exact seeds", () => {
  for (const [product, id, context, output, images] of [
    ["opencode", "amazon-ergo-1.0", 1_048_576, 131_072, false],
    ["opencode", "deepseek-v4.1-flash-fast", 1_000_000, 384_000, true],
    ["opencode-go", "subq-savant-1.4-free", 4_194_304, 4_194_304, true],
    ["opencode-go", "qwen3.7-plus", 1_000_000, 65_536, true],
    ["opencode-go", "minimax-m3", 1_000_000, 131_072, true],
    ["opencode-go", "kimi-k3", 1_048_576, 1_048_576, true],
    ["opencode-go", "mimo-v2.6-pro", 1_048_576, 131_072, true],
    ["opencode-go", "mimo-v2.6-flash", 1_048_576, 131_072, true],
    ["opencode-go", "deepseek-v4-pro", 1_000_000, 384_000, false],
    ["vercel-ai-gateway", "anthropic/claude-sonnet-4.6", 1_000_000, 128_000, true],
    ["vercel-ai-gateway", "openai/gpt-5.4", 1_050_000, 128_000, true]
  ] as const) {
    const preset = providerPresets.find(item => item.id === product)!;
    const row = providerPresetRuntime(preset, pi)!.models.find(item => item.modelId === id);
    expect(row, id).toMatchObject({ contextWindowTokens: context, maximumOutputTokens: output, supportsTools: true,
      inputModalities: images ? ["text", "image"] : ["text"] });
    expect(row?.contextWindowMaxTokens).toBeUndefined();
  }
  const go = providerPresets.find(item => item.id === "opencode-go")!;
  const rows = providerPresetRuntime(go, codex)!.models;
  expect(rows.find(row => row.modelId === "kimi-k3")).toMatchObject({ inputModalities: ["text"], supportsTools: true });
  expect(rows.find(row => row.modelId === "mimo-v2.6-pro")?.inputModalities).toEqual(["text"]);
  expect(rows.find(row => row.modelId === "hy3")?.supportsTools).toBeUndefined();
});

it("keeps the new Kimi and Gemini defaults on their verified interfaces without changing older selections", () => {
  const coding = providerPresets.find(item => item.id === "moonshot-kimi-code")!;
  const google = providerPresets.find(item => item.id === "google-gemini-api")!;
  for (const backend of [pi, claude, codex]) {
    const k = providerPresetRuntime(coding, backend)!;
    const g = providerPresetRuntime(google, backend)!;
    const flash = k.models.find(row => row.modelId === "k3.2-flash");
    const helium = g.models.find(row => row.modelId === "gemini-helium");
    expect(g.models.slice(0, 5).map(row => row.modelId)).toEqual([
      "gemini-4-neon", "gemini-4-carbon", "gemini-4-argon", "gemini-helium", "gemini-4-hydrogen"
    ]);
    expect(flash).toMatchObject({ inputModalities: ["text", "image"], contextWindowTokens: backend === codex ? 0 : 1_048_576,
      maximumOutputTokens: backend === codex ? 0 : 1_048_576 });
    expect(helium).toMatchObject({ inputModalities: ["text", "image"], maximumOutputTokens: backend === codex ? 0 : 65_536 });
    expect(helium?.defaultVisible).not.toBe(false);
    expect(g.models.find(row => row.modelId === "gemini-4-hydrogen")?.defaultVisible).toBe(false);
    if (backend === pi) {
      expect(flash?.thinkingLevels.flatMap(level => level.nativeLevel ?? [])).toEqual(["low", "high", "max"]);
      expect(flash?.defaultEffort).toBe("high");
      expect(helium).toMatchObject({ defaultEffort: "high", compatibility: "google" });
      expect(helium?.thinkingLevels.flatMap(level => level.nativeLevel ?? [])).toEqual(["minimal", "low", "medium", "high", "xhigh"]);
    }
    expect(discoveredProviderModelInterface("k3.2-flash", backend, k.endpoint)?.api)
      .toBe(backend === codex ? "openai-responses" : "anthropic-messages");
    expect(providerModelInterfaceOptions(backend, "https://api.kimi.com.example/coding/v1", "k3.2-flash", coding.id)).toEqual([]);
  }
});

it.each(["opus", "sonnet"])("routes Claude %s 5.6 on Messages with the published defaults and original namespace", family => {
  const id = "claude-" + family + "-5-6";
  expect(publicProviderModel("anthropic", id)).toMatchObject({ status: "active", nativeApi: "anthropic-messages",
    modelRef: "anthropic/" + id, baseDefaults: { contextWindow: 1_000_000, maxOutputTokens: 128_000, defaultEffort: "high" } });
  expect(publicProviderModel("other", id)).toBeUndefined();
  const native = providerPresetRuntime(providerPresets.find(item => item.id === "anthropic-api")!, pi)!;
  expect(native.models.find(item => item.modelId === id)).toMatchObject({ inputModalities: ["text", "image"],
    maximumOutputTokens: 128_000, contextWindowTokens: 1_000_000, defaultEffort: "high", defaultVisible: false });
  expect(discoveredProviderModelInterface(id, pi, "https://opencode.ai/zen/v1"))
    .toMatchObject({ api: "anthropic-messages", baseUrl: "https://opencode.ai/zen" });
  expect(discoveredProviderModelInterface(id, pi, "https://opencode.ai/zen/go/v1")).toBeUndefined();
});

it("uses declared capabilities and advisory defaults without inferring an unrelated native protocol", () => {
  const kimi = providerPresets.find(item => item.id === "moonshot-kimi-code")!;
  const kimiPi = providerPresetRuntime(kimi, pi)!;
  expect(kimiPi).toMatchObject({ compatibility: "anthropic", endpoint: "https://api.kimi.com/coding" });
  expect(kimiPi.models.find(model => model.modelId === "k3.1-pro")).toMatchObject({
    compatibility: undefined, contextWindowTokens: 262_144, maximumOutputTokens: 262_144, defaultEffort: "max", inputModalities: ["text", "image"]
  });
  expect(discoveredProviderModelInterface("k3.1-pro", claude, "https://api.kimi.com/coding/v1")).toMatchObject({
    api: "anthropic-messages", baseUrl: "https://api.kimi.com/coding"
  });
  expect(publicModelNativeApi("openai", "chatgpt/gpt-unlisted[1m]")).toBe("openai-responses");
  expect(publicProviderModel("openai", "gpt-5.6-sol")).toMatchObject({ status: "active", baseDefaults: { maxOutputTokens: 128_000 } });
  expect(publicProviderModel("openai", "chatgpt/gpt-5.6-sol[1m]")).toMatchObject({ status: "deprecated", defaults: { contextWindow: 1_000_000 } });
  expect(publicModelNativeApi("openai", "gpt-unlisted-audio", "audio_speech")).toBeUndefined();
  expect(publicModelNativeApi("anthropic", "claude-unlisted")).toBe("anthropic-messages");
  expect(publicModelNativeApi("xai", "grok-unlisted")).toBe("openai-responses");
  expect(publicModelNativeApi("arbitrary-proxy", "openai/gpt-unlisted")).toBeUndefined();
  expect(publicModelRecommendedBackend("openrouter", "qwen/qwen3.8-flash")).toBe("claude-code");
});

it("omits hardcoded client_version modelsUrl from Sub2API and clears legacy 0.147.0 catalog overrides when editing endpoints", () => {
  const sub2api = providerPresets.find(item => item.id === "sub2api")!;
  for (const backend of [claude, codex, pi]) {
    const enabled: BackendView = {
      ...backend,
      providerRuntimeSupport: { ...backend.providerRuntimeSupport!, fields: [...backend.providerRuntimeSupport!.fields, "modelsEndpoint"] }
    };
    const runtime = providerPresetRuntime(sub2api, enabled)!;
    expect(runtime.modelsEndpoint).toBeUndefined();
    const updated = updateProviderPresetEndpoint(sub2api, runtime, enabled, "https://relay.example.test/team");
    expect(updated.modelsEndpoint).toBeUndefined();
    const legacy = {
      ...runtime,
      endpoint: "https://old.example.test/v1",
      modelsEndpoint: "https://old.example.test/v1/models?client_version=0.147.0"
    };
    expect(updateProviderPresetEndpoint(sub2api, legacy, enabled, "https://new.example.test/v1").modelsEndpoint).toBeUndefined();
    const custom = {
      ...runtime,
      endpoint: "https://old.example.test/v1",
      modelsEndpoint: "https://old.example.test/v1/models?scope=custom"
    };
    expect(updateProviderPresetEndpoint(sub2api, custom, enabled, "https://new.example.test/v1").modelsEndpoint)
      .toBe("https://old.example.test/v1/models?scope=custom");
  }
});
