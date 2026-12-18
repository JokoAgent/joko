// @vitest-environment jsdom

import { describe, expect, it, vi } from "vitest";
import type { OperationApi, VoiceInputCapabilityView, VoiceInputSessionView } from "./model.js";
import { VoiceInputMediaSession, VoiceMediaError, normalizeVoiceMediaError, selectVoiceMediaType } from "./voice-input-media.js";
import type { VoicePcmCapture, VoicePcmChunk } from "./voice-input-pcm.js";

const capability: VoiceInputCapabilityView = {
  support: "supported",
  limits: {
    supportedMimeTypes: ["audio/webm"],
    maximumAudioChunkBytes: 1_024,
    maximumAudioBytes: 4_096,
    maximumAudioChunkDurationMs: 500,
    maximumAudioDurationMs: 10_000,
    maximumLocaleCharacters: 35,
    stableWaitMs: 250,
    maximumConcurrentSessions: 1
  },
  supportsLocale: true,
  supportedLocales: [], supportsRecognitionContext: true,
  recognitionContextMaximumItems: 20, recognitionContextMaximumItemBytes: 2_048, recognitionContextMaximumBytes: 8_192,
  supportsLiveDrafts: true,
  supportsRefinement: true
};

describe("VoiceInputMediaSession", () => {
  it("replays the original PCM once after confirmed failure without opening a second microphone", async () => {
    const api = voiceApi();
    api.getVoiceInputCapabilities = vi.fn(async () => ({
      ...capability, limits: { ...capability.limits, supportedMimeTypes: ["audio/pcm"], maximumAudioChunkBytes: 6400 }
    }));
    const replay = { id: "voice-two", retryOfVoiceInputId: "voice-one", createdAt: 2000, updatedAt: 2000 };
    const accepted = { nextChunkSequence: 2n, acceptedAudioBytes: 3840, acceptedAudioDurationMs: 120 };
    api.startVoiceInput = vi.fn(async (_request, _mime, _locale, options) =>
      voiceSession(options?.retryOfVoiceInputId ? replay : {}));
    api.appendVoiceAudio = vi.fn(async id => voiceSession({ ...accepted, ...(id === replay.id ? replay : {}) }));
    api.stopVoiceInput = vi.fn(async id => id === replay.id
      ? voiceSession({ ...accepted, ...replay, state: "done", outcome: "success",
        result: { text: "original words", source: "stable", salvaged: false } })
      : voiceSession({ ...accepted, state: "error", outcome: "failed", failedAudioRetryAvailable: true,
        failure: { code: "connectionInterrupted", transcriptKept: false } }));
    const capture = new FakePcmCapture();
    const getUserMedia = vi.fn(async () => fakeStream(new FakeTrack()));
    const run = new VoiceInputMediaSession({ dictation: true, ownerWindow: window, api,
      mediaDevices: { getUserMedia }, pcmCaptureFactory: () => capture });
    await run.start();
    const audio = new Uint8Array(3840).fill(1);
    capture.emit({ audio, durationMs: 120, voiced: true });
    await vi.waitFor(() => expect(api.appendVoiceAudio).toHaveBeenCalledOnce());
    await run.stop();
    expect(run.canRetryAudio).toBe(true);
    await Promise.all([run.retryAudio(), run.retryAudio()]);
    expect(api.startVoiceInput).toHaveBeenCalledTimes(2);
    expect(api.startVoiceInput).toHaveBeenLastCalledWith(expect.any(String), "audio/pcm", undefined,
      { retryOfVoiceInputId: "voice-one" }, expect.any(AbortSignal));
    expect(api.appendVoiceAudio).toHaveBeenLastCalledWith("voice-two", 1n, audio, 120, true, expect.any(AbortSignal));
    expect(getUserMedia).toHaveBeenCalledOnce();
    expect(run.currentState).toBe("done");
    expect(run.currentSession?.result?.text).toBe("original words");
    expect(run.canRetryAudio).toBe(false);
  });

  it("freezes authorized recognition text for each run and negotiates context and locale across configured routes", async () => {
    const context = { contextData: [{ text: "  First\r\nSecond  " }] };
    for (const supportsContext of [true, false]) {
      const api = voiceApi();
      api.getVoiceInputCapabilities = vi.fn(async () => ({ ...capability, supportsRecognitionContext: supportsContext, supportedLocales: ["en-US"] }));
      api.startVoiceInput = vi.fn(async () => voiceSession());
      const track = new FakeTrack();
      const media = new VoiceInputMediaSession({ ownerWindow: window, api,
        mediaDevices: { getUserMedia: vi.fn(async () => fakeStream(track)) }, mediaRecorder: FakeMediaRecorder as unknown as typeof MediaRecorder,
        preferences: { locale: "en", recognitionContext: context, refinementInstructions: "Cleanup only", targetCategory: "chat", playInteractionSound: false } });
      context.contextData[0]!.text = "Later local edit";
      await media.start();
      expect(api.startVoiceInput).toHaveBeenCalledWith(expect.any(String), "audio/webm", "en-US", { instructions: "Cleanup only", targetCategory: "chat" }, expect.any(AbortSignal),
        supportsContext ? { contextData: [{ text: "First\nSecond" }] } : undefined);
      expect(media.currentSession).not.toHaveProperty("recognitionContext");
      await media.cancel();
      expect(track.stop).toHaveBeenCalledOnce();
      context.contextData[0]!.text = "  First\r\nSecond  ";
    }
  });
  it("does not append a buffered recorder chunk after the capture has failed", async () => {
    const api = voiceApi(); api.getVoiceInputCapabilities = vi.fn(async () => capability); api.startVoiceInput = vi.fn(async () => voiceSession());
    const track = new FakeTrack();
    const onUpdate = vi.fn();
    const media = new VoiceInputMediaSession({ ownerWindow: window, api, mediaDevices: { getUserMedia: vi.fn(async () => fakeStream(track)) }, mediaRecorder: FakeMediaRecorder as unknown as typeof MediaRecorder, preferences: { playInteractionSound: false }, onUpdate });
    await media.start();
    let finish!: (buffer: ArrayBuffer) => void;
    const arrayBuffer = vi.fn(async () => new Promise<ArrayBuffer>(resolve => { finish = resolve; }));
    const event = new Event("dataavailable"); Object.assign(event, { data: { size: 3, arrayBuffer } });
    FakeMediaRecorder.latest!.dispatchEvent(event);
    await vi.waitFor(() => expect(arrayBuffer).toHaveBeenCalledOnce());
    track.dispatchEvent(new Event("ended"));
    expect(media.currentState).toBe("error");
    expect(onUpdate).toHaveBeenLastCalledWith(expect.objectContaining({ state: "error", error: expect.objectContaining({ code: "captureFailed", trackEnded: true }) }));
    finish(new Uint8Array([1, 2, 3]).buffer);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(api.appendVoiceAudio).not.toHaveBeenCalled();
    expect(api.cancelVoiceInput).toHaveBeenCalledExactlyOnceWith("voice-one");
    expect(track.stop).toHaveBeenCalledOnce();
  });

  it("uses the initiating Window and discards late permission and stop responses after cancellation", async () => {
    const iframe = document.body.appendChild(document.createElement("iframe"));
    const ownerWindow = iframe.contentWindow! as Window & typeof globalThis;
    const permissionTrack = new FakeTrack();
    let grant!: (stream: MediaStream) => void;
    const pendingPermission = new Promise<MediaStream>(resolve => { grant = resolve; });
    const getUserMedia = vi.fn(async () => pendingPermission);
    Object.defineProperty(ownerWindow.navigator, "mediaDevices", { configurable: true, value: { getUserMedia } });
    Object.defineProperty(ownerWindow, "MediaRecorder", { configurable: true, value: FakeMediaRecorder });
    const api = voiceApi();
    api.getVoiceInputCapabilities = vi.fn(async () => capability);
    api.startVoiceInput = vi.fn(async () => voiceSession());
    const media = new VoiceInputMediaSession({ ownerWindow, api, preferences: { playInteractionSound: false } });
    const starting = media.start();
    await vi.waitFor(() => expect(getUserMedia).toHaveBeenCalledOnce());
    await media.cancel(); grant(fakeStream(permissionTrack)); await starting;
    expect(permissionTrack.stop).toHaveBeenCalledOnce(); expect(api.startVoiceInput).not.toHaveBeenCalled();
    expect(media.currentState).toBe("cancelled");

    const activeTrack = new FakeTrack();
    getUserMedia.mockResolvedValue(fakeStream(activeTrack));
    let finish!: (session: VoiceInputSessionView) => void;
    api.stopVoiceInput = vi.fn(async () => new Promise<VoiceInputSessionView>(resolve => { finish = resolve; }));
    const updates: string[] = [];
    const active = new VoiceInputMediaSession({ ownerWindow, api, preferences: { playInteractionSound: false }, onUpdate: value => updates.push(value.state) });
    await active.start(); const stopping = active.stop();
    await vi.waitFor(() => expect(api.stopVoiceInput).toHaveBeenCalledOnce());
    await active.cancel();
    finish(voiceSession({ state: "done", outcome: "success", result: { text: "late", source: "stable", salvaged: false } }));
    expect(await stopping).toBeUndefined();
    expect(active.currentSession).toBeUndefined(); expect(updates.at(-1)).toBe("cancelled");
    expect(activeTrack.stop).toHaveBeenCalledOnce();
    iframe.remove();
  });

  it("captures real recorder bytes in strict sequence, fences stop, and releases the device", async () => {
    const updates: string[] = [];
    const track = new FakeTrack();
    const stream = fakeStream(track);
    const getUserMedia = vi.fn(async () => stream);
    const api = voiceApi();
    api.getVoiceInputCapabilities = vi.fn(async () => capability);
    api.startVoiceInput = vi.fn(async () => voiceSession());
    api.appendVoiceAudio = vi.fn(async (_id, _sequence, audio, durationMs) => voiceSession({
      nextChunkSequence: 2n,
      acceptedAudioBytes: audio.byteLength,
      acceptedAudioDurationMs: durationMs,
      draft: { text: "live words", source: "partial" }
    }));
    api.stopVoiceInput = vi.fn(async () => voiceSession({
      state: "done",
      outcome: "success",
      nextChunkSequence: 2n,
      acceptedAudioBytes: 3,
      acceptedAudioDurationMs: 250,
      result: { text: "final words", source: "stable", salvaged: false }
    }));

    const media = new VoiceInputMediaSession({
      ownerWindow: window,
      api,
      preferences: {
        refinementInstructions: "Keep commands verbatim.",
        playInteractionSound: false
      },
      mediaDevices: { getUserMedia },
      mediaRecorder: FakeMediaRecorder as unknown as typeof MediaRecorder,
      now: sequenceClock(0, 250),
      onUpdate: (update) => updates.push(update.state)
    });
    await media.start();
    FakeMediaRecorder.latest?.emitData([1, 2, 3]);
    await vi.waitFor(() => expect(api.appendVoiceAudio).toHaveBeenCalledOnce());
    const result = await media.stop();

    expect(getUserMedia).toHaveBeenCalledWith(expect.objectContaining({ audio: expect.objectContaining({ channelCount: 1 }), video: false }));
    expect(api.startVoiceInput).toHaveBeenCalledWith(
      expect.any(String),
      "audio/webm",
      undefined,
      { instructions: "Keep commands verbatim." },
      expect.any(AbortSignal), undefined
    );
    expect(api.appendVoiceAudio).toHaveBeenCalledWith("voice-one", 1n, new Uint8Array([1, 2, 3]), 250, false);
    expect(api.stopVoiceInput).toHaveBeenCalledWith("voice-one", 2n);
    expect(result?.result?.text).toBe("final words");
    expect(track.stop).toHaveBeenCalledOnce();
    expect(updates).toContain("listening");
    expect(updates.at(-1)).toBe("done");
  });

  it("maps permission denial to a recoverable, content-free error", async () => {
    const denied = new Error("host detail that must not reach the UI");
    denied.name = "NotAllowedError";
    const api = voiceApi();
    api.getVoiceInputCapabilities = vi.fn(async () => capability);
    const errors: Array<VoiceMediaError | undefined> = [];
    const media = new VoiceInputMediaSession({
      ownerWindow: window,
      api,
      mediaDevices: { getUserMedia: vi.fn(async () => { throw denied; }) },
      mediaRecorder: FakeMediaRecorder as unknown as typeof MediaRecorder,
      onUpdate: (update) => errors.push(update.error)
    });

    await expect(media.start()).rejects.toMatchObject({ code: "permissionDenied" });
    expect(errors.at(-1)).toMatchObject({ code: "permissionDenied" });
    expect(api.startVoiceInput).not.toHaveBeenCalled();
  });

  it("uses and releases a checked-out prewarmed stream without reopening the microphone", async () => {
    const track = new FakeTrack();
    const stream = fakeStream(track);
    const getUserMedia = vi.fn();
    const api = voiceApi();
    api.getVoiceInputCapabilities = vi.fn(async () => capability);
    api.startVoiceInput = vi.fn(async () => voiceSession());
    const media = new VoiceInputMediaSession({
      ownerWindow: window,
      api,
      prewarmedStream: stream,
      mediaDevices: { getUserMedia },
      mediaRecorder: FakeMediaRecorder as unknown as typeof MediaRecorder
    });

    await media.start();
    await media.cancel();

    expect(getUserMedia).not.toHaveBeenCalled();
    expect(track.stop).toHaveBeenCalledOnce();
  });

  it("keeps a no-speech terminal outcome visible as a retryable error", async () => {
    const api = voiceApi();
    api.getVoiceInputCapabilities = vi.fn(async () => capability);
    api.startVoiceInput = vi.fn(async () => voiceSession());
    api.stopVoiceInput = vi.fn(async () => voiceSession({ state: "done", outcome: "noSpeech" }));
    const states: string[] = [];
    const media = new VoiceInputMediaSession({
      ownerWindow: window,
      api,
      mediaDevices: { getUserMedia: vi.fn(async () => fakeStream(new FakeTrack())) },
      mediaRecorder: FakeMediaRecorder as unknown as typeof MediaRecorder,
      onUpdate: (update) => states.push(update.state)
    });

    await media.start();
    await media.stop();
    expect(states.at(-1)).toBe("error");
    expect(media.currentSession?.outcome).toBe("noSpeech");
  });

  it("honors shortcut release while microphone startup is still in flight", async () => {
    let releaseCapability!: (value: VoiceInputCapabilityView) => void;
    const capabilityPending = new Promise<VoiceInputCapabilityView>((resolve) => { releaseCapability = resolve; });
    const api = voiceApi();
    api.getVoiceInputCapabilities = vi.fn(async () => capabilityPending);
    api.startVoiceInput = vi.fn(async () => voiceSession());
    api.stopVoiceInput = vi.fn(async () => voiceSession({ state: "done", outcome: "noSpeech" }));
    const states: string[] = [];
    const media = new VoiceInputMediaSession({
      ownerWindow: window,
      api,
      mediaDevices: { getUserMedia: vi.fn(async () => fakeStream(new FakeTrack())) },
      mediaRecorder: FakeMediaRecorder as unknown as typeof MediaRecorder,
      onUpdate: (update) => states.push(update.state)
    });

    const starting = media.start();
    await media.stop();
    releaseCapability(capability);
    await starting;

    expect(api.stopVoiceInput).toHaveBeenCalledWith("voice-one", 1n);
    expect(states).toContain("submitting");
    expect(states.at(-1)).toBe("error");
  });

  it("negotiates only a mutually supported recorder format", () => {
    expect(selectVoiceMediaType(capability, { isTypeSupported: (value) => value === "audio/webm" })).toBe("audio/webm");
    expect(() => selectVoiceMediaType(capability, { isTypeSupported: () => false })).toThrowError(VoiceMediaError);
    expect(normalizeVoiceMediaError(Object.assign(new Error(), { name: "NotFoundError" }))).toMatchObject({ code: "deviceUnavailable" });
  });

  it("prefers live PCM capture, forwards voice activity, and closes its audio graph", async () => {
    const liveCapability: VoiceInputCapabilityView = {
      ...capability,
      limits: { ...capability.limits, supportedMimeTypes: ["audio/pcm", "audio/webm"] },
      supportsLiveDrafts: true
    };
    const api = voiceApi();
    api.getVoiceInputCapabilities = vi.fn(async () => liveCapability);
    api.startVoiceInput = vi.fn(async () => voiceSession());
    api.appendVoiceAudio = vi.fn(async (_id, _sequence, audio, durationMs) => voiceSession({
      nextChunkSequence: 2n,
      acceptedAudioBytes: audio.byteLength,
      acceptedAudioDurationMs: durationMs
    }));
    api.stopVoiceInput = vi.fn(async () => voiceSession({ state: "done", outcome: "success", nextChunkSequence: 2n }));
    const capture = new FakePcmCapture();
    const track = new FakeTrack();
    const media = new VoiceInputMediaSession({
      ownerWindow: window,
      api,
      mediaDevices: { getUserMedia: vi.fn(async () => fakeStream(track)) },
      pcmCaptureFactory: () => capture
    });

    await media.start();
    capture.emit({ audio: new Uint8Array([1, 0, 2, 0]), durationMs: 20, voiced: true });
    await vi.waitFor(() => expect(api.appendVoiceAudio).toHaveBeenCalledOnce());
    await media.stop();

    expect(api.startVoiceInput).toHaveBeenCalledWith(expect.any(String), "audio/pcm", undefined, undefined, expect.any(AbortSignal), undefined);
    expect(api.appendVoiceAudio).toHaveBeenCalledWith("voice-one", 1n, new Uint8Array([1, 0, 2, 0]), 20, true);
    expect(capture.stop).toHaveBeenCalledOnce();
    expect(track.stop).toHaveBeenCalledOnce();
  });

  it.each(["active", "disabled", "unavailable"] as const)("uses the local desktop speaker decision before appending PCM (%s)", async mode => {
    const api = voiceApi();
    api.getVoiceInputCapabilities = vi.fn(async () => ({ ...capability, limits: { ...capability.limits, supportedMimeTypes: ["audio/pcm"] } }));
    api.startVoiceInput = vi.fn(async () => voiceSession());
    api.appendVoiceAudio = vi.fn(async (_id, sequence) => voiceSession({ nextChunkSequence: sequence + 1n }));
    api.stopVoiceInput = vi.fn(async () => voiceSession({ state: "done", outcome: "success" }));
    const capture = new FakePcmCapture(), notice = vi.fn();
    const owner = { audio: new Uint8Array(640).fill(2), durationMs: 20, voiced: true };
    const other = { audio: new Uint8Array(640).fill(1), durationMs: 20, voiced: true };
    const silence = { ...other, audio: new Uint8Array(other.audio.length), voiced: false };
    const speaker = {
      status: vi.fn(), download: vi.fn(), enroll: vi.fn(), configure: vi.fn(), remove: vi.fn(),
      begin: vi.fn(async () => mode === "active" ? { mode, id: "voice-filter" } as const : { mode }),
      push: vi.fn().mockResolvedValueOnce({ chunks: [owner] }).mockResolvedValueOnce({ chunks: [] }),
      finish: vi.fn(async () => ({ chunks: [silence], notice: "filtered" as const })), cancel: vi.fn()
    };
    const media = new VoiceInputMediaSession({ ownerWindow: window, api, pcmCaptureFactory: () => capture,
      mediaDevices: { getUserMedia: vi.fn(async () => fakeStream(new FakeTrack())) }, preferences: { playInteractionSound: false },
      speaker: { api: speaker, profileId: "paired-node" }, onSpeakerNotice: notice });
    await media.start();
    capture.emit(owner); capture.emit(other);
    await media.stop();
    expect(speaker.begin).toHaveBeenCalledExactlyOnceWith("paired-node");
    expect(speaker.push).toHaveBeenCalledTimes(mode === "active" ? 2 : 0);
    expect(api.appendVoiceAudio).toHaveBeenNthCalledWith(1, "voice-one", 1n, owner.audio, 20, true);
    expect(api.appendVoiceAudio).toHaveBeenNthCalledWith(2, "voice-one", 2n,
      mode === "active" ? silence.audio : other.audio, 20, mode !== "active");
    expect(notice.mock.calls).toEqual(mode === "active" ? [["filtered"]] : mode === "unavailable" ? [["unavailable"]] : []);
  });
});

