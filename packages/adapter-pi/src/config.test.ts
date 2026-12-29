import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { modelTokenPricesAt } from "@joko/core";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import {
  piModelOutputTokenLimit,
  piProviderModel,
  provisionManagedCatalog,
  rootForV1Endpoint,
  supportedPiThinkingLevels,
  writeMcpDescriptor
} from "./config.js";
import { copilotModelsUrl } from "./copilot-account.js";
import { mkdtemp } from "./test-paths.js";
import { writePiCompactionBudgets } from "./working-context.js";

describe("managed Pi catalog", () => {
  it("sends the Zen Helium turn through the selected Google interface with exactly one version path", async () => {
    const home = await mkdtemp(join(tmpdir(), "joko-pi-zen-google-"));
    const id = "gemini-helium", provider = "zen-test", baseUrl = "https://opencode.ai/inference/google/v1beta";
    await provisionManagedCatalog(home, [{ id: provider, catalogPresetId: "opencode", api: "openai-completions",
      baseUrl: "https://opencode.ai/zen/v1", apiKeyEnv: "TEST_ZEN_KEY", models: [{ id, api: "google-generative-ai", baseUrl,
        contextWindow: 1_048_576, maxTokens: 65_536, input: ["text", "image"] }] }]);
    const runtime = await ModelRuntime.create({ modelsPath: join(home, "models.json"), modelsStorePath: join(home, "library"),
      allowModelNetwork: false, refreshOnCreate: false,
      credentials: { read: async () => undefined, list: async () => [], modify: async () => undefined, delete: async () => {} } });
    const model = runtime.getModel(provider, id)!;
    expect(model).toMatchObject({ api: "google-generative-ai", baseUrl, input: ["text", "image"], contextWindow: 1_048_576, maxTokens: 65_536 });
    const calls: unknown[] = [];
    const server = createServer(async (req, res) => {
      const body: Buffer[] = [];
      for await (const chunk of req) body.push(chunk);
      calls.push({ path: req.url, key: req.headers["x-goog-api-key"], data: JSON.parse(Buffer.concat(body).toString()) });
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end('data: {"candidates":[{"content":{"role":"model","parts":[{"text":"received"}]},"finishReason":"STOP"}]}\n\n');
    });
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing test listener.");
      const result = await runtime.completeSimple({ ...model, baseUrl: `http://127.0.0.1:${address.port}${new URL(model.baseUrl).pathname}` },
        { messages: [{ role: "user", content: "ping", timestamp: 1 }] }, { env: { TEST_ZEN_KEY: "test-key" }, signal: AbortSignal.timeout(6000) });
      expect(calls).toMatchObject([{ path: "/inference/google/v1beta/models/gemini-helium:streamGenerateContent?alt=sse", key: "test-key",
        data: { contents: [{ role: "user", parts: [{ text: "ping" }] }] } }]);
      expect(result.content).toMatchObject([{ type: "text", text: "received" }]);
    } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
  });
  it("scopes native compaction retention to the effective window, mounted schemas and exact model", async () => {
    const home = await mkdtemp(join(tmpdir(), "joko-pi-retention-"));
    const provider = { id: "local", api: "openai-completions" as const, baseUrl: "http://127.0.0.1:8080/v1", keyless: true,
      models: [
        { id: "image", contextWindow: 64_000, input: ["text", "image"] as const },
        { id: "text", contextWindow: 16_384, input: ["text"] as const },
        { id: "large", contextWindow: 64_000 }
      ] };
    const { models } = await provisionManagedCatalog(home, [provider]);
    const selection = { providerId: "local", modelId: "image", thresholdPercent: 50, budget: 16_000 };
    const tool = { name: "work", serverId: "joko-scheduler", description: "x".repeat(24_000),
      inputSchema: { type: "object" }, requiresPermission: true };
    const read = async () => JSON.parse(await readFile(join(home, "settings.json"), "utf8")).compaction;
    await writePiCompactionBudgets(home, models, selection, 75, "", [tool]);
    const initial = await read();
    expect(initial.modelOverrides["local/image"].keepRecentTokens).toBeGreaterThan(3900);
    expect(initial.modelOverrides["local/image"].keepRecentTokens).toBeLessThan(4000);
    expect(initial.modelOverrides["local/text"].keepRecentTokens).toBe(6144);
    expect(initial.modelOverrides["local/large"]).toBeUndefined();
    expect(initial.reserveTokens).toBe(0);
    await writePiCompactionBudgets(home, models, selection, 75, "", [{ ...tool, serverId: "active" }]);
    expect((await read()).modelOverrides["local/image"].keepRecentTokens).toBe(1);
    await writePiCompactionBudgets(home, models, { ...selection, imageInput: false }, 75, "", [tool]);
    expect((await read()).modelOverrides["local/image"].keepRecentTokens).toBe(4000);
    await provisionManagedCatalog(home, [provider], { compaction: { keepRecentTokens: 321 } });
    await writePiCompactionBudgets(home, models, selection, 75, "", [tool]);
    expect(await read()).toEqual({ reserveTokens: 0, keepRecentTokens: 321 });
  });

  it("sends the vLLM thinking budget only for reasoning Chat models of the selected preset and respects explicit compatibility", async () => {
    const home = await mkdtemp(join(tmpdir(), "joko-pi-vllm-"));
    const model = { id: "reasoning", reasoning: true, contextWindow: 32_768, maxTokens: 8192 };
    const local = { id: "local-custom-id", baseUrl: "http://127.0.0.1:8000/v1", api: "openai-completions" as const,
      catalogPresetId: "vllm", keyless: true, models: [model] };
    const result = await provisionManagedCatalog(home, [
      { ...local, models: [model, { ...model, id: "plain", reasoning: false },
        { ...model, id: "responses", api: "openai-responses" },
        { ...model, id: "disabled", compat: { supportsThinkingTokenBudget: false } },
        { ...model, id: "custom", compat: { thinkingTokenBudgetField: "thinking_budget_tokens" } }] },
      { ...local, id: "vllm", catalogPresetId: undefined },
      { ...local, id: "declared", compat: { thinkingTokenBudgetField: "thinking_budget" } },
      { ...local, id: "opt-out", compat: { supportsThinkingTokenBudget: false } },
      { ...local, id: "overridden", modelOverrides: { reasoning: { compat: { supportsThinkingTokenBudget: false } } } },
      { ...local, id: "routed", baseUrl: "https://local.example.test/v1", requestPath: "/chat/completions" }
    ]);
    const runtime = await ModelRuntime.create({ modelsPath: join(home, "models.json"), modelsStorePath: join(home, "library"),
      allowModelNetwork: false, refreshOnCreate: false,
      credentials: { read: async () => undefined, list: async () => [], modify: async () => undefined, delete: async () => {} } });
    const bodies: Record<string, unknown>[] = [];
    for (const [provider, id] of [[local.id, model.id], [local.id, "disabled"], [local.id, "custom"],
      ["vllm", model.id], ["declared", model.id], ["opt-out", model.id], ["routed", model.id], ["overridden", model.id]] as const) {
      await runtime.completeSimple(runtime.getModel(provider, id)!, { messages: [{ role: "user", content: "test", timestamp: 1 }] },
        { env: result.keylessEnvironment, reasoning: "medium", thinkingBudgets: { medium: 1234 }, fetch: async (input, init) => {
          bodies.push(await new Request(input, init).json() as Record<string, unknown>);
          return Response.json({ error: { message: "Captured request" } }, { status: 400 });
        } });
    }
    expect(bodies.map(body => body["thinking_token_budget"])).toEqual([1234, undefined, undefined, undefined, undefined, undefined, 1234, undefined]);
    expect(bodies[2]?.["thinking_budget_tokens"]).toBe(1234);
    expect(bodies[4]?.["thinking_budget"]).toBe(1234);
    for (const id of ["plain", "responses"]) {
      const selected = runtime.getModel(local.id, id)!;
      expect(selected).toBeDefined();
      expect(selected.compat ?? {}).not.toHaveProperty("thinkingTokenBudgetField");
    }
  });

  it("limits Command Code session affinity to verified Chat and Messages endpoints in the published runtime", async () => {
    const home = await mkdtemp(join(tmpdir(), "joko-pi-affinity-"));
    const root = "https://api.commandcode.ai/provider";
    const official = { id: "custom", baseUrl: root + "/v1/", api: "openai-completions" as const, keyless: true,
      models: [{ id: "chat", compat: { supportsStore: false } }, { id: "messages", api: "anthropic-messages" as const },
        { id: "responses", api: "openai-responses" as const, compat: { supportsLongCacheRetention: false } },
        { id: "other", baseUrl: root + "/beta" },
        { id: "disabled", compat: { sendSessionAffinityHeaders: false } }] };
    const others = ["https://sub.api.commandcode.ai/provider/v1", "https://api.commandcode.ai.example/provider",
      "http://api.commandcode.ai/provider", root + "/v2", root + "/v1//", root + "/extra/v1"];
    const result = await provisionManagedCatalog(home, [
      official, { ...official, id: "routed", requestPath: "/custom/chat" },
      { ...official, id: "manual", baseUrl: "https://api.commandcode.ai/relay",
        models: [{ id: "chat", baseUrl: root }, { id: "messages", api: "anthropic-messages", baseUrl: root + "/" }] },
      ...others.map((baseUrl, index) => ({ id: "command-code-" + index, api: official.api, keyless: true, baseUrl, models: [{ id: "chat" }] }))
    ]);
    const runtime = await ModelRuntime.create({ modelsPath: join(home, "models.json"), modelsStorePath: join(home, "library"),
      allowModelNetwork: false, refreshOnCreate: false,
      credentials: { read: async () => undefined, list: async () => [], modify: async () => undefined, delete: async () => {} } });
    for (const id of ["custom", "manual"]) for (const model of ["chat", "messages"]) {
      expect(runtime.getModel(id, model)).toMatchObject({ compat: { sendSessionAffinityHeaders: true } });
    }
    expect(runtime.getModel("custom", "chat")).toMatchObject({ compat: { supportsStore: false } });
    expect(runtime.getModel("custom", "responses")).toMatchObject({ compat: { supportsLongCacheRetention: false } });
    expect(runtime.getModel("custom", "disabled")).toMatchObject({ compat: { sendSessionAffinityHeaders: false } });
    const excluded = [["custom", "responses"], ["custom", "other"], ["routed", "chat"], ["routed", "messages"],
      ...others.map((_, index) => ["command-code-" + index, "chat"] as const)] as const;
    for (const [id, model] of excluded) {
      expect(runtime.getModel(id, model)!.compat ?? {}).not.toHaveProperty("sendSessionAffinityHeaders");
    }
    for (const model of ["chat", "messages", "other", "disabled"]) {
      const observed: (string | null)[] = [];
      await runtime.completeSimple(runtime.getModel("custom", model)!, { messages: [{ role: "user", content: "test", timestamp: 1 }] },
        { env: result.keylessEnvironment, sessionId: "fixture-session", fetch: async (input, init) => {
          observed.push(new Request(input, init).headers.get("x-session-affinity"));
          return Response.json({ error: { message: "Captured request" } }, { status: 400 });
        } });
      expect(observed, model).toEqual([model === "chat" || model === "messages" ? "fixture-session" : null]);
    }
  });

  it("uses adaptive M4 effort on the selected official Messages route and caps only mainland output", async () => {
    const home = await mkdtemp(join(tmpdir(), "joko-pi-m4-"));
    const model = { id: "MiniMax-M4", maxTokens: 400_000, contextWindow: 1_000_000 };
    const cn = { id: "cn", api: "anthropic-messages" as const, baseUrl: "https://api.minimaxi.com/anthropic/", keyless: true, models: [model] };
    const global = { ...cn, id: "global", baseUrl: "https://api.minimax.io/anthropic", models: [{ ...model, reasoning: true,
      thinkingLevelMap: { off: null, minimal: null, low: null, medium: null, high: "high", xhigh: "xhigh", max: null } }] };
    const result = await provisionManagedCatalog(home, [cn, global, { ...cn, id: "custom", requestPath: "/custom" },
      { ...cn, id: "relay", baseUrl: "https://relay.example/anthropic" },
      { ...cn, id: "override", models: [{ ...model, baseUrl: "https://api.minimaxi.com/other" }] },
      { ...cn, id: "responses", api: "openai-responses" }]);
    expect(result.models[0]).toMatchObject({ thinkingLevels: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "max", maxOutputTokens: 262_144 });
    expect(result.models[1]).toMatchObject({ thinkingLevels: ["high", "xhigh"], defaultEffort: "high", maxOutputTokens: 400_000 });
    const settings = JSON.parse(await readFile(join(home, "settings.json"), "utf8"));
    expect(settings.modelThinkingLevels).toEqual({ "cn/MiniMax-M4": "max", "global/MiniMax-M4": "high" });
    const runtime = await ModelRuntime.create({ modelsPath: join(home, "models.json"), modelsStorePath: join(home, "library"),
      allowModelNetwork: false, refreshOnCreate: false,
      credentials: { read: async () => undefined, list: async () => [], modify: async () => undefined, delete: async () => {} } });
    const { providers } = JSON.parse(await readFile(join(home, "models.json"), "utf8"));
    for (const id of ["custom", "relay", "override", "responses"]) {
      expect(runtime.getModel(id, model.id)).toMatchObject({ maxTokens: 400_000 });
      expect(providers[id].models[0].compat ?? {}).not.toHaveProperty("forceAdaptiveThinking");
    }
    for (const [provider, effort] of [["cn", "max"], ["global", "xhigh"]] as const) {
      const requests: unknown[] = [];
      await runtime.completeSimple(runtime.getModel(provider, model.id)!, { messages: [{ role: "user", content: "test", timestamp: 1 }] },
        { env: result.keylessEnvironment, reasoning: effort, fetch: async (input, init) => {
          const request = new Request(input, init);
          requests.push({ path: new URL(request.url).pathname, body: await request.json() });
          return Response.json({ error: { message: "Captured request" } }, { status: 400 });
        } });
      expect(requests).toEqual([{ path: "/anthropic/v1/messages", body: expect.objectContaining({
        thinking: expect.objectContaining({ type: "adaptive" }), output_config: { effort }
      }) }]);
    }
  });

  it("provisions Responses chat and applies adaptive effort only on official StepFun Messages routes", async () => {
    const home = await mkdtemp(join(tmpdir(), "joko-pi-route-effort-"));
    const step = { id: "step-5", reasoning: true, thinkingLevelMap: { minimal: "minimal", low: "low", high: "high", xhigh: "xhigh" },
      compat: { supportsLongCacheRetention: false } };
    const configured = { id: "step", api: "anthropic-messages" as const, baseUrl: "https://api.stepfun.com", keyless: true,
      models: [step, { ...step, id: "other" }, { id: "responses", mode: "responses" }] };
    const result = await provisionManagedCatalog(home, [configured,
      { ...configured, id: "plan", models: [{ ...step, baseUrl: "https://api.stepfun.com/step_plan/v1/", thinkingLevelMap: { minimal: null, xhigh: null } }] },
      { ...configured, id: "custom-path", requestPath: "/custom" },
      { ...configured, id: "relay", baseUrl: "https://relay.example/v1" },
      { ...configured, id: "other-endpoint", baseUrl: "https://api.stepfun.com/custom" },
      { ...configured, id: "other-api", api: "openai-completions" }]);
    const { providers } = JSON.parse(await readFile(join(home, "models.json"), "utf8"));
    expect(result.models.some(model => model.providerId === "step" && model.modelId === "responses")).toBe(true);
    expect(providers.step.models[0]).toMatchObject({ compat: { forceAdaptiveThinking: true, supportsLongCacheRetention: false },
      thinkingLevelMap: { minimal: "low", low: "low", high: "high", xhigh: "max" } });
    expect(providers.plan.models[0]).toMatchObject({ compat: { forceAdaptiveThinking: true }, thinkingLevelMap: { minimal: null, xhigh: null } });
    expect(providers.step.models[1].compat).not.toHaveProperty("forceAdaptiveThinking");
    for (const id of ["custom-path", "relay", "other-endpoint", "other-api"]) {
      expect(providers[id].models[0]).toMatchObject(step);
      expect(providers[id].models[0].compat).not.toHaveProperty("forceAdaptiveThinking");
    }
    const runtime = await ModelRuntime.create({ modelsPath: join(home, "models.json"), modelsStorePath: join(home, "library"),
      allowModelNetwork: false, refreshOnCreate: false,
      credentials: { read: async () => undefined, list: async () => [], modify: async () => undefined, delete: async () => {} } });
    const requests: { url: string; thinking: unknown; output_config: unknown }[] = [];
    for (const [provider, level] of [["step", "xhigh"], ["plan", "high"]] as const) {
      await runtime.completeSimple(runtime.getModel(provider, step.id)!, { messages: [{ role: "user", content: "test", timestamp: 1 }] },
        { env: result.keylessEnvironment, reasoning: level, fetch: async (input, init) => {
          const request = new Request(input, init), body = await request.json() as { thinking: unknown; output_config: unknown };
          const url = new URL(request.url);
          requests.push({ url: url.origin + url.pathname, thinking: body.thinking, output_config: body.output_config });
          return Response.json({ error: { message: "Captured request" } }, { status: 400 });
        } });
    }
    expect(requests).toEqual([
      { url: "https://api.stepfun.com/v1/messages", thinking: expect.objectContaining({ type: "adaptive" }), output_config: { effort: "max" } },
      { url: "https://api.stepfun.com/step_plan/v1/messages", thinking: expect.objectContaining({ type: "adaptive" }), output_config: { effort: "high" } }
    ]);
  });

  it("materializes Google Chat storage and Copilot client headers only for the selected official endpoint", async () => {
    const home = await mkdtemp(join(tmpdir(), "joko-pi-client-compat-"));
    const google = { id: "google-chat", api: "openai-completions" as const, keyless: true, baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
      models: [{ id: "live" }, { id: "custom", baseUrl: "https://generativelanguage.googleapis.com/custom" },
        { id: "owner", compat: { supportsStore: true } }] };
    await provisionManagedCatalog(home, [google, { ...google, id: "custom-route", requestPath: "/custom" },
      { ...google, id: "copilot", baseUrl: "https://api.enterprise.githubcopilot.com", headers: { "User-Agent": { env: "CUSTOM_AGENT" } },
        models: [{ id: "live" }, { id: "custom", baseUrl: "https://api.enterprise.githubcopilot.com/custom" }] }]);
    const { providers } = JSON.parse(await readFile(join(home, "models.json"), "utf8"));
    expect(providers["google-chat"].models.map((model: { compat?: { supportsStore?: boolean } }) => model.compat?.supportsStore)).toEqual([false, undefined, true]);
    expect(providers["custom-route"].models[0]).not.toHaveProperty("compat");
    expect(providers.copilot.models[0].headers).toMatchObject({ "copilot-integration-id": "vscode-chat" });
    expect(providers.copilot.models[0].headers).not.toHaveProperty("user-agent");
    expect(providers.copilot.models[1]).not.toHaveProperty("headers");
  });

  it("keeps configured speech models outside the native chat catalog and strips the declared purpose", async () => {
    const home = await mkdtemp(join(tmpdir(), "joko-pi-model-purpose-"));
    const result = await provisionManagedCatalog(home, [{ id: "mixed", models: [
      { id: "chat", mode: "chat" }, { id: "ordinary" }, { id: "tts-1" },
      { id: "custom-speech", mode: "audio_speech" }, { id: "transcribe", mode: "audio_transcription" }
    ] }, { id: "speech-only", models: [{ id: "custom", mode: "audio_speech" }] }]);
    expect(result.models.map(model => [model.providerId, model.modelId])).toEqual([["mixed", "chat"], ["mixed", "ordinary"]]);
    const native = JSON.parse(await readFile(join(home, "models.json"), "utf8"));
    expect(Object.keys(native.providers)).toEqual(["mixed"]);
    expect(native.providers.mixed.models.map((model: { id: string }) => model.id)).toEqual(["chat", "ordinary"]);
    for (const model of native.providers.mixed.models) expect(model).not.toHaveProperty("mode");
  });

  it("preserves declared advanced metadata while keeping product fields out of native model configuration", async () => {
    const home = await mkdtemp(join(tmpdir(), "joko-pi-advanced-metadata-"));
    const result = await provisionManagedCatalog(home, [{ id: "gateway", api: "openai-completions", models: [{ id: "declared-model", reasoning: true,
      contextWindow: 32_000, maxTokens: 4_000, input: ["text"], description: "Declared description", defaultEffort: "medium", supportsFastMode: false,
      referenceApi: "anthropic-messages", displayThinkingLevels: ["high"], declaredOutputModalities: ["text"] }, { id: "unknown-model" }] }]);
    expect(result.models[0]).toMatchObject({ description: "Declared description", defaultEffort: "medium", displayThinkingLevels: ["high"], declaredInputModalities: ["text"], declaredSupportsImages: false,
      declaredSupportsFastMode: false, protocolMode: "matching", contextWindowSource: "declared", maxOutputTokensSource: "declared" });
    expect(result.models[1]!.defaultEffort).toBeUndefined(); expect(result.models[1]!.declaredInputModalities).toBeUndefined();
    const native = JSON.parse(await readFile(join(home, "models.json"), "utf8")).providers.gateway.models[0];
    for (const key of ["description", "defaultEffort", "displayThinkingLevels", "referenceApi", "declaredOutputModalities", "supportsFastMode"]) expect(native[key]).toBeUndefined();
  });
  it("keeps estimated limits labeled in the public catalog while passing only numeric limits to Pi", async () => {
    const home = await mkdtemp(join(tmpdir(), "joko-pi-estimated-limits-"));
    const result = await provisionManagedCatalog(home, [{ id: "local", models: [{ id: "capacity-only", contextWindow: 64_000,
      contextWindowMax: 64_000, discoveredMetadata: { contextWindowMax: 64_000 }, metadataOverrides: [],
      maxTokens: 16_384, contextWindowSource: "estimated", maxOutputTokensSource: "estimated" }] }]);
    expect(result.models[0]).toMatchObject({ contextWindow: 64_000, maxOutputTokens: 16_384, contextWindowSource: "estimated", maxOutputTokensSource: "estimated" });
    expect(result.models[0]).toMatchObject({ contextWindow: 64_000, contextWindowMax: 64_000 });
    const model = JSON.parse(await readFile(join(home, "models.json"), "utf8")).providers.local.models[0];
    for (const key of ["contextWindowMax", "discoveredMetadata", "metadataOverrides"]) expect(model).not.toHaveProperty(key);
    expect(model).toMatchObject({ contextWindow: 64_000, maxTokens: 16_384 });
    expect(model).not.toHaveProperty("contextWindowSource"); expect(model).not.toHaveProperty("maxOutputTokensSource");
  });

  it("writes a current object output schema and rejects non-object roots", async () => {
    const home = await mkdtemp(join(tmpdir(), "joko-pi-mcp-schema-"));
    const path = join(home, "mcp.json");
    const descriptor = {
      endpoint: "http://127.0.0.1:4318/internal/mcp",
      generation: 7,
      sessionId: "session-7",
      targetId: "target-7",
      tools: [{
        serverId: "fixture",
        name: "structured",
        description: "Structured output",
        inputSchema: { type: "object" },
        outputSchema: { type: "object", properties: { value: { type: "string" } } },
        requiresPermission: false
      }]
    } as const;
    await writeMcpDescriptor(path, descriptor);
    expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({
      tools: [{ outputSchema: { type: "object", properties: { value: { type: "string" } } } }]
    });
    await expect(writeMcpDescriptor(path, {
      ...descriptor,
      tools: [{ ...descriptor.tools[0], outputSchema: { type: "array" } }]
    })).rejects.toMatchObject({ publicError: { code: "PI_MCP_INVALID_SCHEMA" } });
  });

  it("writes environment references and fail-closed project trust without secret values", async () => {
    const home = await mkdtemp(join(tmpdir(), "joko-pi-catalog-"));
    const result = await provisionManagedCatalog(
      home,
      [
        {
          id: "gateway",
          baseUrl: "https://gateway.example/v1",
          api: "openai-responses",
          apiKeyEnv: "JOKO_GATEWAY_KEY",
          models: [{ id: "model-a", name: "Model A", reasoning: true, input: ["text", "image"] }]
        }
      ],
      { retry: { enabled: true, maxRetries: 2 } }
    );
    const models = await readFile(join(home, "models.json"), "utf8");
    const settings = await readFile(join(home, "settings.json"), "utf8");
    expect(models).toContain('"apiKey": "$JOKO_GATEWAY_KEY"');
    expect(JSON.parse(models).providers.gateway.models[0]).toMatchObject({
      contextWindow: 128_000,
      maxTokens: 65_536
    });
    expect(models).not.toContain("actual-secret");
    expect(settings).toContain('"defaultProjectTrust": "never"');
    expect(JSON.parse(settings)).toMatchObject({ compaction: { reserveTokens: 0 } });
    expect(settings).not.toContain("thresholdPercent");
    expect(result.models[0]).toMatchObject({ providerId: "gateway", modelId: "model-a", supportsImages: true });
    expect(result.secretEnvironmentNames).toContain("JOKO_GATEWAY_KEY");
  });

  it("keeps authoritative model limits and bounds unknown limits by context", () => {
    expect(piModelOutputTokenLimit(8_192, 128_000)).toBe(8_192);
    expect(piModelOutputTokenLimit(undefined, 32_000)).toBe(32_000);
    expect(piModelOutputTokenLimit(undefined, 128_000)).toBe(65_536);
    expect(piModelOutputTokenLimit(undefined, undefined)).toBe(65_536);
  });

  it("distinguishes an explicit zero price from a missing upstream quote", async () => {
    const home = await mkdtemp(join(tmpdir(), "joko-pi-catalog-pricing-"));
    const result = await provisionManagedCatalog(home, [{
      id: "gateway",
      keyless: true,
      models: [
        { id: "free", cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
        { id: "unknown" }
      ]
    }]);
    expect(result.models.find((model) => model.modelId === "free")?.pricing).toMatchObject({
      source: "upstream",
      currencyCode: "USD"
    });
    expect(result.models.find((model) => model.modelId === "unknown")?.pricing).toBeUndefined();
  });

  it("projects the mainland Token Plan reference price on an independent managed Pi account", async () => {
    const home = await mkdtemp(join(tmpdir(), "joko-pi-regional-price-"));
    const model = { id: "mimo-v2.6-pro" };
    const endpoint = "https://token-plan-cn.xiaomimimo.com/v1";
    const common = { baseUrl: endpoint, api: "openai-completions" as const, models: [model] };
    const projected = await provisionManagedCatalog(home, [
      { ...common, id: "independent-cn", apiKeyEnv: "INDEPENDENT_CN_KEY", catalogPresetId: "xiaomi-mimo-token-plan-cn" },
      { ...common, id: "other-product", apiKeyEnv: "OTHER_PRODUCT_KEY", catalogPresetId: "xiaomi-mimo-api-cn" },
      { ...common, id: "alternate-path", baseUrl: `${endpoint}/alternate`, apiKeyEnv: "ALTERNATE_PATH_KEY" },
      { ...common, id: "different-protocol", api: "openai-responses", apiKeyEnv: "DIFFERENT_PROTOCOL_KEY" },
      { ...common, id: "owner-price", apiKeyEnv: "OWNER_PRICE_KEY", models: [{ ...model, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }] }
    ]);
    const find = (providerId: string) => projected.models.find(item => item.providerId === providerId)!;
    const priced = find("independent-cn");
    expect(priced).toMatchObject({ providerId: "independent-cn", modelId: model.id, pricing: { source: "providerReference", currencyCode: "CNY" } });
    const prices = modelTokenPricesAt(priced, { at: Date.UTC(2026, 10, 19), inputTokens: 1000, fastMode: false });
    expect(prices).toMatchObject({ currencyCode: "CNY", cost: { input: 3, output: 6 } });
    expect(((prices?.cost.input ?? 0) * 1000 + (prices?.cost.output ?? 0) * 1000) / 1_000_000).toBe(0.009);
    expect(find("alternate-path").pricing).toBeUndefined();
    expect(find("other-product").pricing).toBeUndefined();
    expect(find("different-protocol").pricing).toBeUndefined();
    expect(find("owner-price")).toMatchObject({ cost: { input: 0, output: 0 }, pricing: { source: "upstream", currencyCode: "USD" } });

    const native = JSON.parse(await readFile(join(home, "models.json"), "utf8"));
    expect(native.providers["independent-cn"]).toMatchObject({ baseUrl: endpoint, apiKey: "$INDEPENDENT_CN_KEY", models: [{ id: model.id }] });
    expect(native.providers["independent-cn"].models[0]).not.toHaveProperty("cost");
    expect(native.providers["independent-cn"]).not.toHaveProperty("catalogPresetId");
  });

  it("uses Pi's null thinking-map sentinel and environment-only override headers", async () => {
    const home = await mkdtemp(join(tmpdir(), "joko-pi-catalog-overrides-"));
    const result = await provisionManagedCatalog(home, [
      {
        id: "gateway",
        baseUrl: "https://gateway.example/v1",
        api: "openai-completions",
        apiKeyEnv: "JOKO_GATEWAY_KEY",
        models: [{ id: "model-a", reasoning: true, thinkingLevelMap: { off: "off", low: "low", high: null } }],
        modelOverrides: {
          "built-in": { headers: { "x-tenant-key": { env: "JOKO_TENANT_KEY" } } }
        }
      }
    ]);
    const models = await readFile(join(home, "models.json"), "utf8");
    expect(models).toContain('"high": null');
    expect(models).toContain('"x-tenant-key": "$JOKO_TENANT_KEY"');
    expect(result.models[0]?.thinkingLevels).toEqual(["off", "minimal", "low", "medium"]);
    expect(result.secretEnvironmentNames).toContain("JOKO_TENANT_KEY");
  });

  it("matches Pi's canonical thinking-level defaults and extended-level opt in", () => {
    expect(supportedPiThinkingLevels(true)).toEqual(["off", "minimal", "low", "medium", "high"]);
    expect(supportedPiThinkingLevels(true, {
      off: null,
      minimal: "minimal",
      low: null,
      medium: null,
      high: "high",
      xhigh: "xhigh",
      max: null,
      future: "future"
    })).toEqual(["minimal", "high", "xhigh"]);
    expect(supportedPiThinkingLevels(false, { xhigh: "xhigh", max: "max" })).toEqual([]);
  });

  it("rejects relative compaction thresholds outside the public 50 through 95 range", async () => {
    const home = await mkdtemp(join(tmpdir(), "joko-pi-catalog-threshold-"));
    await expect(provisionManagedCatalog(home, [], {
      compaction: { thresholdPercent: 49 }
    })).rejects.toMatchObject({ publicError: { code: "PI_SETTINGS_INVALID_NUMBER" } });
    await expect(provisionManagedCatalog(home, [], {
      compaction: { thresholdPercent: 96 }
    })).rejects.toMatchObject({ publicError: { code: "PI_SETTINGS_INVALID_NUMBER" } });
  });

  it("projects host-owned model metadata without leaking it into models.json", async () => {
    const home = await mkdtemp(join(tmpdir(), "joko-pi-catalog-fast-"));
    const result = await provisionManagedCatalog(home, [{
      id: "gateway",
      baseUrl: "https://gateway.example/v1",
      api: "openai-responses",
      keyless: true,
      models: [
        { id: "bridge/priority", logicalId: "priority", supportsFastMode: true, supportsTools: false, defaultVisible: false },
        { id: "standard" }
      ]
    }]);
    expect(result.models).toEqual(expect.arrayContaining([
      expect.objectContaining({ modelId: "bridge/priority", logicalId: "priority", supportsFastMode: true, supportsTools: false, defaultVisible: false }),
      expect.objectContaining({ modelId: "standard", supportsFastMode: false, defaultVisible: true })
    ]));
    const serialized = await readFile(join(home, "models.json"), "utf8");
    expect(serialized).not.toContain("supportsFastMode");
    expect(serialized).not.toContain("supportsTools");
    expect(serialized).not.toContain("defaultVisible");
    expect(serialized).not.toContain("logicalId");
  });

  it("rejects duplicate providers and literal override credentials", async () => {
    const duplicateHome = await mkdtemp(join(tmpdir(), "joko-pi-catalog-duplicate-"));
    const provider = {
      id: "local",
      baseUrl: "http://127.0.0.1:11434/v1",
      api: "openai-completions" as const,
      keyless: true,
      models: [{ id: "model-a" }]
    };
    await expect(provisionManagedCatalog(duplicateHome, [provider, provider])).rejects.toMatchObject({
      publicError: { code: "PI_MODEL_DUPLICATE_PROVIDER" }
    });
    await expect(provisionManagedCatalog(
      await mkdtemp(join(tmpdir(), "joko-pi-catalog-credential-owner-collision-")),
      [{
        ...provider,
        id: "provider-a",
        keyless: undefined,
        apiKeyEnv: "SHARED_PROVIDER_SECRET"
      }, {
        ...provider,
        id: "provider-b",
        keyless: undefined,
        apiKeyEnv: "SHARED_PROVIDER_SECRET"
      }]
    )).rejects.toMatchObject({ publicError: { code: "PI_MODEL_AUTH_ENV_COLLISION" } });

    const secretHome = await mkdtemp(join(tmpdir(), "joko-pi-catalog-inline-secret-"));
    await expect(
      provisionManagedCatalog(secretHome, [
        {
          ...provider,
          modelOverrides: { "built-in": { headers: { authorization: "literal-bearer-value" } } }
        }
      ])
    ).rejects.toMatchObject({ publicError: { code: "PI_MODEL_INLINE_SECRET_DENIED" } });
  });

  it("requires encrypted transport for credentials outside loopback", async () => {
    const credentialed = {
      id: "remote",
      baseUrl: "http://models.example.test/v1",
      api: "openai-completions" as const,
      apiKeyEnv: "REMOTE_API_KEY",
      models: [{ id: "model-a" }]
    };
    await expect(provisionManagedCatalog(
      await mkdtemp(join(tmpdir(), "joko-pi-remote-http-secret-")),
      [credentialed]
    )).rejects.toMatchObject({ publicError: { code: "PI_MODEL_INSECURE_CREDENTIAL_TRANSPORT" } });

    await expect(provisionManagedCatalog(
      await mkdtemp(join(tmpdir(), "joko-pi-remote-http-keyless-")),
      [{ ...credentialed, apiKeyEnv: undefined, keyless: true }]
    )).resolves.toMatchObject({ models: [expect.objectContaining({ providerId: "remote" })] });

    await expect(provisionManagedCatalog(
      await mkdtemp(join(tmpdir(), "joko-pi-loopback-http-secret-")),
      [{ ...credentialed, baseUrl: "http://127.0.0.1:11434/v1" }]
    )).resolves.toMatchObject({ secretEnvironmentNames: ["REMOTE_API_KEY"] });

    await expect(provisionManagedCatalog(
      await mkdtemp(join(tmpdir(), "joko-pi-remote-https-secret-")),
      [{ ...credentialed, baseUrl: "https://models.example.test/v1" }]
    )).resolves.toMatchObject({ secretEnvironmentNames: ["REMOTE_API_KEY"] });
  });

  it("normalizes inherited /v1 gateway endpoints for native Gemini and Anthropic Messages models", async () => {
    expect(rootForV1Endpoint("https://gateway.example/proxy/v1/")).toBe("https://gateway.example/proxy");
    expect(rootForV1Endpoint("http://127.0.0.1:8080/v1")).toBe("http://127.0.0.1:8080");
    expect(rootForV1Endpoint("https://gateway.example/v1beta")).toBeUndefined();
    expect(rootForV1Endpoint("https://gateway.example/v1?tenant=one")).toBeUndefined();
    expect(rootForV1Endpoint("https://user:pass@gateway.example/v1")).toBeUndefined();

    const home = await mkdtemp(join(tmpdir(), "joko-pi-mixed-v1-gateway-"));
    await provisionManagedCatalog(home, [
      {
        id: "mixed-gateway",
        api: "openai-completions",
        baseUrl: "https://gateway.example/proxy/v1/",
        keyless: true,
        models: [
          { id: "native-gemini", api: "google-generative-ai" },
          { id: "native-claude", api: "anthropic-messages" },
          { id: "chat-default" },
          { id: "explicit-gemini", api: "google-generative-ai", baseUrl: "https://gateway.example/custom/v1" }
        ]
      },
      {
        id: "google-openai",
        api: "openai-completions",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai/",
        keyless: true,
        models: [{ id: "gemini-2.5-pro", api: "google-generative-ai" }]
      },
      {
        id: "google-v1",
        api: "openai-completions",
        baseUrl: "https://generativelanguage.googleapis.com/v1",
        keyless: true,
        models: [{ id: "gemini-2.5-pro", api: "google-generative-ai" }]
      },
      {
        id: "custom-path-gateway",
        api: "openai-completions",
        baseUrl: "https://gateway.example/v1",
        requestPath: "/custom",
        keyless: true,
        models: [
          { id: "gemini", api: "google-generative-ai" },
          { id: "claude", api: "anthropic-messages" }
        ]
      }
    ]);
    const { providers } = JSON.parse(await readFile(join(home, "models.json"), "utf8"));
    expect(providers["mixed-gateway"].models[0].baseUrl).toBe("https://gateway.example/proxy/v1beta");
    expect(providers["mixed-gateway"].models[1].baseUrl).toBe("https://gateway.example/proxy");
    expect(providers["mixed-gateway"].models[2].baseUrl).toBeUndefined();
    expect(providers["mixed-gateway"].models[3].baseUrl).toBe("https://gateway.example/custom/v1");
    expect(providers["google-openai"].models[0].baseUrl).toBe("https://generativelanguage.googleapis.com/v1beta");
    expect(providers["google-v1"].models[0].baseUrl).toBeUndefined();
    expect(providers["custom-path-gateway"].models[0].baseUrl).toBeUndefined();
    expect(providers["custom-path-gateway"].models[1].baseUrl).toBeUndefined();
  });

  it("uses the selected Google wire protocol and only bounds tool IDs on configured Chat routes", async () => {
    const home = await mkdtemp(join(tmpdir(), "joko-pi-google-chat-routes-"));
    const google = {
      id: "google-wire",
      api: "google-generative-ai" as const,
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      keyless: true,
      models: [
        { id: "inherited-chat", api: "openai-completions" as const },
        { id: "model-chat", api: "openai-completions" as const, baseUrl: "https://GENERATIVELANGUAGE.googleapis.com/v1/" },
        { id: "model-native", baseUrl: "https://generativelanguage.googleapis.com/v1/openai/" }
      ]
    };
    const openai = {
      id: "official-openai",
      api: "openai-completions" as const,
      baseUrl: "https://api.openai.com/v1/",
      keyless: true,
      models: [{ id: "bounded" }, { id: "opaque", compat: { maxToolCallIdLength: null } }]
    };
    await provisionManagedCatalog(home, [
      google,
      { ...google, id: "google-explicit-path", requestPath: "/custom" },
      openai,
      { ...openai, id: "openai-explicit-path", requestPath: "/custom" },
      { ...openai, id: "external-gateway", baseUrl: "https://gateway.example/v1", models: [
        { id: "opaque" }, { id: "bounded", compat: { maxToolCallIdLength: 64 } }
      ] }
    ]);
    const runtime = await ModelRuntime.create({ modelsPath: join(home, "models.json"), modelsStorePath: join(home, "library"),
      allowModelNetwork: false, refreshOnCreate: false,
      credentials: { read: async () => undefined, list: async () => [], modify: async () => undefined, delete: async () => {} } });
    for (const [id, version] of [["inherited-chat", "v1beta"], ["model-chat", "v1"]] as const) {
      const model = runtime.getModel("google-wire", id)!;
      expect(model).toMatchObject({
        api: "openai-completions",
        baseUrl: "https://generativelanguage.googleapis.com/" + version + "/openai",
        compat: { supportsStore: false }
      });
      expect(model.compat ?? {}).not.toHaveProperty("maxToolCallIdLength");
    }
    expect(runtime.getModel("google-wire", "model-native")).toMatchObject({
      api: "google-generative-ai", baseUrl: "https://generativelanguage.googleapis.com/v1"
    });
    const explicitGoogle = runtime.getModel("google-explicit-path", "inherited-chat")!;
    expect(explicitGoogle.baseUrl).toBe(google.baseUrl);
    expect(explicitGoogle.compat ?? {}).not.toHaveProperty("supportsStore");
    expect(runtime.getModel("official-openai", "bounded")).toMatchObject({ compat: { maxToolCallIdLength: 64 } });
    expect(runtime.getModel("official-openai", "opaque")).toMatchObject({ compat: { maxToolCallIdLength: null } });
    expect(runtime.getModel("openai-explicit-path", "bounded")!.compat ?? {}).not.toHaveProperty("maxToolCallIdLength");
    expect(runtime.getModel("external-gateway", "bounded")).toMatchObject({ compat: { maxToolCallIdLength: 64 } });
    expect(runtime.getModel("external-gateway", "opaque")!.compat ?? {}).not.toHaveProperty("maxToolCallIdLength");
  });

  it("derives Copilot model discovery URLs and client headers for GitHub Enterprise tenants", async () => {
    expect(copilotModelsUrl("https://copilot-api.acme.ghe.com")?.href).toBe("https://copilot-api.acme.ghe.com/models");
    expect(copilotModelsUrl("https://COPILOT-API.acme-corp-1.ghe.com/v1/")?.href).toBe("https://copilot-api.acme-corp-1.ghe.com/models");
    expect(copilotModelsUrl("https://api.individual.githubcopilot.com")?.href).toBe("https://api.individual.githubcopilot.com/models");
    for (const invalid of [
      "https://copilot-api.acme.ghe.com.evil.test",
      "https://copilot-api.a.b.ghe.com",
      "https://copilot-api.-acme.ghe.com",
      "http://copilot-api.acme.ghe.com",
      "https://copilot-api.acme.ghe.com:8443",
      "https://copilot-api.acme.ghe.com/custom"
    ]) {
      expect(copilotModelsUrl(invalid)).toBeUndefined();
    }
    const home = await mkdtemp(join(tmpdir(), "joko-pi-ghe-copilot-"));
    await provisionManagedCatalog(home, [{
      id: "ghe-copilot",
      api: "openai-completions",
      baseUrl: "https://copilot-api.acme.ghe.com",
      keyless: true,
      models: [{ id: "gpt-test" }]
    }]);
    const { providers } = JSON.parse(await readFile(join(home, "models.json"), "utf8"));
    expect(providers["ghe-copilot"].models[0].headers).toMatchObject({ "copilot-integration-id": "vscode-chat" });
  });

  it("projects discovered tokenQuote rates for Codex and Claude Code including loopback HTTP gateways while rejecting non-loopback HTTP quotes", async () => {
    const claudeProvider = {
      id: "openrouter-claude",
      api: "anthropic-messages" as const,
      baseUrl: "https://openrouter.ai/api",
      apiKeyEnv: "JOKO_TEST_KEY",
      models: [{
        id: "custom/unlisted-sonnet",
        metadataOverrides: [],
        discoveredMetadata: {
          tokenQuote: {
            baseUrl: "https://openrouter.ai/api/v1/",
            prices: { input: 2.5, output: 12.5, cacheRead: 0.25 }
          }
        }
      }]
    };
    const projectedClaude = piProviderModel(claudeProvider, claudeProvider.models[0]!, "anthropic-messages");
    expect(projectedClaude).toMatchObject({
      cost: { input: 2.5, output: 12.5, cacheRead: 0.25 },
      pricing: { source: "upstream", currencyCode: "USD", cacheReadAvailable: true, cacheWriteAvailable: false }
    });
    expect(piProviderModel(claudeProvider, claudeProvider.models[0]!)).toMatchObject({
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
    });

    const home = await mkdtemp(join(tmpdir(), "joko-pi-loopback-quote-"));
    await expect(provisionManagedCatalog(home, [{
      id: "magpie-local",
      api: "openai-responses",
      baseUrl: "http://127.0.0.1:8080/v1",
      keyless: true,
      models: [{
        id: "magpie-chat",
        metadataOverrides: [],
        discoveredMetadata: {
          tokenQuote: {
            baseUrl: "http://127.0.0.1:8080/v1/",
            prices: { input: 1, output: 4 }
          }
        }
      }]
    }])).resolves.toMatchObject({
      models: [expect.objectContaining({ modelId: "magpie-chat" })]
    });

    await expect(provisionManagedCatalog(home, [{
      id: "remote-http-invalid",
      api: "openai-responses",
      baseUrl: "https://gateway.example.test/v1",
      keyless: true,
      models: [{
        id: "bad-quote",
        metadataOverrides: [],
        discoveredMetadata: {
          tokenQuote: {
            baseUrl: "http://gateway.example.test/v1/",
            prices: { input: 1, output: 4 }
          }
        }
      }]
    }])).rejects.toThrow(/invalid discovery metadata/i);
  });
});
