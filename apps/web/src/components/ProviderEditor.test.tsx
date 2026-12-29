// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppSnapshot, BackendView, ProviderConfigurationView, ProviderConnectionTestView, ProviderDraftRuntime } from "../model.js";
import { emptyProviderRuntime } from "../provider-runtime-draft.js";
import { translate } from "../i18n.js";
import { ProviderEditor } from "./ProviderEditor.js";

const roots: Root[] = [];
beforeEach(() => { Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }); });
afterEach(async () => { for (const root of roots.splice(0)) await act(async () => root.unmount()); document.body.replaceChildren(); Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT"); });
const backends: readonly BackendView[] = ["Alpha", "Beta"].map((name) => ({ id: name.toLowerCase(), name: `${name} runtime`, version: "1", health: "healthy",
  capabilities: new Map([["provider.managed_catalog", { name: "provider.managed_catalog", supported: true, options: [] }]]),
  providerRuntimeSupport: { protocols: ["openaiResponses"], fields: ["headers", "keyless", "authHeader", "modelLimits"] } }));
const credentials: AppSnapshot["settings"]["credentials"] = ["source-key", "target-key", "old-header", "replacement-key", "replacement-header"].map((id) => ({ id, name: id, kind: "apiKey", providerId: "", configured: true }));
function provider(): ProviderConfigurationView {
  return { id: "custom", name: "Custom", kind: "customEndpoint", enabled: true, revision: 4n, runtimes: backends.map((backend, index) => {
    const empty = emptyProviderRuntime(backend);
    return { ...empty, endpoint: "https://route.example/v1", credentialId: index === 0 ? "source-key" : "target-key", credentialOrigin: "https://route.example", environmentName: "ROUTE_KEY",
      models: [{ ...empty.models[0]!, modelId: "text-model", name: "Text model" }] };
  }) };
}
async function render(configuration: ProviderConfigurationView) {
  const saveCredential = vi.fn(async () => undefined); const saveProvider = vi.fn(async (_configuration: ProviderConfigurationView) => undefined);
  const container = document.createElement("div"); document.body.append(container); const root = createRoot(container); roots.push(root);
  const previewProviderModels = vi.fn(async () => ({ models: [] as ProviderDraftRuntime["models"], detectedPresetIds: [] as string[], catalogUnavailable: false }));
  const reviewProviderUpdate = vi.fn(async (_draft: ProviderConfigurationView) => ({ busyCount: 0, interruptionReviewId: "" }));
  const testProviderDraftConnection = vi.fn(async (_runtime: ProviderDraftRuntime, _key: string, modelId: string,
    _signal: AbortSignal): Promise<ProviderConnectionTestView> => ({
    ok: true, modelId, code: "ok", detail: "", httpStatus: 200, latencyMs: 42
  }));
  const updateBackends = async (available: readonly BackendView[]) => act(async () => root.render(<ProviderEditor open provider={configuration} backends={available} credentials={credentials} providerIds={[configuration.id]}
    previewProviderModels={previewProviderModels} testProviderDraftConnection={testProviderDraftConnection} reviewProviderUpdate={reviewProviderUpdate}
    saveCredential={saveCredential} saveProvider={saveProvider} onClose={() => undefined} onSaved={() => undefined} t={(key, values) => translate("en", key, values)} />));
  await updateBackends(backends);
  return { saveCredential, saveProvider, updateBackends, previewProviderModels, testProviderDraftConnection, reviewProviderUpdate };
}
function button(label: string): HTMLButtonElement {
  const result = [...document.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent === label);
  if (!result) throw new Error(`Missing button: ${label}`); return result;
}
function control<T extends HTMLElement>(label: string, selector: string, scope: ParentNode = document): T {
  const owner = [...scope.querySelectorAll("label")].find((item) => item.querySelector("span")?.textContent === label);
  const result = owner?.querySelector<T>(selector); if (!result) throw new Error(`Missing field: ${label}`); return result;
}
async function fill(input: HTMLInputElement, value: string): Promise<void> {
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value); input.dispatchEvent(new Event("input", { bubbles: true })); });
}
async function select(control: HTMLButtonElement, label: string): Promise<void> {
  await act(async () => control.click()); const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((item) => item.textContent === label);
  if (!option) throw new Error(`Missing option: ${label}`); await act(async () => option.click());
}

