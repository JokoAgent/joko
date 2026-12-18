import { create } from "@bufbuild/protobuf";
import {
  CapabilitySchema,
  CapabilitySupport,
  VoiceInputCapabilityProfileSchema,
  VoiceInputDraftSchema,
  VoiceInputFailureCode,
  VoiceInputFailureSchema,
  VoiceInputLimitsSchema,
  VoiceInputSessionSchema,
  VoiceInputState,
  VoiceInputTerminalOutcome,
  VoiceInputTextSource
} from "@joko/contracts";
import { describe, expect, it, vi } from "vitest";
import { SpeakerGate, type AudioGate } from "@joko/voice-speaker";
import { SPEAKER_PREPARATION_TIMEOUT_MS } from "./speaker-filter/pending-audio-gate";
import {
  MobileVoiceInputRun,
  MobileVoiceRunError,
  projectMobileVoiceCapability,
  projectMobileVoiceSession,
  reconcileMobileVoiceInsertion,
  supportsMobileVoiceCapture,
  type MobileVoiceCapability,
  type MobileVoiceCaptureRuntime,
  type MobileVoicePermission,
  type MobileVoicePcmChunk,
  type MobileVoiceSession,
  type MobileVoiceTransport
} from "./mobile-voice-input";

const capability: MobileVoiceCapability = {
  support: "supported",
  limits: {
    supportedMimeTypes: ["audio/pcm"],
    maximumAudioChunkBytes: 1_024,
    maximumAudioBytes: 4_096,
    maximumAudioChunkDurationMs: 1_000,
    maximumAudioDurationMs: 10_000,
    maximumLocaleCharacters: 35,
    stableWaitMs: 250,
    maximumConcurrentSessions: 1
  },
  supportsLocale: true,
  supportsLiveDrafts: true,
  supportsRefinement: true,
  supportsRecognitionContext: true, recognitionContextMaximumItems: 20,
  recognitionContextMaximumItemBytes: 2_048, recognitionContextMaximumBytes: 8_192, supportedLocales: []
};

describe("mobile voice protocol projection", () => {
  it("requires an exact supported PCM profile and maps bounded protocol values", () => {
    const projected = projectMobileVoiceCapability(create(VoiceInputCapabilityProfileSchema, {
      capability: create(CapabilitySchema, { support: CapabilitySupport.SUPPORTED }),
      limits: create(VoiceInputLimitsSchema, {
        supportedMimeTypes: [" Audio/PCM ", "audio/pcm"],
        maximumAudioChunkBytes: 1_024n,
        maximumAudioBytes: 4_096n,
        maximumAudioChunkDuration: { seconds: 1n },
        maximumAudioDuration: { seconds: 10n },
        maximumLocaleCharacters: 35,
        stableWait: { nanos: 250_000_000 },
        maximumConcurrentSessions: 1
      }),
      supportsLocale: true,
      supportsLiveDrafts: true
    }));
    expect(projected.limits.supportedMimeTypes).toEqual(["audio/pcm"]);
    expect(projected.limits.stableWaitMs).toBe(250);
    expect(supportsMobileVoiceCapture(projected, true)).toBe(true);
    expect(supportsMobileVoiceCapture(projected, false)).toBe(false);
    expect(supportsMobileVoiceCapture({
      ...projected,
      limits: { ...projected.limits, supportedMimeTypes: ["audio/webm"] }
    }, true)).toBe(false);
  });

  it("rejects malformed sessions and preserves only closed failure metadata", () => {
    const projected = projectMobileVoiceSession(create(VoiceInputSessionSchema, {
      voiceInputId: "voice-one",
      state: VoiceInputState.ERROR,
      outcome: VoiceInputTerminalOutcome.FAILED,
      draft: create(VoiceInputDraftSchema, { text: "kept\r\ntext", source: VoiceInputTextSource.STABLE }),
      failure: create(VoiceInputFailureSchema, {
        code: VoiceInputFailureCode.PROVIDER_ERROR,
        transcriptKept: true
      }),
      nextChunkSequence: 2n,
      acceptedAudioBytes: 32n,
      acceptedAudioDuration: { nanos: 1_000_000 },
      createdAt: { seconds: 1n },
      updatedAt: { seconds: 2n }
    }));
    expect(projected).toMatchObject({
      id: "voice-one",
      state: "error",
      outcome: "failed",
      draft: { text: "kept\ntext", source: "stable" },
      failure: { code: "providerError", transcriptKept: true }
    });
    expect(() => projectMobileVoiceSession(create(VoiceInputSessionSchema, {
      voiceInputId: "bad id",
      state: VoiceInputState.LISTENING,
      nextChunkSequence: 1n,
      createdAt: { seconds: 1n },
      updatedAt: { seconds: 1n }
    }))).toThrow(/invalid voice input session/i);
  });
});

