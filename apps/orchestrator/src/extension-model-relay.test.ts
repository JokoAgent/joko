import { describe, expect, it, vi } from "vitest";
import type { ProviderCatalogManager, ProviderInferenceRoute } from "./credential-manager.js";
import { ManagedProviderProxy } from "./managed-provider-proxy.js";
import { parseExtensionTaskEngines } from "./extension-surface-manifest.js";
import { engineModelChoices } from "./extension-engine-model.js";

const key = "test-key-not-in-the-engine";
const model = { backendId: "pi", providerId: "messages", modelId: "original", generationId: "first", choice: "pi / messages / original" };
const owner = { backendId: "plugin-acp-example", backendInstanceGeneration: 3, targetId: "project", sessionId: "original", sessionGeneration: 2 };
const request = { messages: [{ role: "user", content: "Check the local model" }], max_tokens: 500, model: "engine-default" };
const reply = () => Response.json({ type: "message", content: [], usage: {
  input_tokens: 11, output_tokens: 4, cache_read_input_tokens: 2, cache_creation_input_tokens: 3
} });

async function fixture(upstream: typeof fetch = async () => reply()) {
  const valid = { owner: true, credential: true, grant: true, prompt: true, generation: "first" };
  const requireCurrent = (flag: boolean) => { if (!flag) throw new Error("No longer current."); };
  const route: ProviderInferenceRoute = { ...model, api: "anthropic-messages", baseUrl: "https://provider.invalid/v1",
    headers: { "x-api-key": key }, supportsImages: false };
  const resolve = vi.fn(() => route);
  const providers = {
    resolveSessionModel: () => ({ id: model.modelId, maxTokens: 32 }),
    describeInferenceRoute: () => ({ generationId: valid.generation }),
    resolveInferenceRoute: resolve,
    captureInferenceCredentialAuthority: () => () => requireCurrent(valid.credential)
  } as unknown as ProviderCatalogManager;
  const send = vi.fn(upstream);
  const proxy = new ManagedProviderProxy({ providers, fetch: send, assertOwner: current => {
    requireCurrent(valid.owner && current.backendId === owner.backendId && current.sessionId === owner.sessionId
      && current.backendInstanceGeneration === owner.backendInstanceGeneration && current.sessionGeneration === owner.sessionGeneration);
  } });
  await proxy.start();
  const controller = new AbortController();
  const relay = proxy.openExtensionModel({ owner, model, assertCurrent: () => requireCurrent(valid.grant) });
  const url = relay.environment["JOKO_ACP_MODEL_URL"]!;
  const token = relay.environment["JOKO_ACP_MODEL_TOKEN"]!;
  const post = (extension = "/messages", headers: Record<string, string> = {}, payload: unknown = request) =>
    fetch(url + extension, { method: "POST", headers: { "content-type": "application/json", "x-api-key": token, ...headers },
      body: JSON.stringify(payload) });
  return { valid, relay, resolve, send, token, post, controller, url, close: () => proxy.close(),
    begin: () => relay.begin(controller.signal, () => requireCurrent(valid.prompt)) };
}

