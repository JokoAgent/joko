import type { JSX } from "react";
import { defaultVoiceInputSaucSettings, voiceInputSaucEndpoint, voiceInputRecognitionContextFromTexts,
  voiceInputRecognitionLocale, type VoiceInputSaucSettingsView } from "@joko/contracts";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { AppController } from "../controller.js";
import { authenticatedConnectionKey } from "../connection-owner.js";
import { DesktopSpeakerSettings } from "./DesktopSpeakerSettings.js";
import { composerVoiceShortcutsConflict } from "../composer-voice-shortcut-conflict.js";
import { setDesktopGlobalVoiceShortcut } from "../desktop-global-voice-shortcut.js";
import { useWaylandVoice, WaylandVoiceSettings } from "./WaylandVoiceSettings.js";
import {
  APP_SHORTCUT_DEFINITION_LIST,
  appShortcutCombosEqual,
  createAppShortcutComboFromEvent,
  currentAppShortcutPlatform,
  effectiveAppShortcutCombos,
  isAppShortcutComboBindable,
  type AppShortcutCombo,
  type AppShortcutId
} from "../app-shortcuts.js";
import { isSystemReservedShortcut } from "../keyboard-reserved.js";
import {
  publishGlobalVoiceShortcutRegistration,
  readGlobalVoiceShortcutRegistration,
  subscribeGlobalVoiceShortcutRegistration
} from "../global-voice-shortcut-store.js";
import type {
  ModelRouteRefView,
  VoiceInputCapabilityView,
  VoiceInputConnectionTestFailureView,
  VoiceInputDictionarySnapshotView,
  VoiceInputTranscriptionProtocolView
} from "../model.js";
import { supportsVoiceMediaCapture } from "../voice-input-media.js";
import {
  deleteVoiceInputHistoryEntry,
  readVoiceInputUsage,
  resetVoiceInputUsage,
  subscribeVoiceInputUsage
} from "../voice-input-history.js";
import {
  formatVoiceInputShortcut,
  MAXIMUM_VOICE_DICTIONARY_CSV_BYTES,
  MAXIMUM_VOICE_DICTIONARY_TERM_CHARACTERS,
  MAXIMUM_VOICE_REFINEMENT_INSTRUCTIONS_CHARACTERS,
  VOICE_INPUT_LOCALES,
  createVoiceInputBareModifierShortcut,
  createVoiceInputShortcutFromMacNativeKeys,
  defaultVoiceInputShortcut,
  parseVoiceDictionaryCsv,
  readVoiceInputPreferences,
  isVoiceInputBareModifierCode,
  isVoiceInputMacNativeModifierCode,
  subscribeVoiceInputPreferences,
  voiceInputShortcutsEqual,
  writeVoiceInputPreferences,
  hasInvalidStoredVoiceInputPreferences,
  resetVoiceInputPreferences,
  type VoiceInputShortcutCombo,
} from "../voice-input-preferences.js";
import {
  normalizeVoiceDictionaryTerm,
  parseVoiceDictionaryAliasDraft,
  voiceDictionaryTermKey
} from "../voice-input-dictionary.js";
import type { Translator } from "./types.js";
import { DesktopLocalAsrSettings } from "./DesktopLocalAsrSettings.js";
import { dictationApi, useLocalAsrRevision } from "../desktop-local-asr.js";
import { Button, ErrorBanner, Pill, CheckboxControl, SelectControl, SwitchControl } from "./ui.js";
import { VoiceDictionaryPeers } from "./VoiceDictionaryPeers.js";

type CapabilityState =
  | { readonly kind: "loading" }
  | { readonly kind: "ready"; readonly value: VoiceInputCapabilityView }
  | { readonly kind: "error" };

type DictionaryState = { readonly source?: AppController["getVoiceInputDictionary"] } & (
  | { readonly kind: "loading" }
  | { readonly kind: "ready"; readonly value: VoiceInputDictionarySnapshotView }
  | { readonly kind: "error" });

type MicrophonePermissionState = "granted" | "denied" | "prompt" | "unknown";

const VOICE_INPUT_PROTOCOLS = [
  "openAiCompatibleBatch",
  "openAiCompatibleRealtime",
  "qwenCompatibleRealtime",
  "elevenLabsScribeRealtime",
  "volcengineSauc"
] as const satisfies readonly VoiceInputTranscriptionProtocolView[];

const SAUC_RESOURCES = ["volc.seedasr.sauc.duration", "volc.seedasr.sauc.concurrent", "volc.bigasr.sauc.duration", "volc.bigasr.sauc.concurrent"] as const;

