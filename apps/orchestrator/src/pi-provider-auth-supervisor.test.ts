import { readFile } from "node:fs/promises";
import { makeTestDirectory } from "./test-paths.js";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { OperationalStore } from "@joko/store";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import {
  CredentialManager,
  ProviderAuthGenerationConflictError,
  ProviderAuthUnsupportedError,
  ProviderCatalogManager
} from "./credential-manager.js";
import { CredentialVault } from "./credential-vault.js";
import {
  PiProviderAuthCredentialCommitStartedError,
  PiProviderAuthSupervisor,
  nativeThinkingLevels,
  supportsProviderAccountUsage,
  type PiAuthInteraction,
  type PiApiKeyCredential,
  type PiCredentialStore,
  type PiOAuthCredential,
  type PiProviderAuthPromptKind,
  type PiProviderAuthPromptRecord,
  type PiProviderAuthFlowState,
  type PiProviderAuthRuntime
} from "./pi-provider-auth-supervisor.js";
import { PROVIDER_ACCOUNT_USAGE_CAPABILITY } from "./provider-account-usage.js";

const NOW = 1_800_000_000_000;

describe("nativeThinkingLevels", () => {
  it("matches Pi defaults and partial-map null/extended semantics", () => {
    expect(nativeThinkingLevels(false, { max: "max" })).toEqual([]);
    expect(nativeThinkingLevels(true, undefined)).toEqual(["off", "minimal", "low", "medium", "high"]);
    expect(nativeThinkingLevels(true, {})).toEqual(["off", "minimal", "low", "medium", "high"]);
    expect(nativeThinkingLevels(true, {
      off: null,
      low: null,
      high: "provider-high",
      xhigh: null,
      max: "provider-max"
    })).toEqual(["minimal", "medium", "high", "max"]);
  });
});

describe("supportsProviderAccountUsage", () => {
  const provider = (input: { readonly subscription: boolean; readonly apis: readonly string[]; readonly id?: string }) => ({
    id: input.id ?? "renamed-subscription-provider",
    getModels: () => input.apis.map((api, index) => ({
      id: `model-${index}`,
      api,
      contextWindow: 128_000,
      maxTokens: 16_000
    })),
    auth: {
      oauth: {
        isSubscription: input.subscription,
        refresh: async (credential: PiOAuthCredential) => credential
      }
    }
  });

  it("keeps the existing runtime protocol qualification for WHAM", () => {
    expect(supportsProviderAccountUsage(provider({
      subscription: true,
      apis: ["openai-codex-responses"]
    }))).toBe(true);
    expect(supportsProviderAccountUsage(provider({
      subscription: false,
      apis: ["openai-codex-responses"]
    }))).toBe(false);
    expect(supportsProviderAccountUsage(provider({
      subscription: true,
      apis: ["openai-codex-responses", "openai-responses"]
    }))).toBe(false);
  });
  it("adopts the xAI quota surface only for the published subscription model protocol", () => {
    expect(supportsProviderAccountUsage(provider({ id: "xai", subscription: true, apis: ["openai-responses"] }))).toBe(true);
    expect(supportsProviderAccountUsage(provider({ id: "xai", subscription: false, apis: ["openai-responses"] }))).toBe(false);
    expect(supportsProviderAccountUsage(provider({ subscription: true, apis: ["openai-responses"] }))).toBe(false);
  });
});

async function fixture(providerId = "openai-codex", seedManagedProvider = true, managedProviderEnabled = true, now = () => NOW) {
  const root = await makeTestDirectory(join(tmpdir(), "joko-pi-provider-auth-"));
  const vault = await CredentialVault.open(join(root, "vault.key"));
  const credentials = new CredentialManager({
    vault,
    storagePath: join(root, "credential-records.json"),
    now
  });
  await credentials.initialize();
  const store = new OperationalStore(join(root, "orchestrator.db"), { now });
  onTestFinished(() => store.close());
  const providers = new ProviderCatalogManager({ store, credentials, nativeBackendId: "managed-runtime", now });
  providers.initialize();
  if (seedManagedProvider) await providers.upsert({
    backendId: "managed-runtime", credentialOrigin: "",
    provider: {
      id: providerId,
      api: "openai-responses",
      models: [{ id: "native-model", contextWindow: 128_000, maxTokens: 16_000 }]
    },
    displayName: "Native subscription",
    kind: "subscription",
    credentialBindings: {},
    enabled: managedProviderEnabled,
    supportsLogin: true,
    supportsLogout: true,
    supportsRefresh: true
  });
  return { root, credentials, store, providers, providerId };
}

class FakePiRuntime implements PiProviderAuthRuntime {
  readonly #credentials: PiCredentialStore;
  readonly #providerId: string;
  readonly #loginGate = deferred<void>();
  readonly selections: string[] = [];
  refreshCount = 0;
  refreshFailuresRemaining = 0;

  constructor(credentials: PiCredentialStore, providerId: string) {
    this.#credentials = credentials;
    this.#providerId = providerId;
  }

  getProviders() {
    return [{
      id: this.#providerId,
      name: "Fake native subscription",
      getModels: () => [
        { id: "native-model", api: "openai-responses", contextWindow: 128_000, maxTokens: 16_000 },
        ...(this.refreshCount === 0
          ? []
          : [{ id: "refreshed-native-model", api: "openai-responses", contextWindow: 256_000, maxTokens: 32_000 }])
      ],
      refreshModels: async () => undefined,
      auth: {
        oauth: {
          isSubscription: true,
          refresh: async (credential: PiOAuthCredential, signal: AbortSignal): Promise<PiOAuthCredential> => {
            signal.throwIfAborted();
            return {
              ...credential,
              access: "access-token-after-refresh",
              refresh: "refresh-token-after-refresh",
              expires: NOW + 2 * 60 * 60_000
            };
          }
        }
      }
    }];
  }

  getProvider(providerId: string) {
    return this.getProviders().find((provider) => provider.id === providerId);
  }

