import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { OperationalStore } from "@joko/store";
import { CredentialManager, ProviderCatalogManager } from "./credential-manager.js";
import { CredentialVault } from "./credential-vault.js";
import { recordProviderCredentialHold } from "./provider-rate-limit.js";
import { ProviderGroupDirectory } from "./provider-group-directory.js";
import { ProviderGroupQuotaReader } from "./provider-group-quota.js";
import { TaskModelGroups } from "./task-model-groups.js";
import { testProviderEndpointConnection } from "./provider-connection-test.js";

describe("testProviderEndpointConnection", () => {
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
          }]
        }
      });

      // Managed custom provider advertises supportsLogout while credentials are bound
      const beforeLogout = providers.get("codex", "custom-openai");
      expect(beforeLogout.supportsLogout).toBe(true);
      expect(beforeLogout.authenticationState).toBe("authenticated");

      // Record an independent OpenAI key credential hold and verify TaskModelGroups projects paused + pauseReason
      const credGen = credentials.find("cred_custom_openai")!.generation;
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
          openAiAccount: () => ({ kind: "key", generation: credGen }),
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

      // Passing live testProviderConnection clears the credential hold so the source becomes usable again
      const probed = await providers.testProviderConnection(
        "codex",
        "custom-openai",
        "gpt-5.4",
        async () => new Response(JSON.stringify({ id: "resp_1" }), { status: 200 })
      );
      expect(probed).toMatchObject({ ok: true, code: "ok", httpStatus: 200, modelId: "gpt-5.4" });
      const listedActive = groups.list();
      const activeSource = listedActive.sources.find(item => item.source?.providerId === "custom-openai");
      expect(activeSource).toMatchObject({ available: true, paused: false, pauseReason: "" });

      // logoutManaged clears credentialBindings while retaining endpoint and model configuration
      const afterLogout = await providers.logoutManaged("codex", "custom-openai");
      expect(afterLogout.authenticationState).toBe("signed_out");
      expect(afterLogout.credentialReferenceIds).toEqual([]);
      expect(afterLogout.supportsLogout).toBe(false);
      expect(afterLogout.provider.baseUrl).toBe("https://api.openai.com/v1");
      expect(afterLogout.provider.models.map(m => m.id)).toEqual(["gpt-5.4"]);
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