export function VoiceInputSettings({ controller, t }: {
  readonly controller: AppController;
  readonly t: Translator;
}): JSX.Element {
  const service = controller.state.snapshot.settings.voiceInput;
  const connection = authenticatedConnectionKey(controller.state);
  const latest = useRef({ controller, t });
  latest.current = { controller, t };
  const [preferences, setPreferences] = useState(readVoiceInputPreferences);
  const modelRevision = useLocalAsrRevision();
  const [capability, setCapability] = useState<CapabilityState>({ kind: "loading" });
  const [devices, setDevices] = useState<readonly MediaDeviceInfo[]>([]);
  const [permission, setPermission] = useState<MicrophonePermissionState>("unknown");
  const [deviceError, setDeviceError] = useState(false);
  const [serviceEnabled, setServiceEnabled] = useState(service.enabled);
  const [serviceProtocol, setServiceProtocol] = useState(service.protocol);
  const [serviceEndpoint, setServiceEndpoint] = useState(service.endpoint);
  const [serviceModel, setServiceModel] = useState(service.model);
  const [serviceResourceId, setServiceResourceId] = useState(service.resourceId);
  const [serviceSauc, setServiceSauc] = useState(service.sauc ?? defaultVoiceInputSaucSettings());
  const [serviceKeyless, setServiceKeyless] = useState(service.keyless);
  const [serviceSecret, setServiceSecret] = useState("");
  const [clearServiceCredential, setClearServiceCredential] = useState(false);
  const [fallbackEnabled, setFallbackEnabled] = useState(service.fallbackEnabled);
  const [fallbackProtocol, setFallbackProtocol] = useState(service.fallbackProtocol);
  const [fallbackEndpoint, setFallbackEndpoint] = useState(service.fallbackEndpoint);
  const [fallbackModel, setFallbackModel] = useState(service.fallbackModel);
  const [fallbackResourceId, setFallbackResourceId] = useState(service.fallbackResourceId);
  const [fallbackSauc, setFallbackSauc] = useState(service.fallbackSauc ?? defaultVoiceInputSaucSettings());
  const [fallbackKeyless, setFallbackKeyless] = useState(service.fallbackKeyless);
  const [fallbackSecret, setFallbackSecret] = useState("");
  const [clearFallbackCredential, setClearFallbackCredential] = useState(false);
  const [refinementEnabled, setRefinementEnabled] = useState(service.refinementEnabled);
  const [refinerModel, setRefinerModel] = useState(service.refinerModel);
  const [refinerFallbackModel, setRefinerFallbackModel] = useState(service.refinerFallbackModel);
  const [savingService, setSavingService] = useState(false);
  const [serviceSaveError, setServiceSaveError] = useState<string>();
  const [serviceSaved, setServiceSaved] = useState(false);
  const [connectionTest, setConnectionTest] = useState<"idle" | "testing" | "success" | VoiceInputConnectionTestFailureView>("idle");
  const connectionTestRequestRef = useRef(0);
  const serviceLease = useRef<AbortController | undefined>(undefined);
  const [recognitionEnabled, setRecognitionEnabled] = useState(preferences.recognitionContextEnabled);
  const [recognitionTexts, setRecognitionTexts] = useState<readonly string[]>(preferences.contextData);
  const [recognitionError, setRecognitionError] = useState(false);
  const [invalidPreferences, setInvalidPreferences] = useState(hasInvalidStoredVoiceInputPreferences);
  const invalidateConnectionTest = useCallback((): void => {
    connectionTestRequestRef.current += 1;
    setConnectionTest("idle");
  }, []);
  const [dictionaryDraft, setDictionaryDraft] = useState("");
  const [dictionarySearch, setDictionarySearch] = useState("");
  const [dictionaryFilter, setDictionaryFilter] = useState<"all" | "manual" | "automatic">("all");
  const [editingDictionaryEntryId, setEditingDictionaryEntryId] = useState<string>();
  const [editingDictionaryRevision, setEditingDictionaryRevision] = useState<bigint>();
  const [editingDictionaryDraft, setEditingDictionaryDraft] = useState("");
  const [editingDictionaryAliasesDraft, setEditingDictionaryAliasesDraft] = useState("");
  const [dictionaryMessage, setDictionaryMessage] = useState<{ readonly error: boolean; readonly text: string }>();
  const [dictionaryState, setDictionaryState] = useState<DictionaryState>({ kind: "loading" });
  const [dictionaryBusy, setDictionaryBusy] = useState(false);
  const [dictionaryVisible, setDictionaryVisible] = useState(document.visibilityState !== "hidden");
  const dictionaryVisibleRef = useRef(dictionaryVisible);
  dictionaryVisibleRef.current = dictionaryVisible;
  const [dictionaryLiveFailed, setDictionaryLiveFailed] = useState(false);
  const dictionaryLiveFailedRef = useRef(false);
  const [dictionaryWatchRetry, setDictionaryWatchRetry] = useState(0);
  const dictionaryWatchAbortRef = useRef<AbortController | undefined>(undefined);
  const dictionaryRequestRef = useRef(0);
  const dictionaryAbortRef = useRef<AbortController | undefined>(undefined);
  const dictionarySourceRef = useRef(controller.getVoiceInputDictionary);
  dictionarySourceRef.current = controller.getVoiceInputDictionary;
  const dictionaryListRef = useRef<HTMLDivElement>(null);
  const dictionarySearchRef = useRef<HTMLInputElement>(null);
  const dictionaryFocusRef = useRef<string | undefined>(undefined);
  const [usage, setUsage] = useState(readVoiceInputUsage);
  const [historyExpanded, setHistoryExpanded] = useState(false);
  const [historyMessage, setHistoryMessage] = useState<string>();
  const [recordingShortcut, setRecordingShortcut] = useState(false);
  const waylandVoice = useWaylandVoice();
  const [shortcutError, setShortcutError] = useState<string>();
  const desktopMicrophone = typeof window === "undefined" ? undefined : window.jokoDesktop?.microphone;
  const desktopGlobalVoice = typeof window === "undefined" || window.jokoDesktop?.capabilities.includes("voice.globalDictation") !== true
    ? undefined
    : window.jokoDesktop.globalVoice;
  const globalShortcutRegistration = useSyncExternalStore(
    subscribeGlobalVoiceShortcutRegistration,
    readGlobalVoiceShortcutRegistration,
    readGlobalVoiceShortcutRegistration
  );
  const [globalAccessibility, setGlobalAccessibility] = useState<"granted" | "denied" | "not-required" | "unknown">("unknown");
  const [globalInputMonitoring, setGlobalInputMonitoring] = useState<"granted" | "denied" | "not-required" | "unknown">("unknown");

  useEffect(() => subscribeVoiceInputPreferences((value) => { setPreferences(value); setInvalidPreferences(hasInvalidStoredVoiceInputPreferences()); }), []);
  const recognitionPreferenceKey = JSON.stringify([preferences.recognitionContextEnabled, preferences.contextData]);
  useEffect(() => {
    setRecognitionEnabled(preferences.recognitionContextEnabled);
    setRecognitionTexts(preferences.contextData);
    setRecognitionError(false);
  }, [recognitionPreferenceKey]);
  useLayoutEffect(() => {
    const renew = (): void => { serviceLease.current?.abort(); serviceLease.current = new AbortController(); };
    const retire = (): void => {
      serviceLease.current?.abort(); invalidateConnectionTest();
      setServiceSecret(""); setFallbackSecret(""); setSavingService(false); setServiceSaved(false);
    };
    const visibility = (): void => { if (document.visibilityState === "hidden") retire(); else renew(); };
    if (document.visibilityState !== "hidden") renew();
    window.addEventListener("pagehide", retire);
    window.addEventListener("pageshow", visibility);
    document.addEventListener("visibilitychange", visibility);
    return () => { retire(); window.removeEventListener("pagehide", retire); window.removeEventListener("pageshow", visibility); document.removeEventListener("visibilitychange", visibility); };
  }, [connection, invalidateConnectionTest]);
  useEffect(() => subscribeVoiceInputUsage(setUsage), []);
  useEffect(() => () => { connectionTestRequestRef.current += 1; }, []);
  useEffect(() => {
    const changed = (): void => {
      const visible = document.visibilityState !== "hidden";
      dictionaryVisibleRef.current = visible;
      if (!visible) { dictionaryAbortRef.current?.abort(); dictionaryWatchAbortRef.current?.abort(); }
      setDictionaryVisible(visible);
    };
    document.addEventListener("visibilitychange", changed);
    return () => document.removeEventListener("visibilitychange", changed);
  }, []);
  const loadDictionary = useCallback((): void => {
    if (!dictionaryVisibleRef.current) return;
    if (dictionaryLiveFailedRef.current) setDictionaryWatchRetry((value) => value + 1);
    const source = controller.getVoiceInputDictionary;
    const sequence = ++dictionaryRequestRef.current;
    dictionaryAbortRef.current?.abort();
    const request = new AbortController();
    dictionaryAbortRef.current = request;
    setDictionaryBusy(false);
    setDictionaryState((previous) => previous.source === source && previous.kind === "ready" ? previous : { kind: "loading", source });
    setDictionaryMessage(undefined);
    void source(request.signal).then((value) => {
      if (dictionaryRequestRef.current === sequence && dictionarySourceRef.current === source && !request.signal.aborted) {
        setDictionaryState((previous) => previous.source === source && previous.kind === "ready" && previous.value.revision > value.revision
          ? previous : { kind: "ready", source, value });
      }
    }).catch(() => {
      if (dictionaryRequestRef.current === sequence && dictionarySourceRef.current === source && !request.signal.aborted) {
        setDictionaryState({ kind: "error", source });
      }
    });
  }, [controller.getVoiceInputDictionary]);
  useEffect(() => {
    setEditingDictionaryEntryId(undefined); setEditingDictionaryRevision(undefined);
    setDictionaryState({ kind: "loading", source: controller.getVoiceInputDictionary });
    dictionaryLiveFailedRef.current = false; setDictionaryLiveFailed(false);
    if (!refinementEnabled || !dictionaryVisible) return;
    loadDictionary();
    return () => {
      dictionaryRequestRef.current += 1;
      dictionaryAbortRef.current?.abort();
    };
  }, [loadDictionary, refinementEnabled, dictionaryVisible]);
  useEffect(() => {
    if (!refinementEnabled || !dictionaryVisible) return;
    const source = controller.getVoiceInputDictionary;
    const request = dictionaryWatchAbortRef.current = new AbortController();
    const current = (): boolean => dictionaryVisibleRef.current && dictionarySourceRef.current === source && !request.signal.aborted;
    void (async () => {
      try {
        for await (const value of controller.watchVoiceInputDictionary(request.signal)) {
          if (!current()) return;
          setDictionaryState((previous) => previous.source === source && previous.kind === "ready" && previous.value.revision > value.revision
            ? previous : { kind: "ready", source, value });
          dictionaryLiveFailedRef.current = false; setDictionaryLiveFailed(false);
        }
        if (current()) throw new Error("Dictionary updates disconnected.");
      } catch {
        if (current()) { dictionaryLiveFailedRef.current = true; setDictionaryLiveFailed(true); }
      }
    })();
    return () => request.abort();
  }, [controller.getVoiceInputDictionary, refinementEnabled, dictionaryVisible, dictionaryWatchRetry]);
  useEffect(() => {
    const id = dictionaryFocusRef.current;
    if (id === undefined) return;
    dictionaryFocusRef.current = undefined;
    const entry = [...(dictionaryListRef.current?.querySelectorAll<HTMLElement>("article") ?? [])]
      .find((item) => item.dataset["dictionaryEntryId"] === id);
    (entry?.querySelector<HTMLButtonElement>("[data-dictionary-edit]") ?? dictionarySearchRef.current)?.focus();
  }, [dictionaryState, editingDictionaryEntryId]);

  const saveShortcutPreference = useCallback((shortcut: VoiceInputShortcutCombo | "disabled"): void => {
    setShortcutError(undefined);
    if (composerVoiceShortcutsConflict(
      latest.current.controller.state.preferences.composerSendShortcut,
      shortcut,
      currentAppShortcutPlatform()
    )) {
      setShortcutError(latest.current.t("settings.composerVoiceShortcutConflict"));
      return;
    }
    const persist = (): void => {
      writeVoiceInputPreferences({ shortcut });
    };
    if (desktopGlobalVoice === undefined) {
      persist();
      return;
    }
    void setDesktopGlobalVoiceShortcut(desktopGlobalVoice, shortcut).then((result) => {
      publishGlobalVoiceShortcutRegistration(result);
      if (result.accepted || result.reason === "permission") persist();
    }).catch(() => {
      publishGlobalVoiceShortcutRegistration({ accepted: false, reason: "unsupported" });
    });
  }, [desktopGlobalVoice]);

  useEffect(() => {
    if (desktopGlobalVoice === undefined) return;
    let disposed = false;
    const refresh = (): void => {
      void desktopGlobalVoice.getAccessibility().then((snapshot) => {
        if (!disposed) setGlobalAccessibility(snapshot.status);
      }).catch(() => {
        if (!disposed) setGlobalAccessibility("unknown");
      });
      void desktopGlobalVoice.getInputMonitoring().then((snapshot) => {
        if (!disposed) setGlobalInputMonitoring(snapshot.status);
      }).catch(() => {
        if (!disposed) setGlobalInputMonitoring("unknown");
      });
    };
    refresh();
    window.addEventListener("focus", refresh);
    return () => {
      disposed = true;
      window.removeEventListener("focus", refresh);
    };
  }, [desktopGlobalVoice]);

  useEffect(() => {
    if (!recordingShortcut) return;
    document.body.dataset.appShortcutRecording = "1";
    const platform = currentAppShortcutPlatform();
    let active = true;
    let shortcutBindingSuspended = window.jokoDesktop === undefined;
    const shortcutBindingSuspension = window.jokoDesktop?.applicationMenu.configure({ shortcutRecording: true })
      ?? Promise.resolve();
    let committed = false;
    let bareModifierCandidate: string | undefined;
    let nativeShortcutCandidate: VoiceInputShortcutCombo | undefined;
    let nativeShortcutCandidateSize = 0;
    let nativeShortcutInvalid = false;
    let nativeFnDown = false;
    const nativeCapture = platform === "darwin" ? desktopGlobalVoice : undefined;
    const useNativeCapture = nativeCapture !== undefined;
    const stop = (): void => setRecordingShortcut(false);
    const save = (combo: VoiceInputShortcutCombo, nativeShortcut = false): void => {
      if (committed) return;
      if (!nativeShortcut && (!isAppShortcutComboBindable(combo) || isSystemReservedShortcut(combo, platform))) {
        setShortcutError(latest.current.t("settings.voiceInputShortcutInvalid"));
        stop();
        return;
      }
      if (!nativeShortcut) {
        const conflict = voiceShortcutConflict(combo, latest.current.controller.state.preferences.appShortcutOverrides, platform);
        if (conflict !== null) {
          const definition = APP_SHORTCUT_DEFINITION_LIST.find((candidate) => candidate.id === conflict);
          setShortcutError(latest.current.t("settings.voiceInputShortcutConflict", {
            name: definition === undefined ? conflict : latest.current.t(definition.labelKey)
          }));
          stop();
          return;
        }
      }
      committed = true;
      saveShortcutPreference(combo);
      stop();
    };
    const keydown = (event: KeyboardEvent): void => {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      if (!shortcutBindingSuspended) return;
      if (event.key === "Escape") {
        stop();
        return;
      }
      if (platform === "darwin" && isVoiceInputBareModifierCode(event.code)) {
        bareModifierCandidate = event.code;
        return;
      }
      if (nativeFnDown || bareModifierCandidate === "Fn") return;
      bareModifierCandidate = undefined;
      const combo = createAppShortcutComboFromEvent(event);
      if (combo === null) return;
      save({ ...combo, fn: false });
    };
    const keyup = (event: KeyboardEvent): void => {
      if (!shortcutBindingSuspended) return;
      if (platform !== "darwin" || event.code !== bareModifierCandidate) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      if (event.code === "Fn" && useNativeCapture) return;
      const shortcut = createVoiceInputBareModifierShortcut(event.code);
      if (shortcut !== undefined) save(shortcut, true);
    };
    const unsubscribeNativeCapture = nativeCapture !== undefined
      ? nativeCapture.onShortcutCaptureKeys((keys) => {
        if (!shortcutBindingSuspended || committed) return;
        nativeFnDown = keys.includes("Fn");
        if (keys.length === 0) {
          const shortcut = nativeShortcutCandidate;
          nativeShortcutCandidate = undefined;
          nativeShortcutCandidateSize = 0;
          nativeShortcutInvalid = false;
          if (shortcut !== undefined) save(shortcut, true);
          return;
        }
        if (nativeShortcutInvalid || keys.includes("Other")) {
          nativeShortcutCandidate = undefined;
          nativeShortcutCandidateSize = 0;
          nativeShortcutInvalid = true;
          return;
        }
        const shortcut = createVoiceInputShortcutFromMacNativeKeys(keys);
        if (shortcut === undefined) {
          if (keys.every(isVoiceInputMacNativeModifierCode)) return;
          nativeShortcutCandidate = undefined;
          nativeShortcutCandidateSize = 0;
          nativeShortcutInvalid = true;
          return;
        }
        if (keys.length >= nativeShortcutCandidateSize) {
          nativeShortcutCandidate = shortcut;
          nativeShortcutCandidateSize = keys.length;
        }
      })
      : undefined;
    void shortcutBindingSuspension.then(async () => {
      if (!active) return;
      shortcutBindingSuspended = true;
      if (unsubscribeNativeCapture === undefined) return;
      const started = await nativeCapture?.startShortcutCapture();
      if (active && !started) setShortcutError(latest.current.t("settings.voiceInputShortcutCapturePermission"));
    }).catch(() => {
      if (active) {
        setShortcutError(latest.current.t("settings.voiceInputShortcutCapturePermission"));
        stop();
      }
    });
    window.addEventListener("keydown", keydown, true);
    window.addEventListener("keyup", keyup, true);
    window.addEventListener("blur", stop);
    return () => {
      active = false;
      delete document.body.dataset.appShortcutRecording;
      void window.jokoDesktop?.applicationMenu.configure({ shortcutRecording: false }).catch(() => undefined);
      unsubscribeNativeCapture?.();
      if (unsubscribeNativeCapture !== undefined) void nativeCapture?.stopShortcutCapture().catch(() => undefined);
      window.removeEventListener("keydown", keydown, true);
      window.removeEventListener("keyup", keyup, true);
      window.removeEventListener("blur", stop);
    };
  }, [desktopGlobalVoice, recordingShortcut, saveShortcutPreference]);

  useEffect(() => {
    const request = new AbortController();
    setCapability({ kind: "loading" });
    void dictationApi(latest.current.controller, preferences.offlineDictation).getVoiceInputCapabilities(request.signal).then((value) => {
      if (!request.signal.aborted) setCapability({ kind: "ready", value });
    }).catch(() => {
      if (!request.signal.aborted) setCapability({ kind: "error" });
    });
    return () => request.abort();
  }, [connection, service.revision, preferences.offlineDictation, modelRevision]);

  useLayoutEffect(() => {
    setServiceEnabled(service.enabled);
    setServiceProtocol(service.protocol);
    setServiceEndpoint(service.endpoint);
    setServiceModel(service.model);
    setServiceResourceId(service.resourceId);
    setServiceSauc(service.sauc ?? defaultVoiceInputSaucSettings());
    setServiceKeyless(service.keyless);
    setServiceSecret("");
    setClearServiceCredential(false);
    setFallbackEnabled(service.fallbackEnabled);
    setFallbackProtocol(service.fallbackProtocol);
    setFallbackEndpoint(service.fallbackEndpoint);
    setFallbackModel(service.fallbackModel);
    setFallbackResourceId(service.fallbackResourceId);
    setFallbackSauc(service.fallbackSauc ?? defaultVoiceInputSaucSettings());
    setFallbackKeyless(service.fallbackKeyless);
    setFallbackSecret("");
    setClearFallbackCredential(false);
    setRefinementEnabled(service.refinementEnabled);
    setRefinerModel(service.refinerModel);
    setRefinerFallbackModel(service.refinerFallbackModel);
    setServiceSaveError(undefined);
    invalidateConnectionTest();
  }, [connection, invalidateConnectionTest, service.revision]);

  useEffect(() => {
    const mediaDevices = typeof navigator === "undefined" ? undefined : navigator.mediaDevices;
    if (mediaDevices?.enumerateDevices === undefined) return;
    let disposed = false;
    const refresh = (): void => {
      void mediaDevices.enumerateDevices().then((items) => {
        if (disposed) return;
        setDevices(items.filter((item) => item.kind === "audioinput"));
        setDeviceError(false);
      }).catch(() => {
        if (!disposed) setDeviceError(true);
      });
    };
    refresh();
    mediaDevices.addEventListener?.("devicechange", refresh);
    return () => {
      disposed = true;
      mediaDevices.removeEventListener?.("devicechange", refresh);
    };
  }, []);

  useEffect(() => {
    let disposed = false;
    if (desktopMicrophone !== undefined) {
      void desktopMicrophone.getPermission().then((snapshot) => {
        if (!disposed) setPermission(snapshot.status);
      }).catch(() => {
        if (!disposed) setPermission("unknown");
      });
      return () => { disposed = true; };
    }
    const permissions = typeof navigator === "undefined" ? undefined : navigator.permissions;
    if (permissions === undefined) return;
    let permissionStatus: PermissionStatus | undefined;
    const update = (): void => {
      if (permissionStatus !== undefined && !disposed) setPermission(permissionStatus.state);
    };
    void permissions.query({ name: "microphone" as PermissionName }).then((status) => {
      if (disposed) return;
      permissionStatus = status;
      update();
      status.addEventListener("change", update);
    }).catch(() => undefined);
    return () => {
      disposed = true;
      permissionStatus?.removeEventListener("change", update);
    };
  }, [desktopMicrophone]);

  const support = capability.kind === "ready" ? capability.value.support : undefined;
  const clientCaptureSupported = typeof navigator !== "undefined" && navigator.mediaDevices?.getUserMedia !== undefined;
  const supported = support === "supported" && clientCaptureSupported && capability.kind === "ready"
    && supportsVoiceMediaCapture(capability.value, globalThis.MediaRecorder);
  const selectedDeviceExists = preferences.deviceId === undefined || devices.some((device) => device.deviceId === preferences.deviceId);
  const refinementModels = controller.state.snapshot.settings.providers
    .filter((provider) => provider.enabled)
    .flatMap((provider) => provider.runtimes.flatMap((runtime) => runtime.models
      .filter((model) => supportsManagedTextInference(model.compatibility ?? runtime.compatibility))
      .map((model) => ({
        key: refinementModelKey({ backendId: runtime.backendId, providerId: provider.id, modelId: model.modelId }),
        backendId: runtime.backendId,
        providerId: provider.id,
        modelId: model.modelId,
        label: `${provider.name} · ${model.name} · ${controller.state.snapshot.backends.find((backend) => backend.id === runtime.backendId)?.name ?? runtime.backendId}`
      }))));
  const selectedRefinementModel = refinementModelKey(refinerModel);
  const selectedRefinementFallbackModel = refinementModelKey(refinerFallbackModel);
  const refinementFallbackModels = refinementModels.filter((model) => model.key !== selectedRefinementModel);
  const serviceFormDirty = serviceEnabled !== service.enabled
    || serviceProtocol !== service.protocol
    || serviceEndpoint.trim() !== service.endpoint
    || serviceModel.trim() !== service.model
    || serviceResourceId !== service.resourceId
    || (serviceProtocol === "volcengineSauc" && JSON.stringify(serviceSauc) !== JSON.stringify(service.sauc))
    || serviceKeyless !== service.keyless
    || serviceSecret.trim() !== ""
    || clearServiceCredential
    || fallbackEnabled !== service.fallbackEnabled
    || fallbackProtocol !== service.fallbackProtocol
    || fallbackEndpoint.trim() !== service.fallbackEndpoint
    || fallbackModel.trim() !== service.fallbackModel
    || fallbackResourceId !== service.fallbackResourceId
    || (fallbackProtocol === "volcengineSauc" && JSON.stringify(fallbackSauc) !== JSON.stringify(service.fallbackSauc))
    || fallbackKeyless !== service.fallbackKeyless
    || fallbackSecret.trim() !== ""
    || clearFallbackCredential
    || refinementEnabled !== service.refinementEnabled
    || selectedRefinementModel !== refinementModelKey(service.refinerModel)
    || selectedRefinementFallbackModel !== refinementModelKey(service.refinerFallbackModel);
  const visibleDictionaryState = dictionaryState.source === controller.getVoiceInputDictionary
    ? dictionaryState : { kind: "loading" as const };
  const dictionary = visibleDictionaryState.kind === "ready" ? visibleDictionaryState.value : undefined;
  const dictionaryReadOnly = dictionaryBusy || dictionaryLiveFailed || !dictionaryVisible;
  const dictionaryEntries = dictionary?.entries ?? [];
  const dictionaryCounts = dictionaryEntries.reduce((counts, entry) => ({
    all: counts.all + 1,
    manual: counts.manual + (entry.source === "manual" ? 1 : 0),
    automatic: counts.automatic + (entry.source === "automatic" ? 1 : 0)
  }), { all: 0, manual: 0, automatic: 0 });
  const normalizedDictionarySearch = voiceDictionaryTermKey(dictionarySearch);
  const visibleDictionaryEntries = dictionaryEntries.filter((entry) =>
    (dictionaryFilter === "all" || entry.source === dictionaryFilter)
    && (normalizedDictionarySearch === ""
      || voiceDictionaryTermKey(entry.text).includes(normalizedDictionarySearch)
      || entry.aliases.some((alias) => voiceDictionaryTermKey(alias.text).includes(normalizedDictionarySearch))));

  const commitDictionary = async (
    mutation: (current: VoiceInputDictionarySnapshotView, signal: AbortSignal) => Promise<VoiceInputDictionarySnapshotView>,
    successMessage: string,
    onCommitted?: (previous: VoiceInputDictionarySnapshotView, next: VoiceInputDictionarySnapshotView) => void
  ): Promise<void> => {
    const source = controller.getVoiceInputDictionary;
    if (dictionary === undefined || dictionaryBusy || dictionaryLiveFailedRef.current || !dictionaryVisibleRef.current || dictionarySourceRef.current !== source) return;
    const previous = dictionary;
    const sequence = ++dictionaryRequestRef.current;
    dictionaryAbortRef.current?.abort();
    const request = new AbortController();
    dictionaryAbortRef.current = request;
    const isCurrent = (): boolean => dictionaryRequestRef.current === sequence
      && dictionarySourceRef.current === source && dictionaryVisibleRef.current && !request.signal.aborted;
    setDictionaryBusy(true);
    setDictionaryMessage(undefined);
    try {
      const next = await mutation(previous, request.signal);
      if (!isCurrent()) return;
      setDictionaryState((previous) => previous.source === source && previous.kind === "ready" && previous.value.revision > next.revision
        ? previous : { kind: "ready", source, value: next });
      setDictionaryMessage({ error: false, text: successMessage });
      onCommitted?.(previous, next);
    } catch {
      if (!isCurrent()) return;
      try {
        const current = await source(request.signal);
        if (isCurrent()) setDictionaryState((previous) => previous.source === source && previous.kind === "ready" && previous.value.revision > current.revision
          ? previous : { kind: "ready", source, value: current });
      } catch {
        if (isCurrent()) setDictionaryState({ kind: "error", source });
      }
      if (isCurrent()) {
        setDictionaryMessage({ error: true, text: t("settings.voiceInputDictionarySaveFailed") });
      }
    } finally {
      if (dictionaryRequestRef.current === sequence) setDictionaryBusy(false);
    }
  };

  const addDictionaryEntry = (): void => {
    const term = normalizeVoiceDictionaryTerm(dictionaryDraft);
    if (term === undefined) {
      setDictionaryMessage({ error: true, text: t("settings.voiceInputDictionaryInvalid") });
      return;
    }
    if (dictionary === undefined) return;
    if (dictionary.entries.length >= 1_000
      && !dictionary.entries.some((entry) => voiceDictionaryTermKey(entry.text) === voiceDictionaryTermKey(term))) {
      setDictionaryMessage({ error: true, text: t("settings.voiceInputDictionaryTooLarge") });
      return;
    }
    void commitDictionary(
      (current, signal) => controller.addVoiceInputDictionaryTerms(current.revision, [term], signal),
      t("settings.voiceInputDictionaryAdded"),
      () => setDictionaryDraft("")
    );
  };

  const saveDictionaryEdit = (entryId: string): void => {
    if (dictionary === undefined || editingDictionaryRevision === undefined) return;
    const deleted = editingDictionaryDraft.trim() === "";
    const term = deleted ? undefined : normalizeVoiceDictionaryTerm(editingDictionaryDraft);
    const parsedAliases = deleted ? [] : parseVoiceDictionaryAliasDraft(editingDictionaryAliasesDraft);
    if (!deleted && (term === undefined || parsedAliases === undefined)) {
      setDictionaryMessage({ error: true, text: t("settings.voiceInputDictionaryEditInvalid") });
      return;
    }
    const aliases = term === undefined ? [] : parsedAliases!.filter((alias) =>
      voiceDictionaryTermKey(alias) !== voiceDictionaryTermKey(term));
    const merged = term !== undefined && dictionary.entries.some((entry) => entry.id !== entryId
      && voiceDictionaryTermKey(entry.text) === voiceDictionaryTermKey(term));
    void commitDictionary(
      deleted
        ? (_current, signal) => controller.deleteVoiceInputDictionaryEntry(editingDictionaryRevision, entryId, signal)
        : (_current, signal) => controller.editVoiceInputDictionaryEntry(editingDictionaryRevision, entryId, term!, aliases, signal),
      t(deleted ? "settings.voiceInputDictionaryDeleted"
        : merged ? "settings.voiceInputDictionaryMerged" : "settings.voiceInputDictionaryUpdated"),
      (_previous, next) => {
        dictionaryFocusRef.current = deleted ? entryId
          : next.entries.find((entry) => voiceDictionaryTermKey(entry.text) === voiceDictionaryTermKey(term!))?.id;
        setEditingDictionaryEntryId(undefined);
        setEditingDictionaryDraft("");
        setEditingDictionaryAliasesDraft("");
      }
    );
  };

  const importDictionary = async (file: File | undefined): Promise<void> => {
    if (file === undefined || dictionary === undefined || dictionaryReadOnly) return;
    const source = controller.getVoiceInputDictionary;
    const sequence = dictionaryRequestRef.current;
    const isCurrent = (): boolean => dictionaryVisibleRef.current && !dictionaryLiveFailedRef.current && dictionarySourceRef.current === source && dictionaryRequestRef.current === sequence;
    if (file.size > MAXIMUM_VOICE_DICTIONARY_CSV_BYTES) {
      setDictionaryMessage({ error: true, text: t("settings.voiceInputDictionaryImportTooLarge") });
      return;
    }
    let text: string;
    try { text = await file.text(); }
    catch {
      if (isCurrent()) setDictionaryMessage({ error: true, text: t("settings.voiceInputDictionaryImportFailed") });
      return;
    }
    if (!isCurrent()) return;
    const parsed = parseVoiceDictionaryCsv(text);
    if (!parsed.ok) {
      setDictionaryMessage({ error: true, text: t("settings.voiceInputDictionaryImportFailed") });
      return;
    }
    const entryKeys = new Set(dictionary.entries.map((entry) => voiceDictionaryTermKey(entry.text)));
    for (const term of parsed.terms) entryKeys.add(voiceDictionaryTermKey(term));
    if (entryKeys.size > 1_000) {
      setDictionaryMessage({ error: true, text: t("settings.voiceInputDictionaryTooLarge") });
      return;
    }
    await commitDictionary(
      (current, signal) => controller.addVoiceInputDictionaryTerms(current.revision, parsed.terms, signal),
      t("settings.voiceInputDictionaryImported", { count: parsed.terms.length })
    );
  };

  const saveService = async (): Promise<void> => {
    const lease = serviceLease.current;
    if (lease === undefined || lease.signal.aborted) return;
    invalidateConnectionTest();
    setServiceSaveError(undefined);
    setServiceSaved(false);
    const replacingCredential = serviceSecret.trim() !== "";
    const replacingFallbackCredential = fallbackSecret.trim() !== "";
    if (
      (service.credentialConfigured && !replacingCredential && !clearServiceCredential
        && transcriptionAuthorityChanged(service.protocol, service.endpoint, serviceProtocol, serviceEndpoint, service.sauc, serviceSauc))
      || (service.fallbackCredentialConfigured && !replacingFallbackCredential && !clearFallbackCredential
        && transcriptionAuthorityChanged(service.fallbackProtocol, service.fallbackEndpoint, fallbackProtocol, fallbackEndpoint, service.fallbackSauc, fallbackSauc))
    ) {
      setServiceSaveError(t("settings.voiceInputCredentialRouteChanged"));
      return;
    }
    if (serviceEnabled && !serviceKeyless && !replacingCredential && (!service.credentialConfigured || clearServiceCredential)) {
      setServiceSaveError(t("settings.voiceInputCredentialRequired"));
      return;
    }
    if (replacingCredential && clearServiceCredential) {
      setServiceSaveError(t("settings.voiceInputCredentialReplaceOrClear"));
      return;
    }
    if (
      serviceEnabled && fallbackEnabled && !fallbackKeyless
      && !replacingFallbackCredential
      && (!service.fallbackCredentialConfigured || clearFallbackCredential)
    ) {
      setServiceSaveError(t("settings.voiceInputFallbackCredentialRequired"));
      return;
    }
    if (replacingFallbackCredential && clearFallbackCredential) {
      setServiceSaveError(t("settings.voiceInputCredentialReplaceOrClear"));
      return;
    }
    if (refinementEnabled && refinerModel === undefined) {
      setServiceSaveError(t("settings.voiceInputRefinementModelRequired"));
      return;
    }
    setSavingService(true);
    try {
      await controller.updateVoiceInputServiceSettings({
        enabled: serviceEnabled,
        protocol: serviceProtocol,
        endpoint: serviceEndpoint,
        model: serviceModel,
        resourceId: serviceResourceId,
        ...(serviceProtocol === "volcengineSauc" ? { sauc: serviceSauc } : {}),
        keyless: serviceKeyless,
        ...(replacingCredential ? { secret: serviceSecret } : {}),
        ...(clearServiceCredential ? { clearCredential: true } : {}),
        refinementEnabled,
        refinerModel,
        refinerFallbackModel,
        fallbackEnabled,
        fallbackProtocol,
        fallbackEndpoint,
        fallbackModel,
        fallbackResourceId,
        ...(fallbackProtocol === "volcengineSauc" ? { fallbackSauc } : {}),
        fallbackKeyless,
        ...(replacingFallbackCredential ? { fallbackSecret } : {}),
        ...(clearFallbackCredential ? { clearFallbackCredential: true } : {}),
        expectedRevision: service.revision
      }, lease.signal);
      if (lease.signal.aborted || serviceLease.current !== lease) return;
      setServiceSecret("");
      setClearServiceCredential(false);
      setFallbackSecret("");
      setClearFallbackCredential(false);
      setServiceSaved(true);
    } catch {
      if (!lease.signal.aborted && serviceLease.current === lease) setServiceSaveError(t("settings.voiceInputServiceSaveFailed"));
    } finally {
      if (!lease.signal.aborted && serviceLease.current === lease) setSavingService(false);
    }
  };

  const testServiceConnection = async (): Promise<void> => {
    const lease = serviceLease.current;
    if (lease === undefined || lease.signal.aborted) return;
    const requestId = connectionTestRequestRef.current + 1;
    connectionTestRequestRef.current = requestId;
    setConnectionTest("testing");
    try {
      const result = await controller.testVoiceInputConnection(lease.signal);
      if (lease.signal.aborted || serviceLease.current !== lease || connectionTestRequestRef.current !== requestId) return;
      setConnectionTest(result.ok ? "success" : result.reason);
    } catch {
      if (!lease.signal.aborted && serviceLease.current === lease && connectionTestRequestRef.current === requestId) setConnectionTest("serviceError");
    }
  };

  return <>
    <header className="settings-heading"><h2>{t("settings.voiceInput")}</h2><p>{t("settings.voiceInputBody")}</p></header>
    {capability.kind === "error" && <ErrorBanner message={t("settings.voiceInputCapabilityLoadFailed")} />}
    {deviceError && <ErrorBanner message={t("settings.voiceInputDeviceLoadFailed")} />}
    {serviceSaveError !== undefined && <ErrorBanner message={serviceSaveError} />}
    <section className="settings-card voice-input-settings voice-input-service-settings">
      <div className="setting-row">
        <div><strong>{t("settings.voiceInputServiceEnabled")}</strong><span>{t("settings.voiceInputServiceEnabledHint")}</span></div>
        <SwitchControl checked={serviceEnabled} disabled={savingService} aria-label={t("settings.voiceInputServiceEnabled")} onChange={(event) => { invalidateConnectionTest(); setServiceEnabled(event.target.checked); }} />
      </div>
      <div className="setting-row">
        <div><strong>{t("settings.voiceInputServiceProtocol")}</strong><span>{t("settings.voiceInputServiceProtocolHint")}</span></div>
        <SelectControl value={serviceProtocol} disabled={savingService} aria-label={t("settings.voiceInputServiceProtocol")} onChange={(event) => {
          invalidateConnectionTest();
          const protocol = event.target.value as VoiceInputTranscriptionProtocolView;
          const route = defaultVoiceInputRoute(protocol);
          setServiceProtocol(protocol);
          setServiceEndpoint(route.endpoint);
          setServiceModel(route.model);
          setServiceResourceId(route.resourceId);
          setServiceSauc(defaultVoiceInputSaucSettings());
          setServiceKeyless(false);
          setServiceSecret("");
        }}>
          {VOICE_INPUT_PROTOCOLS.map((protocol) => <option key={protocol} value={protocol}>{t(voiceInputProtocolLabel(protocol))}</option>)}
        </SelectControl>
      </div>
      <div className="setting-row">
        <div><strong>{t("settings.voiceInputServiceEndpoint")}</strong><span>{t("settings.voiceInputServiceEndpointHint")}</span></div>
        <input type="url" value={serviceEndpoint} disabled={savingService} aria-label={t("settings.voiceInputServiceEndpoint")} spellCheck={false} onChange={(event) => { invalidateConnectionTest(); setServiceEndpoint(event.target.value); }} />
      </div>
      {serviceProtocol === "volcengineSauc" ? <div className="setting-row">
        <div><strong>{t("settings.voiceInputServiceResourceId")}</strong><span>{t("settings.voiceInputSaucResourceHint")}</span></div>
        <SelectControl value={serviceResourceId} disabled={savingService} aria-label={t("settings.voiceInputServiceResourceId")} onChange={(event) => { invalidateConnectionTest(); setServiceResourceId(event.target.value); }}>
          {SAUC_RESOURCES.map((id) => <option key={id} value={id}>{id}</option>)}
        </SelectControl>
      </div> : <div className="setting-row">
        <div><strong>{t("settings.voiceInputServiceModel")}</strong><span>{t("settings.voiceInputServiceModelHint")}</span></div>
        <input value={serviceModel} disabled={savingService} aria-label={t("settings.voiceInputServiceModel")} spellCheck={false} onChange={(event) => { invalidateConnectionTest(); setServiceModel(event.target.value); }} />
      </div>}
      {serviceProtocol === "volcengineSauc" && <SaucFields value={serviceSauc} disabled={savingService} t={t} onChange={(value) => {
        invalidateConnectionTest();
        if (value.authentication !== serviceSauc.authentication || value.appId !== serviceSauc.appId) setServiceSecret("");
        if (value.mode !== serviceSauc.mode) { try { setServiceEndpoint(voiceInputSaucEndpoint(serviceEndpoint, value.mode)); } catch { /* Keep the invalid endpoint visible for correction. */ } }
        setServiceSauc(value);
      }} />}
      {serviceProtocol !== "volcengineSauc" && <div className="setting-row">
        <div><strong>{t("settings.voiceInputServiceKeyless")}</strong><span>{t("settings.voiceInputServiceKeylessHint")}</span></div>
        <SwitchControl checked={serviceKeyless} disabled={savingService} aria-label={t("settings.voiceInputServiceKeyless")} onChange={(event) => { invalidateConnectionTest(); setServiceKeyless(event.target.checked); }} />
      </div>}
      <div className="setting-row">
        <div><strong>{t(serviceProtocol === "volcengineSauc" && serviceSauc.authentication === "accessToken" ? "settings.voiceInputAccessToken" : "settings.voiceInputServiceApiKey")}</strong><span>{service.credentialConfigured ? t("settings.voiceInputCredentialStored") : t("settings.voiceInputCredentialNotStored")}</span></div>
        <input
          type="password"
          value={serviceSecret}
          disabled={savingService || serviceKeyless}
          autoComplete="off"
          aria-label={t(serviceProtocol === "volcengineSauc" && serviceSauc.authentication === "accessToken" ? "settings.voiceInputAccessToken" : "settings.voiceInputServiceApiKey")}
          placeholder={service.credentialConfigured ? t("settings.voiceInputCredentialUnchanged") : t("settings.voiceInputCredentialPlaceholder")}
          onChange={(event) => {
            invalidateConnectionTest();
            setServiceSecret(event.target.value);
            if (event.target.value !== "") setClearServiceCredential(false);
          }}
        />
      </div>
      {service.credentialConfigured && <div className="setting-row">
        <div><strong>{t("settings.voiceInputClearCredential")}</strong><span>{t(serviceProtocol === "volcengineSauc" ? "settings.voiceInputClearRequiredCredentialHint" : "settings.voiceInputClearCredentialHint")}</span></div>
        <SwitchControl checked={clearServiceCredential} disabled={savingService} aria-label={t("settings.voiceInputClearCredential")} onChange={(event) => {
          invalidateConnectionTest();
          setClearServiceCredential(event.target.checked);
          if (event.target.checked) setServiceSecret("");
        }} />
      </div>}
      <div className="setting-row">
        <div><strong>{t("settings.voiceInputFallbackEnabled")}</strong><span>{t("settings.voiceInputFallbackEnabledHint")}</span></div>
        <SwitchControl checked={fallbackEnabled} disabled={savingService} aria-label={t("settings.voiceInputFallbackEnabled")} onChange={(event) => { invalidateConnectionTest(); setFallbackEnabled(event.target.checked); }} />
      </div>
      {fallbackEnabled && <>
        <div className="setting-row">
          <div><strong>{t("settings.voiceInputFallbackProtocol")}</strong><span>{t("settings.voiceInputFallbackProtocolHint")}</span></div>
          <SelectControl value={fallbackProtocol} disabled={savingService} aria-label={t("settings.voiceInputFallbackProtocol")} onChange={(event) => {
            invalidateConnectionTest();
            const protocol = event.target.value as VoiceInputTranscriptionProtocolView;
            const route = defaultVoiceInputRoute(protocol);
            setFallbackProtocol(protocol);
            setFallbackEndpoint(route.endpoint);
            setFallbackModel(route.model);
            setFallbackResourceId(route.resourceId);
            setFallbackSauc(defaultVoiceInputSaucSettings());
            setFallbackKeyless(false);
            setFallbackSecret("");
          }}>
            {VOICE_INPUT_PROTOCOLS.map((protocol) => <option key={protocol} value={protocol}>{t(voiceInputProtocolLabel(protocol))}</option>)}
          </SelectControl>
        </div>
        <div className="setting-row">
          <div><strong>{t("settings.voiceInputFallbackEndpoint")}</strong><span>{t("settings.voiceInputFallbackEndpointHint")}</span></div>
          <input type="url" value={fallbackEndpoint} disabled={savingService} aria-label={t("settings.voiceInputFallbackEndpoint")} spellCheck={false} onChange={(event) => { invalidateConnectionTest(); setFallbackEndpoint(event.target.value); }} />
        </div>
        {fallbackProtocol === "volcengineSauc" ? <div className="setting-row">
          <div><strong>{t("settings.voiceInputFallbackResourceId")}</strong><span>{t("settings.voiceInputSaucResourceHint")}</span></div>
          <SelectControl value={fallbackResourceId} disabled={savingService} aria-label={t("settings.voiceInputFallbackResourceId")} onChange={(event) => { invalidateConnectionTest(); setFallbackResourceId(event.target.value); }}>
            {SAUC_RESOURCES.map((id) => <option key={id} value={id}>{id}</option>)}
          </SelectControl>
        </div> : <div className="setting-row">
          <div><strong>{t("settings.voiceInputFallbackModel")}</strong><span>{t("settings.voiceInputServiceModelHint")}</span></div>
          <input value={fallbackModel} disabled={savingService} aria-label={t("settings.voiceInputFallbackModel")} spellCheck={false} onChange={(event) => { invalidateConnectionTest(); setFallbackModel(event.target.value); }} />
        </div>}
        {fallbackProtocol === "volcengineSauc" && <SaucFields value={fallbackSauc} disabled={savingService} backup t={t} onChange={(value) => {
          invalidateConnectionTest();
          if (value.authentication !== fallbackSauc.authentication || value.appId !== fallbackSauc.appId) setFallbackSecret("");
          if (value.mode !== fallbackSauc.mode) { try { setFallbackEndpoint(voiceInputSaucEndpoint(fallbackEndpoint, value.mode)); } catch { /* Keep the invalid endpoint visible for correction. */ } }
          setFallbackSauc(value);
        }} />}
        {fallbackProtocol !== "volcengineSauc" && <div className="setting-row">
          <div><strong>{t("settings.voiceInputFallbackKeyless")}</strong><span>{t("settings.voiceInputServiceKeylessHint")}</span></div>
          <SwitchControl checked={fallbackKeyless} disabled={savingService} aria-label={t("settings.voiceInputFallbackKeyless")} onChange={(event) => { invalidateConnectionTest(); setFallbackKeyless(event.target.checked); }} />
        </div>}
        <div className="setting-row">
          <div><strong>{t(fallbackProtocol === "volcengineSauc" && fallbackSauc.authentication === "accessToken" ? "settings.voiceInputFallbackAccessToken" : "settings.voiceInputFallbackApiKey")}</strong><span>{service.fallbackCredentialConfigured ? t("settings.voiceInputCredentialStored") : t("settings.voiceInputCredentialNotStored")}</span></div>
          <input
            type="password"
            value={fallbackSecret}
            disabled={savingService || fallbackKeyless}
            autoComplete="off"
            aria-label={t(fallbackProtocol === "volcengineSauc" && fallbackSauc.authentication === "accessToken" ? "settings.voiceInputFallbackAccessToken" : "settings.voiceInputFallbackApiKey")}
            placeholder={service.fallbackCredentialConfigured ? t("settings.voiceInputCredentialUnchanged") : t("settings.voiceInputCredentialPlaceholder")}
            onChange={(event) => {
              invalidateConnectionTest();
              setFallbackSecret(event.target.value);
              if (event.target.value !== "") setClearFallbackCredential(false);
            }}
          />
        </div>
        {service.fallbackCredentialConfigured && <div className="setting-row">
          <div><strong>{t("settings.voiceInputClearFallbackCredential")}</strong><span>{t(fallbackProtocol === "volcengineSauc" ? "settings.voiceInputClearRequiredCredentialHint" : "settings.voiceInputClearCredentialHint")}</span></div>
          <SwitchControl checked={clearFallbackCredential} disabled={savingService} aria-label={t("settings.voiceInputClearFallbackCredential")} onChange={(event) => {
            invalidateConnectionTest();
            setClearFallbackCredential(event.target.checked);
            if (event.target.checked) setFallbackSecret("");
          }} />
        </div>}
      </>}
      <div className="setting-row">
        <div><strong>{t("settings.voiceInputRefinementEnabled")}</strong><span>{t("settings.voiceInputRefinementEnabledHint")}</span></div>
        <SwitchControl checked={refinementEnabled} disabled={savingService} aria-label={t("settings.voiceInputRefinementEnabled")} onChange={(event) => { invalidateConnectionTest(); setRefinementEnabled(event.target.checked); }} />
      </div>
      {refinementEnabled && <div className="setting-row">
        <div><strong>{t("settings.voiceInputRefinementModel")}</strong><span>{refinementModels.length === 0 ? t("settings.voiceInputRefinementNoModels") : t("settings.voiceInputRefinementModelHint")}</span></div>
        <SelectControl
          value={selectedRefinementModel}
          disabled={savingService || refinementModels.length === 0}
          aria-label={t("settings.voiceInputRefinementModel")}
          onChange={(event) => {
            invalidateConnectionTest();
            const selected = refinementModels.find((model) => model.key === event.target.value);
            setRefinerModel(selected === undefined ? undefined : { backendId: selected.backendId, providerId: selected.providerId, modelId: selected.modelId });
            if (selected?.key === selectedRefinementFallbackModel) {
              setRefinerFallbackModel(undefined);
            }
          }}
        >
          <option value="">{t("settings.voiceInputRefinementSelectModel")}</option>
          {refinementModels.map((model) => <option key={model.key} value={model.key}>{model.label}</option>)}
        </SelectControl>
      </div>}
      {refinementEnabled && <div className="setting-row">
        <div><strong>{t("settings.voiceInputRefinementFallbackModel")}</strong><span>{t("settings.voiceInputRefinementFallbackModelHint")}</span></div>
        <SelectControl
          value={selectedRefinementFallbackModel}
          disabled={savingService || selectedRefinementModel === "" || refinementFallbackModels.length === 0}
          aria-label={t("settings.voiceInputRefinementFallbackModel")}
          onChange={(event) => {
            invalidateConnectionTest();
            const selected = refinementFallbackModels.find((model) => model.key === event.target.value);
            setRefinerFallbackModel(selected === undefined ? undefined : { backendId: selected.backendId, providerId: selected.providerId, modelId: selected.modelId });
          }}
        >
          <option value="">{t("settings.voiceInputRefinementFallbackNone")}</option>
          {refinementFallbackModels.map((model) => <option key={model.key} value={model.key}>{model.label}</option>)}
        </SelectControl>
      </div>}
      <div className="voice-input-service-actions">
        <span role={isVoiceConnectionFailure(connectionTest) ? "alert" : "status"}>{connectionTest === "idle"
          ? serviceSaved ? t("settings.voiceInputServiceSaved") : t("settings.voiceInputServiceSecureHint")
          : connectionTest === "testing" ? t("settings.voiceInputConnectionTesting")
            : connectionTest === "success" ? t("settings.voiceInputConnectionSuccess")
              : t(voiceInputConnectionFailureKey(connectionTest))}</span>
        <div>
          <Button tone="ghost" disabled={savingService || connectionTest === "testing" || serviceFormDirty} title={serviceFormDirty ? t("settings.voiceInputConnectionSaveFirst") : t("settings.voiceInputConnectionHint")} onClick={() => void testServiceConnection()}>{t("settings.voiceInputConnectionTest")}</Button>
          <Button tone="primary" disabled={savingService} onClick={() => void saveService()}>{savingService ? t("settings.voiceInputServiceSaving") : t("settings.voiceInputServiceSave")}</Button>
        </div>
      </div>
    </section>
    <section className="settings-card voice-input-settings">
      <div className="setting-row">
        <div><strong>{t("settings.voiceInputAvailability")}</strong><span>{capability.kind === "ready" ? capability.value.reason ?? t("settings.voiceInputServiceManaged") : t("settings.voiceInputServiceManaged")}</span></div>
        <Pill tone={supported ? "success" : capability.kind === "loading" ? "neutral" : "warning"}>
          {capability.kind === "loading" ? t("settings.voiceInputChecking") : supported ? t("settings.voiceInputSupported") : t("settings.voiceInputUnavailable")}
        </Pill>
      </div>
      <div className="setting-row">
        <div><strong>{t("settings.voiceInputService")}</strong><span>{t("settings.voiceInputServiceHint")}</span></div>
        <span className="setting-row__value">{service.enabled ? `${service.protocol === "volcengineSauc" ? service.resourceId : service.model} · ${t(voiceInputProtocolLabel(service.protocol))}` : t("settings.voiceInputServiceDisabled")}</span>
      </div>
      <div className="setting-row">
        <div><strong>{t("settings.voiceInputPermission")}</strong><span>{permissionLabel(permission, t)}</span></div>
        {desktopMicrophone !== undefined && permission !== "granted" && <Button tone="ghost" onClick={() => void desktopMicrophone.openSettings()}>{t("settings.voiceInputOpenPermissionSettings")}</Button>}
      </div>
      {window.jokoDesktop?.localAsr && controller.state.activeProfile && <DesktopLocalAsrSettings
        api={window.jokoDesktop.localAsr} enabled={preferences.offlineDictation === true} disabled={invalidPreferences} t={t} />}
      {window.jokoDesktop?.voiceSpeaker && controller.state.activeProfile && <DesktopSpeakerSettings
        key={controller.state.activeProfile.id} api={window.jokoDesktop.voiceSpeaker} profileId={controller.state.activeProfile.id}
        deviceId={preferences.deviceId} t={t} />}
      <div className="setting-row">
        <div><strong>{t("settings.voiceInputLocale")}</strong><span>{capability.kind === "ready" && !capability.value.supportsLocale ? t("settings.voiceInputLocaleAutomaticHint") : t("settings.voiceInputBody")}</span></div>
        <SelectControl
          aria-label={t("settings.voiceInputLocale")}
          value={capability.kind === "ready" && !capability.value.supportsLocale ? "auto" : preferences.locale}
          disabled={invalidPreferences || capability.kind === "ready" && !capability.value.supportsLocale}
          onChange={(event) => setPreferences(writeVoiceInputPreferences({ locale: event.target.value }))}
        >
          <option value="auto">{t("settings.voiceInputLocaleAuto")}</option>
          {VOICE_INPUT_LOCALES.map((locale) => <option key={locale} value={locale}
            disabled={capability.kind === "ready" && voiceInputRecognitionLocale(locale, capability.value) === undefined}>{voiceInputLocaleLabel(locale, t)}</option>)}
        </SelectControl>
      </div>
      <div className="setting-row">
        <div><strong>{t("settings.voiceInputDevice")}</strong><span>{permission === "granted" ? t("settings.voiceInputSupported") : permissionLabel(permission, t)}</span></div>
        <SelectControl
          aria-label={t("settings.voiceInputDevice")}
          value={preferences.deviceId ?? ""}
          disabled={invalidPreferences}
          onChange={(event) => setPreferences(writeVoiceInputPreferences({ deviceId: event.target.value }))}
        >
          <option value="">{t("settings.voiceInputDeviceDefault")}</option>
          {!selectedDeviceExists && preferences.deviceId !== undefined && <option value={preferences.deviceId}>{t("settings.voiceInputUnavailable")}</option>}
          {devices.map((device, index) => <option key={device.deviceId} value={device.deviceId}>{device.label || t("settings.voiceInputDeviceUnknown", { number: index + 1 })}</option>)}
        </SelectControl>
      </div>
      <div className="setting-row">
        <div><strong>{t("settings.voiceInputShortcut")}</strong><span>{shortcutError ?? (waylandVoice ? t("settings.waylandVoice.preferred") : globalVoiceShortcutHint(desktopGlobalVoice !== undefined, globalShortcutRegistration, t))}</span></div>
        <div className="voice-input-shortcut-control">
          <kbd>{recordingShortcut ? t("settings.voiceInputShortcutRecording") : formatVoiceInputShortcut(preferences.shortcut, typeof navigator === "undefined" ? "" : navigator.platform) || t("settings.voiceInputShortcutOff")}</kbd>
          <Button tone="ghost" disabled={invalidPreferences} onClick={() => {
            setShortcutError(undefined);
            setRecordingShortcut((current) => !current);
          }}>{recordingShortcut ? t("settings.voiceInputShortcutCancel") : t("settings.voiceInputShortcutChange")}</Button>
          {preferences.shortcut !== "disabled" && <Button tone="ghost" disabled={invalidPreferences} onClick={() => saveShortcutPreference("disabled")}>{t("settings.voiceInputShortcutDisable")}</Button>}
          {!voiceInputShortcutsEqual(preferences.shortcut, defaultVoiceInputShortcut()) && <Button tone="ghost" disabled={invalidPreferences} onClick={() => saveShortcutPreference(defaultVoiceInputShortcut())}>{t("settings.voiceInputShortcutReset")}</Button>}
        </div>
      </div>
      <WaylandVoiceSettings status={waylandVoice} t={t} />
      {desktopGlobalVoice !== undefined && window.jokoDesktop?.platform === "darwin" && <div className="setting-row">
        <div><strong>{t("settings.voiceInputGlobalAccessibility")}</strong><span>{t(globalAccessibility === "granted" ? "settings.voiceInputGlobalAccessibilityGranted" : "settings.voiceInputGlobalAccessibilityHint")}</span></div>
        {globalAccessibility !== "granted" && <Button tone="ghost" onClick={() => void desktopGlobalVoice.openAccessibility()}>{t("settings.voiceInputOpenAccessibilitySettings")}</Button>}
      </div>}
      {desktopGlobalVoice !== undefined && window.jokoDesktop?.platform === "darwin" && <div className="setting-row">
        <div><strong>{t("settings.voiceInputGlobalInputMonitoring")}</strong><span>{t(globalInputMonitoring === "granted" ? "settings.voiceInputGlobalInputMonitoringGranted" : "settings.voiceInputGlobalInputMonitoringHint")}</span></div>
        {globalInputMonitoring !== "granted" && <Button tone="ghost" onClick={() => void desktopGlobalVoice.openInputMonitoring()}>{t("settings.voiceInputOpenInputMonitoringSettings")}</Button>}
      </div>}
      <div className="setting-row">
        <div><strong>{t("settings.voiceInputInteractionSound")}</strong><span>{t("settings.voiceInputInteractionSoundHint")}</span></div>
        <SwitchControl disabled={invalidPreferences} checked={preferences.playInteractionSound} aria-label={t("settings.voiceInputInteractionSound")} onChange={(event) => setPreferences(writeVoiceInputPreferences({ playInteractionSound: event.target.checked }))} />
      </div>
      {desktopGlobalVoice !== undefined && (window.jokoDesktop?.platform === "darwin" || window.jokoDesktop?.platform === "win32") && <div className="setting-row">
        <div><strong>{t("settings.voiceInputMuteSystemAudio")}</strong><span>{t("settings.voiceInputMuteSystemAudioHint")}</span></div>
        <SwitchControl disabled={invalidPreferences} checked={preferences.muteOtherSounds} aria-label={t("settings.voiceInputMuteSystemAudio")} onChange={(event) => setPreferences(writeVoiceInputPreferences({ muteOtherSounds: event.target.checked }))} />
      </div>}
      <div className="setting-row">
        <div><strong>{t("settings.voiceInputFastActivation")}</strong><span>{t("settings.voiceInputFastActivationHint")}</span></div>
        <SwitchControl disabled={invalidPreferences} checked={preferences.fastActivationEnabled} aria-label={t("settings.voiceInputFastActivation")} onChange={(event) => setPreferences(writeVoiceInputPreferences({ fastActivationEnabled: event.target.checked }))} />
      </div>
      {invalidPreferences && <div className="setting-row">
        <div><strong>{t("settings.voiceInputPreferencesReset")}</strong><span>{t(window.jokoDesktop?.localAsr
          ? "voice.local.resetHint" : "settings.voiceInputPreferencesResetHint")}</span></div>
        <Button tone="ghost" onClick={() => { setPreferences(resetVoiceInputPreferences()); setInvalidPreferences(false); }}>{t("settings.voiceInputPreferencesReset")}</Button>
      </div>}
      <div className="voice-input-setting-stack">
        <div className="setting-row">
          <div><strong>{t("settings.voiceInputRecognitionContext")}</strong><span>{t("settings.voiceInputRecognitionContextHint")}</span></div>
          <SwitchControl checked={recognitionEnabled} aria-label={t("settings.voiceInputRecognitionContext")}
            onChange={(event) => { setRecognitionEnabled(event.target.checked); setRecognitionError(false); }} />
        </div>
        {capability.kind === "ready" && !capability.value.supportsRecognitionContext && <p>{t("settings.voiceInputRecognitionContextUnavailable")}</p>}
        {recognitionTexts.map((text, index) => <div className="voice-input-setting-stack" key={index}>
          <textarea value={text} rows={3} aria-label={t("settings.voiceInputRecognitionContextItem", { number: index + 1 })}
            onChange={(event) => { setRecognitionTexts(recognitionTexts.map((value, position) => position === index ? event.target.value : value)); setRecognitionError(false); }} />
          <Button tone="ghost" onClick={() => { setRecognitionTexts(recognitionTexts.filter((_value, position) => position !== index)); setRecognitionError(false); }}>{t("settings.voiceInputRecognitionContextRemove", { number: index + 1 })}</Button>
        </div>)}
        {recognitionError && <ErrorBanner message={t("settings.voiceInputRecognitionContextInvalid")} />}
        <div className="voice-input-service-actions">
          <Button tone="ghost" disabled={recognitionTexts.length >= 20} onClick={() => setRecognitionTexts([...recognitionTexts, ""])}>{t("settings.voiceInputRecognitionContextAdd")}</Button>
          <Button disabled={invalidPreferences} onClick={() => {
            try {
              const context = voiceInputRecognitionContextFromTexts(recognitionTexts);
              setPreferences(writeVoiceInputPreferences({ recognitionContextEnabled: recognitionEnabled, contextData: context?.contextData.map((item) => item.text) ?? [] }));
              setRecognitionError(false);
            } catch { setRecognitionError(true); }
          }}>{t("settings.voiceInputRecognitionContextSave")}</Button>
        </div>
      </div>
      {refinementEnabled && <>
        <div className="voice-input-setting-stack">
          <div className="voice-input-setting-copy"><strong>{t("settings.voiceInputRefinementInstructions")}</strong><span>{t("settings.voiceInputRefinementInstructionsHint")}</span></div>
          <textarea
            value={preferences.refinementInstructions}
            disabled={invalidPreferences}
            maxLength={MAXIMUM_VOICE_REFINEMENT_INSTRUCTIONS_CHARACTERS}
            rows={4}
            aria-label={t("settings.voiceInputRefinementInstructions")}
            placeholder={t("settings.voiceInputRefinementInstructionsPlaceholder")}
            onChange={(event) => setPreferences(writeVoiceInputPreferences({ refinementInstructions: event.target.value }))}
          />
        </div>
        <div className="setting-row">
          <div><strong>{t("settings.voiceInputAutoDictionary")}</strong><span>{t("settings.voiceInputAutoDictionaryHint")}</span></div>
          <SwitchControl disabled={invalidPreferences} checked={preferences.autoDictionaryEnabled} aria-label={t("settings.voiceInputAutoDictionary")} onChange={(event) => setPreferences(writeVoiceInputPreferences({ autoDictionaryEnabled: event.target.checked }))} />
        </div>
        <div className="setting-row">
          <div><strong>{t("settings.voiceInputDictionarySync")}</strong><span>{t("settings.voiceInputDictionarySyncHint")}</span></div>
          <SwitchControl
            checked={dictionary?.syncEnabled === true}
            disabled={dictionary === undefined || dictionaryReadOnly}
            aria-label={t("settings.voiceInputDictionarySync")}
            onChange={(event) => {
              const enabled = event.target.checked;
              void commitDictionary(
                (current, signal) => controller.setVoiceInputDictionarySyncEnabled(current.revision, enabled, signal),
                t(enabled ? "settings.voiceInputDictionarySyncEnabled" : "settings.voiceInputDictionarySyncDisabled")
              );
            }}
          />
        </div>
        <VoiceDictionaryPeers api={controller} t={t} enabled={dictionary?.syncEnabled ?? false} />
        <div className="voice-input-setting-stack">
          <div className="voice-input-setting-copy"><strong>{t("settings.voiceInputDictionary")}</strong><span>{t("settings.voiceInputDictionaryHint")}</span></div>
          <div className="voice-input-dictionary-add">
            <input
              value={dictionaryDraft}
              maxLength={MAXIMUM_VOICE_DICTIONARY_TERM_CHARACTERS}
              aria-label={t("settings.voiceInputDictionaryNewTerm")}
              placeholder={t("settings.voiceInputDictionaryPlaceholder")}
              disabled={dictionary === undefined || dictionaryReadOnly}
              onChange={(event) => {
                setDictionaryDraft(event.target.value);
                setDictionaryMessage(undefined);
              }}
              onKeyDown={(event) => {
                if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
                event.preventDefault();
                addDictionaryEntry();
              }}
            />
            <Button tone="primary" disabled={dictionary === undefined || dictionaryReadOnly || dictionaryDraft.trim() === ""} onClick={addDictionaryEntry}>{t("settings.voiceInputDictionaryAdd")}</Button>
          </div>
          <div className="voice-input-dictionary-toolbar">
            <input
              type="search"
              ref={dictionarySearchRef}
              value={dictionarySearch}
              aria-label={t("settings.voiceInputDictionarySearch")}
              placeholder={t("settings.voiceInputDictionarySearch")}
              onChange={(event) => setDictionarySearch(event.target.value)}
            />
            <SelectControl value={dictionaryFilter} aria-label={t("settings.voiceInputDictionaryFilter")} onChange={(event) => setDictionaryFilter(event.target.value as typeof dictionaryFilter)}>
              <option value="all">{t("settings.voiceInputDictionaryFilterAll", { count: dictionaryCounts.all })}</option>
              <option value="manual">{t("settings.voiceInputDictionaryFilterManual", { count: dictionaryCounts.manual })}</option>
              <option value="automatic">{t("settings.voiceInputDictionaryFilterAutomatic", { count: dictionaryCounts.automatic })}</option>
            </SelectControl>
          </div>
          <div className="voice-input-dictionary-actions">
            <span className={dictionaryLiveFailed || dictionaryMessage?.error === true || visibleDictionaryState.kind === "error" ? "is-error" : undefined} role={dictionaryLiveFailed || dictionaryMessage?.error === true || visibleDictionaryState.kind === "error" ? "alert" : "status"}>{dictionaryLiveFailed ? t("settings.voiceInputDictionaryLoadFailed") : dictionaryMessage?.text
              ?? (visibleDictionaryState.kind === "loading" ? t("settings.voiceInputDictionaryLoading")
                : visibleDictionaryState.kind === "error" ? t("settings.voiceInputDictionaryLoadFailed")
                  : t("settings.voiceInputDictionaryCountRich", { entries: dictionaryCounts.all, candidates: dictionary?.candidates.length ?? 0 }))}</span>
            {(dictionaryLiveFailed || visibleDictionaryState.kind === "error") && <Button tone="ghost" disabled={dictionaryBusy} onClick={loadDictionary}>{t("common.retry")}</Button>}
            <label className="button button--ghost" aria-disabled={dictionary === undefined || dictionaryReadOnly} htmlFor="voice-input-dictionary-import">{t("settings.voiceInputDictionaryImport")}</label>
            <input
              id="voice-input-dictionary-import"
              className="sr-only"
              type="file"
              accept=".csv,text/csv"
              disabled={dictionary === undefined || dictionaryReadOnly}
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = "";
                void importDictionary(file);
              }}
            />
          </div>
          <div className="voice-input-dictionary-list" ref={dictionaryListRef}>
            {visibleDictionaryState.kind !== "ready"
              ? <p className="voice-input-dictionary-empty">{t(visibleDictionaryState.kind === "loading"
                  ? "settings.voiceInputDictionaryLoading"
                  : "settings.voiceInputDictionaryLoadFailed")}</p>
              : visibleDictionaryEntries.length === 0
              ? <p className="voice-input-dictionary-empty">{t(normalizedDictionarySearch === "" && dictionaryFilter === "all"
                  ? "settings.voiceInputDictionaryEmpty"
                  : "settings.voiceInputDictionaryNoMatches")}</p>
              : visibleDictionaryEntries.map((entry) => <article key={entry.id} data-dictionary-entry-id={entry.id}>
                  <div className="voice-input-dictionary-entry-copy">
                    {editingDictionaryEntryId === entry.id
                      ? <><input
                          autoFocus
                          value={editingDictionaryDraft}
                          disabled={dictionaryReadOnly}
                          maxLength={MAXIMUM_VOICE_DICTIONARY_TERM_CHARACTERS}
                          aria-label={t("settings.voiceInputDictionaryEditTerm")}
                          onChange={(event) => setEditingDictionaryDraft(event.target.value)}
                          onKeyDown={(event) => {
                            if (event.key === "Escape") {
                              setEditingDictionaryEntryId(undefined);
                              setEditingDictionaryDraft("");
                            } else if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                              event.preventDefault();
                              saveDictionaryEdit(entry.id);
                            }
                          }}
                        />{dictionaryEntries.some((candidate) => candidate.id !== entry.id
                          && voiceDictionaryTermKey(candidate.text) === voiceDictionaryTermKey(editingDictionaryDraft))
                          && <small role="status">{t("settings.voiceInputDictionaryMergeHint")}</small>}<label className="field">
                          <span>{t("settings.voiceInputDictionaryEditAliases")}</span>
                          <textarea
                            rows={3}
                            value={editingDictionaryAliasesDraft}
                            disabled={dictionaryReadOnly}
                            aria-label={t("settings.voiceInputDictionaryEditAliases")}
                            onChange={(event) => setEditingDictionaryAliasesDraft(event.target.value)}
                            onKeyDown={(event) => {
                              if (event.key === "Escape") {
                                setEditingDictionaryEntryId(undefined);
                                setEditingDictionaryDraft("");
                                setEditingDictionaryAliasesDraft("");
                              }
                            }}
                          />
                          <small>{t("settings.voiceInputDictionaryEditAliasesHint")}</small>
                        </label></>
                      : <><strong>{entry.text}</strong>{entry.aliases.length > 0 && <small>{t("settings.voiceInputDictionaryAliases", { aliases: entry.aliases.map((alias) => alias.text).join(", ") })}</small>}</>}
                  </div>
                  <div className="voice-input-dictionary-entry-meta">
                    <Pill tone={entry.source === "manual" ? "neutral" : "success"}>{t(entry.source === "manual" ? "settings.voiceInputDictionaryManual" : "settings.voiceInputDictionaryAutomatic")}</Pill>
                    {entry.frequency > 1 && <small>{t("settings.voiceInputDictionaryFrequency", { count: entry.frequency })}</small>}
                  </div>
                  <div className="voice-input-dictionary-entry-actions">
                    {editingDictionaryEntryId === entry.id
                      ? <>
                          <Button tone="primary" disabled={dictionaryReadOnly} onClick={() => saveDictionaryEdit(entry.id)}>{t("common.save")}</Button>
                          <Button tone="ghost" disabled={dictionaryBusy} onClick={() => {
                            setEditingDictionaryEntryId(undefined);
                            setEditingDictionaryDraft("");
                            setEditingDictionaryAliasesDraft("");
                          }}>{t("common.cancel")}</Button>
                        </>
                      : <>
                          <Button tone="ghost" disabled={dictionaryReadOnly} data-dictionary-edit onClick={() => {
                            setEditingDictionaryEntryId(entry.id);
                            setEditingDictionaryRevision(dictionary!.revision);
                            setEditingDictionaryDraft(entry.text);
                            setEditingDictionaryAliasesDraft(entry.aliases.map((alias) => alias.text).join("\n"));
                            setDictionaryMessage(undefined);
                          }}>{t("common.edit")}</Button>
                          <Button tone="ghost" disabled={dictionaryReadOnly} onClick={() => {
                            void commitDictionary(
                              (current, signal) => controller.deleteVoiceInputDictionaryEntry(current.revision, entry.id, signal),
                              t("settings.voiceInputDictionaryDeleted"),
                              () => { if (editingDictionaryEntryId === entry.id) setEditingDictionaryEntryId(undefined); }
                            );
                          }}>{t("common.delete")}</Button>
                        </>}
                  </div>
                </article>)}
          </div>
        </div>
      </>}
    </section>
    <section className="settings-card settings-card--content voice-input-usage-settings" aria-label={t("settings.voiceInputUsage") }>
      <div className="voice-input-usage-heading">
        <div><strong>{t("settings.voiceInputUsage")}</strong><span>{t("settings.voiceInputUsageHint")}</span></div>
        <Button tone="ghost" disabled={usage.sessionCount === 0 && usage.entries.length === 0} onClick={() => {
          setUsage(resetVoiceInputUsage());
          setHistoryMessage(t("settings.voiceInputUsageResetDone"));
        }}>{t("settings.voiceInputUsageReset")}</Button>
      </div>
      <dl className="voice-input-usage-grid">
        <div><dt>{t("settings.voiceInputUsageDuration")}</dt><dd>{formatVoiceDuration(usage.totalAudioMs)}</dd></div>
        <div><dt>{t("settings.voiceInputUsageSessions")}</dt><dd>{usage.sessionCount}</dd></div>
        <div><dt>{t("settings.voiceInputUsageOutcomes")}</dt><dd>{t("settings.voiceInputUsageOutcomeCounts", { noSpeech: usage.noSpeechSessionCount, failed: usage.failedSessionCount })}</dd></div>
      </dl>
      <button type="button" className="voice-input-history-toggle" aria-expanded={historyExpanded} onClick={() => setHistoryExpanded((current) => !current)}>
        <span>{t("settings.voiceInputHistory")} ({usage.entries.length})</span>
        <span aria-hidden="true">{historyExpanded ? "−" : "+"}</span>
      </button>
      {historyMessage !== undefined && <span className="voice-input-history-status" role="status">{historyMessage}</span>}
      {historyExpanded && <div className="voice-input-history-list">
        {usage.entries.length === 0
          ? <p>{t("settings.voiceInputHistoryEmpty")}</p>
          : usage.entries.map((entry) => <article key={entry.id}>
              <div><p>{entry.text}</p><time dateTime={new Date(entry.createdAt).toISOString()}>{new Date(entry.createdAt).toLocaleString()}</time></div>
              <div className="voice-input-history-actions">
                <button type="button" onClick={() => {
                  void navigator.clipboard.writeText(entry.text).then(() => setHistoryMessage(t("settings.voiceInputHistoryCopied"))).catch(() => setHistoryMessage(t("settings.voiceInputHistoryCopyFailed")));
                }}>{t("settings.voiceInputHistoryCopy")}</button>
                <button type="button" onClick={() => {
                  setUsage(deleteVoiceInputHistoryEntry(entry.id));
                  setHistoryMessage(t("settings.voiceInputHistoryDeleted"));
                }}>{t("settings.voiceInputHistoryDelete")}</button>
              </div>
            </article>)}
      </div>}
    </section>
  </>;
}

