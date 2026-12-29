import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { channel } from "node:diagnostics_channel";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { OperationalStore } from "@joko/store";
import { providerCredentialHoldSettingKey } from "./provider-rate-limit.js";
import { createCodexAdapter } from "@joko/adapter-codex";
import { CLAUDE_LOCAL_MANAGED_PROVIDER_SUPPORT, claudeManagedThinkingLevels } from "@joko/adapter-claude-code";
import { MAX_NATIVE_PROMPT_AUDIO_BYTES, modelTokenPricesAt } from "@joko/core";
import type { AdapterContext, EventPayload, ManagedProviderRouteOwner, NativeSessionBinding, SessionDescriptor, TargetDescriptor } from "@joko/core";
import { FakeBackendAdapter, PI_LIKE_PROFILE } from "@joko/testkit";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import { CredentialManager, ProviderCatalogManager } from "./credential-manager.js";
import { CredentialVault } from "./credential-vault.js";
import { assertManagedProviderOwner, ManagedProviderProxy, normalizeAgnesResponsesSearch } from "./managed-provider-proxy.js";
import { isConfirmedTaskModelGroupOverload } from "./session-runtime-recovery.js";
import { mkdtemp } from "./test-paths.js";

type FixtureBody = string | ((turnMetadata: string | undefined) => string);

async function fixture(
  nativeProbe: false | "environment" | "image" | "audio" | "generation" = false,
  protocol: "openai-responses" | "openai-completions" | "anthropic-messages" = "openai-responses",
  providerId = "provider",
  configuredPath?: string | null,
  clientProtocol?: "anthropic-messages",
  officialRoute?: { readonly baseUrl: string; readonly modelId: string; readonly supportsFastMode?: boolean; readonly accountKey?: boolean }
) {
  const directory = await mkdtemp(join(tmpdir(), "joko-provider-proxy-"));
  const store = new OperationalStore(join(directory, "store.db"));
  if (nativeProbe === "generation") store.upsertBackend({
    id: "runtime", adapterKind: "codex", instanceGeneration: 3, displayName: "Codex", version: "1",
    health: "healthy", installationState: "installed", authenticationState: "not_required",
    models: [], tools: [], capabilities: new Map(), diagnostics: []
  });
  const credentials = new CredentialManager({ vault: await CredentialVault.open(join(directory, "vault.key")), storagePath: join(directory, "credentials.json") });
  await credentials.initialize();
  const disabledModels = new Set<string>();
  const providers = new ProviderCatalogManager({ store, credentials, nativeBackendId: "native-owner", modelEnabled: (_backendId, _providerId, modelId) => !disabledModels.has(modelId) });
  providers.initialize();
  const received: { path: string; model: string; authorization: string | undefined }[] = [];
  const receivedBodies: Record<string, unknown>[] = [];
  const imageRequests: { path: string; contentType?: string; authorization?: string; actor?: string; body: Buffer }[] = [];
  const forwardedProxyTokens: Array<string | undefined> = [];
  const forwardedActors: Array<string | undefined> = [];
  const forwardedFedrampHeaders: Array<string | undefined> = [];
  const forwardedClaudeKeys: Array<string | undefined> = [];
  const nativeReceived: {
    path: string;
    model: string;
    authorization: string | undefined;
    accountId: string | undefined;
    fedramp: string | undefined;
  }[] = [];
  let retryAfter: string | undefined;
  let hold = false; let rejection: { status: number; body?: string } | undefined; let pending: ServerResponse | undefined; let closed = false;
  let beforeHeaders: Promise<void> | undefined;
  let fixtureResponseBody: FixtureBody = "data: fixture\n\n";
  let fixtureResponseContentType = "text/event-stream";
  let nativeResponseBody = "data: native fixture\n\n";
  let toolOutcome: "absent" | "present" | "denied" | undefined;
  const upstream = createServer(async (request, response) => {
    if (nativeProbe === "audio" && request.method === "GET") {
      if (!request.url?.split("?")[0]?.endsWith("/models")) { response.writeHead(404); response.end(); return; }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ data: [
        { id: owner.modelId, input_modalities: ["text", "audio"] },
        { id: "child-model", input_modalities: ["text"] }
      ] }));
      return;
    }
    const bytes: Buffer[] = []; for await (const chunk of request) bytes.push(Buffer.from(chunk));
    if (request.url?.includes("/images/")) {
      imageRequests.push({ path: request.url, contentType: request.headers["content-type"], authorization: request.headers.authorization,
        actor: request.headers["x-openai-actor-authorization"] as string | undefined, body: Buffer.concat(bytes) });
      if (beforeHeaders !== undefined) await beforeHeaders;
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ data: [{ b64_json: "YWJj" }] }));
      return;
    }
    const body = JSON.parse(Buffer.concat(bytes).toString());
    receivedBodies.push(body);
    received.push({ path: request.url!, model: body.model, authorization: request.headers.authorization });
    forwardedProxyTokens.push(request.headers["x-joko-provider-proxy-token"] as string | undefined);
    forwardedActors.push(request.headers["x-openai-actor-authorization"] as string | undefined);
    forwardedFedrampHeaders.push(request.headers["x-openai-fedramp"] as string | undefined);
    forwardedClaudeKeys.push(request.headers["x-api-key"] as string | undefined);
    if (beforeHeaders !== undefined) await beforeHeaders;
    if (typeof configuredPath === "string" && request.url !== configuredPath && request.url !== `${configuredPath.replace(/\/$/u, "")}/compact`) {
      response.writeHead(404); response.end(); return;
    }
    if (rejection !== undefined) {
      if (retryAfter !== undefined) response.setHeader("retry-after", retryAfter);
      response.writeHead(rejection.status, rejection.body === undefined
        ? { location: "https://external.invalid/", "content-type": "text/plain" }
        : { "content-type": "application/json" });
      response.end(rejection.body ?? "upstream-private-detail");
      return;
    }
    response.writeHead(200, { "content-type": fixtureResponseContentType });
    if (nativeProbe === "environment" || nativeProbe === "audio" || nativeProbe === "generation") {
      const index = received.length;
      const toolOutput = protocol === "openai-completions" && Array.isArray(body.messages)
        ? body.messages.find((item: Record<string, unknown>) => item.role === "tool" && item.tool_call_id === "check-tool-environment")?.content
        : Array.isArray(body.input) ? body.input.find((item: Record<string, unknown>) => item.type === "function_call_output"
          && item.call_id === "check-tool-environment")?.output : undefined;
      if (typeof toolOutput === "string") {
        if (toolOutput.includes("blocked by policy")) toolOutcome = "denied";
        else if (toolOutput.includes("TOKEN_PRESENT")) toolOutcome = "present";
        else if (toolOutput.includes("TOKEN_ABSENT")) toolOutcome = "absent";
      }
      const item = index === 1 && nativeProbe === "environment"
        ? { id: `item-${index}`, type: "function_call", status: "completed", call_id: "check-tool-environment", name: "exec_command", arguments: JSON.stringify({
            cmd: process.platform === "win32"
              ? "if (Test-Path Env:JOKO_PROVIDER_PROXY_TOKEN) { Write-Output 'TOKEN_PRESENT' } else { Write-Output 'TOKEN_ABSENT' }"
              : "if printenv JOKO_PROVIDER_PROXY_TOKEN >/dev/null; then printf TOKEN_PRESENT; else printf TOKEN_ABSENT; fi",
            ...(process.platform === "win32" ? { shell: "powershell.exe", login: false } : {})
          }) }
        : { id: `item-${index}`, type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: "Local managed response", annotations: [] }] };
      const emit = (value: unknown) => response.write(`data: ${JSON.stringify(value)}\n\n`);
      if (protocol === "openai-completions") {
        const name: string | undefined = body.tools?.find((tool: { function: { name: string } }) =>
          tool.function.name === "exec_command" || tool.function.name.endsWith("__exec_command"))?.function.name;
        if (item.type === "function_call" && name === undefined) {
          response.end('data: {"error":{"message":"Missing the advertised native fixture tool."}}\n\n');
          return;
        }
        const delta = item.type === "function_call"
          ? { tool_calls: [{ index: 0, id: item.call_id, type: "function", function: { name, arguments: item.arguments } }] }
          : { content: "Local managed response" };
        emit({ id: `response-${index}`, choices: [{ index: 0, delta, finish_reason: null }] });
        emit({ id: `response-${index}`, choices: [{ index: 0, delta: {}, finish_reason: item.type === "function_call" ? "tool_calls" : "stop" }] });
        emit({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } });
        response.end("data: [DONE]\n\n");
        return;
      }
      emit({ type: "response.created", response: { id: `response-${index}`, status: "in_progress", output: [] } });
      emit({ type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } });
      if (item.type === "message") emit({ type: "response.output_text.delta", output_index: 0, item_id: item.id, content_index: 0, delta: "Local managed response" });
      emit({ type: "response.output_item.done", output_index: 0, item });
      emit({ type: "response.completed", response: { id: `response-${index}`, status: "completed", model: body.model, output: [item], usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 } } });
      response.end(); return;
    }
    const metadata = request.headers["x-codex-turn-metadata"];
    response.write(typeof fixtureResponseBody === "string" ? fixtureResponseBody
      : fixtureResponseBody(typeof metadata === "string" ? metadata : undefined));
    if (hold) { pending = response; response.once("close", () => { closed = true; }); }
    else response.end();
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const endpoint = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
  let ownerCurrent = true; let sessionPresent = true;
  let checkOwner: ((owner: ManagedProviderRouteOwner) => void) | undefined;
  const routedFetch: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.origin === endpoint) return await fetch(input, init);
    if (officialRoute !== undefined && url.origin === new URL(officialRoute.baseUrl).origin) {
      return await fetch(new URL(url.pathname + url.search, endpoint), init);
    }
    const headers = new Headers(init?.headers);
    const body = JSON.parse(typeof init?.body === "string" ? init.body : Buffer.from(init?.body as Uint8Array).toString("utf8"));
    nativeReceived.push({
      path: url.pathname,
      model: body.model,
      authorization: headers.get("authorization") ?? undefined,
      accountId: headers.get("chatgpt-account-id") ?? undefined,
      fedramp: headers.get("x-openai-fedramp") ?? undefined
    });
    return new Response(nativeResponseBody, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  const proxy = new ManagedProviderProxy({
    providers,
    fetch: routedFetch,
    assertOwner: owner => {
      if (!ownerCurrent || !sessionPresent) throw new Error("Owner changed");
      checkOwner?.(owner);
    }
  });
  await proxy.start();
  const port = proxy.createRuntime({ backendId: "runtime", generation: 3,
    support: { protocols: [protocol], fields: nativeProbe === "generation" ? ["image_generation"] : [] }, clientProtocol,
    assertCurrent: () => { if (!ownerCurrent) throw new Error("Runtime changed"); } });
  const owner = { backendId: "runtime", backendInstanceGeneration: 3, targetId: "target", sessionId: "session", sessionGeneration: 4, providerId, modelId: officialRoute?.modelId ?? "model" };
  const requestPath = configuredPath === null ? undefined : configuredPath ?? (protocol === "anthropic-messages" ? "/custom/messages"
    : protocol === "openai-completions" ? "/custom/chat/completions" : "/custom/responses");
  const baseUrl = officialRoute?.baseUrl ?? (configuredPath === null ? `${endpoint}/v1` : endpoint);
  const catalogModels = [
    { id: owner.modelId, ...(officialRoute?.supportsFastMode === undefined ? {} : { supportsFastMode: officialRoute.supportsFastMode }),
      ...(nativeProbe === "audio" ? {} : { input: nativeProbe === "image" ? ["text", "image"] as const : ["text"] as const }),
      contextWindow: 64_000, maxTokens: 4_000 },
    { id: "child-model", input: ["text"] as const, contextWindow: 128_000, maxTokens: 8_000 }
  ];
  const write = async (revision: bigint, secret: string, modelEndpoint?: string) => {
    const reference = `credential-${revision}`;
    const ticket = credentials.createUploadTicket(); credentials.upload(ticket.credentialUploadTicketId, secret);
    await credentials.commitUpload({ credentialUploadTicketId: ticket.credentialUploadTicketId, credentialReferenceId: reference, displayName: "Provider credential", kind: "api_key" });
    await providers.upsertConfiguration({ providerId, displayName: "Provider", kind: "custom_endpoint", enabled: true, expectedVersion: revision,
      runtimes: [{ backendId: "runtime", ...(nativeProbe === "generation" && revision === 0n ? { supportsImageGeneration: true } : {}),
        provider: { id: providerId, api: protocol, baseUrl, apiKeyEnv: "PROVIDER_KEY",
        ...(officialRoute?.accountKey ? {} : { headers: { "X-Joko-Provider-Proxy-Token": { env: "PROVIDER_KEY" } } }),
        models: modelEndpoint === undefined ? catalogModels : catalogModels.map(model => model.id === owner.modelId ? { ...model, baseUrl: modelEndpoint } : model) },
        credentialBindings: { PROVIDER_KEY: reference }, credentialOrigin: new URL(baseUrl).origin, requestPath }] });
  };
  await write(0n, "first-private-provider-credential");
  const markProviderUnavailable = async () => {
    await providers.upsert({
      backendId: "runtime",
      credentialOrigin: endpoint,
      provider: {
        id: providerId,
        api: protocol,
        baseUrl: endpoint,
        apiKeyEnv: "PROVIDER_KEY",
        headers: { "X-Joko-Provider-Proxy-Token": { env: "PROVIDER_KEY" } },
        models: catalogModels
      },
      requestPath,
      displayName: "Provider",
      kind: "custom_endpoint",
      credentialBindings: { PROVIDER_KEY: "credential-0" },
      enabled: true,
      supportsLogin: false,
      supportsLogout: true,
      supportsRefresh: false,
      error: "Provider catalog is unavailable.",
      expectedVersion: 1n
    });
  };
  return { directory, store, credentials, providers, proxy, port, owner, received, receivedBodies, nativeReceived, forwardedProxyTokens, forwardedFedrampHeaders, forwardedClaudeKeys,
    disableModel: (modelId: string) => disabledModels.add(modelId),
    checkOwnerWith: (check: (owner: ManagedProviderRouteOwner) => void) => { checkOwner = check; },
    write, markProviderUnavailable, requestPath, imageRequests, forwardedActors,
    token: port.environment[port.secretEnvironmentNames[0]!]!, toolOutcome: () => toolOutcome,
    hold: () => { hold = true; }, reject: (status = 302, body?: string, retry?: string) => { retryAfter = retry; rejection = { status, ...(body === undefined ? {} : { body }) }; },
    delayHeadersUntil: (gate: Promise<void>) => { beforeHeaders = gate; },
    respondWith: (body: FixtureBody, contentType = "text/event-stream") => {
      fixtureResponseBody = body;
      fixtureResponseContentType = contentType;
    },
    respondNativeWith: (body: string) => { nativeResponseBody = body; },
    retire: () => { ownerCurrent = false; }, closed: () => closed, sessionPresent: (present: boolean) => { sessionPresent = present; },
    finish: () => pending?.end(),
    dispose: async () => { port.dispose(); await proxy.close(); upstream.closeAllConnections(); await new Promise<void>((resolve) => upstream.close(() => resolve())); store.close(); }
  };
}

function chatEvent(value: unknown): string {
  return `data: ${JSON.stringify(value)}\n\n`;
}

function responsesEvents(body: string): Record<string, unknown>[] {
  return body.split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6)));
}

