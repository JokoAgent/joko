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
    await audio.play(Uint8Array.of(1, 0), starting);
    await audio.play(Uint8Array.of(2, 0), resumed);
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
