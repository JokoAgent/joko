import { beforeEach, expect, it, vi } from "vitest";

import { createPartnerAudio } from "./mobile-partner-audio";

const native = vi.hoisted(() => ({ binding: vi.fn() }));
vi.mock("expo-modules-core", () => ({ requireOptionalNativeModule: native.binding }));
vi.mock("react-native", () => ({ AppState: { currentState: "active" } }));
vi.mock("./mobile-carplay-native", () => ({ mobileCarPlay: () => undefined }));
vi.mock("./mobile-realtime-audio", () => ({
  claimPartnerMicrophone: () => () => undefined,
  ensureMobileMicrophonePermission: async () => ({ granted: true })
}));

beforeEach(() => native.binding.mockReset());

it.each([true, false])("preserves the original playback position with positioned native audio %s", async positioned => {
  const starting = { itemId: "turn", contentIndex: 2, sampleOffset: 480 };
  const resumed = { ...starting, sampleOffset: 14_400 };
  const id = JSON.stringify([starting.itemId, starting.contentIndex]);
  const binding = {
    start: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    addListener: vi.fn(() => ({ remove: () => undefined })),
    enqueuePlayback: vi.fn(async () => true),
    enqueuePlaybackPositioned: positioned ? vi.fn(async () => true) : undefined,
    stopPlayback: vi.fn(async () => positioned
      ? { itemId: id, playedMs: 1, sampleOffset: 14_424 }
      : { itemId: id, playedMs: 1 })
  };
  native.binding.mockReturnValue(binding);
  const audio = createPartnerAudio();
  await audio.start("call", false, () => undefined, () => undefined);
  try {
    await expect(audio.play(Uint8Array.of(1, 0), starting)).resolves.toBe("queued");
    await expect(audio.play(Uint8Array.of(2, 0), resumed)).resolves.toBe("queued");
    if (positioned) {
      expect(binding.enqueuePlaybackPositioned).toHaveBeenLastCalledWith(id, "AgA=", 24_000, false, 14_400);
      expect(binding.enqueuePlayback).not.toHaveBeenCalled();
    } else {
      expect(binding.enqueuePlayback).toHaveBeenLastCalledWith(id, "AgA=", 24_000, false);
    }
    await expect(audio.interrupt()).resolves.toEqual({
      ...starting,
      sampleOffset: positioned ? 14_424 : 504
    });
  } finally { await audio.stop("call"); }
});

it("keeps the last audible position when native playback drops frames during recovery", async () => {
  const audible = { itemId: "audible", contentIndex: 2, sampleOffset: 480 };
  const id = JSON.stringify([audible.itemId, audible.contentIndex]);
  const enqueueRealtimePlayback = vi.fn<(_id: string, _pcm: string, _rate: number, _offset: number | null) => Promise<"queued" | "dropped" | "rejected">>();
  enqueueRealtimePlayback.mockResolvedValue("dropped").mockResolvedValueOnce("queued");
  const legacyEnqueue = vi.fn(async () => true);
  native.binding.mockReturnValue({
    start: async () => undefined, stop: async () => undefined,
    addListener: () => ({ remove: () => undefined }),
    enqueueRealtimePlayback, enqueuePlayback: legacyEnqueue,
    stopPlayback: async () => ({ itemId: id, playedMs: 1, sampleOffset: 504 })
  });
  const audio = createPartnerAudio();
  const pcm = Uint8Array.of(1, 0);
  await audio.start("call", false, () => undefined, () => undefined);
  try {
    await expect(audio.play(pcm, audible)).resolves.toBe("queued");
    expect(enqueueRealtimePlayback).toHaveBeenLastCalledWith(id, "AQA=", 24_000, 480);
    for (let frame = 0; frame < 33; frame += 1) {
      await expect(audio.play(pcm, { ...audible, itemId: "dropped-" + frame })).resolves.toBe("dropped");
    }
    await expect(audio.play(pcm)).resolves.toBe("dropped");
    expect(enqueueRealtimePlayback).toHaveBeenLastCalledWith("call", "AQA=", 24_000, null);
    expect(legacyEnqueue).not.toHaveBeenCalled();
    await expect(audio.interrupt()).resolves.toEqual({ ...audible, sampleOffset: 504 });
    enqueueRealtimePlayback.mockResolvedValueOnce("rejected");
    await expect(audio.play(pcm)).rejects.toThrow("Mobile playback could not keep up.");
  } finally { await audio.stop("call"); }
});