function permissionLabel(permission: MicrophonePermissionState, t: Translator): string {
  if (permission === "granted") return t("settings.voiceInputPermissionGranted");
  if (permission === "denied") return t("settings.voiceInputPermissionDenied");
  if (permission === "prompt") return t("settings.voiceInputPermissionPrompt");
  return t("settings.voiceInputPermissionUnknown");
}

function globalVoiceShortcutHint(
  available: boolean,
  registration: { readonly accepted: true; readonly activation: "hold" | "toggle" }
    | { readonly accepted: false; readonly reason: "unsupported" | "in-use" | "permission" }
    | undefined,
  t: Translator
): string {
  if (!available) return t("settings.voiceInputShortcutHint");
  if (registration?.accepted === false) {
    if (registration.reason === "in-use") return t("settings.voiceInputGlobalShortcutInUse");
    if (registration.reason === "permission") return t("settings.voiceInputGlobalShortcutPermission");
    return t("settings.voiceInputGlobalShortcutUnsupported");
  }
  return t(registration?.activation === "hold"
    ? "settings.voiceInputGlobalShortcutHoldHint"
    : "settings.voiceInputGlobalShortcutHint");
}

function voiceInputProtocolLabel(protocol: VoiceInputTranscriptionProtocolView): Parameters<Translator>[0] {
  switch (protocol) {
    case "openAiCompatibleBatch": return "settings.voiceInputProtocolBatch";
    case "openAiCompatibleRealtime": return "settings.voiceInputProtocolOpenAiRealtime";
    case "qwenCompatibleRealtime": return "settings.voiceInputProtocolQwenRealtime";
    case "elevenLabsScribeRealtime": return "settings.voiceInputProtocolScribeRealtime";
    case "volcengineSauc": return "settings.voiceInputProtocolSauc";
  }
}

