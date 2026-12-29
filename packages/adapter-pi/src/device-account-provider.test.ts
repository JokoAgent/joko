import { createHash } from "node:crypto";
import { InMemoryCredentialStore, normalizeContext } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/compat";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPiDeviceAccounts } from "./device-account-provider.js";
import { MANAGED_MODEL_CATALOG_RUNTIME_SOURCE } from "./model-catalog-runtime.js";

const id = "minimax-cn-plan";
const modelId = "MiniMax-M2.7";
const ownerCredential = () => ({
  type: "oauth" as const, access: "test-access", refresh: "test-refresh", expires: Date.now() + 3_600_000,
  deviceSource: { flow: "device_code", providerId: id, grantId: crypto.randomUUID(), clientId: "own-registration",
    authorizationUrl: "https://api.minimaxi.com/oauth/code", tokenUrl: "https://api.minimaxi.com/oauth/token" }
});
const interaction = () => ({ notify: vi.fn(), prompt: vi.fn(async () => "own-registration"), signal: new AbortController().signal });
async function setup() {
  const credentials = new InMemoryCredentialStore();
  const runtime = await ModelRuntime.create({ credentials, modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
  const accounts = createPiDeviceAccounts();
  const base = runtime.getProvider("minimax-cn")!;
  const owner = accounts.provider(id, base, { owner: { credential: ownerCredential } })!;
  return { credentials, runtime, base, accounts, owner };
}
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("Pi device accounts", () => {
  it("uses the registered public client, PKCE, provider polling delay and rotated token on the original region", async () => {
    const { owner } = await setup();
    const requests: { url: string; fields: URLSearchParams; at: number }[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const fields = new URLSearchParams(init.body as string);
      requests.push({ url, fields, at: Date.now() });
      if (requests.length === 1) return Response.json({ user_code: "SHOW", device_code: "PRIVATE", expired_in: 300, interval: 3_000,
        verification_uri: "https://platform.minimaxi.com/verify", state: fields.get("state") });
      if (requests.length === 2) return Response.json({ error: "slow_down" }, { status: 400 });
      if (requests.length === 3) return Response.json({ status: "pending" });
      return Response.json({ access_token: "access-" + requests.length, refresh_token: "refresh-" + requests.length,
        status: "success", expired_in: Date.now() + 3600_000 });
    });
    const ui = interaction(), api = owner.auth.oauth!;
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const login = api.login(ui);
    await vi.waitFor(() => expect(ui.notify).toHaveBeenCalledOnce());
    expect(ui.prompt).toHaveBeenCalledOnce();
    expect(ui.notify).toHaveBeenCalledWith(expect.objectContaining({ type: "device_code", userCode: "SHOW", intervalSeconds: 3 }));
    expect(JSON.stringify(ui.notify.mock.calls)).not.toContain("PRIVATE");
    await vi.advanceTimersByTimeAsync(19_000);
    const credential = await login;
    expect(requests.map(entry => entry.at - requests[0]!.at)).toEqual([0, 3_000, 11_000, 19_000]);
    expect(requests[1]!.fields.get("user_code")).toBe("PRIVATE");
    const verifier = requests[1]!.fields.get("code_verifier")!;
    expect(requests[0]!.fields.get("code_challenge")).toBe(createHash("sha256").update(verifier).digest("base64url"));
    expect(requests[0]!.fields.get("code_challenge_method")).toBe("S256");
    expect(requests[0]!.fields.get("client_id")).toBe("own-registration");
    expect(JSON.stringify(credential)).not.toContain(verifier);
    const rotated = await api.refresh(credential, ui.signal);
    expect(requests[4]!.fields.get("refresh_token")).toBe("refresh-4");
    expect(requests.slice(1).every(request => request.url === "https://api.minimaxi.com/oauth/token")).toBe(true);
    expect(rotated).toMatchObject({ refresh: "refresh-5", deviceSource: credential.deviceSource });
    await expect(api.toAuth(rotated)).resolves.toEqual({ headers: { Authorization: "Bearer access-5" } });
  });

  it("rejects foreign verification hosts and mismatched state, and cancels before polling", async () => {
    const { owner } = await setup();
    const api = owner.auth.oauth!, ui = interaction(), controller = new AbortController();
    const challenge = { user_code: "USER-CODE", expired_in: 180, verification_uri: "https://platform.minimaxi.com/" };
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ ...challenge, verification_uri: "https://platform.minimaxi.com.evil.example/" }))
      .mockResolvedValueOnce(Response.json({ ...challenge, state: "wrong-state" }))
      .mockResolvedValueOnce(Response.json({ ...challenge, expired_in: Date.now() - 50_000 }))
      .mockResolvedValueOnce(Response.json(challenge));
    vi.stubGlobal("fetch", fetch);
    await expect(api.login(ui)).rejects.toThrow(/host/u);
    await expect(api.login(ui)).rejects.toThrow(/authorization/u);
    await expect(api.login(ui)).rejects.toThrow(/expired/u);
    expect(ui.notify).not.toHaveBeenCalled();
    const outcome = api.login({ ...ui, signal: controller.signal, notify: () => controller.abort(new Error("cancelled")) });
    await expect(outcome).rejects.toThrow(/cancelled/u);
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it("keeps key, custom, global and signed-out catalogs isolated and rejects crossed region refresh", async () => {
    const { base, owner, accounts, runtime } = await setup();
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    expect(owner.auth.apiKey).toBeUndefined();
    expect(owner.getModels().find(model => model.id === modelId)?.contextWindow).toBe(1_000_000);
    expect(base.getModels().find(model => model.id === modelId)?.contextWindow).toBe(204_800);
    const other = accounts.provider("minimax-plan", runtime.getProvider("minimax"), { modelIds: [modelId] })!;
    expect(other.getModels().find(model => model.id === modelId)?.contextWindow).toBe(204_800);
    const custom = { ...base, getModels: () => base.getModels().map(model => ({ ...model, baseUrl: "https://custom.invalid/" })) };
    expect(accounts.provider(id, custom, { modelIds: [modelId] })).toBeUndefined();
    for (const credential of [undefined, { type: "api_key" }, { ...ownerCredential(), deviceSource: undefined }]) {
      expect(accounts.provider(id, base, { owner: { credential: () => credential } })!.getModels()).toEqual([]);
    }
    const otherApi = other.auth.oauth!;
    await expect(otherApi.refresh(ownerCredential(), new AbortController().signal)).rejects.toThrow(/source/u);
    await expect(otherApi.toAuth(ownerCredential())).rejects.toThrow(/source/u);
    await expect(otherApi.login(interaction())).rejects.toThrow(/service/u);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("applies only the matching China plan ceiling in the provisioned worker without changing native capabilities", async () => {
    const { base, runtime } = await setup();
    const { createPiDeviceAccounts: provisioned } = await import(
      `data:text/javascript;base64,${Buffer.from(MANAGED_MODEL_CATALOG_RUNTIME_SOURCE).toString("base64")}`
    ) as { createPiDeviceAccounts: typeof createPiDeviceAccounts };
    const accounts = provisioned();
    const entry = { modelId, displayName: "untrusted", contextWindow: 90_000, contextWindowMax: 600_000,
      maxOutputTokens: 1, supportsImages: false, thinkingLevels: [], cost: { input: 99 } };
    const ids = [modelId, "MiniMax-M2.7-highspeed"];
    const worker = accounts.provider(id, base, { modelIds: ids, models: [entry] })!;
    const model = worker.getModels().find(row => row.id === modelId)!;
    expect(model).toMatchObject({ contextWindow: 600_000, maxTokens: 524_288, input: ["text", "image"], cost: { input: 0 } });
    expect(model.name).not.toBe(entry.displayName);
    expect(worker.getModels().find(row => row.id === ids[1])?.contextWindow).toBe(1_000_000);
    const global = accounts.provider("minimax-plan", runtime.getProvider("minimax"), { modelIds: ids,
      models: [{ ...entry, contextWindowMax: 50_000 }] })!;
    expect(global.getModels().find(row => row.id === modelId)?.contextWindow).toBe(204_800);
    expect(base.getModels().find(row => row.id === modelId)?.contextWindow).toBe(204_800);
  });

  it("runs the provisioned ESM through published Pi with the scoped model and actual bearer header", async () => {
    const { credentials, base, runtime } = await setup();
    const { createPiDeviceAccounts: provisioned } = await import(
      `data:text/javascript;base64,${Buffer.from(MANAGED_MODEL_CATALOG_RUNTIME_SOURCE).toString("base64")}`
    ) as { createPiDeviceAccounts: typeof createPiDeviceAccounts };
    const worker = provisioned().provider(id, base, { modelIds: [modelId] })!;
    await credentials.modify(id, async () => ownerCredential());
    runtime.registerNativeProvider(worker);
    expect(runtime.getModel(id, "MiniMax-M2.7-highspeed")).toBeUndefined();
    const model = runtime.getModel(id, modelId)!;
    expect(model).toMatchObject({ contextWindow: 1_000_000, maxTokens: 524_288, input: ["text", "image"] });
    const calls: Request[] = [];
    vi.stubGlobal("fetch", async (request: RequestInfo | URL, init: RequestInit) => {
      calls.push(new Request(request, init));
      const events = [
        { type: "message_start", message: { role: "assistant", id: "m1", type: "message", model: modelId, content: [], usage: { input_tokens: 4, output_tokens: 0 } } },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
        { type: "message_stop" }
      ];
      return new Response(events.map(event => "event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n").join(""),
        { headers: { "content-type": "text/event-stream" } });
    });
    const output = await runtime.complete(model, { messages: [{ role: "user", content: "ping", timestamp: Date.now() }] },
      { maxTokens: 32, signal: AbortSignal.timeout(4000) });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toMatch(/^https:\/\/api\.minimaxi\.com\/anthropic\/v1\/messages(?:\?|$)/u);
    expect(calls[0]!.headers.get("authorization")).toBe("Bearer test-access");
    expect(calls[0]!.headers.get("x-api-key")).toBeNull();
    expect(await calls[0]!.json()).toMatchObject({ model: modelId, max_tokens: 32 });
    expect(output.content).toContainEqual(expect.objectContaining({ type: "text", text: "ok" }));
    expect(() => worker.stream({ ...model, baseUrl: "https://custom.invalid/" }, normalizeContext({ messages: [] }))).toThrow(/route/u);
  });

  it("observes the portal's seconds and Retry-After even when the wait exceeds one minute, and rejects a narrower scope", async () => {
    const accounts = createPiDeviceAccounts(openAICompletionsApi());
    const owner = accounts.provider("nous-portal", undefined, { owner: { credential: () => undefined, clientId: "owner-client" } })!;
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ user_code: "SHOW", device_code: "PRIVATE", expires_in: 300, interval: 3,
        verification_uri: "https://portal.nousresearch.com/verify" }))
      .mockResolvedValueOnce(Response.json({ error: "slow_down" }, { status: 429, headers: { "retry-after": "70" } }))
      .mockResolvedValueOnce(Response.json({ access_token: "unused", refresh_token: "unused", expires_in: 3600, scope: "profile" }));
    vi.stubGlobal("fetch", fetch);
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const ui = interaction();
    const denied = expect(owner.auth.oauth!.login(ui)).rejects.toThrow(/permit inference/u);
    await vi.waitFor(() => expect(ui.notify).toHaveBeenCalledOnce());
    expect(ui.prompt).not.toHaveBeenCalled();
    expect(ui.notify).toHaveBeenCalledWith(expect.objectContaining({ intervalSeconds: 3 }));
    await vi.advanceTimersByTimeAsync(70_000);
    expect(fetch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(3_000);
    await denied;
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("dispatches a discovered Nous chat through Pi's generic completions API without substituting a built-in account", async () => {
    const { credentials, runtime } = await setup();
    const { createPiDeviceAccounts: provisioned } = await import(
      `data:text/javascript;base64,${Buffer.from(MANAGED_MODEL_CATALOG_RUNTIME_SOURCE).toString("base64")}`
    ) as { createPiDeviceAccounts: typeof createPiDeviceAccounts };
    const route = "nous-portal", chat = "group/chat";
    const worker = provisioned(openAICompletionsApi()).provider(route, undefined, { modelIds: [chat],
      models: [chat, "not-granted"].map(modelId => ({ modelId, displayName: "Portal Chat", contextWindow: 256_000,
        maxOutputTokens: 4096, supportsImages: false, thinkingLevels: [], cost: {} })) })!;
    const credential = ownerCredential();
    await credentials.modify(route, async () => ({ ...credential, deviceSource: { ...credential.deviceSource, providerId: route,
      authorizationUrl: "https://portal.nousresearch.com/api/oauth/device/code", tokenUrl: "https://portal.nousresearch.com/api/oauth/token" } }));
    runtime.registerNativeProvider(worker);
    expect(runtime.getModel(route, "not-granted")).toBeUndefined();
    const model = runtime.getModel(route, chat)!;
    expect(model).toMatchObject({ provider: route, api: "openai-completions", contextWindow: 256_000, maxTokens: 4096 });
    const calls: Request[] = [];
    vi.stubGlobal("fetch", async (request: RequestInfo | URL, init: RequestInit) => {
      calls.push(new Request(request, init));
      const event = { id: "test", object: "chat.completion.chunk", created: 1, model: chat,
        choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: "stop" }] };
      return new Response("data: " + JSON.stringify(event) + "\n\ndata: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
    });
    const output = await runtime.completeSimple(model, { messages: [{ role: "user", content: "ping", timestamp: Date.now() }] },
      { maxTokens: 32, signal: AbortSignal.timeout(4000) });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://inference-api.nousresearch.com/v1/chat/completions");
    expect(calls[0]!.headers.get("authorization")).toBe("Bearer test-access");
    expect(calls[0]!.headers.get("x-nous-refresh-token")).toBeNull();
    expect(await calls[0]!.json()).toMatchObject({ model: chat });
    expect(output.content).toContainEqual(expect.objectContaining({ type: "text", text: "ok" }));
  });
});
