import { requireOptionalNativeModule } from "expo-modules-core";
import { AppState } from "./mobile-app-state";
import { mobileCarPlay } from "./mobile-carplay-native";
import { encodeMobileBase64 } from "./mobile-image-annotation";
import { decodeBase64Pcm } from "./mobile-pcm";
import { claimPartnerMicrophone, ensureMobileMicrophonePermission } from "./mobile-realtime-audio";
import type { PartnerAudio } from "./mobile-partner-voice";
import type { AudioGate } from "@joko/voice-speaker";

type Sub = { remove(): void };
interface AudioBinding {
  start(options: { sampleRate: number; playbackSampleRate: number; bufferSize: number; captureId: string; voiceProcessing: true; allowBackground: boolean; carOrigin: boolean }): Promise<void>;
  stop(): Promise<void>;
  setCaptureMuted(muted: boolean): Promise<void>;
  setAllowBackground?(allowed: boolean): Promise<void>;
  enqueueRealtimePlayback?(id: string, pcm: string, rate: number, sampleOffset: number | null): Promise<"queued" | "dropped" | "rejected">;
  enqueuePlayback(id: string, pcm: string, rate: number, done: boolean): Promise<boolean>;
  enqueuePlaybackPositioned?(id: string, pcm: string, rate: number, done: boolean, sampleOffset: number): Promise<boolean>;
  stopPlayback(): Promise<{ itemId?: string; playedMs: number; sampleOffset?: number }>;
  addListener(name: "onAudioChunk", listener: (event: { captureId?: string; base64Pcm16: string; sampleRate: number; resumedAfterInterruption?: boolean; interruptionReason?: number }) => void): Sub;
  addListener(name: "onAudioError", listener: (event: { captureId?: string; message?: string; interruptionOutcome?: string; interruptionReason?: number }) => void): Sub;
}

export function createPartnerAudio(): PartnerAudio {
  type Position = NonNullable<Awaited<ReturnType<PartnerAudio["interrupt"]>>>;
  let binding: AudioBinding | undefined, current: string | undefined, subscriptions: Sub[] = [], nativeQueue = Promise.resolve();
  let releaseMicrophone: (() => void) | undefined;
  let gate: AudioGate | undefined;
  const positions = new Map<string, Position>();
  const serialize = <T>(work: () => Promise<T>): Promise<T> => {
    const result = nativeQueue.then(work);
    nativeQueue = result.then(() => undefined, () => undefined);
    return result;
  };
  const detach = () => { for (const listener of subscriptions) listener.remove(); subscriptions = []; positions.clear(); gate?.abort(); gate = undefined; };
  return {
    async permission(car, signal, prompting) {
      if (car || AppState.currentState !== "active") {
        const native = mobileCarPlay();
        return Boolean(native && (await native.getConnection()).connected && await native.microphoneGranted() && !signal.aborted);
      }
      return (await ensureMobileMicrophonePermission(signal, prompting)).granted;
    },
    start(callId, car, onAudio, onError, profileId, signal, speakerNotice) {
      return serialize(async () => {
        binding = requireOptionalNativeModule<AudioBinding>("JokoPartnerAudio") ?? undefined;
        if (!binding) throw new Error("Update the mobile app to use Partner audio.");
        if (current) throw new Error("Another mobile call owns the microphone.");
        releaseMicrophone = claimPartnerMicrophone(); current = callId;
        try {
          if (profileId && signal) {
            const { mobileSpeakerGate } = await import("./speaker-filter/mobile-speaker-filter");
            gate = await mobileSpeakerGate(profileId, notice => speakerNotice?.(notice), signal);
            signal.throwIfAborted();
            gate?.begin(buffer => { if (current === callId && !signal.aborted) onAudio(new Uint8Array(buffer)); });
          }
          subscriptions.push(binding.addListener("onAudioChunk", event => {
            if (current !== callId || event.captureId !== callId) return;
            try {
              if (event.sampleRate !== 16_000) throw new Error();
              const pcm = decodeBase64Pcm(event.base64Pcm16);
              if (gate) gate.push(new Uint8Array(pcm).buffer); else onAudio(pcm);
            } catch {
              onError(new Error("Invalid mobile microphone PCM."));
            }
          }));
          subscriptions.push(binding.addListener("onAudioError", event => {
            if (current !== callId || (event.captureId && event.captureId !== callId)) return;
            const message = typeof event.message === "string" && event.message.trim()
              ? event.message
              : "Partner audio was interrupted.";
            const canRetry = event.interruptionOutcome !== "timed_out" && event.interruptionOutcome !== "resume_denied";
            onError(new Error(message), { canRetry });
          }));
          const allowBackground = Boolean((await mobileCarPlay()?.getConnection())?.connected);
          signal?.throwIfAborted();
          await binding.start({ sampleRate: 16_000, playbackSampleRate: 24_000, bufferSize: 2048,
            voiceProcessing: true, allowBackground, carOrigin: car, captureId: callId });
        }
        catch (error) { detach(); current = undefined; await binding.stop().catch(() => {}); releaseMicrophone(); throw error; }
      });
    },
    stop(callId) { return serialize(async () => { if (current !== callId) return; current = undefined; detach();
      try { await binding?.stop(); } finally { releaseMicrophone?.(); releaseMicrophone = undefined; } }); },
    async mute(value) { await binding?.setCaptureMuted(value); },
    async background(value) { await binding?.setAllowBackground?.(value && Boolean((await mobileCarPlay()?.getConnection())?.connected)); },
    play(pcm, position) {
      const owner = current;
      return serialize<"queued" | "dropped">(async () => {
        if (!owner || current !== owner || !binding) return "dropped";
        const id = position ? JSON.stringify([position.itemId, position.contentIndex]) : owner;
        const encoded = encodeMobileBase64(pcm);
        if (binding.enqueueRealtimePlayback) {
          const result = await binding.enqueueRealtimePlayback(id, encoded, 24_000, position?.sampleOffset ?? null);
          if (result === "dropped") return result;
          if (result !== "queued") throw new Error("Mobile playback could not keep up.");
        } else {
          const accepted = position && binding.enqueuePlaybackPositioned
            ? await binding.enqueuePlaybackPositioned(id, encoded, 24_000, false, position.sampleOffset)
            : await binding.enqueuePlayback(id, encoded, 24_000, false);
          if (!accepted) throw new Error("Mobile playback could not keep up.");
        }
        if (position && !positions.has(id)) {
          if (positions.size >= 32) positions.delete(positions.keys().next().value!);
          positions.set(id, position);
        }
        return "queued";
      });
    },
    interrupt() {
      const owner = current;
      return serialize(async () => {
        if (!owner || current !== owner || !binding) return undefined;
        const stopped = await binding.stopPlayback();
        const position = stopped.itemId ? positions.get(stopped.itemId) : undefined;
        positions.clear();
        if (position) {
          const sampleOffset = stopped.sampleOffset ?? position.sampleOffset + Math.max(0, Math.floor(stopped.playedMs * 24));
          return { ...position, sampleOffset };
        }
      });
    }
  };
}
