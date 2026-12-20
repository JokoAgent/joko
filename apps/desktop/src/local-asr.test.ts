import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IpcMain, IpcMainInvokeEvent } from "electron";
import { VoiceInputTerminalOutcome } from "@joko/contracts";
import type { AsrEvent } from "@joko/voice-input";
import { afterEach, expect, it, vi } from "vitest";
import { LocalAsrModels } from "./local-asr-models.js";
import { LocalAsrProvider, joinSpeech } from "./local-asr-provider.js";
import { quietSpeechCut, speechDecoderInput } from "./local-asr-segment.js";
import { registerLocalAsr } from "./local-asr.js";

const temporary: string[] = [];
function delayedTranscript() {
  let resolve!: (value: string) => void;
  const promise = new Promise<string>(done => { resolve = done; });
  return { promise, resolve };
}
async function home() {
  const path = await mkdtemp(join(tmpdir(), "joko-asr-"));
  temporary.push(path);
  return path;
}
afterEach(async () => {
  vi.useRealTimers();
  for (const path of temporary.splice(0)) await rm(path, { force: true, recursive: true });
});
const assets = (["tokens", "model"] as const).map(role => ({ role, file: role, size: role.length,
  sha: createHash("sha256").update(role).digest("hex") }));

it("publishes only matching model assets, rechecks modified files and reuses an intact dictionary", async () => {
  const root = await home();
  let corrupt = true;
  const receive = vi.fn(async (url: string | Request | URL) =>
    new Response(String(url).endsWith("tokens") ? "tokens" : corrupt ? "wrong" : "model"));
  const models = new LocalAsrModels(root, true, receive, assets);
  const owner = new AbortController();
  const first = models.download(owner.signal);
  expect(models.download(owner.signal)).toBe(first);
  await first;
  expect(await models.status()).toMatchObject({ state: "failed", error: "checksum" });
  expect(await readdir(root)).toEqual(["tokens"]);
  corrupt = false;
  await models.download(owner.signal);
  expect(await models.status()).toMatchObject({ state: "ready", received: 11, total: 11 });
  expect(receive).toHaveBeenCalledTimes(3);
  expect(await readFile((await models.paths())!.model, "utf8")).toBe("model");
  await writeFile(join(root, "model"), "wrong");
  expect(await models.paths()).toBeUndefined();
  expect((await models.status()).state).toBe("missing");
});

it("fences a different window's cancellation and removes a partial download when the owner leaves", async () => {
  const root = await home();
  const owner = new AbortController();
  const receive = vi.fn(async (_url: string | Request | URL, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => init!.signal!.addEventListener("abort", () => reject(new Error("cancelled")))));
  const models = new LocalAsrModels(root, true, receive, assets);
  const task = models.download(owner.signal);
  await vi.waitFor(() => expect(receive).toHaveBeenCalledOnce());
  await models.cancel(new AbortController().signal);
  expect((await models.status()).state).toBe("downloading");
  owner.abort();
  await task;
  expect(await readdir(root)).toEqual([]);
  expect((await models.status()).state).toBe("missing");
});

it("keeps every PCM sample between complete quiet windows even for a fractional final frame", () => {
  for (const length of [1, 319, 320, 321, 16_000 * 28]) {
    const pcm = new Float32Array(length).fill(0.25);
    pcm[length - 1] = -0.5;
    const segment = speechDecoderInput(pcm, "en");
    const start = 3_200, end = start + length;
    expect(segment.length).toBe(2 * start + Math.ceil(length / 320) * 320);
    expect(segment.subarray(0, start).every(sample => sample === 0)).toBe(true);
    expect(segment.subarray(start, end).every((sample, index) => sample === pcm[index])).toBe(true);
    expect(segment.subarray(end).every(sample => sample === 0)).toBe(true);
    segment.fill(0);
    expect(pcm.at(-1)).toBe(-0.5);
  }
});

