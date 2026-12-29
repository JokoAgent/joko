// @vitest-environment jsdom

import { act } from "react";
import { create } from "@bufbuild/protobuf";
import { PluginEngineSettingsSchema, ProviderModelWithdrawalReviewSchema, SetupSettingsOverridesSchema, type ProviderModelWithdrawalReview } from "@joko/contracts";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AppController } from "../controller.js";
import { translate } from "../i18n.js";
import { modelPreferenceKey, providerPreferenceKey, readModelPickerOwnerPreferences, resetModelPickerPreferencesForTests, setProviderDisplayOrder } from "../model-picker-preferences.js";
import {
  emptySnapshot,
  type BackendView,
  type ManagedModelRuntimeView,
  type ModelView,
  type ProviderConfigurationView,
  type ProviderModelConfigurationView,
  type ProviderRuntimeView,
  type ProviderRuntimeConfigurationView
} from "../model.js";
import { ProviderSettings, providerSettingsEntries } from "./SettingsPage.js";
import { ProviderEditor } from "./ProviderEditor.js";

const roots: Root[] = [];

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  window.localStorage.clear();
  resetModelPickerPreferencesForTests();
});

afterEach(async () => {
  for (const root of roots.splice(0).reverse()) await act(async () => root.unmount());
  document.body.replaceChildren();
  window.history.replaceState(null, "", "#/");
  resetModelPickerPreferencesForTests();
  Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
});

