// @vitest-environment jsdom

import { act } from "react";
import { defaultVoiceInputSaucSettings } from "@joko/contracts";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppController } from "../controller.js";
import { translate } from "../i18n.js";
import { emptySnapshot, type VoiceInputCapabilityView, type VoiceInputDictionaryEntryView, type VoiceInputDictionarySnapshotView } from "../model.js";
import { readVoiceInputPreferences, writeVoiceInputPreferences } from "../voice-input-preferences.js";
import { VoiceInputSettings } from "./VoiceInputSettings.js";
import { dictionaryWatchFixture, idleDictionaryWatch } from "../voice-dictionary.test-support.js";

const dictionaryWatches = { watchVoiceInputDictionary: idleDictionaryWatch, watchVoiceInputDictionaryPeerStatus: idleDictionaryWatch };

const roots: Root[] = [];
const addDeviceListener = vi.fn();
const removeDeviceListener = vi.fn();

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  vi.stubGlobal("MediaRecorder", class {
    static isTypeSupported(value: string): boolean { return value === "audio/webm"; }
  });
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: {
      getUserMedia: vi.fn(),
      enumerateDevices: vi.fn(async () => [{ kind: "audioinput", deviceId: "mic-one", groupId: "group", label: "Desk microphone", toJSON: () => ({}) }]),
      addEventListener: addDeviceListener,
      removeEventListener: removeDeviceListener
    }
  });
});

afterEach(async () => {
  for (const root of roots.splice(0).reverse()) await act(async () => root.unmount());
  document.body.replaceChildren();
  Reflect.deleteProperty(window, "jokoDesktop");
  Reflect.deleteProperty(document, "visibilityState");
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
});

