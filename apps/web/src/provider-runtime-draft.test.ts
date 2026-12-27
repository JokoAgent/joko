import { describe, expect, it } from "vitest";
import type { BackendView, ProviderRuntimeConfigurationView } from "./model.js";
import { emptyProviderRuntime, providerCredentialBindingsValid, providerEndpointOrigin, providerTransferDifferences, transferProviderRuntime } from "./provider-runtime-draft.js";

const sourceBackend: BackendView = { id: "writer", name: "Writer", version: "1", health: "healthy", capabilities: new Map(),
  providerRuntimeSupport: { protocols: ["openaiResponses", "openaiChat"], fields: ["requestPath", "modelsEndpoint", "headers", "keyless", "authHeader", "modelLimits", "modelCompatibility", "modelInputModalities"] } };
const targetBackend: BackendView = { ...sourceBackend, id: "reader", name: "Reader",
  providerRuntimeSupport: { protocols: ["openaiResponses"], fields: ["headers", "keyless", "authHeader", "modelCompatibility"] } };
function route(backend: BackendView, patch: Partial<ProviderRuntimeConfigurationView> = {}): ProviderRuntimeConfigurationView {
  const empty = emptyProviderRuntime(backend);
  return { ...empty, endpoint: "https://new.example/v1", credentialId: "source-key", credentialOrigin: "https://new.example", environmentName: "ROUTE_KEY",
    models: [{ ...empty.models[0]!, modelId: "model", name: "Model" }], ...patch };
}

