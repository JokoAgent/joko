import type { AudioGate } from "@joko/voice-speaker";
import { carPlayCaptions } from "../mobile-partner-carplay";
import type {
  MobilePartnerVoice,
  MobilePartnerVoiceTransport,
  PartnerAudio,
  PartnerAudioRecovery,
  PartnerPlaybackPosition,
  VoicePartner,
} from "../mobile-partner-voice";
import {
  base64ToBytes,
  bytesToBase64,
  decodeImaAdpcm,
  decodeWatchAudioFrame,
  encodeImaAdpcm,
  encodeWatchAudioFrame,
  resamplePcm16Linear,
  WATCH_AUDIO_CODEC_IMA_ADPCM,
  WATCH_AUDIO_CODEC_PCM16,
  WATCH_AUDIO_DIRECTION_DOWNLINK,
  WATCH_AUDIO_DIRECTION_UPLINK,
} from "./codec";
import type { WatchVoiceNativeBinding, WatchVoiceStatus } from "./native";
import {
  parseWatchCommand,
  sanitizeWatchPropertyList,
  type WatchAudioMode,
  type WatchPlaybackPosition,
} from "./protocol";

export const WATCH_UNREACHABLE_GRACE_MS = 12_000;
const WATCH_AUDIO_SAMPLE_RATE = 16_000;
const REALTIME_SAMPLE_RATE = 24_000;
const WATCH_DOWNLINK_FRAME_BYTES_16K = 3_200; // 100ms of 16kHz PCM16 (~804 bytes IMA-ADPCM)

type WatchPortResolver = () => MobilePartnerVoiceTransport | undefined;

export interface WatchPartnerSelectionStore {
  read(ownerKey: string): Promise<string | null>;
  save(ownerKey: string, partnerId: string): Promise<void>;
}

interface WatchPlaybackSpan {
  readonly itemId: string;
  readonly contentIndex: number;
  readonly sampleOffset: number;
  readonly samples24k: number;
  readonly startAtMs: number;
  readonly endAtMs: number;
}

export type WatchInterruptPosition = PartnerPlaybackPosition & {
  readonly playedMs: number;
};

/**
 * Virtual PartnerAudio adapter that relays 16 kHz IMA-ADPCM binary frames over
 * WatchConnectivity while keeping all credentials and Orchestrator traffic on iPhone.
 */
export class WatchRelayPartnerAudio implements PartnerAudio {
  #activeCallId?: string;
  #muted = false;
  #generation = 1;
  #downlinkSeq = 0;
  #onAudio?: (pcm16k: Uint8Array) => void;
  #onError?: (error?: Error, recovery?: PartnerAudioRecovery) => void;
  #gate?: AudioGate;
  #spans: WatchPlaybackSpan[] = [];
  #itemContentIndex = new Map<string, number>();
  #reportedPosition?: WatchPlaybackPosition;
  #stagedInterrupt?: WatchPlaybackPosition;

  constructor(
    private readonly native: WatchVoiceNativeBinding,
    private readonly onStateChange?: () => void,
  ) {}

  get active(): boolean {
    return this.#activeCallId !== undefined;
  }

  get generation(): number {
    return this.#generation;
  }

  async permission(): Promise<boolean> {
    return true;
  }

  async start(
    callId: string,
    _car: boolean,
    onAudio: (bytes: Uint8Array) => void,
    onError: (error?: Error, recovery?: PartnerAudioRecovery) => void,
    profileId?: string,
    signal?: AbortSignal,
    speakerNotice?: (notice: "filtered" | "unavailable") => void,
  ): Promise<void> {
    this.#gate?.abort();
    this.#gate = undefined;
    this.#activeCallId = callId;
    this.#muted = false;
    this.#onAudio = onAudio;
    this.#onError = onError;
    this.#downlinkSeq = 0;
    this.#clearPlaybackTracking();
    if (profileId && signal) {
      const { mobileSpeakerGate } = await import("../speaker-filter/mobile-speaker-filter");
      const gate = await mobileSpeakerGate(profileId, notice => speakerNotice?.(notice), signal);
      if (signal.aborted || this.#activeCallId !== callId) {
        gate?.abort();
        signal.throwIfAborted();
        return;
      }
      this.#gate = gate;
      gate?.begin(buffer => {
        if (this.#activeCallId === callId && !this.#muted && !signal.aborted) {
          onAudio(new Uint8Array(buffer));
        }
      });
    }
  }