describe("VoiceInputSettings", () => {
  it("configures independent SAUC routes with credential authority, explicit local context and retired page requests", async () => {
    const { contextData: _oldContext, recognitionContextEnabled: _oldAuthorization, ...oldPreferences } = readVoiceInputPreferences();
    localStorage.setItem("joko.voice-input.preferences.v1", JSON.stringify({ ...oldPreferences, locale: "en", refinementInstructions: "Old private setting" }));
    const base = emptySnapshot();
    const state = { snapshot: { ...base, settings: { ...base.settings, voiceInput: { ...base.settings.voiceInput,
      enabled: true, protocol: "volcengineSauc" as const, endpoint: "wss://speech.example/api/v3/sauc/bigmodel_async",
      resourceId: "volc.seedasr.sauc.duration", credentialConfigured: true, sauc: defaultVoiceInputSaucSettings(), revision: 7n,
      fallbackEnabled: true, fallbackProtocol: "volcengineSauc" as const, fallbackEndpoint: "wss://backup.example/api/v3/sauc/bigmodel_async",
      fallbackResourceId: "volc.seedasr.sauc.concurrent", fallbackCredentialConfigured: true, fallbackSauc: defaultVoiceInputSaucSettings() } } },
      preferences: { appShortcutOverrides: {} } };
    let finishSave!: () => void;
    const update = vi.fn().mockResolvedValueOnce(undefined).mockImplementationOnce(() => new Promise<void>((resolve) => { finishSave = resolve; }));
    let finishProbe!: (result: { ok: true }) => void;
    const test = vi.fn((_signal?: AbortSignal) => new Promise<{ ok: true }>((resolve) => { finishProbe = resolve; }));
    const controller = { state, getVoiceInputCapabilities: vi.fn(async () => ({ ...capability, supportsRecognitionContext: false, supportedLocales: ["en-US"] })),
      updateVoiceInputServiceSettings: update, testVoiceInputConnection: test } as unknown as AppController;
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container); roots.push(root);
    await act(async () => root.render(<VoiceInputSettings controller={controller} t={(key, values) => translate("en", key, values)} />));
    const button = (text: string) => [...container.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent === text)!;
    const field = (label: string) => container.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)!;
    expect(container.querySelector<HTMLButtonElement>('[aria-label="Spoken language"]')!.disabled).toBe(true);
    expect(container.textContent).toContain("Stored voice preferences use an incompatible shape.");
    await act(async () => button("Reset voice preferences").click());
    expect(readVoiceInputPreferences()).toMatchObject({ locale: "auto", refinementInstructions: "", recognitionContextEnabled: false, contextData: [] });
    await chooseSelect(container.querySelector<HTMLButtonElement>('[aria-label="Recognition mode"]')!, "Stream input");
    await chooseSelect(container.querySelector<HTMLButtonElement>('[aria-label="Backup Recognition mode"]')!, "Bidirectional");
    await act(async () => field("Send dictionary main terms as hotwords").click());
    await act(async () => setInput(field("Boosting table ID"), "boosting-id"));
    await act(async () => button("Save transcription service").click());
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ expectedRevision: 7n, endpoint: "wss://speech.example/api/v3/sauc/bigmodel_nostream",
      sauc: expect.objectContaining({ mode: "streamInput", authentication: "apiKey", useDictionaryHotwords: true, boostingTableId: "boosting-id" }),
      fallbackEndpoint: "wss://backup.example/api/v3/sauc/bigmodel", fallbackSauc: expect.objectContaining({ mode: "bidirectional", useDictionaryHotwords: false }) }), expect.any(AbortSignal));
    expect(update.mock.calls[0]![0]).not.toHaveProperty("secret");
    await chooseSelect(container.querySelector<HTMLButtonElement>('[aria-label="Authentication"]')!, "APP ID and access token");
    await act(async () => setInput(field("APP ID"), "public-app"));
    await act(async () => button("Save transcription service").click());
    expect(update).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("Replace or clear the saved credential");
    await act(async () => button("Add context").click());
    await act(async () => setInput(container.querySelector<HTMLTextAreaElement>('[aria-label="Recognition context 1"]')!, "  First\r\nSecond  "));
    await act(async () => field("Allow sending my recognition context").click());
    await act(async () => button("Save context on this device").click());
    expect(readVoiceInputPreferences()).toMatchObject({ recognitionContextEnabled: true, contextData: ["First\nSecond"] });
    expect(container.textContent).toContain("Your text and choice remain on this device and will not be sent.");
    expect(update).toHaveBeenCalledTimes(1);
    await act(async () => setInput(field("Access token"), "private-token"));
    const refreshed = { ...controller, state: { ...controller.state, snapshot: { ...controller.state.snapshot,
      settings: { ...controller.state.snapshot.settings, voiceInput: structuredClone(controller.state.snapshot.settings.voiceInput) } } },
      updateVoiceInputServiceSettings: (...args: Parameters<AppController["updateVoiceInputServiceSettings"]>) => controller.updateVoiceInputServiceSettings(...args),
      testVoiceInputConnection: (...args: Parameters<AppController["testVoiceInputConnection"]>) => controller.testVoiceInputConnection(...args) };
    await act(async () => root.render(<VoiceInputSettings controller={refreshed} t={(key, values) => translate("en", key, values)} />));
    expect(field("Access token").value).toBe("private-token");
    expect(controller.getVoiceInputCapabilities).toHaveBeenCalledOnce();
    await act(async () => button("Save transcription service").click());
    const saveSignal = update.mock.calls[1]![1] as AbortSignal;
    expect(update.mock.calls[1]![0]).toMatchObject({ sauc: expect.objectContaining({ authentication: "accessToken", appId: "public-app" }), secret: "private-token" });
    expect(JSON.stringify(localStorage)).not.toContain("private-token");
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    expect(saveSignal.aborted).toBe(true); expect(field("Access token").value).toBe("");
    await act(async () => finishSave());
    expect(container.textContent).not.toContain("Transcription service saved.");
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    // Restore the saved route before testing its connection, then retire this page's owner.
    await chooseSelect(container.querySelector<HTMLButtonElement>('[aria-label="Authentication"]')!, "API key");
    await chooseSelect(container.querySelector<HTMLButtonElement>('[aria-label="Recognition mode"]')!, "Async two-pass");
    await chooseSelect(container.querySelector<HTMLButtonElement>('[aria-label="Backup Recognition mode"]')!, "Async two-pass");
    await act(async () => field("Send dictionary main terms as hotwords").click());
    await act(async () => setInput(field("Boosting table ID"), ""));
    await act(async () => button("Test connection").click());
    expect(test).toHaveBeenCalledOnce();
    const probeSignal = test.mock.calls[0]![0] as AbortSignal;
    await act(async () => window.dispatchEvent(new Event("pagehide")));
    expect(probeSignal.aborted).toBe(true);
    await act(async () => finishProbe({ ok: true }));
    expect(container.textContent).not.toContain("Transcription connection succeeded.");
  });
  it("preserves pushed revisions and frozen editor drafts, exposes disconnect as readonly, and retires hidden streams", async () => {
    const base = emptySnapshot();
    const updates = dictionaryWatchFixture<VoiceInputDictionarySnapshotView>();
    let initial!: (value: VoiceInputDictionarySnapshotView) => void;
    const getDictionary = vi.fn().mockImplementationOnce(() => new Promise<VoiceInputDictionarySnapshotView>((resolve) => { initial = resolve; }))
      .mockResolvedValue(dictionarySnapshot([dictionaryEntry("source", "RemoteTerm")], 4n));
    const editEntry = vi.fn(async () => { throw new Error("revision conflict"); });
    let added!: (value: VoiceInputDictionarySnapshotView) => void;
    const addTerms = vi.fn(() => new Promise<VoiceInputDictionarySnapshotView>((resolve) => { added = resolve; }));
    const watch = vi.fn(updates.watch);
    const controller = { ...dictionaryWatches,
      state: { snapshot: { ...base, settings: { ...base.settings, voiceInput: { ...base.settings.voiceInput, refinementEnabled: true } } }, preferences: { appShortcutOverrides: {} } },
      getVoiceInputCapabilities: vi.fn(async () => capability), getVoiceInputDictionary: getDictionary, watchVoiceInputDictionary: watch,
      editVoiceInputDictionaryEntry: editEntry, addVoiceInputDictionaryTerms: addTerms } as unknown as AppController;
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container); roots.push(root);
    const click = async (label: string): Promise<void> => { await act(async () => [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === label)!.click()); };
    await act(async () => root.render(<VoiceInputSettings controller={controller} t={(key, values) => translate("en", key, values)} />));
    await act(async () => updates.push(dictionarySnapshot([dictionaryEntry("source", "SourceTerm")], 3n)));
    await act(async () => initial(dictionarySnapshot([], 1n)));
    await click("Edit");
    await act(async () => setInput(container.querySelector<HTMLInputElement>('[aria-label="Edit dictionary term"]')!, "MyDraft"));
    await act(async () => updates.push(dictionarySnapshot([dictionaryEntry("source", "RemoteTerm")], 4n)));
    expect(container.querySelector<HTMLInputElement>('[aria-label="Edit dictionary term"]')?.value).toBe("MyDraft");
    await click("Save");
    expect(editEntry).toHaveBeenCalledExactlyOnceWith(3n, "source", "MyDraft", [], expect.any(AbortSignal));
    expect(container.querySelector<HTMLInputElement>('[aria-label="Edit dictionary term"]')?.value).toBe("MyDraft");
    await click("Cancel");
    await act(async () => setInput(container.querySelector<HTMLInputElement>('[aria-label="New dictionary term"]')!, "Added"));
    await click("Add term");
    await act(async () => updates.push(dictionarySnapshot([dictionaryEntry("source", "LiveAfter")], 6n)));
    await act(async () => added(dictionarySnapshot([dictionaryEntry("source", "OldReply")], 5n)));
    expect(container.textContent).toContain("LiveAfter"); expect(container.textContent).not.toContain("OldReply");
    await act(async () => updates.end());
    expect(container.querySelector<HTMLButtonElement>('[aria-label="Sync dictionary across linked devices"]')?.disabled).toBe(true);
    expect(container.textContent).toContain("The service dictionary could not be loaded.");
    await click("Retry");
    expect(watch).toHaveBeenCalledTimes(2);
    await act(async () => updates.push(dictionarySnapshot([dictionaryEntry("source", "Reconnected")], 7n)));
    expect(container.querySelector<HTMLButtonElement>('[aria-label="Sync dictionary across linked devices"]')?.disabled).toBe(false);
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    expect(updates.count).toBe(0);
    expect(watch.mock.calls[1]![0].aborted).toBe(true);
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    expect(watch).toHaveBeenCalledTimes(3);
    expect(addTerms).toHaveBeenCalledOnce();
  });
  it("keeps same-named refinement models on different runtimes independently selectable", async () => {
    const base = emptySnapshot();
    const update = vi.fn(async () => undefined);
    const snapshot = { ...base, backends: ["text-one", "text-two"].map((id) => ({ id, name: id, version: "1", health: "healthy" as const, capabilities: new Map() })),
      settings: { ...base.settings, voiceInput: { ...base.settings.voiceInput, refinementEnabled: true }, providers: [{
        id: "same-provider", name: "Text provider", kind: "customEndpoint" as const, enabled: true, revision: 1n,
        runtimes: ["text-one", "text-two"].map((backendId) => ({ backendId, compatibility: "openaiResponses" as const, endpoint: "https://text.example/v1", credentialId: "", credentialOrigin: "",
          environmentName: "", keyless: true, authHeader: false, headers: [], models: [{ modelId: "same-model", name: "Text model", reasoning: false, inputModalities: ["text" as const],
            contextWindowTokens: 128_000, maximumOutputTokens: 4096, inputCostMicrosPerMillion: 0, outputCostMicrosPerMillion: 0, cacheReadCostMicrosPerMillion: 0,
            cacheWriteCostMicrosPerMillion: 0, thinkingLevels: [], supportsFastMode: false }] }))
      }] } };
    const controller = { ...dictionaryWatches, state: { snapshot, preferences: { appShortcutOverrides: {} } }, getVoiceInputCapabilities: vi.fn(async () => capability), getVoiceInputDictionary: vi.fn(async () => dictionarySnapshot()), updateVoiceInputServiceSettings: update } as unknown as AppController;
    const container = document.createElement("div"); document.body.append(container); const root = createRoot(container); roots.push(root);
    await act(async () => root.render(<VoiceInputSettings controller={controller} t={(key, values) => translate("en", key, values)} />));
    await chooseSelect(container.querySelector<HTMLButtonElement>('[aria-label="Refinement model"]')!, "Text provider · Text model · text-one");
    await chooseSelect(container.querySelector<HTMLButtonElement>('[aria-label="Backup refinement model"]')!, "Text provider · Text model · text-two");
    await act(async () => [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Save transcription service")!.click());
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ refinerModel: { backendId: "text-one", providerId: "same-provider", modelId: "same-model" },
      refinerFallbackModel: { backendId: "text-two", providerId: "same-provider", modelId: "same-model" } }), expect.any(AbortSignal));
  });

  it("configures independent SAUC resources and credentials for both routes", async () => {
    writeVoiceInputPreferences({ locale: "en" });
    const update = vi.fn(async () => undefined);
    const controller = {
      state: { snapshot: emptySnapshot(), preferences: { appShortcutOverrides: {} } },
      getVoiceInputCapabilities: vi.fn(async () => ({ ...capability, supportsLocale: false })),
      updateVoiceInputServiceSettings: update
    } as unknown as AppController;
    const container = document.createElement("div"); document.body.append(container);
    const root = createRoot(container); roots.push(root);
    await act(async () => root.render(<VoiceInputSettings controller={controller} t={(key, values) => translate("en", key, values)} />));
    await chooseSelect(container.querySelector<HTMLButtonElement>('[aria-label="Transcription protocol"]')!, "Volcengine SAUC");
    expect(container.querySelector('[aria-label="Transcription model"]')).toBeNull();
    expect(container.querySelector('[aria-label="No API key required"]')).toBeNull();
    expect(container.querySelector<HTMLInputElement>('[aria-label="Transcription endpoint"]')?.value).toBe("wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_async");
    expect(container.querySelector('[aria-label="Transcription resource ID"]')?.textContent).toContain("volc.seedasr.sauc.duration");
    expect(container.querySelector<HTMLButtonElement>('[aria-label="Spoken language"]')?.disabled).toBe(true);
    expect(container.querySelector('[aria-label="Spoken language"]')?.textContent).toBe("Automatic");
    expect(readVoiceInputPreferences().locale).toBe("en");
    expect(container.textContent).toContain("Choose the resource enabled for this route's credentials.");
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Backup transcription route"]')!.click());
    await chooseSelect(container.querySelector<HTMLButtonElement>('[aria-label="Backup protocol"]')!, "Volcengine SAUC");
    await chooseSelect(container.querySelector<HTMLButtonElement>('[aria-label="Backup resource ID"]')!, "volc.bigasr.sauc.concurrent");
    await act(async () => {
      setInput(container.querySelector<HTMLInputElement>('[aria-label="API key"]')!, "primary-sauc-key");
      setInput(container.querySelector<HTMLInputElement>('[aria-label="Backup API key"]')!, "backup-sauc-key");
    });
    await act(async () => [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Save transcription service")!.click());
    expect(update).toHaveBeenCalledWith(expect.objectContaining({
      protocol: "volcengineSauc", model: "", resourceId: "volc.seedasr.sauc.duration", keyless: false, secret: "primary-sauc-key",
      fallbackEnabled: true, fallbackProtocol: "volcengineSauc", fallbackModel: "", fallbackResourceId: "volc.bigasr.sauc.concurrent", fallbackKeyless: false, fallbackSecret: "backup-sauc-key"
    }), expect.any(AbortSignal));
    expect([...container.querySelectorAll<HTMLInputElement>('input[type="password"]')].every((input) => input.value === "")).toBe(true);
    await chooseSelect(container.querySelector<HTMLButtonElement>('[aria-label="Transcription protocol"]')!, "ElevenLabs Scribe realtime");
    expect(container.querySelector('[aria-label="Transcription resource ID"]')).toBeNull();
    expect(container.querySelector<HTMLInputElement>('[aria-label="Transcription model"]')?.value).toBe("scribe_v2_realtime");
    expect(JSON.stringify(localStorage)).not.toContain("sauc-key");
  });

  it("selects Scribe defaults and requires a new key when changing the saved protocol", async () => {
    const snapshot = emptySnapshot();
    const configured = {
      ...snapshot,
      settings: { ...snapshot.settings, voiceInput: { ...snapshot.settings.voiceInput, credentialConfigured: true } }
    };
    const update = vi.fn(async () => undefined);
    const controller = {
      state: { snapshot: configured, preferences: { appShortcutOverrides: {} } },
      getVoiceInputCapabilities: vi.fn(async () => capability),
      updateVoiceInputServiceSettings: update
    } as unknown as AppController;
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container); roots.push(root);
    await act(async () => root.render(<VoiceInputSettings controller={controller} t={(key, values) => translate("en", key, values)} />));
    await chooseSelect(container.querySelector<HTMLButtonElement>('button[role="combobox"][aria-label="Transcription protocol"]')!, "ElevenLabs Scribe realtime");
    expect(container.querySelector<HTMLInputElement>('input[aria-label="Transcription endpoint"]')?.value).toBe("wss://api.elevenlabs.io/v1/speech-to-text/realtime");
    expect(container.querySelector<HTMLInputElement>('input[aria-label="Transcription model"]')?.value).toBe("scribe_v2_realtime");
    const save = [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Save transcription service")!;
    await act(async () => save.click());
    expect(update).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Replace or clear the saved credential");
    await act(async () => setInput(container.querySelector<HTMLInputElement>('input[type="password"]')!, "new-scribe-key"));
    await act(async () => save.click());
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ protocol: "elevenLabsScribeRealtime", model: "scribe_v2_realtime", secret: "new-scribe-key" }), expect.any(AbortSignal));
    expect(container.querySelector<HTMLInputElement>('input[type="password"]')?.value).toBe("");
    expect(JSON.stringify(localStorage)).not.toContain("new-scribe-key");
  });

  it("shows negotiated service/device state and persists only client-safe choices", async () => {
    const snapshot = emptySnapshot();
    const controller = {
      state: { snapshot, preferences: { appShortcutOverrides: {} } },
      getVoiceInputCapabilities: vi.fn(async () => capability),
      testVoiceInputConnection: vi.fn(async () => ({ ok: true } as const))
    } as unknown as AppController;
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(<VoiceInputSettings controller={controller} t={(key, values) => translate("en", key, values)} />));

    expect(container.textContent).toContain("Voice input");
    expect(container.textContent).toContain("Ready");
    expect(container.textContent).toContain("Desk microphone");
    const testConnection = [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Test connection")!;
    await act(async () => testConnection.click());
    expect(container.textContent).toContain("Transcription connection succeeded.");
    const locale = container.querySelector<HTMLButtonElement>('button[role="combobox"][aria-label="Spoken language"]')!;
    const device = container.querySelector<HTMLButtonElement>('button[role="combobox"][aria-label="Microphone"]')!;
    const shortcut = [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Change")!;
    await chooseSelect(locale, translate("en", "language.zh-TW"));
    await chooseSelect(device, "Desk microphone");
    await act(async () => shortcut.click());
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", {
        bubbles: true,
        code: "KeyM",
        key: "m",
        altKey: true,
        shiftKey: true
      }));
    });
    expect(readVoiceInputPreferences()).toEqual({
      locale: "zh-TW",
      deviceId: "mic-one",
      shortcut: { code: "KeyM", key: "m", meta: false, ctrl: false, alt: true, shift: true, fn: false },
      refinementInstructions: "",
      recognitionContextEnabled: false,
      contextData: [],
      autoDictionaryEnabled: true,
      playInteractionSound: true,
      fastActivationEnabled: false,
      muteOtherSounds: true
    });
    expect(addDeviceListener).toHaveBeenCalledWith("devicechange", expect.any(Function));
  });

  it.each(["protocol edit", "fallback edit", "service revision", "save"] as const)("discards an old connection probe after %s", async (change) => {
    const state = { snapshot: emptySnapshot(), preferences: { appShortcutOverrides: {} } };
    type ProbeResult = Awaited<ReturnType<AppController["testVoiceInputConnection"]>>;
    let resolveProbe!: (result: ProbeResult) => void;
    let rejectProbe!: (error: Error) => void;
    const test = vi.fn(() => new Promise<ProbeResult>((resolve, reject) => { resolveProbe = resolve; rejectProbe = reject; }));
    const update = vi.fn(async () => undefined);
    const controller = {
      state,
      getVoiceInputCapabilities: vi.fn(async () => capability),
      testVoiceInputConnection: test,
      updateVoiceInputServiceSettings: update
    } as unknown as AppController;
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container); roots.push(root);
    const render = (): void => root.render(<VoiceInputSettings controller={controller} t={(key, values) => translate("en", key, values)} />);
    await act(async () => render());
    const button = (label: string): HTMLButtonElement => [...container.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent === label)!;
    await act(async () => button("Test connection").click());
    expect(test).toHaveBeenCalledWith(expect.any(AbortSignal));
    if (change === "protocol edit") {
      await chooseSelect(container.querySelector<HTMLButtonElement>('button[role="combobox"][aria-label="Transcription protocol"]')!, "ElevenLabs Scribe realtime");
    } else if (change === "fallback edit") {
      await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Backup transcription route"]')!.click());
    } else if (change === "service revision") {
      state.snapshot = { ...state.snapshot, settings: { ...state.snapshot.settings,
        voiceInput: { ...state.snapshot.settings.voiceInput, revision: state.snapshot.settings.voiceInput.revision + 1n } } };
      await act(async () => render());
    } else {
      await act(async () => button("Save transcription service").click());
      expect(update).toHaveBeenCalledOnce();
    }
    await act(async () => {
      if (change === "service revision") rejectProbe(new Error("old probe failed"));
      else resolveProbe(change === "fallback edit" ? { ok: false, reason: "authenticationFailed" } : { ok: true });
    });
    const probeStatus = container.querySelector(".voice-input-service-actions [role]")?.textContent;
    expect(container.textContent).not.toContain("Transcription connection succeeded.");
    expect(probeStatus).toBe(translate("en", change === "save" ? "settings.voiceInputServiceSaved" : "settings.voiceInputServiceSecureHint"));
    expect(button("Test connection").disabled).toBe(change === "protocol edit" || change === "fallback edit");
  });

  it("waits for service commits while managing entries, aliases, merge, deletion and sync", async () => {
    const base = emptySnapshot();
    const snapshot = {
      ...base,
      settings: {
        ...base.settings,
        voiceInput: { ...base.settings.voiceInput, refinementEnabled: true }
      }
    };
    const initialEntry = dictionaryEntry("voice-kit", "VoiceKit");
    const aliasedEntry = { ...initialEntry, aliases: ["voice kit", "new variant"].map((text) => ({ text, count: 1, lastSeenAt: 1_000 })) };
    const destination = dictionaryEntry("canonical", "Canonical");
    let finishAdd!: (snapshot: VoiceInputDictionarySnapshotView) => void;
    const addTerms = vi.fn()
      .mockImplementationOnce(() => new Promise<VoiceInputDictionarySnapshotView>((resolve) => { finishAdd = resolve; }))
      .mockResolvedValueOnce(dictionarySnapshot([aliasedEntry, destination], 4n))
      .mockResolvedValueOnce(dictionarySnapshot([dictionaryEntry("imported", "Imported"), dictionaryEntry("next", "Next")], 7n));
    const editEntry = vi.fn()
      .mockResolvedValueOnce(dictionarySnapshot([aliasedEntry], 3n))
      .mockResolvedValueOnce(dictionarySnapshot([{ ...destination, aliases: aliasedEntry.aliases, frequency: 2 }], 5n));
    const deleteEntry = vi.fn(async () => dictionarySnapshot([], 6n));
    const setSync = vi.fn(async () => ({ ...dictionarySnapshot([dictionaryEntry("imported", "Imported"), dictionaryEntry("next", "Next")], 8n), syncEnabled: true }));
    const controller = {
      state: { snapshot, preferences: { appShortcutOverrides: {} } },
      getVoiceInputCapabilities: vi.fn(async () => capability),
      getVoiceInputDictionary: vi.fn(async () => dictionarySnapshot()),
      ...dictionaryWatches,
      addVoiceInputDictionaryTerms: addTerms,
      editVoiceInputDictionaryEntry: editEntry,
      deleteVoiceInputDictionaryEntry: deleteEntry,
      setVoiceInputDictionarySyncEnabled: setSync,
      testVoiceInputConnection: vi.fn(async () => ({ ok: true } as const))
    } as unknown as AppController;
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(<VoiceInputSettings controller={controller} t={(key, values) => translate("en", key, values)} />));

    const newTerm = container.querySelector<HTMLInputElement>('input[aria-label="New dictionary term"]')!;
    const add = [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Add term")!;
    await act(async () => setInput(newTerm, "VoiceKit"));
    await act(async () => add.click());
    expect(addTerms).toHaveBeenCalledExactlyOnceWith(1n, ["VoiceKit"], expect.any(AbortSignal));
    expect(add.disabled).toBe(true);
    expect(newTerm.value).toBe("VoiceKit");
    expect(container.querySelectorAll(".voice-input-dictionary-list article")).toHaveLength(0);
    await act(async () => finishAdd(dictionarySnapshot([initialEntry], 2n)));
    expect(newTerm.value).toBe("");
    expect(container.textContent).toContain("VoiceKit");

    let entry = container.querySelector<HTMLElement>(".voice-input-dictionary-list article")!;
    const edit = [...entry.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Edit")!;
    await act(async () => edit.click());
    const aliases = container.querySelector<HTMLTextAreaElement>('[aria-label="Edit recognition aliases"]')!;
    await act(async () => setInput(aliases, "voice kit\nVoiceKit\nvoice kit\nnew variant"));
    const save = [...entry.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Save")!;
    await act(async () => save.click());
    expect(editEntry).toHaveBeenLastCalledWith(2n, initialEntry.id, "VoiceKit", ["voice kit", "new variant"], expect.any(AbortSignal));
    expect(entry.textContent).toContain("Recognized from: voice kit, new variant");
    await act(async () => setInput(newTerm, "Canonical"));
    await act(async () => add.click());
    expect(addTerms).toHaveBeenLastCalledWith(3n, ["Canonical"], expect.any(AbortSignal));
    await act(async () => [...entry.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Edit")!.click());
    await act(async () => setInput(container.querySelector<HTMLInputElement>('[aria-label="Edit dictionary term"]')!, "Canonical"));
    expect(entry.textContent).toContain("Saving will merge with the existing term");
    await act(async () => {
      const merge = [...entry.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Save")!;
      merge.focus(); merge.click();
    });
    expect(editEntry).toHaveBeenLastCalledWith(4n, initialEntry.id, "Canonical", ["voice kit", "new variant"], expect.any(AbortSignal));
    expect(container.querySelectorAll(".voice-input-dictionary-list article")).toHaveLength(1);
    expect(container.textContent).toContain("Dictionary entries merged.");
    entry = container.querySelector<HTMLElement>(".voice-input-dictionary-list article")!;
    expect(document.activeElement).toBe(entry.querySelector("[data-dictionary-edit]"));
    await act(async () => [...entry.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Edit")!.click());
    expect(container.querySelector<HTMLTextAreaElement>('[aria-label="Edit recognition aliases"]')?.value).toBe("voice kit\nnew variant");
    await act(async () => setInput(container.querySelector<HTMLInputElement>('[aria-label="Edit dictionary term"]')!, ""));
    await act(async () => [...entry.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Save")!.click());
    expect(deleteEntry).toHaveBeenCalledExactlyOnceWith(5n, destination.id, expect.any(AbortSignal));
    expect(container.querySelectorAll(".voice-input-dictionary-list article")).toHaveLength(0);
    const file = new File(["Imported\nImported\nNext"], "terms.csv", { type: "text/csv" });
    Object.defineProperty(file, "text", { value: async () => "Imported\nImported\nNext" });
    const importInput = container.querySelector<HTMLInputElement>('#voice-input-dictionary-import')!;
    Object.defineProperty(importInput, "files", { configurable: true, value: [file] });
    await act(async () => importInput.dispatchEvent(new Event("change", { bubbles: true })));
    expect(addTerms).toHaveBeenLastCalledWith(6n, ["Imported", "Next"], expect.any(AbortSignal));
    expect(container.querySelectorAll(".voice-input-dictionary-list article")).toHaveLength(2);
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Sync dictionary across linked devices"]')!.click());
    expect(setSync).toHaveBeenCalledExactlyOnceWith(7n, true, expect.any(AbortSignal));
    expect(readVoiceInputPreferences()).not.toHaveProperty("dictionary");

    const automatic = container.querySelector<HTMLButtonElement>('button[aria-label="Learn vocabulary from corrections"]')!;
    await act(async () => automatic.click());
    expect(readVoiceInputPreferences().autoDictionaryEnabled).toBe(false);
  });

  it("retries dictionary loading and refreshes the service revision after a failed save without clearing the draft", async () => {
    const base = emptySnapshot();
    const getDictionary = vi.fn().mockRejectedValueOnce(new Error("Unavailable"))
      .mockResolvedValueOnce(dictionarySnapshot([], 3n))
      .mockResolvedValueOnce(dictionarySnapshot([dictionaryEntry("remote", "RemoteTerm")], 4n));
    const addTerms = vi.fn(async () => { throw new Error("Revision conflict"); });
    const controller = {
      state: { snapshot: { ...base, settings: { ...base.settings, voiceInput: { ...base.settings.voiceInput, refinementEnabled: true } } }, preferences: { appShortcutOverrides: {} } },
      getVoiceInputCapabilities: vi.fn(async () => capability), getVoiceInputDictionary: getDictionary,
      ...dictionaryWatches,
      addVoiceInputDictionaryTerms: addTerms
    } as unknown as AppController;
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container); roots.push(root);
    await act(async () => root.render(<VoiceInputSettings controller={controller} t={(key, values) => translate("en", key, values)} />));
    const add = () => [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Add term")!;
    expect(container.textContent).toContain("The service dictionary could not be loaded.");
    expect(add().disabled).toBe(true);
    await act(async () => [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Retry")!.click());
    const input = container.querySelector<HTMLInputElement>('[aria-label="New dictionary term"]')!;
    await act(async () => setInput(input, "LocalTerm"));
    await act(async () => add().click());
    expect(addTerms).toHaveBeenCalledExactlyOnceWith(3n, ["LocalTerm"], expect.any(AbortSignal));
    expect(getDictionary).toHaveBeenCalledTimes(3);
    expect(container.textContent).toContain("RemoteTerm");
    expect(container.querySelectorAll(".voice-input-dictionary-list article")).toHaveLength(1);
    expect(container.textContent).toContain("The dictionary changed or could not be saved.");
    expect(input.value).toBe("LocalTerm");
    expect(add().disabled).toBe(false);
  });

  it.each(["save", "import"] as const)("retires a pending dictionary %s when its service owner changes", async (operation) => {
    const base = emptySnapshot();
    let finishSave!: (snapshot: VoiceInputDictionarySnapshotView) => void;
    let finishFile!: (text: string) => void;
    const addTerms = vi.fn((_revision: bigint, _terms: readonly string[], _signal?: AbortSignal) => new Promise<VoiceInputDictionarySnapshotView>((resolve) => { finishSave = resolve; }));
    const controller = {
      state: { snapshot: { ...base, settings: { ...base.settings, voiceInput: { ...base.settings.voiceInput, refinementEnabled: true } } }, preferences: { appShortcutOverrides: {} } },
      getVoiceInputCapabilities: vi.fn(async () => capability), getVoiceInputDictionary: vi.fn(async () => dictionarySnapshot()),
      ...dictionaryWatches,
      addVoiceInputDictionaryTerms: addTerms
    } as unknown as AppController;
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container); roots.push(root);
    const render = async (value: AppController) => { await act(async () => root.render(<VoiceInputSettings controller={value} t={(key, values) => translate("en", key, values)} />)); };
    await render(controller);
    if (operation === "save") {
      await act(async () => setInput(container.querySelector<HTMLInputElement>('[aria-label="New dictionary term"]')!, "RetiredTerm"));
      await act(async () => [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Add term")!.click());
    } else {
      const file = new File(["RetiredTerm"], "terms.csv", { type: "text/csv" });
      Object.defineProperty(file, "text", { value: () => new Promise<string>((resolve) => { finishFile = resolve; }) });
      const input = container.querySelector<HTMLInputElement>('#voice-input-dictionary-import')!;
      Object.defineProperty(input, "files", { configurable: true, value: [file] });
      await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
    }
    const replacement = { ...controller, getVoiceInputDictionary: vi.fn(async () => dictionarySnapshot([dictionaryEntry("new", "CurrentTerm")], 9n)), addVoiceInputDictionaryTerms: vi.fn() };
    await render(replacement);
    await act(async () => {
      if (operation === "save") finishSave(dictionarySnapshot([dictionaryEntry("old", "RetiredTerm")], 2n));
      else finishFile("RetiredTerm");
    });
    expect(container.textContent).toContain("CurrentTerm");
    expect(container.textContent).not.toContain("RetiredTerm");
    expect(container.querySelector<HTMLButtonElement>('[aria-label="Sync dictionary across linked devices"]')?.disabled).toBe(false);
    if (operation === "save") expect(addTerms.mock.calls[0]?.[2]?.aborted).toBe(true);
    else expect(addTerms).not.toHaveBeenCalled();
    expect(replacement.addVoiceInputDictionaryTerms).not.toHaveBeenCalled();
  });

  it("records Ctrl+1 after suspension without treating its hidden default as an explicit binding", async () => {
    let releaseSuspension: (() => void) | undefined;
    const configure = vi.fn((patch: { readonly shortcutRecording?: boolean }) => (
      patch.shortcutRecording === true
        ? new Promise<void>((resolve) => { releaseSuspension = resolve; })
        : Promise.resolve()
    ));
    const setShortcut = vi.fn(async () => ({ accepted: true as const, activation: "toggle" as const }));
    installDesktopVoice(setShortcut, configure);
    const controller = {
      state: { snapshot: emptySnapshot(), preferences: { appShortcutOverrides: {} } },
      getVoiceInputCapabilities: vi.fn(async () => capability),
      testVoiceInputConnection: vi.fn(async () => ({ ok: true } as const))
    } as unknown as AppController;
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(<VoiceInputSettings controller={controller} t={(key, values) => translate("en", key, values)} />));
    const original = readVoiceInputPreferences().shortcut;
    const change = [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Change")!;

    await act(async () => change.click());
    await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", {
      bubbles: true,
      code: "KeyM",
      key: "m",
      altKey: true,
      shiftKey: true
    })));
    expect(setShortcut).not.toHaveBeenCalled();
    expect(readVoiceInputPreferences().shortcut).toEqual(original);

    await act(async () => releaseSuspension?.());
    await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", {
      bubbles: true,
      code: "Digit1",
      key: "1",
      ctrlKey: true
    })));
    await vi.waitFor(() => expect(readVoiceInputPreferences().shortcut).toMatchObject({ code: "Digit1", ctrl: true }));
    expect(setShortcut).toHaveBeenCalledWith(expect.objectContaining({ code: "Digit1", ctrl: true }));
  });

  it("rejects a Voice Input shortcut already owned by Composer without changing the binding", async () => {
    const setShortcut = vi.fn(async () => ({ accepted: true as const, activation: "toggle" as const }));
    installDesktopVoice(setShortcut);
    const controller = {
      state: {
        snapshot: emptySnapshot(),
        preferences: { appShortcutOverrides: {}, composerSendShortcut: "modifier-enter" }
      },
      getVoiceInputCapabilities: vi.fn(async () => capability),
      testVoiceInputConnection: vi.fn(async () => ({ ok: true } as const))
    } as unknown as AppController;
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(<VoiceInputSettings controller={controller} t={(key, values) => translate("en", key, values)} />));
    const original = readVoiceInputPreferences().shortcut;
    const change = [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Change")!;

    await act(async () => change.click());
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", {
        bubbles: true,
        code: "Enter",
        key: "Enter",
        ctrlKey: true
      }));
    });

    expect(setShortcut).not.toHaveBeenCalled();
    expect(readVoiceInputPreferences().shortcut).toEqual(original);
    expect(container.textContent).toContain(
      "Conflicts with the Voice Input shortcut. Change either the Composer send shortcut or the Voice Input shortcut."
    );
  });

  it("serializes desktop shortcut intents and persists every committable result in binding order", async () => {
    type RegistrationResult = Awaited<ReturnType<JokoDesktopApi["globalVoice"]["setShortcut"]>>;
    const pending: Array<(result: RegistrationResult) => void> = [];
    const setShortcut = vi.fn((_preference: JokoDesktopGlobalVoiceShortcut | "disabled") => new Promise<RegistrationResult>((resolve) => {
      pending.push(resolve);
    }));
    installDesktopVoice(setShortcut);
    const controller = {
      state: { snapshot: emptySnapshot(), preferences: { appShortcutOverrides: {} } },
      getVoiceInputCapabilities: vi.fn(async () => capability),
      testVoiceInputConnection: vi.fn(async () => ({ ok: true } as const))
    } as unknown as AppController;
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(<VoiceInputSettings controller={controller} t={(key, values) => translate("en", key, values)} />));
    const original = readVoiceInputPreferences().shortcut;

    await recordShortcut(container, "KeyM", "m");
    await recordShortcut(container, "KeyN", "n");
    expect(readVoiceInputPreferences().shortcut).toEqual(original);
    expect(setShortcut).toHaveBeenCalledTimes(1);
    await act(async () => pending.shift()?.({ accepted: true, activation: "toggle" }));
    expect(readVoiceInputPreferences().shortcut).toMatchObject({ code: "KeyM", key: "m" });
    await vi.waitFor(() => expect(setShortcut).toHaveBeenCalledTimes(2));
    await act(async () => pending.shift()?.({ accepted: false, reason: "in-use" }));
    expect(readVoiceInputPreferences().shortcut).toMatchObject({ code: "KeyM", key: "m" });
    expect(container.textContent).toContain("already in use");

    await recordShortcut(container, "KeyP", "p");
    await recordShortcut(container, "KeyQ", "q");
    expect(setShortcut).toHaveBeenCalledTimes(3);
    await act(async () => pending.shift()?.({ accepted: false, reason: "permission" }));
    expect(readVoiceInputPreferences().shortcut).toMatchObject({ code: "KeyP", key: "p" });
    expect(container.textContent).toContain("Allow Input Monitoring");
    await vi.waitFor(() => expect(setShortcut).toHaveBeenCalledTimes(4));
    await act(async () => pending.shift()?.({ accepted: false, reason: "unsupported" }));
    expect(readVoiceInputPreferences().shortcut).toMatchObject({ code: "KeyP", key: "p" });

    const disable = [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Disable")!;
    await act(async () => disable.click());
    expect(readVoiceInputPreferences().shortcut).toMatchObject({ code: "KeyP" });
    await act(async () => pending.shift()?.({ accepted: false, reason: "unsupported" }));
    expect(readVoiceInputPreferences().shortcut).toMatchObject({ code: "KeyP" });

    await recordShortcut(container, "KeyR", "r");
    await recordShortcut(container, "KeyS", "s");
    await act(async () => pending.shift()?.({ accepted: true, activation: "toggle" }));
    expect(readVoiceInputPreferences().shortcut).toMatchObject({ code: "KeyR", key: "r" });
    await vi.waitFor(() => expect(setShortcut).toHaveBeenCalledTimes(7));
    await act(async () => pending.shift()?.({ accepted: true, activation: "hold" }));
    expect(readVoiceInputPreferences().shortcut).toMatchObject({ code: "KeyS", key: "s" });
  });

  it("commits an accepted desktop binding even after the Settings surface unmounts", async () => {
    type RegistrationResult = Awaited<ReturnType<JokoDesktopApi["globalVoice"]["setShortcut"]>>;
    const pending: Array<(result: RegistrationResult) => void> = [];
    const setShortcut = vi.fn((_preference: JokoDesktopGlobalVoiceShortcut | "disabled") => new Promise<RegistrationResult>((resolve) => {
      pending.push(resolve);
    }));
    installDesktopVoice(setShortcut);
    const controller = {
      state: { snapshot: emptySnapshot(), preferences: { appShortcutOverrides: {} } },
      getVoiceInputCapabilities: vi.fn(async () => capability),
      testVoiceInputConnection: vi.fn(async () => ({ ok: true } as const))
    } as unknown as AppController;
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(<VoiceInputSettings controller={controller} t={(key, values) => translate("en", key, values)} />));

    await recordShortcut(container, "KeyM", "m");
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    await act(async () => root.unmount());
    roots.splice(roots.indexOf(root), 1);
    await act(async () => pending.shift()?.({ accepted: true, activation: "toggle" }));
    expect(readVoiceInputPreferences().shortcut).toMatchObject({ code: "KeyM", key: "m" });
  });
});