function transcriptionAuthorityChanged(
  previousProtocol: VoiceInputTranscriptionProtocolView, previousEndpoint: string,
  protocol: VoiceInputTranscriptionProtocolView, endpoint: string,
  previousSauc?: VoiceInputSaucSettingsView, sauc?: VoiceInputSaucSettingsView
): boolean {
  if (protocol !== previousProtocol) return true;
  if (protocol === "volcengineSauc" && (previousSauc?.authentication !== sauc?.authentication || previousSauc?.appId !== sauc?.appId)) return true;
  try { return new URL(previousEndpoint).origin !== new URL(endpoint).origin; }
  catch { return true; }
}

function defaultVoiceInputRoute(protocol: VoiceInputTranscriptionProtocolView): {
  readonly endpoint: string;
  readonly model: string;
  readonly resourceId: string;
} {
  switch (protocol) {
    case "openAiCompatibleBatch":
      return { endpoint: "https://api.openai.com/v1/audio/transcriptions", model: "whisper-1", resourceId: "" };
    case "openAiCompatibleRealtime":
      return { endpoint: "wss://api.openai.com/v1/realtime?intent=transcription", model: "gpt-realtime-whisper", resourceId: "" };
    case "qwenCompatibleRealtime":
      return { endpoint: "wss://dashscope.aliyuncs.com/api-ws/v1/realtime", model: "qwen3-asr-flash-realtime", resourceId: "" };
    case "elevenLabsScribeRealtime":
      return { endpoint: "wss://api.elevenlabs.io/v1/speech-to-text/realtime", model: "scribe_v2_realtime", resourceId: "" };
    case "volcengineSauc":
      return { endpoint: "wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_async", model: "", resourceId: "volc.seedasr.sauc.duration" };
  }
}

