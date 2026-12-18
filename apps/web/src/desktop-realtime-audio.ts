import { DesktopRealtimeCaptureState as CaptureState, DesktopVoiceConversationAction as Action,
  type DesktopRealtimePlaybackPosition, type DesktopSpeakerApi, type DesktopSpeakerPcm } from "@joko/contracts";
import type { DesktopVoiceClient } from "./desktop-voice-conversation.js";
import { observeDictationMicrophone } from "./dictation-microphone.js";
import { readVoiceInputPreferences } from "./voice-input-preferences.js";
import { WebAudioVoicePcmCapture } from "./voice-input-pcm.js";

type PlaybackPosition = Pick<DesktopRealtimePlaybackPosition, "itemId" | "contentIndex" | "sampleOffset">;

/** The window owns capture and playback. Only PCM crosses its private Main channel. */
export class DesktopRealtimeAudio {
  #capture?: WebAudioVoicePcmCapture;
  #captureEpoch = 0;
  #recoveryAttempts = 0;
  #watchdog?: ReturnType<typeof setTimeout>;
  #retry?: ReturnType<typeof setTimeout>;
  #muted = false;
  #dictation = false;
  #unsubscribeDictation?: () => void;
  #stream?: MediaStream;
  #context?: AudioContext;
  #speakerRun?: string;
  #release?: () => void;
  #closed = false;
  #input = 0n;
  #output = 0n;
  #queuedBytes = 0;
  #outgoing = Promise.resolve();
  #playAt = 0;
  #playbackEpoch = 0;
  #lastPlayed?: PlaybackPosition;
  readonly #sources = new Map<AudioBufferSourceNode, { start: number; samples: number; position?: PlaybackPosition }>();
  constructor(readonly client: DesktopVoiceClient, readonly callId: string, readonly onFailure: () => void,
    readonly speaker?: { api: DesktopSpeakerApi; profileId: string }, readonly onDictation?: (active: boolean) => void) {}
  async start(): Promise<void> {
    this.#release = window.jokoDesktop?.microphone?.onRelease(() => this.#fail());
    const context = new AudioContext({ latencyHint: "interactive" }); this.#context = context;
    await context.resume();
    if (this.#closed) return;
    this.#unsubscribeDictation = observeDictationMicrophone(window, active => {
      this.#dictation = active;
      this.onDictation?.(active);
      if (active) {
        this.#releaseMicrophone();
        void context.suspend().catch(() => this.#fail());
      } else {
        void context.resume().catch(() => this.#fail());
        if (!this.#muted) this.#recoverMicrophone(true);
      }
    });
    if (!this.#dictation) await this.#openMicrophone(this.#captureEpoch);
    if (!this.#closed) void this.#listen().catch(() => this.#fail());
  }
  async #openMicrophone(epoch: number): Promise<void> {
    const current = () => !this.#closed && !this.#muted && !this.#dictation && this.#captureEpoch === epoch;
    const deviceId = readVoiceInputPreferences().deviceId;
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true,
      noiseSuppression: true, autoGainControl: true, ...(deviceId ? { deviceId: { exact: deviceId } } : {}) }, video: false });
    if (!current()) { stream.getTracks().forEach(track => track.stop()); return; }
    this.#stream = stream;
    const recover = () => { if (current()) this.#recoverMicrophone(); };
    for (const track of stream.getAudioTracks()) track.addEventListener("ended", recover, { once: true });
    if (this.speaker) {
      const run = await this.speaker.api.begin(this.speaker.profileId);
      if (run.mode === "active") {
        if (!current()) { await this.speaker.api.cancel(run.id); return; }
        this.#speakerRun = run.id;
      }
      if (run.mode === "unavailable") throw new Error("Speaker filter unavailable.");
    }
    if (!current()) return;
    const capture = new WebAudioVoicePcmCapture();
    this.#capture = capture;
    let healthySince: number | undefined;
    const armWatchdog = () => { clearTimeout(this.#watchdog); this.#watchdog = setTimeout(recover, 2_500); };
    await capture.start(stream, chunk => {
      if (!current()) return;
      healthySince ??= Date.now();
      if (Date.now() - healthySince >= 10_000) this.#recoveryAttempts = 0;
      armWatchdog();
      this.#enqueue(chunk, epoch);
    });
    if (current()) armWatchdog();
  }
  #releaseMicrophone(): number {
    const epoch = ++this.#captureEpoch;
    clearTimeout(this.#watchdog); clearTimeout(this.#retry);
    const capture = this.#capture, stream = this.#stream, speakerRun = this.#speakerRun;
    this.#capture = undefined; this.#stream = undefined; this.#speakerRun = undefined;
    stream?.getTracks().forEach(track => { track.enabled = false; track.stop(); });
    void capture?.stop();
    if (speakerRun) void this.speaker?.api.cancel(speakerRun).catch(() => {});
    return epoch;
  }
  #recoverMicrophone(resume = false): void {
    const epoch = this.#releaseMicrophone();
    if (this.#closed || this.#muted || this.#dictation) return;
    if (resume) this.#recoveryAttempts = 0;
    else if (++this.#recoveryAttempts > 2) { this.#fail(); return; }
    this.#retry = setTimeout(() => {
      void this.#openMicrophone(epoch).catch(() => { if (this.#captureEpoch === epoch) this.#recoverMicrophone(); });
    }, resume ? 0 : 300);
  }
  #enqueue(chunk: DesktopSpeakerPcm, epoch: number): void {
    if (this.#closed) return;
    this.#queuedBytes += chunk.audio.byteLength;
    if (this.#queuedBytes > 64_000) { this.#fail(); return; }
    this.#outgoing = this.#outgoing.then(async () => {
      if (this.#captureEpoch !== epoch) return;
      const output = this.speaker && this.#speakerRun ? await this.speaker.api.push(this.#speakerRun, chunk) : { chunks: [chunk] };
      if (this.#captureEpoch !== epoch) return;
      if (output.notice === "unavailable") throw new Error("Speaker filter unavailable.");
      for (const filtered of output.chunks) {
        for (let offset = 0; offset < filtered.audio.length; offset += 16_000) {
          if (this.#captureEpoch !== epoch) return;
          const sequence = ++this.#input;
          const receipt = await this.client.control(Action.REALTIME_INPUT, { callId: this.callId, audioSequence: sequence,
            microphonePcm: filtered.audio.subarray(offset, offset + 16_000) });
          if (receipt.audioSequence !== sequence || !receipt.accepted && receipt.realtimeReconnecting !== true) throw new Error("Realtime microphone receipt changed.");
        }
      }
    }).catch(() => { if (this.#captureEpoch === epoch) this.#fail(); }).finally(() => { this.#queuedBytes -= chunk.audio.byteLength; });
  }
  async #listen(): Promise<void> {
    const context = this.#context!;
    while (!this.#closed) {
      const epoch = this.#playbackEpoch, sequence = ++this.#output;
      const captureState = this.#dictation ? CaptureState.DICTATION : this.#muted ? CaptureState.MUTED : CaptureState.LISTENING;
      const result = await this.client.control(Action.REALTIME_READ, { callId: this.callId, audioSequence: sequence,
        realtimeCaptureState: captureState, realtimePlayback: this.#playbackPosition() });
      if (this.#closed) return;
      if (result.audioSequence !== sequence || result.sampleRate !== 24_000 || result.pcm.length % 2 || result.pcm.length > 48_000) throw new Error("Realtime audio changed.");
      if (result.audioInterrupted && epoch === this.#playbackEpoch) {
        const position = this.interrupt();
        if (result.interruptThroughResponse !== undefined) {
          await this.client.control(Action.INTERRUPT, { callId: this.callId, realtimePlayback: position,
            interruptThroughResponse: result.interruptThroughResponse });
          if (this.#closed || this.#playbackEpoch !== epoch + 1) continue;
        }
      } else if (epoch !== this.#playbackEpoch) continue;
      if (!result.pcm.length) continue;
      const buffer = context.createBuffer(1, result.pcm.length / 2, 24000), channel = buffer.getChannelData(0);
      const view = new DataView(result.pcm.buffer, result.pcm.byteOffset, result.pcm.byteLength);
      for (let i = 0; i < channel.length; i++) channel[i] = view.getInt16(i * 2, true) / 32768;
      const source = context.createBufferSource();
      source.buffer = buffer; source.connect(context.destination);
      const start = Math.max(this.#playAt, context.currentTime), position = result.realtimePlayback;
      this.#sources.set(source, { start, samples: channel.length, position });
      source.onended = () => {
        if (position) this.#lastPlayed = { ...position, sampleOffset: position.sampleOffset + channel.length };
        this.#sources.delete(source); source.disconnect();
      };
      source.start(start); this.#playAt = start + buffer.duration;
      while (!this.#closed && this.#playAt > context.currentTime + 0.35) await new Promise<void>(done => setTimeout(done, 30));
    }
  }
  #playbackPosition(includePending = false): PlaybackPosition | undefined {
    const now = this.#context?.currentTime ?? 0;
    let played: PlaybackPosition | undefined;
    for (const chunk of this.#sources.values()) {
      if (chunk.position && (now >= chunk.start || includePending && !played)) {
        const samples = Math.max(0, Math.min(chunk.samples, Math.floor((now - chunk.start) * 24_000)));
        played = { ...chunk.position, sampleOffset: chunk.position.sampleOffset + samples };
      }
    }
    return played ?? this.#lastPlayed;
  }
  interrupt(): PlaybackPosition | undefined {
    const played = this.#playbackPosition(true);
    this.#playbackEpoch++; this.#playAt = 0;
    for (const source of this.#sources.keys()) {
      source.onended = null; source.stop(); source.disconnect();
    }
    this.#sources.clear(); this.#lastPlayed = undefined;
    return played;
  }
  async mute(muted: boolean): Promise<void> {
    if (this.#closed || muted === this.#muted) return;
    this.#muted = muted;
    const epoch = this.#releaseMicrophone();
    if (muted || this.#dictation) return;
    this.#recoveryAttempts = 0;
    try { await this.#openMicrophone(epoch); }
    catch (error) {
      if (this.#captureEpoch !== epoch) return;
      this.#muted = true; this.#releaseMicrophone(); throw error;
    }
  }
  #fail(): void { if (!this.#closed) { this.close(); this.onFailure(); } }
  close(): void {
    if (this.#closed) return;
    this.#closed = true; this.#release?.(); this.#unsubscribeDictation?.(); this.interrupt();
    this.#releaseMicrophone();
    if (this.#context && this.#context.state !== "closed") void this.#context.close().catch(() => {});
  }
}