  async stop(callId: string): Promise<void> {
    if (this.#activeCallId !== callId) return;
    this.#activeCallId = undefined;
    this.#onAudio = undefined;
    this.#onError = undefined;
    this.#muted = false;
    this.#gate?.abort();
    this.#gate = undefined;
    this.#clearPlaybackTracking();
  }

  async mute(muted: boolean): Promise<void> {
    this.#muted = muted;
  }

  async play(pcm24k: Uint8Array, position?: PartnerPlaybackPosition): Promise<"queued" | "dropped"> {
    if (!this.#activeCallId || pcm24k.length === 0) return "dropped";
    const itemId = position?.itemId ?? "";
    const pcm16k = resamplePcm16Linear(pcm24k, REALTIME_SAMPLE_RATE, WATCH_AUDIO_SAMPLE_RATE);
    let sentAny = false;
    for (let offset = 0; offset < pcm16k.length; offset += WATCH_DOWNLINK_FRAME_BYTES_16K) {
      const slice = pcm16k.subarray(offset, offset + WATCH_DOWNLINK_FRAME_BYTES_16K);
      if (slice.length < 2) continue;
      const adpcm = encodeImaAdpcm(slice);
      const wire = encodeWatchAudioFrame({
        direction: WATCH_AUDIO_DIRECTION_DOWNLINK,
        codec: WATCH_AUDIO_CODEC_IMA_ADPCM,
        flags: 0,
        sampleRate: WATCH_AUDIO_SAMPLE_RATE,
        seq: ++this.#downlinkSeq,
        generation: this.#generation,
        timestampMs: Date.now() & 0xffffffff,
        itemId,
        payload: adpcm,
      });
      const ok = await this.native.sendAudioFrame(bytesToBase64(wire)).catch(() => false);
      if (ok) sentAny = true;
    }
    if (sentAny && position?.itemId) {
      const now = performance.now();
      while (this.#spans.length > 32 && this.#spans[0]!.endAtMs <= now) {
        this.#spans.shift();
      }
      const samples24k = Math.floor(pcm24k.length / 2);
      const durationMs = samples24k / 24;
      const prevEnd = this.#spans.at(-1)?.endAtMs ?? 0;
      const startAtMs = Math.max(now, prevEnd);
      this.#spans.push({
        itemId: position.itemId,
        contentIndex: position.contentIndex,
        sampleOffset: position.sampleOffset,
        samples24k,
        startAtMs,
        endAtMs: startAtMs + durationMs,
      });
      if (this.#itemContentIndex.size >= 32 && !this.#itemContentIndex.has(position.itemId)) {
        this.#itemContentIndex.delete(this.#itemContentIndex.keys().next().value!);
      }
      this.#itemContentIndex.set(position.itemId, position.contentIndex);
    }
    return sentAny ? "queued" : "dropped";
  }

  recordPlaybackProgress(progress: {
    readonly itemId: string;
    readonly playbackGeneration: number;
    readonly playedMs: number;
    readonly finished: boolean;
  }): void {
    if (!this.#activeCallId || progress.playbackGeneration < this.#generation) return;
    this.#reportedPosition = {
      itemId: progress.itemId,
      playedMs: Math.max(0, Math.floor(progress.playedMs)),
    };
  }

  stageWatchInterruptPosition(playbackGeneration?: number, position?: WatchPlaybackPosition): void {
    if (!this.#activeCallId) return;
    if (playbackGeneration !== undefined && playbackGeneration > this.#generation) {
      this.#generation = playbackGeneration;
    }
    if (position) {
      this.#stagedInterrupt = {
        itemId: position.itemId,
        playedMs: Math.max(0, Math.floor(position.playedMs)),
      };
    }
  }

  async interrupt(): Promise<WatchInterruptPosition | undefined> {
    const resolved = this.#resolveInterruptPosition();
    this.#clearPlaybackTracking();
    this.#generation += 1;
    this.onStateChange?.();
    return resolved;
  }