describe("Managed Provider native proxy", () => {
  it("admits native Codex image generation and binary edits only on the opted-in live Responses root", async () => {
    const f = await fixture("generation", "openai-responses", "provider", "/tenant/responses/");
    try {
      const reopened = new ProviderCatalogManager({ store: f.store, credentials: f.credentials, nativeBackendId: "native-owner" });
      reopened.initialize();
      expect(reopened.get("runtime", "provider").supportsImageGeneration).toBe(true);
      const binding = await f.port.prepare(f.owner);
      expect(binding.supportsImageGeneration).toBe(true);
      const generation = "/images/generations";
      const png = Buffer.from([0, 255, 13, 10, 0, 1]);
      const edit = Buffer.concat([Buffer.from('--part\r\nContent-Disposition: form-data; name="image"; filename="in.png"\r\n\r\n'), png, Buffer.from("\r\n--part--\r\n")]);
      const body = JSON.stringify({ model: "image-model", prompt: "Draw a leaf" });
      const post = (path: string, input: string | Buffer<ArrayBuffer> = body, headers: Record<string, string> = {}) => fetch(binding.baseUrl + path, {
        method: "POST", headers: { authorization: "Bearer " + f.token, "content-type": "application/json",
          "x-openai-actor-authorization": "local-image-extension", ...headers }, body: input });
      const operation = { operationId: "image-turn", signal: new AbortController().signal, assertCurrent: () => undefined };
      expect((await post(generation)).status).toBe(409);
      const restricted = await binding.activate(operation);
      expect((await post(generation)).status).toBe(403);
      restricted.release();
      const lease = await binding.activate({ ...operation, allowImageGeneration: true });
      expect((await post(generation, body, { authorization: "Bearer wrong" })).status).toBe(403);
      expect((await post(generation, body, { "x-openai-subagent": "child" })).status).toBe(403);
      expect((await post("/images/variations")).status).toBe(404);
      expect((await post(generation + "?other=1")).status).toBe(403);
      expect((await post(generation, edit, { "content-type": "multipart/form-data; boundary=part" })).status).toBe(400);
      expect(f.imageRequests).toEqual([]);
      for (const result of [await post(generation), await post("/images/edits", edit, { "content-type": "multipart/form-data; boundary=part" })]) {
        expect(result.status).toBe(200);
        expect(await result.json()).toEqual({ data: [{ b64_json: "YWJj" }] });
      }
      const original = { actor: undefined, authorization: "Bearer first-private-provider-credential" };
      expect(f.imageRequests).toEqual([
        { ...original, path: generation, contentType: "application/json", body: Buffer.from(body) },
        { ...original, path: "/images/edits", contentType: "multipart/form-data; boundary=part", body: edit }
      ]);
      let release!: () => void;
      f.delayHeadersUntil(new Promise<void>(resolve => { release = resolve; }));
      const pending = post(generation);
      await vi.waitFor(() => expect(f.imageRequests).toHaveLength(3));
      await f.write(f.providers.get("runtime", "provider").version, "replacement-key");
      release();
      const late = await pending;
      expect(late.ok).toBe(false);
      expect(await late.text()).not.toContain("YWJj");
      lease.release(); binding.dispose();
      const replacement = await f.port.prepare(f.owner);
      expect(replacement.supportsImageGeneration).toBeUndefined();
      const next = await replacement.activate({ ...operation, allowImageGeneration: true });
      expect((await fetch(replacement.baseUrl + generation, { method: "POST", headers: { authorization: "Bearer " + f.token }, body })).status).toBe(403);
      expect(f.imageRequests).toHaveLength(3);
      next.release(); replacement.dispose();
    } finally { await f.dispose(); }
  });

  it.each([
    { protocol: "anthropic-messages", modelId: "claude-opus-4-7", path: "/zen/v1/messages", legacy: false },
    { protocol: "anthropic-messages", modelId: "claude-opus-4-7", path: "/zen/v1/messages", legacy: true },
    { protocol: "openai-completions", modelId: "amazon-ergo-1.0", path: "/inference/openai/v1/chat/completions", legacy: true },
    { protocol: "openai-responses", modelId: "tinsel-alpha-free", path: "/inference/openai/v1/responses", legacy: true },
    { protocol: "openai-responses", modelId: "muse-ember-1.1", path: "/inference/openai/v1/responses", legacy: false },
    { protocol: "openai-completions", modelId: "glm-5.3-fast", path: "/inference/openai/v1/chat/completions", legacy: false },
    { protocol: "openai-completions", modelId: "kimi-k3.1-pro-fast", path: "/inference/openai/v1/chat/completions", legacy: false },
    { protocol: "openai-completions", modelId: "kimi-k3.2-flash", path: "/inference/go/openai/v1/chat/completions", legacy: false, go: true },
    { protocol: "openai-responses", modelId: "subq-savant-1.4", path: "/inference/go/openai/v1/responses", legacy: false, go: true },
    { protocol: "openai-responses", modelId: "subq-savant-1.5", path: "/inference/go/openai/v1/responses", legacy: false, go: true }
  ] as const)("sends saved Zen or Go $modelId via $protocol to the declared path (authorization flag: $legacy)", async scenario => {
    const { protocol, modelId, path, legacy } = scenario, go = "go" in scenario;
    const origin = "https://opencode.ai", baseUrl = origin + (go ? "/zen/go/v1" : "/zen/v1");
    const openai = origin + (go ? "/inference/go/openai/v1" : "/inference/openai/v1");
    const messages = protocol === "anthropic-messages";
    const f = await fixture(false, protocol, "saved-zen", null, messages ? protocol : undefined, { baseUrl, modelId });
    const { backendId, providerId } = f.owner;
    try {
      await f.providers.upsertConfiguration({
        providerId, displayName: go ? "OpenCode Go" : "OpenCode Zen", kind: "custom_endpoint", enabled: true,
        expectedVersion: f.providers.get(backendId, providerId).version,
        runtimes: [{ backendId, credentialOrigin: origin, credentialBindings: { PROVIDER_KEY: "credential-0" },
          provider: { id: providerId, api: "openai-completions", baseUrl, apiKeyEnv: "PROVIDER_KEY", catalogPresetId: go ? "opencode-go" : "opencode",
            ...(legacy ? { authHeader: true } : {}),
            models: go ? [{ id: modelId, api: protocol, baseUrl: openai }] : [
              { id: "claude-opus-4-7", api: "anthropic-messages", baseUrl: origin + "/zen" },
              { id: "amazon-ergo-1.0", api: "openai-completions", baseUrl: openai },
              { id: "tinsel-alpha-free", api: "openai-responses", baseUrl: openai },
              { id: "muse-ember-1.1", api: "openai-responses", baseUrl: openai },
              { id: "glm-5.3-fast", api: "openai-completions", baseUrl: openai },
              { id: "kimi-k3.1-pro-fast", api: "openai-completions", baseUrl: openai }
            ] } }]
      });
      expect(f.providers.get(backendId, providerId).provider.authHeader).toBe(legacy ? true : undefined);
      const binding = await f.port.prepare(f.owner);
      expect(binding.protocol).toBe(protocol);
      const lease = await binding.activate({ operationId: "saved-zen-turn", signal: new AbortController().signal, assertCurrent() {} });
      try {
        const prompt = "Use the saved Zen model.";
        const answer = "Reply from the original Zen route.";
        const delta = { type: "response.output_text.delta", delta: answer };
        switch (protocol) {
          case "anthropic-messages":
            f.respondWith(chatEvent({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: answer } })
              + chatEvent({ type: "message_stop" }));
            break;
          case "openai-completions":
            f.respondWith(chatEvent({ id: "zen-chat", choices: [{ index: 0, delta: { content: answer }, finish_reason: null }] })
              + chatEvent({ id: "zen-chat", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) + "data: [DONE]\n\n");
            break;
          case "openai-responses":
            f.respondWith(chatEvent(delta) + chatEvent({ type: "response.completed",
              response: { id: "zen-responses", model: modelId, status: "completed", output: [] } }));
            break;
        }
        const user = { role: "user", content: prompt };
        const send = () => fetch(binding.baseUrl + (messages ? "/v1/messages" : "/responses"), {
          method: "POST",
          headers: { "content-type": "application/json", ...(messages ? { "x-api-key": f.token } : { authorization: `Bearer ${f.token}` }) },
          body: JSON.stringify({ model: modelId, stream: true, ...(messages ? { messages: [user], max_tokens: 100 } : { input: prompt }) })
        });
        const response = await send();
        expect(response.status).toBe(200);
        expect(responsesEvents(await response.text())).toEqual(expect.arrayContaining(messages
          ? [{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: answer } }, { type: "message_stop" }]
          : [expect.objectContaining(delta), expect.objectContaining({ type: "response.completed" })]));
        expect(f.received).toEqual([{ path, model: modelId, authorization: messages ? undefined : "Bearer first-private-provider-credential" }]);
        expect(f.forwardedClaudeKeys).toEqual([messages ? "first-private-provider-credential" : undefined]);
        expect(f.forwardedProxyTokens).toEqual([undefined]);
        expect(f.receivedBodies[0]).toMatchObject({ model: modelId, stream: true,
          ...(protocol === "openai-responses" ? { input: prompt } : { messages: [user] }) });
        expect(f.nativeReceived).toEqual([]);
        await f.credentials.delete("credential-0");
        expect((await send()).ok).toBe(false);
        expect(f.received).toHaveLength(1);
      } finally { lease.release(); binding.dispose(); }
    } finally { await f.dispose(); }
  });

  it.each([
    { baseUrl: "https://opencode.ai/zen/go/v1", effort: "high", wireEffort: "high" },
    { baseUrl: "https://opencode.ai/zen/go/v1", effort: undefined, wireEffort: undefined },
    { baseUrl: "https://opencode.ai/another/v1", effort: "high", wireEffort: undefined },
    { baseUrl: "https://proxy.example/zen/go/v1", effort: "high", wireEffort: undefined }
  ])("sends the OpenCode Go Hy4 request at $baseUrl with $effort only on its declared route", async ({ baseUrl, effort, wireEffort }) => {
    const modelId = "hy4-preview";
    const f = await fixture(false, "openai-completions", "saved-go", null, "anthropic-messages", { baseUrl, modelId });
    const { owner, providers } = f;
    const port = f.proxy.createRuntime({ backendId: owner.backendId, generation: owner.backendInstanceGeneration,
      clientProtocol: "anthropic-messages", support: CLAUDE_LOCAL_MANAGED_PROVIDER_SUPPORT, assertCurrent() {} });
    try {
      const current = providers.get(owner.backendId, owner.providerId);
      await providers.upsertConfiguration({
        providerId: owner.providerId, displayName: "OpenCode Go", kind: "custom_endpoint", enabled: true, expectedVersion: current.version,
        runtimes: [{ backendId: owner.backendId, credentialOrigin: new URL(baseUrl).origin, credentialBindings: { PROVIDER_KEY: "credential-0" },
          provider: { id: owner.providerId, api: "anthropic-messages", baseUrl: new URL("/zen/go", baseUrl).href,
            apiKeyEnv: "PROVIDER_KEY", catalogPresetId: "opencode-go",
            models: [{ id: modelId, api: "openai-completions", baseUrl, input: ["text"], contextWindow: 1_024_000, maxTokens: 64_000,
              reasoning: true, defaultEffort: "high", thinkingLevelMap: { low: null, medium: null, high: "high", xhigh: null, max: null } }] } }]
      });
      const binding = await port.prepare(owner);
      expect(binding.protocol).toBe("openai-completions");
      expect(binding.model.defaultEffort).toBe("high");
      expect(claudeManagedThinkingLevels(binding.model.thinkingLevels, binding.thinkingLevelMap)).toEqual(["high"]);
      const lease = await binding.activate({ operationId: "hy4-preview-turn", signal: new AbortController().signal, assertCurrent() {} });
      try {
        const prompt = "Use the saved Hy4 preview.";
        const reply = "Reply from this Go route.";
        f.respondWith(chatEvent({ id: "go-chat", choices: [{ index: 0, delta: { content: reply }, finish_reason: null }] })
          + chatEvent({ id: "go-chat", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) + "data: [DONE]\n\n");
        const response = await fetch(binding.baseUrl + "/v1/messages", {
          method: "POST", headers: { "content-type": "application/json", "x-api-key": port.environment[port.secretEnvironmentNames[0]!]! },
          body: JSON.stringify({ model: modelId, messages: [{ role: "user", content: prompt }], max_tokens: 4_096, stream: true,
            ...(effort === undefined ? {} : { thinking: { type: "adaptive" }, output_config: { effort: binding.thinkingLevelMap[effort] } }) })
        });
        expect(response.status).toBe(200);
        expect(responsesEvents(await response.text())).toEqual(expect.arrayContaining([
          expect.objectContaining({ type: "content_block_delta", delta: { type: "text_delta", text: reply } }), { type: "message_stop" }
        ]));
        expect(f.received).toEqual([{ path: new URL(baseUrl).pathname + "/chat/completions", model: modelId,
          authorization: "Bearer first-private-provider-credential" }]);
        expect(f.forwardedClaudeKeys).toEqual([undefined]);
        expect(f.receivedBodies[0]).toMatchObject({ model: modelId, messages: [{ role: "user", content: prompt }], stream: true });
        if (wireEffort === undefined) expect(f.receivedBodies[0]).not.toHaveProperty("reasoning_effort");
        else expect(f.receivedBodies[0]).toHaveProperty("reasoning_effort", wireEffort);
      } finally { lease.release(); binding.dispose(); }
    } finally { port.dispose(); await f.dispose(); }
  });

  it.each([
    { id: "gpt-6.3-astra", fast: true, ultra: false },
    { id: "gpt-6.2-sol", fast: true, ultra: true, path: "/v1/responses" },
    { id: "gpt-6.1-terra", fast: true, ultra: false },
    { id: "gpt-6.3-astra", fast: false, ultra: false, denied: true },
    { id: "gpt-6.2-sol", fast: false, ultra: false, path: "/tenant/responses" },
    { id: "gpt-6.2-sol", fast: false, ultra: false, chat: true },
    { id: "gpt-6.2-sol", fast: false, ultra: false, proxy: true },
    { id: "other/gpt-6.2-sol", fast: false, ultra: false }
  ])("qualifies Codex API speed for $id on the bound Responses account %o", async ({ id, fast, ultra, path, denied, chat, proxy }) => {
    const f = await fixture(false, chat ? "openai-completions" : "openai-responses", "my-account", path ?? null, undefined, {
      baseUrl: proxy ? "https://api.openai.com.example.test/v1" : "https://api.openai.com/v1", modelId: id,
      ...(denied && { supportsFastMode: false })
    });
    try {
      const binding = await f.port.prepare(f.owner);
      const catalog = f.port.listModels().find(model => model.modelId === id)!;
      const smart = f.port.listSmartRoutingCandidates!().find(candidate => candidate.model.modelId === id)!;
      for (const model of [catalog, smart.model, binding.model]) {
        expect(model.supportsFastMode).toBe(fast);
        expect(model.supportsUltrafastMode === true).toBe(ultra);
      }
      if (fast) {
        const lease = await binding.activate({ operationId: "speed", signal: new AbortController().signal, assertCurrent() {} });
        try {
          const tier = ultra ? "ultrafast" : "priority";
          const response = await fetch(binding.baseUrl + "/responses", {
            method: "POST", headers: { authorization: "Bearer " + f.token, "content-type": "application/json" },
            body: JSON.stringify({ model: id, service_tier: tier, input: "Check selected speed" })
          });
          expect(response.status).toBe(200);
          await response.text();
          expect(f.received).toMatchObject([{ path: "/v1/responses", model: id }]);
          expect(f.receivedBodies[0]).toMatchObject({ model: id, service_tier: tier });
        } finally { lease.release(); }
      }
      binding.dispose();
    } finally { await f.dispose(); }
  });

  it.each([
    { protocol: "anthropic-messages" as const, client: "anthropic-messages" as const, baseUrl: "https://tokenrhythm.studio", path: "/v1/messages", priced: true },
    { protocol: "anthropic-messages" as const, client: "anthropic-messages" as const, baseUrl: "https://tokenrhythm.studio", path: "/private/messages", priced: false },
    { protocol: "openai-responses" as const, client: undefined, baseUrl: "https://tokenrhythm.studio/v1", path: "/v1/responses", priced: false }
  ])("qualifies the account tariff against the actual $protocol Backend binding at $path", async ({ protocol, client, baseUrl, path, priced }) => {
    const f = await fixture(false, protocol, "account-local-name", path, client, { baseUrl, modelId: "glm-5.1" });
    try {
      const binding = await f.port.prepare(f.owner);
      const catalog = f.port.listModels().find(model => model.modelId === f.owner.modelId)!;
      const at = Date.UTC(2026, 10, 24);
      for (const model of [catalog, binding.model]) {
        expect(model.providerId).toBe(f.owner.providerId);
        expect(modelTokenPricesAt(model, { at: at - 1 })).toBeUndefined();
        expect(modelTokenPricesAt(model, { at })).toEqual(priced ? { currencyCode: "CNY", cost: { input: 8, output: 28, cacheRead: 2 } } : undefined);
      }
      binding.dispose();
    } finally { await f.dispose(); }
  });

  it.each([
    { baseUrl: "https://api.anthropic.com/v1", expected: true },
    { baseUrl: "https://api.anthropic.com.example.test/v1", expected: undefined },
    { baseUrl: "https://api.anthropic.com/extra/v1", expected: undefined }
  ])("prepares Claude tool discovery for the exact endpoint $baseUrl", async ({ baseUrl, expected }) => {
    const f = await fixture(false, "anthropic-messages", "configured-account", null, "anthropic-messages", { baseUrl, modelId: "claude-fixture" });
    try {
      const binding = await f.port.prepare(f.owner);
      expect(binding.supportsDeferredMcpTools).toBe(expected);
      binding.dispose();
    } finally { await f.dispose(); }
  });

  it("uses a custom Messages opt-in only while every subtask model uses the declared route", async () => {
    const f = await fixture(false, "anthropic-messages", "custom", "/tenant/messages", "anthropic-messages");
    const { owner, providers } = f;
    const port = f.proxy.createRuntime({ backendId: owner.backendId, generation: owner.backendInstanceGeneration,
      clientProtocol: "anthropic-messages", support: CLAUDE_LOCAL_MANAGED_PROVIDER_SUPPORT, assertCurrent() {} });
    try {
      const descriptor = await new FakeBackendAdapter({ ...PI_LIKE_PROFILE, id: owner.backendId }).describe();
      f.store.upsertBackend({ ...descriptor, adapterKind: "claude-agent-sdk-stdio", instanceGeneration: owner.backendInstanceGeneration });
      const original = providers.get(owner.backendId, owner.providerId);
      const configure = (models: typeof original.provider.models) => providers.upsertConfiguration({
        providerId: owner.providerId, displayName: "Custom", kind: "custom_endpoint", enabled: true,
        expectedVersion: providers.get(owner.backendId, owner.providerId).version,
        runtimes: [{ backendId: owner.backendId, supportsDeferredTools: true, requestPath: f.requestPath,
          credentialOrigin: "", credentialBindings: {}, provider: { id: owner.providerId, api: "anthropic-messages",
            baseUrl: original.provider.baseUrl, keyless: true, models } }]
      });
      const check = async (expected: true | undefined, modelId = owner.modelId) => {
        const binding = await port.prepare({ ...owner, modelId });
        try { expect(binding.supportsDeferredMcpTools).toBe(expected); } finally { binding.dispose(); }
      };
      await check(undefined);
      await configure(original.provider.models);
      await check(true);
      const olderPort = await f.port.prepare(owner);
      expect(olderPort.supportsDeferredMcpTools).toBeUndefined();
      olderPort.dispose();
      for (const child of [{ id: "child-model", baseUrl: original.provider.baseUrl + "/other" },
        { id: "child-model", api: "openai-responses" as const }]) {
        await configure([{ id: owner.modelId }, child]);
        await check(undefined);
        await check(undefined, child.id);
      }
    } finally { port.dispose(); await f.dispose(); }
  });

  it("dispatches an adopted local Backend and fences the exact Session, workspace and process generations", async () => {
    const f = await fixture();
    try {
      const originalBackendId = "project-backend";
      for (const id of [originalBackendId, f.owner.backendId]) {
        f.store.upsertBackend(await new FakeBackendAdapter({ ...PI_LIKE_PROFILE, id }).describe());
      }
      const target = { id: f.owner.targetId, backendId: originalBackendId, displayName: "Workspace", workspaceRoot: f.directory, managed: false, trusted: true };
      f.store.upsertTarget(target);
      const session: SessionDescriptor = { id: f.owner.sessionId, targetId: target.id, backendId: f.owner.backendId, title: "Adopted runtime",
        binding: { opaqueRef: "adopted-task", generation: f.owner.sessionGeneration }, createdAt: 1, updatedAt: 1,
        archived: false, pinned: false, permissionMode: "ask", planMode: false, fastMode: false,
        providerId: f.owner.providerId, modelId: f.owner.modelId };
      expect(() => f.store.createSession(session)).toThrow("Session backend does not match its target backend.");
      f.store.createSession(session, { localRuntimeBackendSelection: true });
      let targetOverride: TargetDescriptor | undefined;
      let sessionGeneration = session.binding.generation;
      let backendGeneration = f.owner.backendInstanceGeneration;
      f.checkOwnerWith(owner => {
        const stored = f.store.getSession(owner.sessionId).descriptor;
        assertManagedProviderOwner(owner, { ...stored, binding: { ...stored.binding, generation: sessionGeneration } },
          targetOverride ?? f.store.getTarget(owner.targetId).descriptor, { state: "available", generation: backendGeneration });
      });
      const binding = await f.port.prepare(f.owner);
      const lease = await binding.activate({ operationId: "adopted-local-turn", signal: new AbortController().signal, assertCurrent: () => undefined });
      const request = () => fetch(`${binding.baseUrl}/responses`, {
        method: "POST", headers: { authorization: `Bearer ${f.token}`, "content-type": "application/json" },
        body: JSON.stringify({ model: f.owner.modelId, input: "Use the adopted route" })
      });
      try {
        const success = await request();
        expect(success.status).toBe(200);
        await success.text();
        for (const changed of [
          { ...target, trusted: false },
          { ...target, remoteWorkspace: { kind: "ssh", hostTargetId: "ssh-target", hostId: "host", workspaceRoot: "/work" } } as const,
          { ...target, remoteWorkspace: { kind: "device_peer", controllerDeviceId: "controller", targetDeviceId: "peer", workspaceRoot: "/work" } } as const
        ]) {
          targetOverride = changed;
          expect((await request()).ok).toBe(false);
        }
        targetOverride = undefined;
        sessionGeneration++;
        expect((await request()).ok).toBe(false);
        sessionGeneration--;
        backendGeneration++;
        expect((await request()).ok).toBe(false);
        expect(f.received).toMatchObject([{ path: f.requestPath, model: f.owner.modelId }]);
      } finally { lease.release(); binding.dispose(); }
    } finally { await f.dispose(); }
  });

  it("keeps Kimi Messages tool exchanges unique across duplicate history, compaction, and runtime reattachment", async () => {
    const f = await fixture(false, "anthropic-messages", "configured-kimi-account", null, "anthropic-messages", {
      baseUrl: "https://api.kimi.com/coding", modelId: "k3.1-pro"
    });
    const start = (id: string) => ({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id, name: "Read", input: {} } });
    const delta = chatEvent({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"path":"note.txt"}' } });
    const call = (id: string) => ({ role: "assistant", content: [{ type: "tool_use", id, name: "Read", input: {} }] });
    const result = (id: string, content: string) => ({ role: "user", content: [{ type: "tool_result", tool_use_id: id, content }] });
    const emptyHistory = [{ role: "user", content: "Read another file." }];
    try {
      const turn = async (operationId: string, messages: readonly unknown[], sessionId = f.owner.sessionId, stream = true) => {
        const binding = await f.port.prepare({ ...f.owner, sessionId });
        const lease = await binding.activate({ operationId, signal: new AbortController().signal, assertCurrent: () => undefined });
        try {
          const response = await fetch(`${binding.baseUrl}/v1/messages`, {
            method: "POST", headers: { "content-type": "application/json", "x-api-key": f.token },
            body: JSON.stringify({ model: f.owner.modelId, messages, stream, max_tokens: 100 })
          });
          expect(response.status).toBe(200);
          return await response.text();
        } finally { lease.release(); binding.dispose(); }
      };
      f.respondWith(chatEvent(start("Read_7")) + delta);
      const first = await turn("kimi-first", emptyHistory);
      expect(first).toBe(chatEvent(start("Read_7")) + delta);
      const compacted = await turn("kimi-compacted", emptyHistory);
      expect(compacted).toBe(chatEvent(start("Read_7_dup2")) + delta);
      const repaired = await turn("kimi-duplicate-history", [
        call("Read_7"), result("Read_7", "first result"), call("Read_7"), result("Read_7", "second result"),
        call("Read_7_dup2"), result("Read_7_dup2", "already has that suffix")
      ]);
      expect(repaired).toBe(chatEvent(start("Read_7_dup4")) + delta);
      expect(f.receivedBodies.at(-1)?.messages).toEqual([
        call("Read_7"), result("Read_7", "first result"), call("Read_7_dup3"), result("Read_7_dup3", "second result"),
        call("Read_7_dup2"), result("Read_7_dup2", "already has that suffix")
      ]);
      expect(await turn("kimi-separate-task", emptyHistory, "another-task")).toBe(first);
      const json = JSON.stringify({ type: "message", content: [start("Read_7").content_block] });
      f.respondWith(json, "application/json");
      expect(await turn("kimi-json", emptyHistory, f.owner.sessionId, false)).toBe(json);
      expect(f.received.every(request => request.path === "/coding/v1/messages" && request.model === "k3.1-pro")).toBe(true);
      expect(f.forwardedClaudeKeys.every(key => key === "first-private-provider-credential")).toBe(true);
    } finally { await f.dispose(); }
  });

  it("scopes Claude child usage corrections to one dispatched request, including replayed estimates", async () => {
    const f = await fixture(false, "anthropic-messages", "claude-messages-provider", null, "anthropic-messages");
    try {
      const binding = await f.port.prepare(f.owner);
      const lease = await binding.activate({ operationId: "corrected", signal: new AbortController().signal, assertCurrent() {} });
      const initial = { input_tokens: 80, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 6,
        cache_creation: { ephemeral_1h_input_tokens: 6 } };
      const final = { input_tokens: 1, output_tokens: 9, cache_read_input_tokens: 76, cache_creation_input_tokens: 4,
        cache_creation: { ephemeral_1h_input_tokens: 1, ephemeral_5m_input_tokens: 3 } };
      const send = async (id: string, agent: string, replayId: string, closed = true, opening: Record<string, unknown> = initial) => {
        const start = (key: string) => chatEvent({ type: "message_start", message: { id: key, model: f.owner.modelId, usage: opening } });
        const confirmation = chatEvent({ type: "message_delta", usage: final });
        const payload = start(id) + confirmation + start(replayId) + chatEvent({ type: "message_delta", usage: { input_tokens: 80 } })
          + confirmation + (closed ? chatEvent({ type: "message_stop" }) : "");
        f.respondWith(payload, "text/event-stream; charset=utf-8");
        const response = await fetch(binding.baseUrl + "/v1/messages", {
          method: "POST", headers: { "content-type": "application/json", "x-api-key": f.token, "x-claude-code-session-id": "s1",
            "x-claude-code-agent-id": agent },
          body: JSON.stringify({ model: f.owner.modelId, messages: [{ role: "user", content: "private" }], max_tokens: 10 })
        });
        expect(await response.text()).toBe(payload);
      };
      await send("a", "child", "a");
      const receipt = { requestId: "a", modelId: f.owner.modelId, requestedAt: expect.any(Number), fastMode: false,
        inputTokens: 1, outputTokens: 9, cacheReadTokens: 76, cacheWriteTokens: 4, cacheWrite1hTokens: 1, totalTokens: 90 };
      expect(lease.claudeChildRequests?.("s1", "child")).toEqual([{ ...receipt,
        promptEstimate: { inputTokens: 80, cacheReadTokens: 0, cacheWriteTokens: 6, cacheWrite1hTokens: 6 } }]);
      await send("b", "sibling", "other");
      expect(lease.claudeChildRequests?.("s1", "sibling")).toEqual([]);
      await send("c", "child", "c", false);
      expect(lease.claudeChildRequests?.("s1", "child")).toEqual([receipt]);
      await send("d", "sparse", "d", true, { input_tokens: 80, output_tokens: 0 });
      expect(lease.claudeChildRequests?.("s1", "sparse")).toEqual([{ ...receipt, requestId: "d",
        promptEstimate: { inputTokens: 80, cacheReadTokens: 0, cacheWriteTokens: 0, cacheWrite1hTokens: 0 } }]);
      lease.release();
    } finally { await f.dispose(); }
  });

  it.each(["json", "sse"])("scopes Claude child usage to the original native session and live lease (%s)", async format => {
    const f = await fixture(false, "anthropic-messages", "claude-messages-provider", null, "anthropic-messages");
    try {
      const binding = await f.port.prepare(f.owner);
      const activate = (operationId: string) => binding.activate({ operationId, signal: new AbortController().signal, assertCurrent() {} });
      const lease = await activate("first");
      const post = async (id: string, agent: string | undefined, broken = false) => {
        const usage = { input_tokens: 11, output_tokens: 8, cache_read_input_tokens: 4, cache_creation_input_tokens: 6,
          cache_creation: { ephemeral_1h_input_tokens: 4, ephemeral_5m_input_tokens: 2 } };
        const message = { type: "message", id, model: f.owner.modelId, content: [{ type: "text", text: "private-reply" }], usage };
        const payload = format === "json" ? JSON.stringify({ ...message, ...(broken ? { error: "failed" } : {}) })
          : chatEvent({ type: "message_start", message: { ...message, usage: { ...usage, output_tokens: 0 } } })
          + chatEvent({ type: "message_delta", usage: { output_tokens: 8 } })
          + (broken ? "" : chatEvent({ type: "message_stop" }));
        f.respondWith(payload, format === "json" ? "application/json" : "text/event-stream; charset=utf-8");
        const response = await fetch(binding.baseUrl + "/v1/messages", {
          method: "POST", headers: { "content-type": "application/json", "x-api-key": f.token, "x-claude-code-session-id": "original",
            ...(agent ? { "x-claude-code-agent-id": agent } : {}) },
          body: JSON.stringify({ model: f.owner.modelId, messages: [{ role: "user", content: "private-prompt" }], max_tokens: 10 })
        });
        expect(response.status).toBe(200);
        expect(await response.text()).toBe(payload);
      };
      await post("root", undefined);
      await post("broken", "child", true);
      await post("ambiguous", "child");
      await post("ambiguous", "other");
      await post("confirmed", "child");
      expect(lease.claudeChildRequests?.("original", "other")).toEqual([]);
      expect(lease.claudeChildRequests?.("wrong", "child")).toEqual([]);
      expect(lease.claudeChildRequests?.("original", "child")).toEqual([{
        requestId: "confirmed", modelId: f.owner.modelId, requestedAt: expect.any(Number), fastMode: false,
        inputTokens: 11, outputTokens: 8, cacheReadTokens: 4, cacheWriteTokens: 6, cacheWrite1hTokens: 4, totalTokens: 29
      }]);
      lease.release();
      expect(lease.claudeChildRequests?.("original", "child")).toEqual([]);
      const next = await activate("second");
      expect(next.claudeChildRequests?.("original", "child")).toEqual([]);
      await post("new", "child");
      expect(next.claudeChildRequests?.("original", "child")).toHaveLength(1);
      f.retire();
      expect(next.claudeChildRequests?.("original", "child")).toEqual([]);
      next.release();
    } finally { await f.dispose(); }
  });

  it("accepts the Claude SDK Messages query only with the original model operation", async () => {
    const f = await fixture(false, "anthropic-messages", "claude-messages-provider", null, "anthropic-messages");
    try {
      const binding = await f.port.prepare(f.owner);
      expect((await fetch(`${binding.baseUrl}/api/hello`)).status).toBe(404);
      const post = (search: string, token: string) => fetch(`${binding.baseUrl}/v1/messages${search}`, {
        method: "POST", headers: { "content-type": "application/json", "x-api-key": token },
        body: JSON.stringify({ model: f.owner.modelId, messages: [{ role: "user", content: "Authorized fixture turn" }], max_tokens: 10 })
      });
      expect((await post("?beta=true", "wrong-token")).status).toBe(403);
      expect((await post("?beta=true", f.token)).status).toBe(409);
      expect(f.received).toEqual([]);
      const lease = await binding.activate({ operationId: "claude-beta-turn", signal: new AbortController().signal, assertCurrent: () => undefined });
      try {
        expect((await post("?beta=false", f.token)).status).toBe(403);
        expect((await post("?beta=true", f.token)).status).toBe(200);
        expect(f.received).toMatchObject([{ path: "/v1/messages?beta=true", model: f.owner.modelId }]);
      } finally { lease.release(); }
    } finally { await f.dispose(); }
  });

  it("translates a Claude SDK Messages turn through the selected account's standard Responses endpoint", async () => {
    const f = await fixture(false, "openai-responses", "claude-response-provider", null, "anthropic-messages");
    try {
      expect(f.port.listModels()).toContainEqual(expect.objectContaining({ providerId: f.owner.providerId, modelId: f.owner.modelId, api: "openai-responses" }));
      const binding = await f.port.prepare(f.owner);
      const lease = await binding.activate({ operationId: "ordinary-claude-turn", signal: new AbortController().signal, assertCurrent: () => undefined });
      const request = (path: string, body: Record<string, unknown>) => fetch(`${binding.baseUrl}${path}`, {
        method: "POST", headers: { "x-api-key": f.token, "content-type": "application/json" },
        body: JSON.stringify({ model: f.owner.modelId, messages: [{ role: "user", content: "Hello from Claude" }], ...body })
      });
      try {
        const count = await request("/v1/messages/count_tokens", {});
        expect(count.status).toBe(200);
        expect(await count.json()).toEqual({ input_tokens: expect.any(Number) });
        expect(f.received).toEqual([]);

        const id = "resp-1";
        const response = { id, status: "completed", output: [], usage: { input_tokens: 12, output_tokens: 3, input_tokens_details: { cached_tokens: 4 } } };
        const item = { id: "msg-1", type: "message", role: "assistant", content: [] };
        f.respondWith([
          { type: "response.created", response: { id, status: "in_progress" } },
          { type: "response.output_item.added", output_index: 0, item },
          { type: "response.output_text.delta", output_index: 0, delta: "Exact reply" },
          { type: "response.output_item.done", output_index: 0, item },
          { type: "response.completed", response }
        ].map(chatEvent).join(""));
        const turn = await request("/v1/messages", { max_tokens: 5_000, stream: true });
        expect(turn.status).toBe(200);
        expect(turn.headers.get("content-type")).toContain("text/event-stream");
        expect(responsesEvents(await turn.text())).toEqual([
          expect.objectContaining({ type: "message_start", message: expect.objectContaining({ model: f.owner.modelId }) }),
          expect.objectContaining({ type: "content_block_start" }),
          { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Exact reply" } },
          { type: "content_block_stop", index: 0 },
          { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null },
            usage: { input_tokens: 8, output_tokens: 3, cache_read_input_tokens: 4, cache_creation_input_tokens: 0 } },
          { type: "message_stop" }
        ]);
        expect(f.received).toEqual([{ path: "/v1/responses", model: "model", authorization: "Bearer first-private-provider-credential" }]);
        expect(f.receivedBodies).toEqual([{ model: "model", max_output_tokens: 4_000, stream: true, store: false,
          input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "Hello from Claude" }] }] }]);
        expect(f.forwardedProxyTokens).toEqual([undefined]);
        expect(f.forwardedClaudeKeys).toEqual([undefined]);

        const fallback = await request("/v1/messages", { max_tokens: 2_000, stream: false });
        expect(fallback.status).toBe(200);
        expect(await fallback.json()).toMatchObject({ type: "message", model: "model", content: [{ type: "text", text: "Exact reply" }] });

        f.respondWith(chatEvent({ type: "response.failed", response: { error: { message: "private upstream details" } } }));
        const failed = await request("/v1/messages", { max_tokens: 2_000, stream: true });
        expect(responsesEvents(await failed.text())).toEqual([{ type: "error", error: {
          type: "api_error", message: "The Responses Provider reported a failed request."
        } }]);
      } finally { lease.release(); binding.dispose(); }
    } finally { await f.dispose(); }
  });

  it.each(["aliyun-bailian-token-plan-cn", "aliyun-bailian-token-plan-team-cn"])(
    "bridges the saved %s Claude override and stops forwarding when its original credential is revoked", async providerId => {
      const origin = "https://token-plan.cn-beijing.maas.aliyuncs.com";
      const modelId = "deepseek-v4.1-flash";
      // The fixture redirects this exact origin to the local HTTP recorder.
      const f = await fixture(false, "anthropic-messages", providerId, null, "anthropic-messages",
        { baseUrl: origin + "/apps/anthropic", modelId });
      const { backendId, backendInstanceGeneration } = f.owner;
      const port = f.proxy.createRuntime({ backendId, generation: backendInstanceGeneration,
        clientProtocol: "anthropic-messages", support: CLAUDE_LOCAL_MANAGED_PROVIDER_SUPPORT, assertCurrent() {} });
      try {
        const account = f.providers.get(backendId, providerId);
        await f.providers.upsertConfiguration({
          providerId, displayName: "Bailian", kind: "custom_endpoint", enabled: true, expectedVersion: account.version,
          runtimes: [{ backendId, credentialOrigin: origin, credentialBindings: { PROVIDER_KEY: "credential-0" },
            provider: { ...account.provider, catalogPresetId: providerId, models: [
              { id: modelId, api: "openai-completions", baseUrl: origin + "/compatible-mode/v1", reasoning: true,
                thinkingLevelMap: { low: "low", high: "high", max: "max" }, defaultEffort: "high" },
              { id: "qwen3.8-max" }
            ] } }]
        });
        const binding = await port.prepare(f.owner);
        expect(binding.protocol).toBe("openai-completions");
        expect(binding.thinkingLevelMap).toEqual({ low: "low", high: "high", max: "max" });
        const lease = await binding.activate({ operationId: "bailian-claude-turn", signal: new AbortController().signal, assertCurrent() {} });
        try {
          const send = () => fetch(`${binding.baseUrl}/v1/messages`, {
            method: "POST", headers: { "content-type": "application/json", "x-api-key": port.environment[port.secretEnvironmentNames[0]!]! },
            body: JSON.stringify({ model: modelId, max_tokens: 100, stream: false, messages: [{ role: "user", content: "Fixture" }] })
          });
          f.respondWith([
            { id: "bailian-response", choices: [{ index: 0, delta: { content: "Bailian reply" }, finish_reason: null }] },
            { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }
          ].map(chatEvent).join("") + "data: [DONE]\n\n");
          const reply = await send();
          expect(reply.status).toBe(200);
          expect(await reply.json()).toMatchObject({ type: "message", content: [{ type: "text", text: "Bailian reply" }] });
          expect(f.received).toEqual([{ path: "/compatible-mode/v1/chat/completions", model: modelId,
            authorization: "Bearer first-private-provider-credential" }]);
          expect(f.forwardedClaudeKeys).toEqual([undefined]);
          await f.credentials.delete("credential-0");
          expect((await send()).ok).toBe(false);
          expect(f.received).toHaveLength(1);
        } finally { lease.release(); binding.dispose(); }
      } finally { port.dispose(); await f.dispose(); }
    }
  );

  it("returns Claude tool calls and tool history through the selected Chat Completions route", async () => {
    const f = await fixture(false, "openai-completions", "claude-chat-provider", null, "anthropic-messages");
    try {
      const binding = await f.port.prepare(f.owner);
      const lease = await binding.activate({ operationId: "claude-chat-turn", signal: new AbortController().signal, assertCurrent: () => undefined });
      const request = (body: Record<string, unknown>) => fetch(`${binding.baseUrl}/v1/messages`, {
        method: "POST", headers: { "x-api-key": f.token, "content-type": "application/json" },
        body: JSON.stringify({ model: "model", max_tokens: 5_000, ...body })
      });
      try {
        const toolName = "read_note";
        const callId = "call-note";
        const tools = [{ name: toolName, description: "Read a note", input_schema: { type: "object", properties: { name: { type: "string" } } } }];
        const user = { role: "user", content: "Read the note." };
        f.respondWith([
          { id: "chat-first", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: callId, type: "function", function: { name: toolName, arguments: '{"name":"a"}' } }] }, finish_reason: null }] },
          { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
          { choices: [], usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 } }
        ].map(chatEvent).join("") + "data: [DONE]\n\n");
        const turn = await request({ messages: [user], tools, tool_choice: { type: "tool", name: toolName }, stream: true });
        expect(turn.status).toBe(200);
        expect(responsesEvents(await turn.text())).toEqual(expect.arrayContaining([
          expect.objectContaining({ type: "content_block_start", content_block: expect.objectContaining({ type: "tool_use", id: callId, name: toolName }) }),
          expect.objectContaining({ type: "content_block_delta", delta: { type: "input_json_delta", partial_json: '{"name":"a"}' } }),
          expect.objectContaining({ type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null } }),
          { type: "message_stop" }
        ]));
        expect(f.receivedBodies[0]).toMatchObject({ model: "model", max_tokens: 4_000, stream: true,
          tool_choice: { type: "function", function: { name: toolName } } });
        f.respondWith([
          { id: "chat-second", choices: [{ index: 0, delta: { content: "The note is ready." }, finish_reason: null }] },
          { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }
        ].map(chatEvent).join("") + "data: [DONE]\n\n");
        const reply = await request({ tools, stream: false, messages: [
          user,
          { role: "assistant", content: [{ type: "tool_use", id: callId, name: toolName, input: { name: "a" } }] },
          { role: "user", content: [{ type: "tool_result", tool_use_id: callId, content: "A note" }] }
        ] });
        expect(reply.status).toBe(200);
        expect(await reply.json()).toMatchObject({ type: "message", content: [{ type: "text", text: "The note is ready." }] });
        expect(f.receivedBodies[1]?.["messages"]).toEqual(expect.arrayContaining([{ role: "tool", tool_call_id: callId, content: "A note" }]));
        expect(f.received).toEqual(Array.from({ length: 2 }, () => ({ path: "/v1/chat/completions", model: "model",
          authorization: "Bearer first-private-provider-credential" })));
        expect(f.forwardedClaudeKeys).toEqual([undefined, undefined]);
        await f.credentials.replaceSecret("credential-0", "different-managed-key");
        expect((await request({ messages: [user] })).ok).toBe(false);
        expect(f.received).toHaveLength(2);
      } finally { lease.release(); binding.dispose(); }
    } finally { await f.dispose(); }
  });

  it("sends inference to a saved same-origin model endpoint and rejects a different authority", async () => {
    const f = await fixture(false, "openai-responses", "per-model-provider", null);
    try {
      const configured = f.providers.get(f.owner.backendId, f.owner.providerId);
      const modelEndpoint = new URL("/model-api/v2", configured.provider.baseUrl).href;
      await f.write(configured.version, "managed-model-credential", modelEndpoint);
      const updated = f.providers.get(f.owner.backendId, f.owner.providerId);
      await expect(f.write(updated.version, "different-secret", "https://other.example.test/v2")).rejects.toThrow("configured origin");
      const binding = await f.port.prepare(f.owner);
      const lease = await binding.activate({ operationId: "saved-model-endpoint", signal: new AbortController().signal, assertCurrent: () => undefined });
      try {
        const response = await fetch(`${binding.baseUrl}/responses`, {
          method: "POST", headers: { authorization: `Bearer ${f.token}`, "content-type": "application/json" },
          body: JSON.stringify({ model: f.owner.modelId, input: "Selected model route" })
        });
        expect(response.status).toBe(200);
        await response.text();
        expect(f.received).toEqual([{ path: "/model-api/v2/responses", model: "model", authorization: "Bearer managed-model-credential" }]);
      } finally { lease.release(); binding.dispose(); }
    } finally { await f.dispose(); }
  });

  it("sends the exact saved Responses path and appends a distinct compact suffix", async () => {
    const f = await fixture(false, "openai-responses", "provider", "/tenant/responses/");
    try {
      const binding = await f.port.prepare(f.owner);
      const lease = await binding.activate({ operationId: "exact-responses-path", signal: new AbortController().signal, assertCurrent: () => undefined });
      try {
        for (const path of ["/responses", "/responses/compact"]) {
          const response = await fetch(`${binding.baseUrl}${path}`, {
            method: "POST", headers: { authorization: `Bearer ${f.token}`, "content-type": "application/json" },
            body: JSON.stringify({ model: "model", input: "Test the saved route." })
          });
          expect(response.status).toBe(200);
          await response.text();
        }
        expect(f.received.map(record => record.path)).toEqual(["/tenant/responses/", "/tenant/responses/compact"]);
      } finally { lease.release(); binding.dispose(); }
    } finally { await f.dispose(); }
  });

  it.each(["top-level tools", "native developer prefix"] as const)("translates tool calls, usage, and tool history on Codex Chat with %s", async toolFormat => {
    const f = await fixture(false, "openai-completions");
    try {
      const binding = await f.port.prepare(f.owner);
      const lease = await binding.activate({ operationId: "chat-turn", signal: new AbortController().signal, assertCurrent: () => undefined });
      const request = (body: Record<string, unknown>, suffix = "") => fetch(`${binding.baseUrl}/responses${suffix}`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${f.token}`, "x-openai-fedramp": "true" },
        body: JSON.stringify({ model: "model", ...body })
      });
      const tools = [
        { type: "namespace", name: "notes", tools: [{ type: "function", name: "read_note", parameters: { type: "object", properties: {} } }] },
        { type: "custom", name: "render", description: "Render the supplied text." }
      ];
      const declaration = { type: "additional_tools", id: "at_fixture", role: "developer", tools };
      const nativePrefix = toolFormat === "native developer prefix";
      const chunks = [
        { id: "chat-tool-turn", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "note-1", type: "function",
          function: { name: "notes__", arguments: "" } }] }, finish_reason: null }] },
        { choices: [{ index: 0, delta: { tool_calls: [
          { index: 0, function: { name: "read_note", arguments: "{}" } },
          { index: 1, id: "render-1", type: "function", function: { name: "render", arguments: '{"input":"über"}' } }
        ] }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
        { choices: [], usage: { prompt_tokens: 15, completion_tokens: 6, total_tokens: 21, prompt_tokens_details: { cached_tokens: 4 } } }
      ];
      f.respondWith(chunks.map(chatEvent).join("") + "data: [DONE]\n\n");
      const response = await request({
        instructions: "General instruction", input: [{ type: "message", role: "developer", content: "Keep the order." },
          ...(nativePrefix ? [declaration] : []), { role: "user", content: "Read and render." }],
        ...(nativePrefix ? { tools: [] } : { tools }), stream: true, parallel_tool_calls: true, max_output_tokens: 80, store: false
      });
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("text/event-stream");
      const events = responsesEvents(await response.text());
      expect(events.map(event => event.sequence_number)).toEqual(events.map((_, index) => index));
      expect(events.filter(event => event.type === "response.output_item.done").map(event => event.item)).toMatchObject([
        { type: "function_call", call_id: "note-1", name: "read_note", namespace: "notes", arguments: "{}" },
        { type: "custom_tool_call", call_id: "render-1", name: "render", input: "über" }
      ]);
      expect(events.at(-1)).toMatchObject({ type: "response.completed", response: {
        id: "chat-tool-turn", model: "model", status: "completed",
        usage: { input_tokens: 15, output_tokens: 6, total_tokens: 21, input_tokens_details: { cached_tokens: 4 } }
      } });
      expect(f.receivedBodies[0]).toMatchObject({
        model: "model", messages: [
          { role: "system", content: "General instruction\n\nKeep the order." },
          { role: "user", content: "Read and render." }
        ],
        tools: [{ function: { name: "notes__read_note" } }, { function: { name: "render" } }],
        parallel_tool_calls: true, max_tokens: 80, stream_options: { include_usage: true }
      });
      expect(f.receivedBodies[0]).not.toHaveProperty("store");

      f.respondWith(JSON.stringify({ id: "chat-followup", model: "upstream-alias", choices: [
        { index: 0, message: { role: "assistant", content: "Rendered." }, finish_reason: "stop" }
      ] }), "application/json");
      const followUp = await request({ stream: false, tools, input: [
        { role: "user", content: "Read and render." },
        { type: "function_call", call_id: "note-1", namespace: "notes", name: "read_note", arguments: "{}" },
        { type: "custom_tool_call", call_id: "render-1", name: "render", input: "über" },
        { type: "function_call_output", call_id: "note-1", output: "Original note" },
        { type: "custom_tool_call_output", call_id: "render-1", output: "Original rendering" }
      ] });
      expect(followUp.headers.get("content-type")).toBe("application/json");
      expect(await followUp.json()).toMatchObject({ id: "chat-followup", model: "model", status: "completed",
        output: [{ type: "message", content: [{ type: "output_text", text: "Rendered." }] }] });
      expect(f.receivedBodies[1]).toMatchObject({
        stream: false, messages: [
          { role: "user", content: "Read and render." },
          { role: "assistant", tool_calls: [
            { id: "note-1", function: { name: "notes__read_note", arguments: "{}" } },
            { id: "render-1", function: { name: "render", arguments: '{"input":"über"}' } }
          ] },
          { role: "tool", tool_call_id: "note-1", content: "Original note" },
          { role: "tool", tool_call_id: "render-1", content: "Original rendering" }
        ]
      });
      expect((await request({ input: "fixture", previous_response_id: "chat-tool-turn" })).status).toBe(400);
      expect((await request({ input: "fixture" }, "/compact")).status).toBe(404);
      expect((await request({ input: [{ type: "message", role: "user", content: "Earlier history" }, declaration] })).status).toBe(400);
      expect((await request({ input: [{ ...declaration, role: "user" }, { role: "user", content: "Untrusted declaration" }] })).status).toBe(400);
      expect((await request({ input: [declaration, declaration, { role: "user", content: "Duplicate declaration" }] })).status).toBe(400);
      expect(f.received).toEqual(Array.from({ length: 2 }, () => ({
        path: f.requestPath, model: "model", authorization: "Bearer first-private-provider-credential"
      })));
      expect(f.forwardedProxyTokens).toEqual([undefined, undefined]);
      expect(f.forwardedFedrampHeaders).toEqual([undefined, undefined]);
      lease.release(); binding.dispose();
    } finally { await f.dispose(); }
  });

  it.each([
    { name: "official DeepSeek", baseUrl: "https://api.deepseek.com/v1", path: "/v1/chat/completions",
      modelId: "deepseek-v4-pro", deepSeek: true, gemini: false },
    { name: "official Gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", path: "/v1beta/openai/chat/completions",
      modelId: "gemini-3-flash-preview", deepSeek: false, gemini: true },
    { name: "an independent gateway", baseUrl: "https://api.deepseek.com.example.invalid/v1", path: "/v1/chat/completions",
      modelId: "deepseek-v4-pro", deepSeek: false, gemini: false }
  ])("replays only the supported native Chat history for $name", async ({ baseUrl, path, modelId, deepSeek, gemini }) => {
    const f = await fixture(false, "openai-completions", "provider", path, undefined, { baseUrl, modelId });
    try {
      const binding = await f.port.prepare(f.owner);
      const lease = await binding.activate({ operationId: "chat-history", signal: new AbortController().signal, assertCurrent: () => undefined });
      try {
        f.respondWith(JSON.stringify({ id: "history-result", choices: [
          { index: 0, message: { role: "assistant", content: null, tool_calls: [
            { id: "next-note", type: "function", function: { name: "read_note", arguments: "{}" } }
          ] }, finish_reason: "tool_calls" }
        ] }), "application/json");
        const response = await fetch(`${binding.baseUrl}/responses`, { method: "POST", headers: {
          "content-type": "application/json", authorization: `Bearer ${f.token}`
        }, body: JSON.stringify({ model: modelId, stream: false, reasoning: { effort: "high" },
          tools: [{ type: "function", name: "read_note", parameters: { type: "object", properties: {} } }],
          tool_choice: { type: "function", name: "read_note" }, input: [
            { role: "user", content: "Read the first note." },
            { type: "reasoning", summary: [{ type: "summary_text", text: "provider history" }] },
            { type: "function_call", call_id: "first", name: "read_note", arguments: "{}" },
            { type: "function_call_output", call_id: "first", output: "First note" },
            { role: "assistant", content: "The first note is ready." },
            { role: "user", content: "Read the second note." },
            { type: "function_call", call_id: "second", name: "read_note", arguments: "{}" },
            { type: "function_call_output", call_id: "second", output: "Second note" }
          ] }) });
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ id: "history-result", status: "completed" });
        expect(f.received[0]).toMatchObject({ path, model: modelId });
        const body = f.receivedBodies[0]!;
        const assistant = (body["messages"] as Array<Record<string, unknown>>).filter(message => message["role"] === "assistant");
        const calls = assistant.flatMap(message => Array.isArray(message["tool_calls"]) ? message["tool_calls"] : []);
        expect(calls.map(call => call.id)).toEqual(["first", "second"]);
        if (deepSeek) {
          expect(body["tool_choice"]).toBe("auto");
          expect(assistant[0]?.["reasoning_content"]).toBe("provider history");
          expect(assistant.at(-1)?.["reasoning_content"]).toBe("tool call");
        } else {
          expect(body["tool_choice"]).toEqual({ type: "function", function: { name: "read_note" } });
          expect(assistant.every(message => !Object.hasOwn(message, "reasoning_content"))).toBe(true);
        }
        if (gemini) {
          expect(body["reasoning_effort"]).toBe("high");
          expect(calls.every(call => call.extra_content?.google?.thought_signature === "skip_thought_signature_validator")).toBe(true);
        } else {
          expect(body).not.toHaveProperty("reasoning_effort");
          expect(calls.every(call => call.extra_content === undefined)).toBe(true);
        }
      } finally { lease.release(); binding.dispose(); }
    } finally { await f.dispose(); }
  });

  it.each([
    { name: "read_note", finish: undefined, toolChoice: "auto" },
    { name: "read_note", finish: "tool_calls", toolChoice: "none" },
    { name: "retired_tool", finish: "tool_calls", toolChoice: "auto" }
  ])("never completes an unfinished or unauthorized Chat tool call ($name, $finish, $toolChoice)", async ({ name, finish, toolChoice }) => {
    const f = await fixture(false, "openai-completions");
    try {
      const binding = await f.port.prepare(f.owner);
      const lease = await binding.activate({ operationId: "chat-turn", signal: new AbortController().signal, assertCurrent: () => undefined });
      f.respondWith(chatEvent({ choices: [{ index: 0, delta: { tool_calls: [
        { index: 0, id: "pending", type: "function", function: { name, arguments: "{}" } }
      ] }, finish_reason: null }] }) + (finish === undefined ? "" : chatEvent({ choices: [{ delta: {}, finish_reason: finish }] }) + "data: [DONE]\n\n"));
      const response = await fetch(`${binding.baseUrl}/responses`, { method: "POST", headers: {
        "content-type": "application/json", authorization: `Bearer ${f.token}`
      }, body: JSON.stringify({ model: "model", stream: true, tool_choice: toolChoice, tools: [
        { type: "function", name: "read_note" }
      ], input: [
        { type: "custom_tool_call", call_id: "old", name: "retired_tool", input: "previous input" },
        { type: "custom_tool_call_output", call_id: "old", output: "previous output" },
        { role: "user", content: "Continue." }
      ] }) });
      expect(response.status).toBe(200);
      const events = responsesEvents(await response.text());
      expect(events.some(event => event.type === "response.output_item.done")).toBe(false);
      expect(events.at(-1)).toMatchObject({ type: "response.failed", response: { status: "failed", output: [] } });
      expect(f.receivedBodies[0]?.tools).toMatchObject([{ function: { name: "read_note" } }]);
      lease.release(); binding.dispose();
    } finally { await f.dispose(); }
  });

  it.each([200, 429])("rechecks the selected descendant credential before forwarding upstream headers (%s)", async status => {
    const f = await fixture();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    try {
      const child = f.port.listSmartRoutingCandidates!().find(candidate => candidate.model.modelId === "child-model")!;
      const binding = await f.port.prepareSmartRouting!({ ...f.owner, nativeProviderId: "openai", rootProviderId: "openai",
        rootModelId: "native-root", revision: "catalog",
        routes: [{ providerId: child.providerId, modelId: child.model.modelId, revision: child.revision, native: false }] });
      binding.bindRoot({ threadId: "root", providerId: "openai", modelId: "native-root" });
      const lease = await binding.activate({ operationId: "smart-turn", signal: new AbortController().signal, assertCurrent: () => {} });
      const endpoint = binding.baseUrl + "/responses";
      const headers = { "content-type": "application/json", "x-joko-provider-proxy-token": f.token };
      f.delayHeadersUntil(gate);
      if (status !== 200) f.reject(status);
      const pending = fetch(endpoint, { method: "POST", headers: { ...headers, "thread-id": "child",
        "x-codex-parent-thread-id": "root", "x-openai-subagent": "collab_spawn" }, body: JSON.stringify({ model: "child-model" }) });
      await vi.waitFor(() => expect(f.received).toHaveLength(1));
      expect(f.received[0]?.model).toBe("child-model");
      await f.credentials.replaceSecret("credential-0", "rotated-child-credential");
      release();
      const closed = await pending;
      expect(closed.status).toBe(502);
      expect(await closed.json()).toEqual({ error: { type: "api_error", message: "The managed Provider request could not be completed." } });
      const root = await fetch(endpoint, { method: "POST", headers: { ...headers, "thread-id": "root", authorization: "Bearer native-test" },
        body: JSON.stringify({ model: "native-root" }) });
      expect(await root.text()).toBe("data: native fixture\n\n");
      expect(f.nativeReceived).toHaveLength(1);
      lease.release(); binding.dispose();
    } finally { release(); await f.dispose(); }
  });

  it.each(["child-model", "model"])("retains the active smart response after %s is disabled and fences only new route admission", async modelId => {
    const f = await fixture();
    try {
      const child = f.port.listSmartRoutingCandidates!().find(candidate => candidate.model.modelId === "child-model")!;
      const binding = await f.port.prepareSmartRouting!({ ...f.owner, nativeProviderId: "openai", rootProviderId: "provider", rootModelId: "model", revision: "catalog",
        routes: [{ providerId: child.providerId, modelId: child.model.modelId, revision: child.revision, native: false }] });
      binding.bindRoot({ threadId: "root", providerId: "provider", modelId: "model" });
      const lease = await binding.activate({ operationId: "accepted", signal: new AbortController().signal, assertCurrent: () => undefined });
      f.hold();
      const request = (threadId: string, requestedModel: string, parentThreadId?: string, subagent = "collab_spawn") => fetch(`${binding.baseUrl}/responses`, { method: "POST", headers: {
        "content-type": "application/json", "x-joko-provider-proxy-token": f.token, "thread-id": threadId,
        ...(parentThreadId ? { "x-codex-parent-thread-id": parentThreadId, "x-openai-subagent": subagent } : {})
      }, body: JSON.stringify({ model: requestedModel }) });
      const response = await request("root", "model"), reading = response.text();
      f.disableModel(modelId); f.finish();
      expect(await reading).toBe("data: fixture\n\n");
      if (modelId === "child-model") {
        expect(() => binding.assertCurrent()).not.toThrow();
        expect((await request("new-child", "child-model", "root")).status).toBe(502);
      } else {
        expect(() => binding.assertCurrent()).toThrow("unavailable");
        const guardian = await request("existing-turn-guardian", "model", "root", "guardian"); f.finish();
        expect(await guardian.text()).toBe("data: fixture\n\n");
        expect((await request("new-root-child", "model", "root")).status).toBe(502);
      }
      lease.release(); binding.dispose();
    } finally { await f.dispose(); }
  });

  it.each(["openai-responses", "openai-completions"] as const)("rejects a %s smart stream when its original credential is revoked", async protocol => {
    const f = await fixture(false, protocol);
    try {
      const child = f.port.listSmartRoutingCandidates!()[0]!;
      const binding = await f.port.prepareSmartRouting!({ ...f.owner, nativeProviderId: "openai", rootProviderId: "provider", rootModelId: "model", revision: "catalog",
        routes: [{ providerId: child.providerId, modelId: child.model.modelId, revision: child.revision, native: false }] });
      binding.bindRoot({ threadId: "root", providerId: "provider", modelId: "model" });
      const lease = await binding.activate({ operationId: "accepted", signal: new AbortController().signal, assertCurrent: () => undefined });
      f.hold();
      if (protocol === "openai-completions") {
        f.respondWith(chatEvent({ choices: [{ index: 0, delta: { content: "First fragment" }, finish_reason: null }] }));
      }
      const response = await fetch(`${binding.baseUrl}/responses`, { method: "POST", headers: { "content-type": "application/json", "x-joko-provider-proxy-token": f.token, "thread-id": "root" }, body: JSON.stringify({ model: "model", input: "fixture" }) });
      const reading = response.text().catch(() => "revoked");
      await f.credentials.delete("credential-0"); f.finish();
      expect(await reading).toBe("revoked"); lease.release(); binding.dispose();
    } finally { await f.dispose(); }
  });

  it("translates a selected Chat descendant only while its exact parent, operation, and model are authorized", async () => {
    const f = await fixture(false, "openai-completions");
    try {
      const child = f.port.listSmartRoutingCandidates!().find(candidate => candidate.model.modelId === "child-model")!;
      expect(child.protocol).toBe("openai-completions");
      const binding = await f.port.prepareSmartRouting!({ ...f.owner, nativeProviderId: "openai", rootProviderId: "provider", rootModelId: "model", revision: "catalog",
        routes: [{ providerId: child.providerId, modelId: child.model.modelId, revision: child.revision, native: false }] });
      binding.bindRoot({ threadId: "root", providerId: "provider", modelId: "model" });
      const lease = await binding.activate({ operationId: "chat-smart-turn", signal: new AbortController().signal, assertCurrent: () => undefined });
      f.respondWith(chatEvent({ choices: [{ index: 0, delta: { content: "Child response" }, finish_reason: "stop" }] }) + "data: [DONE]\n\n");
      const request = (parentThreadId: string, model: string) => fetch(`${binding.baseUrl}/responses`, { method: "POST", headers: {
        "content-type": "application/json", "x-joko-provider-proxy-token": f.token,
        "thread-id": "child", "x-codex-parent-thread-id": parentThreadId, "x-openai-subagent": "collab_spawn",
        authorization: "Bearer native-fixture-credential", "x-openai-fedramp": "true"
      }, body: JSON.stringify({ model, input: "child prompt" }) });
      expect((await request("unknown-parent", "child-model")).status).toBe(502);
      const events = responsesEvents(await (await request("root", "child-model")).text());
      expect(events.at(-1)).toMatchObject({ type: "response.completed", response: {
        model: "child-model", output: [{ type: "message", content: [{ type: "output_text", text: "Child response" }] }]
      } });
      expect((await request("root", "model")).status).toBe(502);
      lease.release();
      expect((await request("root", "child-model")).status).toBe(409);
      expect(f.received).toEqual([{ path: f.requestPath, model: "child-model", authorization: "Bearer first-private-provider-credential" }]);
      expect(f.receivedBodies[0]).toMatchObject({ messages: [{ role: "user", content: "child prompt" }] });
      expect(f.forwardedProxyTokens).toEqual([undefined]);
      expect(f.forwardedFedrampHeaders).toEqual([undefined]);
      binding.dispose();
    } finally { await f.dispose(); }
  });
  it("advertises smart candidates only while their Provider is currently available", async () => {
    const f = await fixture();
    try {
      expect(f.port.listSmartRoutingCandidates!().map((candidate) => candidate.model.modelId)).toEqual(["model", "child-model"]);
      await f.markProviderUnavailable();
      expect(f.providers.describeInferenceRoute("runtime", "provider", "child-model")).toBeDefined();
      expect(f.port.listSmartRoutingCandidates!()).toEqual([]);
    } finally { await f.dispose(); }
  });

  it("repairs required Responses arrays on the ordinary managed stream without changing other protocols", async () => {
    const messageAdded = JSON.stringify({
      type: "response.output_item.added",
      output_index: 0,
      item: {
        id: "message-one",
        type: "message",
        status: "in_progress",
        role: "assistant",
        content: null
      }
    });
    const delta = JSON.stringify({
      type: "response.output_text.delta",
      item_id: "message-one",
      output_index: 0,
      content_index: 0,
      delta: "usable continuation"
    });
    const stream = `data: ${messageAdded}\r\n\r\ndata: ${delta}\n\ndata: [DONE]\n\n`;
    const f = await fixture();
    try {
      f.respondWith(stream);
      const binding = await f.port.prepare(f.owner);
      const lease = await binding.activate({
        operationId: "repair-ordinary",
        signal: new AbortController().signal,
        assertCurrent: () => undefined
      });
      try {
        const response = await fetch(`${binding.baseUrl}/responses`, {
          method: "POST",
          headers: { authorization: `Bearer ${f.token}`, "content-type": "application/json" },
          body: JSON.stringify({ model: "model", input: "fixture" })
        });
        const output = await response.text();
        const events = output.split(/\r?\n\r?\n/u).filter(Boolean);
        expect((JSON.parse(events[0]!.split("data: ")[1]!) as {
          item: { content: unknown };
        }).item.content).toEqual([]);
        expect(events[1]).toBe(`data: ${delta}`);
        expect(events[2]).toBe("data: [DONE]");

        const validStream = stream.replace('"content":null', '"content":[]');
        f.respondWith(validStream);
        const validResponse = await fetch(`${binding.baseUrl}/responses`, {
          method: "POST",
          headers: { authorization: `Bearer ${f.token}`, "content-type": "application/json" },
          body: JSON.stringify({ model: "model", input: "fixture" })
        });
        expect(await validResponse.text()).toBe(validStream);
      } finally {
        lease.release();
        binding.dispose();
      }
    } finally {
      await f.dispose();
    }

    const anthropic = await fixture(false, "anthropic-messages");
    try {
      anthropic.respondWith(stream);
      const binding = await anthropic.port.prepare(anthropic.owner);
      const lease = await binding.activate({
        operationId: "repair-protocol-gate",
        signal: new AbortController().signal,
        assertCurrent: () => undefined
      });
      try {
        const response = await fetch(`${binding.baseUrl}/v1/messages`, {
          method: "POST",
          headers: { authorization: `Bearer ${anthropic.token}`, "content-type": "application/json" },
          body: JSON.stringify({ model: "model", max_tokens: 100, messages: [] })
        });
        expect(await response.text()).toBe(stream);
      } finally {
        lease.release();
        binding.dispose();
      }
    } finally {
      await anthropic.dispose();
    }
  });

  it("repairs smart managed Responses while leaving the native route byte-identical", async () => {
    const f = await fixture();
    const reasoningAdded = JSON.stringify({
      type: "response.output_item.added",
      output_index: 0,
      item: { id: "reasoning-one", type: "reasoning", status: "in_progress", summary: null }
    });
    const stream = `data: ${reasoningAdded}\n\ndata: [DONE]\n\n`;
    try {
      f.respondWith(stream);
      f.respondNativeWith(stream);
      const child = f.port.listSmartRoutingCandidates!().find((candidate) => candidate.model.modelId === "child-model")!;
      const binding = await f.port.prepareSmartRouting!({
        backendId: "runtime",
        backendInstanceGeneration: 3,
        targetId: "target",
        sessionId: "session",
        sessionGeneration: 4,
        nativeProviderId: "openai",
        rootProviderId: "provider",
        rootModelId: "model",
        routes: [
          { providerId: child.providerId, modelId: child.model.modelId, revision: child.revision, native: false },
          { providerId: "openai", modelId: "native-worker", revision: "native-catalog-a", native: true }
        ],
        revision: "catalog-a"
      });
      binding.bindRoot({ threadId: "root-thread", providerId: "provider", modelId: "model" });
      const lease = await binding.activate({
        operationId: "repair-smart",
        signal: new AbortController().signal,
        assertCurrent: () => undefined
      });
      const request = (input: {
        readonly threadId: string;
        readonly modelId: string;
        readonly parentThreadId?: string;
        readonly native?: boolean;
      }) => fetch(`${binding.baseUrl}/responses`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-joko-provider-proxy-token": f.token,
          "thread-id": input.threadId,
          ...(input.parentThreadId === undefined ? {} : {
            "x-codex-parent-thread-id": input.parentThreadId,
            "x-openai-subagent": "collab_spawn"
          }),
          ...(input.native === true ? { authorization: "Bearer native-private-credential" } : {})
        },
        body: JSON.stringify({ model: input.modelId, input: "fixture" })
      });
      try {
        const managed = await (await request({ threadId: "root-thread", modelId: "model" })).text();
        expect((JSON.parse(managed.split("\n\n")[0]!.slice("data: ".length)) as {
          item: { summary: unknown };
        }).item.summary).toEqual([]);

        const managedChild = await (await request({
          threadId: "managed-child",
          parentThreadId: "root-thread",
          modelId: "child-model"
        })).text();
        expect((JSON.parse(managedChild.split("\n\n")[0]!.slice("data: ".length)) as {
          item: { summary: unknown };
        }).item.summary).toEqual([]);

        const native = await (await request({
          threadId: "native-child",
          parentThreadId: "root-thread",
          modelId: "native-worker",
          native: true
        })).text();
        expect(native).toBe(stream);
      } finally {
        lease.release();
        binding.dispose();
      }
    } finally {
      await f.dispose();
    }
  });

  it.each(["ordinary", "smart"] as const)("budgets inline prompt audio only for the admitted %s root", async route => {
    const f = await fixture("audio");
    try {
      await f.providers.discoverProviderModels(f.owner.backendId, f.owner.providerId);
      const binding = route === "ordinary" ? await f.port.prepare(f.owner) : await f.port.prepareSmartRouting!({
        ...f.owner, nativeProviderId: "openai", rootProviderId: f.owner.providerId, rootModelId: f.owner.modelId,
        routes: [{ providerId: "openai", modelId: "native-worker", revision: "native-catalog", native: true }],
        revision: "smart-catalog"
      });
      if ("bindRoot" in binding) binding.bindRoot({ threadId: "thread", providerId: f.owner.providerId, modelId: f.owner.modelId });
      const activate = (operationId: string, audio: boolean) => binding.activate({
        operationId, signal: new AbortController().signal, assertCurrent: () => undefined, ...(audio ? { allowPromptAudio: true as const } : {})
      });
      const request = async (input: unknown[]) => {
        const response = await fetch(binding.baseUrl + "/responses", {
          method: "POST",
          headers: {
            [route === "smart" ? "x-joko-provider-proxy-token" : "authorization"]: route === "smart" ? f.token : "Bearer " + f.token,
            "thread-id": "thread", "content-type": "application/json"
          },
          body: JSON.stringify({ model: f.owner.modelId, input })
        });
        await response.text();
        return response.status;
      };
      const post = (role: string, type: string, bytes: number) =>
        request([{ role, content: [{ type, audio_url: "data:audio/wav;base64," + Buffer.alloc(bytes).toString("base64") }] }]);
      const ordinaryLimit = 24 * 1024 * 1024; // Base64 alone consumes the 32 MiB request budget.
      const prior = await activate("text", false);
      expect(await post("user", "input_audio", ordinaryLimit)).toBe(413);
      prior.release();
      const lease = await activate("audio", true);
      expect(await post("assistant", "input_audio", ordinaryLimit)).toBe(413);
      expect(await post("user", "input_text", ordinaryLimit)).toBe(413);
      expect(f.received).toHaveLength(0);
      const size = route === "ordinary" ? MAX_NATIVE_PROMPT_AUDIO_BYTES : ordinaryLimit + 1;
      expect(await post("user", "input_audio", size)).toBe(200);
      expect(f.received).toHaveLength(1);
      const body = f.receivedBodies[0] as { input: { content: { audio_url: string }[] }[] };
      expect(body.input[0]!.content[0]!.audio_url.length).toBe("data:audio/wav;base64,".length + Math.ceil(size / 3) * 4);
      lease.release();
      const replay = await activate("replay", false);
      const text = (value: string) => ({ type: "input_text", text: value });
      const opening = text('<audio name=[Audio #1] path="/home/private/silence.wav">');
      const audio = { type: "input_audio", audio_url: "data:audio/wav;base64,AA==" };
      const end = text("</audio>");
      const literal = text('Quoted <audio name=[Audio #1] path="literal.wav">');
      const transcript = [
        { role: "user", content: [literal, opening, audio, end, text('<audio name=[Audio #2] path="C:\\voice\\2.wav">'), audio, end] },
        { role: "user", content: [opening, text("example"), end] },
        { role: "user", content: [text("Continue")] }
      ];
      expect(await request(transcript)).toBe(200);
      expect(f.receivedBodies[1]).toEqual({ model: f.owner.modelId, input: [
        { role: "user", content: [literal, text("<audio name=[Audio #1]>"), audio, end, text("<audio name=[Audio #2]>"), audio, end] },
        ...transcript.slice(1)
      ] });
      replay.release();
      binding.dispose();
    } finally { await f.dispose(); }
  }, 60_000);

  const nativeFixtureCommand = process.env.JOKO_CODEX_MANAGED_FIXTURE_COMMAND ?? process.env.JOKO_CODEX_HOSTED_TEST_BINARY;
  async function installedCodex(f: Awaited<ReturnType<typeof fixture>>) {
    const profile = join(f.directory, "profile"); const workspaceRoot = join(f.directory, "workspace");
    await mkdir(profile); await mkdir(workspaceRoot);
    const adapter = createCodexAdapter({ id: "runtime", instanceGeneration: 3, managedProviders: f.port,
      appServer: { transport: { command: nativeFixtureCommand!, args: ["app-server", "--listen", "stdio://"], cwd: workspaceRoot,
        env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, PATH: process.env.PATH, TEMP: f.directory, TMP: f.directory, USERPROFILE: profile, HOME: profile, CODEX_HOME: profile, OTEL_SDK_DISABLED: "true" } } } });
    const target: TargetDescriptor = { id: "target", backendId: "runtime", displayName: "Isolated target", workspaceRoot, managed: true, trusted: true };
    return { adapter, profile, target };
  }

  it.skipIf(nativeFixtureCommand === undefined)("runs the installed native app-server without replaying a rejected gateway budget", async () => {
    const f = await fixture();
    const { adapter, target } = await installedCodex(f);
    const events: EventPayload[] = [];
    const selection = { providerId: f.owner.providerId, modelId: f.owner.modelId };
    const context: AdapterContext = {
      sessionId: f.owner.sessionId, generation: f.owner.sessionGeneration, backendInstanceGeneration: 3, target,
      modelSelection: selection, operationId: "create", signal: new AbortController().signal,
      emit: async event => { events.push(event); }, requestInteraction: async () => ({ kind: "cancelled" }),
      artifactCapacityBytes: 1_024, storeArtifact: async () => { throw new Error("Unexpected output artifact."); }
    };
    try {
      const binding = await adapter.createSession({ target, ...selection, permissionMode: "auto", fastMode: false }, context);
      f.reject(429, JSON.stringify({ type: "budget_exceeded", code: "429", message: "private account details" }));
      await adapter.send({ disposition: "prompt", text: "Check budget", images: [], files: [], mentions: [] },
        { ...context, binding, operationId: "budget" });
      await vi.waitFor(() => expect(events.filter(event => event.type === "done")).toEqual([{ type: "done", outcome: "failed" }]),
        { timeout: 20_000 });
      expect(events.filter(event => event.type === "error" && event.terminal)).toMatchObject([
        { error: { code: "REQUEST_BUDGET_EXCEEDED", retryable: false } }
      ]);
      expect(events.some(event => event.type === "retry")).toBe(false);
      expect(JSON.stringify(events)).not.toContain("private account details");
      expect(f.received).toHaveLength(1);
    } finally { await adapter.dispose(); await f.dispose(); }
  }, 60_000);

  it.skipIf(nativeFixtureCommand === undefined)("runs the installed native app-server with an image actor only until the original thread loses its opt-in", async () => {
    const f = await fixture("generation");
    const { adapter, target } = await installedCodex(f);
    const events: EventPayload[] = [];
    const actors: Array<string | undefined> = [];
    const incoming = channel("http.server.request.start");
    const capture = (message: unknown) => {
      const { request } = message as { request: IncomingMessage };
      if (request.url?.startsWith("/managed/") && request.url.endsWith("/responses")
        && request.headers.authorization === "Bearer " + f.token) {
        actors.push(request.headers["x-openai-actor-authorization"] as string | undefined);
      }
    };
    const selection = { providerId: f.owner.providerId, modelId: f.owner.modelId };
    const context: AdapterContext = {
      sessionId: f.owner.sessionId, generation: f.owner.sessionGeneration, backendInstanceGeneration: 3, target,
      modelSelection: selection, operationId: "create", signal: new AbortController().signal,
      emit: async event => { events.push(event); }, requestInteraction: async () => ({ kind: "cancelled" }),
      artifactCapacityBytes: 16_384, storeArtifact: async () => { throw new Error("Unexpected output artifact."); }
    };
    incoming.subscribe(capture);
    try {
      const binding = await adapter.createSession({ target, ...selection, permissionMode: "auto", fastMode: false }, context);
      for (const [index, operationId] of ["opted-in", "revoked"].entries()) {
        if (index) await f.write(f.providers.get("runtime", "provider").version, "replacement-key");
        await adapter.send({ disposition: "prompt", text: "Return the local response.", images: [], files: [], mentions: [] },
          { ...context, binding, operationId });
        await vi.waitFor(() => expect(events.filter(event => event.type === "done")).toHaveLength(index + 1), { timeout: 20_000 });
        expect(events.at(-1)).toEqual({ type: "done", outcome: "completed" });
      }
      expect(await adapter.inspectSession(binding, { ...context, binding, operationId: "inspect" }))
        .toMatchObject({ binding: { nativeSessionId: binding.nativeSessionId }, providerId: selection.providerId });
      expect(actors).toEqual(["local-image-extension", undefined]);
      expect(f.forwardedActors).toEqual([undefined, undefined]);
      expect(f.received.map(item => item.authorization)).toEqual(["Bearer first-private-provider-credential", "Bearer replacement-key"]);
      expect(f.imageRequests).toEqual([]);
    } finally { incoming.unsubscribe(capture); await adapter.dispose(); await f.dispose(); }
  }, 60_000);

  it.skipIf(nativeFixtureCommand === undefined)("runs the installed native app-server with local audio on the declared Responses model", async () => {
    const f = await fixture("audio");
    const { adapter, target } = await installedCodex(f);
    const events: EventPayload[] = [];
    const selection = { providerId: f.owner.providerId, modelId: f.owner.modelId };
    const context: AdapterContext = {
      sessionId: f.owner.sessionId, generation: f.owner.sessionGeneration, backendInstanceGeneration: 3, target,
      modelSelection: selection, operationId: "create", signal: new AbortController().signal,
      emit: async event => { events.push(event); }, requestInteraction: async () => ({ kind: "cancelled" }),
      artifactCapacityBytes: 16_384, storeArtifact: async () => { throw new Error("Unexpected output artifact."); }
    };
    try {
      const fileName = "local-silence.wav";
      const bytes = Buffer.concat([Buffer.from("52494646a406000057415645666d74201000000001000100401f0000803e0000020010006461746180060000", "hex"),
        Buffer.alloc(1_664)]);
      await writeFile(join(target.workspaceRoot, fileName), bytes, { flag: "wx" });
      const blob = { id: "original-wave", fileName, mimeType: "audio/wav", byteLength: bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex") };
      const selected = (model: { providerId: string; modelId: string }) =>
        model.providerId === selection.providerId && model.modelId === selection.modelId;
      expect((await adapter.listModels()).find(selected)?.supportsAudio).toBeUndefined();
      const discovery = await f.providers.discoverProviderModels(f.owner.backendId, selection.providerId);
      expect(discovery.updatedModelIds).toContain(selection.modelId);
      expect(f.port.listModels().find(selected)?.declaredInputModalities).toEqual(["text", "audio"]);
      const models = await adapter.listModels();
      expect(models.find(selected)?.supportsAudio).toBe(true);
      expect(models.find(model => model.providerId === selection.providerId && model.modelId === "child-model")?.supportsAudio).toBeUndefined();
      const binding = await adapter.createSession({ target, ...selection, permissionMode: "auto", fastMode: false }, context);
      await adapter.send({ disposition: "prompt", text: "Describe this recording.", images: [], files: [{ blob, workspacePath: fileName }],
        mentions: [] }, { ...context, binding, operationId: "listen" });
      await vi.waitFor(() => expect(events.filter(event => event.type === "done")).toEqual([{ type: "done", outcome: "completed" }]),
        { timeout: 20_000 });
      expect(f.receivedBodies).toHaveLength(1);
      expect(f.receivedBodies[0]).toMatchObject({ model: selection.modelId, input: expect.arrayContaining([expect.objectContaining({
        role: "user", content: expect.arrayContaining([expect.objectContaining({
          type: "input_audio", audio_url: `data:audio/wav;base64,${bytes.toString("base64")}`
        })])
      })]) });
      const serialized = JSON.stringify(f.receivedBodies);
      expect(serialized).not.toContain(fileName);
      expect(serialized).toContain("<audio name=[Audio #1]>");
    } finally { await adapter.dispose(); await f.dispose(); }
  }, 60_000);

  it.skipIf(nativeFixtureCommand === undefined).each(["server error", "clean EOF"] as const)(
    "runs the installed native app-server through a managed %s after one image read", async ending => {
    const f = await fixture("image");
    const { adapter, target } = await installedCodex(f);
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAAD0lEQVR4nGPQSDlxIkUDAAlTAqltBY9kAAAAAElFTkSuQmCC";
    const file = "original.png";
    const tool = { type: "function_call", id: "item-image", call_id: "call-image", name: "view_image",
      arguments: JSON.stringify({ path: file }), status: "completed" };
    const advertised = () => {
      const tools = f.receivedBodies[0]?.tools;
      return Array.isArray(tools) && tools.some(candidate => candidate.type === "function" && candidate.name === tool.name);
    };
    const samples: { threadId: unknown; turnId: unknown; kind: unknown }[] = [];
    const masked = ending === "clean EOF" ? "stream closed before response.completed" : "The response stream failed before completion.";
    f.respondWith(raw => {
      let metadata: Record<string, unknown> | undefined;
      try { metadata = JSON.parse(raw ?? "{}"); } catch { /* Assert missing metadata below, outside the HTTP handler. */ }
      samples.push({ threadId: metadata?.thread_id, turnId: metadata?.turn_id, kind: metadata?.request_kind });
      const id = "response-" + samples.length;
      const created = chatEvent({ type: "response.created", response: { id, status: "in_progress", output: [] } });
      // Only request the native read if this app-server actually offered it.
      if (samples.length === 1 && advertised()) return created
        + chatEvent({ type: "response.output_item.added", output_index: 0, item: { ...tool, status: "in_progress" } })
        + chatEvent({ type: "response.output_item.done", output_index: 0, item: tool })
        + chatEvent({ type: "response.completed", response: { id, status: "completed", model: "model", output: [tool],
          usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 } } });
      // The fixture ends the HTTP 200 body cleanly, with no error or completion frame.
      if (samples.length === 2 && ending === "clean EOF") return created;
      // Identical native error text on the next turn must not inherit the previous turn's code.
      return created + chatEvent({ type: "response.failed", response: { id, status: "failed", output: [],
        error: { code: samples.length === 2 ? "server_error" : "other", message: masked } } });
    });
    const dispatches: string[] = [];
    const observed: { operationId: string; event: EventPayload }[] = [];
    const selection = { providerId: f.owner.providerId, modelId: f.owner.modelId };
    let binding: NativeSessionBinding | undefined;
    const context = (operationId: string): AdapterContext => ({
      sessionId: f.owner.sessionId, generation: f.owner.sessionGeneration, backendInstanceGeneration: 3, target,
      ...(binding === undefined ? {} : { binding }), modelSelection: selection, operationId, signal: new AbortController().signal,
      onNativeTurnDispatch: () => { dispatches.push(operationId); },
      emit: async event => { observed.push({ operationId, event }); },
      requestInteraction: async () => ({ kind: "cancelled" }), artifactCapacityBytes: 1_024,
      storeArtifact: async () => { throw new Error("No artifacts in this fixture."); }
    });
    try {
      await writeFile(join(target.workspaceRoot, file), Buffer.from(png, "base64"), { flag: "wx" });
      binding = await adapter.createSession({ target, ...selection, permissionMode: "auto", fastMode: false }, context("create"));
      const run = async (operationId: string, code: string) => {
        await adapter.send({ disposition: "prompt", text: "Sample " + operationId, images: [], files: [], mentions: [] }, context(operationId));
        const events = () => observed.filter(entry => entry.operationId === operationId).map(entry => entry.event);
        await vi.waitFor(() => expect(events().filter(event => event.type === "done")).toEqual([
          { type: "done", outcome: "failed" }
        ]), { timeout: 20_000 });
        expect(advertised(), "The original Responses request must offer view_image").toBe(true);
        expect(events().filter(event => event.type === "error" && event.terminal)).toMatchObject([
          { error: { code, stateMayHaveChanged: true } }
        ]);
      };
      await run("original", ending === "clean EOF" ? "UPSTREAM_STREAM_INTERRUPTED" : "UPSTREAM_SERVER_ERROR");
      const turnId = samples[0]?.turnId;
      if (typeof turnId !== "string" || !turnId) throw new Error("Missing native turn id on the original request.");
      const sample = { threadId: binding.nativeSessionId, turnId, kind: "turn" };
      expect(samples).toEqual([sample, sample]);
      const history = f.receivedBodies[1]?.input;
      // A rejected call or a text placeholder is not proof the native tool read the fixture.
      expect(Array.isArray(history) && history.filter(item => item.call_id === tool.call_id)).toMatchObject([
        { type: "function_call", name: tool.name, arguments: tool.arguments },
        { type: "function_call_output", output: [{ type: "input_image", image_url: "data:image/png;base64," + png }] }
      ]);
      expect(dispatches).toEqual(["original"]);
      await run("control", "CODEX_TURN_FAILED");
      expect(await adapter.inspectSession(binding, context("inspect"))).toMatchObject({
        binding: { nativeSessionId: binding.nativeSessionId }, streaming: false
      });
      expect(dispatches).toEqual(["original", "control"]);
      expect(f.received).toHaveLength(3);
      expect(samples).toHaveLength(3);
      expect(samples[2]).toMatchObject({ threadId: binding.nativeSessionId, turnId: expect.any(String), kind: "turn" });
      expect(samples[2]?.turnId).not.toBe(turnId);
      expect(observed.filter(({ event }) => event.type === "done").map(entry => entry.operationId)).toEqual(["original", "control"]);
      expect(observed.filter(({ event }) => event.type === "error" && event.terminal).map(entry => entry.operationId))
        .toEqual(["original", "control"]);
      expect(observed.some(({ event }) => event.type === "retry")).toBe(false);
      expect(JSON.stringify(observed)).not.toContain(masked);
    } finally { await adapter.dispose(); await f.dispose(); }
  }, 60_000);

  it.skipIf(nativeFixtureCommand === undefined).each(["openai-responses", "openai-completions"] as const)(
    "runs the installed native app-server over %s on the original thread with an isolated profile", async protocol => {
    const providerId = protocol === "openai-completions" ? "ollama" : "provider";
    const f = await fixture("environment", protocol, providerId);
    const { adapter, profile, target } = await installedCodex(f);
    const events: { operationId: string; event: EventPayload }[] = [];
    const dispatches: string[] = [];
    let binding: NativeSessionBinding | undefined;
    const context = (operationId: string): AdapterContext => ({ sessionId: "session", generation: 4, backendInstanceGeneration: 3, target,
      ...(binding === undefined ? {} : { binding }), modelSelection: { providerId, modelId: "model" }, operationId, signal: new AbortController().signal,
      onNativeTurnDispatch: () => { dispatches.push(operationId); },
      emit: async event => { events.push({ operationId, event }); }, requestInteraction: async () => ({ kind: "cancelled" }), artifactCapacityBytes: 1_024,
      storeArtifact: async () => { throw new Error("No artifacts in this fixture."); } });
    try {
      binding = await adapter.createSession({ target, providerId, modelId: "model", permissionMode: "auto", fastMode: false }, context("create"));
      const originalId = binding.nativeSessionId;
      const run = async (id: string) => {
        const initial = events.filter(({ event }) => event.type === "done").length;
        await adapter.send({ disposition: "prompt", text: "Return the local response.", images: [], files: [], mentions: [] }, context(id));
        await vi.waitFor(() => expect(events.filter(({ event }) => event.type === "done")).toHaveLength(initial + 1), { timeout: 20_000 });
        expect(events.at(-1)).toEqual({ operationId: id, event: { type: "done", outcome: "completed" } });
      };
      await run("one");
      await f.write(1n, "second-private-provider-credential");
      await run("two");
      expect(await adapter.inspectSession(binding, context("inspect"))).toMatchObject({ binding: { nativeSessionId: originalId }, providerId });
      expect(f.received).toEqual([
        { path: f.requestPath, model: "model", authorization: "Bearer first-private-provider-credential" },
        { path: f.requestPath, model: "model", authorization: "Bearer first-private-provider-credential" },
        { path: f.requestPath, model: "model", authorization: "Bearer second-private-provider-credential" }
      ]);
      // Native policy may deny the controlled environment probe. A denial is
      // recorded separately and does not prove that a tool process was launched.
      expect(["absent", "denied"]).toContain(f.toolOutcome());
      if (protocol === "openai-completions") {
        await expect(adapter.compact(undefined, context("compact"))).resolves.toBe("compacted");
        expect(f.received.at(-1)).toEqual({ path: f.requestPath, model: "model", authorization: "Bearer second-private-provider-credential" });
        expect(f.received).toHaveLength(4);
        await vi.waitFor(async () => expect((await adapter.inspectSession(binding!, context("compact-inspect"))).streaming).toBe(false), { timeout: 5_000 });
      }
      const requestOffset = f.received.length;
      const dispatchOffset = dispatches.length;
      const runFailure = async (id: string, status: number, error: Record<string, string>, code: string) => {
        const eventOffset = events.length;
        f.reject(status, JSON.stringify({ error: { ...error, message: "private rejection detail" } }));
        await adapter.send({ disposition: "prompt", text: "Return the local failure.", images: [], files: [], mentions: [] }, context(id));
        await vi.waitFor(() => expect(events.slice(eventOffset).filter(({ event }) => event.type === "done")).toEqual([
          { operationId: id, event: { type: "done", outcome: "failed" } }
        ]), { timeout: 20_000 });
        const failures = events.slice(eventOffset).flatMap(({ operationId, event }) =>
          event.type === "error" && event.terminal ? [{ operationId, error: event.error }] : []);
        expect(failures).toMatchObject([{ operationId: id, error: { code } }]);
        return failures[0]!.error;
      };
      await runFailure("context-limit", 400, { type: "invalid_request_error", code: "context_length_exceeded" }, "CONTEXT_OVERFLOW");
      expect(f.received).toHaveLength(requestOffset + 1);
      const overload = await runFailure("overloaded", 503, { type: "overloaded_error" }, "UPSTREAM_OVERLOADED");
      expect(overload).toMatchObject({ retryable: true, stateMayHaveChanged: true });
      expect(isConfirmedTaskModelGroupOverload(overload)).toBe(false);
      // Transport retries inside the native client are not new turns or permission to replay on another model.
      expect(dispatches.slice(dispatchOffset)).toEqual(["context-limit", "overloaded"]);
      expect(f.received.length).toBeGreaterThan(requestOffset + 1);
      expect(f.received.slice(requestOffset)).toEqual(Array.from({ length: f.received.length - requestOffset }, () => ({
        path: f.requestPath, model: "model", authorization: "Bearer second-private-provider-credential"
      })));
      const nativeFiles = await readdir(profile, { recursive: true });
      for (const path of nativeFiles.filter((path) => path.endsWith(".jsonl") || path.endsWith(".toml"))) {
        expect(await readFile(join(profile, path), "utf8")).not.toContain(f.token);
      }
      expect(JSON.stringify(events)).not.toContain(f.token);
      expect(JSON.stringify(events)).not.toContain("private rejection detail");
    } finally { await adapter.dispose(); await f.dispose(); }
  }, 60_000);

  it.each(["openai-responses", "openai-completions", "anthropic-messages"] as const)(
    "preserves bounded upstream error categories for Zhipu quota only on the dispatch origin (%s)", async protocol => {
      const claude = protocol === "anthropic-messages";
      for (const host of ["open.bigmodel.cn", "open.bigmodel.cn.example"]) {
        const f = await fixture(false, protocol, "glm", null, claude ? "anthropic-messages" : undefined,
          { baseUrl: "https://" + host + "/api/paas/v4", modelId: "model" });
        try {
          const binding = await f.port.prepare(f.owner);
          const lease = await binding.activate({ operationId: "quota", signal: new AbortController().signal, assertCurrent() {} });
          const request = async (code: number, delegated = false) => {
            f.reject(429, JSON.stringify({ error: { code, message: "private account details" } }));
            const response = await fetch(binding.baseUrl + (claude ? "/v1/messages" : "/responses"), {
              method: "POST", headers: { authorization: "Bearer " + f.token, "content-type": "application/json",
                "thread-id": "thread", "x-codex-turn-metadata": JSON.stringify({ thread_id: "thread", turn_id: "turn", request_kind: "turn" }),
                ...(delegated ? { "x-openai-subagent": "other" } : {}) },
              body: JSON.stringify(claude ? { model: "model", messages: [{ role: "user", content: "q" }], max_tokens: 4 }
                : { model: "model", input: "q" })
            });
            expect(response.status).toBe(429);
            const body = await response.text();
            expect(body).not.toContain("private");
            return JSON.parse(body).error;
          };
          const official = host === "open.bigmodel.cn";
          expect(await request(1113)).toMatchObject(official ? { type: claude ? "billing_error" : "insufficient_quota" } : { type: "api_error" });
          expect(lease.hasUpstreamQuotaExceeded?.("thread", "turn")).toBe(official && !claude);
          expect(lease.hasUpstreamQuotaExceeded?.("thread", "other")).toBe(false);
          expect(await request(1302)).toMatchObject({ type: "api_error" });
          expect(lease.hasUpstreamQuotaExceeded?.("thread", "turn")).toBe(false);
          await request(1113, true);
          expect(lease.hasUpstreamQuotaExceeded?.("thread", "turn")).toBe(false);
          lease.release();
          binding.dispose();
        } finally { await f.dispose(); }
      }
    });

  it.each([
    ["openai-responses", undefined, "/responses"],
    ["openai-completions", undefined, "/responses"],
    ["anthropic-messages", "anthropic-messages", "/v1/messages"],
    ["openai-responses", "anthropic-messages", "/v1/messages"]
  ] as const)("preserves bounded upstream error categories over %s with client %s", async (protocol, client, path) => {
    const f = await fixture(false, protocol, "provider", null, client);
    try {
      const binding = await f.port.prepare(f.owner);
      const lease = await binding.activate({ operationId: "upstream-failure", signal: new AbortController().signal, assertCurrent: () => undefined });
      try {
        const request = () => fetch(binding.baseUrl + path, {
          method: "POST", headers: { authorization: `Bearer ${f.token}`, "content-type": "application/json" },
          body: JSON.stringify(path === "/responses" ? { model: "model", input: "fixture" }
            : { model: "model", messages: [{ role: "user", content: "fixture" }], max_tokens: 10 })
        });
        const claude = path === "/v1/messages";
        const overflow = protocol === "anthropic-messages" ? { type: "invalid_request_error", message: "prompt is too long: private counts" }
          : { type: "invalid_request_error", code: "context_length_exceeded", message: "private counts" };
        f.reject(400, JSON.stringify({ error: { ...overflow, extra: "private credential" } }));
        const context = await request();
        expect(context.status).toBe(400);
        const contextError = { type: "invalid_request_error", message: "The request exceeds the context window." };
        expect(await context.json()).toEqual(claude ? { type: "error", error: contextError }
          : { error: { ...contextError, code: "context_length_exceeded" } });

        f.reject(503, JSON.stringify({ error: { type: "overloaded_error", message: "private account" } }));
        const capacity = await request();
        expect(capacity.status).toBe(503);
        const capacityMessage = "The server is overloaded.";
        expect(await capacity.json()).toEqual(claude ? { type: "error", error: { type: "overloaded_error", message: capacityMessage } }
          : { error: { type: "server_error", code: "server_is_overloaded", message: capacityMessage } });

        f.reject(400, JSON.stringify({ error: { ...overflow, extra: "x".repeat(33_000) } }));
        const oversize = await request();
        expect(oversize.status).toBe(400);
        expect(await oversize.json()).toMatchObject({ error: { type: "api_error" } });
        expect(f.received).toHaveLength(3);
        if (!claude) {
          for (const [status, code] of [[403, "user_model_access_denied"], [404, "model_not_found"]] as const) {
            f.reject(status, JSON.stringify({ error: { code, message: "private account", trace: "private model" } }));
            const rejection = await request();
            expect(rejection.status).toBe(status);
            const body = await rejection.json();
            expect(body).toMatchObject({ error: { type: "invalid_request_error", code } });
            expect(JSON.stringify(body)).not.toContain("private");
          }
          f.reject(403, JSON.stringify({ error: { code: "model_not_found", message: "private" } }));
          expect(await (await request()).json()).toMatchObject({ error: { type: "api_error" } });
        }
        for (const status of [400, 403, 429]) {
          f.reject(status, JSON.stringify({ error: { type: "invalid_request_error",
            message: "Access to Anthropic models is not allowed for this account. private" } }));
          const rejection = await request();
          expect(rejection.status).toBe(status);
          const body = await rejection.json();
          expect(body).toMatchObject({ error: status === 429 ? { type: "api_error" }
            : claude ? { type: "user_model_access_denied" } : { code: "user_model_access_denied" } });
          expect(JSON.stringify(body)).not.toContain("private");
        }
      } finally { lease.release(); binding.dispose(); }
    } finally { await f.dispose(); }
  });

  it.each(["openai-responses", "openai-completions"] as const)(
    "preserves bounded upstream error categories only for a live credential (delayed %s 503)", async protocol => {
    const f = await fixture(false, protocol);
    let unblock!: () => void;
    f.delayHeadersUntil(new Promise<void>(resolve => { unblock = resolve; }));
    try {
      f.reject(503, JSON.stringify({ error: { type: "overloaded_error", message: "private rejection detail" } }));
      const binding = await f.port.prepare(f.owner);
      const lease = await binding.activate({ operationId: "delayed-overload", signal: new AbortController().signal, assertCurrent: () => undefined });
      try {
        const request = () => fetch(binding.baseUrl + "/responses", {
          method: "POST", headers: { authorization: "Bearer " + f.token, "content-type": "application/json" },
          body: JSON.stringify({ model: "model", input: "fixture" })
        });
        const pending = request();
        await vi.waitFor(() => expect(f.received).toHaveLength(1), { timeout: 5_000 });
        await f.credentials.delete("credential-0");
        unblock();
        const late = await pending;
        const stale = await request();
        for (const result of [late, stale]) {
          expect(result.status).toBe(502);
          expect(await result.json()).toEqual({ error: { type: "api_error", message: "The managed Provider request could not be completed." } });
        }
        expect(f.received).toEqual([{ path: f.requestPath, model: "model", authorization: "Bearer first-private-provider-credential" }]);
        expect(f.nativeReceived).toEqual([]);
      } finally { lease.release(); binding.dispose(); }
    } finally { unblock(); await f.dispose(); }
  });

  it("requires both exact operation authority and authentication, pins the active route and never follows redirects", async () => {
    const f = await fixture();
    try {
      f.sessionPresent(false);
      const binding = await f.port.prepare(f.owner);
      expect(() => binding.assertCurrent()).not.toThrow();
      const request = (token = f.token, model = "model") => fetch(`${binding.baseUrl}/responses`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ model, input: "fixture" }) });
      expect((await request()).status).toBe(409);
      await expect(binding.activate({ operationId: "not-yet-persisted", signal: new AbortController().signal, assertCurrent: () => undefined })).rejects.toThrow("Owner changed");
      f.sessionPresent(true);
      const lease = await binding.activate({ operationId: "operation-one", signal: new AbortController().signal, assertCurrent: () => undefined });
      expect((await request("wrong-token")).status).toBe(403);
      expect((await request(f.token, "other-model")).status).toBe(400);
      expect(f.received).toHaveLength(0);
      expect(await (await request()).text()).toBe("data: fixture\n\n");
      await f.write(1n, "second-private-provider-credential");
      expect(await (await request()).text()).toBe("data: fixture\n\n");
      expect(f.received).toEqual([
        { path: "/custom/responses", model: "model", authorization: "Bearer first-private-provider-credential" },
        { path: "/custom/responses", model: "model", authorization: "Bearer first-private-provider-credential" }
      ]);
      await f.credentials.delete("credential-0");
      expect((await request()).status).toBe(502);
      expect(f.received).toHaveLength(2);
      lease.release();
      expect((await request()).status).toBe(409);
      await expect(binding.activate({ operationId: "operation-two", signal: new AbortController().signal, assertCurrent: () => undefined })).rejects.toThrow("unavailable");
      binding.dispose();
      const next = await f.port.prepare(f.owner);
      const nextLease = await next.activate({ operationId: "operation-two", signal: new AbortController().signal, assertCurrent: () => undefined });
      f.reject();
      const failure = await fetch(`${next.baseUrl}/responses`, { method: "POST", headers: { "x-api-key": f.token }, body: JSON.stringify({ model: "model" }) });
      expect(failure.status).toBe(502);
      expect(await failure.text()).not.toContain("upstream-private-detail");
      expect(f.received.at(-1)?.authorization).toBe("Bearer second-private-provider-credential");
      nextLease.release(); next.dispose();
      const stored = JSON.stringify(f.store.findSetting("service", "orchestrator", "provider_catalog")?.value);
      expect(stored).toContain('"runtimes"');
      expect(stored).not.toContain(f.token);
      expect(stored).not.toContain("private-provider-credential");
    } finally { await f.dispose(); }
  });

  it.each([
    ["openai-responses", undefined, "/responses"],
    ["openai-completions", undefined, "/responses"],
    ["openai-responses", "anthropic-messages", "/v1/messages"],
    ["openai-completions", "anthropic-messages", "/v1/messages"]
  ] as const)("preserves declared streamed provider failures from %s with client %s", async (protocol, client, path) => {
    const f = await fixture(false, protocol, "provider", null, client);
    try {
      const binding = await f.port.prepare(f.owner);
      const lease = await binding.activate({ operationId: "sse-provider-failure", signal: new AbortController().signal, assertCurrent: () => undefined });
      try {
        const request = () => fetch(binding.baseUrl + path, {
          method: "POST", headers: { authorization: `Bearer ${f.token}`, "content-type": "application/json" },
          body: JSON.stringify(path === "/responses" ? { model: "model", input: "fixture", stream: true }
            : { model: "model", messages: [{ role: "user", content: "fixture" }], max_tokens: 10, stream: true })
        });
        for (const [upstreamCode, code, message, claudeType] of [
          ["context_length_exceeded", "context_length_exceeded", "The request exceeds the context window.", "invalid_request_error"],
          ["server_overloaded", "server_is_overloaded", "The server is overloaded.", "overloaded_error"]
        ]) {
          const error = { code: upstreamCode, message: "private rejection detail", param: "private parameter" };
          if (protocol === "openai-responses") {
            f.respondWith(chatEvent({ type: "response.failed", response: { id: "fixture", status: "failed", error, output: [] } }));
          } else {
            f.respondWith(chatEvent({ error }) + "data: [DONE]\n\n");
          }
          const response = await request();
          expect(response.status).toBe(200);
          const output = await response.text();
          expect(output).not.toContain("private");
          const events = responsesEvents(output);
          if (client === "anthropic-messages") {
            const opening = protocol === "openai-completions" ? [expect.objectContaining({
              type: "message_start",
              message: expect.objectContaining({ content: [], usage: expect.objectContaining({ output_tokens: 0 }) })
            })] : [];
            expect(events).toEqual([...opening, { type: "error", error: { type: claudeType, message } }]);
          } else {
            expect(events.at(-1)).toMatchObject({ type: "response.failed", response: { status: "failed", error: { code, message } } });
            expect(events.filter(event => event["type"] === "response.failed")).toHaveLength(1);
            expect(events.some(event => event["type"] === "response.completed")).toBe(false);
          }
        }
      } finally { lease.release(); binding.dispose(); }
    } finally { await f.dispose(); }
  });

  it.each([
    [401, "bad_auth", undefined, "AUTH_INVALID"],
    [402, "payment", undefined, "QUOTA_EXCEEDED"],
    [429, "insufficient_quota", "30", "QUOTA_EXCEEDED"],
    [429, "project_spend_limit_exceeded", undefined, "QUOTA_EXCEEDED"],
    [429, "budget_exceeded", "45", "QUOTA_EXCEEDED"],
    [429, "insufficient_balance_error", undefined, "QUOTA_EXCEEDED"],
    [429, "rate_limit_exceeded", "17.5", 17_500],
    [429, "unknown", undefined, 30 * 60_000],
    [529, "overloaded", undefined, 2 * 60_000],
    [529, "overloaded", "12", 12_000],
    [503, "insufficient_quota", undefined, undefined]
  ] as const)("records only the original official key rejection before redaction (%s / %s / %s)", async (status, code, retry, expected) => {
    const f = await fixture(false, "openai-responses", "key", null, undefined,
      { baseUrl: "https://api.openai.com/v1", modelId: "model", accountKey: true });
    try {
      const account = () => f.providers.openAiKeyAccount("runtime", "key", "model");
      const hold = () => f.store.findSetting("service", "orchestrator", providerCredentialHoldSettingKey("runtime", "key"))?.value;
      const before = account()!;
      expect(before.kind).toBe("key");
      const binding = await f.port.prepare(f.owner);
      const lease = await binding.activate({ operationId: "request", signal: new AbortController().signal, assertCurrent: () => undefined });
      f.reject(status, JSON.stringify({ error: { code, message: "private rejection detail insufficient_quota" } }), retry);
      const start = Date.now();
      const response = await fetch(binding.baseUrl + "/responses", { method: "POST",
        headers: { authorization: "Bearer " + f.token, "content-type": "application/json" },
        body: JSON.stringify({ model: "model", input: "fixture" }) });
      expect(response.status).toBe(status);
      expect(await response.text()).not.toContain("private rejection detail");
      expect(f.received).toHaveLength(1);
      const current = account()!;
      if (typeof expected === "string") {
        expect(hold()).toEqual({ credentialGeneration: before.holdGeneration, kind: expected, observedAt: expect.any(Number) });
      } else expect(hold()).toBeUndefined();
      if (typeof expected === "number") {
        expect(current.retryAt).toBeGreaterThanOrEqual(start + expected);
        expect(current.retryAt).toBeLessThanOrEqual(Date.now() + expected);
        expect(f.providers.openAiKeyAccount("runtime", "key", "child-model")?.retryAt).toBe(current.retryAt);
      } else expect(current.retryAt).toBeUndefined();
      lease.release(); binding.dispose();
      await f.write(1n, "replacement-private-key");
      expect(account()?.retryAt).toBeUndefined();
      expect(account()?.holdGeneration).not.toBe(before.holdGeneration);
    } finally { await f.dispose(); }
  });

  it.each(["ordinary", "smart"] as const)("preserves bounded upstream error categories for the current %s Responses budget", async route => {
    const f = await fixture();
    try {
      const binding = route === "ordinary" ? await f.port.prepare(f.owner) : await f.port.prepareSmartRouting!({
        ...f.owner, nativeProviderId: "openai", rootProviderId: f.owner.providerId, rootModelId: f.owner.modelId,
        routes: [{ providerId: "openai", modelId: "native-worker", revision: "native-catalog", native: true }],
        revision: "smart-catalog"
      });
      if ("bindRoot" in binding) binding.bindRoot({ threadId: "thread", providerId: f.owner.providerId, modelId: f.owner.modelId });
      const lease = await binding.activate({ operationId: "budget", signal: new AbortController().signal, assertCurrent() {} });
      try {
        const ids = new Set<string>();
        for (const [status, payload, budget] of [
          [429, { type: "budget_exceeded", code: "429", budget: { scope: "private" } }, true],
          [429, { code: "insufficient_balance_error" }, true],
          [429, { error: { type: "insufficient_balance_error" } }, true],
          [429, { error: { code: "budget_exceeded" } }, true],
          [429, { error: { code: "rate_limit_exceeded", type: "budget_exceeded" } }, false],
          [429, { type: "rate_limit_error", code: "budget_exceeded" }, false],
          [429, { type: "budget_exceeded", error: { type: "rate_limit_exceeded" } }, false],
          [429, { message: "private budget_exceeded" }, false],
          [429, { type: "budget_exceeded", detail: "x".repeat(33_000) }, false],
          [503, { code: "budget_exceeded" }, false]
        ] as const) {
          f.reject(status, JSON.stringify(payload));
          const response = await fetch(binding.baseUrl + "/responses", {
            method: "POST",
            headers: {
              [route === "smart" ? "x-joko-provider-proxy-token" : "authorization"]: route === "smart" ? f.token : "Bearer " + f.token,
              "thread-id": "thread", "content-type": "application/json",
              "x-codex-turn-metadata": JSON.stringify({ thread_id: "thread", turn_id: "turn", request_kind: "turn" })
            },
            body: JSON.stringify({ model: "model", input: "fixture" })
          });
          expect(response.status).toBe(status);
          const body = await response.json();
          expect(body).toMatchObject({ error: budget ? { code: "insufficient_quota" } : { type: "api_error" } });
          expect(JSON.stringify(body)).not.toContain("private");
          const requestId = response.headers.get("x-request-id");
          if (budget) {
            expect(response.headers.get("x-should-retry")).toBe("false");
            expect(requestId).toBeTruthy();
            expect(ids.has(requestId!)).toBe(false);
            ids.add(requestId!);
          } else expect(requestId).toBeNull();
          expect(lease.requestBudgetId?.("thread", "turn")).toBe(requestId ?? undefined);
          expect(lease.requestBudgetId?.("thread", "other")).toBeUndefined();
          expect(lease.requestBudgetId?.("other", "turn")).toBeUndefined();
          expect(lease.hasUpstreamQuotaExceeded?.("thread", "turn")).toBe(false);
        }
      } finally { lease.release(); binding.dispose(); }
    } finally { await f.dispose(); }
  });

  it.each(["ordinary", "smart"] as const)("preserves declared streamed provider failures only for the latest %s root attempt", async route => {
    const f = await fixture();
    try {
      const binding = route === "ordinary" ? await f.port.prepare(f.owner) : await f.port.prepareSmartRouting!({
        ...f.owner, nativeProviderId: "openai", rootProviderId: f.owner.providerId, rootModelId: f.owner.modelId,
        routes: [{ providerId: "openai", modelId: "native-worker", revision: "native-catalog", native: true }],
        revision: "smart-catalog"
      });
      if ("bindRoot" in binding) binding.bindRoot({ threadId: "thread", providerId: f.owner.providerId, modelId: f.owner.modelId });
      const activate = (operationId: string) => binding.activate({ operationId, signal: new AbortController().signal, assertCurrent: () => undefined });
      const lease = await activate("original");
      const evidence = lease.hasUpstreamServerError!;
      const interrupted = lease.hasUpstreamStreamInterruption!;
      const metadata = { thread_id: "thread", turn_id: "turn", request_kind: "turn" };
      const request = async (meta = metadata) => {
        const response = await fetch(binding.baseUrl + "/responses", {
          method: "POST",
          headers: {
            [route === "smart" ? "x-joko-provider-proxy-token" : "authorization"]: route === "smart" ? f.token : "Bearer " + f.token,
            "thread-id": "thread", "x-codex-turn-metadata": JSON.stringify(meta), "content-type": "application/json"
          },
          body: JSON.stringify({ model: "model", input: "fixture", stream: true })
        });
        expect(response.status).toBe(200);
        return response.text();
      };
      const tool = chatEvent({ type: "response.output_item.done", item: { id: "tool-item", type: "function_call", call_id: "one", arguments: "{}" } });
      const failure = chatEvent({ type: "response.failed", response: { status: "failed", error: { code: "server_error" } } });
      const observedStream = ": keep-alive\n\n" + tool + "event: response.failed\n" + failure;
      f.respondWith(observedStream);
      expect(await request()).toBe(observedStream);
      expect(f.received).toHaveLength(1);
      expect(evidence("thread", "turn")).toBe(true);
      expect(interrupted("thread", "turn")).toBe(false);
      expect(evidence("other-thread", "turn")).toBe(false);
      expect(evidence("thread", "other-turn")).toBe(false);
      const expired = vi.spyOn(performance, "now").mockReturnValue(performance.now() + 31_000);
      try { expect(evidence("thread", "turn")).toBe(false); } finally { expired.mockRestore(); }

      const created = chatEvent({ type: "response.created", response: { id: "original", status: "in_progress", output: [] } });
      const completed = chatEvent({ type: "response.completed", response: { id: "original", status: "completed" } });
      for (const body of [completed, created + completed.replace("original", "unrelated"),
        created + completed.replace('"status":"completed"', '"status":"incomplete"'), created + failure]) {
        f.respondWith(body);
        expect(await request()).toBe(body);
        expect(lease.completedResponse!("thread", "turn")).toBeUndefined();
      }
      f.respondWith(created + tool + completed);
      await request();
      expect(lease.completedResponse!("thread", "turn")).toEqual({
        providerId: f.owner.providerId, modelId: f.owner.modelId, generationId: expect.any(String)
      });
      expect(lease.completedResponse!("another", "turn")).toBeUndefined();
      expect(lease.completedResponse!("thread", "another")).toBeUndefined();
      await request({ ...metadata, request_kind: "compact" });
      expect(lease.completedResponse!("thread", "turn")).toBeUndefined();
      f.respondWith(created + tool);
      expect(await request()).toBe(created + tool);
      expect(interrupted("thread", "turn")).toBe(true);
      expect(interrupted("other-thread", "turn")).toBe(false);
      expect(interrupted("thread", "other-turn")).toBe(false);
      expect(evidence("thread", "turn")).toBe(false);
      const later = vi.spyOn(performance, "now").mockReturnValue(performance.now() + 31_000);
      try { expect(interrupted("thread", "turn")).toBe(false); } finally { later.mockRestore(); }
      await request({ ...metadata, request_kind: "compact" });
      expect(interrupted("thread", "turn")).toBe(false);
      for (const [id, consistent] of [
        ["original", true], [undefined, true], [" ", true], ["another", false], [42, false], ["x".repeat(513), false]
      ] as const) {
        const progress = chatEvent({ type: "response.in_progress", response: { id, status: "in_progress" } });
        const failed = chatEvent({ type: "response.failed", response: { id, status: "failed", error: { code: "server_error" } } });
        for (const [tail, serverError, cleanEof] of [[progress, false, consistent], [failed, consistent, false]] as const) {
          const stream = created + tool + tail;
          const before = f.received.length;
          f.respondWith(stream);
          expect(await request()).toBe(stream);
          expect(f.received).toHaveLength(before + 1);
          expect(evidence("thread", "turn")).toBe(serverError);
          expect(interrupted("thread", "turn")).toBe(cleanEof);
        }
      }
      for (const stream of [
        chatEvent({ type: "response.created", response: { status: "in_progress" } }) + tool,
        chatEvent({ type: "response.created", response: { id: "x".repeat(513), status: "in_progress" } }) + tool,
        created + tool + chatEvent({ type: "response.in_progress", response: { id: "another" } }) + failure,
        created + created, created + failure.trimEnd(), created + "data: {bad}\n\n", created + "data: [DONE]\n\n",
        created + chatEvent({ type: "response.incomplete" }), created + chatEvent({ type: "response.cancelled" }),
        created + chatEvent({ type: "response.failed", response: { error: { code: "other" } } }),
        created + chatEvent({ type: "response.completed" }),
        tool, failure.trimEnd(), "event: response.completed\n" + failure,
        chatEvent({ type: "response.completed", response: { status: "completed" } }) + failure,
        chatEvent({ type: "response.output_text.delta", delta: failure }),
        chatEvent({ type: "error", error: { type: "server_error" } })
      ]) {
        f.respondWith(stream);
        expect(await request()).toBe(stream);
        expect(evidence("thread", "turn")).toBe(false);
        expect(interrupted("thread", "turn")).toBe(false);
      }
      f.respondWith(chatEvent({ type: "error", code: "server_error" }));
      await request({ ...metadata, request_kind: "compact" });
      expect(evidence("thread", "turn")).toBe(false);
      await request({ ...metadata, thread_id: "other-thread" });
      expect(evidence("thread", "turn")).toBe(false);
      expect(evidence("other-thread", "turn")).toBe(false);
      await request();
      expect(evidence("thread", "turn")).toBe(true);
      lease.release();
      const next = await activate("next");
      expect(evidence("thread", "turn")).toBe(false);
      expect(next.hasUpstreamServerError!("thread", "turn")).toBe(false);
      await request();
      expect(next.hasUpstreamServerError!("thread", "turn")).toBe(true);
      await f.credentials.delete("credential-0");
      expect(next.hasUpstreamServerError!("thread", "turn")).toBe(false);
      next.release();
      binding.dispose();
    } finally { await f.dispose(); }
  });

  it.each(["server error", "clean EOF"] as const)("preserves declared streamed provider failures without attributing overlapping or delegated attempts (%s)", async ending => {
    const f = await fixture();
    let unblock!: () => void;
    try {
      f.delayHeadersUntil(new Promise<void>(resolve => { unblock = resolve; }));
      f.respondWith(ending === "clean EOF" ? chatEvent({ type: "response.created", response: { id: "response", status: "in_progress" } })
        : chatEvent({ type: "error", error: { code: "server_error" } }));
      const binding = await f.port.prepare(f.owner);
      const lease = await binding.activate({ operationId: "overlap", signal: new AbortController().signal, assertCurrent: () => undefined });
      const evidence = ending === "clean EOF" ? lease.hasUpstreamStreamInterruption! : lease.hasUpstreamServerError!;
      const request = async (headers: Record<string, string> = {}) => {
        const result = await fetch(binding.baseUrl + "/responses", {
          method: "POST", headers: { authorization: "Bearer " + f.token, "thread-id": "thread",
            "x-codex-turn-metadata": JSON.stringify({ thread_id: "thread", turn_id: "turn", request_kind: "turn" }), ...headers },
          body: JSON.stringify({ model: "model", input: "fixture", stream: true })
        });
        expect(result.status).toBe(200);
        await result.text();
      };
      const pending = Promise.all([request(), request()]);
      try { await vi.waitFor(() => expect(f.received).toHaveLength(2)); } finally { unblock(); }
      await pending;
      expect(evidence("thread", "turn")).toBe(false);
      await request({ "x-openai-subagent": "collab_spawn" });
      expect(evidence("thread", "turn")).toBe(false);
      await request();
      expect(evidence("thread", "turn")).toBe(true);
      expect(f.received).toHaveLength(4);
      await f.credentials.delete("credential-0");
      expect(evidence("thread", "turn")).toBe(false);
      lease.release();
      binding.dispose();
    } finally { await f.dispose(); }
  });

  it.each(["declared failure", "bare EOF"] as const)("preserves declared streamed provider failures after partial output (%s)", async ending => {
    const f = await fixture(false, "openai-completions", "provider", null, "anthropic-messages");
    try {
      const binding = await f.port.prepare(f.owner);
      const lease = await binding.activate({ operationId: "partial-stream-failure", signal: new AbortController().signal, assertCurrent: () => undefined });
      try {
        const partial = chatEvent({ id: "original-response", choices: [{ index: 0, delta: { content: "Visible original fragment" } }] });
        const failure = ending === "declared failure"
          ? chatEvent({ error: { code: "server_overloaded", message: "private rejection detail" } }) + "data: [DONE]\n\n"
          : "";
        f.respondWith(partial + failure);
        const response = await fetch(binding.baseUrl + "/v1/messages", {
          method: "POST", headers: { authorization: `Bearer ${f.token}`, "content-type": "application/json" },
          body: JSON.stringify({ model: "model", messages: [{ role: "user", content: "fixture" }], max_tokens: 10, stream: true })
        });
        expect(response.status).toBe(200);
        const output = await response.text();
        const events = responsesEvents(output);
        expect(events.filter(event => event.type === "message_start")).toHaveLength(1);
        expect(events.filter(event => event.type === "content_block_delta")).toEqual([
          { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Visible original fragment" } }
        ]);
        expect(events.filter(event => event.type === "error")).toHaveLength(1);
        expect(events.at(-1)).toMatchObject({ type: "error", error: {
          type: ending === "declared failure" ? "overloaded_error" : "api_error"
        } });
        expect(events.some(event => event.type === "message_delta" || event.type === "message_stop")).toBe(false);
        expect(output).not.toContain("private rejection detail");
        expect(f.received).toHaveLength(1);
      } finally { lease.release(); binding.dispose(); }
    } finally { await f.dispose(); }
  });

  it("routes only an explicitly leased delegated model and revokes it independently", async () => {
    const f = await fixture();
    try {
      const binding = await f.port.prepare(f.owner);
      const parent = new AbortController();
      const parentLease = await binding.activate({
        operationId: "operation-with-subtask",
        signal: parent.signal,
        assertCurrent: () => undefined
      });
      const request = (model: string) => fetch(`${binding.baseUrl}/responses`, {
        method: "POST",
        headers: { authorization: `Bearer ${f.token}`, "content-type": "application/json" },
        body: JSON.stringify({ model, input: "fixture" })
      });
      expect((await request("child-model")).status).toBe(400);
      const delegated = await binding.authorizeSubtask!({
        operationId: "operation-with-subtask",
        requestId: "agent-tool-one",
        modelId: "child-model",
        signal: parent.signal,
        assertCurrent: () => undefined
      });
      expect(await (await request("child-model")).text()).toBe("data: fixture\n\n");
      expect(f.received.at(-1)).toEqual({
        path: "/custom/responses",
        model: "child-model",
        authorization: "Bearer first-private-provider-credential"
      });
      delegated.release();
      expect((await request("child-model")).status).toBe(400);
      expect(await (await request("model")).text()).toBe("data: fixture\n\n");

      await expect(binding.authorizeSubtask!({
        operationId: "another-operation",
        requestId: "agent-tool-two",
        modelId: "child-model",
        signal: parent.signal,
        assertCurrent: () => undefined
      })).rejects.toThrow("unavailable");

      const inFlight = await binding.authorizeSubtask!({
        operationId: "operation-with-subtask",
        requestId: "agent-tool-three",
        modelId: "child-model",
        signal: parent.signal,
        assertCurrent: () => undefined
      });
      f.hold();
      const childResponse = await request("child-model");
      const childReading = childResponse.text().catch(() => "aborted");
      await vi.waitFor(() => expect(f.received.at(-1)?.model).toBe("child-model"));
      inFlight.release();
      expect(await childReading).toBe("aborted");
      await vi.waitFor(() => expect(f.closed()).toBe(true));
      parentLease.release();
      expect((await request("model")).status).toBe(409);
      binding.dispose();
    } finally { await f.dispose(); }
  });

  it("bounds Anthropic Messages max_tokens by each exact active parent or delegated route", async () => {
    const f = await fixture(false, "anthropic-messages");
    try {
      const binding = await f.port.prepare(f.owner);
      const parent = new AbortController();
      const parentLease = await binding.activate({
        operationId: "anthropic-limits",
        signal: parent.signal,
        assertCurrent: () => undefined
      });
      const request = (path: "/v1/messages" | "/v1/messages/count_tokens", model: string) => fetch(
        `${binding.baseUrl}${path}`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${f.token}`, "content-type": "application/json" },
          body: JSON.stringify({ model, max_tokens: 99_999, messages: [], vendor_field: { retain: true } })
        }
      );

      expect((await request("/v1/messages", "child-model")).status).toBe(400);
      expect(await (await request("/v1/messages", "model")).text()).toBe("data: fixture\n\n");
      expect(f.received.at(-1)?.path).toBe("/custom/messages");
      expect(f.receivedBodies.at(-1)).toMatchObject({
        model: "model",
        max_tokens: 4_000,
        vendor_field: { retain: true }
      });
      const smaller = await fetch(`${binding.baseUrl}/v1/messages`, {
        method: "POST",
        headers: { authorization: `Bearer ${f.token}`, "content-type": "application/json" },
        body: JSON.stringify({ model: "model", max_tokens: 1_000, messages: [] })
      });
      expect(await smaller.text()).toBe("data: fixture\n\n");
      expect(f.receivedBodies.at(-1)).toMatchObject({ model: "model", max_tokens: 1_000 });
      const receivedBeforeInvalid = f.receivedBodies.length;
      const invalid = await fetch(`${binding.baseUrl}/v1/messages`, {
        method: "POST",
        headers: { authorization: `Bearer ${f.token}`, "content-type": "application/json" },
        body: JSON.stringify({ model: "model", max_tokens: 0, messages: [] })
      });
      expect(invalid.status).toBe(400);
      expect(f.receivedBodies).toHaveLength(receivedBeforeInvalid);

      const child = await binding.authorizeSubtask!({
        operationId: "anthropic-limits",
        requestId: "large-child",
        modelId: "child-model",
        signal: parent.signal,
        assertCurrent: () => undefined
      });
      expect(await (await request("/v1/messages", "child-model")).text()).toBe("data: fixture\n\n");
      expect(f.received.at(-1)?.path).toBe("/custom/messages");
      expect(f.receivedBodies.at(-1)).toMatchObject({ model: "child-model", max_tokens: 8_000 });

      expect(await (await request("/v1/messages/count_tokens", "child-model")).text()).toBe("data: fixture\n\n");
      expect(f.received.at(-1)?.path).toBe("/custom/messages/count_tokens");
      expect(f.receivedBodies.at(-1)).toMatchObject({ model: "child-model", max_tokens: 99_999 });
      child.release();
      parentLease.release();
      binding.dispose();
    } finally { await f.dispose(); }
  });

  it("authorizes smart descendants by exact lineage and model while separating native and managed credentials", async () => {
    const f = await fixture();
    try {
      const child = f.port.listSmartRoutingCandidates!().find((candidate) => candidate.model.modelId === "child-model")!;
      const binding = await f.port.prepareSmartRouting!({
        backendId: "runtime",
        backendInstanceGeneration: 3,
        targetId: "target",
        sessionId: "session",
        sessionGeneration: 4,
        nativeProviderId: "openai",
        rootProviderId: "provider",
        rootModelId: "model",
        routes: [
          { providerId: child.providerId, modelId: child.model.modelId, revision: child.revision, native: false },
          { providerId: "openai", modelId: "native-worker", revision: "native-catalog-a", native: true }
        ],
        revision: "catalog-a"
      });
      binding.bindRoot({ threadId: "root-thread", providerId: "provider", modelId: "model" });
      const lease = await binding.activate({
        operationId: "smart-operation",
        signal: new AbortController().signal,
        assertCurrent: () => undefined
      });
      const request = (input: {
        readonly threadId: string;
        readonly modelId: string;
        readonly parentThreadId?: string;
        readonly subagent?: string;
        readonly token?: string;
        readonly authorization?: string;
        readonly accountId?: string;
        readonly fedramp?: string;
      }) => fetch(`${binding.baseUrl}/responses`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-joko-provider-proxy-token": input.token ?? f.token,
          "thread-id": input.threadId,
          ...(input.parentThreadId === undefined ? {} : { "x-codex-parent-thread-id": input.parentThreadId }),
          ...(input.subagent === undefined ? {} : { "x-openai-subagent": input.subagent }),
          ...(input.authorization === undefined ? {} : { authorization: input.authorization }),
          ...(input.accountId === undefined ? {} : { "chatgpt-account-id": input.accountId }),
          ...(input.fedramp === undefined ? {} : { "x-openai-fedramp": input.fedramp })
        },
        body: JSON.stringify({ model: input.modelId, input: "fixture" })
      });

      expect((await request({ threadId: "root-thread", modelId: "model", token: "wrong" })).status).toBe(403);
      expect((await request({
        threadId: "root-thread",
        parentThreadId: "forged-parent",
        modelId: "model"
      })).status).toBe(502);
      expect(await (await request({
        threadId: "root-thread",
        modelId: "model",
        authorization: "Bearer must-not-reach-managed",
        fedramp: "true"
      })).text()).toBe("data: fixture\n\n");
      expect(await (await request({
        threadId: "inherited-root-child",
        parentThreadId: "root-thread",
        subagent: "collab_spawn",
        modelId: "model",
        authorization: "Bearer must-not-reach-managed"
      })).text()).toBe("data: fixture\n\n");
      expect(await (await request({
        threadId: "child-thread",
        parentThreadId: "root-thread",
        subagent: "collab_spawn",
        modelId: "child-model",
        authorization: "Bearer must-not-reach-managed"
      })).text()).toBe("data: fixture\n\n");
      expect(f.received.slice(-2)).toEqual([
        { path: "/custom/responses", model: "model", authorization: "Bearer first-private-provider-credential" },
        { path: "/custom/responses", model: "child-model", authorization: "Bearer first-private-provider-credential" }
      ]);
      expect(f.forwardedProxyTokens).toEqual([undefined, undefined, undefined]);
      expect(f.forwardedFedrampHeaders).toEqual([undefined, undefined, undefined]);
      expect((await request({
        threadId: "child-thread",
        parentThreadId: "root-thread",
        subagent: "collab_spawn",
        modelId: "native-worker",
        authorization: "Bearer native-private-credential"
      })).status).toBe(502);

      expect(await (await request({
        threadId: "guardian-child",
        parentThreadId: "child-thread",
        subagent: "guardian",
        modelId: "model"
      })).text()).toBe("data: fixture\n\n");
      expect((await request({
        threadId: "guardian-child",
        parentThreadId: "child-thread",
        subagent: "guardian",
        modelId: "child-model"
      })).status).toBe(502);
      expect(f.forwardedProxyTokens.every((token) => token === undefined)).toBe(true);

      expect(await (await request({
        threadId: "native-child",
        parentThreadId: "child-thread",
        subagent: "collab_spawn",
        modelId: "native-worker",
        authorization: "Bearer native-private-credential",
        accountId: "account-one",
        fedramp: "true"
      })).text()).toBe("data: native fixture\n\n");
      expect(f.nativeReceived).toEqual([{
        path: "/backend-api/codex/responses",
        model: "native-worker",
        authorization: "Bearer native-private-credential",
        accountId: "account-one",
        fedramp: "true"
      }]);

      expect((await request({
        threadId: "invalid-fedramp-child",
        parentThreadId: "child-thread",
        subagent: "collab_spawn",
        modelId: "native-worker",
        authorization: "Bearer native-private-credential",
        accountId: "account-one",
        fedramp: "false"
      })).status).toBe(502);

      expect(await (await request({
        threadId: "nested-child",
        parentThreadId: "child-thread",
        subagent: "collab_spawn",
        modelId: "child-model"
      })).text()).toBe("data: fixture\n\n");
      binding.completeDescendant("child-thread");
      expect(await (await request({
        threadId: "nested-child",
        parentThreadId: "child-thread",
        subagent: "collab_spawn",
        modelId: "child-model"
      })).text()).toBe("data: fixture\n\n");
      expect((await request({
        threadId: "late-nested-child",
        parentThreadId: "child-thread",
        subagent: "collab_spawn",
        modelId: "child-model"
      })).status).toBe(502);

      expect((await request({
        threadId: "unknown-child",
        parentThreadId: "unknown-parent",
        subagent: "collab_spawn",
        modelId: "child-model"
      })).status).toBe(502);
      expect((await request({ threadId: "child-thread", modelId: "child-model" })).status).toBe(502);
      expect((await request({
        threadId: "guardian-child",
        parentThreadId: "root-thread",
        subagent: "guardian",
        modelId: "child-model"
      })).status).toBe(502);
      expect((await request({
        threadId: "child-thread",
        parentThreadId: "root-thread",
        subagent: "collab_spawn",
        modelId: "child-model"
      })).status).toBe(502);
      binding.registerDescendant("unfinished-child", "root-thread");

      lease.release();
      expect((await request({ threadId: "root-thread", modelId: "model" })).status).toBe(409);
      const nextLease = await binding.activate({
        operationId: "next-smart-operation",
        signal: new AbortController().signal,
        assertCurrent: () => undefined
      });
      expect((await request({
        threadId: "child-thread",
        parentThreadId: "root-thread",
        subagent: "collab_spawn",
        modelId: "child-model"
      })).status).toBe(502);
      expect((await request({
        threadId: "nested-child",
        parentThreadId: "child-thread",
        subagent: "collab_spawn",
        modelId: "child-model"
      })).status).toBe(502);
      expect((await request({
        threadId: "unfinished-child",
        parentThreadId: "root-thread",
        subagent: "collab_spawn",
        modelId: "child-model"
      })).status).toBe(502);
      expect(await (await request({ threadId: "root-thread", modelId: "model" })).text()).toBe("data: fixture\n\n");

      await f.write(1n, "second-private-provider-credential");
      expect(() => binding.assertCurrent()).toThrow("unavailable");
      expect(await (await request({ threadId: "root-thread", modelId: "model" })).text()).toBe("data: fixture\n\n");
      expect(f.received.at(-1)?.authorization).toBe("Bearer first-private-provider-credential");
      nextLease.release();
      expect((await request({ threadId: "root-thread", modelId: "model" })).status).toBe(409);
      binding.dispose();
      const durableSettings = JSON.stringify(f.store.listSettings().map((setting) => setting.value));
      expect(durableSettings).not.toContain(f.token);
      expect(durableSettings).not.toContain("native-private-credential");
    } finally { await f.dispose(); }
  });

  it.each(["operation", "owner"] as const)("cancels in-flight native HTTP when the %s authority retires", async (boundary) => {
    const f = await fixture();
    try {
      f.hold();
      const binding = await f.port.prepare(f.owner);
      const operation = new AbortController();
      await binding.activate({ operationId: "active-operation", signal: operation.signal, assertCurrent: () => undefined });
      const response = await fetch(`${binding.baseUrl}/responses`, { method: "POST", headers: { authorization: `Bearer ${f.token}` }, body: JSON.stringify({ model: "model" }) });
      const reading = response.text().catch(() => "aborted");
      await vi.waitFor(() => expect(f.received).toHaveLength(1));
      if (boundary === "operation") operation.abort();
      else { f.retire(); f.finish(); }
      expect(await reading).toBe("aborted");
      await vi.waitFor(() => expect(f.closed()).toBe(true));
      const next = binding.activate({ operationId: "next-operation", signal: new AbortController().signal, assertCurrent: () => undefined });
      if (boundary === "owner") await expect(next).rejects.toThrow();
      else (await next).release();
    } finally { await f.dispose(); }
  });

  it("rewrites unrestricted web_search tools and tool_choice to web_search_preview only on Agnes Responses", () => {
    const fn = { type: "function", name: "lookup" };
    const search = { type: "web_search", search_context_size: "medium" };
    const preview = { type: "web_search_preview", search_context_size: "medium" };
    const input = [{ type: "web_search_call", id: "ws_1", status: "completed" }];

    for (const restriction of [{ external_web_access: false }, { filters: { allowed_domains: ["example.com"] } }]) {
      const restricted = { model: "gpt-5.4", tools: [{ ...search, ...restriction }], tool_choice: { type: "web_search" } };
      expect(normalizeAgnesResponsesSearch(restricted, "https://apihub.agnes-ai.com")).toBe(restricted);
    }

    for (const [choice, expected] of [
      [{ type: "web_search" }, { type: "web_search_preview" }],
      [{ type: "allowed_tools", mode: "required", tools: [fn, { type: "web_search" }] },
        { type: "allowed_tools", mode: "required", tools: [fn, { type: "web_search_preview" }] }]
    ] as const) {
      const body = { model: "gpt-5.4", tools: [fn, search], input, tool_choice: choice };
      expect(normalizeAgnesResponsesSearch(body, "https://apihub.agnes-ai.com")).toEqual({
        model: "gpt-5.4",
        tools: [fn, preview],
        input,
        tool_choice: expected
      });
      expect(normalizeAgnesResponsesSearch(body, "https://api.openai.com")).toBe(body);
    }
  });

  it("pins a session's catalog interface across proxy activations and rejects when the pinned protocol is retired", async () => {
    const directory = await mkdtemp(join(tmpdir(), "joko-provider-proxy-pin-"));
    const store = new OperationalStore(join(directory, "store.db"));
    const credentials = new CredentialManager({ vault: await CredentialVault.open(join(directory, "vault.key")), storagePath: join(directory, "credentials.json") });
    await credentials.initialize();
    const providers = new ProviderCatalogManager({ store, credentials, nativeBackendId: "native-owner" });
    providers.initialize();
    const base = "https://openrouter.ai/api/v1", providerId = "openrouter-proxy", modelId = "deepseek/deepseek-v4-pro";
    store.upsertBackend({
      id: "codex", displayName: "Codex", version: "1.0.0", health: "healthy", adapterKind: "codex",
      instanceGeneration: 1, installationState: "installed", authenticationState: "not_required",
      capabilities: new Map([["provider.managed_catalog", { key: "provider.managed_catalog", supported: true }]]),
      models: [], tools: [], diagnostics: [],
      providerRuntimeSupport: { protocols: ["openai-responses", "openai-completions"], fields: ["keyless"] }
    });
    store.upsertTarget({ id: "t-proxy", backendId: "codex", displayName: "Proxy workspace", workspaceRoot: directory, managed: false, trusted: true });
    for (const id of ["sess-pinned", "sess-fresh"]) {
      store.createSession({
        id, backendId: "codex", targetId: "t-proxy", title: id,
        binding: { opaqueRef: `codex:${id}`, generation: 1 },
        pinned: false, archived: false, permissionMode: "ask", planMode: false, fastMode: false,
        createdAt: 1, updatedAt: 1
      });
    }
    await providers.upsertConfiguration({
      providerId, displayName: "OpenRouter", kind: "custom_endpoint", enabled: true, expectedVersion: 0n,
      runtimes: [{ backendId: "codex", credentialBindings: {}, credentialOrigin: "",
        provider: { id: providerId, baseUrl: base, api: "openai-completions", keyless: true, catalogPresetId: "openrouter",
          models: [{ id: modelId, name: "Routed model", input: ["text"], catalogInterfaceId: "auto" }] } }]
    });

    const proxy = new ManagedProviderProxy({ providers, assertOwner: () => undefined });
    await proxy.start();
    try {
      const port = proxy.createRuntime({
        backendId: "codex", generation: 1,
        support: { protocols: ["openai-responses", "openai-completions"], fields: ["keyless"] },
        assertCurrent: () => undefined
      });
      const pinnedOwner = { backendId: "codex", backendInstanceGeneration: 1, targetId: "t-proxy", sessionId: "sess-pinned", sessionGeneration: 1, providerId, modelId };
      const firstBinding = await port.prepare(pinnedOwner);
      expect(firstBinding.protocol).toBe("openai-responses");
      const firstLease = await firstBinding.activate({ operationId: "op-1", signal: new AbortController().signal, assertCurrent: () => undefined });
      firstLease.release();

      // Switch Settings to openai-completions: the existing session remains pinned to openai-responses, while a fresh session takes openai-completions.
      await providers.upsertConfiguration({
        providerId, displayName: "OpenRouter", kind: "custom_endpoint", enabled: true,
        expectedVersion: providers.listConfigurations()[0]!.version,
        runtimes: [{ backendId: "codex", credentialBindings: {}, credentialOrigin: "",
          provider: { id: providerId, baseUrl: base, api: "openai-completions", keyless: true, catalogPresetId: "openrouter",
            models: [{ id: modelId, name: "Routed model", input: ["text"], catalogInterfaceId: "openrouter-openai-completions" }] } }]
      });
      const secondBinding = await port.prepare(pinnedOwner);
      expect(secondBinding.protocol).toBe("openai-responses");
      const freshBinding = await port.prepare({ ...pinnedOwner, sessionId: "sess-fresh" });
      expect(freshBinding.protocol).toBe("openai-completions");

      // Retiring Backend support for the pinned protocol rejects prepare & assertCurrent on the pinned session.
      const backend = store.getBackend("codex").descriptor;
      store.upsertBackend({ ...backend, providerRuntimeSupport: { ...backend.providerRuntimeSupport!, protocols: ["openai-completions"] } });
      expect(() => secondBinding.assertCurrent()).toThrow();
      await expect(port.prepare(pinnedOwner)).rejects.toThrow();
      expect(() => freshBinding.assertCurrent()).not.toThrow();
      port.dispose();
    } finally {
      await proxy.close();
      store.close();
    }
  });
});