class FakeTrack extends EventTarget {
  readonly stop = vi.fn();
}

class FakeMediaRecorder extends EventTarget {
  static latest: FakeMediaRecorder | undefined;
  static isTypeSupported(value: string): boolean { return value === "audio/webm"; }
  state: RecordingState = "inactive";

  constructor(_stream: MediaStream, _options?: MediaRecorderOptions) {
    super();
    FakeMediaRecorder.latest = this;
  }

  start(): void { this.state = "recording"; }
  requestData(): void { /* the test emits recorder data explicitly */ }
  stop(): void {
    this.state = "inactive";
    this.dispatchEvent(new Event("stop"));
  }

  emitData(bytes: readonly number[]): void {
    const data = {
      size: bytes.length,
      arrayBuffer: async (): Promise<ArrayBuffer> => Uint8Array.from(bytes).buffer
    } as Blob;
    const event = new Event("dataavailable") as BlobEvent;
    Object.defineProperty(event, "data", { value: data });
    this.dispatchEvent(event);
  }
}

class FakePcmCapture implements VoicePcmCapture {
  readonly stop = vi.fn(async () => undefined);
  private onChunk: ((chunk: VoicePcmChunk) => void) | undefined;

  async start(_stream: MediaStream, onChunk: (chunk: VoicePcmChunk) => void): Promise<void> {
    this.onChunk = onChunk;
  }