  async login(providerId: string, type: "oauth", interaction: PiAuthInteraction): Promise<PiOAuthCredential> {
    expect(providerId).toBe(this.#providerId);
    expect(type).toBe("oauth");
    const selection = await interaction.prompt({
      type: "select",
      message: "Select native login method",
      options: [
        { id: "browser", label: "Browser login" },
        { id: "device_code", label: "Device code login" }
      ]
    });
    this.selections.push(selection);
    if (selection === "device_code") {
      interaction.notify({
        type: "device_code",
        userCode: "ABCD-EFGH",
        verificationUri: "https://login.example.test/device",
        expiresInSeconds: 300
      });
    } else {
      interaction.notify({ type: "auth_url", url: "https://login.example.test/authorize?state=public-flow-state" });
    }
    await waitForGate(this.#loginGate, interaction.signal);
    const credential: PiOAuthCredential = {
      type: "oauth",
      access: "access-token-never-public",
      refresh: "refresh-token-never-public",
      expires: NOW + 60 * 60_000,
      accountId: "account-public-metadata"
    };
    await this.#credentials.modify(providerId, async () => credential, { signal: interaction.signal });
    return credential;
  }

  async logout(providerId: string, options?: { readonly signal?: AbortSignal }): Promise<void> {
    await this.#credentials.delete(providerId, options);
  }

  async refresh(): Promise<{ readonly aborted: false; readonly errors: ReadonlyMap<string, Error> }> {
    this.refreshCount += 1;
    if (this.refreshFailuresRemaining > 0) {
      this.refreshFailuresRemaining -= 1;
      return { aborted: false, errors: new Map([[this.#providerId, new Error("private upstream failure")]]) };
    }
    return { aborted: false, errors: new Map() };
  }

  completeLogin(): void {
    this.#loginGate.resolve();
  }
}

class FakeApiKeyRuntime implements PiProviderAuthRuntime {
  readonly #credentials: PiCredentialStore;
  readonly #providerId: string;
  readonly selections: string[] = [];

  constructor(credentials: PiCredentialStore, providerId = "amazon-bedrock") {
    this.#credentials = credentials;
    this.#providerId = providerId;
  }

  getProviders() {
    return [{
      id: this.#providerId,
      name: "Native ambient Provider",
      getModels: () => [{
        id: "native-ambient-model",
        api: "bedrock-converse-stream",
        contextWindow: 128_000,
        maxTokens: 16_000
      }],
      auth: { apiKey: { name: "AWS credentials" } }
    }];
  }

  getProvider(providerId: string) {
    return this.getProviders().find((provider) => provider.id === providerId);
  }

  async login(providerId: string, type: "api_key" | "oauth", interaction: PiAuthInteraction): Promise<PiApiKeyCredential> {
    expect(providerId).toBe(this.#providerId);
    expect(type).toBe("api_key");
    const selection = await interaction.prompt({
      type: "select",
      message: "Select native credential source",
      options: [
        { id: "aws-profile", label: "AWS profile" },
        { id: "credential-chain", label: "Ambient credential chain" }
      ]
    });
    this.selections.push(selection);
    const credential: PiApiKeyCredential = selection === "aws-profile"
      ? {
        type: "api_key",
        env: {
          AWS_PROFILE: await interaction.prompt({ type: "text", message: "AWS profile" })
        }
      }
      : { type: "api_key" };
    await this.#credentials.modify(providerId, async () => credential, { signal: interaction.signal });
    return credential;
  }

  async logout(providerId: string, options?: { readonly signal?: AbortSignal }): Promise<void> {
    await this.#credentials.delete(providerId, options);
  }
}

describe("PiProviderAuthSupervisor", () => {
  it("activates a metadata-only managed refresh and leaves an identical catalog generation alone", async () => {
    const { root, store, providers } = await fixture("unused", false);
    await providers.upsert({ backendId: "managed-runtime", credentialOrigin: "", displayName: "Local", enabled: true,
      kind: "local_keyless", credentialBindings: {}, supportsLogin: false, supportsLogout: false, supportsRefresh: false,
      provider: { id: "local", baseUrl: "http://127.0.0.1:11434/v1", api: "openai-completions", keyless: true, models: [{ id: "seed" }] } });
    const discover = providers.discoverProviderModels.bind(providers);
    await discover("managed-runtime", "local", (async () => Response.json({ data: [
      { id: "same", context_window: 128_000, input_modalities: ["text", "image"] }
    ] })) as typeof fetch);
    const spy = vi.spyOn(providers, "discoverProviderModels").mockImplementation((backendId, providerId) => discover(backendId, providerId,
      (async () => Response.json({ data: [{ id: "same", context_window: 256_000, supports_image_input: false }] })) as typeof fetch));
    let activations = 0;
    let activeHome = "";
    const supervisor = await PiProviderAuthSupervisor.create({ store, backendId: "managed-runtime", providers, now: () => NOW,
      runtimeFactory: async credentials => new FakePiRuntime(credentials, "unused"), refreshPiGeneration: async () => {
        activations += 1;
        activeHome = (await providers.createPiGenerationSnapshot({ snapshotsRoot: join(root, "generations") })).agentHome;
      } });
    try {
      await expect(supervisor.refreshModelCatalogs({ providerId: "local", automatic: false })).resolves.toMatchObject({
        refreshedProviderIds: ["local"], addedModelCount: 0
      });
      expect(activations).toBe(1);
      expect(JSON.parse(await readFile(join(activeHome, "models.json"), "utf8")).providers.local.models[0])
        .toMatchObject({ id: "same", contextWindow: 256_000, input: ["text"] });
      await supervisor.refreshModelCatalogs({ providerId: "local", automatic: false });
      expect(activations).toBe(1);
    } finally { spy.mockRestore(); await supervisor.close(); store.close(); }
  });

  it("refreshes a native model source, activates the new catalog, and exposes its capability", async () => {
    const { store, providers, providerId } = await fixture();
    let runtime!: FakePiRuntime;
    let generationRefreshes = 0;
    const supervisor = await PiProviderAuthSupervisor.create({
      store,
      backendId: "managed-runtime",
      providers,
      now: () => NOW,
      refreshPiGeneration: async () => { generationRefreshes += 1; },
      runtimeFactory: async (credentialStore) => (runtime = new FakePiRuntime(credentialStore, providerId))
    });

    expect(supervisor.supportsModelRefresh(providerId)).toBe(true);
    await expect(supervisor.refreshModelCatalogs({ providerId, automatic: false })).resolves.toEqual({
      refreshedProviderIds: [providerId],
      skippedProviderIds: [],
      addedModelCount: 0
    });
    expect(runtime.refreshCount).toBe(1);
    expect(supervisor.listNativeModels().map((model) => model.modelId)).toContain("refreshed-native-model");
    expect(generationRefreshes).toBe(1);
    expect(providers.get("managed-runtime", providerId).supportsModelRefresh).toBe(true);
    await supervisor.close();
    store.close();
  });

  it("applies success and failure cooldowns to automatic refresh without surfacing source errors", async () => {
    const { store, providers, providerId } = await fixture();
    let now = NOW;
    let runtime!: FakePiRuntime;
    let generationRefreshes = 0;
    const supervisor = await PiProviderAuthSupervisor.create({
      store,
      backendId: "managed-runtime",
      providers,
      now: () => now,
      refreshPiGeneration: async () => { generationRefreshes += 1; },
      runtimeFactory: async (credentialStore) => (runtime = new FakePiRuntime(credentialStore, providerId))
    });
    providers.setNativeAuthenticationState(providerId, "not_required");
    runtime.refreshFailuresRemaining = 1;

    await expect(supervisor.refreshModelCatalogs({ automatic: true })).resolves.toEqual({
      refreshedProviderIds: [],
      skippedProviderIds: [providerId],
      addedModelCount: 0
    });
    expect(runtime.refreshCount).toBe(1);
    await supervisor.refreshModelCatalogs({ automatic: true });
    expect(runtime.refreshCount).toBe(1);

    now += 5 * 60_000;
    await supervisor.refreshModelCatalogs({ automatic: true });
    expect(runtime.refreshCount).toBe(2);
    expect(generationRefreshes).toBe(1);
    await supervisor.refreshModelCatalogs({ automatic: true });
    expect(runtime.refreshCount).toBe(2);

    now += 30 * 60_000;
    await supervisor.refreshModelCatalogs({ automatic: true });
    expect(runtime.refreshCount).toBe(3);
    expect(generationRefreshes).toBe(2);
    await supervisor.close();
    store.close();
  });

  it("binds MiniMax Plan discovery to the encrypted device grant across restart, refresh and logout", async () => {
    const { store, root, credentials, providers } = await fixture("unused", false, true, Date.now);
    const id = "minimax-cn-plan";
    const clientId = "registered-owner-public-client";
    vi.stubEnv("JOKO_MINIMAX_CN_OAUTH_CLIENT_ID", clientId);
    vi.stubEnv("JOKO_MINIMAX_OAUTH_CLIENT_ID", undefined);
    const requests: { url: string; fields: URLSearchParams }[] = [];
    let flashMetadata: Record<string, unknown> = {};
    let planMaximum: number | undefined = 640_000;
    const modelQueries: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      expect(init.redirect).toBe("error");
      if (String(url) === "https://api.minimaxi.com/anthropic/v1/models") {
        modelQueries.push(new Headers(init.headers).get("authorization") ?? "");
        return Response.json({ data: [
          { id: "MiniMax-M2.7", context_window: 204_800, supports_image_input: false },
          { id: "MiniMax-M2.7-highspeed", max_context_window: planMaximum },
          { id: "DeepSeek-Flash", context_window: 128_000, max_output_tokens: 16_384, ...flashMetadata }
        ] });
      }
      const fields = new URLSearchParams(init.body as string);
      requests.push({ url, fields });
      if (url === "https://api.minimaxi.com/oauth/code") return Response.json({
        state: fields.get("state"), user_code: "CODE-FOR-OWNER", verification_uri: "https://platform.minimaxi.com/verify",
        expired_in: 300, interval: 2000
      });
      if (url !== "https://api.minimaxi.com/oauth/token") throw new Error("Unexpected request");
      return Response.json({ status: "success", access_token: "account-token-" + requests.length,
        ...(fields.has("refresh_token") ? {} : { refresh_token: "private-refresh-value" }), expired_in: Date.now() + 3_600_000 });
    });
    onTestFinished(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
    const create = (catalog: ProviderCatalogManager) => PiProviderAuthSupervisor.create({
      store, backendId: "managed-runtime", providers: catalog, refreshPiGeneration: async () => undefined
    });
    const supervisor = await create(providers);
    onTestFinished(() => supervisor.close());
    expect(providers.get("managed-runtime", id)).toMatchObject({ kind: "oauth", authenticationState: "signed_out", loginMethods: ["device_code"] });
    await expect(supervisor.beginLogin(id, "oauth_browser")).rejects.toBeInstanceOf(ProviderAuthUnsupportedError);
    await expect(supervisor.beginLogin(id, "api_key")).rejects.toBeInstanceOf(ProviderAuthUnsupportedError);
    const plan = (runtime: PiProviderAuthSupervisor) => runtime.listNativeModels().filter(m => m.providerId === id);
    expect(plan(supervisor)).toEqual([]);
    expect(supervisor.listNativeModels().find(m => m.providerId === "minimax-cn" && m.modelId === "MiniMax-M2.7"))
      .toMatchObject({ contextWindow: 204_800, supportsImages: false });
    const cancelled = await providers.beginLogin("minimax-plan", "device_code");
    const prompt = await expectFlowPrompt(supervisor, cancelled.opaqueFlowId, "text");
    expect(prompt.message).toContain("registered public OAuth client ID");
    supervisor.cancel(cancelled.opaqueFlowId);
    expect(requests).toEqual([]);
    const flow = await providers.beginLogin(id, "device_code");
    await vi.waitFor(() => expect(supervisor.getFlow(flow.opaqueFlowId)).toMatchObject({
      state: "pending", userCode: "CODE-FOR-OWNER", verificationUri: "https://platform.minimaxi.com/verify"
    }));
    expect(plan(supervisor)).toEqual([]);
    await vi.waitFor(() => expect(supervisor.getFlow(flow.opaqueFlowId)?.state).toBe("completed"), { timeout: 8000 });
    expect(requests.map(request => request.fields.get("client_id"))).toEqual([clientId, clientId]);
    expect(requests[1]!.fields.get("user_code")).toBe("CODE-FOR-OWNER");
    for (const modelId of ["MiniMax-M2.7", "MiniMax-M2.7-highspeed"]) expect(plan(supervisor).find(m => m.modelId === modelId))
      .toMatchObject({ contextWindow: 1_000_000, contextWindowMax: 1_000_000, maxOutputTokens: 524_288, supportsImages: true,
        declaredInputModalities: ["text", "image", "video"], declaredOutputModalities: ["text"], supportsTools: true,
        supportsFastMode: false, cost: {} });
    expect(supervisor.listNativeModels().some(m => m.providerId === "minimax-plan")).toBe(false);
    const flash = (runtime: PiProviderAuthSupervisor) => plan(runtime).find(model => model.modelId === "DeepSeek-Flash");
    expect(flash(supervisor)).toBeUndefined();
    expect(await supervisor.refreshModelCatalogs({ providerId: id, automatic: false })).toMatchObject({ addedModelCount: 1 });
    expect(modelQueries).toEqual(["Bearer account-token-2"]);
    const highspeed = (runtime: PiProviderAuthSupervisor) => plan(runtime).find(model => model.modelId === "MiniMax-M2.7-highspeed");
    expect(highspeed(supervisor)).toMatchObject({ contextWindow: 640_000, contextWindowMax: 640_000, maxOutputTokens: 524_288,
      declaredInputModalities: ["text", "image", "video"], supportsTools: true, supportsImages: true, cost: {} });
    expect(flash(supervisor)).toMatchObject({ contextWindow: 128_000, maxOutputTokens: 16_384,
      thinkingLevels: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "high" });
    const generation = await providers.createPiGenerationSnapshot({ snapshotsRoot: join(root, "plan-generations") });
    expect(generation.nativeAuthenticatedProviderIds).toContain(id);
    const current = supervisor.loadNativeAuth({ providerIds: [id], expectedCatalogGeneration: generation.catalogGeneration }).credentials[id]!;
    expect(current).toMatchObject({ type: "oauth", deviceSource: { providerId: id, clientId, tokenUrl: "https://api.minimaxi.com/oauth/token" } });
    for (const value of ["account-token-", "private-refresh-value", clientId, requests[1]!.fields.get("code_verifier")!]) {
      expect(value.length).toBeGreaterThan(0);
      expect(stringify([store.listSettings(), generation, supervisor.listNativeModels()])).not.toContain(value);
      expect(await readFile(join(root, "credential-records.json"), "utf8")).not.toContain(value);
    }
    await expect(supervisor.persistNativeAuth({ providerId: id, expectedCatalogGeneration: providers.generation,
      credential: { ...current, deviceSource: { ...(current as PiOAuthCredential).deviceSource as object,
        tokenUrl: "https://api.minimax.io/oauth/token" } } })).rejects.toThrow(/leased device authorization/u);
    await supervisor.close();
    const reloaded = new ProviderCatalogManager({ store, credentials, nativeBackendId: "managed-runtime" });
    reloaded.initialize();
    const next = await create(reloaded);
    onTestFinished(() => next.close());
    expect(plan(next).find(m => m.modelId === "MiniMax-M2.7")?.contextWindow).toBe(1_000_000);
    expect(flash(next)?.defaultEffort).toBe("high");
    expect(highspeed(next)).toMatchObject({ contextWindow: 640_000, contextWindowMax: 640_000 });
    planMaximum = 1_500_000;
    flashMetadata = { supported_efforts: ["low", "medium"], default_effort: "low" };
    await next.refreshModelCatalogs({ providerId: id, automatic: false });
    expect(flash(next)).toMatchObject({ thinkingLevels: ["low", "medium"], defaultEffort: "low" });
    expect(highspeed(next)).toMatchObject({ contextWindow: 1_000_000, contextWindowMax: 1_000_000 });
    planMaximum = undefined;
    flashMetadata = { reasoning: false };
    await next.refreshModelCatalogs({ providerId: id, automatic: false });
    expect(flash(next)?.thinkingLevels).toEqual([]);
    expect(highspeed(next)).toMatchObject({ contextWindow: 1_000_000, contextWindowMax: 1_000_000 });
    expect(flash(next)?.defaultEffort).toBeUndefined();
    await reloaded.refreshCredential(id);
    expect(requests.at(-1)?.fields.get("refresh_token")).toBe("private-refresh-value");
    expect(next.loadNativeAuth({ providerIds: [id], expectedCatalogGeneration: reloaded.generation }).credentials[id])
      .toMatchObject({ access: "account-token-3", refresh: "private-refresh-value", deviceSource: (current as PiOAuthCredential).deviceSource });
    await expect(next.persistNativeAuth({ providerId: id, credential: current, expectedCatalogGeneration: generation.catalogGeneration }))
      .rejects.toBeInstanceOf(ProviderAuthGenerationConflictError);
    await reloaded.logout(id);
    expect(plan(next)).toEqual([]);
    await expect(next.persistNativeAuth({ providerId: id, credential: current, expectedCatalogGeneration: reloaded.generation }))
      .rejects.toThrow(/leased device authorization/u);
    expect(reloaded.readNativeCredential(id)).toBeUndefined();
  }, 30_000);

  it("uses the registered Nous device scope and header-only refresh and discards a late directory after logout", async () => {
    const { store, providers } = await fixture("unused", false, true, Date.now);
    const id = "nous-portal";
    const requests: { url: string; fields: URLSearchParams; headers: Headers }[] = [];
    const pending = deferred<Response>();
    let holdDiscovery = false;
    vi.stubEnv("JOKO_NOUS_OAUTH_CLIENT_ID", undefined);
    vi.stubGlobal("fetch", async (raw: string | URL, init: RequestInit) => {
      const url = String(raw);
      const fields = new URLSearchParams(init.body as string);
      requests.push({ url, fields, headers: new Headers(init.headers) });
      if (url === "https://portal.nousresearch.com/api/oauth/device/code") return Response.json({
        user_code: "SHOW-ME", device_code: "do-not-show", verification_uri: "https://portal.nousresearch.com/verify",
        expires_in: 300, interval: 1
      });
      if (url === "https://portal.nousresearch.com/api/oauth/token") return Response.json({
        access_token: "invocation-" + requests.length, refresh_token: "rotate-" + requests.length, expires_in: 3_600, scope: "inference:invoke"
      });
      if (url === "https://inference-api.nousresearch.com/v1/models") {
        if (holdDiscovery) return pending.promise;
        return Response.json({ data: [
          { id: "group/chat", name: "Portal Chat", context_length: 262_144, max_output_tokens: 8192,
            architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
            pricing: { prompt: "0.000002", completion: "0.000003" } },
          { id: "group/voice", architecture: { output_modalities: ["speech"] } },
          { id: "group/vectors", mode: "embedding" }
        ] });
      }
      throw new Error("Unexpected request");
    });
    onTestFinished(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
    const supervisor = await PiProviderAuthSupervisor.create({ store, backendId: "managed-runtime", providers, refreshPiGeneration: async () => undefined });
    onTestFinished(() => supervisor.close());
    const models = () => supervisor.listNativeModels().filter(m => m.providerId === id);
    expect(models()).toEqual([]);
    const flow = await providers.beginLogin(id, "device_code");
    const prompt = await expectFlowPrompt(supervisor, flow.opaqueFlowId, "text");
    supervisor.submitInput({ flowId: flow.opaqueFlowId, promptId: prompt.promptId,
      connectionId: "settings", answer: { case: "text", text: "own-portal-registration" } });
    await vi.waitFor(() => expect(supervisor.getFlow(flow.opaqueFlowId)?.userCode).toBe("SHOW-ME"));
    expect(stringify(supervisor.getFlow(flow.opaqueFlowId))).not.toContain("do-not-show");
    await vi.waitFor(() => expect(supervisor.getFlow(flow.opaqueFlowId)?.state).toBe("completed"), { timeout: 8000 });
    expect(Object.fromEntries(requests[0]!.fields)).toEqual({ client_id: "own-portal-registration", scope: "inference:invoke" });
    expect(Object.fromEntries(requests[1]!.fields)).toEqual({ client_id: "own-portal-registration",
      grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: "do-not-show" });
    expect(requests[2]?.headers.get("authorization")).toBe("Bearer invocation-2");
    expect(models()).toEqual([expect.objectContaining({ modelId: "group/chat", displayName: "Portal Chat", api: "openai-completions",
      contextWindow: 262_144, maxOutputTokens: 8192, supportsImages: true, cost: { input: 2, output: 3 } })]);
    await providers.refreshCredential(id);
    expect(requests[3]!.fields.has("refresh_token")).toBe(false);
    expect(requests[3]!.headers.get("x-nous-refresh-token")).toBe("rotate-2");
    expect(requests[3]!.fields.get("grant_type")).toBe("refresh_token");
    expect((await supervisor.refreshModelCatalogs({ providerId: id, automatic: false })).refreshedProviderIds).toEqual([id]);
    expect(requests[4]!.headers.get("authorization")).toBe("Bearer invocation-4");
    for (const secret of ["do-not-show", "own-portal-registration", "rotate-2", "invocation-2", "rotate-4", "invocation-4"]) {
      expect(stringify([store.listSettings(), models()])).not.toContain(secret);
    }
    holdDiscovery = true;
    const refreshing = expect(supervisor.refreshModelCatalogs({ providerId: id, automatic: false })).rejects.toThrow(/could not be refreshed/u);
    await vi.waitFor(() => expect(requests).toHaveLength(6));
    await providers.logout(id);
    pending.resolve(Response.json({ data: [{ id: "late" }] }));
    await refreshing;
    expect(models()).toEqual([]);
    expect(stringify(store.listSettings())).not.toContain("group/chat");
  }, 30_000);

  it("seeds the authoritative installed Pi authentication registry without turning builtins into managed endpoints", async () => {
    const { root, store, providers } = await fixture("unused", false);
    const supervisor = await PiProviderAuthSupervisor.create({
      store,
      backendId: "managed-runtime",
      providers,
      now: () => NOW,
      refreshPiGeneration: async () => undefined
    });
    const nativeModels = supervisor.listNativeModels();
    expect(nativeModels.length).toBeGreaterThan(100);
    expect(new Set(nativeModels.map((model) => `${model.providerId}\0${model.modelId}`)).size).toBe(nativeModels.length);
    expect([...new Set(nativeModels.map((model) => model.providerId))]).toEqual(expect.arrayContaining([
      "anthropic",
      "google",
      "openai",
      "openai-codex"
    ]));
    expect(nativeModels.some((model) => model.supportsImages)).toBe(true);
    expect(nativeModels.some((model) => model.thinkingLevels.length > 0)).toBe(true);
    expect(nativeModels.some((model) => (model.cost.input ?? -1) > 0 && (model.cost.output ?? -1) > 0)).toBe(true);
    expect(nativeModels.some((model) => model.supportsFastMode === true)).toBe(true);
    expect(nativeModels.filter((model) => model.supportsFastMode === true).every((model) =>
      model.api === "openai-codex-responses"
      || (model.providerId === "openai" && model.modelId === "gpt-6-astra")
      || (model.providerId === "xai" && model.modelId === "grok-4.7"))).toBe(true);
    for (const [providerId, thinkingLevels] of [
      ["openai", ["low", "medium", "high", "xhigh", "max"]],
      ["openai-codex", ["low", "medium", "high", "xhigh", "max"]]
    ] as const) {
      expect(nativeModels.find((model) => model.providerId === providerId && model.modelId === "gpt-6-astra")).toMatchObject({
        contextWindow: providerId === "openai" ? 1_050_000 : 272_000,
        maxOutputTokens: 128_000,
        thinkingLevels,
        supportsFastMode: true,
        pricing: { source: "providerReference", fastModeMultiplier: 2, longContext: { inputTokenThreshold: 272_000 } }
      });
    }
    expect(nativeModels.find((model) => model.providerId === "kimi-coding" && model.modelId === "kimi-for-coding"))
      .toMatchObject({ displayName: "Kimi K2.8 Preview", contextWindow: 1_048_576, supportsImages: true,
        thinkingLevels: ["low", "high", "max"], defaultEffort: "max", cost: {} });
    expect(nativeModels.find((model) => model.providerId === "kimi-coding" && model.modelId === "kimi-for-coding")?.pricing).toBeUndefined();
    expect(nativeModels.some((model) => model.providerId === "deepseek" && model.modelId === "deepseek-v4-flash"))
      .toBe(false);
    expect(nativeModels.find((model) => model.providerId === "deepseek" && model.modelId === "deepseek-flash"))
      .toMatchObject({ contextWindow: 1_048_576, supportsImages: true, defaultEffort: "high",
        cost: { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 } });
    expect(nativeModels.find((model) => model.providerId === "xiaomi" && model.modelId === "mimo-v2.6-pro"))
      .toMatchObject({ contextWindow: 1_048_576, maxOutputTokens: 131_072, supportsImages: true,
        thinkingLevels: [], pricing: { currencyCode: "CNY" } });
    expect(nativeModels.some((model) => model.providerId === "xiaomi" && model.modelId === "mimo-v2.5")).toBe(false);
    expect(nativeModels.find((model) => model.providerId === "xiaomi-token-plan-cn" && model.modelId === "mimo-v2.6-pro"))
      .toMatchObject({ contextWindow: 1_048_576, maxOutputTokens: 131_072, supportsImages: true,
        thinkingLevels: [], pricing: { currencyCode: "CNY" } });
    expect(nativeModels.find((model) => model.providerId === "xai" && model.modelId === "grok-4.7"))
      .toMatchObject({ contextWindow: 500_000, supportsFastMode: true, defaultEffort: "high",
        pricing: { longContext: { inputTokenThreshold: 199_999, fastInputTokenThreshold: 200_000 } } });
    for (const model of nativeModels) {
      expect(model.api).not.toBe("");
      expect(model.contextWindow).toBeGreaterThan(0);
      expect(model.maxOutputTokens).toBeGreaterThan(0);
    }
    const native = providers.list().filter((provider) => provider.supportsLogin);
    expect(native.map((provider) => provider.provider.id)).toEqual(expect.arrayContaining([
      "amazon-bedrock",
      "anthropic",
      "azure",
      "github-copilot",
      "google-vertex",
      "kimi-coding",
      "openai-codex",
      "openrouter",
      "radius",
      "xai"
    ]));
    expect(providers.get("managed-runtime", "openai-codex")).toMatchObject({
      kind: "subscription",
      authenticationState: "signed_out",
      enabled: false,
      supportsLogin: true,
      supportsRefresh: true,
      supportsLogout: true
    });
    expect(providers.get("managed-runtime", "amazon-bedrock")).toMatchObject({
      kind: "api_key",
      authenticationState: "signed_out",
      enabled: false,
      supportsLogin: true,
      supportsRefresh: false,
      supportsLogout: true
    });
    expect(providers.get("managed-runtime", "openai-codex").capabilities?.has(PROVIDER_ACCOUNT_USAGE_CAPABILITY)).toBe(true);
    for (const providerId of ["amazon-bedrock", "azure", "google-vertex"]) {
      expect(providers.get("managed-runtime", providerId)).toMatchObject({
        kind: "api_key",
        authenticationState: "signed_out",
        supportsLogin: true,
        supportsRefresh: false,
        supportsLogout: true
      });
    }
    const snapshot = await providers.createPiGenerationSnapshot({ snapshotsRoot: join(root, "generations") });
    expect(snapshot.providers).toEqual([]);
    expect(snapshot.nativeAuthProviderIds).toEqual(expect.arrayContaining([
      "amazon-bedrock",
      "anthropic",
      "azure",
      "github-copilot",
      "google-vertex",
      "kimi-coding",
      "openai-codex",
      "openrouter",
      "radius",
      "xai"
    ]));
    expect(snapshot.nativeAuthenticatedProviderIds).toEqual([]);
    expect(snapshot.nativeAuthProviderIds).not.toContain("azure-openai-responses");
    expect(snapshot.environment).toEqual({});
    expect(JSON.parse(await readFile(join(snapshot.agentHome, "models.json"), "utf8"))).toEqual({ providers: {} });
    expect(supervisor.loadNativeAuth({
      providerIds: ["amazon-bedrock"],
      expectedCatalogGeneration: snapshot.catalogGeneration
    }).credentials).toEqual({});
    expect(stringify(store.listSettings())).not.toContain('"models"');
    await supervisor.close();
    store.close();
  });

  it("reopens the previous Azure Responses identity with its original scoped credential", async () => {
    const { root, store, credentials, providers } = await fixture("unused", false);
    const legacyId = "azure-openai-responses";
    await providers.registerNativeAuthProviders([{
      provider: { id: legacyId, models: [] }, kind: "api_key", displayName: "Azure OpenAI"
    }]);
    const credential = { type: "api_key", key: "previous-local-azure-fixture-key" };
    const original = await providers.writeNativeCredential({ providerId: legacyId, serializedCredential: JSON.stringify(credential) });
    const reopened = new ProviderCatalogManager({ store, credentials, nativeBackendId: "managed-runtime" });
    reopened.initialize();
    const supervisor = await PiProviderAuthSupervisor.create({ store, backendId: "managed-runtime", providers: reopened,
      refreshPiGeneration: async () => undefined });
    try {
      expect(reopened.get("managed-runtime", legacyId).authenticationState).toBe("authenticated");
      expect(reopened.get("managed-runtime", "azure").authenticationState).toBe("signed_out");
      expect(reopened.readNativeCredential(legacyId)?.descriptor.credentialReferenceId).toBe(original.credentialReferenceId);
      const snapshot = await reopened.createPiGenerationSnapshot({ snapshotsRoot: join(root, "azure-generations") });
      expect(snapshot.nativeAuthenticatedProviderIds).toEqual([legacyId]);
      expect(snapshot.providers).toEqual([]);
      expect(supervisor.loadNativeAuth({ providerIds: [legacyId, "azure"], expectedCatalogGeneration: snapshot.catalogGeneration }).credentials)
        .toEqual({ [legacyId]: credential });
      const models = supervisor.listNativeModels();
      expect(models).toContainEqual(expect.objectContaining({ providerId: legacyId, modelId: "gpt-4.1", api: "azure-openai-responses" }));
      expect(models.some(model => model.providerId === legacyId && model.api === "openai-completions")).toBe(false);
    } finally { await supervisor.close(); store.close(); }
  });

  it("returns a durable starting flow without waiting for Provider network discovery", async () => {
    const { store, providers, providerId } = await fixture();
    const networkGate = deferred<void>();
    const oauthProvider = {
      id: providerId,
      name: "Slow native subscription",
      getModels: () => [{ id: "native-model", api: "openai-responses", contextWindow: 128_000, maxTokens: 16_000 }],
      auth: { oauth: { isSubscription: true, refresh: async (credential: PiOAuthCredential) => credential } }
    };
    const supervisor = await PiProviderAuthSupervisor.create({
      store,
      backendId: "managed-runtime",
      providers,
      now: () => NOW,
      refreshPiGeneration: async () => undefined,
      runtimeFactory: async () => ({
        getProviders: () => [oauthProvider],
        getProvider: (id: string) => id === providerId ? oauthProvider : undefined,
        login: async (_id: string, _type: "oauth", interaction: PiAuthInteraction) => {
          await waitForGate(networkGate, interaction.signal);
          throw new Error("unreachable after cancellation");
        },
        logout: async () => undefined
      })
    });

    const flow = await supervisor.beginLogin(providerId, "device_code");
    expect(flow.opaqueFlowId).toMatch(/^pflow_/u);
    expect(supervisor.getFlow(flow.opaqueFlowId)).toMatchObject({ state: "starting" });
    expect(supervisor.hasInFlightActivity()).toBe(true);
    expect(stringify(store.listSettings())).toContain(flow.opaqueFlowId);
    expect(supervisor.cancel(flow.opaqueFlowId)).toMatchObject({ state: "cancelled" });
    await supervisor.close();
    expect(supervisor.hasInFlightActivity()).toBe(false);
    store.close();
  });

  it("returns the native device flow before completion and seals the complete OAuth credential", async () => {
    const { root, credentials, store, providers, providerId } = await fixture();
    let runtime!: FakePiRuntime;
    let generationRefreshes = 0;
    const supervisor = await PiProviderAuthSupervisor.create({
      store,
      backendId: "managed-runtime",
      providers,
      now: () => NOW,
      refreshPiGeneration: async () => { generationRefreshes += 1; },
      runtimeFactory: async (credentialStore) => (runtime = new FakePiRuntime(credentialStore, providerId))
    });
    const generationBeforeLogin = providers.generation;

    const flow = await supervisor.beginLogin(providerId, "device_code");
    expect(flow).toMatchObject({ providerId, method: "device_code" });
    await expectFlowState(supervisor, flow.opaqueFlowId, "pending");
    expect(supervisor.getFlow(flow.opaqueFlowId)).toMatchObject({
      providerId,
      method: "device_code",
      userCode: "ABCD-EFGH",
      verificationUri: "https://login.example.test/device"
    });
    expect(runtime.selections).toEqual(["device_code"]);
    expect(supervisor.getFlow(flow.opaqueFlowId)?.state).toBe("pending");
    expect(providers.get("managed-runtime", providerId).authenticationState).toBe("pending");

    runtime.completeLogin();
    await expectFlowState(supervisor, flow.opaqueFlowId, "completed");
    expect(providers.get("managed-runtime", providerId)).toMatchObject({ authenticationState: "authenticated" });
    const authenticatedSnapshot = await providers.createPiGenerationSnapshot({
      snapshotsRoot: join(root, "authenticated-generations")
    });
    expect(authenticatedSnapshot.nativeAuthenticatedProviderIds).toEqual([providerId]);
    expect(providers.generation).toBe(generationBeforeLogin + 1);
    expect(generationRefreshes).toBe(1);
    const native = providers.readNativeCredential(providerId);
    expect(JSON.parse(native?.serializedCredential ?? "{}")).toMatchObject({
      type: "oauth",
      access: "access-token-never-public",
      refresh: "refresh-token-never-public",
      accountId: "account-public-metadata"
    });
    const vaultFile = await readFile(join(root, "credential-records.json"), "utf8");
    expect(vaultFile).not.toContain("access-token-never-public");
    expect(vaultFile).not.toContain("refresh-token-never-public");
    expect(credentials.redactText("upstream access-token-never-public refresh-token-never-public"))
      .toBe("upstream [REDACTED] [REDACTED]");
    const operational = stringify(store.listSettings());
    expect(operational).not.toContain("access-token-never-public");
    expect(operational).not.toContain("refresh-token-never-public");
    expect(operational).toContain(flow.opaqueFlowId);

    await supervisor.close();
    const reloadedProviders = new ProviderCatalogManager({ store, credentials, nativeBackendId: "managed-runtime", now: () => NOW });
    reloadedProviders.initialize();
    const reloadedSupervisor = await PiProviderAuthSupervisor.create({
      store,
      backendId: "managed-runtime",
      providers: reloadedProviders,
      now: () => NOW,
      refreshPiGeneration: async () => undefined,
      runtimeFactory: async (credentialStore) => new FakePiRuntime(credentialStore, providerId)
    });
    expect(reloadedProviders.get("managed-runtime", providerId)).toMatchObject({ authenticationState: "authenticated" });
    expect(JSON.parse(reloadedProviders.readNativeCredential(providerId)?.serializedCredential ?? "{}")).toMatchObject({
      refresh: "refresh-token-never-public"
    });
    await reloadedSupervisor.close();
    store.close();
    expect(credentials.list({ providerId })).toEqual([]);
  });

  it("activates only the authenticated managed Provider and preserves a later manual disable", async () => {
    const { credentials, store, providers, providerId } = await fixture("managed-disabled", true, false);
    await providers.upsert({
      backendId: "managed-runtime", credentialOrigin: "",
      provider: {
        id: "unrelated-disabled",
        api: "openai-responses",
        keyless: true,
        models: [{ id: "unrelated-model", contextWindow: 32_000, maxTokens: 4_000 }]
      },
      displayName: "Unrelated disabled Provider",
      kind: "custom_endpoint",
      credentialBindings: {},
      enabled: false,
      supportsLogin: false,
      supportsLogout: true,
      supportsRefresh: false
    });
    let runtime!: FakePiRuntime;
    let generationRefreshes = 0;
    const supervisor = await PiProviderAuthSupervisor.create({
      store,
      backendId: "managed-runtime",
      providers,
      now: () => NOW,
      refreshPiGeneration: async () => { generationRefreshes += 1; },
      runtimeFactory: async (credentialStore) => (runtime = new FakePiRuntime(credentialStore, providerId))
    });
    const generationBeforeLogin = providers.generation;

    const flow = await providers.beginLogin(providerId, "subscription");
    runtime.completeLogin();
    await expectFlowState(supervisor, flow.opaqueFlowId, "completed");

    expect(providers.get("managed-runtime", providerId)).toMatchObject({ enabled: true, authenticationState: "authenticated" });
    expect(providers.get("managed-runtime", "unrelated-disabled").enabled).toBe(false);
    expect(providers.generation).toBe(generationBeforeLogin + 2);
    expect(generationRefreshes).toBe(1);
    const activatedReload = new ProviderCatalogManager({ store, credentials, nativeBackendId: "managed-runtime", now: () => NOW });
    activatedReload.initialize();
    expect(activatedReload.get("managed-runtime", providerId)).toMatchObject({
      enabled: true,
      authenticationState: "authenticated"
    });
    expect(activatedReload.get("managed-runtime", "unrelated-disabled").enabled).toBe(false);

    await providers.upsert({
      backendId: "managed-runtime", credentialOrigin: "",
      provider: {
        id: providerId,
        api: "openai-responses",
        models: [{ id: "native-model", contextWindow: 128_000, maxTokens: 16_000 }]
      },
      displayName: "Native subscription",
      kind: "subscription",
      credentialBindings: {},
      enabled: false,
      supportsLogin: true,
      supportsLogout: true,
      supportsRefresh: true
    });
    await providers.refreshCredential(providerId);
    expect(providers.get("managed-runtime", providerId)).toMatchObject({ enabled: false, authenticationState: "authenticated" });
    expect(providers.get("managed-runtime", "unrelated-disabled").enabled).toBe(false);

    await supervisor.close();
    const reloadedProviders = new ProviderCatalogManager({ store, credentials, nativeBackendId: "managed-runtime", now: () => NOW });
    reloadedProviders.initialize();
    expect(reloadedProviders.get("managed-runtime", providerId)).toMatchObject({
      enabled: false,
      authenticationState: "authenticated"
    });
    expect(reloadedProviders.get("managed-runtime", "unrelated-disabled").enabled).toBe(false);
    store.close();
  });

  it("persists native ambient API-key auth across generations and restart, redacts it, and deletes it", async () => {
    const providerId = "amazon-bedrock";
    const { root, credentials, store, providers } = await fixture("unused", false);
    let generationRefreshes = 0;
    const supervisor = await PiProviderAuthSupervisor.create({
      store,
      backendId: "managed-runtime",
      providers,
      now: () => NOW,
      refreshPiGeneration: async () => { generationRefreshes += 1; },
      runtimeFactory: async (credentialStore) => new FakeApiKeyRuntime(credentialStore, providerId)
    });

    const flow = await providers.beginLogin(providerId, "api_key");
    const sourcePrompt = await expectFlowPrompt(supervisor, flow.opaqueFlowId, "select");
    supervisor.submitInput({
      flowId: flow.opaqueFlowId,
      promptId: sourcePrompt.promptId,
      connectionId: "settings-connection",
      answer: { case: "choice", optionId: "aws-profile" }
    });
    const profilePrompt = await expectFlowPrompt(supervisor, flow.opaqueFlowId, "text");
    supervisor.submitInput({
      flowId: flow.opaqueFlowId,
      promptId: profilePrompt.promptId,
      connectionId: "settings-connection",
      answer: { case: "text", text: "engineering-profile-private" }
    });
    await expectFlowState(supervisor, flow.opaqueFlowId, "completed");
    expect(providers.get("managed-runtime", providerId)).toMatchObject({
      kind: "api_key",
      enabled: true,
      authenticationState: "authenticated",
      supportsLogin: true,
      supportsRefresh: false,
      supportsLogout: true
    });
    const generation = await providers.createPiGenerationSnapshot({ snapshotsRoot: join(root, "ambient-generations") });
    expect(generation.providers).toEqual([]);
    expect(generation.nativeAuthProviderIds).toContain(providerId);
    expect(generation.nativeAuthenticatedProviderIds).toContain(providerId);
    expect(generation.environment).toEqual({});
    expect(supervisor.loadNativeAuth({
      providerIds: [providerId],
      expectedCatalogGeneration: generation.catalogGeneration
    }).credentials[providerId]).toEqual({
      type: "api_key",
      env: { AWS_PROFILE: "engineering-profile-private" }
    });
    expect(credentials.redactText("using engineering-profile-private")).toBe("using [REDACTED]");
    expect(await readFile(join(root, "credential-records.json"), "utf8")).not.toContain("engineering-profile-private");
    expect(stringify(store.listSettings())).not.toContain("engineering-profile-private");
    expect(generationRefreshes).toBe(1);

    await supervisor.close();
    const reloadedProviders = new ProviderCatalogManager({ store, credentials, nativeBackendId: "managed-runtime", now: () => NOW });
    reloadedProviders.initialize();
    const reloaded = await PiProviderAuthSupervisor.create({
      store,
      backendId: "managed-runtime",
      providers: reloadedProviders,
      now: () => NOW,
      refreshPiGeneration: async () => { generationRefreshes += 1; },
      runtimeFactory: async (credentialStore) => new FakeApiKeyRuntime(credentialStore, providerId)
    });
    expect(reloadedProviders.get("managed-runtime", providerId)).toMatchObject({ enabled: true, authenticationState: "authenticated" });
    expect(reloaded.loadNativeAuth({
      providerIds: [providerId],
      expectedCatalogGeneration: reloadedProviders.generation
    }).credentials[providerId]).toEqual({
      type: "api_key",
      env: { AWS_PROFILE: "engineering-profile-private" }
    });
    await expect(reloadedProviders.logout(providerId)).resolves.toMatchObject({
      enabled: false,
      authenticationState: "signed_out",
      credentialReferenceIds: []
    });
    expect(reloadedProviders.readNativeCredential(providerId)).toBeUndefined();
    expect(credentials.list({ providerId })).toEqual([]);
    await reloaded.close();
    store.close();
  });

  it("uses Pi's native refresh and logout while retaining no token in public outcomes", async () => {
    const { credentials, store, providers, providerId } = await fixture();
    let runtime!: FakePiRuntime;
    let generationRefreshes = 0;
    const supervisor = await PiProviderAuthSupervisor.create({
      store,
      backendId: "managed-runtime",
      providers,
      now: () => NOW,
      refreshPiGeneration: async () => { generationRefreshes += 1; },
      runtimeFactory: async (credentialStore) => (runtime = new FakePiRuntime(credentialStore, providerId))
    });
    const flow = await providers.beginLogin(providerId, "subscription");
    expect(runtime.selections).toEqual(["browser"]);
    runtime.completeLogin();
    await expectFlowState(supervisor, flow.opaqueFlowId, "completed");

    const loadedGeneration = providers.generation;
    expect(supervisor.loadNativeAuth({
      providerIds: [providerId],
      expectedCatalogGeneration: loadedGeneration
    }).credentials[providerId]).toMatchObject({ access: "access-token-never-public" });
    const persisted = await supervisor.persistNativeAuth({
      providerId,
      expectedCatalogGeneration: loadedGeneration,
      credential: {
        type: "oauth",
        access: "runtime-access-writeback",
        refresh: "runtime-refresh-writeback",
        expires: NOW + 90 * 60_000,
        accountId: "account-public-metadata"
      }
    });
    expect(persisted.catalogGeneration).toBeGreaterThan(loadedGeneration);
    expect(() => supervisor.loadNativeAuth({
      providerIds: [providerId],
      expectedCatalogGeneration: loadedGeneration
    })).toThrow(ProviderAuthGenerationConflictError);

    const refreshed = await providers.refreshCredential(providerId);
    expect(refreshed).not.toHaveProperty("secret");
    expect(JSON.parse(providers.readNativeCredential(providerId)?.serializedCredential ?? "{}")).toMatchObject({
      access: "access-token-after-refresh",
      refresh: "refresh-token-after-refresh"
    });
    expect(runtime.refreshCount).toBe(1);
    expect(generationRefreshes).toBe(3);

    const loggedOut = await providers.logout(providerId);
    expect(loggedOut.authenticationState).toBe("signed_out");
    expect(loggedOut.credentialReferenceIds).toEqual([]);
    expect(providers.readNativeCredential(providerId)).toBeUndefined();
    expect(credentials.list({ providerId })).toEqual([]);
    expect(generationRefreshes).toBe(4);
    await supervisor.close();
    store.close();
  });

  it("allows a fenced runtime to flush OAuth rotation during shutdown without rotating Pi again", async () => {
    const { store, providers, providerId } = await fixture();
    let runtime!: FakePiRuntime;
    let generationRefreshes = 0;
    const supervisor = await PiProviderAuthSupervisor.create({
      store,
      backendId: "managed-runtime",
      providers,
      now: () => NOW,
      refreshPiGeneration: async () => { generationRefreshes += 1; },
      runtimeFactory: async (credentialStore) => (runtime = new FakePiRuntime(credentialStore, providerId))
    });
    const flow = await supervisor.beginLogin(providerId, "device_code");
    runtime.completeLogin();
    await expectFlowState(supervisor, flow.opaqueFlowId, "completed");
    expect(generationRefreshes).toBe(1);

    const loadedGeneration = providers.generation;
    supervisor.beginShutdown();
    const persisted = await supervisor.persistNativeAuth({
      providerId,
      expectedCatalogGeneration: loadedGeneration,
      credential: {
        type: "oauth",
        access: "shutdown-access-rotation",
        refresh: "shutdown-refresh-rotation",
        expires: NOW + 2 * 60 * 60_000
      }
    });
    expect(generationRefreshes).toBe(1);
    expect(supervisor.loadNativeAuth({
      providerIds: [providerId],
      expectedCatalogGeneration: persisted.catalogGeneration
    }).credentials[providerId]).toMatchObject({ refresh: "shutdown-refresh-rotation" });
    await expect(supervisor.beginLogin(providerId, "device_code")).rejects.toThrow(/closing/u);
    await supervisor.close();
    store.close();
  });

  it("marks an interrupted durable flow outcome unknown and recovers it without token material", async () => {
    const { store, providers, providerId, credentials } = await fixture();
    let firstRuntime!: FakePiRuntime;
    const first = await PiProviderAuthSupervisor.create({
      store,
      backendId: "managed-runtime",
      providers,
      now: () => NOW,
      refreshPiGeneration: async () => undefined,
      runtimeFactory: async (credentialStore) => (firstRuntime = new FakePiRuntime(credentialStore, providerId))
    });
    const flow = await first.beginLogin(providerId, "device_code");
    expect(firstRuntime.selections).toEqual(["device_code"]);
    await first.close();
    expect(first.getFlow(flow.opaqueFlowId)).toMatchObject({ state: "outcome_unknown" });

    const reloadedProviders = new ProviderCatalogManager({ store, credentials, nativeBackendId: "managed-runtime", now: () => NOW });
    reloadedProviders.initialize();
    const second = await PiProviderAuthSupervisor.create({
      store,
      backendId: "managed-runtime",
      providers: reloadedProviders,
      now: () => NOW,
      refreshPiGeneration: async () => undefined,
      runtimeFactory: async (credentialStore) => new FakePiRuntime(credentialStore, providerId)
    });
    expect(second.getFlow(flow.opaqueFlowId)).toMatchObject({
      state: "outcome_unknown",
      error: expect.stringContaining("unknown")
    });
    expect(stringify(store.listSettings())).not.toContain("token-never-public");
    await second.close();
    store.close();
  });

  it("retains every one of 129 concurrent active auth flows in memory and durable storage", async () => {
    const { credentials, store, providers } = await fixture("unused", false);
    const gate = deferred<void>();
    const nativeProviders = Array.from({ length: 129 }, (_unused, index) => ({
      id: `ambient-provider-${index.toString(10).padStart(3, "0")}`,
      name: `Ambient Provider ${index}`,
      getModels: () => [],
      auth: { apiKey: { name: "Ambient credentials" } }
    }));
    const supervisor = await PiProviderAuthSupervisor.create({
      store,
      backendId: "managed-runtime",
      providers,
      now: () => NOW,
      refreshPiGeneration: async () => undefined,
      runtimeFactory: async () => ({
        getProviders: () => nativeProviders,
        getProvider: (providerId: string) => nativeProviders.find((provider) => provider.id === providerId),
        login: async (_providerId: string, _type: "api_key" | "oauth", interaction: PiAuthInteraction) => {
          await waitForGate(gate, interaction.signal);
          throw new Error("unreachable after shutdown");
        },
        logout: async () => undefined
      })
    });

    const flows = [];
    for (const provider of nativeProviders) flows.push(await supervisor.beginLogin(provider.id, "api_key"));
    expect(supervisor.listFlows()).toHaveLength(129);
    expect(supervisor.getFlow(flows[0]!.opaqueFlowId)).toMatchObject({
      providerId: nativeProviders[0]!.id,
      state: "starting"
    });
    const durable = store.findSetting<{ readonly format: 1; readonly flows: readonly unknown[] }>(
      "service",
      "orchestrator",
      "pi_provider_auth_flows"
    );
    expect(durable?.value.flows).toHaveLength(129);
    expect(stringify(durable?.value)).toContain(flows[0]!.opaqueFlowId);

    await supervisor.close();
    const reloadedProviders = new ProviderCatalogManager({ store, credentials, nativeBackendId: "managed-runtime", now: () => NOW });
    reloadedProviders.initialize();
    const reloaded = await PiProviderAuthSupervisor.create({
      store,
      backendId: "managed-runtime",
      providers: reloadedProviders,
      now: () => NOW,
      refreshPiGeneration: async () => undefined,
      runtimeFactory: async () => ({
        getProviders: () => nativeProviders,
        getProvider: (providerId: string) => nativeProviders.find((provider) => provider.id === providerId),
        login: async () => { throw new Error("login should not run during recovery"); },
        logout: async () => undefined
      })
    });
    expect(reloaded.listFlows()).toHaveLength(129);
    expect(reloaded.getFlow(flows[0]!.opaqueFlowId)).toMatchObject({
      providerId: nativeProviders[0]!.id,
      state: "outcome_unknown",
      error: expect.stringContaining("unknown")
    });
    expect(store.findSetting<{ readonly recoveryRequiredFlowIds?: readonly string[] }>(
      "service",
      "orchestrator",
      "pi_provider_auth_flows"
    )?.value.recoveryRequiredFlowIds).toHaveLength(129);
    await reloaded.close();
    store.close();
  }, 20_000);

  it("cancels a pending native flow without committing a credential", async () => {
    const { store, providers, providerId, credentials } = await fixture();
    const supervisor = await PiProviderAuthSupervisor.create({
      store,
      backendId: "managed-runtime",
      providers,
      now: () => NOW,
      refreshPiGeneration: async () => undefined,
      runtimeFactory: async (credentialStore) => new FakePiRuntime(credentialStore, providerId)
    });
    const flow = await supervisor.beginLogin(providerId, "device_code");
    expect(supervisor.cancel(flow.opaqueFlowId)).toMatchObject({ state: "cancelled" });
    await expectFlowState(supervisor, flow.opaqueFlowId, "cancelled");
    expect(() => supervisor.cancel(flow.opaqueFlowId)).toThrow(/not active/u);
    expect(credentials.list({ providerId })).toEqual([]);
    expect(providers.get("managed-runtime", providerId).authenticationState).toBe("error");
    await supervisor.close();
    expect(supervisor.getFlow(flow.opaqueFlowId)).toMatchObject({ state: "cancelled" });
    store.close();
  });

  it.each(["completed", "error"] as const)("reports a re-login as %s against the exact prior credential", async expected => {
    let now = NOW - 120_000;
    const { store, providers, providerId } = await fixture(undefined, true, true, () => now);
    const previous: PiOAuthCredential = { type: "oauth", access: "old-fixture", refresh: "old-refresh", expires: NOW - 60_000 };
    const fresh: PiOAuthCredential = { type: "oauth", access: "new-fixture", refresh: "new-refresh", expires: NOW + 60_000 };
    const supervisor = await PiProviderAuthSupervisor.create({ store, backendId: "managed-runtime", providers, now: () => now,
      refreshPiGeneration: async () => {}, runtimeFactory: async credentials => {
        const runtime = new FakePiRuntime(credentials, providerId);
        vi.spyOn(runtime, "login").mockImplementation(async () => {
          if (expected === "error") throw new Error("The example Provider declined the login.");
          return fresh;
        });
        return runtime;
      } });
    try {
      await providers.writeNativeCredential({ providerId, serializedCredential: JSON.stringify(previous), expiresAt: previous.expires });
      now = NOW;
      const { opaqueFlowId } = await supervisor.beginLogin(providerId, "device_code");
      await expectFlowState(supervisor, opaqueFlowId, expected);
      expect(JSON.parse(providers.readNativeCredential(providerId)!.serializedCredential)).toEqual(expected === "completed" ? fresh : previous);
    } finally { await supervisor.close(); store.close(); }
  });

  it.each(["completed", "refresh failed", "shutdown"] as const)("rejects cancellation after credential acceptance when synchronization is %s", async (outcome) => {
    const { store, providers, providerId, credentials } = await fixture();
    const credentialStored = deferred<void>();
    const allowNativeReturn = deferred<void>();
    const generationStarted = deferred<void>();
    const allowGeneration = deferred<void>();
    let runtime!: FakePiRuntime;
    const supervisor = await PiProviderAuthSupervisor.create({
      store,
      backendId: "managed-runtime",
      providers,
      now: () => NOW,
      refreshPiGeneration: async () => {
        generationStarted.resolve();
        await allowGeneration.promise;
        if (outcome === "refresh failed") throw new Error("generation refresh failed");
      },
      runtimeFactory: async (credentialStore) => (runtime = new FakePiRuntime({
        ...credentialStore,
        async modify(...args) {
          const stored = await credentialStore.modify(...args);
          credentialStored.resolve();
          await allowNativeReturn.promise;
          return stored;
        }
      }, providerId))
    });
    try {
      const { opaqueFlowId } = await supervisor.beginLogin(providerId, "device_code");
      runtime.completeLogin();
      await credentialStored.promise;
      expect(providers.readNativeCredential(providerId)?.descriptor.configured).toBe(true);
      expect(credentials.list({ providerId })).toEqual([]);
      expect(() => supervisor.cancel(opaqueFlowId)).toThrow(PiProviderAuthCredentialCommitStartedError);
      allowNativeReturn.resolve();
      await generationStarted.promise;
      expect(supervisor.getFlow(opaqueFlowId)).toMatchObject({ state: "pending" });
      expect(() => supervisor.cancel(opaqueFlowId)).toThrow(PiProviderAuthCredentialCommitStartedError);
      if (outcome === "shutdown") supervisor.beginShutdown();
      allowGeneration.resolve();

      const expectedState = outcome === "completed" ? "completed" : "outcome_unknown";
      await expectFlowState(supervisor, opaqueFlowId, expectedState);
      await supervisor.close();
      expect(supervisor.getFlow(opaqueFlowId)).toMatchObject({ state: expectedState });
      expect(providers.readNativeCredential(providerId)?.descriptor.configured).toBe(true);
      expect(credentials.list({ providerId })).toEqual([]);
      expect(providers.get("managed-runtime", providerId).authenticationState)
        .toBe(outcome === "completed" ? "authenticated" : "error");
    } finally {
      allowNativeReturn.resolve();
      allowGeneration.resolve();
      await supervisor.close();
      store.close();
    }
  });

  it("times out a pending native flow and leaves the vault untouched", async () => {
    const { store, providers, providerId, credentials } = await fixture();
    const supervisor = await PiProviderAuthSupervisor.create({
      store,
      backendId: "managed-runtime",
      providers,
      now: () => NOW,
      flowTimeoutMs: 1_000,
      refreshPiGeneration: async () => undefined,
      runtimeFactory: async (credentialStore) => new FakePiRuntime(credentialStore, providerId)
    });
    const flow = await supervisor.beginLogin(providerId, "device_code");
    await expectFlowState(supervisor, flow.opaqueFlowId, "timed_out");
    expect(credentials.list({ providerId })).toEqual([]);
    expect(providers.get("managed-runtime", providerId)).toMatchObject({
      authenticationState: "error",
      error: "Provider login timed out."
    });
    await supervisor.close();
    store.close();
  });

  it("correlates a manual OAuth code through a one-time credential-channel ticket", async () => {
    const { credentials, store, providers, providerId } = await fixture();
    const promptingProvider = {
      id: providerId,
      name: "Prompting subscription",
      getModels: () => [{ id: "native-model", api: "openai-responses", contextWindow: 128_000, maxTokens: 16_000 }],
      auth: { oauth: { isSubscription: true, refresh: async (credential: PiOAuthCredential) => credential } }
    };
    const supervisor = await PiProviderAuthSupervisor.create({
      store,
      backendId: "managed-runtime",
      providers,
      now: () => NOW,
      refreshPiGeneration: async () => undefined,
      runtimeFactory: async () => ({
        getProviders: () => [promptingProvider],
        getProvider: (id: string) => id === providerId ? promptingProvider : undefined,
        login: async (_id: string, _type: "oauth", interaction: PiAuthInteraction) => {
          interaction.notify({
            type: "auth_url",
            url: "https://login.example.test/authorize?state=public-state"
          });
          const code = await interaction.prompt({
            type: "manual_code",
            message: "Paste secret authorization code or redirect URL",
            placeholder: "http://localhost/callback"
          });
          expect(code).toBe("https://localhost/callback?code=secret-one-time-code&state=public-state");
          return {
            type: "oauth",
            access: "access-after-manual-code",
            refresh: "refresh-after-manual-code",
            expires: NOW + 60 * 60_000
          };
        },
        logout: async () => undefined
      })
    });

    const flow = await providers.beginLogin(providerId, "subscription");
    const pending = supervisor.getFlow(flow.opaqueFlowId)?.pendingPrompt;
    expect(pending).toMatchObject({ kind: "manual_code" });
    expect(stringify(store.listSettings())).not.toContain("secret authorization code");
    expect(() => supervisor.submitInput({
      flowId: flow.opaqueFlowId,
      promptId: pending!.promptId,
      connectionId: "connection-a",
      answer: { case: "text", text: "must-not-bypass-channel" }
    })).toThrow(/credential upload channel/u);
    const ticket = supervisor.beginInputUpload({
      flowId: flow.opaqueFlowId,
      promptId: pending!.promptId,
      connectionId: "connection-a"
    });
    credentials.upload(
      ticket.credentialUploadTicketId,
      "https://localhost/callback?code=secret-one-time-code&state=public-state",
      "connection-a"
    );
    expect(supervisor.submitInput({
      flowId: flow.opaqueFlowId,
      promptId: pending!.promptId,
      connectionId: "connection-a",
      answer: { case: "credential_upload", credentialUploadTicketId: ticket.credentialUploadTicketId }
    }).pendingPrompt).toBeUndefined();
    expect(() => supervisor.submitInput({
      flowId: flow.opaqueFlowId,
      promptId: pending!.promptId,
      connectionId: "connection-a",
      answer: { case: "credential_upload", credentialUploadTicketId: ticket.credentialUploadTicketId }
    })).toThrow(/stale|does not exist/u);
    await expectFlowState(supervisor, flow.opaqueFlowId, "completed");
    expect(stringify(store.listSettings())).not.toContain("secret-one-time-code");
    await supervisor.close();
    store.close();
  });
});

async function expectFlowState(
  supervisor: PiProviderAuthSupervisor,
  flowId: string,
  state: PiProviderAuthFlowState
): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (supervisor.getFlow(flowId)?.state === state) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Flow ${flowId} did not reach ${state}: ${JSON.stringify(supervisor.getFlow(flowId))}`);
}

async function expectFlowPrompt(
  supervisor: PiProviderAuthSupervisor,
  flowId: string,
  kind: PiProviderAuthPromptKind
): Promise<PiProviderAuthPromptRecord> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const prompt = supervisor.getFlow(flowId)?.pendingPrompt;
    if (prompt?.kind === kind) return prompt;
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Flow ${flowId} did not expose a ${kind} prompt: ${JSON.stringify(supervisor.getFlow(flowId))}`);
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve: (value?: T) => resolve(value as T) };
}

function waitForGate(gate: ReturnType<typeof deferred<void>>, signal?: AbortSignal): Promise<void> {
  if (signal === undefined) return gate.promise;
  return Promise.race([
    gate.promise,
    new Promise<void>((_resolve, reject) => {
      const abort = (): void => reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
    })
  ]);
}

function stringify(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => typeof item === "bigint" ? item.toString(10) : item);
}