it("keeps recorded quiet windows intact at an aligned onset and pads hard speech boundaries", () => {
  const width = 3_200;
  const lead = width + 160;
  const pcm = new Float32Array(lead + width + 1_731).fill(0.002);
  pcm.fill(0.2, lead, pcm.length - width);
  const complete = speechDecoderInput(pcm, "en");
  expect(complete).toEqual(pcm);
  const cutAtStart = pcm.subarray(lead);
  const prefix = speechDecoderInput(cutAtStart, "en");
  expect(prefix.subarray(0, width).every(sample => sample === 0)).toBe(true);
  expect(prefix.subarray(width)).toEqual(cutAtStart);
  const cutAtEnd = pcm.subarray(0, pcm.length - width);
  const suffix = speechDecoderInput(cutAtEnd, "en");
  expect(suffix.subarray(0, cutAtEnd.length)).toEqual(cutAtEnd);
  expect(suffix.length % 320).toBe(0);
  expect(suffix.length - cutAtEnd.length).toBeGreaterThanOrEqual(width);
  expect(suffix.subarray(cutAtEnd.length).every(sample => sample === 0)).toBe(true);
});

it("keeps English onset stable across different quiet lead-ins and preserves the other locale grids", () => {
  const onset = 3_360;
  for (const lead of [3_200, onset]) {
    const pcm = new Float32Array(lead + 4_800).fill(0.002);
    pcm.fill(0.2, lead, lead + 1_600);
    const result = speechDecoderInput(pcm, "en");
    const prefix = onset - lead;
    expect(result.length).toBe(onset + 4_800);
    expect(result.subarray(0, prefix).every(sample => sample === 0)).toBe(true);
    expect(result.subarray(prefix)).toEqual(pcm);
    expect(result.findIndex(sample => sample > 0.012)).toBe(onset);
    for (const language of ["", "zh", "ja", "ko", "yue"]) expect(speechDecoderInput(pcm, language)).toEqual(pcm);
  }
  const silence = new Float32Array(8_000).fill(0.002);
  expect(speechDecoderInput(silence, "en")).toEqual(silence);
});

it("cuts on the quiet interval and preserves the exact tail while a partial decode is pending", async () => {
  vi.useFakeTimers();
  const samples = new Float32Array(12 * 16_000).fill(0.5);
  samples.fill(0, 7 * 16_000, 7.2 * 16_000);
  expect(quietSpeechCut(samples, 6 * 16_000, samples.length)).toBe(7.1 * 16_000);
  const pending = delayedTranscript();
  const decode = vi.fn(async (_audio: Float32Array) => "后半段").mockReturnValueOnce(pending.promise);
  const decoder = { ready: async () => {}, decode, close: vi.fn(async () => {}) };
  const provider = new LocalAsrProvider(() => decoder);
  const events: AsrEvent[] = [];
  provider.onEvent(event => events.push(event));
  await provider.start({ runId: "test", mimeType: "audio/pcm" });
  provider.appendAudio({ data: Int16Array.from(samples, sample => sample * 32768).buffer, durationMs: 12000, voiced: true });
  await vi.advanceTimersByTimeAsync(700);
  provider.appendAudio({ data: new Int16Array(3200).fill(-16384).buffer, durationMs: 200, voiced: true });
  const flush = provider.flushAudio();
  pending.resolve("前半段");
  await flush;
  expect(decode.mock.calls.map(([pcm]) => pcm.length)).toEqual([113600, 81600]);
  expect(decode.mock.calls[1]![0].at(-1)).toBe(-0.5);
  expect(events).toEqual([{ type: "connected" }, { type: "stable", text: "前半段后半段" }]);
  expect(joinSpeech("word", "next")).toBe("word next");
  expect(joinSpeech("word", ", next")).toBe("word, next");
  await provider.stop();
  expect(decoder.close).toHaveBeenCalledOnce();
});

it("keeps all uncommitted audio after a failed preview, ignores duplicate drafts and flushes once", async () => {
  vi.useFakeTimers();
  const decode = vi.fn(async (_samples: Float32Array) => "final result")
    .mockResolvedValueOnce("draft").mockResolvedValueOnce("draft").mockResolvedValueOnce("")
    .mockRejectedValueOnce(new Error("temporary decode failure"));
  const provider = new LocalAsrProvider(() => ({ ready: async () => {}, decode, close: async () => {} }));
  const events: AsrEvent[] = [];
  provider.onEvent(event => events.push(event));
  await provider.start({ runId: "test", mimeType: "audio/pcm" });
  for (const [seconds, level] of [[1, 2000], [1, 1000], [1, -1000], [9, -2000]] as const) {
    provider.appendAudio({ data: new Int16Array(seconds * 16_000).fill(level).buffer, durationMs: seconds * 1000, voiced: true });
    await vi.advanceTimersByTimeAsync(700);
  }
  await vi.advanceTimersByTimeAsync(1400);
  expect(decode).toHaveBeenCalledTimes(4);
  expect(events).toEqual([{ type: "connected" }, { type: "partial", text: "draft" }]);
  await provider.flushAudio();
  const final = decode.mock.calls[4]![0];
  expect(final.length).toBe(12 * 16_000);
  expect([final[0], final[16_000], final[32_000], final.at(-1)]).toEqual([2000, 1000, -1000, -2000].map(value => value / 32768));
  expect(events.at(-1)).toEqual({ type: "stable", text: "final result" });
  await provider.stop();
});