  emit(chunk: VoicePcmChunk): void {
    this.onChunk?.(chunk);
  }
}

function fakeStream(track: FakeTrack): MediaStream {
  return {
    getAudioTracks: () => [track as unknown as MediaStreamTrack],
    getTracks: () => [track as unknown as MediaStreamTrack]
  } as unknown as MediaStream;
}

function voiceSession(patch: Partial<VoiceInputSessionView> = {}): VoiceInputSessionView {
  return {
    id: "voice-one",
    state: "listening",
    nextChunkSequence: 1n,
    acceptedAudioBytes: 0,
    acceptedAudioDurationMs: 0,
    createdAt: 1_000,
    updatedAt: 1_000,
    recoveryAttempts: 0,
    stallWarning: false,
    ...patch
  };
}

function voiceApi(): OperationApi & Record<string, ReturnType<typeof vi.fn>> {
  return {
    getVoiceInputCapabilities: vi.fn(),
    startVoiceInput: vi.fn(),
    appendVoiceAudio: vi.fn(),
    stopVoiceInput: vi.fn(),
    cancelVoiceInput: vi.fn(async () => voiceSession({ state: "done", outcome: "cancelled" })),
    getVoiceInputSession: vi.fn(async () => voiceSession())
  } as unknown as OperationApi & Record<string, ReturnType<typeof vi.fn>>;
}

function sequenceClock(...values: readonly number[]): () => number {
  let index = 0;
  return () => values[Math.min(index++, values.length - 1)] ?? 0;
}