  #resolveInterruptPosition(): WatchInterruptPosition | undefined {
    const explicit = this.#stagedInterrupt ?? this.#reportedPosition;
    if (explicit?.itemId) {
      const contentIndex = this.#itemContentIndex.get(explicit.itemId) ?? 0;
      const playedMs = Math.max(0, Math.floor(explicit.playedMs));
      return {
        itemId: explicit.itemId,
        contentIndex,
        sampleOffset: playedMs * 24,
        playedMs,
      };
    }
    if (this.#spans.length === 0) return undefined;
    const now = performance.now();
    const activeSpan = this.#spans.find(span => now < span.endAtMs);
    if (activeSpan) {
      const elapsedMs = Math.max(0, now - activeSpan.startAtMs);
      const elapsedSamples = Math.min(activeSpan.samples24k, Math.floor(elapsedMs * 24));
      const sampleOffset = activeSpan.sampleOffset + elapsedSamples;
      return {
        itemId: activeSpan.itemId,
        contentIndex: activeSpan.contentIndex,
        sampleOffset,
        playedMs: Math.floor(sampleOffset / 24),
      };
    }
    const last = this.#spans.at(-1)!;
    const sampleOffset = last.sampleOffset + last.samples24k;
    return {
      itemId: last.itemId,
      contentIndex: last.contentIndex,
      sampleOffset,
      playedMs: Math.floor(sampleOffset / 24),
    };
  }

  #clearPlaybackTracking(): void {
    this.#spans = [];
    this.#itemContentIndex.clear();
    this.#reportedPosition = undefined;
    this.#stagedInterrupt = undefined;
  }

  async background(): Promise<void> {
    // Watch audio runs on watchOS; iPhone stays as network relay.
  }

  receiveUplinkFrame(base64Frame: string): void {
    if (!this.#activeCallId || this.#muted || !this.#onAudio) return;
    const raw = base64ToBytes(base64Frame);
    if (!raw) return;
    const frame = decodeWatchAudioFrame(raw);
    if (!frame || frame.direction !== WATCH_AUDIO_DIRECTION_UPLINK) return;
    const pcm = frame.codec === WATCH_AUDIO_CODEC_PCM16
      ? frame.payload
      : decodeImaAdpcm(frame.payload);
    if (!pcm || pcm.length < 2) return;
    const pcm16k = frame.sampleRate === WATCH_AUDIO_SAMPLE_RATE
      ? pcm
      : resamplePcm16Linear(pcm, frame.sampleRate, WATCH_AUDIO_SAMPLE_RATE);
    if (pcm16k.length >= 2 && pcm16k.length % 2 === 0) {
      if (this.#gate) {
        this.#gate.push(new Uint8Array(pcm16k).buffer);
      } else {
        this.#onAudio(pcm16k);
      }
    }
  }

  failTransport(): void {
    this.#onError?.(new Error("Apple Watch disconnected."), { canRetry: false });
  }
}