describe("ProviderSettings model visibility", () => {
  it("writes the exact subscription Fast preference and hides unrelated routes and old hosts", async () => {
    const base = emptySnapshot(), providerId = "openai", backendId = "codex";
    const account = provider(providerId, "OpenAI", { kind: "subscription", runtimes: [runtimeConfiguration({ backendId, keyless: false })] });
    const snapshot = { ...base, providers: [providerRuntime(account, { backendId, authenticationState: "authenticated", ownerManaged: false })],
      settings: { ...base.settings, providers: [] } };
    const updateBackendSettings = vi.fn(async () => undefined);
    const controller = Object.assign(controllerFor(snapshot), { updateBackendSettings });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    const render = async (entries?: { backendId: string; providerId: string; allowFast?: boolean }[]) =>
      act(async () => root.render(<ProviderSettings controller={controller} snapshot={{ ...snapshot, settings: { ...snapshot.settings,
        setupOverrides: entries && create(SetupSettingsOverridesSchema, { providerFastPolicy: { entries } }) } }}
        runAction={(_key, action) => { void action(); }} t={(key, values) => translate("en", key, values)} />));
    const switches = () => container.querySelectorAll<HTMLButtonElement>('[role="switch"][aria-label^="Allow Fast Mode"]');
    await render([{ backendId, providerId }, { backendId: "other", providerId, allowFast: false }, { backendId, providerId: "other" }]);
    expect(switches(), container.textContent ?? "").toHaveLength(1);
    expect(switches()[0]?.getAttribute("aria-checked")).toBe("true");
    await act(async () => switches()[0]!.click());
    expect(updateBackendSettings).toHaveBeenCalledExactlyOnceWith(backendId, { providerFastPolicy: { providerId, allowFast: false } });
    await render([{ backendId, providerId, allowFast: false }]);
    expect(switches()[0]?.getAttribute("aria-checked")).toBe("false");
    await render();
    expect(switches()).toHaveLength(0);
  });

  it("preserves the Claude Messages declaration on rename and requires a new choice after a route edit", async () => {
    const backend: BackendView = { ...managedBackend(), providerRuntimeSupport: {
      protocols: ["anthropic"], fields: ["keyless", "requestPath", "deferredTools"]
    } };
    const runtime = runtimeConfiguration({ backendId: backend.id, compatibility: "anthropic", supportsDeferredTools: true,
      models: [configuredModel("chat", "Chat")] });
    const saveProvider = vi.fn<AppController["saveProvider"]>(async () => undefined);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(<ProviderEditor open provider={provider("custom", "Custom", { runtimes: [runtime] })}
      backends={[backend]} credentials={[]} providerIds={["custom"]} saveCredential={vi.fn()} saveProvider={saveProvider}
      t={(key, values) => translate("en", key, values)} onClose={() => {}} onSaved={() => {}} />));
    const toggle = required(document.body.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Custom endpoint supports deferred MCP tools"]'));
    const submit = required(document.body.querySelector<HTMLButtonElement>('.provider-editor button[type="submit"]'));
    const save = async (expected: boolean) => {
      expect(submit.disabled).toBe(false);
      await act(async () => submit.click());
      expect(saveProvider.mock.lastCall?.[0].runtimes[0]?.supportsDeferredTools).toBe(expected);
    };
    await setControlValue(required(document.body.querySelector<HTMLInputElement>(".provider-editor__fields > label input")), "Renamed");
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    await save(true);
    await setControlValue(required(document.body.querySelector<HTMLInputElement>('input[placeholder="/responses"]')), "/tenant/messages");
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    await save(false);
    await act(async () => toggle.click());
    await save(true);
    await setControlValue(required(document.body.querySelector<HTMLInputElement>('.provider-editor [role="tabpanel"] input[type="url"]')), runtime.endpoint + "/other");
    await save(false);
  });

  it.each([
    ["OpenRouter", "openrouter", "oauthBrowser"],
    ["GitHub Copilot", "github-copilot", "subscription"],
    ["Kimi Code (coding plan)", "kimi-coding", "subscription"],
    ["MiniMax (China)", "minimax-cn-plan", "deviceCode"],
    ["MiniMax (Global)", "minimax-plan", "deviceCode"],
    ["Nous Research (Hermes)", "nous-portal", "deviceCode"]
  ] as const)("offers the advertised Pi sign-in from the %s preset and keeps API keys separate", async (name, id, method) => {
    const base = emptySnapshot();
    const template = provider(id, "Native account", {
      kind: method === "subscription" ? "subscription" : "oauth", enabled: false,
      runtimes: [runtimeConfiguration({ backendId: "pi", keyless: false })]
    });
    const snapshot: ReturnType<typeof emptySnapshot> = {
      ...base, backends: [{ ...managedBackend(), id: "pi", providerRuntimeSupport: {
        protocols: ["anthropic", "openaiResponses", "openaiCompletions"], fields: ["authHeader", "modelsEndpoint"]
      } }],
      providers: [providerRuntime(template, { backendId: "pi", authenticationState: "signedOut", supportsLogin: true,
        loginMethods: method === "oauthBrowser" ? ["apiKey", "deviceCode", method] : [method] })],
      settings: { ...base.settings, providers: [template] }
    };
    const beginProviderLogin = vi.fn<AppController["beginProviderLogin"]>(async () => { throw new Error("offline"); });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(<ProviderSettings controller={{ ...controllerFor(snapshot), beginProviderLogin }}
      snapshot={snapshot} runAction={() => undefined} t={(key, values) => translate("en", key, values)} />));
    await act(async () => required(container.querySelector<HTMLButtonElement>(".provider-master__footer button")).click());
    await setControlValue(required(document.body.querySelector<HTMLInputElement>('.provider-add-wizard input')), name);
    const preset = required([...document.body.querySelectorAll<HTMLButtonElement>(".provider-add-wizard__catalog button")]
      .find(button => button.querySelector("strong")?.textContent === name));
    expect(preset.textContent).toContain("Sign in");
    await act(async () => preset.click());
    expect(beginProviderLogin).not.toHaveBeenCalled();
    const action = (label: string) => required([...document.body.querySelectorAll<HTMLButtonElement>(".provider-login button")]
      .find(button => button.textContent === label));
    await act(async () => action("Start sign-in").click());
    expect(beginProviderLogin).toHaveBeenCalledWith("pi", id, method);
    await act(async () => action("Use official API key").click());
    expect(document.body.querySelector(".provider-login")).toBeNull();
    expect(document.body.querySelector(".provider-editor")).not.toBeNull();
    expect(beginProviderLogin).toHaveBeenCalledTimes(1);
  });

  it("keeps the preset on API keys when a namesake backend or another method advertises login", async () => {
    const base = emptySnapshot();
    const template = provider("openrouter", "Native account", {
      kind: "oauth", enabled: false, runtimes: [runtimeConfiguration({ backendId: "pi", keyless: false })]
    });
    const snapshot: ReturnType<typeof emptySnapshot> = {
      ...base, backends: [{ ...managedBackend(), id: "pi", providerRuntimeSupport: { protocols: ["openaiCompletions"], fields: [] } }],
      providers: [
        providerRuntime(template, { backendId: "pi", authenticationState: "signedOut", supportsLogin: true, loginMethods: ["apiKey"] }),
        providerRuntime(template, { backendId: "other", authenticationState: "signedOut", supportsLogin: true })
      ],
      settings: { ...base.settings, providers: [template] }
    };
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(<ProviderSettings controller={controllerFor(snapshot)}
      snapshot={snapshot} runAction={() => undefined} t={(key, values) => translate("en", key, values)} />));
    await act(async () => required(container.querySelector<HTMLButtonElement>(".provider-master__footer button")).click());
    const preset = required([...document.body.querySelectorAll<HTMLButtonElement>(".provider-add-wizard__catalog button")]
      .find(button => button.querySelector("strong")?.textContent === "OpenRouter"));
    expect(preset.textContent).not.toContain("Sign in");
    await act(async () => preset.click());
    expect(document.body.querySelector(".provider-login")).toBeNull();
    expect(required(document.body.querySelector<HTMLInputElement>('.provider-editor [role="tabpanel"] input[type="url"]')).value)
      .toBe("https://openrouter.ai/api/v1");
  });

  it("opens presets from a clean search and saves a model discovered at the edited self-hosted endpoint", async () => {
    const base = emptySnapshot();
    const backends: BackendView[] = [
      { id: "claude-code", name: "Claude Code", version: "1", health: "healthy",
        capabilities: new Map([["provider.managed_catalog", { name: "provider.managed_catalog", supported: true, options: [] }]]),
        providerRuntimeSupport: { protocols: ["anthropic", "openaiResponses", "openaiCompletions"], fields: ["modelsEndpoint"] } },
      { id: "codex", name: "Codex", version: "1", health: "healthy",
        capabilities: new Map([["provider.managed_catalog", { name: "provider.managed_catalog", supported: true, options: [] }]]),
        providerRuntimeSupport: { protocols: ["openaiResponses", "openaiCompletions"], fields: ["modelsEndpoint", "modelInputModalities"] } }
    ];
    const snapshot = { ...base, backends };
    const saveProvider = vi.fn<AppController["saveProvider"]>(async () => undefined);
    const saveCredential = vi.fn<AppController["saveCredential"]>(async () => undefined);
    const previewProviderModels = vi.fn<NonNullable<AppController["previewProviderModels"]>>(async () => ({
      models: [configuredModel("discovered-model", "Discovered model")], detectedPresetIds: [], catalogUnavailable: false
    }));
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(<ProviderSettings controller={{ ...controllerFor(snapshot), saveProvider, saveCredential, previewProviderModels }}
      snapshot={snapshot} runAction={() => undefined} t={(key, values) => translate("en", key, values)} />));
    const searchFor = async (query: string) => {
      const search = required(document.body.querySelector<HTMLInputElement>('input[aria-label="Search providers…"]'));
      await setControlValue(search, query);
      return [...document.body.querySelectorAll<HTMLButtonElement>(".provider-add-wizard__catalog button")];
    };
    const open = required(container.querySelector<HTMLButtonElement>(".provider-master__footer button"));
    await act(async () => open.click());
    const opencode = (await searchFor("OpenCode Go")).find(button => button.textContent?.includes("OpenCode Go"));
    await act(async () => required(opencode).click());
    const endpoint = () => required(document.body.querySelector<HTMLInputElement>('.provider-editor [role="tabpanel"] input[type="url"]'));
    expect(endpoint().value).toBe("https://opencode.ai/zen/go");
    const codex = [...document.body.querySelectorAll<HTMLButtonElement>('.provider-editor [role="tab"]')].find(tab => tab.textContent === "Codex");
    await act(async () => required(codex).click());
    const configure = [...document.body.querySelectorAll<HTMLButtonElement>(".provider-editor button")].find(button => button.textContent === "Configure Codex");
    await act(async () => required(configure).click());
    expect(endpoint().value).toBe("https://opencode.ai/zen/go/v1");
    const back = () => required(document.body.querySelector<HTMLButtonElement>('.provider-editor-modal .modal__header button[aria-label="Back"]')).click();
    await act(async () => back());
    const token = (await searchFor("Token Rhythm")).find(button => button.textContent?.includes("Token Rhythm"));
    await act(async () => required(token).click());
    expect(endpoint().value).toBe("https://tokenrhythm.studio");
    await setControlValue(required(document.body.querySelector<HTMLInputElement>('.provider-editor input[type="password"]')), "test-discovery-key");
    await act(async () => required(document.body.querySelector<HTMLButtonElement>(".provider-model-preview > button")).click());
    expect(previewProviderModels).toHaveBeenCalledWith(expect.objectContaining({ backendId: "claude-code", compatibility: "anthropic",
      endpoint: "https://tokenrhythm.studio", modelsEndpoint: "https://tokenrhythm.studio/v1/models", models: [] }), "test-discovery-key", expect.any(AbortSignal));
    await act(async () => back());
    const google = (await searchFor("google-gemini-api"))[0];
    await act(async () => required(google).click());
    expect(required(document.body.querySelector('.provider-editor [role="tab"][aria-selected="true"]')).textContent).toContain("Claude Code");
    expect(endpoint().value).toBe("https://generativelanguage.googleapis.com/v1beta/openai");
    await act(async () => back());
    const sub2api = (await searchFor("Sub2API")).find(button => button.textContent?.includes("Sub2API"));
    await act(async () => required(sub2api).click());
    await setControlValue(endpoint(), "https://gateway.example.test/custom");
    await setControlValue(required(document.body.querySelector<HTMLInputElement>('.provider-editor input[type="password"]')), "test-provider-key");
    const catalog = required(document.body.querySelector<HTMLInputElement>('.provider-editor [role="tabpanel"] input[inputmode="url"]'));
    expect(catalog.value).toBe("");
    const list = required(document.body.querySelector<HTMLButtonElement>(".provider-model-preview > button"));
    await setControlValue(catalog, "https://other.example.test/custom/v1/models?scope=approved");
    expect(list.disabled).toBe(true);
    await setControlValue(catalog, "/custom/v1/models?scope=approved");
    expect(list.disabled).toBe(false);
    await act(async () => list.click());
    expect(previewProviderModels).toHaveBeenCalledWith(expect.objectContaining({
      backendId: "claude-code", compatibility: "openaiResponses", endpoint: "https://gateway.example.test/custom/v1",
      modelsEndpoint: "/custom/v1/models?scope=approved"
    }), "test-provider-key", expect.any(AbortSignal));
    expect(saveCredential).not.toHaveBeenCalled();
    const model = required(document.body.querySelector<HTMLInputElement>('.provider-model-preview__results input[type="checkbox"]'));
    await act(async () => model.click());
    const save = required(document.body.querySelector<HTMLButtonElement>('.provider-editor button[type="submit"]'));
    expect(save.disabled).toBe(false);
    await act(async () => save.click());
    expect(saveProvider).toHaveBeenCalledWith(expect.objectContaining({ id: "sub2api", runtimes: [expect.objectContaining({
      endpoint: "https://gateway.example.test/custom/v1", credentialOrigin: "https://gateway.example.test", catalogPresetId: "sub2api",
      models: [expect.objectContaining({ modelId: "discovered-model" })]
    })] }), expect.any(AbortSignal));
  });

  it("offers a long-lived CLI token only for the signed-in Backend that advertised it", async () => {
    const account = provider("shared", "Claude account", { kind: "subscription" });
    const runtime = providerRuntime(account, { backendId: "native-account", ownerManaged: false, authenticationState: "authenticated",
      supportsLogin: true, supportsLogout: true, loginMethods: ["oauthBrowser", "setupToken"] });
    const snapshot = { ...emptySnapshot(), providers: [runtime] };
    const beginProviderLogin = vi.fn(async () => ({ id: "original-flow", state: "pending", method: "setupToken", providerId: account.id }));
    const controller = Object.assign(controllerFor(snapshot), { beginProviderLogin, cancelProviderLogin: vi.fn(async () => undefined) });
    const container = document.body.appendChild(document.createElement("div")), root = createRoot(container);
    roots.push(root);
    const render = async (item: ProviderRuntimeView) => act(async () => root.render(<ProviderSettings
      controller={controller} snapshot={{ ...snapshot, providers: [item] }} runAction={() => undefined} t={key => key} />));
    const action = () => [...container.querySelectorAll<HTMLButtonElement>(".provider-detail__actions button")]
      .find(button => button.textContent === "providerLogin.setupTokenMethod");
    await render({ ...runtime, loginMethods: ["oauthBrowser"] });
    expect(action()).toBeUndefined();
    await render(runtime);
    await act(async () => required(action() ?? null).click());
    expect(document.body.textContent).toContain("providerLogin.setupTokenExplanation");
    expect(beginProviderLogin).not.toHaveBeenCalled();
    const button = [...document.body.querySelectorAll<HTMLButtonElement>(".provider-login button")]
      .find(item => item.textContent === "providerLogin.start");
    await act(async () => required(button ?? null).click());
    expect(beginProviderLogin).toHaveBeenCalledExactlyOnceWith("native-account", account.id, "setupToken");
  });

  it("keeps authenticated backend-native Provider entries separate when Provider IDs overlap", () => {
    const base = emptySnapshot();
    const configuration = provider("shared", "Shared account", { enabled: false, runtimes: [runtimeConfiguration({ keyless: false })] });
    const catalog = providerSettingsEntries({
      ...base,
      providers: [
        providerRuntime(configuration, { backendId: "backend-a", ownerManaged: false, authenticationState: "authenticated", supportsLogin: true, loginMethods: ["oauthBrowser"] }),
        providerRuntime(configuration, { backendId: "backend-b", ownerManaged: false, authenticationState: "authenticated", supportsLogin: true, loginMethods: ["apiKey"] })
      ]
    });

    expect(catalog.configured).toHaveLength(2);
    expect(catalog.configured.map((entry) => entry.runtime?.backendId)).toEqual(["backend-a", "backend-b"]);
    expect(catalog.configured[0]?.id).not.toBe(catalog.configured[1]?.id);
    expect(catalog.available).toEqual([]);
    expect(catalog.detected).toEqual([]);
  });

  it("projects one configured Provider entry across related managed runtimes", () => {
    const base = emptySnapshot();
    const configuration = provider("shared", "Shared account", { runtimes: ["backend-a", "backend-b"].map((backendId) => runtimeConfiguration({ backendId, models: [configuredModel("model", "Model")] })) });
    const catalog = providerSettingsEntries({
      ...base,
      providers: [
        providerRuntime(configuration, { backendId: "backend-a", authenticationState: "authenticated" }),
        providerRuntime(configuration, { backendId: "backend-b", authenticationState: "authenticated" })
      ],
      settings: { ...base.settings, providers: [configuration] }
    });

    expect(catalog.configured).toHaveLength(1);
    expect(catalog.configured[0]?.runtime?.backendId).toBe("backend-a");
  });

  it("does not offer an installed signed-out backend-native Provider without an in-app login method", () => {
    const base = emptySnapshot();
    const configuration = provider("external-account", "External account", { enabled: false, runtimes: [runtimeConfiguration({ keyless: false })] });
    const catalog = providerSettingsEntries({
      ...base,
      backends: [{
        id: "backend-external-auth",
        name: "External CLI",
        version: "1",
        health: "healthy",
        installationState: "installed",
        authenticationState: "signedOut",
        capabilities: new Map()
      }],
      providers: [providerRuntime(configuration, {
        backendId: "backend-external-auth",
        ownerManaged: false,
        authenticationState: "signedOut",
        supportsLogin: false,
        loginMethods: []
      })]
    });

    expect(catalog.configured).toEqual([]);
    expect(catalog.detected).toEqual([]);
    expect(catalog.available).toEqual([]);
  });

  it("keeps installed owner-managed login catalogs out of detected providers", () => {
    const base = emptySnapshot();
    const configuration = provider("managed-template", "Managed template", {
      kind: "subscription",
      enabled: false,
      runtimes: [runtimeConfiguration({ keyless: false })]
    });
    const catalog = providerSettingsEntries({
      ...base,
      backends: [{
        id: "backend-managed",
        name: "Managed runtime",
        version: "1",
        health: "healthy",
        installationState: "installed",
        authenticationState: "signedOut",
        capabilities: new Map()
      }],
      providers: [providerRuntime(configuration, {
        backendId: "backend-managed",
        ownerManaged: true,
        authenticationState: "signedOut",
        supportsLogin: true,
        loginMethods: ["subscription"]
      })],
      settings: { ...base.settings, providers: [configuration] }
    });

    expect(catalog.configured).toEqual([]);
    expect(catalog.available).toHaveLength(1);
    expect(catalog.detected).toEqual([]);
  });

  it("retires detected local CLI suggestion rows from the left rail while keeping CLI setup in + Add Provider and hiding accountless localKeyless ACP harnesses", async () => {
    const base = emptySnapshot();
    const cliConfig = provider("codex-cli", "Codex CLI", { kind: "subscription", enabled: false, runtimes: [runtimeConfiguration({ keyless: false })] });
    const pureHarnessConfig = provider("plugin-acp-pure", "Pure ACP Harness", { kind: "localKeyless", runtimes: [runtimeConfiguration({ keyless: true })] });
    const accountEngineConfig = provider("plugin-acp-gemini", "Google Gemini Engine", { kind: "localKeyless", runtimes: [runtimeConfiguration({ keyless: true })] });
    const snapshot = {
      ...base,
      backends: [
        { id: "codex", name: "Codex", version: "1", health: "healthy" as const, installationState: "installed" as const, authenticationState: "signedOut" as const, capabilities: new Map() },
        { id: "plugin-acp-pure", name: "Pure ACP Harness", version: "1", health: "healthy" as const, installationState: "installed" as const, authenticationState: "notRequired" as const, capabilities: new Map() },
        { id: "plugin-acp-gemini", name: "Google Gemini Engine", version: "1", health: "healthy" as const, installationState: "installed" as const, authenticationState: "notRequired" as const,
          capabilities: new Map([["provider.engine_accounts", { name: "provider.engine_accounts", supported: true, options: [] }]]) }
      ],
      providers: [
        providerRuntime(cliConfig, { backendId: "codex", ownerManaged: false, authenticationState: "signedOut", supportsLogin: true, loginMethods: ["subscription"] }),
        providerRuntime(pureHarnessConfig, { backendId: "plugin-acp-pure", ownerManaged: false, authenticationState: "notRequired", supportsLogin: false, loginMethods: [] }),
        providerRuntime(accountEngineConfig, { backendId: "plugin-acp-gemini", ownerManaged: false, authenticationState: "notRequired", supportsLogin: false, loginMethods: [], capabilities: new Set(["provider.engine_accounts"]) })
      ]
    };
    const catalog = providerSettingsEntries(snapshot);
    expect(catalog.detected).toEqual([]);
    expect(catalog.configured.map((entry) => entry.provider.name)).toEqual(["Google Gemini Engine"]);
    expect(catalog.available.map((entry) => entry.provider.name)).toEqual(["Codex CLI"]);
    const editable = (editToken: string) => providerSettingsEntries({ ...snapshot,
      settings: { ...snapshot.settings, backendSettings: [{ backendId: "plugin-acp-pure", enabled: true, permissionMode: "ask", planMode: false,
        pluginEngine: create(PluginEngineSettingsSchema, { editToken, preferences: { hidden: true } }) }] } });
    expect(editable("").configured.map(item => item.provider.name)).toEqual(["Google Gemini Engine"]);
    expect(editable("approved").configured.map(item => item.provider.name)).toEqual(["Pure ACP Harness", "Google Gemini Engine"]);
    expect(editable("approved").available.map(item => item.provider.name)).toEqual(["Codex CLI"]);

    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(<ProviderSettings
      controller={controllerFor(snapshot)}
      snapshot={snapshot}
      runAction={() => undefined}
      t={(key, values) => translate("en", key, values)}
    />));
    const railText = container.querySelector(".provider-master")?.textContent ?? "";
    expect(railText).toContain("Google Gemini Engine");
    expect(railText).not.toContain("Pure ACP Harness");
    expect(railText).not.toContain("Codex CLI");
    await act(async () => required(container.querySelector<HTMLButtonElement>(".provider-master__footer button")).click());
    expect(document.body.querySelector(".provider-add-wizard")?.textContent).toContain("Codex CLI");
    expect(document.body.querySelector(".provider-add-wizard")?.textContent).not.toContain("Pure ACP Harness");
  });

  it("keeps signed-out managed catalog models in the add flow instead of treating their catalog as configuration", () => {
    const base = emptySnapshot();
    const configuration = provider("managed-template", "Managed template", {
      kind: "subscription",
      enabled: false,
      runtimes: [runtimeConfiguration({ keyless: false, models: [configuredModel("catalog-model", "Catalog model")] })]
    });
    const catalog = providerSettingsEntries({
      ...base,
      providers: [providerRuntime(configuration, {
        ownerManaged: true,
        authenticationState: "signedOut",
        supportsLogin: true,
        loginMethods: ["subscription"]
      })],
      settings: { ...base.settings, providers: [configuration] }
    });

    expect(catalog.configured).toEqual([]);
    expect(catalog.available).toHaveLength(1);
    expect(catalog.detected).toEqual([]);
  });

  it("separates owner-managed and backend-native entries with the same Provider ID while retaining each complete management catalog", async () => {
    const base = emptySnapshot();
    const managedConfiguration = provider("shared", "Managed account", {
      runtimes: [runtimeConfiguration({ backendId: "backend-managed", models: [configuredModel("catalog-entry", "Catalog entry")] })]
    });
    const nativeConfiguration = provider("shared", "Native account", { enabled: false, runtimes: [runtimeConfiguration({ keyless: false })] });
    const snapshot = {
      ...base,
      backends: [
        { id: "backend-managed", name: "Managed runtime", version: "1", health: "healthy" as const, capabilities: new Map() },
        { id: "backend-native", name: "Native runtime", version: "1", health: "healthy" as const, capabilities: new Map() }
      ],
      providers: [
        providerRuntime(managedConfiguration, { backendId: "backend-managed", ownerManaged: true, authenticationState: "authenticated" }),
        providerRuntime(nativeConfiguration, { backendId: "backend-native", ownerManaged: false, authenticationState: "authenticated" })
      ],
      models: [
        { ...catalogModel("shared", "catalog-entry", "Unavailable catalog entry"), backendId: "backend-managed", available: false },
        { ...catalogModel("shared", "native-one", "Native one"), backendId: "backend-native" },
        { ...catalogModel("shared", "native-two", "Native two"), backendId: "backend-native" },
        { ...catalogModel("shared", "native-unavailable", "Unavailable native entry"), backendId: "backend-native", available: false }
      ],
      settings: { ...base.settings, providers: [managedConfiguration] }
    };
    const catalog = providerSettingsEntries(snapshot);

    expect(catalog.configured).toHaveLength(2);
    expect(catalog.configured.map((entry) => entry.runtime?.ownerManaged)).toEqual([true, false]);

    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(<ProviderSettings
      controller={controllerFor(snapshot)}
      snapshot={snapshot}
      runAction={() => undefined}
      t={(key, values) => translate("en", key, values)}
    />));

    const rows = [...container.querySelectorAll<HTMLElement>(".provider-master-row")];
    const managedRow = required(rows.find((row) => row.querySelector("strong")?.textContent === "Managed account"));
    const nativeRow = required(rows.find((row) => row.querySelector("strong")?.textContent === "Native account"));
    expect(managedRow.querySelector("small")?.textContent).toBe("1 model");
    expect(nativeRow.querySelector("small")?.textContent).toBe("3 models");
  });

  it.each(["apiKey", "oauth", "subscription"] as const)("returns an enabled but empty %s template to Add provider after sign-out", async kind => {
    const base = emptySnapshot();
    const template = provider("builtin", "Built-in account", {
      kind, enabled: true, runtimes: [runtimeConfiguration({ keyless: false, endpoint: "" })]
    });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    const render = async (authenticationState: ProviderRuntimeView["authenticationState"]) => {
      const snapshot = { ...base, settings: { ...base.settings, providers: [template] },
        providers: [providerRuntime(template, { authenticationState, supportsLogin: true, supportsLogout: true, endpoint: "" })] };
      await act(async () => root.render(<ProviderSettings controller={controllerFor(snapshot)} snapshot={snapshot}
        runAction={() => undefined} t={(key, values) => translate("en", key, values)} />));
    };
    await render("authenticated");
    expect(providerNames(container)).toEqual([template.name]);
    await render("signedOut");
    expect(providerNames(container)).toEqual([]);
    expect(container.querySelector(".provider-detail")?.textContent).not.toContain(template.name);
    await act(async () => required(container.querySelector<HTMLButtonElement>(".provider-master__footer button")).click());
    const choices = [...document.body.querySelectorAll<HTMLButtonElement>(".provider-add-wizard__catalog button")]
      .filter(button => button.querySelector("strong")?.textContent === template.name);
    expect(choices).toHaveLength(1);
    await act(async () => choices[0]!.click());
    expect(document.body.querySelector(".provider-login-modal")?.textContent).toContain("Add Built-in account");
    expect(required(document.body.querySelector<HTMLButtonElement>(".provider-login .button--primary")).disabled).toBe(false);
  });

  it("keeps existing configurations, actionable states and independent image-key setup available in the rail", () => {
    const base = emptySnapshot();
    const account = provider("builtin", "Built-in account", { kind: "apiKey", runtimes: [runtimeConfiguration({ keyless: false })] });
    const visible = (configuration: ProviderConfigurationView, overrides: Partial<ProviderRuntimeView> = {}) =>
      providerSettingsEntries({ ...base, settings: { ...base.settings, providers: [configuration] },
        providers: [providerRuntime(configuration, { authenticationState: "signedOut", supportsLogin: true,
          supportsLogout: true, loginMethods: ["apiKey"], ...overrides })] }).configured.length;
    for (const authenticationState of ["pending", "refreshing", "authenticated", "expired", "error"] as const) {
      expect(visible(account, { authenticationState })).toBe(1);
    }
    expect(visible({ ...account, kind: "customEndpoint" })).toBe(1);
    expect(visible({ ...account, kind: "localKeyless", runtimes: [runtimeConfiguration()] })).toBe(1);
    expect(visible({ ...account, runtimes: [runtimeConfiguration({ keyless: false, models: [configuredModel("mine", "Mine")] })] })).toBe(1);
    expect(visible({ ...account, runtimes: [runtimeConfiguration({ keyless: false, credentialId: "bound" })] })).toBe(1);
    expect(visible({ ...account, runtimes: [runtimeConfiguration({ keyless: false, environmentName: "PROVIDER_API_KEY" })] })).toBe(1);
    for (const supportsLogin of [false, true]) {
      const image = providerRuntime(account, { ownerManaged: false, authenticationState: "signedOut",
        supportsLogin, loginMethods: supportsLogin ? ["apiKey"] : [], credentialSurfaces: [{
          id: "image-generation", capability: "imageGeneration", kind: "apiKey", configured: false,
          models: [{ modelId: "image", name: "Image" }]
        }] });
      expect(providerSettingsEntries({ ...base, providers: [image] }).configured.map(entry => entry.runtime)).toEqual([image]);
    }
  });

  it("keeps unconfigured login templates out of the rail and offers only supported templates in the add wizard", async () => {
    const base = emptySnapshot();
    const configured = provider("configured", "Configured");
    const signInTemplate = provider("sign-in-template", "Sign-in Template", {
      kind: "subscription",
      enabled: false,
      runtimes: [runtimeConfiguration({ keyless: false })]
    });
    const unsupportedTemplate = provider("unsupported-template", "Unsupported Template", {
      kind: "apiKey",
      enabled: false,
      runtimes: [runtimeConfiguration({ keyless: false })]
    });
    const snapshot = {
      ...base,
      providers: [
        providerRuntime(signInTemplate, { authenticationState: "signedOut", supportsLogin: true }),
        providerRuntime(unsupportedTemplate, { authenticationState: "signedOut", supportsLogin: false })
      ],
      settings: { ...base.settings, providers: [configured, signInTemplate, unsupportedTemplate] }
    };
    const controller = controllerFor(snapshot);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(<ProviderSettings
      controller={controller}
      snapshot={snapshot}
      runAction={() => undefined}
      t={(key, values) => translate("en", key, values)}
    />));

    expect(providerNames(container)).toEqual(["Configured"]);

    const addProvider = required(container.querySelector<HTMLButtonElement>(".provider-master__footer button"));
    await act(async () => addProvider.click());
    const catalogNames = [...container.querySelectorAll<HTMLElement>(".provider-add-wizard__catalog strong")]
      .map((name) => name.textContent);
    expect(catalogNames).toContain("Sign-in Template");
    expect(catalogNames).not.toContain("Unsupported Template");
    expect(document.body.querySelector('.provider-add-wizard-modal .modal__header button[aria-label="Back"]')).not.toBeNull();
    expect(document.body.querySelector(".modal__header .provider-wizard-progress")).not.toBeNull();
    expect([...document.body.querySelectorAll<HTMLButtonElement>(".provider-add-wizard .provider-flow-footer button")]
      .some((button) => button.textContent === "Cancel")).toBe(false);
  });

  it("opens the existing editor from an editable provider row double-click only", async () => {
    const base = emptySnapshot();
    const fixed = provider("fixed", "Fixed provider", { runtimes: [runtimeConfiguration()] });
    const editable = provider("editable", "Editable provider", {
      runtimes: [runtimeConfiguration({ models: [configuredModel("editable-model", "Editable model")] })]
    });
    const snapshot = {
      ...base,
      settings: { ...base.settings, providers: [fixed, editable] }
    };
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(<ProviderSettings
      controller={controllerFor(snapshot)}
      snapshot={snapshot}
      runAction={() => undefined}
      t={(key, values) => translate("en", key, values)}
    />));

    const rows = [...container.querySelectorAll<HTMLButtonElement>(".provider-master-row")];
    const fixedRow = required(rows.find((row) => row.textContent?.includes("Fixed provider")));
    const editableRow = required(rows.find((row) => row.textContent?.includes("Editable provider")));

    await act(async () => fixedRow.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, detail: 2 })));
    expect(document.body.querySelector(".provider-editor")).toBeNull();

    await act(async () => editableRow.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, detail: 2 })));
    expect(document.body.querySelector(".provider-editor")).not.toBeNull();
    expect(document.body.querySelector<HTMLInputElement>('.provider-editor input[required]')?.value).toBe("Editable provider");
  });

  it.each(["provider", "credential"] as const)("retires an open %s editor on service restart and preserves it across ordinary revisions", async kind => {
    const base = emptySnapshot();
    const editable = provider("editable", "Editable provider", {
      runtimes: [runtimeConfiguration({ models: [configuredModel("editable-model", "Editable model")] })]
    });
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    roots.push(root);
    const saveProvider = vi.fn(async () => undefined);
    const saveCredential = vi.fn(async () => undefined);
    const show = async (generation: bigint, revision: bigint) => {
      const snapshot = { ...base, generation, revision, settings: { ...base.settings, providers: [editable] } };
      await act(async () => root.render(<ProviderSettings controller={{ ...controllerFor(snapshot), saveProvider, saveCredential }}
        snapshot={snapshot} initialView={kind === "credential" ? "credentials" : undefined}
        runAction={(_key, action) => { void action(); }} t={(key, values) => translate("en", key, values)} />));
    };
    const editor = () => document.body.querySelector(kind === "credential" ? ".credential-editor-modal" : ".provider-editor");
    await show(1n, 1n);
    if (kind === "credential") await act(async () => required(container.querySelector<HTMLButtonElement>(".provider-vault-header button")).click());
    else {
      const row = required([...container.querySelectorAll<HTMLButtonElement>(".provider-master-row")].find(button => button.textContent?.includes("Editable provider")));
      await act(async () => row.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, detail: 2 })));
    }
    const original = required(editor());
    await show(1n, 2n);
    expect(editor()).toBe(original);
    await show(2n, 1n);
    expect(editor()).toBeNull();
    expect(saveProvider).not.toHaveBeenCalled();
    expect(saveCredential).not.toHaveBeenCalled();
  });

  it("keeps an absent local runtime out of the configured rail and offers it only from the add flow", async () => {
    const base = emptySnapshot();
    const absentRuntime: ManagedModelRuntimeView = {
      id: "local-runtime",
      name: "Local runtime",
      state: "absent",
      source: "none",
      capabilities: {
        canInstall: true,
        canCancelInstall: false,
        canStart: false,
        canListModels: false,
        canPullModels: false,
        canDeleteModels: false,
        canPausePulls: false,
        canResumePulls: false,
        canCancelPulls: false,
        supportsCustomModels: false,
        supportsCuratedCatalog: false,
        supportsModelPreflight: false
      },
      installPreflight: { allowed: true, memory: "unknown", disk: "unknown", requiredDiskBytes: 0 },
      installedModels: [],
      catalog: [],
      transfers: [],
      revision: 0n
    };
    const snapshot = { ...base, managedModelRuntimes: [absentRuntime] };
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(<ProviderSettings
      controller={controllerFor(snapshot)}
      snapshot={snapshot}
      runAction={() => undefined}
      t={(key, values) => translate("en", key, values)}
    />));

    expect(container.querySelector(".provider-master")?.textContent).not.toContain("Local runtime");
    await act(async () => required(container.querySelector<HTMLButtonElement>(".provider-master__footer button")).click());
    expect(container.querySelector(".provider-add-wizard__catalog")?.textContent).toContain("Local runtime");
  });

  it("returns from local runtime onboarding through the footer Back action", async () => {
    const base = emptySnapshot();
    const absentRuntime: ManagedModelRuntimeView = {
      id: "local-runtime",
      name: "Local runtime",
      state: "absent",
      source: "none",
      capabilities: {
        canInstall: true,
        canCancelInstall: false,
        canStart: false,
        canListModels: false,
        canPullModels: false,
        canDeleteModels: false,
        canPausePulls: false,
        canResumePulls: false,
        canCancelPulls: false,
        supportsCustomModels: false,
        supportsCuratedCatalog: false,
        supportsModelPreflight: false
      },
      installPreflight: { allowed: true, memory: "unknown", disk: "unknown", requiredDiskBytes: 0 },
      installedModels: [],
      catalog: [],
      transfers: [],
      revision: 0n
    };
    const snapshot = { ...base, managedModelRuntimes: [absentRuntime] };
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(<ProviderSettings
      controller={controllerFor(snapshot)}
      snapshot={snapshot}
      runAction={() => undefined}
      t={(key, values) => translate("en", key, values)}
    />));

    await act(async () => required(container.querySelector<HTMLButtonElement>(".provider-master__footer button")).click());
    const runtimeChoice = [...document.body.querySelectorAll<HTMLButtonElement>(".provider-add-wizard__catalog button")]
      .find((button) => button.textContent?.includes("Local runtime"));
    await act(async () => required(runtimeChoice ?? null).click());

    expect(document.body.querySelector('.provider-runtime-modal .modal__header button[aria-label="Back"]')).not.toBeNull();
    expect(document.body.querySelector(".provider-runtime-modal .modal__header")?.textContent).toContain("Add Local runtime");
    expect(document.body.querySelector(".provider-runtime-onboarding .provider-flow-header-back")).toBeNull();
    const back = required(document.body.querySelector<HTMLButtonElement>(".provider-runtime-modal .modal__header .provider-flow-header-back"));
    await act(async () => back.click());

    expect(document.body.querySelector(".provider-runtime-onboarding")).toBeNull();
    expect(document.body.querySelector(".provider-add-wizard")?.textContent).toContain("Local runtime");
  });

  it("adds an empty repository Provider explicitly and reuses its runtime in configured details without starting", async () => {
    const base = emptySnapshot();
    const runtime = managedRepositoryRuntime();
    const initial = { ...base, managedModelRuntimes: [runtime] };
    const configuration = provider("repository-provider", "Local repository provider", { kind: "localKeyless", runtimes: [runtimeConfiguration()] });
    const configuredRuntime = { ...runtime, providerRoutes: [{ backendId: "backend-provider-catalog", providerId: configuration.id }] };
    const configured = { ...base, providers: [providerRuntime(configuration, { authenticationState: "notRequired" })], settings: { ...base.settings, providers: [configuration] }, managedModelRuntimes: [configuredRuntime] };
    const ensure = vi.fn(async () => configuredRuntime);
    const start = vi.fn();
    const install = vi.fn();
    let finishRefresh!: () => void;
    const refresh = vi.fn(async () => {
      root.render(view(configured));
      await new Promise<void>(resolve => { finishRefresh = resolve; });
    });
    const controller = { ...controllerFor(initial), ensureManagedModelRuntimeProvider: ensure, refresh, refreshManagedModelRuntimes: vi.fn(async () => [configuredRuntime]), startManagedModelRuntime: start, installManagedModelRuntime: install } as unknown as AppController;
    const container = document.createElement("div"); document.body.append(container);
    const root = createRoot(container); roots.push(root);
    const view = (snapshot: typeof initial) => <ProviderSettings controller={{ ...controller, state: { ...controller.state, snapshot } }} snapshot={snapshot} runAction={(_key, action) => { void action(); }} t={(key, values) => translate("en", key, values)} />;
    await act(async () => root.render(view(initial)));
    expect(container.querySelector(".provider-master")?.textContent).not.toContain(runtime.name);
    await act(async () => required(container.querySelector<HTMLButtonElement>(".provider-master__footer button")).click());
    await act(async () => required([...document.body.querySelectorAll<HTMLButtonElement>(".provider-add-wizard__catalog button")].find((button) => button.textContent?.includes(runtime.name))).click());
    expect(refresh).toHaveBeenCalledOnce();
    expect(document.body.querySelector('.provider-add-wizard [role="status"]')).not.toBeNull();
    await act(async () => finishRefresh());
    expect(ensure).toHaveBeenCalledOnce();
    expect(ensure).toHaveBeenCalledWith(runtime.id);
    expect(container.querySelector(".provider-detail")?.textContent).toContain("Local repository provider");
    expect(container.querySelector(".provider-detail .managed-model-runtime-card")?.textContent).toContain(runtime.name);
    expect(container.querySelector('[aria-label="Delete Local repository provider"]')).not.toBeNull();
    expect(start).not.toHaveBeenCalled(); expect(install).not.toHaveBeenCalled();
    await act(async () => required(container.querySelector<HTMLButtonElement>(".provider-master__footer button")).click());
    await act(async () => required([...document.body.querySelectorAll<HTMLButtonElement>(".provider-add-wizard__catalog button")].find((button) => button.textContent?.includes(runtime.name))).click());
    expect(ensure).toHaveBeenCalledOnce();
    expect(document.body.querySelector(".provider-runtime-modal")).toBeNull();
  });

  it.each(["failure", "closed", "owner changed"] as const)("keeps explicit repository Add visible on failure and retires late navigation when %s", async (kind) => {
    const runtime = managedRepositoryRuntime();
    const snapshot = { ...emptySnapshot(), managedModelRuntimes: [runtime] };
    let finish!: () => void;
    let failed = false;
    const ensure = vi.fn(async () => { await new Promise<void>((resolve) => { finish = resolve; }); if (kind === "failure" && !failed) { failed = true; throw new Error("Add failed"); } return { ...runtime, providerRoutes: [{ backendId: "route-a", providerId: "new-provider" }] }; });
    const refresh = vi.fn(async () => undefined);
    const controller = { ...controllerFor(snapshot), ensureManagedModelRuntimeProvider: ensure, refresh } as unknown as AppController;
    const container = document.createElement("div"); document.body.append(container); const root = createRoot(container); roots.push(root);
    const view = (current: AppController) => <ProviderSettings controller={current} snapshot={snapshot} runAction={(_key, action) => { void action(); }} t={(key, values) => translate("en", key, values)} />;
    await act(async () => root.render(view(controller)));
    await act(async () => required(container.querySelector<HTMLButtonElement>(".provider-master__footer button")).click());
    const choose = required([...document.body.querySelectorAll<HTMLButtonElement>(".provider-add-wizard__catalog button")].find((button) => button.textContent?.includes(runtime.name)));
    await act(async () => choose.click());
    expect(choose.disabled).toBe(true);
    expect(document.body.querySelector('.provider-add-wizard [role="status"]')).not.toBeNull();
    if (kind === "closed") await act(async () => required(document.body.querySelector<HTMLButtonElement>(".provider-add-wizard-modal .provider-flow-header-back")).click());
    if (kind === "owner changed") await act(async () => root.render(view({ ...controller, state: { ...controller.state, activeProfile: { ...controller.state.activeProfile!, serverId: "different-owner" } } } as AppController)));
    await act(async () => finish());
    expect(refresh).not.toHaveBeenCalled();
    if (kind === "failure") {
      expect(document.body.querySelector('.provider-add-wizard [role="alert"]')?.textContent).toContain("action failed");
      expect(choose.disabled).toBe(false);
      await act(async () => choose.click());
      await act(async () => finish());
      expect(refresh).toHaveBeenCalledOnce();
    } else expect(container.querySelector(".provider-detail")?.textContent).not.toContain("new-provider");
  });

  it("returns from custom provider setup through the title-bar Back action", async () => {
    const snapshot = { ...emptySnapshot(), backends: [
      managedBackend(),
      { id: "native", name: "Native runtime", version: "1", health: "healthy" as const, capabilities: new Map([["model.list", { name: "model.list", supported: true, options: [] }]]) }
    ] };
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(<ProviderSettings
      controller={controllerFor(snapshot)}
      snapshot={snapshot}
      runAction={() => undefined}
      t={(key, values) => translate("en", key, values)}
    />));

    await act(async () => required(container.querySelector<HTMLButtonElement>(".provider-master__footer button")).click());
    await act(async () => required(document.body.querySelector<HTMLButtonElement>(".provider-add-wizard__custom")).click());

    expect(document.body.querySelector(".provider-editor__actions .provider-flow-header-back")).toBeNull();
    expect([...document.body.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent)).toEqual(["Managed runtime"]);
    const back = required(document.body.querySelector<HTMLButtonElement>(".provider-editor-modal .modal__header .provider-flow-header-back"));
    await act(async () => back.click());

    expect(document.body.querySelector(".provider-editor")).toBeNull();
    expect(document.body.querySelector(".provider-add-wizard")).not.toBeNull();
  });

  it.each(["success", "credential failure", "provider failure", "connection change"] as const)("keeps custom provider saves bound to their connection and preserves the draft after %s", async (scenario) => {
    const snapshot = { ...emptySnapshot(), backends: [managedBackend()] };
    const calls: string[] = [];
    let finishUpload!: () => void;
    const upload = new Promise<void>((resolve) => { finishUpload = resolve; });
    let failed = false;
    const saveCredential = vi.fn(async (_draft: unknown, _signal?: AbortSignal) => {
      calls.push("credential"); await upload;
      if (scenario === "credential failure" && !failed) { failed = true; throw new Error("Upload failed"); }
    });
    const saveProvider = vi.fn(async (_draft: unknown, _signal?: AbortSignal) => {
      calls.push("provider");
      if (scenario === "provider failure" && !failed) { failed = true; throw new Error("Provider failed"); }
    });
    const controller = {
      refreshProviderModels: vi.fn(async () => undefined),
      saveCredential,
      saveProvider,
      state: {
        activeProfile: { id: "profile-one", serverId: "orchestrator-one", name: "Orchestrator", origin: "https://orchestrator.invalid" },
        preferences: { locale: "en" },
        snapshot
      }
    } as unknown as AppController;
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(<ProviderSettings
      controller={controller}
      snapshot={snapshot}
      runAction={(_key, action) => { void action(); }}
      t={(key, values) => translate("en", key, values)}
    />));

    await act(async () => required(container.querySelector<HTMLButtonElement>(".provider-master__footer button")).click());
    await act(async () => required(container.querySelector<HTMLButtonElement>(".provider-add-wizard__custom")).click());
    await setControlValue(required(container.querySelector<HTMLInputElement>('input[placeholder="My model provider"]')), "Example provider");
    await setControlValue(required(container.querySelector<HTMLInputElement>('input[type="url"]')), "https://models.example.invalid/v1");
    await setControlValue(required(container.querySelector<HTMLInputElement>('input[type="password"]')), "test-secret");
    const modelInputs = container.querySelectorAll<HTMLInputElement>(".provider-model-card input");
    await setControlValue(required(modelInputs.item(0)), "example-model");
    await setControlValue(required(modelInputs.item(1)), "Example model");
    const save = required(container.querySelector<HTMLButtonElement>('.provider-editor__actions button[type="submit"]'));
    expect(save.disabled).toBe(false);
    await act(async () => { save.click(); await Promise.resolve(); await Promise.resolve(); });
    expect(container.querySelector(".provider-editor")).not.toBeNull();
    expect(container.querySelector(".provider-editor")?.getAttribute("aria-busy")).toBe("true");
    await act(async () => save.click());
    expect(saveCredential).toHaveBeenCalledOnce();
    expect(saveProvider).not.toHaveBeenCalled();
    if (scenario === "connection change") {
      const foreignSave = vi.fn(async () => undefined);
      const foreignCredential = vi.fn(async () => undefined);
      await act(async () => root.render(<ProviderSettings
        controller={{ ...controller, saveProvider: foreignSave, saveCredential: foreignCredential }} snapshot={snapshot}
        runAction={() => undefined} t={(key, values) => translate("en", key, values)}
      />));
      expect(container.querySelector<HTMLInputElement>('input[type="password"]')?.value).toBe("");
      expect(container.textContent).toContain("The connection changed");
      await act(async () => finishUpload());
      expect(saveProvider).not.toHaveBeenCalled();
      expect(foreignSave).not.toHaveBeenCalled();
      expect(foreignCredential).not.toHaveBeenCalled();
      expect(container.querySelector<HTMLInputElement>('input[type="url"]')?.value).toBe("https://models.example.invalid/v1");
      expect(container.querySelector(".provider-editor")).not.toBeNull();
      return;
    }
    await act(async () => finishUpload());
    if (scenario !== "success") {
      expect(container.querySelector(".provider-editor")?.getAttribute("aria-busy")).toBe("false");
      expect(container.querySelector<HTMLInputElement>('input[type="url"]')?.value).toBe("https://models.example.invalid/v1");
      expect(container.querySelector<HTMLInputElement>('input[type="password"]')?.value).toBe(scenario === "credential failure" ? "test-secret" : "");
      expect(container.textContent).toContain(scenario === "credential failure" ? "Could not confirm the save" : "The credential was saved");
      await act(async () => save.click());
      expect(saveCredential).toHaveBeenCalledTimes(scenario === "credential failure" ? 2 : 1);
    }

    expect(calls).toEqual(scenario === "success" ? ["credential", "provider"]
      : scenario === "credential failure" ? ["credential", "credential", "provider"] : ["credential", "provider", "provider"]);
    expect(saveCredential).toHaveBeenCalledWith(expect.objectContaining({
      id: expect.stringMatching(/^credential-example-provider-/u),
      providerId: "",
      secret: "test-secret"
    }), expect.any(AbortSignal));
    expect(saveProvider).toHaveBeenCalledWith(expect.objectContaining({
      id: "example-provider",
      revision: 0n,
      runtimes: [expect.objectContaining({ backendId: "catalog",
        credentialId: (saveCredential.mock.calls.at(-1)?.[0] as { id: string }).id,
        environmentName: "JOKO_PROVIDER_EXAMPLE_PROVIDER_API_KEY", endpoint: "https://models.example.invalid/v1",
        credentialOrigin: "https://models.example.invalid", models: [expect.objectContaining({ modelId: "example-model", name: "Example model" })]
      })]
    }), expect.any(AbortSignal));
    expect(saveProvider.mock.calls[0]?.[0]).not.toHaveProperty("secret");
    expect(JSON.stringify(saveProvider.mock.calls[0]?.[0], (_key, value) => typeof value === "bigint" ? value.toString() : value)).not.toContain("test-secret");
    expect(container.querySelector(".provider-editor")).toBeNull();
  });

  it("returns to provider selection when the chosen sign-in provider is wrong", async () => {
    const base = emptySnapshot();
    const signInTemplate = provider("sign-in-template", "Sign-in Template", {
      kind: "subscription",
      enabled: false,
      runtimes: [runtimeConfiguration({ keyless: false })]
    });
    const snapshot = {
      ...base,
      providers: [providerRuntime(signInTemplate, { authenticationState: "signedOut", supportsLogin: true })],
      settings: { ...base.settings, providers: [signInTemplate] }
    };
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(<ProviderSettings
      controller={controllerFor(snapshot)}
      snapshot={snapshot}
      runAction={() => undefined}
      t={(key, values) => translate("en", key, values)}
    />));

    await act(async () => required(container.querySelector<HTMLButtonElement>(".provider-master__footer button")).click());
    const providerChoice = [...document.body.querySelectorAll<HTMLButtonElement>(".provider-add-wizard__catalog button")]
      .find((button) => button.textContent?.includes("Sign-in Template"));
    await act(async () => required(providerChoice ?? null).click());
    expect(document.body.textContent).toContain("Add Sign-in Template");

    expect(document.body.querySelector(".provider-login .provider-flow-header-back")).toBeNull();
    const back = required(document.body.querySelector<HTMLButtonElement>(".provider-login-modal .modal__header .provider-flow-header-back"));
    await act(async () => back.click());

    expect(document.body.textContent).not.toContain("Add Sign-in Template");
    expect(document.body.querySelector(".provider-add-wizard")?.textContent).toContain("Sign-in Template");
  });

  it("does not leave an unconfigured signed-out provider detail behind when add is cancelled", async () => {
    const base = emptySnapshot();
    const signInTemplate = provider("sign-in-template", "Sign-in Template", {
      kind: "subscription",
      enabled: false,
      runtimes: [runtimeConfiguration({ keyless: false })]
    });
    const snapshot = {
      ...base,
      providers: [providerRuntime(signInTemplate, { authenticationState: "signedOut", supportsLogin: true })],
      settings: { ...base.settings, providers: [signInTemplate] }
    };
    const deleteProvider = vi.fn(async (_providerId: string) => undefined);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(<ProviderSettings
      controller={{ ...controllerFor(snapshot), deleteProvider } as unknown as AppController}
      snapshot={snapshot}
      runAction={() => undefined}
      t={(key, values) => translate("en", key, values)}
    />));

    await act(async () => required(container.querySelector<HTMLButtonElement>(".provider-master__footer button")).click());
    const providerChoice = [...document.body.querySelectorAll<HTMLButtonElement>(".provider-add-wizard__catalog button")]
      .find((button) => button.textContent?.includes("Sign-in Template"));
    await act(async () => required(providerChoice ?? null).click());
    const back = document.body.querySelector<HTMLButtonElement>('.provider-login-modal .modal__header button[aria-label="Back"]');
    await act(async () => required(back).click());

    expect(container.querySelector(".provider-master")?.textContent).not.toContain("Sign-in Template");
    expect(container.querySelector(".provider-detail")?.textContent).not.toContain("Sign-in Template");
    expect(deleteProvider).not.toHaveBeenCalled();
  });

  it.each(["Delete", "Remove"])("checks active Codex tasks before %s and submits only the reviewed action", async label => {
    const base = emptySnapshot();
    const editable = provider("local-image", "Local image", { runtimes: [runtimeConfiguration({
      keyless: false, credentialId: "local-key", compatibility: "openaiResponses", supportsImageGeneration: true,
      models: [configuredModel("local-model", "Local model")]
    })] });
    const snapshot = { ...base, settings: { ...base.settings, providers: [editable] },
      providers: [providerRuntime(editable, { supportsLogout: true, compatibility: "openaiResponses", authenticationState: "authenticated" })] };
    const deleteProvider = vi.fn(async () => undefined), logoutProvider = vi.fn(async () => undefined);
    let release!: () => void;
    const reviewProviderRemoval = vi.fn(async () => {
      await new Promise<void>(resolve => { release = resolve; });
      return { busyCount: 2, interruptionReviewId: "approved-" + label };
    });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(<ProviderSettings
      controller={{ ...controllerFor(snapshot), deleteProvider, logoutProvider, reviewProviderRemoval } as unknown as AppController}
      snapshot={snapshot} runAction={(_key, action) => { void action(); }} t={(key, values) => translate("en", key, values)}
    />));
    const open = required(container.querySelector<HTMLButtonElement>('[aria-label="' + label + ' Local image"]'));
    await act(async () => open.click());
    const confirm = required(document.body.querySelector<HTMLButtonElement>(".modal .button--danger"));
    expect(confirm.disabled).toBe(true);
    const backendId = "backend-provider-catalog";
    expect(reviewProviderRemoval).toHaveBeenCalledWith("local-image", label === "Remove" ? backendId : undefined, expect.any(AbortSignal));
    await act(async () => release());
    expect(document.body.textContent).toContain("interrupt the active Codex tasks using this connection (2)");
    expect(deleteProvider).not.toHaveBeenCalled();
    expect(logoutProvider).not.toHaveBeenCalled();
    await act(async () => confirm.click());
    if (label === "Delete") {
      expect(deleteProvider).toHaveBeenCalledExactlyOnceWith("local-image", "approved-Delete");
      expect(logoutProvider).not.toHaveBeenCalled();
    } else {
      expect(logoutProvider).toHaveBeenCalledExactlyOnceWith(backendId, "local-image", "approved-Remove");
      expect(deleteProvider).not.toHaveBeenCalled();
    }
  });

  it("confirms before deleting an editable persisted provider through the controller", async () => {
    const base = emptySnapshot();
    const removable = provider("removable", "Removable provider", {
      runtimes: [runtimeConfiguration({ models: [configuredModel("removable-model", "Removable model")] })]
    });
    const snapshot = { ...base, settings: { ...base.settings, providers: [removable] } };
    const deleteProvider = vi.fn(async (_providerId: string) => undefined);
    const controller = {
      ...controllerFor(snapshot),
      deleteProvider
    } as unknown as AppController;
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(<ProviderSettings
      controller={controller}
      snapshot={snapshot}
      runAction={(_key, action) => { void action(); }}
      t={(key, values) => translate("en", key, values)}
    />));

    const remove = required(container.querySelector<HTMLButtonElement>('[aria-label="Delete Removable provider"]'));
    await act(async () => remove.click());
    expect(deleteProvider).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("Delete Removable provider?");

    const confirm = required(document.body.querySelector<HTMLButtonElement>(".modal .button--danger"));
    await act(async () => { confirm.click(); await Promise.resolve(); });
    expect(deleteProvider).toHaveBeenCalledOnce();
    expect(deleteProvider).toHaveBeenCalledWith("removable");
  });

  it("keeps disabled persisted providers and actionable authentication states in the rail", async () => {
    const base = emptySnapshot();
    const disabledPersisted = provider("disabled", "Disabled persisted", {
      enabled: false,
      runtimes: [runtimeConfiguration({ models: [configuredModel("persisted-model", "Persisted model")] })]
    });
    const pending = provider("pending", "Pending provider", {
      kind: "oauth",
      enabled: false,
      runtimes: [runtimeConfiguration({ keyless: false })]
    });
    const refreshing = provider("refreshing", "Refreshing provider", {
      kind: "subscription",
      enabled: false,
      runtimes: [runtimeConfiguration({ keyless: false })]
    });
    const dormant = provider("dormant", "Dormant template", {
      kind: "subscription",
      enabled: false,
      runtimes: [runtimeConfiguration({ keyless: false })]
    });
    const authenticated = provider("authenticated", "Authenticated provider", {
      kind: "subscription",
      enabled: false,
      runtimes: [runtimeConfiguration({ keyless: false })]
    });
    const expired = provider("expired", "Expired provider", {
      kind: "oauth",
      enabled: false,
      runtimes: [runtimeConfiguration({ keyless: false })]
    });
    const failed = provider("failed", "Failed provider", {
      kind: "apiKey",
      enabled: false,
      runtimes: [runtimeConfiguration({ keyless: false })]
    });
    const snapshot = {
      ...base,
      providers: [
        providerRuntime(pending, { authenticationState: "pending", supportsLogin: true }),
        providerRuntime(refreshing, { authenticationState: "refreshing", supportsLogin: true }),
        providerRuntime(authenticated, { authenticationState: "authenticated", supportsLogin: true }),
        providerRuntime(expired, { authenticationState: "expired", supportsLogin: true }),
        providerRuntime(failed, { authenticationState: "error", supportsLogin: true }),
        providerRuntime(dormant, { authenticationState: "signedOut", supportsLogin: true })
      ],
      settings: { ...base.settings, providers: [disabledPersisted, pending, refreshing, authenticated, expired, failed, dormant] }
    };
    const controller = controllerFor(snapshot);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(<ProviderSettings
      controller={controller}
      snapshot={snapshot}
      runAction={() => undefined}
      t={(key, values) => translate("en", key, values)}
    />));

    expect(providerNames(container)).toEqual([
      "Disabled persisted",
      "Pending provider",
      "Refreshing provider",
      "Authenticated provider",
      "Expired provider"
    ]);
    expect(container.textContent).not.toContain("Failed provider");
  });

  it("removes a configured native provider authorization and returns its template to Add provider", async () => {
    const base = emptySnapshot();
    const nativeProvider = provider("native-account", "Native account", {
      kind: "subscription",
      enabled: false,
      runtimes: [runtimeConfiguration({ keyless: false })]
    });
    const authenticatedSnapshot = {
      ...base,
      providers: [providerRuntime(nativeProvider, {
        authenticationState: "authenticated",
        supportsLogin: true,
        supportsLogout: true
      })],
      settings: { ...base.settings, providers: [nativeProvider] }
    };
    const logoutProvider = vi.fn(async (_providerId: string) => undefined);
    const controller = {
      ...controllerFor(authenticatedSnapshot),
      logoutProvider
    } as unknown as AppController;
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    const render = async (snapshot: typeof authenticatedSnapshot): Promise<void> => act(async () => root.render(<ProviderSettings
      controller={controller}
      snapshot={snapshot}
      runAction={(_key, action) => { void action(); }}
      t={(key, values) => translate("en", key, values)}
    />));
    await render(authenticatedSnapshot);

    expect(providerNames(container)).toEqual(["Native account"]);
    const remove = required(container.querySelector<HTMLButtonElement>('[aria-label="Remove Native account"]'));
    await act(async () => remove.click());
    expect(logoutProvider).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("removes the saved authorization for this built-in provider");

    const confirm = required(document.body.querySelector<HTMLButtonElement>(".modal .button--danger"));
    await act(async () => { confirm.click(); await Promise.resolve(); });
    expect(logoutProvider).toHaveBeenCalledOnce();
    expect(logoutProvider).toHaveBeenCalledWith("backend-provider-catalog", "native-account");

    const signedOutSnapshot = {
      ...authenticatedSnapshot,
      providers: [providerRuntime(nativeProvider, {
        authenticationState: "signedOut",
        supportsLogin: true,
        supportsLogout: true
      })]
    };
    await render(signedOutSnapshot);
    expect(providerNames(container)).toEqual([]);
    expect(container.querySelector(".provider-detail")?.textContent).not.toContain("Native account");
    await act(async () => required(container.querySelector<HTMLButtonElement>(".provider-master__footer button")).click());
    expect(document.body.querySelector(".provider-add-wizard__catalog")?.textContent).toContain("Native account");
  });

  it("derives the provider model count from the live model catalog instead of stale configuration metadata", async () => {
    const base = emptySnapshot();
    const configured = provider("provider", "Provider", { runtimes: [runtimeConfiguration({ models: Array.from({ length: 27 }, (_, index) => configuredModel(`declared-${index}`, `Declared ${index}`)) })] });
    const snapshot = {
      ...base,
      providers: [providerRuntime(configured)],
      models: [
        catalogModel("provider", "first", "First"),
        catalogModel("provider", "second", "Second"),
        catalogModel("another-provider", "unrelated", "Unrelated")
      ],
      settings: { ...base.settings, providers: [configured] }
    };
    const controller = controllerFor(snapshot);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(<ProviderSettings
      controller={controller}
      snapshot={snapshot}
      runAction={() => undefined}
      t={(key, values) => translate("en", key, values)}
    />));

    const railRow = required(container.querySelector<HTMLElement>(".provider-master-row"));
    expect(required(railRow.querySelector("small")).textContent).toBe("2 models");
    expect(container.textContent).not.toContain("27 models");
  });

  it("persists keyboard reordering and keeps absent Provider slots when the catalog changes", async () => {
    const base = emptySnapshot();
    const alpha = provider("alpha", "Alpha");
    const beta = provider("beta", "Beta");
    const firstSnapshot = {
      ...base,
      providers: [providerRuntime(alpha), providerRuntime(beta)],
      settings: { ...base.settings, providers: [alpha, beta] }
    };
    const controller = {
      refreshProviderModels: vi.fn(async () => undefined),
      state: {
        activeProfile: { id: "profile-one", serverId: "orchestrator-one", name: "Orchestrator", origin: "https://orchestrator.invalid" },
        preferences: { locale: "en" },
        snapshot: firstSnapshot
      }
    } as unknown as AppController;
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    const render = async (snapshot: typeof firstSnapshot): Promise<void> => act(async () => root.render(<ProviderSettings
      controller={controller}
      snapshot={snapshot}
      runAction={() => undefined}
      t={(key, values) => translate("en", key, values)}
    />));
    await render(firstSnapshot);

    const betaHandle = required(container.querySelector<HTMLButtonElement>('[aria-label="Reorder Beta"]'));
    await act(async () => betaHandle.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true })));
    expect(readModelPickerOwnerPreferences("orchestrator-one").providerOrder).toEqual([
      providerPreferenceKey("backend-provider-catalog", "beta"),
      providerPreferenceKey("backend-provider-catalog", "alpha")
    ]);
    expect(providerNames(container)).toEqual(["Beta", "Alpha"]);

    const gamma = provider("gamma", "Gamma");
    const withoutBeta = {
      ...firstSnapshot,
      providers: [providerRuntime(alpha), providerRuntime(gamma)],
      settings: { ...firstSnapshot.settings, providers: [alpha, gamma] }
    };
    await render(withoutBeta);
    expect(providerNames(container)).toEqual(["Alpha", "Gamma"]);
    expect(readModelPickerOwnerPreferences("orchestrator-one").providerOrder).toEqual([
      providerPreferenceKey("backend-provider-catalog", "beta"),
      providerPreferenceKey("backend-provider-catalog", "alpha"),
      providerPreferenceKey("backend-provider-catalog", "gamma")
    ]);

    const restored = {
      ...firstSnapshot,
      providers: [providerRuntime(alpha), providerRuntime(gamma), providerRuntime(beta)],
      settings: { ...firstSnapshot.settings, providers: [alpha, gamma, beta] }
    };
    await render(restored);
    expect(providerNames(container)).toEqual(["Beta", "Alpha", "Gamma"]);
  });

  it("appends only newly observed node Providers and saves a keyboard reorder to the original owner revision", async () => {
    const owner = "orchestrator-one", backendId = "backend-provider-catalog";
    const keys = (ids: string[]) => ids.map(id => providerPreferenceKey(backendId, id));
    const cache = keys(["gamma", "beta", "alpha"]);
    setProviderDisplayOrder(owner, cache);
    const providers = ["Alpha", "Beta", "Gamma"].map(name => provider(name.toLowerCase(), name));
    const base = emptySnapshot(), snapshot = { ...base, providers: providers.map(value => providerRuntime(value)),
      settings: { ...base.settings, providers, providerOrder: { keys: keys(["alpha", "beta"]), revision: 4n } } };
    const save = vi.fn(async () => {});
    const controller = { setProviderDisplayOrder: save, refreshProviderModels: vi.fn(async () => undefined), state: {
      activeProfile: { id: "profile-one", serverId: owner, name: "Original node", origin: "https://orchestrator.invalid" },
      preferences: { locale: "en" }, snapshot
    } } as unknown as AppController;
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    const render = async (value: typeof snapshot) => act(async () => root.render(<ProviderSettings controller={{ ...controller, state: { ...controller.state, snapshot: value } }} snapshot={value}
      runAction={() => undefined} t={(key, parameters) => translate("en", key, parameters)} />));
    await render(snapshot);
    expect(save).toHaveBeenCalledExactlyOnceWith(owner, 4n, [{ backendId, providerId: "gamma" }], true);
    expect(providerNames(container)).toEqual(["Alpha", "Beta", "Gamma"]);
    const current = { ...snapshot, settings: { ...snapshot.settings, providerOrder: { keys: keys(["alpha", "beta", "gamma"]), revision: 5n } } };
    await render(current);
    const move = () => act(async () => required(container.querySelector<HTMLButtonElement>('[aria-label="Reorder Beta"]'))
      .dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true })));
    await move();
    expect(save).toHaveBeenLastCalledWith(owner, 5n, ["beta", "alpha", "gamma"].map(providerId => ({ backendId, providerId })), false);
    expect(readModelPickerOwnerPreferences(owner).providerOrder).toEqual(cache);
    let reject!: (reason: Error) => void;
    save.mockImplementationOnce(() => new Promise<void>((_resolve, fail) => { reject = fail; }));
    await move();
    await render({ ...current });
    await act(async () => reject(new Error("Order write rejected")));
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Could not confirm the Provider order");
    expect(providerNames(container)).toEqual(["Alpha", "Beta", "Gamma"]);
  });

  it("keeps hidden models in the catalog while removing them from this service owner's pickers", async () => {
    const base = emptySnapshot();
    const configured = provider("provider", "Provider");
    const snapshot = { ...base, models: [model], providers: [providerRuntime(configured)], settings: { ...base.settings, providers: [configured] } };
    const controller = {
      refreshProviderModels: vi.fn(async () => undefined),
      state: {
        activeProfile: { id: "profile-one", serverId: "orchestrator-one", name: "Orchestrator", origin: "https://orchestrator.invalid" },
        preferences: { locale: "en" },
        snapshot
      }
    } as unknown as AppController;
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(<ProviderSettings
      controller={controller}
      snapshot={snapshot}
      runAction={() => undefined}
      t={(key, values) => translate("en", key, values)}
    />));

    const toggle = required(container.querySelector<HTMLButtonElement>('[aria-label="Hide Reasoner from model pickers"]'));
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    await act(async () => toggle.click());

    expect(container.textContent).toContain("Reasoner");
    expect(readModelPickerOwnerPreferences("orchestrator-one").visibility[
      modelPreferenceKey("backend-provider-catalog", "provider", "reasoner")
    ]).toBe(false);
    expect(toggle.getAttribute("aria-label")).toBe("Show Reasoner in model pickers");
  });

  it("starts newly discovered models hidden until this service owner shows them", async () => {
    const base = emptySnapshot();
    const configured = provider("provider", "Provider");
    const snapshot = { ...base, models: [{ ...model, defaultVisible: false }], providers: [providerRuntime(configured)], settings: { ...base.settings, providers: [configured] } };
    const controller = {
      refreshProviderModels: vi.fn(async () => undefined),
      state: {
        activeProfile: { id: "profile-one", serverId: "orchestrator-one", name: "Orchestrator", origin: "https://orchestrator.invalid" },
        preferences: { locale: "en" },
        snapshot
      }
    } as unknown as AppController;
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(<ProviderSettings
      controller={controller}
      snapshot={snapshot}
      runAction={() => undefined}
      t={(key, values) => translate("en", key, values)}
    />));

    const toggle = required(container.querySelector<HTMLButtonElement>('[aria-label="Show Reasoner in model pickers"]'));
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    await act(async () => toggle.click());

    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(readModelPickerOwnerPreferences("orchestrator-one").visibility[
      modelPreferenceKey("backend-provider-catalog", "provider", "reasoner")
    ]).toBe(true);
  });

  it("auto-refreshes once and requires a checked selection before removing models after a suspicious result", async () => {
    let finishManualRefresh: ((review?: ProviderModelWithdrawalReview) => void) | undefined;
    const refreshProviderModels = vi.fn((_backendId: string, _providerId?: string, automatic?: boolean): Promise<ProviderModelWithdrawalReview | undefined> => {
      if (automatic === true) return Promise.resolve(undefined);
      return new Promise((resolve) => { finishManualRefresh = resolve; });
    });
    const confirmProviderModelWithdrawals = vi.fn(async (_review: ProviderModelWithdrawalReview, _modelIds: readonly string[], _operationId: string) => {});
    const base = emptySnapshot();
    const provider = {
      id: "provider",
      name: "Provider",
      kind: "customEndpoint" as const,
      enabled: true,
      revision: 1n,
      runtimes: [runtimeConfiguration({ credentialId: "credential", keyless: false, authHeader: true, credentialOrigin: "https://provider.invalid" })]
    };
    const snapshot = {
      ...base,
      providers: [{
        backendId: "backend-provider-catalog",
        id: provider.id,
        name: provider.name,
        kind: provider.kind,
        compatibility: "openaiChat" as const,
        authenticationState: "authenticated" as const,
        endpoint: "https://provider.invalid/v1",
        ownerManaged: true,
        supportsLogin: false,
        loginMethods: [],
        supportsLogout: false,
        supportsRefresh: false,
        supportsModelRefresh: true,
        credentialSurfaces: [],
        capabilities: new Set<string>()
      }],
      settings: { ...base.settings, providers: [provider] }
    };
    const controller = {
      refreshProviderModels,
      confirmProviderModelWithdrawals,
      state: {
        activeProfile: { id: "profile-one", serverId: "orchestrator-one", name: "Orchestrator", origin: "https://orchestrator.invalid" },
        preferences: { locale: "en" },
        snapshot
      }
    } as unknown as AppController;
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(<ProviderSettings
      controller={controller}
      snapshot={snapshot}
      runAction={() => undefined}
      t={(key, values) => translate("en", key, values)}
    />));

    expect(refreshProviderModels).toHaveBeenCalledWith("backend-provider-catalog", undefined, true);
    const refresh = required(container.querySelector<HTMLButtonElement>('[aria-label="Refresh model catalog Provider"]'));
    await act(async () => refresh.click());
    expect(refreshProviderModels).toHaveBeenLastCalledWith("backend-provider-catalog", "provider", false);
    expect(container.textContent).toContain("Refreshing model catalog…");
    const review = create(ProviderModelWithdrawalReviewSchema, { reviewId: "review-one", backendId: "backend-provider-catalog", providerId: "provider",
      providerName: "Provider", suspicious: true, models: [{ modelId: "old-a", displayName: "Old A" }, { modelId: "old-b", displayName: "Old B" }] });
    await act(async () => finishManualRefresh?.(review));
    expect(container.textContent).toContain("Model catalog refreshed.");
    const dialog = required(document.querySelector('[role="dialog"]'));
    const choices = Array.from(dialog.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'));
    expect(choices).toHaveLength(2);
    expect(choices.every(choice => !choice.checked)).toBe(true);
    const remove = required(Array.from(dialog.querySelectorAll<HTMLButtonElement>("button")).find(button => button.textContent?.includes("Remove selected models")));
    expect(remove.disabled).toBe(true);
    await act(async () => required(Array.from(dialog.querySelectorAll<HTMLButtonElement>("button")).find(button => button.textContent === "Cancel")).click());
    expect(confirmProviderModelWithdrawals).not.toHaveBeenCalled();

    await act(async () => refresh.click());
    await act(async () => finishManualRefresh?.(review));
    const reopened = required(document.querySelector('[role="dialog"]'));
    await act(async () => required(reopened.querySelector<HTMLInputElement>('input[type="checkbox"]')).click());
    const confirm = required(Array.from(reopened.querySelectorAll<HTMLButtonElement>("button")).find(button => button.textContent?.includes("Remove selected models")));
    confirmProviderModelWithdrawals.mockRejectedValueOnce(new Error("No receipt"));
    await act(async () => confirm.click());
    expect(confirmProviderModelWithdrawals).toHaveBeenCalledWith(review, ["old-a"], expect.any(String));
    await act(async () => confirm.click());
    expect(confirmProviderModelWithdrawals.mock.calls[1]).toEqual(confirmProviderModelWithdrawals.mock.calls[0]);
  });

  it("filters merged chat rows by alias and uses the owner snapshot's exact working windows", async () => {
    const base = emptySnapshot();
    const backends = ["A", "B"].map((id) => ({ id, name: `Runtime ${id}`, version: "1", health: "healthy" as const, capabilities: new Map() }));
    const configuration = provider("provider", "Provider", {
      runtimes: backends.map(({ id }) => runtimeConfiguration({ backendId: id, keyless: false }))
    });
    const snapshot = {
      ...base, backends,
      providers: backends.map(({ id }) => providerRuntime(configuration, { backendId: id, authenticationState: "authenticated", routingEnabled: true })),
      settings: { ...base.settings, providers: [configuration] },
      models: [
        { ...catalogModel("provider", "same", "Same"), backendId: "A" },
        { ...catalogModel("provider", "alias/same", "Same"), backendId: "B", logicalId: "same" },
        { ...catalogModel("provider", "partial", "Partial"), backendId: "A", contextWindow: 0 },
        { ...catalogModel("provider", "alias/partial", "Partial"), backendId: "B", logicalId: "partial" },
        ...Array.from({ length: 7 }, (_, index) => ({ ...catalogModel("provider", `other-${index}`, `Other ${index}`), backendId: "A" }))
      ]
    };
    const controller = Object.assign(controllerFor(snapshot), { getModelWorkingContext: vi.fn(), updateBackendSettings: vi.fn() });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    const render = (view: typeof snapshot) => act(async () => root.render(<ProviderSettings controller={controller} snapshot={view}
      runAction={(_key, action) => { void action(); }} t={(key, values) => translate("en", key, values)} />));
    await render(snapshot);

    const search = required(container.querySelector<HTMLInputElement>(".provider-model-search input"));
    expect(container.querySelectorAll(".provider-model-row")).toHaveLength(9);
    await setControlValue(search, "alias/same");
    expect(container.querySelectorAll(".provider-model-row")).toHaveLength(1);
    const same = required(container.querySelector<HTMLElement>(".provider-model-row__context"));
    expect(same.textContent).toBe("128K");
    expect(same.title).toBe("");
    await setControlValue(search, "alias/partial");
    expect(container.querySelectorAll(".provider-model-row")).toHaveLength(1);
    const partial = required(container.querySelector<HTMLElement>(".provider-model-row__context"));
    expect(partial.textContent).toBe("—");
    expect(partial.title).toBe("Model catalog · Context window tokens\nRuntime A: Not declared\nRuntime B: 128,000 · Source not declared");
    expect(container.querySelector(".provider-model-row__divergence")).toBeNull();
    await render({ ...snapshot, models: snapshot.models.map(model => ["same", "alias/same", "partial"].includes(model.modelId)
      ? { ...model, ownerWorkingContextTokens: 256_000 } : model) });
    const mixed = required(container.querySelector<HTMLElement>(".provider-model-row__context"));
    expect(mixed.textContent).toBe("—");
    expect(mixed.title).toBe("Effective budget\nRuntime A: 256,000 · Effective budget\nRuntime B: 128,000 · Source not declared");
    await setControlValue(search, "alias/same");
    const sameBudget = required(container.querySelector<HTMLElement>(".provider-model-row__context"));
    expect(sameBudget.textContent).toBe("256K");
    expect(sameBudget.title).toBe("Effective budget · 256,000");
    await render(snapshot);
    expect(required(container.querySelector<HTMLElement>(".provider-model-row__context")).textContent).toBe("128K");
    await setControlValue(search, "");
    expect(container.querySelectorAll(".provider-model-row [role=switch]")).toHaveLength(9);
    expect(vi.mocked(controller.refreshProviderModels).mock.calls).toEqual([["A", undefined, true], ["B", undefined, true]]);
    expect(controller.getModelWorkingContext).not.toHaveBeenCalled();
    expect(controller.updateBackendSettings).not.toHaveBeenCalled();
  });

  it("disables a Provider across related runtimes and supports per-runtime model visibility", async () => {
    const base = emptySnapshot();
    const configuration = provider("shared-provider", "Shared Provider", {
      runtimes: ["backend-a", "backend-b"].map((backendId) => runtimeConfiguration({ backendId, keyless: false }))
    });
    const snapshot = {
      ...base,
      backends: [
        { id: "backend-a", name: "Runtime A", version: "1", health: "healthy" as const, capabilities: new Map() },
        { id: "backend-b", name: "Runtime B", version: "1", health: "healthy" as const, capabilities: new Map() }
      ],
      providers: [
        providerRuntime(configuration, { backendId: "backend-a", ownerManaged: true, authenticationState: "authenticated", routingEnabled: true }),
        providerRuntime(configuration, { backendId: "backend-b", ownerManaged: true, authenticationState: "authenticated", routingEnabled: true })
      ],
      models: [
        { ...catalogModel("shared-provider", "shared-model", "Shared model"), backendId: "backend-a", metadata: { contextWindowSource: "declared" as const } },
        { ...catalogModel("shared-provider", "bridge/shared-model", "Shared model"), backendId: "backend-b", logicalId: "shared-model", contextWindow: 1_000_000, metadata: { contextWindowSource: "estimated" as const } }
      ],
      settings: { ...base.settings, providers: [configuration] }
    };
    const updateBackendSettings = vi.fn(async () => undefined);
    const controller = {
      refreshProviderModels: vi.fn(async () => undefined),
      getModelWorkingContext: vi.fn(async () => ({ target: { backendId: "backend-a", providerId: "shared-provider", modelId: "shared-model" }, revision: 0n, sourceRevision: "source", canConfigure: false, customized: false, mixed: false })),
      getModelPriceOverride: vi.fn(async (backendId: string, providerId: string, modelId: string) => ({
        backendId, providerId, modelId, reference: { currency: "USD" }, effective: { currency: "USD" },
        allowedCurrencies: ["USD", "CNY"], referenceAvailable: false, revision: 0n
      })),
      updateBackendSettings,
      state: {
        connectionState: "connected",
        effectiveLocale: "en",
        activeProfile: { id: "profile-one", serverId: "orchestrator-one", name: "Orchestrator", origin: "https://orchestrator.invalid" },
        preferences: { locale: "en" },
        snapshot
      }
    } as unknown as AppController;
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(<ProviderSettings
      controller={controller}
      snapshot={snapshot}
      runAction={(_key, action) => { void action(); }}
      t={(key, values) => translate("en", key, values)}
    />));

    expect(providerNames(container)).toEqual(["Shared Provider"]);
    expect(required(container.querySelector<HTMLElement>(".provider-master-row small")).textContent).toBe("1 model");
    const catalog = required(container.querySelector<HTMLElement>(".provider-model-row__context"));
    expect(catalog.textContent).toBe("—");
    expect(catalog.title).toBe("Model catalog · Context window tokens\nRuntime A: 128,000 · Declared\nRuntime B: 1,000,000 · Estimated");
    expect(controller.getModelWorkingContext).not.toHaveBeenCalled();
    expect(updateBackendSettings).not.toHaveBeenCalled();

    await act(async () => required(container.querySelector<HTMLButtonElement>(".provider-detail__actions .provider-overflow-menu > summary")).click());
    const disableProvider = [...container.querySelectorAll<HTMLButtonElement>(".provider-overflow-menu button")]
      .find((button) => button.textContent === "Disable provider");
    await act(async () => { required(disableProvider ?? null).click(); await Promise.resolve(); });
    expect(updateBackendSettings).toHaveBeenCalledWith("backend-a", { modelAccessUpdate: { providerId: "shared-provider", enabled: false } });
    expect(updateBackendSettings).toHaveBeenCalledWith("backend-b", { modelAccessUpdate: { providerId: "shared-provider", enabled: false } });

    const split = [...container.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent === "Adjust separately");
    await act(async () => required(split ?? null).click());
    expect(container.textContent).toContain("Runtime A");
    expect(container.textContent).toContain("Runtime B");
    const routeSwitches = [...container.querySelectorAll<HTMLButtonElement>(".provider-model-row--split [role=switch]")];
    expect(routeSwitches).toHaveLength(2);
    await act(async () => routeSwitches[1]?.click());
    expect(readModelPickerOwnerPreferences("orchestrator-one").visibility[
      modelPreferenceKey("backend-b", "shared-provider", "bridge/shared-model")
    ]).toBe(false);

    const together = [...container.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent === "Done");
    await act(async () => required(together ?? null).click());
    const divergence = [...container.querySelectorAll<HTMLButtonElement>(".provider-model-row__divergence")]
      .find((button) => button.textContent === "Hidden in Runtime B");
    expect(required(container.querySelector<HTMLElement>(".provider-model-row__context")).title).toBe(catalog.title);
    expect(controller.getModelWorkingContext).not.toHaveBeenCalled();
    expect(updateBackendSettings).toHaveBeenCalledTimes(2);
    expect(required(container.querySelector<HTMLButtonElement>(".provider-model-row [role=switch]")).getAttribute("aria-checked")).toBe("true");
    await act(async () => required(divergence ?? null).click());

    await act(async () => required(container.querySelector<HTMLButtonElement>(".provider-model-advanced-button")).click());
    const disableModel = [...document.querySelectorAll<HTMLButtonElement>(".model-advanced-drawer button")]
      .find((button) => button.textContent === "Disable model");
    await act(async () => { required(disableModel ?? null).click(); await Promise.resolve(); });
    expect(updateBackendSettings).toHaveBeenCalledWith("backend-a", { modelAccessUpdate: { providerId: "shared-provider", modelId: "shared-model", enabled: false } });
    expect(updateBackendSettings).toHaveBeenCalledWith("backend-b", { modelAccessUpdate: { providerId: "shared-provider", modelId: "bridge/shared-model", enabled: false } });
  });

  it("keeps every related runtime column when a model route is unavailable", async () => {
    const base = emptySnapshot();
    const configuration = provider("shared-provider", "Shared Provider", {
      runtimes: ["backend-a", "backend-b"].map((backendId) => runtimeConfiguration({ backendId, keyless: false }))
    });
    const snapshot = {
      ...base,
      backends: [
        { id: "backend-a", name: "Runtime A", version: "1", health: "healthy" as const, capabilities: new Map() },
        { id: "backend-b", name: "Runtime B", version: "1", health: "healthy" as const, capabilities: new Map() }
      ],
      providers: [
        providerRuntime(configuration, { backendId: "backend-a", ownerManaged: true, authenticationState: "authenticated" }),
        providerRuntime(configuration, { backendId: "backend-b", ownerManaged: true, authenticationState: "authenticated" })
      ],
      models: [{ ...catalogModel("shared-provider", "runtime-a-only", "Runtime A only"), backendId: "backend-a" }],
      settings: { ...base.settings, providers: [configuration] }
    };
    const controller = {
      refreshProviderModels: vi.fn(async () => undefined),
      state: {
        activeProfile: { id: "profile-one", serverId: "orchestrator-one", name: "Orchestrator", origin: "https://orchestrator.invalid" },
        preferences: { locale: "en" },
        snapshot
      }
    } as unknown as AppController;
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(<ProviderSettings
      controller={controller}
      snapshot={snapshot}
      runAction={() => undefined}
      t={(key, values) => translate("en", key, values)}
    />));

    expect(container.textContent).toContain("Not supported by Runtime B");
    const split = [...container.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent === "Adjust separately");
    await act(async () => required(split ?? null).click());
    expect([...container.querySelectorAll(".provider-model-split-header > span")].map((item) => item.textContent)).toEqual(["", "Runtime A", "Runtime B", ""]);
    expect(container.querySelectorAll(".provider-model-row--split [role=switch]")).toHaveLength(1);
    expect(required(container.querySelector<HTMLElement>(".provider-model-route-empty")).textContent).toBe("—");
  });

  it("shows a disabled Provider state and restores it without exposing its model list", async () => {
    const base = emptySnapshot();
    const configuration = provider("provider", "Provider", { runtimes: [runtimeConfiguration({ keyless: false })] });
    const snapshot = {
      ...base,
      backends: [{ id: "backend-provider-catalog", name: "Runtime", version: "1", health: "healthy" as const, capabilities: new Map() }],
      providers: [providerRuntime(configuration, {
        ownerManaged: false,
        authenticationState: "authenticated",
        routingEnabled: false
      })],
      models: [catalogModel("provider", "model", "Model")]
    };
    const updateBackendSettings = vi.fn(async () => undefined);
    const controller = {
      refreshProviderModels: vi.fn(async () => undefined),
      updateBackendSettings,
      state: {
        activeProfile: { id: "profile-one", serverId: "orchestrator-one", name: "Orchestrator", origin: "https://orchestrator.invalid" },
        preferences: { locale: "en" },
        snapshot
      }
    } as unknown as AppController;
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(<ProviderSettings
      controller={controller}
      snapshot={snapshot}
      runAction={(_key, action) => { void action(); }}
      t={(key, values) => translate("en", key, values)}
    />));

    expect(required(container.querySelector<HTMLElement>(".provider-master-row")).classList.contains("is-disabled")).toBe(true);
    expect(required(container.querySelector<HTMLElement>(".provider-master-row small")).textContent).toBe("Disabled");
    expect(container.querySelector(".provider-detail__title")?.textContent).toContain("Disabled");
    expect(container.textContent).toContain("This provider is disabled. Credentials are kept; enable it to use its models again.");
    expect(container.querySelector(".provider-model-toolbar")).toBeNull();
    const enableAgain = [...container.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent === "Enable again");
    await act(async () => { required(enableAgain ?? null).click(); await Promise.resolve(); });
    expect(updateBackendSettings).toHaveBeenCalledWith("backend-provider-catalog", {
      modelAccessUpdate: { providerId: "provider", enabled: true }
    });
  });

  it("only offers to restore concrete ACP restrictions when the native default is unavailable", async () => {
    const base = emptySnapshot();
    const backendId = "plugin-acp-" + "7".repeat(32);
    const configuration = provider(backendId, "Task engine", { runtimes: [runtimeConfiguration({ backendId, keyless: false })] });
    const snapshot = {
      ...base,
      backends: [{ id: backendId, name: "Original", version: "1", health: "healthy" as const, capabilities: new Map() }],
      providers: [providerRuntime(configuration, { backendId, ownerManaged: false, authenticationState: "authenticated" })],
      models: ["default", "chosen", "disabled"].map(id => ({
        ...catalogModel(backendId, id, "Engine " + id), backendId, routingEnabled: id === "chosen"
      })),
      settings: { ...base.settings, backendSettings: [{ backendId, enabled: true, permissionMode: "ask" as const, planMode: false,
        modelAccess: { disabledProviderIds: [], disabledModels: [{ providerId: backendId, modelId: "disabled" }] } }] }
    };
    const updateBackendSettings = vi.fn(async () => undefined);
    const controller = { refreshProviderModels: vi.fn(async () => undefined), updateBackendSettings, state: {
      activeProfile: { id: "profile-one", serverId: "orchestrator-one", name: "Orchestrator", origin: "https://orchestrator.invalid" },
      preferences: { locale: "en" }, snapshot
    } } as unknown as AppController;
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(<ProviderSettings controller={controller} snapshot={snapshot}
      runAction={(_key, action) => { void action(); }} t={(key, values) => translate("en", key, values)} />));
    expect(container.textContent).toContain(translate("en", "settings.restrictedEngineDefault"));
    const disabled = required(container.querySelector(".provider-model-group--disabled"));
    expect(disabled.textContent).toContain("Engine disabled");
    expect(disabled.textContent).not.toContain("Engine default");
    const enable = [...disabled.querySelectorAll("button")].find(button => button.textContent === "Enable all");
    await act(async () => { required(enable ?? null).click(); await Promise.resolve(); });
    expect(updateBackendSettings).toHaveBeenCalledExactlyOnceWith(backendId, {
      modelAccessUpdate: { providerId: backendId, modelId: "disabled", enabled: true }
    });
  });

  it("keeps the recovery action for a disabled model that is no longer in the catalog", async () => {
    const base = emptySnapshot();
    const configuration = provider("provider", "Provider", { runtimes: [runtimeConfiguration({ keyless: false })] });
    const snapshot = {
      ...base,
      backends: [{ id: "backend-provider-catalog", name: "Runtime", version: "1", health: "healthy" as const, capabilities: new Map() }],
      providers: [providerRuntime(configuration, { ownerManaged: false, authenticationState: "authenticated" })],
      models: [],
      settings: {
        ...base.settings,
        backendSettings: [{
          backendId: "backend-provider-catalog",
          enabled: true,
          permissionMode: "ask" as const,
          planMode: false,
          modelAccess: {
            disabledProviderIds: [],
            disabledModels: [{ providerId: "provider", modelId: "retired-model" }]
          }
        }]
      }
    };
    const updateBackendSettings = vi.fn(async () => undefined);
    const controller = {
      refreshProviderModels: vi.fn(async () => undefined),
      updateBackendSettings,
      state: {
        activeProfile: { id: "profile-one", serverId: "orchestrator-one", name: "Orchestrator", origin: "https://orchestrator.invalid" },
        preferences: { locale: "en" },
        snapshot
      }
    } as unknown as AppController;
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(<ProviderSettings
      controller={controller}
      snapshot={snapshot}
      runAction={(_key, action) => { void action(); }}
      t={(key, values) => translate("en", key, values)}
    />));

    expect(container.querySelector(".provider-model-group--disabled")?.textContent).toContain("1");
    const enableAll = [...container.querySelectorAll<HTMLButtonElement>(".provider-model-group--disabled button")]
      .find((button) => button.textContent === "Enable all");
    await act(async () => { required(enableAll ?? null).click(); await Promise.resolve(); });
    expect(updateBackendSettings).toHaveBeenCalledWith("backend-provider-catalog", {
      modelAccessUpdate: { providerId: "provider", modelId: "retired-model", enabled: true }
    });
  });

  it("moves a logical model to disabled when any runtime route is disabled", async () => {
    const base = emptySnapshot();
    const configuration = provider("shared-provider", "Shared Provider", {
      runtimes: ["backend-a", "backend-b"].map((backendId) => runtimeConfiguration({ backendId, keyless: false }))
    });
    const snapshot = {
      ...base,
      backends: [
        { id: "backend-a", name: "Runtime A", version: "1", health: "healthy" as const, capabilities: new Map() },
        { id: "backend-b", name: "Runtime B", version: "1", health: "healthy" as const, capabilities: new Map() }
      ],
      providers: [
        providerRuntime(configuration, { backendId: "backend-a", ownerManaged: true, authenticationState: "authenticated" }),
        providerRuntime(configuration, { backendId: "backend-b", ownerManaged: true, authenticationState: "authenticated" })
      ],
      models: [
        { ...catalogModel("shared-provider", "shared-model", "Shared model"), backendId: "backend-a", routingEnabled: true, contextWindow: 1_000_000, metadata: { contextWindowSource: "estimated" as const } },
        { ...catalogModel("shared-provider", "shared-model", "Shared model"), backendId: "backend-b", routingEnabled: false }
      ],
      settings: { ...base.settings, providers: [configuration] }
    };
    const updateBackendSettings = vi.fn(async () => undefined);
    const controller = {
      refreshProviderModels: vi.fn(async () => undefined),
      getModelWorkingContext: vi.fn(),
      updateBackendSettings,
      state: {
        activeProfile: { id: "profile-one", serverId: "orchestrator-one", name: "Orchestrator", origin: "https://orchestrator.invalid" },
        preferences: { locale: "en" },
        snapshot
      }
    } as unknown as AppController;
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(<ProviderSettings
      controller={controller}
      snapshot={snapshot}
      runAction={(_key, action) => { void action(); }}
      t={(key, values) => translate("en", key, values)}
    />));

    expect(container.querySelectorAll(".provider-model-group--disabled .provider-model-row")).toHaveLength(1);
    expect(container.querySelectorAll(".provider-model-row [role=switch]")).toHaveLength(0);
    const catalog = required(container.querySelector<HTMLElement>(".provider-model-group--disabled .provider-model-row__context"));
    expect(catalog.textContent).toBe("—");
    expect(catalog.title).toBe("Model catalog · Context window tokens\nRuntime A: 1,000,000 · Estimated\nRuntime B: 128,000 · Source not declared");
    expect(controller.getModelWorkingContext).not.toHaveBeenCalled();
    expect(updateBackendSettings).not.toHaveBeenCalled();
    await act(async () => { required(container.querySelector<HTMLButtonElement>(".provider-model-row__enable")).click(); await Promise.resolve(); });
    expect(updateBackendSettings).toHaveBeenCalledTimes(2);
    expect(updateBackendSettings).toHaveBeenCalledWith("backend-a", { modelAccessUpdate: { providerId: "shared-provider", modelId: "shared-model", enabled: true } });
    expect(updateBackendSettings).toHaveBeenCalledWith("backend-b", { modelAccessUpdate: { providerId: "shared-provider", modelId: "shared-model", enabled: true } });
  });

  it("keeps the enabled TokenHub media groups and settings actions separate from conversation models", async () => {
    const base = emptySnapshot(), backendId = "pi", providerId = "personal", video = "wand-vega-video-1.0-rtc";
    const config = provider(providerId, "Personal", { runtimes: [runtimeConfiguration({ backendId, keyless: false, credentialId: "saved",
      compatibility: "openaiCompletions", endpoint: "https://tokenhub.tencentmaas.com/v1", catalogPresetId: "tencent-tokenhub",
      models: [configuredModel("hy4-flash", "Chat")] })] });
    const runtime = providerRuntime(config, { backendId, compatibility: "openaiCompletions", authenticationState: "authenticated",
      endpoint: config.runtimes[0]!.endpoint, capabilities: new Set(["provider.tokenhub_media"]) });
    const snapshot = { ...base, providers: [runtime], backends: [{ ...managedBackend(), id: backendId }],
      models: [{ ...catalogModel(providerId, "hy4-flash", "Chat"), backendId }],
      settings: { ...base.settings, providers: [config], backendSettings: [{ backendId, enabled: true, permissionMode: "ask" as const, planMode: false,
        modelAccess: { disabledProviderIds: [], disabledModels: [{ providerId, modelId: video }] } }] } };
    const updateBackendSettings = vi.fn(async () => undefined);
    const controller = { refreshProviderModels: vi.fn(async () => undefined), updateBackendSettings, state: {
      activeProfile: { id: "profile-one", serverId: "orchestrator-one", name: "Orchestrator", origin: "https://orchestrator.invalid" },
      preferences: { locale: "en" }, effectiveLocale: "en", snapshot
    } } as unknown as AppController;
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    roots.push(root);
    const render = async (item: ProviderRuntimeView) => act(async () => root.render(<ProviderSettings controller={controller}
      snapshot={{ ...snapshot, providers: [item] }} runAction={(_key, action) => { void action(); }} t={(key, values) => translate("en", key, values)} />));
    await render(runtime);
    const groups = [...container.querySelectorAll<HTMLElement>(".provider-model-group--capability")];
    expect(groups).toHaveLength(3);
    for (const [index, title] of ["Image generation", "Video generation", "Audio generation"].entries()) {
      const heading = required(groups[index]!.querySelector<HTMLButtonElement>(".provider-model-group__heading"));
      expect(heading.textContent).toContain(title);
      await act(async () => heading.click());
      expect(groups[index]!.querySelectorAll(".provider-model-row")).toHaveLength([5, 6, 1][index]!);
    }
    expect(container.querySelectorAll(".provider-model-group--capability [role=switch]")).toHaveLength(0);
    expect(container.querySelectorAll(".provider-model-group--disabled .provider-model-row")).toHaveLength(0);
    expect(container.querySelectorAll(".provider-model-row [role=switch]")).toHaveLength(1);
    await act(async () => {
      required(container.querySelector<HTMLButtonElement>('[aria-label="Enable This Model WAND-Vega-Video-1.0-RTC"]')).click();
      required(container.querySelector<HTMLButtonElement>('[aria-label="Disable model MiniMax-Speech-2.8-HD"]')).click();
    });
    expect(updateBackendSettings).toHaveBeenCalledWith(backendId, { modelAccessUpdate: { providerId, modelId: video, enabled: true } });
    expect(updateBackendSettings).toHaveBeenCalledWith(backendId, { modelAccessUpdate: { providerId, modelId: "minimax-speech-2.8-hd", enabled: false } });
    expect(config.runtimes[0]?.models.map(item => item.modelId)).toEqual(["hy4-flash"]);
    await render({ ...runtime, capabilities: new Set() });
    expect(container.querySelectorAll(".provider-model-group--capability")).toHaveLength(0);
    expect(container.textContent).not.toContain("Seedream");
  });

  it("separates capability-only and disabled models from picker visibility", async () => {
    const base = emptySnapshot();
    const configuration = provider("provider", "Provider", { runtimes: [runtimeConfiguration({ keyless: false })] });
    const snapshot = {
      ...base,
      backends: [{ id: "backend-provider-catalog", name: "Runtime", version: "1", health: "healthy" as const, capabilities: new Map() }],
      providers: [providerRuntime(configuration, { ownerManaged: false, authenticationState: "authenticated" })],
      models: [
        { ...catalogModel("provider", "disabled-model", "Disabled model"), routingEnabled: false },
        { ...catalogModel("provider", "image-model", "Image model"), outputModalities: ["image" as const], routingEnabled: true }
      ]
    };
    const updateBackendSettings = vi.fn(async () => undefined);
    const controller = {
      refreshProviderModels: vi.fn(async () => undefined),
      updateBackendSettings,
      state: {
        activeProfile: { id: "profile-one", serverId: "orchestrator-one", name: "Orchestrator", origin: "https://orchestrator.invalid" },
        preferences: { locale: "en" },
        snapshot
      }
    } as unknown as AppController;
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(<ProviderSettings
      controller={controller}
      snapshot={snapshot}
      runAction={(_key, action) => { void action(); }}
      t={(key, values) => translate("en", key, values)}
    />));

    expect(container.textContent).toContain("Image generation");
    expect(container.textContent).toContain("Disabled");
    expect(container.querySelectorAll(".provider-model-row [role=switch]")).toHaveLength(0);
    await act(async () => required(container.querySelector<HTMLButtonElement>(".provider-model-group--capability > .provider-model-group__heading")).click());
    expect(container.textContent).toContain("Image model");
    expect(container.querySelectorAll(".provider-model-group--capability [role=switch]")).toHaveLength(0);

    const enableModel = required(container.querySelector<HTMLButtonElement>(".provider-model-group--disabled .provider-model-row__enable"));
    expect(enableModel.textContent).toBe("Enable This Model");
    await act(async () => { enableModel.click(); await Promise.resolve(); });
    expect(updateBackendSettings).toHaveBeenCalledWith("backend-provider-catalog", {
      modelAccessUpdate: { providerId: "provider", modelId: "disabled-model", enabled: true }
    });
  });

  it("shows authoritative account windows, plan, and credits without inventing unknown totals", async () => {
    const refreshProviderAccountUsage = vi.fn(async () => undefined);
    const base = emptySnapshot();
    const configured = provider("subscription", "Subscription");
    const snapshot = {
      ...base,
      providers: [{
        backendId: "backend-provider-catalog",
        id: configured.id,
        name: configured.name,
        kind: "subscription" as const,
        compatibility: "openaiChat" as const,
        authenticationState: "authenticated" as const,
        endpoint: "",
        ownerManaged: true,
        supportsLogin: true,
        loginMethods: ["subscription" as const],
        supportsLogout: true,
        supportsRefresh: true,
        credentialSurfaces: [],
        capabilities: new Set(["provider.account_usage"]),
        accountUsage: {
          primaryWindow: { usedPercent: 42, windowMinutes: 300, resetAt: Date.now() + 3_600_000, capacity: { status: "warming" as const, sampleCount: 1, observedDeltaPercent: 4, requiredDeltaPercent: 10, currentWindowUsd: 3, currentWindowTokens: 1000, updatedAt: Date.now() } },
          secondaryWindow: { usedPercent: 75.5, windowMinutes: 10_080, resetAt: Date.now() + 7_200_000, capacity: { status: "ready" as const, fullUsd: 200, remainingUsd: 49, fullTokens: 40_000_000, remainingTokens: 9_800_000,
    sampleCount: 4, observedDeltaPercent: 28, requiredDeltaPercent: 10, currentWindowUsd: 100, currentWindowTokens: 20_000_000,
    cacheReadRatio: 0.8, updatedAt: Date.now() } },
          limitReached: true,
          planType: "pro",
          credits: { hasCredits: false, unlimited: false, balance: "4.50" },
          resetCredits: { availableCount: 3, earliestExpiryAt: Date.now() + 86_400_000 },
          modelWindows: [{ modelId: "scoped-model", displayName: "Scoped model", window: { usedPercent: 30, windowMinutes: 10_080 } }],
          extraUsage: { enabled: true, usedCredits: 20, monthlyLimit: 100 },
          observedAt: Date.now()
        }
      }],
      settings: { ...base.settings, providers: [{ ...configured, kind: "subscription" as const }] }
    };
    const controller = {
      refreshProviderModels: vi.fn(async () => undefined),
      refreshProviderAccountUsage,
      state: {
        effectiveLocale: "en",
        activeProfile: { id: "profile-one", serverId: "orchestrator-one", name: "Orchestrator", origin: "https://orchestrator.invalid" },
        preferences: { locale: "en" },
        snapshot
      }
    } as unknown as AppController;
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(<ProviderSettings
      controller={controller}
      snapshot={snapshot}
      runAction={() => undefined}
      t={(key, values) => translate("en", key, values)}
    />));

    expect(container.textContent).toContain("Plan pro");
    expect(container.textContent).toContain("Account limit reached");
    expect(container.textContent).toContain("Primary window · 42% used · 300 min window");
    expect(container.textContent).toContain("Secondary window · 75.5% used · 10,080 min window");
    expect(container.querySelector(".provider-account-usage .danger-text")?.textContent).toBe("Credits 4.50 · No credits available");
    expect(container.textContent).toContain("Scoped model · 30% used · 10,080 min window");
    expect(container.textContent).toContain("3 reset credits available");
    expect(container.textContent).toContain("Extra usage enabled · 20 credits used · Monthly limit 100 credits");
    expect(container.textContent).not.toContain("0/0");
    const accountUsage = required(container.querySelector<HTMLElement>('[aria-label="Provider account usage"]'));
    expect(accountUsage.classList.contains("provider-account-usage")).toBe(true);
    expect(accountUsage.textContent).toContain("~$49");
    expect(accountUsage.textContent).toContain("~$200");
    expect(accountUsage.textContent).toContain("40M");
    expect(accountUsage.textContent).toContain("4 local samples");
    expect(accountUsage.textContent).toContain("80% cache reads");
    expect(refreshProviderAccountUsage).toHaveBeenCalledOnce();
    expect(refreshProviderAccountUsage).toHaveBeenCalledWith("backend-provider-catalog", "subscription");

    await act(async () => root.render(<ProviderSettings
      controller={controller}
      snapshot={snapshot}
      runAction={() => undefined}
      t={(key, values) => translate("en", key, values)}
    />));
    expect(refreshProviderAccountUsage).toHaveBeenCalledOnce();
  });

  it("mounts the credential vault from its deep link and confirms destructive deletion", async () => {
    const base = emptySnapshot();
    const credential = {
      id: "credential-one",
      name: "Primary key",
      kind: "apiKey" as const,
      providerId: "",
      configured: true
    };
    const snapshot = {
      ...base,
      settings: { ...base.settings, credentials: [credential] }
    };
    const deleteCredential = vi.fn(async () => undefined);
    const controller = {
      refreshProviderModels: vi.fn(async () => undefined),
      deleteCredential,
      state: {
        activeProfile: { id: "profile-one", serverId: "orchestrator-one", name: "Orchestrator", origin: "https://orchestrator.invalid" },
        preferences: { locale: "en" },
        snapshot
      }
    } as unknown as AppController;
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    window.history.replaceState(null, "", "#/settings/providers/credentials");
    await act(async () => root.render(<ProviderSettings
      controller={controller}
      snapshot={snapshot}
      initialView="credentials"
      runAction={(_key, action) => { void action(); }}
      t={(key, values) => translate("en", key, values)}
    />));

    expect(container.querySelector('.provider-master-row[aria-current="true"]')?.textContent).toContain("Credentials");
    expect(container.querySelector(".provider-vault-header")?.textContent).toContain("Add credential");
    expect(container.querySelector(".provider-detail__scroll.provider-vault")).not.toBeNull();
    expect(container.textContent).toContain("Primary key");
    expect(document.body.querySelector(".modal")).toBeNull();

    await act(async () => required(container.querySelector<HTMLButtonElement>(".provider-vault-header button")).click());
    expect(document.body.querySelector(".credential-editor-modal .modal__header .provider-flow-header-back")).not.toBeNull();
    expect(document.body.querySelector(".credential-editor-modal .modal__body .provider-flow-header-back")).toBeNull();
    await act(async () => required(document.body.querySelector<HTMLButtonElement>(".credential-editor-modal .provider-flow-header-back")).click());
    expect(document.body.querySelector(".credential-editor-modal")).toBeNull();

    await act(async () => required(container.querySelector<HTMLButtonElement>('[aria-label="Delete Primary key"]')).click());
    expect(document.body.textContent).toContain("Delete Primary key?");
    expect(deleteCredential).not.toHaveBeenCalled();

    const confirm = [...document.body.querySelectorAll<HTMLButtonElement>(".modal__actions button")]
      .find((button) => button.textContent === "Delete");
    await act(async () => {
      required(confirm ?? null).click();
      await Promise.resolve();
    });
    expect(deleteCredential).toHaveBeenCalledOnce();
    expect(deleteCredential).toHaveBeenCalledWith("credential-one");

    await act(async () => required(container.querySelector<HTMLButtonElement>(".provider-detail__mobile-back")).click());
    expect(window.location.hash).toBe("#/settings/providers");
  });

  it("allows disconnecting credentials from a custom provider while keeping its configuration and testing its live connection", async () => {
    const base = emptySnapshot();
    const custom = provider("custom-relay", "Custom Relay", {
      kind: "customEndpoint",
      enabled: true,
      runtimes: [runtimeConfiguration({
        backendId: "backend-codex",
        credentialId: "cred-custom-1",
        environmentName: "JOKO_CUSTOM_KEY",
        models: [configuredModel("gpt-5.4", "GPT-5.4")]
      })]
    });
    const snapshot = {
      ...base,
      providers: [providerRuntime(custom, {
        backendId: "backend-codex",
        authenticationState: "authenticated",
        supportsLogin: false,
        supportsLogout: true,
        supportsModelRefresh: true
      })],
      settings: { ...base.settings, providers: [custom] }
    };
    const logoutProvider = vi.fn(async () => undefined);
    const testProviderConnection = vi.fn(async () => ({
      ok: true,
      code: "ok",
      httpStatus: 200,
      latencyMs: 42,
      detail: "",
      modelId: "gpt-5.4"
    }));
    const controller = {
      ...controllerFor(snapshot),
      logoutProvider,
      testProviderConnection
    } as unknown as AppController;
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(<ProviderSettings
      controller={controller}
      snapshot={snapshot}
      runAction={(_key, action) => { void action(); }}
      t={(key, values) => translate("en", key, values)}
    />));

    const testButton = required(container.querySelector<HTMLButtonElement>('[data-testid="provider-test-connection"]'));
    await act(async () => { testButton.click(); await Promise.resolve(); });
    expect(testProviderConnection).toHaveBeenCalledWith("backend-codex", "custom-relay");
    expect(container.textContent).toContain("42 ms");

    const disconnect = required(container.querySelector<HTMLButtonElement>('[aria-label="Remove Custom Relay"]'));
    await act(async () => disconnect.click());
    expect(document.body.textContent).toContain("Remove Custom Relay?");
    expect(logoutProvider).not.toHaveBeenCalled();

    const confirm = required(document.body.querySelector<HTMLButtonElement>(".modal .button--danger"));
    await act(async () => { confirm.click(); await Promise.resolve(); });
    expect(logoutProvider).toHaveBeenCalledWith("backend-codex", "custom-relay");
  });

  it("scans, edits, and confirms local third-party provider imports without exposing secrets", async () => {
    const base = emptySnapshot();
    const scan = vi.fn(async () => ({
      items: [
        {
          importId: "imp-claude",
          source: "claude-code",
          name: "Claude Code",
          endpoints: [{
            agent: "claude-code",
            protocol: "anthropic-messages",
            baseUrl: "https://relay.example.com/",
            hasCredential: true,
            modelCount: 1,
            modelIds: ["claude-sonnet-4-6"]
          }]
        },
        {
          importId: "imp-alma",
          source: "alma",
          name: "Alma Copilot",
          issue: "unsupported",
          endpoints: []
        }
      ],
      sources: [
        { source: "claude-code" },
        { source: "codex", issue: "missing" },
        { source: "alma" }
      ]
    }));
    const edit = vi.fn(async () => ({
      importId: "imp-claude",
      source: "claude-code",
      name: "Claude Code",
      endpoints: []
    }));
    const confirm = vi.fn(async () => ({
      importId: "imp-claude",
      providerId: "local-claude-code",
      displayName: "Claude Code",
      backendIds: ["claude-code"]
    }));
    const cancel = vi.fn(async () => undefined);
    const controller = {
      ...controllerFor(base),
      localProviderImport: { scan, edit, confirm, cancel }
    } as unknown as AppController;
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(<ProviderSettings
      controller={controller}
      snapshot={base}
      runAction={(_key, action) => { void action(); }}
      t={(key, values) => translate("en", key, values)}
    />));

    const openBtn = required(container.querySelector<HTMLButtonElement>('[data-testid="local-provider-import-open"]'));
    await act(async () => { openBtn.click(); await Promise.resolve(); });
    expect(scan).toHaveBeenCalledOnce();
    expect(document.body.textContent).toContain("Claude Code");
    expect(document.body.textContent).toContain("Alma Copilot");
    expect(document.body.textContent).toContain("Unsupported authentication or configuration");

    const confirmBtn = required(document.body.querySelector<HTMLButtonElement>('[data-testid="local-provider-import-confirm"]'));
    await act(async () => { confirmBtn.click(); await Promise.resolve(); });
    expect(confirm).toHaveBeenCalledWith("imp-claude");
    expect(cancel).toHaveBeenCalledWith("imp-alma");
  });
});

