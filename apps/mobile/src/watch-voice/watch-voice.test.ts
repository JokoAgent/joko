import { describe, expect, it, vi } from "vitest";
import { create } from "@bufbuild/protobuf";
import {
  ControlDesktopVoiceConversationResponseSchema,
  DesktopVoiceConversationAction as Action,
} from "@joko/contracts";
import type { AudioGate } from "@joko/voice-speaker";

const speakerFilterMock = vi.hoisted(() => ({
  mobileSpeakerGate: vi.fn<
    (
      owner: string,
      onNotice: (notice: "filtered" | "unavailable") => void,
      signal: AbortSignal,
    ) => Promise<AudioGate | undefined>
  >(async () => undefined),
}));

vi.mock("../speaker-filter/mobile-speaker-filter", () => ({
  mobileSpeakerGate: speakerFilterMock.mobileSpeakerGate,
}));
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
  WATCH_FLAG_SPEECH_ACTIVE,
} from "./codec";
import { parseWatchCommand, sanitizeWatchPropertyList } from "./protocol";
import type { WatchVoiceNativeBinding, WatchVoiceStatus } from "./native";
import { MobilePartnerWatch, WatchRelayPartnerAudio } from "./watch-partner-bridge";
import {
  MobilePartnerVoice,
  type MobilePartnerVoiceTransport,
  type PartnerAudio,
  type VoicePartner,
} from "../mobile-partner-voice";

function fakePhoneAudio(): PartnerAudio {
  return {
    permission: vi.fn(async () => true),
    start: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    mute: vi.fn(async () => undefined),
    play: vi.fn(async () => "queued" as const),
    interrupt: vi.fn(async () => undefined),
    background: vi.fn(async () => undefined),
  };
}

function createFakeWatchNative() {
  const reachabilityListeners: Array<(status: WatchVoiceStatus) => void> = [];
  const commandListeners: Array<(payload: Record<string, unknown>) => void> = [];
  const audioListeners: Array<(payload: { base64Frame?: string }) => void> = [];
  const events: Record<string, unknown>[] = [];
  const contexts: Record<string, unknown>[] = [];
  const sentAudioFrames: string[] = [];
  let status: WatchVoiceStatus = {
    supported: true,
    paired: true,
    watchAppInstalled: true,
    reachable: true,
    activationState: "activated",
  };

  const binding: WatchVoiceNativeBinding = {
    activate: vi.fn(async () => status),
    getStatus: vi.fn(async () => status),
    sendEvent: vi.fn(async payload => { events.push(payload); return true; }),
    updateApplicationContext: vi.fn(async payload => { contexts.push(payload); return true; }),
    sendAudioFrame: vi.fn(async b64 => { sentAudioFrames.push(b64); return true; }),
    addListener: ((event: string, listener: (...args: never[]) => void) => {
      if (event === "reachability") reachabilityListeners.push(listener as never);
      if (event === "command") commandListeners.push(listener as never);
      if (event === "audioFrame") audioListeners.push(listener as never);
      return { remove: vi.fn() };
    }) as WatchVoiceNativeBinding["addListener"],
  };

  return {
    binding,
    events,
    contexts,
    sentAudioFrames,
    emitStatus(next: WatchVoiceStatus) {
      status = next;
      for (const listener of reachabilityListeners) listener(next);
    },
    emitCommand(payload: Record<string, unknown>) {
      for (const listener of commandListeners) listener(payload);
    },
    emitAudio(base64Frame: string) {
      for (const listener of audioListeners) listener({ base64Frame });
    },
  };
}