function dictionaryEntry(id: string, text: string): VoiceInputDictionaryEntryView {
  return { id, text, source: "manual", frequency: 1, aliases: [], createdAt: 1_000, updatedAt: 1_000 };
}

function dictionarySnapshot(entries: readonly VoiceInputDictionaryEntryView[] = [], revision = 1n): VoiceInputDictionarySnapshotView {
  return { revision, syncEnabled: false, entries, candidates: [], suppressedAutomaticTerms: [], refinementTerms: entries.map((entry) => entry.text) };
}

const capability: VoiceInputCapabilityView = {
  support: "supported",
  limits: {
    supportedMimeTypes: ["audio/webm"],
    maximumAudioChunkBytes: 8_192,
    maximumAudioBytes: 1_048_576,
    maximumAudioChunkDurationMs: 500,
    maximumAudioDurationMs: 60_000,
    maximumLocaleCharacters: 35,
    stableWaitMs: 500,
    maximumConcurrentSessions: 1
  },
  supportsLocale: true,
  supportedLocales: [], supportsRecognitionContext: true,
  recognitionContextMaximumItems: 20, recognitionContextMaximumItemBytes: 2_048, recognitionContextMaximumBytes: 8_192,
  supportsLiveDrafts: true,
  supportsRefinement: false
};