it("reports a failed final decode even after an unsuccessful preview", async () => {
  vi.useFakeTimers();
  const decode = vi.fn(async () => { throw new Error("offline decode failed"); });
  const provider = new LocalAsrProvider(() => ({ ready: async () => {}, decode, close: async () => {} }));
  const events: AsrEvent[] = [];
  provider.onEvent(event => events.push(event));
  await provider.start({ runId: "test", mimeType: "audio/pcm" });
  provider.appendAudio({ data: new Int16Array(6400).fill(1000).buffer, durationMs: 400, voiced: true });
  await vi.advanceTimersByTimeAsync(700);
  await expect(provider.flushAudio()).rejects.toThrow("offline decode failed");
  expect(decode).toHaveBeenCalledTimes(2);
  expect(events).toEqual([{ type: "connected" }]);
  await provider.stop();
});

it("still fails immediately if the decoder exits during a preview", async () => {
  vi.useFakeTimers();
  const decoder = { closed: false, ready: async () => {}, close: async () => {},
    decode: async () => { decoder.closed = true; throw new Error("worker exited"); } };
  const provider = new LocalAsrProvider(() => decoder);
  const events: AsrEvent[] = [];
  provider.onEvent(event => events.push(event));
  await provider.start({ runId: "test", mimeType: "audio/pcm" });
  provider.appendAudio({ data: new Int16Array(6400).fill(1000).buffer, durationMs: 400, voiced: true });
  await vi.advanceTimersByTimeAsync(700);
  expect(events).toEqual([{ type: "connected" }, { type: "error", category: "unknown", recoverable: false }]);
  await provider.stop();
});

it("previews only fresh speech and retires a late result on cancellation", async () => {
  vi.useFakeTimers();
  const pending = delayedTranscript();
  const decode = vi.fn(async () => "preview").mockResolvedValueOnce("preview").mockReturnValueOnce(pending.promise);
  const provider = new LocalAsrProvider(() => ({ ready: async () => {}, close: async () => {}, decode }));
  const events: AsrEvent[] = [];
  provider.onEvent(event => events.push(event));
  await provider.start({ runId: "original", mimeType: "audio/pcm" });
  const chunk = { data: new Int16Array(6400).fill(1000).buffer, durationMs: 400, voiced: true };
  provider.appendAudio(chunk);
  await vi.advanceTimersByTimeAsync(1400);
  expect(decode).toHaveBeenCalledOnce();
  provider.appendAudio(chunk);
  await vi.advanceTimersByTimeAsync(700);
  await provider.stop();
  pending.resolve("late");
  await vi.advanceTimersByTimeAsync(700);
  expect(events).toEqual([{ type: "connected" }, { type: "partial", text: "preview" }]);
});