describe("approved local engine model", () => {
  it("rejects inline credentials, provider URLs, incompatible engines and implicit access through native accounts", () => {
    const engine = { id: "fixture", name: "Fixture", protocol: "acp", entry: "task.mjs", byokModel: "anthropic-messages" };
    expect(parseExtensionTaskEngines([engine])).toEqual([engine]);
    for (const alternate of [{ apiKey: key }, { baseUrl: "https://provider.invalid" }, { protocol: "other" },
      { byokModel: true }, { byokModel: { modelId: "unapproved" } }]) {
      expect(() => parseExtensionTaskEngines([{ ...engine, ...alternate }])).toThrow();
    }
    const entry = { enabled: true, backendId: "pi", kind: "api_key", credentialReferenceIds: ["ref"],
      provider: { id: "messages", api: "anthropic-messages", models: [{ id: "original" }] } };
    const providers = {
      list: () => [entry, { ...entry, backendId: "other", enabled: false }, { ...entry, backendId: "oauth", nativeCredentialReferenceId: "account" },
        { ...entry, kind: "subscription", backendId: "subscription" }, { ...entry, backendId: "open", provider: { ...entry.provider, keyless: true } }],
      resolveSessionModel: () => ({ id: "original" }), describeInferenceRoute: () => ({ generationId: "first" })
    } as unknown as ProviderCatalogManager;
    expect(engineModelChoices(providers)).toEqual([model]);
  });

  it("uses only the original route inside one turn, filters headers, clamps output and reports the original usage once", async () => {
    const f = await fixture();
    try {
      expect(f.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/engine\/[\da-f-]+\/v1$/u);
      expect(JSON.stringify(f.relay.environment)).not.toContain(key);
      expect((await f.post()).status).toBe(403);
      expect(f.resolve).not.toHaveBeenCalled();
      const finish = f.begin();
      expect(f.begin).toThrow();
      for (const [path, headers] of [
        ["/messages/count_tokens", {}], ["/messages?redirect=true", {}], ["/messages", { "x-api-key": "other" }],
        ["/messages", { authorization: "Bearer other" }], ["/messages", { origin: "https://untrusted.invalid" }],
        ["/messages", { "content-encoding": "deflate" }], ["/messages", { "content-type": "text/plain" }]
      ] as const) expect((await f.post(path, headers)).ok).toBe(false);
      expect((await f.post("/messages", {}, { max_tokens: 1 })).ok).toBe(false);
      expect(f.send).not.toHaveBeenCalled();
      const response = await f.post("/messages?beta=true", { authorization: "Bearer " + f.token, cookie: "private", session_id: "alternate" });
      expect(await response.json()).toMatchObject({ type: "message" });
      const [address, init] = f.send.mock.calls[0]!;
      expect(String(address)).toBe("https://provider.invalid/v1/messages?beta=true");
      expect(init?.redirect).toBe("manual");
      const headers = new Headers(init?.headers);
      expect(headers.get("x-api-key")).toBe(key);
      for (const name of ["authorization", "cookie", "session_id"]) expect(headers.get(name)).toBeNull();
      expect(JSON.parse(String(init?.body))).toEqual({ ...request, model: "original", max_tokens: 32 });
      expect(finish()).toMatchObject({ inputTokens: 11, outputTokens: 4, cacheReadTokens: 2, cacheWriteTokens: 3, totalTokens: 20,
        nativeAccounting: { models: [{ modelId: "original", totalTokens: 20 }], requests: [{ modelId: "original" }] } });
      expect((await f.post()).ok).toBe(false);
      f.valid.generation = "replaced";
      expect(f.begin).toThrow();
      f.relay.close();
      expect((await f.post()).ok).toBe(false);
      expect(f.send).toHaveBeenCalledOnce();
    } finally { await f.close(); }
  });

  it.each(["owner", "credential", "grant", "prompt"] as const)("aborts an in-flight reply after the original %s is lost", async fence => {
    let signal: AbortSignal | undefined;
    const f = await fixture(async (_url, init) => {
      signal = init!.signal!;
      return new Response(new ReadableStream(), { headers: { "content-type": "text/event-stream" } });
    });
    try {
      const finish = f.begin();
      const pending = f.post();
      await vi.waitFor(() => expect(signal?.aborted).toBe(false));
      f.valid[fence] = false;
      await vi.waitFor(() => expect(signal?.aborted).toBe(true));
      expect((await pending).ok).toBe(false);
      expect(finish()).toBeUndefined();
      expect((await f.post()).ok).toBe(false);
      expect(f.send).toHaveBeenCalledOnce();
    } finally { await f.close(); }
  });

  it("enforces eight in flight and never resends cancelled calls", async () => {
    const f = await fixture(async (_url, init) => new Promise((_resolve, reject) => {
      init!.signal!.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
    }));
    try {
      f.begin();
      const pending = Array.from({ length: 8 }, () => f.post());
      await vi.waitFor(() => expect(f.send).toHaveBeenCalledTimes(8));
      expect((await f.post()).status).toBe(529);
      f.controller.abort();
      expect((await Promise.all(pending)).every(response => !response.ok)).toBe(true);
      expect(f.send).toHaveBeenCalledTimes(8);
    } finally { await f.close(); }
  });

  it("retries explicit transient failures but never follows redirects or replays an ambiguous disconnect", async () => {
    let call = 0;
    const f = await fixture(async () => {
      switch (++call) {
        case 1: return new Response(key, { status: 503 });
        case 2: return reply();
        case 3: return new Response(key, { status: 529, headers: { "retry-after": "5", "set-cookie": key } });
        case 4: return Response.redirect("https://elsewhere.invalid/" + key);
        default: throw new Error(key);
      }
    });
    try {
      f.begin();
      expect((await f.post()).ok).toBe(true);
      const paused = await f.post();
      expect(paused.status).toBe(529);
      expect(paused.headers.get("retry-after")).toBe("5");
      for (const response of [paused, await f.post(), await f.post()]) {
        expect(response.ok).toBe(false);
        expect(response.headers.has("set-cookie")).toBe(false);
        expect(await response.text()).not.toContain(key);
      }
      expect(call).toBe(5);
    } finally { await f.close(); }
  });

  it("rejects split and encoded credential reflections and overlong stream frames before releasing bytes", async () => {
    const chunks = [
      ['{"text":"\\u0074est-key-not-in-the-engine"}'],
      ['data: {"text":"test-key-', 'not-in-the-engine"}\n\n'],
      ['data: {"text":"%74est-key-not-in-the-engine"}\n\n'],
      ["data: ", "x".repeat(4 * 1024 * 1024)]
    ];
    const f = await fixture(async () => {
      const parts = chunks.shift()!;
      return new Response(new ReadableStream({ start(controller) {
        for (const part of parts) controller.enqueue(new TextEncoder().encode(part));
        controller.close();
      } }), { headers: { "content-type": parts[0]!.startsWith("data:") ? "text/event-stream" : "application/json" } });
    });
    try {
      const finish = f.begin();
      while (chunks.length) {
        const response = await f.post();
        expect(response.status).toBe(502);
        expect(await response.text()).not.toContain("not-in-the-engine");
      }
      expect(finish()).toBeUndefined();
    } finally { await f.close(); }
  });
});