async function chooseSelect(select: HTMLButtonElement, label: string): Promise<void> {
  await act(async () => select.click());
  const option = [...document.body.querySelectorAll<HTMLElement>('[role="listbox"] [role="option"]')]
    .find((candidate) => candidate.textContent === label);
  if (option === undefined) throw new Error(`Missing select option: ${label}`);
  await act(async () => option.click());
}

function setInput(input: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

async function recordShortcut(container: HTMLElement, code: string, key: string): Promise<void> {
  const change = [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Change")!;
  await act(async () => change.click());
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", {
      bubbles: true,
      code,
      key,
      altKey: true,
      shiftKey: true
    }));
  });
}

function installDesktopVoice(
  setShortcut: JokoDesktopApi["globalVoice"]["setShortcut"],
  configure: JokoDesktopApi["applicationMenu"]["configure"] = vi.fn(async () => undefined)
): void {
  Object.defineProperty(window, "jokoDesktop", {
    configurable: true,
    value: {
      platform: "win32",
      capabilities: ["voice.globalDictation"],
      applicationMenu: { configure },
      globalVoice: {
        setShortcut,
        getAccessibility: vi.fn(async () => ({ status: "not-required" as const })),
        getInputMonitoring: vi.fn(async () => ({ status: "not-required" as const }))
      }
    } as unknown as JokoDesktopApi
  });
}