describe("Provider runtime draft transfer", () => {
  it("keeps a deferred tools declaration on its own Backend and exact destination route", () => {
    const claude: BackendView = { ...sourceBackend, providerRuntimeSupport: { protocols: ["anthropic", "openaiResponses"],
      fields: ["deferredTools", "requestPath", "modelEndpoint"] } };
    const second = { ...claude, id: "second" };
    const source = route(claude, { supportsDeferredTools: true, requestPath: "/tenant/messages" });
    const target = route(second, { requestPath: source.requestPath });
    expect(transferProviderRuntime(source, target, claude, second, ["endpoint"]).supportsDeferredTools).toBe(false);
    const enabled = { ...target, supportsDeferredTools: true };
    expect(transferProviderRuntime(source, enabled, claude, second, ["models"]).supportsDeferredTools).toBe(true);
    for (const changed of [{ ...source, requestPath: "/other/messages" }, { ...source, endpoint: source.endpoint + "/other" },
      { ...source, compatibility: "openaiResponses" as const }]) {
      expect(transferProviderRuntime(changed, enabled, claude, second, ["endpoint"]).supportsDeferredTools).toBe(false);
    }
    const override = { ...source, models: source.models.map(model => ({ ...model, endpoint: source.endpoint + "/other" })) };
    expect(transferProviderRuntime(override, enabled, claude, second, ["models"]).supportsDeferredTools).toBe(false);
  });

  it("carries an explicitly selected speech purpose between runtime drafts without changing destination credentials", () => {
    const original = route(sourceBackend);
    const source = { ...original, models: original.models.map(model => ({ ...model, mode: "audio_speech" })) };
    const target = route(targetBackend, { credentialId: "target-key", models: [] });
    const copied = transferProviderRuntime(source, target, sourceBackend, targetBackend, ["models"]);
    expect(copied.models[0]).toMatchObject({ modelId: "model", mode: "audio_speech", contextWindowTokens: 0 });
    expect(copied.credentialId).toBe("target-key");
    expect(original.models[0]?.mode).toBeUndefined();
  });

  it.each([undefined, false])("keeps a copied discovery estimate off the destination declaration (%s)", verified => {
    const initial = route(sourceBackend);
    const source = { ...initial, models: [{ ...initial.models[0]!, contextWindowTokens: 128_000,
      contextWindowVerified: verified, inheritedFields: ["contextWindowTokens"] as const }] };
    const target = route(sourceBackend, { models: [{ ...initial.models[0]!, contextWindowTokens: 512_000 }] });
    const copied = transferProviderRuntime(source, target, sourceBackend, sourceBackend, ["models"]);
    expect(copied.models[0]?.contextWindowTokens).toBe(512_000);
    const fresh = transferProviderRuntime(source, { ...target, models: [] }, sourceBackend, sourceBackend, ["models"]);
    expect(fresh.models[0]?.contextWindowTokens).toBe(0);
  });

  it("copies selected model facts as explicit values while preserving untouched inheritance in the destination", () => {
    const source = route(sourceBackend);
    const target = route(sourceBackend, { models: [{ ...source.models[0]!, name: "Old", inheritedFields: ["name", "contextWindowTokens", "supportsFastMode"] }] });
    const copied = transferProviderRuntime(source, target, sourceBackend, sourceBackend, ["models"]);
    expect(copied.models[0]).toMatchObject({ name: "Model", contextWindowTokens: source.models[0]!.contextWindowTokens,
      inheritedFields: ["supportsFastMode"] });
    expect(target.models[0]!.inheritedFields).toEqual(["name", "contextWindowTokens", "supportsFastMode"]);
  });

  it("transfers an unsupported model protocol through the destination Backend's same-product interface", () => {
    const claude: BackendView = { ...sourceBackend, id: "claude-code",
      providerRuntimeSupport: { protocols: ["anthropic"], fields: ["modelEndpoint"] } };
    const codex: BackendView = { ...targetBackend, id: "codex",
      providerRuntimeSupport: { protocols: ["openaiResponses", "openaiCompletions"], fields: ["modelEndpoint"] } };
    const base = "https://openrouter.ai/api";
    const original = route(claude, { endpoint: base, credentialOrigin: "https://openrouter.ai", catalogPresetId: "openrouter" });
    const source = { ...original, models: [{ ...original.models[0]!, compatibility: "anthropic" as const,
      modelId: "deepseek/deepseek-v4-pro", name: "My model", supportsTools: false }] };
    const target = route(codex, { endpoint: base + "/v1", credentialOrigin: "https://openrouter.ai", credentialId: "codex-key", models: [] });
    expect(providerTransferDifferences(source, target, claude, codex)).toEqual(expect.arrayContaining([
      { field: "endpoint", state: "incompatible" }, { field: "models", state: "empty" }, { field: "authentication", state: "conflict" }
    ]));
    const copied = transferProviderRuntime(source, target, claude, codex, ["models"]);
    expect(copied).toMatchObject({ backendId: "codex", endpoint: target.endpoint, credentialId: "codex-key", compatibility: "openaiResponses",
      models: [{ modelId: "deepseek/deepseek-v4-pro", name: "My model", supportsTools: false, compatibility: undefined, endpoint: undefined }] });
    expect(source.models[0]!.compatibility).toBe("anthropic");

    const sameOrigin = { ...target, endpoint: base, compatibility: "openaiCompletions" as const };
    expect(transferProviderRuntime(source, sameOrigin, claude, codex, ["models"]).models[0])
      .toMatchObject({ compatibility: "openaiResponses", endpoint: base + "/v1" });

    for (const blocked of [
      { ...target, endpoint: "https://other.example/api/v1" },
      { ...target, endpoint: base + "/custom" },
      { ...target, requestPath: "/custom/chat" },
      { ...target, catalogPresetId: "opencode-go" }
    ]) {
      expect(providerTransferDifferences(source, blocked, claude, codex)).toContainEqual({ field: "models", state: "incompatible" });
      expect(() => transferProviderRuntime(source, blocked, claude, codex, ["models"])).toThrow(/unavailable/u);
    }
    expect(providerTransferDifferences({ ...source, models: [{ ...source.models[0]!, endpoint: base + "/custom" }] }, target, claude, codex))
      .toContainEqual({ field: "models", state: "incompatible" });
  });

  it("keeps endpoint fields together and transfers only supported model declarations", () => {
    const source = route(sourceBackend, { requestPath: "/responses" });
    const target = route(targetBackend, { endpoint: "", credentialId: "", credentialOrigin: "", models: [] });
    expect(providerTransferDifferences(source, target, sourceBackend, targetBackend)).toContainEqual({ field: "endpoint", state: "incompatible" });
    expect(() => transferProviderRuntime(source, target, sourceBackend, targetBackend, ["endpoint"])).toThrow(/unavailable/u);
    const copied = transferProviderRuntime(source, target, sourceBackend, targetBackend, ["models"]);
    expect(copied.models[0]).toMatchObject({ modelId: "model", contextWindowTokens: 0, maximumOutputTokens: 0, inputModalities: ["text"] });
    const override = { ...source, models: [{ ...source.models[0]!, compatibility: "openaiChat" as const }] };
    expect(providerTransferDifferences(override, target, sourceBackend, targetBackend)).toContainEqual({ field: "models", state: "incompatible" });
    expect(() => transferProviderRuntime(override, target, sourceBackend, targetBackend, ["models"])).toThrow(/unavailable/u);
    for (const endpoint of ["https://user:secret@new.example", "https://new.example?key=secret", "http://external.example"]) {
      expect(providerEndpointOrigin(endpoint)).toBeUndefined();
      expect(providerTransferDifferences({ ...source, endpoint }, target, sourceBackend, sourceBackend)).toContainEqual({ field: "endpoint", state: "incompatible" });
    }
    expect(providerTransferDifferences({ ...source, requestPath: "/responses?key=secret" }, target, sourceBackend, sourceBackend)).toContainEqual({ field: "endpoint", state: "incompatible" });
  });

  it("requires separate credential selections and retires authority when the endpoint origin changes", () => {
    const source = route(sourceBackend, { headers: [{ headerName: "X-Route-Key", credentialId: "source-header", environmentName: "ROUTE_HEADER" }] });
    const target = route(sourceBackend, { backendId: "reader", endpoint: "https://old.example/v1", credentialId: "old-key", credentialOrigin: "https://old.example",
      headers: [{ headerName: "X-Old", credentialId: "old-header", environmentName: "OLD_HEADER" }], modelsEndpoint: "https://old.example/models" });
    expect(() => transferProviderRuntime(source, target, sourceBackend, sourceBackend, ["authentication"])).toThrow(/endpoint/u);
    const endpointOnly = transferProviderRuntime(source, target, sourceBackend, sourceBackend, ["endpoint"]);
    expect(endpointOnly).toMatchObject({ endpoint: source.endpoint, credentialId: "", credentialOrigin: "", headers: [] });
    expect(endpointOnly.modelsEndpoint).toBeUndefined();
    const authorized = transferProviderRuntime(source, target, sourceBackend, sourceBackend, ["endpoint", "authentication"]);
    expect(authorized).toMatchObject({ credentialId: "source-key", credentialOrigin: "https://new.example", headers: [] });
    expect(target.credentialId).toBe("old-key");
    const mismatched = { ...target, endpoint: source.endpoint };
    for (const field of ["authentication", "headers"] as const) {
      expect(() => transferProviderRuntime(source, mismatched, sourceBackend, sourceBackend, [field])).toThrow(/unrelated/u);
    }
    expect(transferProviderRuntime(source, mismatched, sourceBackend, sourceBackend, ["authentication", "headers"]))
      .toMatchObject({ credentialId: "source-key", headers: source.headers, credentialOrigin: "https://new.example" });
    expect(() => transferProviderRuntime({ ...source, credentialOrigin: "https://other.example" }, route(sourceBackend), sourceBackend, sourceBackend, ["authentication"]))
      .toThrow(/authorization/u);
  });

  it("treats an unsubmitted destination key as a conflict without reading it into a diff", () => {
    const source = route(sourceBackend);
    const target = route(sourceBackend, { credentialId: "", credentialOrigin: "" });
    expect(providerTransferDifferences(source, target, sourceBackend, sourceBackend, false, true))
      .toContainEqual({ field: "authentication", state: "conflict" });
    expect(providerTransferDifferences(source, target, sourceBackend, sourceBackend, false, false))
      .toContainEqual({ field: "authentication", state: "empty" });
    const same = route(sourceBackend);
    expect(providerTransferDifferences(source, same, sourceBackend, sourceBackend)).toContainEqual({ field: "authentication", state: "same" });
    expect(providerTransferDifferences(source, same, sourceBackend, sourceBackend, true, true)).toContainEqual({ field: "authentication", state: "conflict" });
  });

  it("copies API credentials to fixed authentication protocols and reviews removal of header authentication", () => {
    const fixedBackend = { ...targetBackend, providerRuntimeSupport: { ...targetBackend.providerRuntimeSupport!, fields: ["keyless" as const] } };
    const fixed = route(fixedBackend, { credentialId: "target-key", authHeader: false });
    const source = route(sourceBackend);
    expect(providerTransferDifferences(source, fixed, sourceBackend, fixedBackend)).toContainEqual({ field: "authentication", state: "conflict" });
    expect(transferProviderRuntime(source, fixed, sourceBackend, fixedBackend, ["authentication"]))
      .toMatchObject({ credentialId: source.credentialId, authHeader: false });
    const noAuth = route(sourceBackend, { keyless: true, authHeader: false, credentialId: "", environmentName: "", credentialOrigin: "" });
    const headers = route(targetBackend, { credentialId: "", environmentName: "", headers: [{ headerName: "X-Route", credentialId: "header-key", environmentName: "HEADER_KEY" }] });
    expect(providerTransferDifferences(noAuth, headers, sourceBackend, targetBackend)).toContainEqual({ field: "authentication", state: "conflict" });
    expect(transferProviderRuntime(noAuth, headers, sourceBackend, targetBackend, ["authentication"]))
      .toMatchObject({ keyless: true, credentialId: "", credentialOrigin: "", headers: [] });
    expect(() => transferProviderRuntime({ ...noAuth, headers: headers.headers }, fixed, sourceBackend, fixedBackend, ["authentication"]))
      .toThrow(/unavailable/u);
  });

  it("rejects conflicting credential environment identities including a new key and platform case collisions", () => {
    const duplicate = route(sourceBackend, { headers: [{ headerName: "X-Route", credentialId: "header-key", environmentName: "route_key" }] });
    expect(providerCredentialBindingsValid(duplicate)).toBe(false);
    expect(providerCredentialBindingsValid({ ...duplicate, headers: [{ ...duplicate.headers[0]!, credentialId: duplicate.credentialId }] })).toBe(false);
    const shared = { ...duplicate, headers: [{ ...duplicate.headers[0]!, environmentName: duplicate.environmentName, credentialId: duplicate.credentialId }] };
    expect(providerCredentialBindingsValid(shared)).toBe(true);
    expect(providerCredentialBindingsValid(shared, true)).toBe(false);
    const headerOnly = { ...duplicate, credentialId: "", environmentName: "" };
    expect(providerCredentialBindingsValid(headerOnly)).toBe(true);
    expect(providerCredentialBindingsValid({ ...headerOnly, keyless: true })).toBe(false);
  });
});
