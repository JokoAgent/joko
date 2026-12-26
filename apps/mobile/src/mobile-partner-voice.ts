import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { mobileVoiceExitIntent } from "./mobile-partner-voice-exit";
import {
  ControlDesktopVoiceConversationRequestSchema, DesktopRealtimeCaptureState, DesktopVoiceConversationAction as Action,
  defaultRealtimeVoice, isRealtimeProtocol, type CarPlayTask, type RealtimeProtocol, type ControlDesktopVoiceConversationRequest, type ControlDesktopVoiceConversationResponse,
  type DesktopRealtimePlaybackPosition, type DesktopSpeechModel, type DesktopSpeechSelection, type DesktopVoiceCallRecord
} from "@joko/contracts";

export interface VoicePartner {
  readonly id: string;
  readonly name: string;
  readonly sessionId: string;
  readonly generation: bigint;
  readonly hostName?: string;
  readonly hostOnline?: boolean;
  readonly carPlay?: { readonly voicePartnerId: string; readonly recentTask: boolean };
}
export class MobilePartnerVoiceAccessError extends Error {
  constructor(readonly reason: "unlock" | "signIn", message: string) { super(message); }
}
export interface MobilePartnerVoiceTransport {
  readonly ownerKey: string;
  readonly profileId?: string;
  readonly hostName?: string;
  newId(): string;
  assertCurrent(): void;
  assertPaired?(): void;
  waitForForeground?(signal: AbortSignal): Promise<void>;
  list(signal: AbortSignal): Promise<readonly VoicePartner[]>;
  watchCarPlayTasks?(signal: AbortSignal): AsyncIterable<readonly CarPlayTask[]>;
  readCarPlayConclusion?(task: CarPlayTask, signal: AbortSignal): Promise<string>;
  control(partner: VoicePartner, request: ControlDesktopVoiceConversationRequest, signal?: AbortSignal): Promise<ControlDesktopVoiceConversationResponse>;
}
export type PartnerPlaybackPosition = Pick<DesktopRealtimePlaybackPosition, "itemId" | "contentIndex" | "sampleOffset">;
type Position = PartnerPlaybackPosition;
type Selection = Pick<DesktopSpeechSelection, "backendId" | "providerId" | "modelId" | "protocol" | "voice" | "speed">;
export interface PartnerAudioRecovery {
  readonly canRetry: boolean;
}
export interface PartnerAudio {
  permission(car: boolean, signal: AbortSignal, prompting?: () => void): Promise<boolean>;
  start(callId: string, car: boolean, onAudio: (bytes: Uint8Array) => void,
    onError: (error?: Error, recovery?: PartnerAudioRecovery) => void, profileId?: string,
    signal?: AbortSignal, speakerNotice?: (notice: "filtered" | "unavailable") => void): Promise<void>;
  stop(callId: string): Promise<void>;
  mute(muted: boolean): Promise<void>;
  play(pcm: Uint8Array, position?: Position): Promise<"queued" | "dropped">;
  interrupt(): Promise<(Position & { readonly playedMs?: number }) | undefined>;
  background(allowed: boolean): Promise<void>;
}
export interface MobilePartnerVoiceState {
  readonly phase: "idle" | "ready" | "connecting" | "listening" | "speaking" | "reconnecting" | "ended" | "error";
  readonly partner?: VoicePartner;
  readonly models: readonly DesktopSpeechModel[];
  readonly selection?: Selection;
  readonly call?: DesktopVoiceCallRecord;
  readonly history: readonly DesktopVoiceCallRecord[];
  readonly historyDetail?: DesktopVoiceCallRecord;
  readonly muted: boolean;
  readonly playbackActive: boolean;
  readonly error?: string;
  readonly farewellSeconds?: number;
  readonly speakerNotice?: "filtered" | "unavailable";
}
export const MIC_STARTUP_RECOVERY_MAX_ATTEMPTS = 2;
const MIC_STARTUP_RECOVERY_DELAY_MS = 200;
const MIC_HEALTHY_RESET_MS = 4_000;