const model: ModelView = {
  backendId: "backend-provider-catalog",
  providerId: "provider",
  providerName: "Provider",
  modelId: "reasoner",
  name: "Reasoner",
  available: true,
  supportsImages: false,
  inputModalities: ["text"],
  outputModalities: ["text"],
  supportsFast: true,
  efforts: ["low", "high"],
  contextWindow: 128_000,
  maximumOutputTokens: 8_192,
  inputCostMicrosPerMillion: 100,
  outputCostMicrosPerMillion: 300,
  currencyCode: "USD"
};

function provider(id: string, name: string, overrides: Partial<ProviderConfigurationView> = {}): ProviderConfigurationView {
  return {
    id,
    name,
    kind: "customEndpoint" as const,
    enabled: true,
    revision: 1n,
    runtimes: [runtimeConfiguration()],
    ...overrides
  };
}

function runtimeConfiguration(overrides: Partial<ProviderRuntimeConfigurationView> = {}): ProviderRuntimeConfigurationView {
  return {
    backendId: "backend-provider-catalog", compatibility: "openaiChat", endpoint: "https://provider.invalid/v1",
    credentialId: "", keyless: true, authHeader: false, environmentName: "", credentialOrigin: "", headers: [], models: [],
    ...overrides
  };
}

function managedBackend(): BackendView {
  return {
    id: "catalog", name: "Managed runtime", version: "1", health: "healthy",
    capabilities: new Map([["provider.managed_catalog", { name: "provider.managed_catalog", supported: true, options: [] }]]),
    providerRuntimeSupport: { protocols: ["openaiChat"], fields: ["headers", "authHeader", "keyless", "modelLimits", "modelCosts", "modelInputModalities", "modelThinkingLevels"] }
  };
}