export class MobilePartnerWatch {
  #status: WatchVoiceStatus = {
    supported: false,
    paired: false,
    watchAppInstalled: false,
    reachable: false,
    activationState: "notActivated",
  };
  #closed = false;
  #ownerKey?: string;
  #hostName?: string;
  #partners: readonly VoicePartner[] = [];
  #selectedPartnerId = "";
  #watchOwnedCall = false;
  #pendingStartRequestId?: string;
  #activeStartRequestId?: string;
  #cancelledStartRequestIds = new Set<string>();
  #graceTimer?: ReturnType<typeof setTimeout>;
  #refreshAbort?: AbortController;
  #subscriptions: Array<{ remove(): void }> = [];
  #unsubscribeVoice?: () => void;
  readonly #relayAudio: WatchRelayPartnerAudio;
  readonly #graceMs: number;

  constructor(
    private readonly native: WatchVoiceNativeBinding,
    private readonly voice: MobilePartnerVoice,
    private readonly resolvePort: WatchPortResolver,
    private readonly phoneActive: () => boolean,
    private readonly selection?: WatchPartnerSelectionStore,
    graceMs = WATCH_UNREACHABLE_GRACE_MS,
  ) {
    this.#relayAudio = new WatchRelayPartnerAudio(native, () => {
      if (!this.#closed) void this.#syncCallState();
    });
    this.#graceMs = graceMs;
  }

  get connected(): boolean {
    return this.#watchOwnedCall && this.voice.active;
  }

  get status(): WatchVoiceStatus {
    return this.#status;
  }

  get #watchInstalled(): boolean {
    return this.#status.supported && this.#status.paired && this.#status.watchAppInstalled;
  }

  async mount(): Promise<void> {
    this.#subscriptions.push(
      this.native.addListener("reachability", status => this.#handleStatus(status)),
      this.native.addListener("command", payload => { void this.#handleCommand(payload); }),
      this.native.addListener("audioFrame", payload => {
        if (typeof payload.base64Frame === "string") {
          this.#relayAudio.receiveUplinkFrame(payload.base64Frame);
        }
      }),
    );
    this.#unsubscribeVoice = this.voice.subscribe(() => {
      if (!this.voice.active) {
        this.#watchOwnedCall = false;
        if (!this.#pendingStartRequestId && this.voice.state.phase !== "connecting") {
          // Keep #activeStartRequestId during the terminal ended/error sync, then clear it.
          const clearAfterSync = this.#activeStartRequestId !== undefined;
          void this.#syncCallState().finally(() => {
            if (clearAfterSync && !this.voice.active && !this.#pendingStartRequestId) {
              this.#activeStartRequestId = undefined;
            }
          });
          return;
        }
      }
      void this.#syncCallState();
    });
    const initial = await this.native.activate().catch(() => this.#status);
    if (!this.#closed) {
      this.#status = initial;
      await this.refresh();
    }
  }

  async refresh(): Promise<void> {
    if (this.#closed) return;
    this.#refreshAbort?.abort();
    const abort = new AbortController();
    this.#refreshAbort = abort;

    const hasWatchState = this.#ownerKey !== undefined
      || this.#watchOwnedCall
      || this.#pendingStartRequestId !== undefined
      || this.#partners.length > 0;
    if (!this.#watchInstalled) {
      if (hasWatchState) await this.#clearForDisconnect();
      return;
    }

    const port = this.resolvePort();
    if (!port) {
      if (hasWatchState) await this.#clearForDisconnect();
      return;
    }

    if (this.#ownerKey !== undefined && this.#ownerKey !== port.ownerKey) {
      await this.#clearForDisconnect();
    }
    this.#ownerKey = port.ownerKey;
    this.#hostName = port.hostName?.trim() || undefined;

    try {
      const partners = await port.list(abort.signal);
      if (abort.signal.aborted || this.#closed) return;
      port.assertCurrent();
      this.#partners = partners;
      this.#hostName = port.hostName?.trim() || partners.find(row => row.hostName?.trim())?.hostName?.trim() || undefined;
      const saved = this.#selectedPartnerId || await this.selection?.read(port.ownerKey).catch(() => null);
      if (abort.signal.aborted || this.#closed) return;
      const chosen = partners.find(row => row.id === saved) ?? partners[0];
      this.#selectedPartnerId = chosen?.id ?? "";
      await this.#pushRoster();
      await this.#syncCallState();
    } catch {
      if (!abort.signal.aborted && !this.#closed) {
        await this.#clearForDisconnect();
      }
    }
  }

  async #clearForDisconnect(): Promise<void> {
    this.#clearGraceTimer();
    const hadWatchCall = this.#watchOwnedCall || this.#pendingStartRequestId !== undefined;
    this.#pendingStartRequestId = undefined;
    this.#activeStartRequestId = undefined;
    this.#watchOwnedCall = false;
    this.#ownerKey = undefined;
    this.#hostName = undefined;
    this.#partners = [];
    this.#selectedPartnerId = "";
    if (hadWatchCall && this.voice.active) {
      await this.voice.end().catch(() => undefined);
    }
    await this.#pushRoster();
    await this.#syncCallState();
  }

  #handleStatus(next: WatchVoiceStatus): void {
    if (this.#closed) return;
    const wasInstalled = this.#watchInstalled;
    const wasReachable = this.#status.reachable;
    this.#status = next;
    if (!this.#watchInstalled) {
      if (wasInstalled || this.#watchOwnedCall || this.#ownerKey !== undefined || this.#partners.length > 0) {
        void this.#clearForDisconnect();
      }
      return;
    }
    if (!wasInstalled) {
      void this.refresh();
      return;
    }
    if (next.reachable) {
      this.#clearGraceTimer();
      if (!wasReachable) {
        void this.#pushRoster();
        void this.#syncCallState();
      }
    } else if (this.#watchOwnedCall && this.voice.active) {
      this.#armGraceTimer();
    }
  }

  #armGraceTimer(): void {
    if (this.#graceTimer !== undefined) return;
    this.#graceTimer = setTimeout(() => {
      this.#graceTimer = undefined;
      if (this.#closed || this.#status.reachable || !this.#watchOwnedCall) return;
      this.#watchOwnedCall = false;
      this.#relayAudio.failTransport();
      void this.voice.end("Apple Watch disconnected.").catch(() => undefined);
    }, this.#graceMs);
  }

  #clearGraceTimer(): void {
    if (this.#graceTimer === undefined) return;
    clearTimeout(this.#graceTimer);
    this.#graceTimer = undefined;
  }

  #matchesOwnedCall(callId: string | undefined): boolean {
    if (!this.#watchOwnedCall || !this.voice.active) return false;
    const activeCallId = this.voice.callId;
    if (!callId || !activeCallId) return false;
    return callId === activeCallId;
  }

  async #handleCommand(raw: Record<string, unknown>): Promise<void> {
    if (this.#closed) return;
    const command = parseWatchCommand(raw);
    if (!command) return;

    switch (command.type) {
      case "ping":
      case "request_sync":
        await this.#pushRoster();
        await this.#syncCallState();
        return;

      case "select_partner": {
        if (!this.#partners.some(row => row.id === command.partnerId)) return;
        this.#selectedPartnerId = command.partnerId;
        if (this.#ownerKey) {
          await this.selection?.save(this.#ownerKey, command.partnerId).catch(() => undefined);
        }
        await this.#pushRoster();
        return;
      }

      case "cancel_start": {
        const reqId = command.startRequestId;
        if (reqId) this.#cancelledStartRequestIds.add(reqId);
        if (!reqId || this.#pendingStartRequestId === reqId || this.#activeStartRequestId === reqId) {
          this.#pendingStartRequestId = undefined;
          this.#activeStartRequestId = undefined;
          if (this.#watchOwnedCall && this.voice.active) {
            this.#watchOwnedCall = false;
            await this.voice.end().catch(() => undefined);
          }
          await this.#syncCallState();
        }
        return;
      }

      case "start_call": {
        await this.#startCall(command.startRequestId, command.partnerId, command.audioMode);
        return;
      }

      case "toggle_mute": {
        if (!this.#matchesOwnedCall(command.callId)) return;
        await this.voice.mute().catch(() => undefined);
        return;
      }

      case "interrupt": {
        if (!this.#matchesOwnedCall(command.callId)) return;
        this.#relayAudio.stageWatchInterruptPosition(command.playbackGeneration, command.position);
        await this.voice.interrupt().catch(() => undefined);
        return;
      }

      case "playback_progress": {
        if (!this.#matchesOwnedCall(command.callId)) return;
        this.#relayAudio.recordPlaybackProgress(command);
        return;
      }

      case "end_call": {
        if (!this.#matchesOwnedCall(command.callId)) return;
        this.#clearGraceTimer();
        this.#pendingStartRequestId = undefined;
        this.#activeStartRequestId = undefined;
        this.#watchOwnedCall = false;
        await this.voice.end().catch(() => undefined);
        await this.#syncCallState();
        return;
      }
    }
  }

  async #startCall(startRequestId: string | undefined, partnerId: string | undefined, audioMode: WatchAudioMode): Promise<void> {
    if (startRequestId && this.#cancelledStartRequestIds.has(startRequestId)) return;
    const port = this.resolvePort();
    if (!port) {
      await this.#sendError("Pair a Joko node on iPhone first.", startRequestId);
      return;
    }
    const chosenId = partnerId ?? this.#selectedPartnerId;
    const partner = this.#partners.find(row => row.id === chosenId) ?? this.#partners[0];
    if (!partner) {
      await this.#sendError("No Partner available.", startRequestId);
      return;
    }

    const useWatchAudio = audioMode !== "phone_audio";
    let sentTerminalError = false;
    this.#pendingStartRequestId = startRequestId;
    this.#activeStartRequestId = startRequestId;
    this.#selectedPartnerId = partner.id;
    try {
      if (!this.voice.active) {
        await this.voice.prepare(port, partner, useWatchAudio);
        if (this.#isStartCancelled(startRequestId) || this.#closed) {
          this.voice.clear();
          return;
        }
        if (!this.voice.state.selection) {
          sentTerminalError = true;
          await this.#sendError("Configure a realtime voice model on iPhone.", startRequestId);
          return;
        }
        this.#watchOwnedCall = useWatchAudio;
        await this.voice.start(useWatchAudio, useWatchAudio ? this.#relayAudio : undefined);
        if (this.#isStartCancelled(startRequestId) || this.#closed) {
          if (this.#watchOwnedCall) {
            this.#watchOwnedCall = false;
            await this.voice.end().catch(() => undefined);
          }
          return;
        }
        if (useWatchAudio) {
          void this.voice.lifecycle(this.phoneActive(), true).catch(() => undefined);
        }
      }
    } catch (error) {
      this.#watchOwnedCall = false;
      sentTerminalError = true;
      await this.#sendError(error instanceof Error ? error.message : "Could not start voice call.", startRequestId);
    } finally {
      if (this.#pendingStartRequestId === startRequestId) {
        this.#pendingStartRequestId = undefined;
      }
      if (sentTerminalError) {
        if (this.#activeStartRequestId === startRequestId) {
          this.#activeStartRequestId = undefined;
        }
      } else {
        await this.#syncCallState();
      }
    }
  }

  #isStartCancelled(startRequestId: string | undefined): boolean {
    if (!startRequestId) return false;
    return this.#cancelledStartRequestIds.has(startRequestId)
      || this.#pendingStartRequestId !== startRequestId;
  }

  async #pushRoster(): Promise<void> {
    const hostName = this.#hostName;
    const payload = sanitizeWatchPropertyList({
      type: "roster_sync",
      selectedPartnerId: this.#selectedPartnerId,
      ...(hostName ? { hostName } : {}),
      partners: this.#partners.map(partner => {
        const partnerHost = partner.hostName?.trim() || hostName;
        return {
          id: partner.id,
          name: partner.name,
          ...(partnerHost ? { hostName: partnerHost } : {}),
          hostOnline: partner.hostOnline ?? true,
        };
      }),
    });
    await this.native.updateApplicationContext(payload).catch(() => false);
    if (this.#status.reachable) {
      await this.native.sendEvent(payload).catch(() => false);
    }
  }

  async #syncCallState(): Promise<void> {
    if (!this.#status.paired || !this.#status.watchAppInstalled) return;
    const state = this.voice.state;
    const phase = this.#ownerKey === undefined ? "idle" : state.phase === "ready" ? "idle" : state.phase;
    const startRequestId = this.#pendingStartRequestId ?? this.#activeStartRequestId;
    const callStatePayload = sanitizeWatchPropertyList({
      type: "call_state",
      callId: this.voice.callId,
      ...(startRequestId ? { startRequestId } : {}),
      generation: this.#relayAudio.generation,
      phase,
      muted: state.muted,
      partnerId: state.partner?.id ?? this.#selectedPartnerId,
      error: state.error,
    });
    if (this.#status.reachable) {
      await this.native.sendEvent(callStatePayload).catch(() => false);
      if (state.call) {
        const captions = carPlayCaptions(state.call);
        await this.native.sendEvent(sanitizeWatchPropertyList({
          type: "captions",
          liveDraft: captions.liveDraft,
          items: captions.items.slice(0, 6).map(item => ({ id: item.id, kind: item.kind, text: item.text })),
        })).catch(() => false);
      }
    }
  }

  async #sendError(message: string, startRequestId?: string): Promise<void> {
    if (!this.#status.reachable) return;
    const reqId = startRequestId ?? this.#pendingStartRequestId ?? this.#activeStartRequestId;
    await this.native.sendEvent(sanitizeWatchPropertyList({
      type: "call_state",
      ...(reqId ? { startRequestId: reqId } : {}),
      phase: "error",
      muted: false,
      error: message,
    })).catch(() => false);
  }

  dispose(): void {
    const hadCall = this.#watchOwnedCall || this.#pendingStartRequestId !== undefined;
    const startRequestId = this.#pendingStartRequestId ?? this.#activeStartRequestId;
    this.#closed = true;
    this.#clearGraceTimer();
    this.#refreshAbort?.abort();
    this.#unsubscribeVoice?.();
    this.#pendingStartRequestId = undefined;
    this.#activeStartRequestId = undefined;
    for (const sub of this.#subscriptions.splice(0)) sub.remove();
    if (this.#watchOwnedCall && this.voice.active) {
      this.#watchOwnedCall = false;
      void this.voice.end().catch(() => undefined);
    }
    if (hadCall && this.#status.reachable) {
      void this.native.sendEvent(sanitizeWatchPropertyList({
        type: "call_state",
        ...(startRequestId ? { startRequestId } : {}),
        phase: "idle",
        muted: false,
        generation: this.#relayAudio.generation,
        partnerId: this.#selectedPartnerId,
      })).catch(() => undefined);
    }
  }
}