describe("Provider runtime editor", () => {
  it.each([true, false])("preserves an undeclared output limit when changing native image access to %s", async enabled => {
    const source = provider();
    const runtime = source.runtimes[0]!;
    const { saveProvider, reviewProviderUpdate, updateBackends } = await render({
      ...source, runtimes: [{ ...runtime, supportsImageGeneration: !enabled, keyless: true, authHeader: false,
        endpoint: "http://127.0.0.1:11434/v1", credentialOrigin: "", credentialId: "", environmentName: "",
        models: [{ ...runtime.models[0]!, maximumOutputTokens: 0 }] }]
    });
    await updateBackends([{ ...backends[0]!, providerRuntimeSupport: { protocols: ["openaiResponses"],
      fields: ["keyless", "modelLimits", "imageGeneration"] } }]);
    const toggle = document.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Allow native Codex image generation and editing"]')!;
    await act(async () => toggle.click());
    expect(toggle.getAttribute("aria-checked")).toBe(String(enabled));
    const output = control<HTMLInputElement>("Maximum output", "input");
    expect(output.value).toBe("");
    expect(button("Save").disabled).toBe(false);
    for (const invalid of ["0", "-1", "1.5", "9007199254740992"]) {
      await fill(output, invalid);
      expect(button("Save").disabled).toBe(true);
    }
    await fill(output, "8192");
    expect(button("Save").disabled).toBe(false);
    await fill(output, "");
    await act(async () => button("Save").click());
    const expected = { runtimes: [{ supportsImageGeneration: enabled, models: [{ modelId: "text-model", maximumOutputTokens: 0 }] }] };
    expect(reviewProviderUpdate.mock.calls[0]?.[0]).toMatchObject(expected);
    expect(saveProvider.mock.calls[0]?.[0]).toMatchObject(expected);
    expect(saveProvider.mock.calls[0]?.[0].runtimes[0]?.models[0]).not.toHaveProperty("maximumOutputInput");
  });

  it("debounces new-provider detection, cancels changed origins and applies only a chosen preset without dropping manual fields", async () => {
    const backend: BackendView = { ...backends[0]!, id: "codex", name: "Codex", providerRuntimeSupport: {
      protocols: ["openaiResponses", "openaiCompletions"], fields: ["keyless", "modelEndpoint"] } };
    const saveProvider = vi.fn(async (_value: ProviderConfigurationView) => undefined);
    const saveCredential = vi.fn(async () => undefined);
    let release!: () => void;
    const preview = vi.fn(async (_runtime: ProviderDraftRuntime, key: string, _signal: AbortSignal) => {
      if (key === "old-key") await new Promise<void>(resolve => { release = resolve; });
      return { models: [], detectedPresetIds: key === "old-key" ? ["litellm"] : key === "conflict" ? ["lmstudio", "llamacpp"] : ["vllm"], catalogUnavailable: false };
    });
    const container = document.createElement("div"); document.body.append(container);
    const root = createRoot(container); roots.push(root);
    vi.useFakeTimers();
    const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    try {
      await act(async () => root.render(<ProviderEditor open backends={[backend]} credentials={[]} providerIds={[]}
        previewProviderModels={preview} saveCredential={saveCredential} saveProvider={saveProvider}
        onClose={() => undefined} onSaved={() => undefined} t={(key, values) => translate("en", key, values)} />));
      const endpoint = control<HTMLInputElement>("Base URL", "input");
      const key = document.querySelector<HTMLInputElement>('input[type="password"]')!;
      await fill(control("Display name", "input"), "Custom relay");
      await fill(endpoint, "https://first.example.test/team/v1");
      await fill(key, "old-key");
      await tick(399);
      expect(preview).not.toHaveBeenCalled();
      await tick(1);
      expect(preview.mock.calls[0]![0].detectDeployment).toBe(true);
      await fill(endpoint, "https://second.example.test/team/v1");
      expect(preview.mock.calls[0]![2].aborted).toBe(true);
      expect(key.value).toBe("");
      await fill(key, "conflict"); await tick(400);
      await act(async () => release());
      expect(document.body.textContent).toContain("Multiple providers");
      expect(document.body.textContent).not.toContain("Use detected settings");
      await fill(key, "fresh"); await tick(400);
      await act(async () => button("Keep custom settings").click());
      expect(document.body.textContent).not.toContain("Use detected settings");
      await fill(key, "last"); await tick(400);
      await fill(control("Model ID", "input"), "custom-id");
      await fill([...document.querySelectorAll("label")].findLast(item => item.querySelector("span")?.textContent === "Display name")!
        .querySelector<HTMLInputElement>("input")!, "Custom model");
      await act(async () => button("Use detected settings").click());
      expect(saveCredential).not.toHaveBeenCalled();
      expect(key.value).toBe("last");
      await act(async () => button("Save").click());
      expect(saveProvider.mock.calls[0]![0]).toMatchObject({ name: "Custom relay", runtimes: [{ catalogPresetId: "vllm",
        endpoint: "https://second.example.test/team/v1", compatibility: "openaiCompletions", keyless: false, models: [{ modelId: "custom-id", name: "Custom model" }] }] });
    } finally { vi.useRealTimers(); }
  });

  it("discards a late image review after the Backend changes without saving the draft or its key", async () => {
    const { saveProvider, saveCredential, updateBackends, reviewProviderUpdate } = await render(provider());
    const supported = backends.map(backend => ({ ...backend, providerRuntimeSupport: { ...backend.providerRuntimeSupport!,
      fields: [...backend.providerRuntimeSupport!.fields, "imageGeneration" as const] } }));
    await updateBackends(supported);
    await act(async () => document.querySelector<HTMLElement>('[aria-label="Allow native Codex image generation and editing"]')!.click());
    await fill(document.querySelector<HTMLInputElement>('input[type="password"]')!, "pending-local-secret");
    let release!: () => void;
    reviewProviderUpdate.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { release = resolve; });
      return { busyCount: 0, interruptionReviewId: "" };
    });
    await act(async () => button("Save").click());
    await updateBackends(supported.map(backend => ({ ...backend, version: "2" })));
    await act(async () => release());
    expect(saveProvider).not.toHaveBeenCalled();
    expect(saveCredential).not.toHaveBeenCalled();
    expect(button("Save").disabled).toBe(false);
  });

  it("reviews native image interruptions before storing an edited key and asks again for a different Codex attempt", async () => {
    const { saveProvider, saveCredential, updateBackends, reviewProviderUpdate } = await render(provider());
    const toggle = () => document.querySelector<HTMLElement>('[aria-label="Allow native Codex image generation and editing"]');
    expect(toggle()).toBeNull();
    await updateBackends(backends.map(backend => ({ ...backend, providerRuntimeSupport: { ...backend.providerRuntimeSupport!,
      fields: [...backend.providerRuntimeSupport!.fields, "imageGeneration"] } })));
    await act(async () => toggle()!.click());
    await fill(document.querySelector<HTMLInputElement>('input[type="password"]')!, "new-local-secret");
    reviewProviderUpdate.mockResolvedValue({ busyCount: 2, interruptionReviewId: "first" });
    await act(async () => button("Save").click());
    expect(document.body.textContent).toContain("using this connection (2)");
    expect(JSON.stringify(reviewProviderUpdate.mock.calls, (_, value) => typeof value === "bigint" ? String(value) : value))
      .not.toContain("new-local-secret");
    await act(async () => button("Cancel").click());
    expect(saveProvider).not.toHaveBeenCalled();
    expect(saveCredential).not.toHaveBeenCalled();
    await act(async () => button("Save").click());
    reviewProviderUpdate.mockResolvedValue({ busyCount: 3, interruptionReviewId: "changed" });
    await act(async () => button("Interrupt and save").click());
    expect(document.body.textContent).toContain("using this connection (3)");
    expect(saveProvider).not.toHaveBeenCalled();
    expect(saveCredential).not.toHaveBeenCalled();
    await act(async () => button("Interrupt and save").click());
    expect(saveCredential).toHaveBeenCalledOnce();
    expect(saveProvider).toHaveBeenCalledOnce();
    const reviewed = reviewProviderUpdate.mock.calls.at(-1)![0]!.runtimes[0]!;
    expect(saveProvider.mock.calls[0]![0]).toMatchObject({ interruptReviewId: "changed",
      runtimes: [{ supportsImageGeneration: true, credentialId: reviewed.credentialId }, { backendId: "beta" }] });
  });

  it("keeps a catalog selection across a key edit and drops the host reference on a different catalog or model", async () => {
    const initial = provider();
    const { saveProvider, previewProviderModels } = await render(initial);
    const picked = { ...initial.runtimes[0]!.models[0]!, modelId: "discovered", name: "Listed", contextWindowTokens: 98_304,
      contextWindowVerified: true, contextWindowMaxTokens: 131_072, previewId: "original-discovery",
      inheritedFields: ["name", "contextWindowTokens", "maximumOutputTokens"] as const };
    previewProviderModels.mockResolvedValue({ models: [picked], detectedPresetIds: [], catalogUnavailable: false });
    await act(async () => button("List available models").click());
    await act(async () => document.querySelector<HTMLInputElement>('.provider-model-preview__results input[type="checkbox"]')!.click());
    const card = document.querySelectorAll(".provider-model-card")[1]!;
    await fill(control("Display name", "input", card), "Owner label");
    await fill(document.querySelector<HTMLInputElement>('input[type="password"]')!, "changed-key");
    await act(async () => button("Save").click());
    const submitted = (index: number) => saveProvider.mock.calls[index]?.[0].runtimes[0]?.models[1];
    expect(submitted(0)).toMatchObject({ name: "Owner label", modelId: "discovered", contextWindowTokens: 98_304,
      previewId: "original-discovery", inheritedFields: ["contextWindowTokens", "maximumOutputTokens"] });
    await fill(control("Base URL", "input"), "https://route.example/other");
    await act(async () => button("Save").click());
    expect(submitted(1)?.modelId).toBe("discovered");
    expect(submitted(1)?.previewId).toBeUndefined();
    expect(submitted(1)?.inheritedFields).toBeUndefined();
    await act(async () => button("List available models").click());
    const checkbox = document.querySelector<HTMLInputElement>('.provider-model-preview__results input[type="checkbox"]')!;
    await act(async () => checkbox.click());
    await act(async () => checkbox.click());
    await fill(control("Model ID", "input", document.querySelectorAll(".provider-model-card")[1]!), "manual");
    await act(async () => button("Save").click());
    expect(submitted(2)?.modelId).toBe("manual");
    expect(submitted(2)?.previewId).toBeUndefined();
    expect(submitted(2)?.contextWindowMaxTokens).toBeUndefined();
  });

  it("uses only the original saved headers for discovery and a draft probe, including after a key edit", async () => {
    const initial = provider();
    const { updateBackends, previewProviderModels, testProviderDraftConnection, saveProvider, saveCredential } =
      await render({ ...initial, runtimes: initial.runtimes.map(runtime => ({
        ...runtime, modelsEndpoint: "https://route.example/v1/models",
        headers: [{ headerName: "X-Tenant", credentialId: "old-header", environmentName: "TENANT" }]
      })) });
    await updateBackends(backends.map(backend => ({ ...backend, providerRuntimeSupport: {
      ...backend.providerRuntimeSupport!, fields: [...backend.providerRuntimeSupport!.fields, "modelsEndpoint", "requestPath"]
    } })));
    const discover = button("List available models"), probe = button("Test connection");
    const saved = expect.objectContaining({ backendId: "alpha", savedHeaders: { providerId: "custom", revision: 4n } });
    await act(async () => discover.click());
    expect(previewProviderModels).toHaveBeenCalledWith(saved, "", expect.any(AbortSignal));
    await fill(document.querySelector<HTMLInputElement>('input[type="password"]')!, "draft-key");
    await fill(control("Request path", "input"), "/probe");
    await act(async () => probe.click());
    expect(testProviderDraftConnection).toHaveBeenCalledWith(saved, "draft-key", "text-model", expect.any(AbortSignal));
    expect(testProviderDraftConnection.mock.calls[0]![0].requestPath).toBe("/probe");
    expect(document.body.textContent).toContain("Connection verified (42 ms)");
    expect(document.body.textContent).not.toContain("draft-key");
    await act(async () => discover.click());
    expect(previewProviderModels).toHaveBeenLastCalledWith(saved, "draft-key", expect.any(AbortSignal));
    for (const [label, changed] of [["Base URL", "https://route.example/new"], ["Model catalog endpoint", "/other"],
      ["Header name", "X-Changed"]] as const) {
      const input = control<HTMLInputElement>(label, "input");
      const original = input.value;
      await fill(input, changed);
      expect(document.body.textContent).not.toContain("Connection verified");
      expect(discover.disabled).toBe(true);
      expect(probe.disabled).toBe(true);
      await fill(input, original);
      expect(probe.disabled).toBe(false);
    }
    expect(saveProvider).not.toHaveBeenCalled();
    expect(saveCredential).not.toHaveBeenCalled();
  });

  it("cancels the original draft probe on edits and ignores late replies after cancellation and runtime changes", async () => {
    const { testProviderDraftConnection } = await render(provider());
    for (const action of ["cancel", "edit", "switch"]) {
      let finish!: (value: ProviderConnectionTestView) => void;
      testProviderDraftConnection.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      await act(async () => button("Test connection").click());
      const signal = testProviderDraftConnection.mock.calls.at(-1)![3];
      expect(signal.aborted).toBe(false);
      if (action === "edit") await fill(control("Model ID", "input"), "next-model");
      else if (action === "switch") await act(async () => button("Beta runtime").click());
      else await act(async () => document.querySelector<HTMLButtonElement>(".provider-draft-probe button:not(:disabled)")!.click());
      expect(signal.aborted).toBe(true);
      await act(async () => finish({ ok: true, code: "ok", httpStatus: 200, modelId: "text-model", latencyMs: 11, detail: "" }));
      expect(document.body.textContent).not.toContain("Connection verified");
    }
    await fill(control("Model ID", "input"), "");
    await act(async () => button("Test connection").click());
    expect(testProviderDraftConnection).toHaveBeenLastCalledWith(expect.objectContaining({ backendId: "beta" }), "", "", expect.any(AbortSignal));
  });

  it("describes a new Pi-only chat connection on Save and removes the hint for additional runtimes", async () => {
    const root = createRoot(document.body.appendChild(document.createElement("div")));
    roots.push(root);
    const pi = { ...backends[0]!, id: "pi", name: "Pi" };
    const saveCredential = vi.fn(), saveProvider = vi.fn();
    const renderNew = (locale: "en" | "zh-CN") => act(async () => root.render(<ProviderEditor open
      backends={[pi, backends[1]!]} credentials={[]} providerIds={[]} saveCredential={saveCredential} saveProvider={saveProvider}
      onClose={() => undefined} onSaved={() => undefined} t={(key, values) => translate(locale, key, values)} />));
    await renderNew("en");
    const save = button("Save");
    expect(save.hasAttribute("aria-describedby")).toBe(false);
    const model = control<HTMLInputElement>("Model ID", "input");
    await fill(model, "chat-one");
    const description = () => document.getElementById(save.getAttribute("aria-describedby") ?? "");
    expect(description()?.textContent).toContain("only in Pi");
    await fill(model, "");
    expect(description()).toBeNull();
    await fill(model, "chat-two");
    await act(async () => button("Beta runtime").click());
    expect(description()).toBeNull();
    await act(async () => button("Configure Beta runtime").click());
    await act(async () => button("Pi").click());
    expect(description()).toBeNull();
    await act(async () => button("Beta runtime").click());
    await act(async () => button("Remove runtime configuration").click());
    await act(async () => button("Pi").click());
    expect(description()?.textContent).toContain("Claude Code or Codex");
    await renderNew("zh-CN");
    expect(description()?.textContent).toContain("仅用于 Pi");
  });

  it.each([
    ["https://localhost:11434/v1", true], ["http://127.11.12.13/v1", true], ["https://[::1]/v1", true],
    ["https://localhost.example/v1", false], ["https://127.0.0.1.example/v1", false], ["http://192.168.0.5/v1", false]
  ] as const)("limits keyless discovery at %s to local endpoints", async (endpoint, allowed) => {
    const initial = provider();
    const { previewProviderModels } = await render({ ...initial, runtimes: initial.runtimes.map(runtime => ({
      ...runtime, endpoint, credentialId: "", credentialOrigin: "", keyless: true, authHeader: false
    })) });
    const discover = document.querySelector<HTMLButtonElement>(".provider-model-preview button")!;
    expect(discover.disabled).toBe(!allowed);
    await act(async () => discover.click());
    expect(previewProviderModels).toHaveBeenCalledTimes(allowed ? 1 : 0);
    if (allowed) expect(previewProviderModels).toHaveBeenCalledWith(
      expect.objectContaining({ backendId: "alpha", endpoint, keyless: true, credentialId: "" }), "", expect.any(AbortSignal));
  });

  it("saves an explicit custom speech purpose only on the edited runtime and preserves it on an unchanged save", async () => {
    const initial = provider();
    const configuration = { ...initial, runtimes: initial.runtimes.map((runtime, index) => ({ ...runtime,
      models: runtime.models.map(model => ({ ...model, ...(index === 0 ? { contextWindowTokens: 0, maximumOutputTokens: 0 } : {}), inheritedFields: ["name", "mode"] as const })) })) };
    const { saveProvider } = await render(configuration);
    await act(async () => { document.querySelector<HTMLDetailsElement>(".provider-model-card__advanced")!.open = true; });
    await select(control<HTMLButtonElement>("Model purpose", '[role="combobox"]'), "Speech synthesis");
    await act(async () => button("Save").click());
    expect(saveProvider.mock.calls[0]?.[0]).toMatchObject({ runtimes: [
      { backendId: "alpha", models: [{ mode: "audio_speech", contextWindowTokens: 0, maximumOutputTokens: 0, inheritedFields: ["name"] }] },
      { backendId: "beta", models: [{ inheritedFields: ["name", "mode"] }] }
    ] });
    expect(saveProvider.mock.calls[0]?.[0].runtimes[1]?.models[0]?.mode).toBeUndefined();
    await act(async () => button("Save").click());
    expect(saveProvider.mock.calls[1]?.[0]).toEqual(saveProvider.mock.calls[0]?.[0]);
    await select(control<HTMLButtonElement>("Model purpose", '[role="combobox"]'), "Conversation");
    expect(button("Save").disabled).toBe(true);
  });

  it("keeps a missing window unset, focuses that model and parses only whole tokens on the original runtime", async () => {
    const { saveProvider } = await render(provider());
    const input = () => control<HTMLInputElement>("Context window tokens", "input");
    expect(input().value).toBe("");
    await act(async () => button("Edit context window").click());
    expect(document.activeElement).toBe(input());
    await act(async () => button("Save").click());
    expect(saveProvider.mock.calls[0]?.[0].runtimes.map(runtime => runtime.models[0]?.contextWindowTokens)).toEqual([0, 0]);
    for (const invalid of ["999", "0.00101K", "12.00001万", "1e5", "100.000001M"]) {
      await fill(input(), invalid);
      expect(input().getAttribute("aria-invalid")).toBe("true");
      expect(button("Save").disabled).toBe(true);
    }
    await act(async () => button("Beta runtime").click());
    expect(input().value).toBe("");
    expect(button("Save").disabled).toBe(true);
    await fill(input(), "12.3456万");
    await act(async () => button("Alpha runtime").click());
    expect(input().value).toBe("100.000001M");
    await fill(input(), "1.048576M");
    expect(input().getAttribute("aria-invalid")).not.toBe("true");
    await act(async () => button("Save").click());
    const saved = saveProvider.mock.calls[1]?.[0];
    expect(saved?.runtimes.map(runtime => runtime.models[0]?.contextWindowTokens)).toEqual([1_048_576, 123_456]);
    expect(JSON.stringify(saved, (_, value) => typeof value === "bigint" ? String(value) : value)).not.toContain("contextWindowInput");
    await fill(input(), "");
    await act(async () => button("Save").click());
    expect(saveProvider.mock.calls[2]?.[0].runtimes[0]?.models[0]?.contextWindowTokens).toBe(0);
  });

  it("flags an estimated discovery without turning it into an override until the owner edits it", async () => {
    const initial = provider();
    const inheritedFields = ["name", "contextWindowTokens", "maximumOutputTokens"] as const;
    const { saveProvider } = await render({ ...initial, runtimes: initial.runtimes.map((runtime, index) => ({ ...runtime,
      models: runtime.models.map(model => ({ ...model, inheritedFields, contextWindowTokens: 128_000, contextWindowVerified: index === 1 })) })) });
    expect(document.body.textContent).toContain("Context window unverified");
    await act(async () => button("Save").click());
    expect(saveProvider.mock.calls[0]?.[0].runtimes[0]?.models[0]?.inheritedFields).toEqual(inheritedFields);
    await act(async () => button("Beta runtime").click());
    expect(document.body.textContent).not.toContain("Context window unverified");
    await act(async () => button("Alpha runtime").click());
    await fill(control("Context window tokens", "input"), "128K");
    expect(document.body.textContent).not.toContain("Context window unverified");
    await act(async () => button("Save").click());
    expect(saveProvider.mock.calls[1]?.[0].runtimes[0]?.models[0]).toMatchObject({
      contextWindowTokens: 128_000, inheritedFields: ["name", "maximumOutputTokens"]
    });
  });

  it("preserves discovery inheritance on an unchanged save and overrides only the edited model field", async () => {
    const initial = provider();
    const inheritedFields = ["name", "contextWindowTokens", "maximumOutputTokens", "inputModalities", "reasoning", "thinkingLevels", "supportsFastMode", "supportsTools"] as const;
    const configuration = { ...initial, runtimes: initial.runtimes.map(runtime => ({ ...runtime,
      models: runtime.models.map(model => ({ ...model, inheritedFields, contextWindowMaxTokens: 1_000_000 })) })) };
    const { saveProvider } = await render(configuration);
    await act(async () => button("Save").click());
    expect(saveProvider.mock.calls[0]?.[0]).toMatchObject({ runtimes: [{ models: [{ inheritedFields }] }, { models: [{ inheritedFields }] }] });
    await fill(control<HTMLInputElement>("Display name", "input", document.querySelector(".provider-model-card")!), "Owner model label");
    await act(async () => button("Save").click());
    expect(saveProvider.mock.calls[1]?.[0]).toMatchObject({ runtimes: [{ models: [{ name: "Owner model label",
      inheritedFields: inheritedFields.filter(field => field !== "name") }] }, { models: [{ inheritedFields }] }] });
  });

  it.each([false, true])("reviews overwrites and replaces a target draft key when copying authentication (keyless=%s)", async (keyless) => {
    const initial = provider(); const configuration = { ...initial, runtimes: initial.runtimes.map((runtime, index) => index !== 0 || !keyless ? keyless
      ? { ...runtime, headers: [{ headerName: "X-Header", credentialId: "old-header", environmentName: "HEADER_KEY" }] } : runtime
      : { ...runtime, keyless: true, authHeader: false, credentialId: "", environmentName: "", credentialOrigin: "" }) };
    const { saveProvider, saveCredential } = await render(configuration);
    expect(control<HTMLButtonElement>("Upstream protocol", '[role="combobox"]').textContent).toBe("OpenAI Responses");
    await act(async () => button("Beta runtime").click()); await fill(document.querySelector<HTMLInputElement>('input[type="password"]')!, "unsubmitted-target-key");
    await act(async () => { const tab = button("Beta runtime"); tab.focus(); tab.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })); });
    expect(document.activeElement?.textContent).toBe("Alpha runtime");
    const launch = button("Copy to other runtimes"); await act(async () => { launch.focus(); launch.click(); });
    expect(document.body.textContent).not.toContain("unsubmitted-target-key");
    const auth = document.querySelector<HTMLElement>('[aria-label="Beta runtime · Authentication and API key"]')!;
    expect(auth.getAttribute("aria-checked")).toBe("false");
    await act(async () => auth.click()); await act(async () => button("Review overwrite").click());
    expect(saveProvider).not.toHaveBeenCalled(); expect(document.body.textContent).toContain("Confirm configuration overwrite");
    if (keyless) expect(document.body.textContent).toContain("will remove these 1 header bindings");
    await act(async () => button("Confirm and apply to draft").click());
    expect(document.activeElement).toBe(launch);
    await act(async () => button("Beta runtime").click());
    expect(document.querySelector<HTMLInputElement>('input[type="password"]')?.value ?? "").toBe("");
    await act(async () => button("Save").click()); expect(saveCredential).not.toHaveBeenCalled();
    expect(saveProvider).toHaveBeenCalledWith(expect.objectContaining({ revision: 4n, runtimes: expect.arrayContaining([
      expect.objectContaining({ backendId: "beta", keyless, credentialId: keyless ? "" : "source-key", headers: [] })
    ]) }), expect.any(AbortSignal));
  });

  it("requires a fresh key after the endpoint origin changes and clears old header references", async () => {
    const initial = provider(); const { saveProvider, saveCredential } = await render({ ...initial, runtimes: initial.runtimes.map((runtime, index) => index ? runtime : {
      ...runtime, environmentName: "", headers: [{ headerName: "X-Route", credentialId: "old-header", environmentName: "HEADER_KEY" }]
    }) });
    await fill(control<HTMLInputElement>("Base URL", "input"), "https://changed.example/v1");
    await select(control<HTMLButtonElement>("Saved credential", '[role="combobox"]'), "replacement-key");
    expect(button("Save").disabled).toBe(true);
    await select(control<HTMLButtonElement>("Credential reference", '[role="combobox"]'), "replacement-header");
    expect(button("Save").disabled).toBe(true); expect(document.body.textContent).toContain("The endpoint origin changed");
    await fill(document.querySelector<HTMLInputElement>('input[type="password"]')!, "fresh-origin-key");
    expect(button("Save").disabled).toBe(true);
    await act(async () => button("Clear credential references").click());
    expect(button("Save").disabled).toBe(false);
    await act(async () => button("Save").click());
    const [changed, untouched] = saveProvider.mock.calls[0]?.[0].runtimes ?? [];
    expect(changed).toMatchObject({ backendId: "alpha", credentialId: expect.stringMatching(/^credential-custom-/u),
      credentialOrigin: "https://changed.example", headers: [] });
    expect(untouched).toMatchObject({ backendId: "beta", credentialId: "target-key", credentialOrigin: "https://route.example" });
    expect(saveCredential).toHaveBeenCalledWith(expect.objectContaining({ id: changed?.credentialId, secret: "fresh-origin-key" }), expect.any(AbortSignal));
  });

  it("retires an overwrite review when a runtime changes and preserves the unmodified draft", async () => {
    const { saveProvider, updateBackends } = await render(provider());
    await act(async () => button("Copy to other runtimes").click());
    await act(async () => document.querySelector<HTMLElement>('[aria-label="Beta runtime · Authentication and API key"]')!.click());
    await act(async () => button("Review overwrite").click());
    await updateBackends(backends.map(backend => ({ ...backend, providerRuntimeSupport: { ...backend.providerRuntimeSupport! } })));
    expect(document.body.textContent).toContain("Confirm configuration overwrite");
    await updateBackends(backends.map(backend => ({ ...backend, instanceGeneration: 2 })));
    expect(document.body.textContent).not.toContain("Confirm configuration overwrite");
    expect(saveProvider).not.toHaveBeenCalled();
    await act(async () => button("Save").click());
    expect(saveProvider).toHaveBeenCalledWith(expect.objectContaining({ revision: 4n, runtimes: expect.arrayContaining([
      expect.objectContaining({ backendId: "beta", credentialId: "target-key" })
    ]) }), expect.any(AbortSignal));
  });
});