function providerRuntime(
  configuration: ProviderConfigurationView,
  overrides: Partial<ProviderRuntimeView> = {}
): ProviderRuntimeView {
  return {
    backendId: "backend-provider-catalog",
    id: configuration.id,
    name: configuration.name,
    kind: configuration.kind,
    compatibility: "openaiChat",
    authenticationState: "unknown",
    endpoint: "https://provider.invalid/v1",
    ownerManaged: true,
    supportsLogin: false,
    supportsLogout: false,
    supportsRefresh: false,
    supportsModelRefresh: false,
    capabilities: new Set<string>(),
    ...overrides,
    credentialSurfaces: overrides.credentialSurfaces ?? [],
    loginMethods: overrides.loginMethods ?? (configuration.kind === "apiKey"
      ? ["apiKey"]
      : configuration.kind === "subscription"
        ? ["subscription"]
        : configuration.kind === "oauth" ? ["oauthBrowser", "deviceCode"] : [])
  };
}

function configuredModel(modelId: string, name: string): ProviderModelConfigurationView {
  return {
    modelId,
    name,
    reasoning: false,
    inputModalities: ["text"],
    contextWindowTokens: 32_000,
    maximumOutputTokens: 4_096,
    inputCostMicrosPerMillion: 0,
    outputCostMicrosPerMillion: 0,
    cacheReadCostMicrosPerMillion: 0,
    cacheWriteCostMicrosPerMillion: 0,
    thinkingLevels: [],
    supportsFastMode: false
  };
}