const empty: MobilePartnerVoiceState = { phase: "idle", models: [], history: [], muted: false, playbackActive: false };
interface VoiceOwner {
  port: MobilePartnerVoiceTransport; partner: VoicePartner; abort: AbortController; car: boolean;
  audio: PartnerAudio;
  callId: string; startId: string; preferenceRevision: bigint; started: boolean; prompted?: boolean; sentStart?: boolean;
  discardInput?: () => void;
  playbackUntil?: number;
  playbackEpoch?: number;
  micRecoveryAttempts: number;
  micHealthySince: number;
  micRecoveryTimer?: ReturnType<typeof setTimeout>;
}

export class MobilePartnerVoice {
  #owner?: VoiceOwner;
  #state = empty;
  #listeners = new Set<() => void>();
  #farewell?: ReturnType<typeof setInterval>;
  readonly #micRecoveryDelayMs: number;
  constructor(private readonly audio: PartnerAudio, options?: { readonly micRecoveryDelayMs?: number }) {
    this.#micRecoveryDelayMs = options?.micRecoveryDelayMs ?? MIC_STARTUP_RECOVERY_DELAY_MS;
  }
  get state(): MobilePartnerVoiceState { return this.#state; }
  get ownerKey(): string | undefined { return this.#owner?.port.ownerKey; }
  get callId(): string | undefined { return this.#state.call?.callId || (this.#owner?.started ? this.#owner.callId : undefined); }
  get active(): boolean { return Boolean(this.#owner?.started); }
  get awaitingPermission(): boolean { return this.#owner?.prompted === true && !this.#owner.sentStart; }
  assertAuthority() {
    if (this.awaitingPermission && this.#owner?.port.assertPaired) this.#owner.port.assertPaired();
    else this.#owner?.port.assertCurrent();
  }
  subscribe = (listener: () => void) => { this.#listeners.add(listener); return () => { this.#listeners.delete(listener); }; };
  #set(value: MobilePartnerVoiceState) { this.#state = value; for (const listener of this.#listeners) listener(); }
  #current(owner: VoiceOwner) {
    owner.abort.signal.throwIfAborted(); owner.port.assertCurrent();
    if (this.#owner !== owner) throw new Error("The Partner voice owner changed.");
  }
  async #command(owner: VoiceOwner, action: Action, fields: Partial<Omit<ControlDesktopVoiceConversationRequest, "$typeName" | "$unknown">> = {}) {
    this.#current(owner);
    const request = create(ControlDesktopVoiceConversationRequestSchema, {
      ...fields, action, sessionId: owner.partner.sessionId, sessionGeneration: owner.partner.generation,
      callId: owner.started ? owner.callId : action === Action.SNAPSHOT ? fields.callId ?? "" : ""
    });
    try { return await owner.port.control(owner.partner, request, owner.abort.signal); }
    catch (error) {
      if ((action !== Action.REALTIME_INPUT && action !== Action.REALTIME_READ) || !(error instanceof ConnectError)
        || error.code !== Code.Unavailable && error.code !== Code.DeadlineExceeded) throw error;
      this.#current(owner);
      return owner.port.control(owner.partner, request, owner.abort.signal);
    }
  }
  async prepare(port: MobilePartnerVoiceTransport, partner: VoicePartner, car = false) {
    if (this.active) throw new Error("A Partner call is already active.");
    this.#owner?.abort.abort();
    const owner: VoiceOwner = { port, partner, abort: new AbortController(), car, audio: this.audio, callId: port.newId(),
      startId: port.newId(), started: false, preferenceRevision: 0n, micRecoveryAttempts: 0, micHealthySince: 0 };
    this.#owner = owner; this.#set({ ...empty, phase: "connecting", partner });
    try {
      const state = await this.#command(owner, Action.SNAPSHOT);
      this.#current(owner); owner.preferenceRevision = state.preference?.revision ?? 0n;
      this.#set({ ...empty, phase: "ready", partner, models: state.realtimeModels,
        selection: state.preference?.realtime, history: state.history });
    } catch (error) { if (this.#owner === owner) this.#fail(owner, error); throw error; }
  }
  async select(model?: DesktopSpeechModel, voice?: string, speed?: number, overrideProtocol?: RealtimeProtocol) {
    const owner = this.#owner;
    if (!owner || owner.started || model && !this.#state.models.includes(model)) return;
    let selection: Selection | undefined;
    if (model) {
      const current = this.#state.selection;
      const previous = current?.backendId === model.backendId && current.providerId === model.providerId && current.modelId === model.modelId ? current : undefined;
      const protocol = overrideProtocol ?? (model.protocolLocked ? model.protocol : previous?.protocol ?? model.protocol) ?? "openai-realtime";
      if (!isRealtimeProtocol(protocol) || model.protocolLocked && protocol !== model.protocol || protocol === "glm-realtime" && model.protocol !== protocol) return;
      const same = previous?.protocol === protocol ? previous : undefined;
      selection = { backendId: model.backendId, providerId: model.providerId, modelId: model.modelId, protocol,
        voice: voice?.trim() || same?.voice || defaultRealtimeVoice(protocol, model.modelId), speed: protocol === "openai-realtime" ? speed ?? same?.speed : undefined };
    }
    const state = await this.#command(owner, Action.SAVE_PREFERENCE, { operationId: owner.port.newId(),
      preference: { $typeName: "joko.v1.DesktopVoiceConversationPreference", realtime: selection && { $typeName: "joko.v1.DesktopSpeechSelection", ...selection },
        revision: owner.preferenceRevision, sentencePlayback: false } });
    this.#current(owner); owner.preferenceRevision = state.preference?.revision ?? owner.preferenceRevision;
    this.#set({ ...this.#state, selection: state.preference?.realtime });
  }
  async readHistory(callId: string) {
    const owner = this.#owner;
    const entry = this.#state.history.find(row => row.callId === callId);
    if (!owner || owner.started || entry?.endedAtMs === undefined) return;
    if (this.#state.historyDetail?.callId === callId) { this.#set({ ...this.#state, historyDetail: undefined }); return; }
    const { call } = await this.#command(owner, Action.SNAPSHOT, { callId });
    this.#current(owner);
    if (owner.started) return;
    if (call?.callId !== callId || call.endedAtMs === undefined || call.sessionId !== owner.partner.sessionId
      || call.sessionGeneration !== entry.sessionGeneration) throw new Error("The original call record is unavailable.");
    this.#set({ ...this.#state, historyDetail: call });
  }
  async start(car?: boolean, audioOverride?: PartnerAudio) {
    const owner = this.#owner, selection = this.#state.selection;
    if (!owner || owner.started || !selection || this.#state.phase !== "ready") throw new Error("Choose a realtime model on the phone.");
    owner.started = true;
    if (car !== undefined) owner.car = car;
    if (audioOverride !== undefined) owner.audio = audioOverride;
    this.#set({ ...this.#state, phase: "connecting", historyDetail: undefined });
    try {
      if (!await owner.audio.permission(owner.car, owner.abort.signal, () => { owner.prompted = true; })) throw new Error("Microphone permission is required.");
      if (owner.prompted) await owner.port.waitForForeground?.(owner.abort.signal);
      this.#current(owner);
      owner.sentStart = true;
      const state = await this.#command(owner, Action.START, { operationId: owner.startId,
        selection: { $typeName: "joko.v1.DesktopSpeechSelection", ...selection } });
      this.#current(owner);
      const uplink = this.#uplink(owner);
      await this.#openAudioWithRecovery(owner, uplink);
      this.#current(owner);
      this.#set({ ...this.#state, phase: "listening", call: state.call });
      void this.#listen(owner).catch(error => this.#fail(owner, error));
    } catch (error) { this.#fail(owner, error); throw error; }
  }
  async #openAudioWithRecovery(owner: VoiceOwner, uplink: (bytes: Uint8Array) => void): Promise<void> {
    let failed = false;
    let nonRetryable = false;
    let handleReady = false;
    let capturedError: Error | undefined;
    const onChunk = (bytes: Uint8Array) => {
      if (failed || this.#owner !== owner) return;
      const now = Date.now();
      if (owner.micHealthySince === 0) {
        owner.micHealthySince = now;
      } else if (owner.micRecoveryAttempts > 0 && now - owner.micHealthySince >= MIC_HEALTHY_RESET_MS) {
        owner.micRecoveryAttempts = 0;
      }
      uplink(bytes);
    };
    const onError = (error?: Error, recovery?: PartnerAudioRecovery) => {
      if (failed || this.#owner !== owner) return;
      const resolved = error ?? new Error("Partner audio was interrupted.");
      if (recovery?.canRetry === false) {
        failed = true;
        nonRetryable = true;
        capturedError = resolved;
        if (handleReady) this.#fail(owner, resolved);
        return;
      }
      if (this.#state.muted) return;
      failed = true;
      capturedError = resolved;
      if (handleReady) this.#scheduleMicRecovery(owner, uplink, resolved);
    };
    await owner.audio.start(
      owner.callId,
      owner.car,
      onChunk,
      onError,
      owner.port.profileId,
      owner.abort.signal,
      notice => {
        if (this.#owner === owner && this.#state.speakerNotice !== notice) {
          this.#set({ ...this.#state, speakerNotice: notice });
        }
      },
    );
    this.#current(owner);
    if (failed) {
      const err = capturedError ?? new Error("Partner audio was interrupted.");
      if (nonRetryable || !this.#canRetryStartupError(owner)) {
        await owner.audio.stop(owner.callId).catch(() => undefined);
        throw err;
      }
      await this.#retryStartupAudio(owner, uplink, err);
      return;
    }
    handleReady = true;
    if (this.#state.muted) {
      await owner.audio.mute(true).catch(() => undefined);
    }
  }
  #canRetryStartupError(owner: VoiceOwner): boolean {
    return this.#owner === owner && !owner.abort.signal.aborted && owner.micRecoveryAttempts < MIC_STARTUP_RECOVERY_MAX_ATTEMPTS;
  }
  async #retryStartupAudio(owner: VoiceOwner, uplink: (bytes: Uint8Array) => void, cause: Error): Promise<void> {
    if (owner.micRecoveryAttempts >= MIC_STARTUP_RECOVERY_MAX_ATTEMPTS) {
      throw cause;
    }
    owner.micRecoveryAttempts += 1;
    owner.micHealthySince = 0;
    owner.discardInput?.();
    await owner.audio.stop(owner.callId).catch(() => undefined);
    await this.#waitRecoveryDelay(owner);
    this.#current(owner);
    await this.#openAudioWithRecovery(owner, uplink);
  }
  #scheduleMicRecovery(owner: VoiceOwner, uplink: (bytes: Uint8Array) => void, cause: Error): void {
    if (this.#owner !== owner || owner.abort.signal.aborted || this.#state.muted) return;
    if (owner.micRecoveryAttempts >= MIC_STARTUP_RECOVERY_MAX_ATTEMPTS) {
      this.#fail(owner, cause);
      return;
    }
    owner.micRecoveryAttempts += 1;
    owner.micHealthySince = 0;
    owner.discardInput?.();
    if (owner.micRecoveryTimer !== undefined) {
      clearTimeout(owner.micRecoveryTimer);
      owner.micRecoveryTimer = undefined;
    }
    void owner.audio.stop(owner.callId).catch(() => undefined).finally(() => {
      if (this.#owner !== owner || owner.abort.signal.aborted || this.#state.muted) return;
      owner.micRecoveryTimer = setTimeout(() => {
        owner.micRecoveryTimer = undefined;
        if (this.#owner !== owner || owner.abort.signal.aborted || this.#state.muted) return;
        void this.#openAudioWithRecovery(owner, uplink).catch(error => {
          if (this.#owner === owner) this.#fail(owner, error);
        });
      }, this.#micRecoveryDelayMs);
    });
  }
  #waitRecoveryDelay(owner: VoiceOwner): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (owner.abort.signal.aborted) {
        reject(owner.abort.signal.reason ?? new Error("aborted"));
        return;
      }
      const onAbort = () => {
        if (owner.micRecoveryTimer !== undefined) {
          clearTimeout(owner.micRecoveryTimer);
          owner.micRecoveryTimer = undefined;
        }
        reject(owner.abort.signal.reason ?? new Error("aborted"));
      };
      owner.abort.signal.addEventListener("abort", onAbort, { once: true });
      owner.micRecoveryTimer = setTimeout(() => {
        owner.micRecoveryTimer = undefined;
        owner.abort.signal.removeEventListener("abort", onAbort);
        resolve();
      }, this.#micRecoveryDelayMs);
    });
  }
  #uplink(owner: VoiceOwner) {
    let pending: Uint8Array[] = [], length = 0, next = 0n, sending = false;
    owner.discardInput = () => { pending = []; length = 0; };
    const canSend = () => this.#owner === owner && !this.#state.muted && this.#state.phase !== "reconnecting";
    const flush = async () => {
      sending = true;
      try {
        while (length && canSend()) {
          const pcm = new Uint8Array(length);
          let offset = 0;
          for (const part of pending) { pcm.set(part, offset); offset += part.length; }
          owner.discardInput!();
          const sequence = ++next;
          const ack = await this.#command(owner, Action.REALTIME_INPUT, { audioSequence: sequence, microphonePcm: pcm });
          this.#current(owner);
          if (ack.audioSequence !== sequence) throw new Error("The voice input receipt changed.");
          if (ack.realtimeReconnecting) { owner.discardInput!(); this.#set({ ...this.#state, phase: "reconnecting" }); }
        }
      } catch (error) { this.#fail(owner, error); }
      finally { sending = false; }
    };
    return (bytes: Uint8Array) => {
      if (!canSend() || !bytes.length) return;
      if (bytes.length % 2) { this.#fail(owner, new Error("Invalid mobile microphone PCM.")); return; }
      for (let offset = 0; offset < bytes.length; offset += 16_000) {
        const part = bytes.subarray(offset, offset + 16_000);
        pending.push(part); length += part.length;
        // Keep at most half a second on a slow mobile connection, dropping the oldest unsent microphone frames.
        while (length > 16_000 && pending.length > 1) length -= pending.shift()!.length;
        if (!sending && length >= 2560) void flush();
      }
    };
  }
  async #listen(owner: VoiceOwner) {
    let sequence = 0n, nextSnapshot = 0, reviewedTurns = 0;
    while (this.#owner === owner) {
      const result = await this.#command(owner, Action.REALTIME_READ, { audioSequence: ++sequence,
        realtimeCaptureState: this.#state.muted ? DesktopRealtimeCaptureState.MUTED : DesktopRealtimeCaptureState.LISTENING });
      this.#current(owner);
      if (result.audioSequence !== sequence || result.sampleRate !== 24_000 || result.pcm.length > 48_000 || result.pcm.length % 2) throw new Error("Invalid Partner audio receipt.");
      if (result.audioInterrupted) {
        this.keepTalking();
        await this.interrupt(result.interruptThroughResponse);
      }
      this.#current(owner);
      if (result.pcm.length) {
        const playbackEpoch = owner.playbackEpoch;
        const playback = await owner.audio.play(result.pcm, result.realtimePlayback);
        if (owner.playbackEpoch === playbackEpoch) {
          if (playback === "dropped") owner.playbackUntil = undefined;
          else {
            const now = performance.now();
            owner.playbackUntil = Math.max(now, owner.playbackUntil ?? 0) + result.pcm.length / 48;
          }
        }
      }
      this.#current(owner);
      const playbackActive = (owner.playbackUntil ?? 0) > performance.now();
      const phase = result.realtimeReconnecting ? "reconnecting" : playbackActive ? "speaking" : "listening";
      if (phase === "reconnecting") owner.discardInput?.();
      if (phase !== this.#state.phase || playbackActive !== this.#state.playbackActive) this.#set({ ...this.#state, phase, playbackActive });
      if (Date.now() >= nextSnapshot) {
        const snapshot = await this.#command(owner, Action.SNAPSHOT);
        this.#current(owner);
        if (!snapshot.call || snapshot.call.endedAtMs !== undefined) { await this.end(); return; }
        this.#set({ ...this.#state, call: snapshot.call, history: snapshot.history });
        if (snapshot.call.turns.some(turn => turn.role === "user" && !turn.complete && turn.text.trim())) this.keepTalking();
        for (const turn of snapshot.call.turns.slice(reviewedTurns)) {
          if (!turn.complete) break;
          reviewedTurns++;
          if (turn.role !== "user" || turn.failed) continue;
          this.keepTalking();
          const intent = mobileVoiceExitIntent(turn.text);
          if (intent === "command") { await this.end(); return; }
          if (intent === "farewell") this.#beginFarewell(owner);
        }
        nextSnapshot = Date.now() + 900;
      }
    }
  }
  #beginFarewell(owner: VoiceOwner) {
    let seconds = 5;
    this.#set({ ...this.#state, farewellSeconds: seconds });
    this.#farewell = setInterval(() => {
      if (this.#owner !== owner) { this.keepTalking(); return; }
      if (--seconds === 0) void this.end();
      else this.#set({ ...this.#state, farewellSeconds: seconds });
    }, 1000);
  }
  keepTalking() {
    clearInterval(this.#farewell); this.#farewell = undefined;
    if (this.#state.farewellSeconds !== undefined) this.#set({ ...this.#state, farewellSeconds: undefined });
  }
  async mute() {
    const owner = this.#owner; if (!owner?.started) return;
    const muted = !this.#state.muted;
    owner.discardInput?.();
    await owner.audio.mute(muted); this.#current(owner); this.#set({ ...this.#state, muted });
  }
  async interrupt(through?: number) {
    const owner = this.#owner; if (!owner?.started) return;
    owner.playbackEpoch = (owner.playbackEpoch ?? 0) + 1;
    owner.playbackUntil = undefined;
    if (this.#state.playbackActive) this.#set({ ...this.#state, playbackActive: false, phase: this.#state.phase === "speaking" ? "listening" : this.#state.phase });
    const played = await owner.audio.interrupt(); this.#current(owner);
    await this.#command(owner, Action.INTERRUPT, {
      ...(played ? {
        realtimePlayback: {
          $typeName: "joko.v1.DesktopRealtimePlaybackPosition",
          itemId: played.itemId,
          contentIndex: played.contentIndex,
          sampleOffset: played.sampleOffset,
        },
      } : {}),
      interruptThroughResponse: through,
    });
  }
  async promote(inputId: string) {
    const owner = this.#owner; if (!owner?.started) return;
    const result = await this.#command(owner, Action.PROMOTE, { inputId });
    this.#current(owner); this.#set({ ...this.#state, call: result.call });
  }
  async lifecycle(phoneActive: boolean, carConnected: boolean) {
    const owner = this.#owner;
    if (!owner?.started) return;
    if (this.awaitingPermission) return;
    if (!phoneActive && !carConnected || owner.car && !carConnected) { await this.end(); return; }
    await owner.audio.background(carConnected);
  }
  #fail(owner: VoiceOwner, error: unknown) {
    if (this.#owner !== owner) return;
    void this.end(error instanceof Error ? error.message : "The Partner call ended.");
  }
  async end(error?: string) {
    const owner = this.#owner;
    if (!owner) return;
    this.#owner = undefined;
    if (owner.micRecoveryTimer !== undefined) {
      clearTimeout(owner.micRecoveryTimer);
      owner.micRecoveryTimer = undefined;
    }
    owner.abort.abort(); owner.discardInput?.(); this.keepTalking();
    const currentCall = this.#state.call;
    this.#set({ ...this.#state, phase: error ? "error" : "ended", muted: false, playbackActive: false, error,
      call: currentCall && { ...currentCall, turns: currentCall.turns.filter(turn => turn.complete) } });
    if (!owner.sentStart) return;
    const end = create(ControlDesktopVoiceConversationRequestSchema, { action: Action.END, sessionId: owner.partner.sessionId,
      sessionGeneration: owner.partner.generation, callId: owner.callId, operationId: owner.startId });
    await Promise.allSettled([owner.audio.stop(owner.callId), Promise.resolve().then(() => owner.port.control(owner.partner, end))]);
  }
  clear() { void this.end(); this.#set(empty); }
}
