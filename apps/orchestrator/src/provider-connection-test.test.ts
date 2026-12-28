import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { OperationalStore } from "@joko/store";
import { CredentialManager, ProviderCatalogManager } from "./credential-manager.js";
import { CredentialVault } from "./credential-vault.js";
import { recordProviderCredentialHold } from "./provider-rate-limit.js";
import { ProviderGroupDirectory, providerGroupDefaultMember } from "./provider-group-directory.js";
import { ProviderGroupQuotaReader } from "./provider-group-quota.js";
import { TaskModelGroups } from "./task-model-groups.js";
import { testProviderEndpointConnection } from "./provider-connection-test.js";

describe("testProviderEndpointConnection", () => {
  it.each([
    ["https://open.bigmodel.cn/api/paas/v4", 429, { error: { code: 1113 } }, "quota_exceeded"],
    ["https://open.bigmodel.cn/api/coding/paas/v4", 429, { error: { code: "1113" } }, "quota_exceeded"],
    ["https://open.bigmodel.cn/api/paas/v4", 429, { code: "1113" }, "rate_limited"],
    ["https://open.bigmodel.cn/api/paas/v4", 429, { error: { message: "1113" } }, "rate_limited"],
    ["https://open.bigmodel.cn/api/paas/v4", 429, { error: { code: "11130" } }, "rate_limited"],
    ["https://open.bigmodel.cn:9443/api/paas/v4", 429, { error: { code: "1113" } }, "rate_limited"],
    ["https://open.bigmodel.cn.example/api/paas/v4", 429, { error: { code: "1113" } }, "rate_limited"],
    ["https://api.z.ai/api/paas/v4", 429, { error: { code: 1113 } }, "rate_limited"],
    ["https://open.bigmodel.cn/api/paas/v4", 403, { error: { code: 1113 } }, "forbidden"]
  ] as const)("checks the exact Zhipu origin and quota code (%s %s %j)", async (baseUrl, status, body, code) => {
    const result = await testProviderEndpointConnection({ baseUrl, api: "openai-completions", modelId: "glm", apiKey: "test-key" },
      async () => new Response(JSON.stringify(body), { status, headers: { "retry-after": "5" } }));
    expect(result).toMatchObject({ ok: false, code, httpStatus: status });
    if (code === "quota_exceeded") {
      expect(result).not.toHaveProperty("retryAfterMs");
      expect(result.detail).toBe("Zhipu 1113");
    }
  });

  it("checks a keyless 127/8 catalog without credentials and rejects lookalikes and changed ports", async () => {
    const probe = vi.fn<typeof fetch>(async () => Response.json({ data: [{ id: "local" }] }));
    const baseUrl = "http://127.11.12.13:1234/v1";
    expect(await testProviderEndpointConnection({ baseUrl }, probe)).toMatchObject({ ok: true, httpStatus: 200 });
    expect(probe.mock.calls[0]?.[0]).toBe(baseUrl + "/models");
    expect(new Headers(probe.mock.calls[0]?.[1]?.headers).get("authorization")).toBeNull();
    expect(await testProviderEndpointConnection({ baseUrl: "http://127.11.12.13.example/v1" }, probe)).toMatchObject({ ok: false });
    expect(await testProviderEndpointConnection({ baseUrl, modelsEndpoint: "http://127.11.12.13:9000/models" }, probe))
      .toMatchObject({ ok: false });
    expect(probe).toHaveBeenCalledOnce();
  });

  it("probes anthropic-messages, openai-responses, and openai-completions with expected endpoints and headers", async () => {
    const seen: { url: string; method: string; headers: Record<string, string>; body: string }[] = [];
    const fetchMock: typeof fetch = vi.fn(async (input, init) => {
      seen.push({
        url: String(input),
        method: init?.method ?? "GET",
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: typeof init?.body === "string" ? init.body : ""
      });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const anthropic = await testProviderEndpointConnection({
      baseUrl: "https://api.anthropic.com/v1",
      api: "anthropic-messages",
      modelId: "claude-sonnet-4-5",
      apiKey: "sk-ant-test-secret-123456"
    }, fetchMock);
    expect(anthropic).toMatchObject({ ok: true, code: "ok", httpStatus: 200, modelId: "claude-sonnet-4-5" });
    expect(seen[0]?.url).toBe("https://api.anthropic.com/v1/messages");
    expect(seen[0]?.headers["x-api-key"]).toBe("sk-ant-test-secret-123456");
    expect(seen[0]?.headers["anthropic-version"]).toBe("2023-06-01");

    const responses = await testProviderEndpointConnection({
      baseUrl: "https://api.openai.com/v1",
      api: "openai-responses",
      modelId: "gpt-5.4",
      apiKey: "sk-openai-test-secret-999999"
    }, fetchMock);
    expect(responses).toMatchObject({ ok: true, code: "ok", httpStatus: 200 });
    expect(seen[1]?.url).toBe("https://api.openai.com/v1/responses");
    expect(seen[1]?.headers["authorization"]).toBe("Bearer sk-openai-test-secret-999999");

    const modelsFallback = await testProviderEndpointConnection({
      baseUrl: "https://api.deepseek.com",
      api: "openai-completions",
      apiKey: "sk-deepseek-secret-777777"
    }, fetchMock);
    expect(modelsFallback).toMatchObject({ ok: true, code: "ok", httpStatus: 200, modelId: "" });
    expect(seen[2]?.method).toBe("GET");
    expect(seen[2]?.url).toBe("https://api.deepseek.com/v1/models");
  });

  it("requires a streamed Chat frame and handles split fields, keepalives and streamed errors", async () => {
    const probe = async (parts: string[], type = "text/event-stream; charset=utf-8") =>
      testProviderEndpointConnection({ baseUrl: "https://example.com/v1", api: "openai-completions",
        modelId: "chat", apiKey: "test-secret-value" }, async (_url, init) => {
        expect(JSON.parse(String(init?.body))).toMatchObject({ model: "chat", max_tokens: 16, stream: true, stream_options: { include_usage: true } });
        return new Response(new ReadableStream({
          start(controller) {
            for (const part of parts) controller.enqueue(new TextEncoder().encode(part));
            controller.close();
          }
        }), { headers: { "content-type": type } });
      });
    expect(await probe([": alive\r\n\r\nevent: next\r\nda", 'ta: {"choices":[', ']}\r\n\r\n'])).toMatchObject({ ok: true });
    expect(await probe(["data: [DONE]\n\n"])).toMatchObject({ ok: true });
    expect(await probe(["{}"], "application/json")).toMatchObject({ ok: false, code: "wire_incompatible" });
    for (const parts of [[], [": keepalive\n\n"], ["data: {broken\n\n"], [":".repeat(20_000), "\ndata: {}\n\n"]]) {
      expect(await probe(parts)).toMatchObject({ ok: false, code: "wire_incompatible" });
    }
    const error = await probe(['data: {"error":{"code":"insufficient_quota","message":"test-secret-value"}}\n\n']);
    expect(error).toMatchObject({ ok: false, code: "quota_exceeded" });
    expect(error.detail).not.toContain("test-secret-value");
    expect(await probe(['data: {"error":{"code":"invalid_api_key"}}\n\n'])).toMatchObject({ ok: false, code: "unauthorized" });
    expect(await probe(['data: {"error":{"code":"rate_limit_exceeded"}}\n\n'])).toMatchObject({ ok: false, code: "rate_limited" });
  });

  it("checks generation, refusal and truncation without disclosing response contents", async () => {
    const probe = (data: unknown) => testProviderEndpointConnection({
      baseUrl: "https://api.openai.com/v1", api: "openai-responses", modelId: "gpt-5.4",
      requireGeneration: true, disableReasoning: true
    }, async (_url, init) => {
      expect(JSON.parse(String(init?.body))).toMatchObject({ stream: false, store: false, reasoning: { effort: "none" } });
      return new Response(JSON.stringify(data));
    });
    const output = [{ type: "message", content: [{ type: "output_text", text: "pong" }] }];
    const incomplete = { status: "incomplete", output: [], incomplete_details: { reason: "max_output_tokens" } };
    expect(await probe({ status: "completed", output })).toMatchObject({ ok: true });
    expect(await probe({ ...incomplete, usage: { output_tokens: 16 } })).toMatchObject({ ok: true });
    for (const data of [{}, { status: "completed", output: [] }, { status: "completed", output, error: "private" },
      { status: "completed", output: [{ type: "message", content: [{ type: "refusal", refusal: "private" }] }] },
      { status: "failed", output }, { status: "queued", output }, { status: "incomplete", output, incomplete_details: { reason: "content_filter" } },
      { ...incomplete, usage: { output_tokens: 0 } }, { ...incomplete, usage: { output_tokens: 0.1 } }]) {
      const result = await probe(data);
      expect(result.ok).toBe(false);
      expect(result.detail).not.toContain("private");
    }
  });

  it("classifies auth, quota, rate-limit with Retry-After, unsafe endpoints, and redacts secrets from error detail", async () => {
    const unsafe = await testProviderEndpointConnection({
      baseUrl: "http://example.com/v1",
      api: "openai-completions",
      modelId: "gpt-4o"
    });
    expect(unsafe).toMatchObject({ ok: false, code: "unsafe_endpoint", httpStatus: 0 });

    const authFail = await testProviderEndpointConnection({
      baseUrl: "https://api.example.com/v1",
      api: "openai-completions",
      modelId: "gpt-4o",
      apiKey: "sk-secret-value-abcdef"
    }, async () => new Response(JSON.stringify({
      error: { message: "Invalid key sk-secret-value-abcdef provided" }
    }), { status: 401 }));
    expect(authFail).toMatchObject({ ok: false, code: "unauthorized", httpStatus: 401 });
    expect(authFail.detail).not.toContain("sk-secret-value-abcdef");
    expect(authFail.detail).toContain("[redacted]");

    const quotaFail = await testProviderEndpointConnection({
      baseUrl: "https://api.example.com/v1",
      api: "openai-completions",
      modelId: "gpt-4o"
    }, async () => new Response(JSON.stringify({
      error: { message: "You exceeded your current quota: insufficient_quota" }
    }), { status: 429 }));
    expect(quotaFail).toMatchObject({ ok: false, code: "quota_exceeded", httpStatus: 429 });

    const rateLimit = await testProviderEndpointConnection({
      baseUrl: "https://api.example.com/v1",
      api: "openai-completions",
      modelId: "gpt-4o"
    }, async () => new Response(JSON.stringify({
      error: { message: "Rate limit reached" }
    }), { status: 429, headers: { "retry-after": "15" } }));
    expect(rateLimit).toMatchObject({ ok: false, code: "rate_limited", httpStatus: 429, retryAfterMs: 15_000 });
  });

  it("distinguishes a declared request budget from a temporary provider limit", async () => {
    for (const [body, code] of [
      [{ type: "budget_exceeded" }, "quota_exceeded"],
      [{ error: { code: "insufficient_balance_error" } }, "quota_exceeded"],
      [{ error: { code: "rate_limit_exceeded", type: "budget_exceeded" } }, "rate_limited"],
      [{ type: "rate_limit_error", code: "budget_exceeded" }, "rate_limited"],
      [{ error: { message: "budget_exceeded" } }, "rate_limited"]
    ] as const) {
      const result = await testProviderEndpointConnection({
        baseUrl: "https://api.example.com/v1", api: "openai-responses", modelId: "model"
      }, async () => new Response(JSON.stringify(body), { status: 429, headers: { "retry-after": "16" } }));
      expect(result.code).toBe(code);
      expect(result.retryAfterMs).toBe(code === "rate_limited" ? 16_000 : undefined);
    }
  });

  it("supports custom provider logoutManaged retaining config, live testProviderConnection clearing holds, and TaskModelGroups OpenAI key pause projection", async () => {
    const root = mkdtempSync(join(tmpdir(), "joko-d2e5-"));
    const store = new OperationalStore(":memory:");
    try {
      const vault = await CredentialVault.open(join(root, "vault.key"));
      const credentials = new CredentialManager({ vault, storagePath: join(root, "credentials.json") });
      await credentials.initialize();
      const ticket = credentials.createUploadTicket();
      credentials.upload(ticket.credentialUploadTicketId, "sk-custom-openai-key-123456");
      await credentials.commitUpload({
        credentialUploadTicketId: ticket.credentialUploadTicketId,
        credentialReferenceId: "cred_custom_openai",
        displayName: "Custom OpenAI Key",
        kind: "api_key"
      });
      const providers = new ProviderCatalogManager({
        store,
        credentials,
        nativeBackendId: "pi"
      });
      providers.initialize();
      await providers.upsert({
        backendId: "codex",
        credentialOrigin: "https://api.openai.com",
        displayName: "Custom OpenAI",
        kind: "custom_endpoint",
        enabled: true,
        supportsLogin: false,
        supportsLogout: false,
        supportsRefresh: false,
        credentialBindings: { OPENAI_API_KEY: "cred_custom_openai" },
        provider: {
          id: "custom-openai",
          baseUrl: "https://api.openai.com/v1",
          api: "openai-responses",
          apiKeyEnv: "OPENAI_API_KEY",
          models: [{
            id: "gpt-5.4",
            name: "GPT-5.4",
            contextWindow: 272_000,
            maxTokens: 16_384,
            reasoning: true,
            input: ["text"]
          }, {
            id: "fixture-chat",
            name: "Fixture Chat",
            contextWindow: 128_000,
            maxTokens: 16_384,
            reasoning: false,
            input: ["text"]
          }]
        }
      });

      // Managed custom provider advertises supportsLogout while credentials are bound
      const beforeLogout = providers.get("codex", "custom-openai");
      expect(beforeLogout.supportsLogout).toBe(true);
      expect(beforeLogout.authenticationState).toBe("authenticated");

      // Record an independent OpenAI key credential hold and verify TaskModelGroups projects paused + pauseReason
      const credGen = credentials.find("cred_custom_openai")!.generation;
      const account = (model: string) => providers.openAiKeyAccount("codex", "custom-openai", model);
      const primary = account("gpt-5.4")!;
      const other = account("fixture-chat")!;
      expect(primary.generation).not.toBe(other.generation);
      expect(primary.holdGeneration).toBe(credGen);
      expect(other.holdGeneration).toBe(credGen);
      expect(account("absent")).toBeUndefined();
      recordProviderCredentialHold(store, "codex", "custom-openai", credGen, {
        code: "BILLING_ERROR",
        message: "insufficient_quota",
        phase: "dispatch",
        retryable: false,
        stateMayHaveChanged: false,
        recovery: "Check billing"
      });
      const directory = new ProviderGroupDirectory({
        ownerGeneration: () => "1",
        sources: () => [{
          key: "local:codex:custom-openai",
          kind: "local",
          nodeId: "local",
          displayName: "Local",
          backendId: "codex",
          nativeBackendId: "codex",
          providerId: "custom-openai",
          providerName: "Custom OpenAI",
          agentKind: "codex",
          available: true,
          remotelyEnabled: false,
          models: [{
            providerId: "custom-openai",
            modelId: "gpt-5.4",
            displayName: "GPT-5.4",
            api: "openai-responses",
            contextWindow: 272_000,
            maxOutputTokens: 16_384,
            supportsImages: false,
            thinkingLevels: [],
            cost: {}
          }],
          openAiAccount: account,
          assertCurrent: () => undefined
        }],
        quotas: new ProviderGroupQuotaReader({ readLocal: async () => undefined, readRemote: async () => undefined }),
        running: () => 0
      });
      const groups = new TaskModelGroups({
        store,
        ownerId: "owner-1",
        directory,
        ownerGeneration: () => "1",
        modelEnabled: () => true,
        now: () => Date.now()
      });
      const listedPaused = groups.list();
      const pausedSource = listedPaused.sources.find(item => item.source?.providerId === "custom-openai");
      expect(pausedSource).toMatchObject({ available: false, paused: true, pauseReason: "QUOTA_EXCEEDED" });

      const generated = () => new Response(JSON.stringify({
        status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "pong" }] }]
      }));
      const paused = () => groups.list().sources.find(item => item.source?.providerId === "custom-openai")?.paused;
      expect(await providers.testProviderConnection("codex", "custom-openai", "gpt-5.4",
        async () => new Response(JSON.stringify({ id: "resp_1" })))).toMatchObject({ ok: false, code: "invalid_probe_response" });
      expect(paused()).toBe(true);
      // A newer failure on the same credential wins over an older successful probe.
      const late = await providers.testProviderConnection("codex", "custom-openai", "gpt-5.4", async () => {
        recordProviderCredentialHold(store, "codex", "custom-openai", credGen, {
          code: "BILLING_ERROR", message: "insufficient_quota", phase: "dispatch",
          retryable: false, stateMayHaveChanged: false, recovery: "Check billing"
        }, Date.now() + 1);
        return generated();
      });
      expect(late).toMatchObject({ ok: false, code: "stale_probe" });
      expect(paused()).toBe(true);

      let live = true;
      await expect(providers.testProviderConnection("codex", "custom-openai", undefined, async () => {
        live = false;
        return generated();
      }, undefined, () => { if (!live) throw new Error("Connection retired"); })).rejects.toThrow("Connection retired");
      expect(paused()).toBe(true);

      // A hold from a previous build belongs to this same key even when a different model failed.
      recordProviderCredentialHold(store, "codex", "custom-openai", other.generation, {
        code: "BILLING_ERROR", message: "insufficient_quota", phase: "dispatch",
        retryable: false, stateMayHaveChanged: false, recovery: "Check billing"
      });
      expect(paused()).toBe(true);
      expect(account("gpt-5.4")?.holdGeneration).toBe(other.generation);
      // Passing live testProviderConnection clears the credential hold so the source becomes usable again
      const probed = await providers.testProviderConnection(
        "codex",
        "custom-openai",
        "gpt-5.4",
        async () => generated()
      );
      expect(probed).toMatchObject({ ok: true, code: "ok", httpStatus: 200, modelId: "gpt-5.4" });
      const listedActive = groups.list();
      const activeSource = listedActive.sources.find(item => item.source?.providerId === "custom-openai");
      expect(activeSource).toMatchObject({ available: true, paused: false, pauseReason: "" });

      const entry = providerGroupDefaultMember(directory.sources()[0]!);
      const pick = () => directory.read(entry, { modelId: "gpt-5.4", localAccounts: true, ownTask: true, agentKind: "codex" }, new AbortController().signal);
      const ready = await pick();
      expect(ready.available).toBe(true);
      const pressure = () => providers.testProviderConnection("codex", "custom-openai", "gpt-5.4",
        async () => new Response("temporary", { status: 529, headers: { "retry-after": "120" } }));
      expect(await pressure()).toMatchObject({ ok: false, code: "rate_limited", retryAfterMs: 120_000 });
      const until = account("gpt-5.4")?.retryAt;
      expect(until).toBeGreaterThan(Date.now());
      expect(account("fixture-chat")?.retryAt).toBe(until);
      expect(() => ready.assertCurrent()).toThrow("cooldown");
      expect(await pick()).toMatchObject({ available: false, reason: "quota", quota: { limited: true, resetAt: until } });
      expect(groups.list().sources.find(item => item.source?.providerId === "custom-openai")).toMatchObject({
        paused: true, pauseReason: "RATE_LIMITED", available: false
      });
      const racing = await providers.testProviderConnection("codex", "custom-openai", "gpt-5.4", async () => {
        await pressure();
        return generated();
      });
      expect(racing).toMatchObject({ ok: false, code: "stale_probe" });
      expect(paused()).toBe(true);
      await providers.testProviderConnection("codex", "custom-openai", "gpt-5.4", async () => generated());
      expect(paused()).toBe(false);
      expect((await pick()).available).toBe(true);

      for (const [status, code, reason] of [[401, "", "AUTH_INVALID"], [402, "", "QUOTA_EXCEEDED"],
        [429, "organization_usage_limit_exceeded", "QUOTA_EXCEEDED"], [429, "budget_exceeded", "QUOTA_EXCEEDED"],
        [429, "insufficient_balance_error", "QUOTA_EXCEEDED"], [429, "rate_limit_exceeded", "RATE_LIMITED"]] as const) {
        await providers.testProviderConnection("codex", "custom-openai", "gpt-5.4",
          async () => new Response(JSON.stringify({ error: { code, message: "private insufficient_quota" } }), { status }));
        expect(groups.list().sources.find(item => item.source?.providerId === "custom-openai")).toMatchObject({
          paused: true, pauseReason: reason, available: false
        });
        await providers.testProviderConnection("codex", "custom-openai", "gpt-5.4", async () => generated());
        expect(paused()).toBe(false);
      }

      let selected = "";
      const auto = await providers.testProviderConnection("codex", "custom-openai", undefined, async (_url, init) => {
        selected = JSON.parse(String(init?.body)).model;
        return generated();
      });
      expect(selected).toBe("fixture-chat");
      expect(auto).toMatchObject({ ok: true, modelId: "fixture-chat" });
      const rotated = await providers.testProviderConnection("codex", "custom-openai", "gpt-5.4", async () => {
        const next = await credentials.replaceSecret("cred_custom_openai", "sk-new-openai-key-123456");
        expect(next.generation).not.toBe(credGen);
        recordProviderCredentialHold(store, "codex", "custom-openai", next.generation, {
          code: "BILLING_ERROR", message: "insufficient_quota", phase: "dispatch",
          retryable: false, stateMayHaveChanged: false, recovery: "Check billing"
        });
        return generated();
      });
      expect(rotated).toMatchObject({ ok: false, code: "stale_probe" });
      expect(paused()).toBe(true);

      // logoutManaged clears credentialBindings while retaining endpoint and model configuration
      const afterLogout = await providers.logoutManaged("codex", "custom-openai");
      expect(afterLogout.authenticationState).toBe("signed_out");
      expect(afterLogout.credentialReferenceIds).toEqual([]);
      expect(afterLogout.supportsLogout).toBe(false);
      expect(afterLogout.provider.baseUrl).toBe("https://api.openai.com/v1");
      expect(afterLogout.provider.models.map(m => m.id)).toEqual(["gpt-5.4", "fixture-chat"]);
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
