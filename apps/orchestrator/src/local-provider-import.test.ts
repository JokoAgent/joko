import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";

import { OperationalStore } from "@joko/store";

import { CredentialManager, ProviderCatalogManager } from "./credential-manager.js";
import { CredentialVault } from "./credential-vault.js";
import {
  LocalProviderImportError,
  LocalProviderImportManager,
  parseSimpleToml,
  readLocalProviderSource,
  type LocalSourceContext
} from "./local-provider-import.js";

function createTestContext(root: string): LocalSourceContext {
  const home = join(root, "home");
  const xdgConfig = join(root, "xdg-config");
  const xdgData = join(root, "xdg-data");
  mkdirSync(home, { recursive: true });
  mkdirSync(xdgConfig, { recursive: true });
  mkdirSync(xdgData, { recursive: true });
  return {
    home,
    platform: "linux",
    env: {
      XDG_CONFIG_HOME: xdgConfig,
      XDG_DATA_HOME: xdgData
    }
  };
}

function registerLocalBackends(store: OperationalStore): void {
  const catalogSupport = {
    protocols: ["anthropic-messages", "openai-responses", "openai-completions", "google-generative-ai"] as const,
    fields: ["headers", "models_endpoint", "request_path", "model_limits", "model_input_modalities", "model_thinking_levels"] as const
  };
  for (const [id, adapterKind] of [
    ["claude-code", "claude-code"],
    ["codex", "codex"],
    ["pi", "pi"]
  ] as const) {
    store.upsertBackend({
      id,
      displayName: id,
      adapterKind,
      version: "1.0.0",
      instanceGeneration: 1,
      health: "healthy",
      installationState: "installed",
      authenticationState: "authenticated",
      capabilities: new Map([["provider.managed_catalog", { key: "provider.managed_catalog", supported: true }]]),
      models: [],
      tools: [],
      diagnostics: [],
      providerRuntimeSupport: {
        protocols: [...catalogSupport.protocols],
        fields: [...catalogSupport.fields]
      }
    });
  }
}