describe("Apple Watch binary codec, IMA-ADPCM, resampler and protocol", () => {
  it("encodes/decodes binary audio frames and rejects malformed packets", () => {
    const payload = new Uint8Array([10, 20, 30, 40, 50, 60]);
    const wire = encodeWatchAudioFrame({
      direction: WATCH_AUDIO_DIRECTION_UPLINK,
      codec: WATCH_AUDIO_CODEC_IMA_ADPCM,
      flags: WATCH_FLAG_SPEECH_ACTIVE,
      sampleRate: 16_000,
      seq: 7,
      generation: 2,
      timestampMs: 55_000,
      itemId: "turn-42",
      payload,
    });
    const roundTrip = decodeWatchAudioFrame(wire);
    expect(roundTrip).not.toBeNull();
    expect(roundTrip?.seq).toBe(7);
    expect(roundTrip?.generation).toBe(2);
    expect(roundTrip?.itemId).toBe("turn-42");
    expect(Array.from(roundTrip!.payload)).toEqual(Array.from(payload));

    const bad = wire.slice();
    bad[0] = 0x00;
    expect(decodeWatchAudioFrame(bad)).toBeNull();

    expect(() => encodeWatchAudioFrame({
      direction: WATCH_AUDIO_DIRECTION_DOWNLINK,
      codec: WATCH_AUDIO_CODEC_PCM16,
      flags: 0,
      sampleRate: 24_000,
      seq: 1,
      generation: 1,
      timestampMs: 0,
      itemId: "",
      payload: new Uint8Array([1, 2, 3]),
    })).toThrow(/2-byte aligned/i);
  });

  it("round-trips IMA-ADPCM, resamples 24kHz <-> 16kHz, and base64-encodes faithfully", () => {
    const samples = 320;
    const pcm = new Uint8Array(samples * 2);
    const view = new DataView(pcm.buffer);
    for (let i = 0; i < samples; i++) {
      view.setInt16(i * 2, Math.round(Math.sin((i * 2 * Math.PI * 440) / 16_000) * 12_000), true);
    }
    const adpcm = encodeImaAdpcm(pcm);
    expect(adpcm.length).toBe(4 + Math.ceil((samples - 1) / 2));
    const decoded = decodeImaAdpcm(adpcm);
    expect(decoded?.length).toBe(pcm.length);

    const up = resamplePcm16Linear(pcm, 16_000, 24_000);
    expect(up.length).toBe(480 * 2);
    const b64 = bytesToBase64(adpcm);
    expect(Array.from(base64ToBytes(b64)!)).toEqual(Array.from(adpcm));
  });

  it("validates Watch commands and strips null/NaN plist values", () => {
    expect(parseWatchCommand({ type: "start_call", startRequestId: "r-1", partnerId: "p-1", audioMode: "watch_audio" }))
      .toEqual({ type: "start_call", startRequestId: "r-1", partnerId: "p-1", audioMode: "watch_audio" });
    expect(parseWatchCommand({ type: "select_partner", partnerId: "   " })).toBeNull();
    expect(parseWatchCommand({ type: "unknown_action" })).toBeNull();

    expect(sanitizeWatchPropertyList({
      type: "call_state",
      ok: true,
      dropNull: null,
      dropNan: Number.NaN,
      nested: { keep: "hi", dropUndef: undefined },
    })).toEqual({
      type: "call_state",
      ok: true,
      nested: { keep: "hi" },
    });
  });
});

