import type { DesktopLocalAsrApi } from "@joko/contracts";
import { useEffect, useState } from "react";
import type { AppController } from "./controller.js";
import { mapVoiceInputCapability, requireVoiceInputSession } from "./gateway.js";
import type { DictationApi } from "./voice-input-media.js";
import { hasInvalidStoredVoiceInputPreferences, readVoiceInputPreferences, subscribeVoiceInputPreferences } from "./voice-input-preferences.js";

export function useLocalAsrRevision(): number {
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!window.jokoDesktop?.localAsr) return;
    const ready = () => setRevision(previous => previous + 1);
    // Both an incompatible preference and an explicit reset yield default
    // UI values. Recheck availability when crossing that boundary.
    let invalid = hasInvalidStoredVoiceInputPreferences();
    const unsubscribe = subscribeVoiceInputPreferences(() => {
      const next = hasInvalidStoredVoiceInputPreferences();
      if (invalid !== next) ready();
      invalid = next;
    });
    window.addEventListener("joko:local-asr-ready", ready);
    return () => { unsubscribe(); window.removeEventListener("joko:local-asr-ready", ready); };
  }, []);
  return revision;
}

/** Freeze the selected transport for one dictation. A failed local open must
 * never turn into an upload to the configured remote transcription service. */
export function dictationApi(controller: AppController, offline?: boolean): DictationApi {
  if (!offline) {
    // A settings change can reach storage before this document re-renders.
    // Defaults used to display an unreadable preference cannot authorize an upload.
    if (typeof window !== "undefined" && window.jokoDesktop?.localAsr &&
      (hasInvalidStoredVoiceInputPreferences() || readVoiceInputPreferences().offlineDictation)) return localDictationApi();
    return controller;
  }
  return localDictationApi(window.jokoDesktop?.localAsr, controller.state.activeProfile?.id);
}

export function localDictationApi(api?: DesktopLocalAsrApi, profile?: string): DictationApi {
  const owner = (signal?: AbortSignal) => {
    signal?.throwIfAborted();
    if (!api || !profile) throw new Error("Offline speech recognition unavailable.");
    return { api, profile };
  };
  return {
    async getVoiceInputCapabilities(signal) {
      const local = owner(signal);
      return mapVoiceInputCapability(await local.api.capabilities(local.profile));
    },
    async startVoiceInput(requestId, mimeType, locale, options, signal) {
      const local = owner(signal);
      if (mimeType !== "audio/pcm") throw new Error("Offline dictation requires PCM.");
      const session = await local.api.start(local.profile, requestId, locale, options?.retryOfVoiceInputId);
      if (signal?.aborted) {
        await local.api.cancel(local.profile, session.voiceInputId).catch(() => undefined);
        signal.throwIfAborted();
      }
      return requireVoiceInputSession(session);
    },
    async appendVoiceAudio(id, sequence, audio, duration, voiced, signal) {
      const local = owner(signal);
      return requireVoiceInputSession(await local.api.append(local.profile, id, sequence, audio, duration, voiced));
    },
    async stopVoiceInput(id, sequence, signal) {
      const local = owner(signal);
      return requireVoiceInputSession(await local.api.stop(local.profile, id, sequence));
    },
    async getVoiceInputSession(id, signal) {
      const local = owner(signal);
      return requireVoiceInputSession(await local.api.read(local.profile, id));
    },
    async cancelVoiceInput(id) {
      const local = owner();
      return requireVoiceInputSession(await local.api.cancel(local.profile, id));
    }
  };
}