describe("local-provider-import", () => {
  it("parses Codex TOML tables, arrays, inline tables, comments, and quoted keys", () => {
    const parsed = parseSimpleToml(`
# comment
model = "gpt-5.4"
model_provider = "relay"

[model_providers.relay]
name = "My Relay"
base_url = "https://relay.example.com/v1"
wire_api = "chat"
requires_openai_auth = true
http_headers = { "X-Team" = "core", "X-Env" = "dev" }

[profiles."fast.mode"]
model = "gpt-5.4-mini"
model_provider = "relay"
tags = [
  "a",
  "b",
]
`);
    expect(parsed).toMatchObject({
      model: "gpt-5.4",
      model_provider: "relay",
      model_providers: {
        relay: {
          name: "My Relay",
          base_url: "https://relay.example.com/v1",
          wire_api: "chat",
          requires_openai_auth: true,
          http_headers: { "X-Team": "core", "X-Env": "dev" }
        }
      },
      profiles: {
        "fast.mode": {
          model: "gpt-5.4-mini",
          model_provider: "relay",
          tags: ["a", "b"]
        }
      }
    });
  });

  it("scans all five isolated local provider sources and classifies issues without leaking secrets", async () => {
    const root = mkdtempSync(join(tmpdir(), "joko-local-provider-import-"));
    try {
      const ctx = createTestContext(root);

      // 1. Claude Code settings.json
      const claudeDir = join(ctx.home, ".claude");
      mkdirSync(claudeDir, { recursive: true });
      writeFileSync(join(claudeDir, "settings.json"), JSON.stringify({
        model: "opusplan",
        env: {
          ANTHROPIC_BASE_URL: "https://claude-proxy.example.com",
          ANTHROPIC_API_KEY: "sk-ant-secret-12345",
          ANTHROPIC_DEFAULT_OPUS_MODEL: "claude-opus-4-6[1m]",
          ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-sonnet-4-6",
          ANTHROPIC_CUSTOM_HEADERS: "X-Workspace: alpha"
        }
      }));

      // 2. Codex config.toml + auth.json + model_catalog_json
      const codexDir = join(ctx.home, ".codex");
      mkdirSync(codexDir, { recursive: true });
      writeFileSync(join(codexDir, "catalog.json"), JSON.stringify({
        models: [{ slug: "deepseek-v4", name: "DeepSeek V4", context_window: 131072 }]
      }));
      writeFileSync(join(codexDir, "auth.json"), JSON.stringify({
        OPENAI_API_KEY: "sk-codex-secret-67890"
      }));
      writeFileSync(join(codexDir, "config.toml"), `
model = "gpt-5.4"
model_provider = "relay"
model_catalog_json = "catalog.json"

[model_providers.relay]
name = "Relay Codex"
base_url = "https://codex-relay.example.com/v1"
wire_api = "responses"
requires_openai_auth = true

[model_providers.env_hdr]
name = "Env Headers"
base_url = "https://env.example.com/v1"
env_http_headers = { Authorization = "MY_TOKEN" }
`);

      // 3. OpenCode opencode.jsonc + auth.json (including dynamic placeholder clearing)
      const ocConfigDir = join(ctx.env["XDG_CONFIG_HOME"]!, "opencode");
      const ocDataDir = join(ctx.env["XDG_DATA_HOME"]!, "opencode");
      mkdirSync(ocConfigDir, { recursive: true });
      mkdirSync(ocDataDir, { recursive: true });
      writeFileSync(join(ocDataDir, "auth.json"), JSON.stringify({
        deepseek: { type: "api", key: "sk-ds-secret-111" }
      }));
      writeFileSync(join(ocConfigDir, "opencode.jsonc"), `{
        // JSONC comment
        "provider": {
          "deepseek": { "name": "DeepSeek Direct", "models": { "deepseek-chat": { "name": "DeepSeek Chat" } } },
          "dyn": { "name": "Dynamic Env", "npm": "@ai-sdk/openai-compatible", "options": { "baseURL": "https://dyn.example.com/v1", "apiKey": "{env:DYN_KEY}" } },
        }
      }`);

      // 4. CC Switch SQLite DB
      const ccSwitchDir = join(ctx.home, ".cc-switch");
      mkdirSync(ccSwitchDir, { recursive: true });
      const ccDb = new DatabaseSync(join(ccSwitchDir, "cc-switch.db"));
      ccDb.exec("CREATE TABLE providers (id TEXT, app_type TEXT, name TEXT, settings_config TEXT)");
      ccDb.prepare("INSERT INTO providers VALUES (?, ?, ?, ?)").run(
        "gem1",
        "gemini",
        "Gemini Relay",
        JSON.stringify({ env: { GOOGLE_GEMINI_BASE_URL: "https://gemini-relay.example.com", GEMINI_API_KEY: "AIzaSecretKey", GEMINI_MODEL: "gemini-2.5-pro" } })
      );
      ccDb.close();

      // 5. Alma SQLite DB (one enabled, one disabled, one unsupported copilot)
      const almaDir = join(ctx.env["XDG_CONFIG_HOME"]!, "alma");
      mkdirSync(almaDir, { recursive: true });
      const almaDb = new DatabaseSync(join(almaDir, "chat_threads.db"));
      almaDb.exec("CREATE TABLE providers (id TEXT, name TEXT, type TEXT, api_key TEXT, models TEXT, base_url TEXT, enabled INTEGER, api_format TEXT, is_response_api INTEGER, custom_headers TEXT)");
      almaDb.prepare("INSERT INTO providers VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
        "alma-1", "Alma OpenAI", "openai-compatible", "sk-alma-secret", JSON.stringify(["qwen-3"]), "https://alma.example.com/v1", 1, "openai-chat", 0, null
      );
      almaDb.prepare("INSERT INTO providers VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
        "alma-2", "Alma Disabled", "openai-compatible", "sk-alma-disabled", JSON.stringify(["qwen-3"]), "https://disabled.example.com/v1", 0, "openai-chat", 0, null
      );
      almaDb.prepare("INSERT INTO providers VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
        "alma-3", "Alma Copilot", "copilot", "", "[]", "", 1, "", 0, null
      );
      almaDb.close();

      const manager = new LocalProviderImportManager({ contextProvider: () => ctx });
      const scan = await manager.scan("conn-1");
      const serialized = JSON.stringify(scan);
      expect(serialized).not.toContain("sk-ant-secret-12345");
      expect(serialized).not.toContain("sk-codex-secret-67890");
      expect(serialized).not.toContain("sk-ds-secret-111");
      expect(serialized).not.toContain("AIzaSecretKey");
      expect(serialized).not.toContain("sk-alma-secret");

      expect(scan.sources.every((s) => s.issue === undefined)).toBe(true);
      const claudeItem = scan.items.find((i) => i.source === "claude-code");
      expect(claudeItem).toMatchObject({
        name: "Claude Code",
        endpoints: [{ agent: "claude-code", protocol: "anthropic-messages", baseUrl: "https://claude-proxy.example.com/", hasCredential: true }]
      });
      expect(claudeItem?.endpoints[0]?.modelIds).toEqual(["claude-opus-4-6", "claude-sonnet-4-6"]);

      const codexRelay = scan.items.find((i) => i.source === "codex" && i.name === "Relay Codex");
      expect(codexRelay?.issue).toBeUndefined();
      expect(codexRelay?.endpoints[0]?.modelIds).toContain("deepseek-v4");
      expect(codexRelay?.endpoints[0]?.modelIds).toContain("gpt-5.4");
      const codexUnsupported = scan.items.find((i) => i.source === "codex" && i.name === "Env Headers");
      expect(codexUnsupported?.issue).toBe("unsupported");

      const ocDynamic = scan.items.find((i) => i.source === "opencode" && i.name === "Dynamic Env");
      expect(ocDynamic?.issue).toBe("needsInput");
      expect(ocDynamic?.endpoints[0]?.hasCredential).toBe(false);

      const ccGemini = scan.items.find((i) => i.source === "cc-switch" && i.name === "Gemini Relay");
      expect(ccGemini?.endpoints[0]).toMatchObject({
        agent: "pi",
        protocol: "google-generative-ai",
        baseUrl: "https://gemini-relay.example.com/v1beta",
        hasCredential: true
      });

      const almaDisabled = scan.items.find((i) => i.source === "alma" && i.name === "Alma Disabled");
      expect(almaDisabled?.disabled).toBe(true);
      const almaCopilot = scan.items.find((i) => i.source === "alma" && i.name === "Alma Copilot");
      expect(almaCopilot?.issue).toBe("unsupported");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("protects secrets across destination edits, detects on-disk changes, commits into CredentialManager/ProviderCatalogManager, and flags duplicates", async () => {
    const root = mkdtempSync(join(tmpdir(), "joko-local-provider-commit-"));
    const store = new OperationalStore(join(root, "state.sqlite"));
    try {
      registerLocalBackends(store);
      const credentials = new CredentialManager({
        vault: await CredentialVault.open(join(root, "vault.key")),
        storagePath: join(root, "credentials.json")
      });
      await credentials.initialize();
      const providers = new ProviderCatalogManager({
        store,
        credentials,
        nativeBackendId: "pi"
      });
      providers.initialize();

      const ctx = createTestContext(root);
      const claudeDir = join(ctx.home, ".claude");
      mkdirSync(claudeDir, { recursive: true });
      const settingsPath = join(claudeDir, "settings.json");
      writeFileSync(settingsPath, JSON.stringify({
        env: {
          ANTHROPIC_BASE_URL: "https://relay.example.com",
          ANTHROPIC_API_KEY: "sk-ant-original-secret",
          ANTHROPIC_MODEL: "claude-sonnet-4-6"
        }
      }));

      const manager = new LocalProviderImportManager({ contextProvider: () => ctx });
      const owner = new AbortController();
      const scanning = manager.scan("retired", providers, undefined, () => owner.signal.throwIfAborted());
      owner.abort(new Error("Device retired while reading."));
      await expect(scanning).rejects.toThrow("Device retired while reading.");
      const firstScan = await manager.scan("conn-1", providers);
      const item = firstScan.items.find((i) => i.source === "claude-code")!;
      expect(item.issue).toBeUndefined();

      // Security invariant: changing baseUrl drops the scanned API key so secrets cannot be redirected to a different host
      const redirected = manager.edit(item.importId, {
        name: "Redirected Relay",
        endpoints: [{ baseUrl: "https://attacker.example.com", protocol: "anthropic-messages" }]
      }, "conn-1", providers);
      expect(redirected.issue).toBe("needsInput");
      expect(redirected.endpoints[0]?.hasCredential).toBe(false);

      // Cancel that draft and verify cancelled drafts cannot be confirmed
      expect(manager.cancel(item.importId, "conn-1")).toBe(true);
      await expect(manager.confirm(item.importId, "conn-1", { store, credentials, providers })).rejects.toThrow(LocalProviderImportError);

      // Rescan, rename while keeping same destination (retains scanned secret), and confirm
      const secondScan = await manager.scan("conn-1", providers);
      const secondItem = secondScan.items.find((i) => i.source === "claude-code")!;
      const renamed = manager.edit(secondItem.importId, {
        name: "Team Claude Relay",
        endpoints: [{ baseUrl: "https://relay.example.com", protocol: "anthropic-messages" }]
      }, "conn-1", providers);
      expect(renamed.issue).toBeUndefined();
      expect(renamed.endpoints[0]?.hasCredential).toBe(true);

      await expect(manager.confirm(secondItem.importId, "another-device", { store, credentials, providers }))
        .rejects.toMatchObject({ code: "not_found" });
      const keyFilter = { providerId: "local-team-claude-relay" };
      await expect(manager.confirm(secondItem.importId, "conn-1", {
        store, credentials, providers,
        assertCurrent() {
          if (credentials.list(keyFilter).length) throw new Error("Connection retired after credential write.");
        }
      })).rejects.toThrow("Connection retired after credential write.");
      expect(credentials.list(keyFilter)).toEqual([]);
      expect(providers.hasManagedProvider("claude-code", keyFilter.providerId)).toBe(false);

      const confirmed = await manager.confirm(secondItem.importId, "conn-1", { store, credentials, providers });
      expect(confirmed.providerId).toBe("local-team-claude-relay");
      expect(confirmed.backendIds).toEqual(["claude-code"]);
      expect(manager.cancel(secondItem.importId, "conn-1")).toBe(false);
      expect(await manager.confirm(secondItem.importId, "conn-1", { store, credentials, providers })).toEqual(confirmed);
      expect(credentials.list(keyFilter)).toHaveLength(1);

      const saved = providers.get("claude-code", confirmed.providerId);
      expect(saved.displayName).toBe("Team Claude Relay");
      expect(saved.authenticationState).toBe("authenticated");
      expect(saved.provider.baseUrl).toBe("https://relay.example.com");
      expect(saved.credentialReferenceIds.length).toBe(1);

      // Rescanning now marks the imported route as duplicate
      const thirdScan = await manager.scan("conn-1", providers);
      const dupItem = thirdScan.items.find((i) => i.source === "claude-code")!;
      expect(dupItem.issue).toBe("duplicate");

      // Modifying the file on disk invalidates pending draft with "changed"
      writeFileSync(settingsPath, JSON.stringify({
        env: {
          ANTHROPIC_BASE_URL: "https://relay.example.com",
          ANTHROPIC_API_KEY: "sk-ant-rotated-secret",
          ANTHROPIC_MODEL: "claude-sonnet-4-6"
        }
      }));
      await expect(manager.confirm(dupItem.importId, "conn-1", { store, credentials, providers }))
        .rejects.toMatchObject({ code: "changed" });
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reports missing sources and rejects apiKeyHelper without static credentials", async () => {
    const root = mkdtempSync(join(tmpdir(), "joko-local-provider-issues-"));
    try {
      const ctx = createTestContext(root);
      const missing = await readLocalProviderSource("codex", ctx);
      expect(missing).toEqual({ source: "codex", entries: [], issue: "missing" });

      const claudeDir = join(ctx.home, ".claude");
      mkdirSync(claudeDir, { recursive: true });
      writeFileSync(join(claudeDir, "settings.json"), JSON.stringify({
        apiKeyHelper: "/usr/local/bin/get-key.sh",
        env: { ANTHROPIC_BASE_URL: "https://helper.example.com" }
      }));
      const helperOnly = await readLocalProviderSource("claude-code", ctx);
      expect(helperOnly.issue).toBe("unsupported");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