describe("MobilePartnerWatch lifecycle, cancel correlation, disconnect grace and revocation", () => {
  it("syncs roster, relays audio, respects cancel_start, ends on grace expiry, and clears on disconnect", async () => {
    vi.useFakeTimers();
    try {
      const watchNative = createFakeWatchNative();
      const voice = new MobilePartnerVoice(fakePhoneAudio());
      const partners: VoicePartner[] = [
        { id: "p-1", name: "Architect", sessionId: "s-1", generation: 1n },
        { id: "p-2", name: "Reviewer", sessionId: "s-2", generation: 1n },
      ];
      let readCount = 0;
      const uplinkChunks: Uint8Array[] = [];
      const interruptPositions: Array<{ itemId: string; contentIndex: number; sampleOffset: number } | undefined> = [];
      let currentPort: MobilePartnerVoiceTransport | undefined = {
        ownerKey: "owner-A",
        profileId: "profile-1",
        hostName: "Studio Mac",
        newId: () => "id-1",
        assertCurrent: () => undefined,
        list: async () => partners,
        control: async (_partner, request, signal) => {
          if (request.action === Action.SNAPSHOT) {
            return create(ControlDesktopVoiceConversationResponseSchema, {
              preference: {
                revision: 1n,
                realtime: {
                  backendId: "pi",
                  providerId: "openai",
                  modelId: "gpt-realtime",
                  protocol: "openai-realtime",
                  voice: "marin",
                },
              },
              call: { callId: "id-1", turns: [], handoffs: [] },
            });
          }
          if (request.action === Action.START) {
            return create(ControlDesktopVoiceConversationResponseSchema, {
              call: { callId: "id-1", turns: [], handoffs: [] },
            });
          }
          if (request.action === Action.REALTIME_INPUT) {
            uplinkChunks.push(request.microphonePcm);
            return create(ControlDesktopVoiceConversationResponseSchema, { audioSequence: request.audioSequence });
          }
          if (request.action === Action.INTERRUPT) {
            interruptPositions.push(
              request.realtimePlayback
                ? {
                    itemId: request.realtimePlayback.itemId,
                    contentIndex: request.realtimePlayback.contentIndex,
                    sampleOffset: request.realtimePlayback.sampleOffset,
                  }
                : undefined,
            );
            return create(ControlDesktopVoiceConversationResponseSchema, {});
          }
          if (request.action === Action.REALTIME_READ) {
            readCount += 1;
            if (readCount === 1) {
              return create(ControlDesktopVoiceConversationResponseSchema, {
                audioSequence: request.audioSequence,
                sampleRate: 24_000,
                pcm: new Uint8Array(48_000), // 1000ms at 24kHz
                realtimePlayback: {
                  itemId: "assistant-item-1",
                  contentIndex: 0,
                  sampleOffset: 0,
                },
              });
            }
            return await new Promise((_resolve, reject) => {
              signal?.addEventListener("abort", () => reject(new Error("aborted")));
            });
          }
          return create(ControlDesktopVoiceConversationResponseSchema, {});
        },
      };

      const saved = new Map<string, string>();
      const bridge = new MobilePartnerWatch(
        watchNative.binding,
        voice,
        () => currentPort,
        () => true,
        {
          read: async k => saved.get(k) ?? null,
          save: async (k, v) => { saved.set(k, v); },
        },
        500,
      );

      await bridge.mount();
      expect(watchNative.contexts.at(-1)).toMatchObject({
        type: "roster_sync",
        selectedPartnerId: "p-1",
        hostName: "Studio Mac",
        partners: [
          { id: "p-1", name: "Architect", hostName: "Studio Mac", hostOnline: true },
          { id: "p-2", name: "Reviewer", hostName: "Studio Mac", hostOnline: true },
        ],
      });

      // Cancelled startRequestId must be ignored if start_call arrives after cancel_start
      watchNative.emitCommand({ type: "cancel_start", startRequestId: "req-cancelled" });
      watchNative.emitCommand({ type: "start_call", startRequestId: "req-cancelled", partnerId: "p-1", audioMode: "watch_audio" });
      await vi.advanceTimersByTimeAsync(10);
      expect(voice.active).toBe(false);

      // Start Watch-owned call and verify callId + startRequestId + generation sync in call_state
      watchNative.emitCommand({ type: "start_call", startRequestId: "req-live", partnerId: "p-2", audioMode: "watch_audio" });
      await vi.advanceTimersByTimeAsync(20);
      expect(voice.active).toBe(true);
      expect(bridge.connected).toBe(true);
      expect(watchNative.sentAudioFrames.length).toBeGreaterThanOrEqual(1);
      const firstDownlink = decodeWatchAudioFrame(base64ToBytes(watchNative.sentAudioFrames[0]!)!);
      expect(firstDownlink?.itemId).toBe("assistant-item-1");
      expect(watchNative.events.filter(e => e.type === "call_state").at(-1)).toMatchObject({
        type: "call_state",
        callId: "id-1",
        startRequestId: "req-live",
        generation: 1,
        partnerId: "p-2",
      });

      // Uplink 16kHz IMA-ADPCM frame from Watch stays at 16,000 Hz (3200 bytes for 100ms, NOT upsampled to 4800 bytes!)
      const pcm16k = new Uint8Array(3200); // 100ms at 16kHz (>= 2560 flush threshold)
      const uplinkWire = encodeWatchAudioFrame({
        direction: WATCH_AUDIO_DIRECTION_UPLINK,
        codec: WATCH_AUDIO_CODEC_IMA_ADPCM,
        flags: WATCH_FLAG_SPEECH_ACTIVE,
        sampleRate: 16_000,
        seq: 1,
        generation: 1,
        timestampMs: 1000,
        itemId: "",
        payload: encodeImaAdpcm(pcm16k),
      });
      watchNative.emitAudio(bytesToBase64(uplinkWire));
      await vi.advanceTimersByTimeAsync(10);
      expect(uplinkChunks).toHaveLength(1);
      expect(uplinkChunks[0]?.byteLength).toBe(3200);

      // Commands with missing or wrong callId are rejected
      watchNative.emitCommand({ type: "toggle_mute" });
      watchNative.emitCommand({ type: "toggle_mute", callId: "wrong-call" });
      await vi.advanceTimersByTimeAsync(5);
      expect(voice.state.muted).toBe(false);

      // Matching callId toggle_mute and interrupt succeed and truncate at playedMs
      watchNative.emitCommand({ type: "toggle_mute", callId: "id-1" });
      await vi.advanceTimersByTimeAsync(5);
      expect(voice.state.muted).toBe(true);
      watchNative.emitCommand({ type: "toggle_mute", callId: "id-1" });
      await vi.advanceTimersByTimeAsync(5);
      expect(voice.state.muted).toBe(false);

      watchNative.emitCommand({
        type: "interrupt",
        callId: "id-1",
        playbackGeneration: 2,
        position: { itemId: "assistant-item-1", playedMs: 350 },
      });
      await vi.advanceTimersByTimeAsync(10);
      expect(interruptPositions).toEqual([
        {
          itemId: "assistant-item-1",
          contentIndex: 0,
          sampleOffset: 350 * 24,
        },
      ]);

      // Watch becomes unreachable -> after grace timer expires, Watch-owned call ends cleanly
      watchNative.emitStatus({
        supported: true,
        paired: true,
        watchAppInstalled: true,
        reachable: false,
        activationState: "activated",
      });
      expect(voice.active).toBe(true);
      await vi.advanceTimersByTimeAsync(600);
      expect(voice.active).toBe(false);
      expect(bridge.connected).toBe(false);

      // Reconnect and dispose while a live call is active pushes idle call_state
      watchNative.emitStatus({
        supported: true,
        paired: true,
        watchAppInstalled: true,
        reachable: true,
        activationState: "activated",
      });
      watchNative.emitCommand({ type: "start_call", startRequestId: "req-second", partnerId: "p-1", audioMode: "watch_audio" });
      await vi.advanceTimersByTimeAsync(20);
      expect(voice.active).toBe(true);
      bridge.dispose();
      expect(watchNative.events.filter(e => e.type === "call_state").at(-1)).toMatchObject({
        type: "call_state",
        phase: "idle",
      });

      // Revocation / disconnect clears Watch roster immediately when mounted
      const bridge2 = new MobilePartnerWatch(watchNative.binding, voice, () => currentPort, () => true, undefined, 500);
      await bridge2.mount();
      currentPort = undefined;
      await bridge2.refresh();
      expect(watchNative.contexts.at(-1)).toEqual({
        type: "roster_sync",
        selectedPartnerId: "",
        partners: [],
      });
      bridge2.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("skips partner list RPCs when no Apple Watch app is paired and refreshes once paired", async () => {
    const watchNative = createFakeWatchNative();
    const unpaired: WatchVoiceStatus = {
      supported: false,
      paired: false,
      watchAppInstalled: false,
      reachable: false,
      activationState: "notActivated",
    };
    vi.mocked(watchNative.binding.activate).mockResolvedValueOnce(unpaired);
    const list = vi.fn(async () => [{ id: "p-1", name: "Nova", sessionId: "s-1", generation: 1n }] as VoicePartner[]);
    const port: MobilePartnerVoiceTransport = {
      ownerKey: "owner-unpaired",
      profileId: "profile-1",
      newId: () => "id-1",
      assertCurrent: () => undefined,
      list,
      control: vi.fn(async () => create(ControlDesktopVoiceConversationResponseSchema, {})),
    };
    const voice = new MobilePartnerVoice(fakePhoneAudio());
    const bridge = new MobilePartnerWatch(watchNative.binding, voice, () => port, () => true);
    await bridge.mount();
    await bridge.refresh();
    expect(list).not.toHaveBeenCalled();
    expect(watchNative.contexts).toEqual([]);

    watchNative.emitStatus({
      supported: true,
      paired: true,
      watchAppInstalled: true,
      reachable: true,
      activationState: "activated",
    });
    await vi.waitFor(() => {
      expect(list).toHaveBeenCalledTimes(1);
      expect(watchNative.contexts.at(-1)).toMatchObject({
        type: "roster_sync",
        selectedPartnerId: "p-1",
      });
    });
    bridge.dispose();
  });

  it("keeps phone_audio handoff calls alive when Watch disconnects and blocks Watch call controls", async () => {
    vi.useFakeTimers();
    try {
      const watchNative = createFakeWatchNative();
      const phoneAudio = fakePhoneAudio();
      const voice = new MobilePartnerVoice(phoneAudio);
      const partners: VoicePartner[] = [{ id: "p-1", name: "Architect", sessionId: "s-1", generation: 1n }];
      const port: MobilePartnerVoiceTransport = {
        ownerKey: "owner-phone-handoff",
        profileId: "profile-1",
        hostName: "MacBook Pro",
        newId: () => "phone-call-1",
        assertCurrent: () => undefined,
        list: async () => partners,
        control: async (_partner, request, signal) => {
          if (request.action === Action.SNAPSHOT || request.action === Action.START) {
            return create(ControlDesktopVoiceConversationResponseSchema, {
              preference: {
                revision: 1n,
                realtime: {
                  backendId: "pi",
                  providerId: "openai",
                  modelId: "gpt-realtime",
                  protocol: "openai-realtime",
                  voice: "marin",
                },
              },
              call: { callId: "phone-call-1", turns: [], handoffs: [] },
            });
          }
          if (request.action === Action.REALTIME_READ) {
            return await new Promise((_resolve, reject) => {
              signal?.addEventListener("abort", () => reject(new Error("aborted")));
            });
          }
          return create(ControlDesktopVoiceConversationResponseSchema, {});
        },
      };

      const bridge = new MobilePartnerWatch(watchNative.binding, voice, () => port, () => true, undefined, 500);
      await bridge.mount();

      watchNative.emitCommand({
        type: "start_call",
        startRequestId: "req-phone",
        partnerId: "p-1",
        audioMode: "phone_audio",
      });
      await vi.advanceTimersByTimeAsync(20);
      expect(voice.active).toBe(true);
      expect(phoneAudio.start).toHaveBeenCalledTimes(1);
      expect(bridge.connected).toBe(false);

      // Watch commands cannot mute, interrupt, or end a phone_audio call
      watchNative.emitCommand({ type: "toggle_mute", callId: "phone-call-1" });
      watchNative.emitCommand({ type: "interrupt", callId: "phone-call-1" });
      watchNative.emitCommand({ type: "end_call", callId: "phone-call-1" });
      await vi.advanceTimersByTimeAsync(10);
      expect(voice.active).toBe(true);
      expect(voice.state.muted).toBe(false);

      // Watch disconnects for >12s grace window -> phone_audio call stays active!
      watchNative.emitStatus({
        supported: true,
        paired: true,
        watchAppInstalled: true,
        reachable: false,
        activationState: "activated",
      });
      await vi.advanceTimersByTimeAsync(15_000);
      expect(voice.active).toBe(true);

      await voice.end();
      bridge.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("passes 16 kHz Watch uplink through mobileSpeakerGate and estimates playedMs when Watch position is absent", async () => {
    let now = 1_000;
    const perfSpy = vi.spyOn(performance, "now").mockImplementation(() => now);
    const pushedBuffers: number[] = [];
    let emitFiltered: ((pcm: ArrayBuffer) => void) | undefined;
    speakerFilterMock.mobileSpeakerGate.mockResolvedValueOnce({
      begin(cb: (pcm: ArrayBuffer) => void) {
        emitFiltered = cb;
      },
      push(pcm: ArrayBuffer) {
        pushedBuffers.push(pcm.byteLength);
        emitFiltered?.(pcm);
      },
      abort: vi.fn(),
    } as unknown as AudioGate);
    try {
      const watchNative = createFakeWatchNative();
      const relay = new WatchRelayPartnerAudio(watchNative.binding);
      const received: Uint8Array[] = [];
      const abort = new AbortController();
      await relay.start("call-gate", true, bytes => received.push(bytes), () => undefined, "profile-gate", abort.signal);

      // Send 24kHz uplink frame -> resampled down to 16kHz (not 24kHz) and routed via speaker gate
      const pcm24k = new Uint8Array(4800); // 100ms at 24kHz -> 3200 bytes at 16kHz
      const uplink24k = encodeWatchAudioFrame({
        direction: WATCH_AUDIO_DIRECTION_UPLINK,
        codec: WATCH_AUDIO_CODEC_PCM16,
        flags: WATCH_FLAG_SPEECH_ACTIVE,
        sampleRate: 24_000,
        seq: 1,
        generation: 1,
        timestampMs: 100,
        itemId: "",
        payload: pcm24k,
      });
      relay.receiveUplinkFrame(bytesToBase64(uplink24k));
      expect(pushedBuffers).toEqual([3200]);
      expect(received).toHaveLength(1);
      expect(received[0]?.byteLength).toBe(3200);

      // Play 1000ms (48,000 bytes at 24kHz) for item "reply-7", advance 420ms, and interrupt without explicit Watch position
      await relay.play(new Uint8Array(48_000), { itemId: "reply-7", contentIndex: 1, sampleOffset: 2400 });
      now += 420;
      const truncated = await relay.interrupt();
      expect(truncated).toEqual({
        itemId: "reply-7",
        contentIndex: 1,
        sampleOffset: 2400 + 420 * 24,
        playedMs: 100 + 420,
      });
      await relay.stop("call-gate");
    } finally {
      speakerFilterMock.mobileSpeakerGate.mockReset().mockResolvedValue(undefined);
      perfSpy.mockRestore();
    }
  });
});
