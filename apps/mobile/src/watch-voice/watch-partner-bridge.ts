import { carPlayCaptions } from "../mobile-partner-carplay";
import type {
  MobilePartnerVoice,
  MobilePartnerVoiceTransport,
  PartnerAudio,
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
import { parseWatchCommand, sanitizeWatchPropertyList, type WatchAudioMode } from "./protocol";

export const WATCH_UNREACHABLE_GRACE_MS = 12_000;
const WATCH_AUDIO_SAMPLE_RATE = 16_000;
const REALTIME_SAMPLE_RATE = 24_000;
const WATCH_DOWNLINK_FRAME_BYTES_16K = 3_200; // 100ms of 16kHz PCM16 (~804 bytes IMA-ADPCM)

type WatchPortResolver = () => MobilePartnerVoiceTransport | undefined;

export interface WatchPartnerSelectionStore {
  read(ownerKey: string): Promise<string | null>;
  save(ownerKey: string, partnerId: string): Promise<void>;
}

/**
 * Virtual PartnerAudio adapter that relays 16 kHz IMA-ADPCM binary frames over
 * WatchConnectivity while keeping all credentials and Orchestrator traffic on iPhone.
 */
class WatchRelayPartnerAudio implements PartnerAudio {
  #activeCallId?: string;
  #muted = false;
  #generation = 1;
  #downlinkSeq = 0;
  #onAudio?: (pcm24k: Uint8Array) => void;
  #onError?: () => void;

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
    onError: () => void,
  ): Promise<void> {
    this.#activeCallId = callId;
    this.#muted = false;
    this.#onAudio = onAudio;
    this.#onError = onError;
    this.#downlinkSeq = 0;
  }

  async stop(callId: string): Promise<void> {
    if (this.#activeCallId !== callId) return;
    this.#activeCallId = undefined;
    this.#onAudio = undefined;
    this.#onError = undefined;
    this.#muted = false;
  }

  async mute(muted: boolean): Promise<void> {
    this.#muted = muted;
  }

  async play(pcm24k: Uint8Array): Promise<"queued" | "dropped"> {
    if (!this.#activeCallId || pcm24k.length === 0) return "dropped";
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
        itemId: "",
        payload: adpcm,
      });
      const ok = await this.native.sendAudioFrame(bytesToBase64(wire)).catch(() => false);
      if (ok) sentAny = true;
    }
    return sentAny ? "queued" : "dropped";
  }

  async interrupt() {
    this.#generation += 1;
    this.onStateChange?.();
    return undefined;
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
    const pcm24k = frame.sampleRate === REALTIME_SAMPLE_RATE
      ? pcm
      : resamplePcm16Linear(pcm, frame.sampleRate, REALTIME_SAMPLE_RATE);
    if (pcm24k.length >= 2 && pcm24k.length % 2 === 0) {
      this.#onAudio(pcm24k);
    }
  }

  failTransport(): void {
    this.#onError?.();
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
  #partners: readonly VoicePartner[] = [];
  #selectedPartnerId = "";
  #watchOwnedCall = false;
  #pendingStartRequestId?: string;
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
      if (!this.voice.active) this.#watchOwnedCall = false;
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

    try {
      const partners = await port.list(abort.signal);
      if (abort.signal.aborted || this.#closed) return;
      port.assertCurrent();
      this.#partners = partners;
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
    this.#watchOwnedCall = false;
    this.#ownerKey = undefined;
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
        if (!reqId || this.#pendingStartRequestId === reqId) {
          this.#pendingStartRequestId = undefined;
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
        if (this.voice.active) {
          await this.voice.mute().catch(() => undefined);
        }
        return;
      }

      case "interrupt": {
        if (this.voice.active) {
          await this.voice.interrupt().catch(() => undefined);
        }
        return;
      }

      case "end_call": {
        this.#clearGraceTimer();
        this.#pendingStartRequestId = undefined;
        this.#watchOwnedCall = false;
        if (this.voice.active) {
          await this.voice.end().catch(() => undefined);
        }
        await this.#syncCallState();
        return;
      }
    }
  }

  async #startCall(startRequestId: string | undefined, partnerId: string | undefined, audioMode: WatchAudioMode): Promise<void> {
    if (startRequestId && this.#cancelledStartRequestIds.has(startRequestId)) return;
    const port = this.resolvePort();
    if (!port) {
      await this.#sendError("Pair a Joko node on iPhone first.");
      return;
    }
    const chosenId = partnerId ?? this.#selectedPartnerId;
    const partner = this.#partners.find(row => row.id === chosenId) ?? this.#partners[0];
    if (!partner) {
      await this.#sendError("No Partner available.");
      return;
    }

    this.#pendingStartRequestId = startRequestId;
    this.#selectedPartnerId = partner.id;
    try {
      if (!this.voice.active) {
        await this.voice.prepare(port, partner, true);
        if (this.#isStartCancelled(startRequestId) || this.#closed) {
          this.voice.clear();
          return;
        }
        if (!this.voice.state.selection) {
          await this.#sendError("Configure a realtime voice model on iPhone.");
          return;
        }
        this.#watchOwnedCall = true;
        await this.voice.start(true, audioMode === "watch_audio" ? this.#relayAudio : undefined);
        if (this.#isStartCancelled(startRequestId) || this.#closed) {
          this.#watchOwnedCall = false;
          await this.voice.end().catch(() => undefined);
          return;
        }
        void this.voice.lifecycle(this.phoneActive(), true).catch(() => undefined);
      }
    } catch (error) {
      this.#watchOwnedCall = false;
      await this.#sendError(error instanceof Error ? error.message : "Could not start voice call.");
    } finally {
      if (this.#pendingStartRequestId === startRequestId) {
        this.#pendingStartRequestId = undefined;
      }
      await this.#syncCallState();
    }
  }

  #isStartCancelled(startRequestId: string | undefined): boolean {
    if (!startRequestId) return false;
    return this.#cancelledStartRequestIds.has(startRequestId)
      || this.#pendingStartRequestId !== startRequestId;
  }

  async #pushRoster(): Promise<void> {
    const payload = sanitizeWatchPropertyList({
      type: "roster_sync",
      selectedPartnerId: this.#selectedPartnerId,
      partners: this.#partners.map(partner => ({
        id: partner.id,
        name: partner.name,
        hostOnline: true,
      })),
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
    const callStatePayload = sanitizeWatchPropertyList({
      type: "call_state",
      callId: state.call?.callId,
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

  async #sendError(message: string): Promise<void> {
    if (!this.#status.reachable) return;
    await this.native.sendEvent(sanitizeWatchPropertyList({
      type: "call_state",
      phase: "error",
      muted: false,
      error: message,
    })).catch(() => false);
  }

  dispose(): void {
    const hadCall = this.#watchOwnedCall || this.#pendingStartRequestId !== undefined;
    this.#closed = true;
    this.#clearGraceTimer();
    this.#refreshAbort?.abort();
    this.#unsubscribeVoice?.();
    for (const sub of this.#subscriptions.splice(0)) sub.remove();
    if (this.#watchOwnedCall && this.voice.active) {
      this.#watchOwnedCall = false;
      void this.voice.end().catch(() => undefined);
    }
    if (hadCall && this.#status.reachable) {
      void this.native.sendEvent(sanitizeWatchPropertyList({
        type: "call_state",
        phase: "idle",
        muted: false,
        generation: this.#relayAudio.generation,
        partnerId: this.#selectedPartnerId,
      })).catch(() => undefined);
    }
  }
}