function isVoiceConnectionFailure(
  value: "idle" | "testing" | "success" | VoiceInputConnectionTestFailureView
): value is VoiceInputConnectionTestFailureView {
  return value !== "idle" && value !== "testing" && value !== "success";
}

function voiceInputConnectionFailureKey(value: VoiceInputConnectionTestFailureView): Parameters<Translator>[0] {
  switch (value) {
    case "credentialsMissing": return "settings.voiceInputConnectionCredentialsMissing";
    case "authenticationFailed": return "settings.voiceInputConnectionAuthenticationFailed";
    case "routeUnavailable": return "settings.voiceInputConnectionRouteUnavailable";
    case "timeout": return "settings.voiceInputConnectionTimeout";
    case "network": return "settings.voiceInputConnectionNetwork";
    case "serviceError": return "settings.voiceInputConnectionServiceError";
  }
}

function voiceInputLocaleLabel(locale: typeof VOICE_INPUT_LOCALES[number], t: Translator): string {
  switch (locale) {
    case "zh-CN": return t("language.zh-CN");
    case "zh-TW": return t("language.zh-TW");
    case "en": return t("language.en");
    case "ja": return t("language.ja");
    case "ko": return t("language.ko");
    default: return t(`settings.voiceInputLocale.${locale}`);
  }
}