function catalogModel(providerId: string, modelId: string, name: string): ModelView {
  return {
    ...model,
    providerId,
    providerName: providerId,
    modelId,
    name
  };
}

function controllerFor(snapshot: ReturnType<typeof emptySnapshot>): AppController {
  return {
    refreshProviderModels: vi.fn(async () => undefined),
    state: {
      connectionState: "connected",
      connectionGeneration: 1,
      activeProfile: { id: "profile-one", serverId: "orchestrator-one", name: "Orchestrator", origin: "https://orchestrator.invalid" },
      preferences: { locale: "en" },
      effectiveLocale: "en",
      snapshot
    }
  } as unknown as AppController;
}

function managedRepositoryRuntime(): ManagedModelRuntimeView {
  return { id: "repository-runtime", name: "Repository runtime", state: "absent", source: "none", capabilities: { canInstall: true, canCancelInstall: false, canStart: true, canListModels: true, canPullModels: true, canDeleteModels: false, canPausePulls: true, canResumePulls: true, canCancelPulls: true, supportsCustomModels: true, supportsCuratedCatalog: true, supportsModelPreflight: true, canConfigure: true, canStop: false, canRestart: false, supportsRepositoryModels: true, startupPolicy: "onUse" }, installPreflight: { allowed: true, memory: "sufficient", disk: "sufficient", requiredDiskBytes: 1_024 }, installedModels: [], catalog: [], transfers: [], providerRoutes: [], revision: 1n };
}

function providerNames(container: HTMLElement): (string | null)[] {
  return [...container.querySelectorAll<HTMLElement>(".provider-order-list .provider-master-row strong")]
    .map((name) => name.textContent);
}

async function setControlValue(control: HTMLInputElement, value: string): Promise<void> {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(control, value);
    control.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function required<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("Expected rendered value.");
  return value;
}
