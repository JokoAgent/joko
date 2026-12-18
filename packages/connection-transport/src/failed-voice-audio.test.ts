import { afterEach, expect, it, vi } from "vitest";
import { FailedVoiceAudio } from "./failed-voice-audio.js";

afterEach(() => { vi.useRealTimers(); });

const receipt = {
  id: "original", state: "error", outcome: "failed", failedAudioRetryAvailable: true,
  failure: { transcriptKept: false }, createdAt: 1, nextChunkSequence: 2n,
  acceptedAudioBytes: 3840, acceptedAudioDurationMs: 120
};
const opened = {
  id: "retry", retryOfVoiceInputId: "original", state: "listening", createdAt: 2,
  acceptedAudioBytes: 0, acceptedAudioDurationMs: 0, nextChunkSequence: 1n
};
function route() {
  const abort = new AbortController();
  let latest = opened;
  return {
    abort, signal: abort.signal, progress: vi.fn(), cancel: vi.fn(async () => undefined),
    open: vi.fn(async () => opened),
    append: vi.fn(async (_id: string, sequence: bigint, audio: Uint8Array, duration: number, _voiced: boolean) => {
      latest = { ...latest, nextChunkSequence: sequence + 1n,
        acceptedAudioBytes: latest.acceptedAudioBytes + audio.length,
        acceptedAudioDurationMs: latest.acceptedAudioDurationMs + duration };
      return latest;
    }),
    stop: vi.fn(async () => ({ ...latest, state: "submitting" }))
  };
}
function recording(audio = new Uint8Array(3840).fill(1)) {
  const data = new FailedVoiceAudio();
  data.append(audio);
  return data;
}

it("keeps a private copy for one explicit replay and checks the final short block", async () => {
  const source = new Uint8Array(6400 + 32);
  source[0] = 128;
  const data = recording(source.subarray(0, 1000));
  data.append(source.subarray(1000));
  source.fill(0);
  expect(data.retain(receipt, vi.fn())).toBe(true);
  const api = route();
  const first = data.replay(api);
  await expect(data.replay(api)).rejects.toThrow();
  await expect(first).resolves.toMatchObject({ nextChunkSequence: 3n, acceptedAudioDurationMs: 201 });
  expect(api.open).toHaveBeenCalledWith("original");
  expect(api.append.mock.calls.map(([id, seq, audio, ms, voiced]) =>
    [id, seq, audio.length, audio[0], ms, voiced])).toEqual([
    ["retry", 1n, 6400, 128, 200, true], ["retry", 2n, 32, 0, 1, false]
  ]);
  expect(api.stop).toHaveBeenCalledWith("retry", 3n);
  expect(data.available).toBe(false);
  expect(data.retain(receipt, vi.fn())).toBe(false);
});

it("discards silence, partial samples, short clips, salvaged text and unconfirmed failures", () => {
  for (const pcm of [new Uint8Array(3840), new Uint8Array(3838).fill(1), new Uint8Array(3841).fill(1)]) {
    expect(recording(pcm).retain(receipt, vi.fn())).toBe(false);
  }
  for (const change of [{ failure: { transcriptKept: true } }, { result: {} }, { outcome: "noSpeech" },
    { outcome: "cancelled" }, { failedAudioRetryAvailable: false }]) {
    expect(recording().retain({ ...receipt, ...change }, vi.fn())).toBe(false);
  }
});

it("retains the audible tail within five minutes and expires after ten minutes", () => {
  vi.useFakeTimers();
  const expired = vi.fn();
  const pcm = new Uint8Array(9_600_000 + 6400);
  pcm[0] = 128;
  expect(recording(pcm).retain(receipt, expired)).toBe(false);
  const data = recording(new Uint8Array(new Int16Array(1920).fill(32).buffer));
  expect(data.retain(receipt, expired)).toBe(true);
  vi.advanceTimersByTime(599_999);
  expect(data.available).toBe(true);
  vi.advanceTimersByTime(1);
  expect(data.available).toBe(false);
  expect(expired).toHaveBeenCalledOnce();
});

it.each([{ id: "original" }, { retryOfVoiceInputId: "other" }, { nextChunkSequence: 2n }])(
  "never sends audio on an unrelated or previously used route %o", async change => {
    const data = recording(), api = route();
    data.retain(receipt, vi.fn());
    api.open.mockResolvedValue({ ...opened, ...change });
    await expect(data.replay(api)).rejects.toThrow();
    expect(api.append).not.toHaveBeenCalled();
    if ("nextChunkSequence" in change) expect(api.cancel).toHaveBeenCalledWith("retry");
    else expect(api.cancel).not.toHaveBeenCalled();
  });

it.each([{ acceptedAudioBytes: 32 }, { acceptedAudioDurationMs: 200 }, { nextChunkSequence: 1n },
  { createdAt: 3 }, { id: "other" }, { retryOfVoiceInputId: "other" }])(
  "rejects a mismatched receipt before stop %o", async change => {
    const data = recording(), api = route();
    data.retain(receipt, vi.fn());
    api.append.mockResolvedValue({ ...opened, acceptedAudioBytes: 3840, acceptedAudioDurationMs: 120,
      nextChunkSequence: 2n, ...change });
    await expect(data.replay(api)).rejects.toThrow();
    expect(api.stop).not.toHaveBeenCalled();
    expect(data.available).toBe(false);
  });

it("cancels a late open without admitting the first block after disposal", async () => {
  const data = recording(), api = route();
  data.retain(receipt, vi.fn());
  const opening = data.replay(api);
  api.abort.abort();
  await expect(opening).rejects.toThrow();
  expect(api.cancel).toHaveBeenCalledExactlyOnceWith("retry");
  expect(api.append).not.toHaveBeenCalled();
});