function SaucFields({ value, disabled, backup = false, onChange, t }: {
  readonly value: VoiceInputSaucSettingsView; readonly disabled: boolean; readonly backup?: boolean;
  readonly onChange: (value: VoiceInputSaucSettingsView) => void; readonly t: Translator;
}): JSX.Element {
  const label = (key: Parameters<Translator>[0]): string => backup ? t("settings.voiceInputBackupField", { field: t(key) }) : t(key);
  const textFields = [
    ["boostingTableName", "settings.voiceInputBoostingTableName"], ["boostingTableId", "settings.voiceInputBoostingTableId"],
    ["correctTableName", "settings.voiceInputCorrectTableName"], ["correctTableId", "settings.voiceInputCorrectTableId"]
  ] as const;
  return <>
    <div className="setting-row">
      <div><strong>{label("settings.voiceInputSaucMode")}</strong><span>{t("settings.voiceInputSaucModeHint")}</span></div>
      <SelectControl value={value.mode} disabled={disabled} aria-label={label("settings.voiceInputSaucMode")}
        onChange={(event) => onChange({ ...value, mode: event.target.value as VoiceInputSaucSettingsView["mode"] })}>
        <option value="asyncTwoPass">{t("settings.voiceInputSaucAsyncTwoPass")}</option>
        <option value="bidirectional">{t("settings.voiceInputSaucBidirectional")}</option>
        <option value="streamInput">{t("settings.voiceInputSaucStreamInput")}</option>
      </SelectControl>
    </div>
    <div className="setting-row">
      <div><strong>{label("settings.voiceInputSaucAuthentication")}</strong><span>{t("settings.voiceInputSaucAuthenticationHint")}</span></div>
      <SelectControl value={value.authentication} disabled={disabled} aria-label={label("settings.voiceInputSaucAuthentication")}
        onChange={(event) => onChange({ ...value, authentication: event.target.value as VoiceInputSaucSettingsView["authentication"], appId: "" })}>
        <option value="apiKey">{t("settings.voiceInputServiceApiKey")}</option>
        <option value="accessToken">{t("settings.voiceInputSaucAccessTokenAuthentication")}</option>
      </SelectControl>
    </div>
    {value.authentication === "accessToken" && <div className="setting-row">
      <div><strong>{label("settings.voiceInputSaucAppId")}</strong><span>{t("settings.voiceInputSaucAppIdHint")}</span></div>
      <input value={value.appId} disabled={disabled} aria-label={label("settings.voiceInputSaucAppId")} spellCheck={false}
        onChange={(event) => onChange({ ...value, appId: event.target.value })} />
    </div>}
    <div className="setting-row">
      <div><strong>{label("settings.voiceInputDictionaryHotwords")}</strong><span>{t("settings.voiceInputDictionaryHotwordsHint")}</span></div>
      <SwitchControl checked={value.useDictionaryHotwords} disabled={disabled} aria-label={label("settings.voiceInputDictionaryHotwords")}
        onChange={(event) => onChange({ ...value, useDictionaryHotwords: event.target.checked })} />
    </div>
    {textFields.map(([field, key]) => <div className="setting-row" key={field}>
      <div><strong>{label(key)}</strong><span>{t("settings.voiceInputServerTableHint")}</span></div>
      <input value={value[field]} disabled={disabled} aria-label={label(key)} spellCheck={false}
        onChange={(event) => onChange({ ...value, [field]: event.target.value })} />
    </div>)}
  </>;
}

function supportsManagedTextInference(compatibility: string): boolean {
  return compatibility === "anthropic" || compatibility === "openaiResponses"
    || compatibility === "openaiChat" || compatibility === "openaiCompletions";
}

function refinementModelKey(model: ModelRouteRefView | undefined): string {
  return model === undefined ? "" : [model.backendId, model.providerId, model.modelId].map(encodeURIComponent).join("/");
}

function voiceShortcutConflict(
  combo: AppShortcutCombo,
  overrides: AppController["state"]["preferences"]["appShortcutOverrides"],
  platform: ReturnType<typeof currentAppShortcutPlatform>
): AppShortcutId | null {
  for (const definition of APP_SHORTCUT_DEFINITION_LIST) {
    if (definition.yieldsToUserBindings === true && overrides[definition.id] === undefined) continue;
    if (effectiveAppShortcutCombos(definition.id, overrides, platform).some((candidate) => appShortcutCombosEqual(candidate, combo))) {
      return definition.id;
    }
  }
  return null;
}

function formatVoiceDuration(value: number): string {
  const totalSeconds = Math.max(0, Math.round(value / 1_000));
  const hours = Math.floor(totalSeconds / 3_600);
  const minutes = Math.floor(totalSeconds % 3_600 / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}