it("keeps local IPC on the trusted main frame, paired profile and original document generation", async () => {
  let handle!: Parameters<IpcMain["handle"]>[1];
  const sender = Object.assign(new EventEmitter(), { mainFrame: {}, isFocused: () => true });
  const source = () => ({ sender, senderFrame: sender.mainFrame }) as unknown as IpcMainInvokeEvent;
  const call = (action: string, ...args: unknown[]) => handle(source(), action, ...args);
  const decode = vi.fn(async () => "offline words");
  const stop = vi.fn(async () => {});
  const close = registerLocalAsr({ handle: (_channel, listener) => { handle = listener; } }, {
    directory: await home(),
    assertSource(event) { if (event.sender !== source().sender) throw new Error("Untrusted sender."); },
    hasProfile: async id => id === "original",
    watchProfileChanges: () => () => {},
    models: { paths: async () => ({ model: "model", tokens: "tokens" }), status: vi.fn(), download: vi.fn(), cancel: vi.fn() },
    decoder: () => ({ ready: async () => {}, decode, close: stop })
  });
  try {
    await expect(handle({ ...source(), senderFrame: {} } as IpcMainInvokeEvent, "status")).rejects.toThrow();
    await expect(call("start", "other", "x", undefined, undefined)).rejects.toThrow();
    await expect(call("start", "original", "x", undefined, undefined, "path")).rejects.toThrow();
    const first = await call("start", "original", "first", "zh-CN", undefined);
    const id = first.voiceInputId;
    await expect(call("append", "original", id, 1n, new Uint8Array(31), 10, true)).rejects.toThrow();
    await expect(call("append", "original", id, 1n, new Uint8Array(6400).fill(1), 200, true))
      .resolves.toMatchObject({ acceptedAudioBytes: 6400n, nextChunkSequence: 2n });
    await expect(call("read", "other", id)).rejects.toThrow();
    await call("stop", "original", id, 2n);
    await vi.waitFor(async () => expect(await call("read", "original", id)).toMatchObject({
      outcome: VoiceInputTerminalOutcome.SUCCESS, result: { text: "offline words" }
    }));
    await call("start", "original", "second", undefined, undefined);
    sender.emit("did-start-navigation", {}, "", false, true);
    sender.mainFrame = {};
    await expect(call("read", "original", id)).rejects.toThrow();
    await vi.waitFor(() => expect(stop).toHaveBeenCalledTimes(2));
  } finally { await close(); }
});

it("retires the original local decoder, pending opens and results when that pairing changes in the same window", async () => {
  let handle!: Parameters<IpcMain["handle"]>[1];
  const sender = Object.assign(new EventEmitter(), { mainFrame: {}, isFocused: () => true });
  const source = { sender, senderFrame: sender.mainFrame } as unknown as IpcMainInvokeEvent;
  const call = (action: string, ...args: unknown[]) => handle(source, action, "original", ...args);
  const changes = new EventEmitter(), stop = vi.fn(async () => {});
  const gate = delayedTranscript();
  const hasProfile = vi.fn(async () => true);
  const close = registerLocalAsr({ handle: (_channel, listener) => { handle = listener; } }, {
    directory: await home(), assertSource: () => {}, hasProfile,
    watchProfileChanges(listener: (profile: string) => void) {
      changes.on("changed", listener);
      return () => { changes.off("changed", listener); };
    },
    models: { paths: async () => ({ model: "model", tokens: "tokens" }), status: vi.fn(), download: vi.fn(), cancel: vi.fn() },
    decoder: () => ({ ready: async () => {}, decode: async () => "original private text", close: stop })
  });
  try {
    const first = await call("start", "first", "en", undefined);
    changes.emit("changed", "different");
    await call("append", first.voiceInputId, 1n, new Uint8Array(6400).fill(1), 200, true);
    await call("stop", first.voiceInputId, 2n);
    await vi.waitFor(async () => expect(await call("read", first.voiceInputId)).toMatchObject({
      outcome: VoiceInputTerminalOutcome.SUCCESS, result: { text: "original private text" }
    }));
    const active = await call("start", "second", "en", undefined);
    changes.emit("changed", "original");
    await expect(call("read", first.voiceInputId)).rejects.toThrow();
    await expect(call("append", active.voiceInputId, 1n, new Uint8Array(6400).fill(2), 200, true)).rejects.toThrow();
    await vi.waitFor(() => expect(stop).toHaveBeenCalledTimes(2));
    hasProfile.mockImplementationOnce(async () => (await gate.promise) === "allowed");
    const late = call("start", "late", "en", undefined);
    changes.emit("changed", "original");
    gate.resolve("allowed");
    await expect(late).rejects.toThrow();
    const next = await call("start", "first", "en", undefined);
    expect(next.voiceInputId).not.toBe(first.voiceInputId);
    await expect(call("read", first.voiceInputId)).rejects.toThrow();
    await call("cancel", next.voiceInputId);
  } finally { gate.resolve("retired"); await close(); }
  expect(changes.listenerCount("changed")).toBe(0);
});