describe("MobileVoiceInputRun", () => {
  it("replays the original PCM once after confirmed failure without opening a second microphone", async () => {
    const transport = fakeTransport();
    transport.getCapabilities = vi.fn(async () => ({
      ...capability, limits: { ...capability.limits, supportedMimeTypes: ["audio/pcm"], maximumAudioChunkBytes: 6400 }
    }));
    const replay = { id: "voice-two", retryOfVoiceInputId: "voice-one", createdAt: 2000, updatedAt: 2000 };
    const accepted = { nextChunkSequence: 2n, acceptedAudioBytes: 3840, acceptedAudioDurationMs: 120 };
    transport.start = vi.fn(async (_request, _mime, _locale, options) =>
      voiceSession(options?.retryOfVoiceInputId ? replay : {}));
    transport.append = vi.fn(async id => voiceSession({ ...accepted, ...(id === replay.id ? replay : {}) }));
    transport.stop = vi.fn(async id => id === replay.id
      ? voiceSession({ ...accepted, ...replay, state: "done", outcome: "success",
        result: { text: "original words", source: "stable", salvaged: false } })
      : voiceSession({ ...accepted, state: "error", outcome: "failed", failedAudioRetryAvailable: true,
        failure: { code: "connectionInterrupted", transcriptKept: false } }));
    const capture = fakeCapture();
    const run = new MobileVoiceInputRun({ transport, capture, requestId: () => crypto.randomUUID(), onUpdate: vi.fn() });
    await run.start();
    const audio = new Uint8Array(3840).fill(1);
    capture.emit({ audio, durationMs: 120, voiced: true });
    await vi.waitFor(() => expect(transport.append).toHaveBeenCalledOnce());
    await run.stop();
    expect(run.canRetryAudio).toBe(true);
    await Promise.all([run.retryAudio(), run.retryAudio()]);
    expect(transport.start).toHaveBeenCalledTimes(2);
    expect(transport.start).toHaveBeenLastCalledWith(expect.any(String), "audio/pcm", undefined,
      { retryOfVoiceInputId: "voice-one" }, expect.any(AbortSignal));
    expect(transport.append).toHaveBeenLastCalledWith("voice-two", 1n, audio, 120, true, expect.any(AbortSignal));
    expect(capture.start).toHaveBeenCalledOnce();
    expect(run.currentState).toBe("done");
    expect(run.currentSession?.result?.text).toBe("original words");
    expect(run.canRetryAudio).toBe(false);
  });

  it("starts capture while the filter prepares, holds early PCM and releases it in order", async () => {
    let prepared!: (gate: AudioGate | undefined) => void;
    const preparing = new Promise<AudioGate | undefined>(resolve => { prepared = resolve; });
    const transport = fakeTransport(), capture = fakeCapture();
    transport.append.mockResolvedValue(voiceSession({ nextChunkSequence: 2n, acceptedAudioBytes: 1_024, acceptedAudioDurationMs: 32 }));
    const run = new MobileVoiceInputRun({ transport, capture, requestId: () => "request-cold-filter", createAudioGate: () => preparing });
    try {
      await run.start();
      expect(capture.start).toHaveBeenCalledOnce();
      const other = new Uint8Array(new Int16Array(512).fill(-1500).buffer);
      capture.emit({ audio: other, durationMs: 32, voiced: true });
      expect(transport.append).not.toHaveBeenCalled();
      prepared(new SpeakerGate({
        windowSec: 0.032, minVerifySec: 0.032, prerollSec: 0, enrolledEmbedding: new Float32Array([1, 0]),
        engine: { resetVad: async () => undefined, detectSpeech: async () => [true], embed: async () => new Float32Array([0, 1]) }
      }));
      await run.stop();
      expect(transport.append).toHaveBeenCalledExactlyOnceWith("voice-one", 1n, new Uint8Array(other.length), 32, false, expect.any(AbortSignal));
    } finally { await run.dispose(); }
  });

  it.each([false, true])("bounds pending speaker preparation and retires it on cancel (%s)", async cancelled => {
    vi.useFakeTimers();
    const transport = fakeTransport(), capture = fakeCapture(), unavailable = vi.fn();
    transport.append.mockResolvedValue(voiceSession({ nextChunkSequence: 2n, acceptedAudioBytes: 1_024, acceptedAudioDurationMs: 32 }));
    const begin = vi.fn(), abort = vi.fn();
    let prepared!: (gate: AudioGate) => void;
    const preparing = new Promise<AudioGate>(resolve => { prepared = resolve; });
    const run = new MobileVoiceInputRun({ transport, capture, requestId: () => "request-stalled-filter",
      createAudioGate: () => preparing, onAudioGateUnavailable: unavailable });
    try {
      await run.start();
      const pcm = new Uint8Array(new Int16Array(512).fill(1500).buffer);
      capture.emit({ audio: pcm, durationMs: 32, voiced: true });
      expect(transport.append).not.toHaveBeenCalled();
      if (cancelled) await run.cancel();
      await vi.advanceTimersByTimeAsync(SPEAKER_PREPARATION_TIMEOUT_MS - 1);
      expect(unavailable).not.toHaveBeenCalled();
      expect(transport.append).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      prepared({ begin, abort, push: vi.fn(), finish: async () => undefined });
      if (!cancelled) {
        await run.stop();
        expect(unavailable).toHaveBeenCalledOnce();
        expect(transport.append).toHaveBeenCalledExactlyOnceWith("voice-one", 1n, pcm, 32, true, expect.any(AbortSignal));
      } else {
        await vi.advanceTimersByTimeAsync(0);
        expect(unavailable).not.toHaveBeenCalled();
        expect(transport.append).not.toHaveBeenCalled();
        expect(transport.stop).not.toHaveBeenCalled();
      }
      expect(begin).not.toHaveBeenCalled();
      expect(abort).toHaveBeenCalledOnce();
    } finally { await run.dispose(); vi.useRealTimers(); }
  });

  it.each([true, false])("filters a second speaker before transport only with an active local gate (%s)", async (filter) => {
    const transport = fakeTransport();
    const capture = fakeCapture();
    const decisions: boolean[] = [];
    let acceptedAudioBytes = 0, acceptedAudioDurationMs = 0;
    transport.append.mockImplementation(async (_id: string, sequence: bigint, audio: Uint8Array, durationMs: number) => {
      acceptedAudioBytes += audio.length; acceptedAudioDurationMs += durationMs;
      return voiceSession({ nextChunkSequence: sequence + 1n, acceptedAudioBytes, acceptedAudioDurationMs });
    });
    const run = new MobileVoiceInputRun({ transport, capture, requestId: () => "request-speaker-filter",
      ...(filter ? { createAudioGate: async () => new SpeakerGate({
        windowSec: 0.032, minVerifySec: 0.032, prerollSec: 0,
        enrolledEmbedding: new Float32Array([1, 0]),
        engine: { resetVad: async () => undefined,
          detectSpeech: async samples => Array.from({ length: samples.length / 512 }, () => true),
          embed: async samples => samples[0]! > 0 ? new Float32Array([1, 0]) : new Float32Array([0, 1]) },
        onDecision: decision => decisions.push(decision.accepted)
      }) } : {})
    });
    const owner = new Uint8Array(new Int16Array(512).fill(1500).buffer);
    const other = new Uint8Array(new Int16Array(512).fill(-1500).buffer);
    await run.start();
    capture.emit({ audio: owner, durationMs: 32, voiced: true });
    capture.emit({ audio: other, durationMs: 32, voiced: true });
    await run.stop();
    expect(transport.append).toHaveBeenCalledTimes(2);
    expect(transport.append).toHaveBeenNthCalledWith(1, "voice-one", 1n, owner, 32, true, expect.any(AbortSignal));
    expect(transport.append).toHaveBeenNthCalledWith(2, "voice-one", 2n,
      filter ? new Uint8Array(other.length) : other, 32, !filter, expect.any(AbortSignal));
    expect(decisions).toEqual(filter ? [true, false] : []);
    expect(transport.stop).toHaveBeenCalledWith("voice-one", 3n, expect.any(AbortSignal));
    await run.dispose();
  });

  it("freezes recognition context for the run and refuses an explicit request without joint capability", async () => {
    const context = { contextData: [{ text: " First\r\nsecond " }] };
    const transport = fakeTransport();
    const run = new MobileVoiceInputRun({ transport, capture: fakeCapture(), requestId: () => "request-context", recognitionContext: context });
    context.contextData[0]!.text = "late edit";
    await run.start();
    expect(transport.start).toHaveBeenCalledWith("request-context", "audio/pcm", undefined, undefined, expect.any(AbortSignal),
      { contextData: [{ text: "First\nsecond" }] });
    expect(Object.isFrozen(transport.start.mock.calls[0]?.[5]?.contextData[0])).toBe(true);
    await run.cancel();
    const unavailable = fakeTransport(); unavailable.getCapabilities.mockResolvedValue({ ...capability, supportsRecognitionContext: false });
    const capture = fakeCapture();
    const rejected = new MobileVoiceInputRun({ transport: unavailable, capture, requestId: () => "request-context", recognitionContext: context });
    await expect(rejected.start()).rejects.toMatchObject({ code: "unsupported" });
    expect(unavailable.start).not.toHaveBeenCalled(); expect(capture.ensurePermission).not.toHaveBeenCalled();
    await rejected.dispose();
  });
  it("sends the selected BCP47 locale when the voice capability accepts one", async () => {
    const transport = fakeTransport();
    const run = new MobileVoiceInputRun({
      transport,
      capture: fakeCapture(),
      requestId: () => "request-locale",
      locale: "zh-TW"
    });

    await run.start();
    expect(transport.start).toHaveBeenCalledWith(
      "request-locale",
      "audio/pcm",
      "zh-TW",
      undefined,
      expect.any(AbortSignal)
    );
    await run.cancel();
  });

  it("sends bounded refinement context only when the exact capability supports it", async () => {
    const refinement = { instructions: "Keep commands verbatim." };
    const supported = fakeTransport();
    const supportedRun = new MobileVoiceInputRun({
      transport: supported,
      capture: fakeCapture(),
      requestId: () => "request-refinement",
      refinement
    });
    await supportedRun.start();
    expect(supported.start).toHaveBeenCalledWith(
      "request-refinement", "audio/pcm", undefined, refinement, expect.any(AbortSignal)
    );
    await supportedRun.cancel();

    const unsupported = fakeTransport();
    unsupported.getCapabilities.mockResolvedValue({ ...capability, supportsRefinement: false });
    const unsupportedRun = new MobileVoiceInputRun({
      transport: unsupported,
      capture: fakeCapture(),
      requestId: () => "request-no-refinement",
      refinement
    });
    await unsupportedRun.start();
    expect(unsupported.start).toHaveBeenCalledWith(
      "request-no-refinement", "audio/pcm", undefined, undefined, expect.any(AbortSignal)
    );
    await unsupportedRun.cancel();
  });

  it("keeps startup-stop race safe and fences stop behind the exact next sequence", async () => {
    let resolveStart!: (session: MobileVoiceSession) => void;
    const pendingStart = new Promise<MobileVoiceSession>((resolve) => { resolveStart = resolve; });
    const transport = fakeTransport();
    transport.start = vi.fn(async () => pendingStart);
    transport.stop = vi.fn(async (_id, sequence) => voiceSession({
      state: "done",
      outcome: "success",
      nextChunkSequence: sequence,
      result: { text: "short", source: "stable", salvaged: false }
    }));
    const capture = fakeCapture();
    const captureStopped = vi.fn();
    const states: string[] = [];
    const run = new MobileVoiceInputRun({
      transport,
      capture,
      requestId: () => "request-one",
      onCaptureStopped: captureStopped,
      onUpdate: (update) => states.push(update.state)
    });
    const starting = run.start();
    await vi.waitFor(() => expect(transport.start).toHaveBeenCalledOnce());
    await run.stop();
    resolveStart(voiceSession());
    await starting;
    expect(transport.stop).toHaveBeenCalledWith("voice-one", 1n, expect.any(AbortSignal));
    expect(capture.stop).toHaveBeenCalledOnce();
    expect(capture.release).toHaveBeenCalled();
    expect(captureStopped).toHaveBeenCalledOnce();
    expect(capture.stop.mock.invocationCallOrder[0]).toBeLessThan(captureStopped.mock.invocationCallOrder[0]!);
    expect(captureStopped.mock.invocationCallOrder[0]).toBeLessThan(transport.stop.mock.invocationCallOrder[0]!);
    expect(states).toContain("submitting");
    expect(states.at(-1)).toBe("done");
  });

  it("closes a late capture handle before a startup handshake can settle after release", async () => {
    let resolveStart!: (session: MobileVoiceSession) => void;
    let resolveCapture!: (stop: () => Promise<void>) => void;
    const transport = fakeTransport();
    transport.start = vi.fn(() => new Promise<MobileVoiceSession>((resolve) => { resolveStart = resolve; }));
    const capture = fakeCapture();
    capture.start = vi.fn(() => new Promise<() => Promise<void>>((resolve) => { resolveCapture = resolve; }));
    const lateStop = vi.fn(async () => undefined);
    const run = new MobileVoiceInputRun({
      transport,
      capture,
      requestId: () => "request-early-release"
    });

    const starting = run.start();
    await vi.waitFor(() => expect(capture.start).toHaveBeenCalledOnce());
    await run.stop();
    resolveCapture(lateStop);
    await vi.waitFor(() => expect(lateStop).toHaveBeenCalledOnce());
    expect(transport.stop).not.toHaveBeenCalled();
    resolveStart(voiceSession());
    await starting;

    expect(lateStop.mock.invocationCallOrder[0]).toBeLessThan(transport.stop.mock.invocationCallOrder[0]!);
    expect(run.currentState).toBe("error");
  });

  it("streams PCM chunks in order, verifies acknowledgements, and projects the final text", async () => {
    const transport = fakeTransport();
    transport.append = vi.fn(async (_id, sequence, audio, durationMs) => voiceSession({
      nextChunkSequence: sequence + 1n,
      acceptedAudioBytes: audio.byteLength * Number(sequence),
      acceptedAudioDurationMs: durationMs * Number(sequence),
      draft: { text: `partial-${sequence}`, source: "partial" },
      updatedAt: 1_000 + Number(sequence)
    }));
    transport.stop = vi.fn(async (_id, sequence) => voiceSession({
      state: "done",
      outcome: "success",
      nextChunkSequence: sequence,
      acceptedAudioBytes: 8,
      acceptedAudioDurationMs: 40,
      result: { text: "final words", source: "stable", salvaged: false },
      updatedAt: 2_000
    }));
    const capture = fakeCapture();
    const updates: MobileVoiceSession[] = [];
    const run = new MobileVoiceInputRun({
      transport,
      capture,
      requestId: () => "request-two",
      onUpdate: (update) => { if (update.session) updates.push(update.session); }
    });
    await run.start();
    capture.emit({ audio: new Uint8Array([1, 0, 2, 0]), durationMs: 20, voiced: true });
    capture.emit({ audio: new Uint8Array([0, 0, 0, 0]), durationMs: 20, voiced: false });
    await vi.waitFor(() => expect(transport.append).toHaveBeenCalledTimes(2));
    await run.stop();
    expect(transport.append).toHaveBeenNthCalledWith(
      1, "voice-one", 1n, new Uint8Array([1, 0, 2, 0]), 20, true, expect.any(AbortSignal)
    );
    expect(transport.append).toHaveBeenNthCalledWith(
      2, "voice-one", 2n, new Uint8Array([0, 0, 0, 0]), 20, false, expect.any(AbortSignal)
    );
    expect(transport.stop).toHaveBeenCalledWith("voice-one", 3n, expect.any(AbortSignal));
    expect(updates.at(-1)?.result?.text).toBe("final words");
    expect(updates.filter((session) => session.result?.text === "final words")).toHaveLength(1);
  });

  it("never starts the service after blocked permission and cancels the exact session on owner drift", async () => {
    const blockedTransport = fakeTransport();
    const blockedCapture = fakeCapture({ granted: false, canAskAgain: false });
    const blocked = new MobileVoiceInputRun({
      transport: blockedTransport,
      capture: blockedCapture,
      requestId: () => "request-blocked"
    });
    await expect(blocked.start()).rejects.toMatchObject({ code: "permissionBlocked" });
    expect(blockedTransport.start).not.toHaveBeenCalled();

    let current = true;
    const transport = fakeTransport(() => current);
    const capture = fakeCapture();
    const errors: MobileVoiceRunError[] = [];
    const run = new MobileVoiceInputRun({
      transport,
      capture,
      requestId: () => "request-owner",
      onUpdate: (update) => { if (update.error) errors.push(update.error); }
    });
    await run.start();
    current = false;
    capture.emit({ audio: new Uint8Array([1, 0]), durationMs: 1, voiced: true });
    await vi.waitFor(() => expect(transport.cancel).toHaveBeenCalledWith("voice-one"));
    expect(errors.at(-1)?.code).toBe("ownerChanged");
    expect(capture.stop).toHaveBeenCalledOnce();
  });

  it("does not classify a pending system permission sheet as active audio resources", async () => {
    let resolvePermission!: (value: { granted: boolean; canAskAgain: boolean }) => void;
    const capture = fakeCapture();
    capture.ensurePermission = vi.fn(() => new Promise<MobileVoicePermission>((resolve) => { resolvePermission = resolve; }));
    const run = new MobileVoiceInputRun({
      transport: fakeTransport(),
      capture,
      requestId: () => "request-permission-lifecycle"
    });

    const starting = run.start();
    await vi.waitFor(() => expect(capture.ensurePermission).toHaveBeenCalledOnce());
    expect(run.currentState).toBe("starting");
    expect(run.shouldCancelForBackground).toBe(false);
    resolvePermission({ granted: true, canAskAgain: true });
    await starting;
    expect(run.shouldCancelForBackground).toBe(true);
    await run.cancel();
    expect(run.shouldCancelForBackground).toBe(false);
  });

  it("waits for the exact owner to be re-proved after an Android permission-sheet resume", async () => {
    let current = true;
    let resolvePermission!: (value: MobileVoicePermission) => void;
    let resolveOwner!: (value: boolean) => void;
    const transport = fakeTransport(() => current);
    transport.waitUntilCurrent = vi.fn(() => new Promise<boolean>((resolve) => { resolveOwner = resolve; }));
    const capture = fakeCapture();
    capture.ensurePermission = vi.fn(() => new Promise<MobileVoicePermission>((resolve) => { resolvePermission = resolve; }));
    const run = new MobileVoiceInputRun({
      transport,
      capture,
      requestId: () => "request-permission-resume"
    });

    const starting = run.start();
    await vi.waitFor(() => expect(capture.ensurePermission).toHaveBeenCalledOnce());
    current = false;
    resolvePermission({ granted: true, canAskAgain: true });
    await vi.waitFor(() => expect(transport.waitUntilCurrent).toHaveBeenCalledWith(expect.any(AbortSignal)));
    expect(transport.start).not.toHaveBeenCalled();
    expect(run.shouldCancelForBackground).toBe(false);

    current = true;
    resolveOwner(true);
    await starting;
    expect(transport.start).toHaveBeenCalledOnce();
    expect(capture.start).toHaveBeenCalledOnce();
    expect(run.shouldCancelForBackground).toBe(true);
  });

  it("cancels a service session that arrives after startup was abandoned", async () => {
    let resolveStart!: (session: MobileVoiceSession) => void;
    const transport = fakeTransport();
    transport.start = vi.fn(() => new Promise<MobileVoiceSession>((resolve) => { resolveStart = resolve; }));
    const capture = fakeCapture();
    const run = new MobileVoiceInputRun({
      transport,
      capture,
      requestId: () => "request-cancel-start"
    });

    const starting = run.start();
    await vi.waitFor(() => expect(transport.start).toHaveBeenCalledOnce());
    await run.cancel();
    resolveStart(voiceSession());
    await starting;

    expect(transport.cancel).toHaveBeenCalledWith("voice-one");
    expect(capture.stop).toHaveBeenCalledOnce();
    expect(capture.release).toHaveBeenCalled();
    expect(run.currentState).toBe("cancelled");
  });

  it("fails closed on acknowledgement drift and a cumulative capture limit", async () => {
    const driftedTransport = fakeTransport();
    driftedTransport.append = vi.fn(async () => voiceSession({
      nextChunkSequence: 4n,
      acceptedAudioBytes: 2,
      acceptedAudioDurationMs: 1,
      updatedAt: 1_001
    }));
    const driftedCapture = fakeCapture();
    const driftedErrors: MobileVoiceRunError[] = [];
    const drifted = new MobileVoiceInputRun({
      transport: driftedTransport,
      capture: driftedCapture,
      requestId: () => "request-drift",
      onUpdate: (update) => { if (update.error) driftedErrors.push(update.error); }
    });
    await drifted.start();
    driftedCapture.emit({ audio: new Uint8Array([1, 0]), durationMs: 1, voiced: true });
    await vi.waitFor(() => expect(drifted.currentState).toBe("error"));
    expect(driftedErrors.at(-1)?.code).toBe("serviceUnavailable");
    expect(driftedTransport.cancel).toHaveBeenCalledWith("voice-one");

    const limitedTransport = fakeTransport();
    limitedTransport.getCapabilities = vi.fn(async () => ({
      ...capability,
      limits: { ...capability.limits, maximumAudioBytes: 2 }
    }));
    const limitedCapture = fakeCapture();
    const limitedErrors: MobileVoiceRunError[] = [];
    const limited = new MobileVoiceInputRun({
      transport: limitedTransport,
      capture: limitedCapture,
      requestId: () => "request-limit",
      onUpdate: (update) => { if (update.error) limitedErrors.push(update.error); }
    });
    await limited.start();
    limitedCapture.emit({ audio: new Uint8Array([1, 0]), durationMs: 1, voiced: true });
    limitedCapture.emit({ audio: new Uint8Array([2, 0]), durationMs: 1, voiced: true });
    await vi.waitFor(() => expect(limited.currentState).toBe("error"));
    expect(limitedErrors.at(-1)?.code).toBe("audioLimit");
    expect(limitedTransport.append).not.toHaveBeenCalled();
  });

  it("awaits append failure cleanup instead of stopping or finalizing a failed session", async () => {
    const transport = fakeTransport();
    transport.append = vi.fn(async () => { throw new Error("sensitive upstream detail"); });
    const capture = fakeCapture();
    const run = new MobileVoiceInputRun({
      transport,
      capture,
      requestId: () => "request-append-failure"
    });
    await run.start();
    capture.emit({ audio: new Uint8Array([1, 0]), durationMs: 1, voiced: true });

    await run.stop();

    expect(run.currentState).toBe("error");
    expect(transport.cancel).toHaveBeenCalledWith("voice-one");
    expect(transport.stop).not.toHaveBeenCalled();
  });

  it.each(["terminal transcript", "append failure"] as const)("keeps cancellation final while capture stops after a %s", async outcome => {
    const transport = fakeTransport(), capture = fakeCapture();
    if (outcome === "terminal transcript") {
      transport.append.mockResolvedValueOnce(voiceSession({ state: "done", outcome: "success",
        nextChunkSequence: 2n, acceptedAudioBytes: 2, acceptedAudioDurationMs: 1,
        result: { text: "cancelled transcript", source: "stable", salvaged: false }, updatedAt: 1_001 }));
    } else transport.append.mockRejectedValueOnce(new Error("Append failed"));
    let finish!: () => void;
    const stopping = new Promise<void>(resolve => { finish = resolve; });
    capture.stop.mockImplementationOnce(async () => { await stopping; return undefined; });
    const states: string[] = [], transcripts: string[] = [];
    const run = new MobileVoiceInputRun({ transport, capture, requestId: () => "request-pending-stop",
      onUpdate: update => {
        states.push(update.state);
        if (update.session?.result) transcripts.push(update.session.result.text);
      } });
    try {
      await run.start();
      capture.emit({ audio: Uint8Array.of(1, 0), durationMs: 1, voiced: true });
      await vi.waitFor(() => expect(capture.stop).toHaveBeenCalledOnce());
      const cancellation = run.cancel();
      await Promise.resolve();
      expect(capture.release).not.toHaveBeenCalled();
      finish(); await cancellation;
      expect(run.currentState).toBe("cancelled");
      expect(states.at(-1)).toBe("cancelled");
      expect(states).not.toContain("done");
      expect(states).not.toContain("error");
      expect(transcripts).toEqual([]);
      expect(capture.release).toHaveBeenCalledOnce();
      expect(transport.cancel).toHaveBeenCalledExactlyOnceWith("voice-one");
    } finally { finish(); await run.dispose(); }
  });

  it("does not send a second stop after an append returns a terminal session", async () => {
    const transport = fakeTransport();
    transport.append = vi.fn(async () => voiceSession({
      state: "done",
      outcome: "success",
      nextChunkSequence: 2n,
      acceptedAudioBytes: 2,
      acceptedAudioDurationMs: 1,
      result: { text: "terminal", source: "stable", salvaged: false },
      updatedAt: 1_001
    }));
    const capture = fakeCapture();
    const run = new MobileVoiceInputRun({
      transport,
      capture,
      requestId: () => "request-terminal-append"
    });
    await run.start();
    capture.emit({ audio: new Uint8Array([1, 0]), durationMs: 1, voiced: true });

    const terminal = await run.stop();

    expect(terminal?.result?.text).toBe("terminal");
    expect(run.currentState).toBe("done");
    expect(transport.stop).not.toHaveBeenCalled();
  });

  it("ignores regressed poll snapshots and reports empty speech distinctly", async () => {
    const timers: Array<() => void> = [];
    const transport = fakeTransport();
    transport.get = vi.fn(async () => voiceSession({
      state: "done",
      outcome: "noSpeech",
      updatedAt: 999
    }));
    const capture = fakeCapture();
    const run = new MobileVoiceInputRun({
      transport,
      capture,
      requestId: () => "request-stale-poll",
      setTimer: (callback) => {
        timers.push(callback);
        return timers.length as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer: () => undefined
    });
    await run.start();
    timers.shift()?.();
    await vi.waitFor(() => expect(transport.get).toHaveBeenCalledOnce());
    expect(run.currentState).toBe("listening");
    expect(timers).toHaveLength(1);
    await run.cancel();

    const noSpeechTransport = fakeTransport();
    const errors: MobileVoiceRunError[] = [];
    const noSpeech = new MobileVoiceInputRun({
      transport: noSpeechTransport,
      capture: fakeCapture(),
      requestId: () => "request-no-speech",
      onUpdate: (update) => { if (update.error) errors.push(update.error); }
    });
    await noSpeech.start();
    await noSpeech.stop();
    expect(noSpeech.currentState).toBe("error");
    expect(errors.at(-1)?.code).toBe("noSpeech");
  });
});

describe("voice insertion ownership", () => {
  it("moves an intact insertion for edits before it and retires on overlap", () => {
    const insertion = { start: 6, end: 11, text: "voice" };
    expect(reconcileMobileVoiceInsertion("hello voice", "say hello voice", insertion)).toEqual({
      insertion: { start: 10, end: 15, text: "voice" },
      overlapped: false
    });
    expect(reconcileMobileVoiceInsertion("hello voice", "hello edited", insertion)).toEqual({ overlapped: true });
  });

  it("exposes held unemitted PCM chunks via SpeakerGate.pendingAudioChunks() in capture order", async () => {
    let releaseVad!: (flags: boolean[]) => void;
    const gate = new SpeakerGate({
      enrolledEmbedding: new Float32Array([1, 0, 0, 0]),
      engine: {
        resetVad: async () => undefined,
        detectSpeech: () => new Promise<boolean[]>((resolve) => { releaseVad = resolve; }),
        embed: async () => new Float32Array([1, 0, 0, 0])
      }
    });
    const emitted: ArrayBuffer[] = [];
    gate.begin((chunk) => emitted.push(chunk));
    const first = new Int16Array(512).fill(1200);
    const second = new Int16Array(512).fill(2400);
    gate.push(first.buffer as ArrayBuffer, { durationMs: 32, voiced: true });
    gate.push(second.buffer as ArrayBuffer, { durationMs: 32, voiced: true });

    const pending = [...gate.pendingAudioChunks()];
    expect(pending).toHaveLength(2);
    expect(new Int16Array(pending[0]!.pcm)[0]).toBe(1200);
    expect(new Int16Array(pending[1]!.pcm)[0]).toBe(2400);
    expect(pending[0]!.trace).toEqual({ durationMs: 32, voiced: true });
    expect(emitted).toHaveLength(0);

    gate.abort();
    expect([...gate.pendingAudioChunks()]).toHaveLength(0);
    releaseVad?.([true, true]);
  });
});

function voiceSession(patch: Partial<MobileVoiceSession> = {}): MobileVoiceSession {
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

type FakeVoiceTransport = MobileVoiceTransport & {
  getCapabilities: ReturnType<typeof vi.fn>;
  adviseVoiceInputDictionaryEdit: ReturnType<typeof vi.fn>;
  start: ReturnType<typeof vi.fn>;
  append: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
  cancel: ReturnType<typeof vi.fn>;
  get: ReturnType<typeof vi.fn>;
};

function fakeTransport(isCurrent: () => boolean = () => true): FakeVoiceTransport {
  return {
    profileId: "profile-one",
    surfaceOwnerKey: "owner-one",
    isCurrent,
    getCapabilities: vi.fn(async () => capability),
    getVoiceInputDictionary: vi.fn(async () => { throw new Error("No dictionary read was requested by this capture fixture."); }),
    applyVoiceInputDictionaryLearning: vi.fn(async () => { throw new Error("No dictionary learning was requested by this capture fixture."); }),
    adviseVoiceInputDictionaryEdit: vi.fn(async () => ({ actions: [] })),
    start: vi.fn(async () => voiceSession()),
    append: vi.fn(),
    stop: vi.fn(async () => voiceSession({ state: "done", outcome: "noSpeech" })),
    cancel: vi.fn(async () => voiceSession({ state: "done", outcome: "cancelled" })),
    get: vi.fn(async () => voiceSession())
  } as unknown as FakeVoiceTransport;
}

function fakeCapture(permission: { granted: boolean; canAskAgain: boolean } = { granted: true, canAskAgain: true }) {
  let onChunk: ((chunk: MobileVoicePcmChunk) => void) | undefined;
  const stop = vi.fn(async () => undefined);
  const release = vi.fn(async () => undefined);
  const runtime: MobileVoiceCaptureRuntime & {
    readonly stop: typeof stop;
    readonly release: typeof release;
    emit(chunk: MobileVoicePcmChunk): void;
  } = {
    isAvailable: () => true,
    ensurePermission: vi.fn(async () => permission),
    start: vi.fn(async (next) => { onChunk = next; return stop; }),
    release,
    stop,
    emit: (chunk) => onChunk?.(chunk)
  };
  return runtime;
}
