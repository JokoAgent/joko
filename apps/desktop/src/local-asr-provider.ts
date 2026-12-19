import { Worker } from "node:worker_threads";
import { MAXIMUM_AUDIO_DURATION_MS, type AsrEvent, type AsrProvider, type AsrStartRequest, type AudioChunk } from "@joko/voice-input";
import type { LocalAsrPaths } from "./local-asr-models.js";

export interface LocalDecoder {
  readonly closed?: boolean;
  ready(): Promise<void>;
  decode(samples: Float32Array): Promise<string>;
  close(): Promise<void>;
}

const rate = 16_000;
const unavailable = () => new Error("Offline speech recognition unavailable.");

export class LocalSpeechWorker implements LocalDecoder {
  readonly #worker: Worker;
  #closed?: Promise<void>;
  get closed(): boolean { return this.#closed !== undefined; }
  #pending?: { accept: (result: unknown) => void; reject: () => void };
  constructor(paths: LocalAsrPaths, locale?: string) {
    this.#worker = new Worker(new URL("./local-asr-worker.js", import.meta.url), { workerData: { ...paths, locale } });
    this.#worker.on("error", () => { void this.close(); });
    this.#worker.on("exit", () => { void this.close(); });
    this.#worker.on("message", (result: unknown) => this.#pending?.accept(result));
  }
  async ready(): Promise<void> {
    if (await this.#request() !== null) throw unavailable();
  }
  async decode(samples: Float32Array): Promise<string> {
    const text = await this.#request(samples);
    if (typeof text !== "string") throw unavailable();
    return text;
  }
  #request(samples?: Float32Array): Promise<unknown> {
    if (this.#pending || this.#closed) return Promise.reject(unavailable());
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { void this.close(); }, 60_000);
      this.#pending = {
        accept: result => { clearTimeout(timer); this.#pending = undefined; resolve(result); },
        reject: () => { clearTimeout(timer); this.#pending = undefined; reject(unavailable()); }
      };
      if (samples) {
        try { this.#worker.postMessage(samples, [samples.buffer as ArrayBuffer]); }
        catch { void this.close(); }
      }
    });
  }
  close(): Promise<void> {
    this.#pending?.reject();
    return this.#closed ??= this.#worker.terminate().then(() => undefined);
  }
}

// Search 200 ms energy windows in 20 ms steps. Prefer the latest equally
// quiet interval to avoid needlessly short segments in a continuous phrase.
export function quietSpeechCut(samples: Float32Array, begin: number, end: number): number {
  const width = rate / 5;
  let best = Infinity, cut = end;
  for (let offset = begin; offset + width <= end; offset += rate / 50) {
    let energy = 0;
    for (let i = offset; i < offset + width; i++) energy += samples[i]! ** 2;
    if (energy <= best) { best = energy; cut = offset + width / 2; }
  }
  return cut;
}

export function joinSpeech(left: string, right: string): string {
  const a = left.trim(), b = right.trim();
  if (!a || !b) return a || b;
  const joined = /[\p{Script=Han}\p{Script=Katakana}\p{Script=Hiragana}\p{Script=Hangul}\u3000-\u303f\uff00-\uffef]/u;
  return a + (joined.test(a.slice(-1)) || joined.test(b[0]!) || /^\p{P}/u.test(b) ? "" : " ") + b;
}

/** One local worker per capture. Only the uncommitted PCM tail stays live.
 * Decodes are serialized so a late preview cannot overwrite the final result. */
export class LocalAsrProvider implements AsrProvider {
  readonly #listeners = new Set<(event: AsrEvent) => void>();
  #decoder?: LocalDecoder;
  #buffer = new Float32Array(rate * 12);
  #length = 0;
  #total = 0;
  #previewed = 0;
  #committed = "";
  #lastPartial = "";
  #preview?: Promise<void>;
  #timer?: ReturnType<typeof setInterval>;
  #closed = false;
  #flushing = false;
  constructor(private readonly createDecoder: (locale?: string) => LocalDecoder) {}

  onEvent(listener: (event: AsrEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
  #emit(event: AsrEvent): void {
    if (!this.#closed) for (const listener of this.#listeners) listener(event);
  }
  async start(request: AsrStartRequest): Promise<void> {
    if (this.#closed || this.#decoder || request.mimeType !== "audio/pcm") throw unavailable();
    this.#decoder = this.createDecoder(request.locale);
    await this.#decoder.ready();
    if (this.#closed) throw unavailable();
    this.#emit({ type: "connected" });
    this.#timer = setInterval(() => {
      if (this.#closed || this.#preview || this.#flushing || this.#length < rate * 0.4 || this.#total === this.#previewed) return;
      this.#previewed = this.#total;
      this.#preview = this.#step(false).catch(() => {
        // A failed preview did not consume PCM. Retry it only with fresh
        // audio or on flush. A retired worker cannot perform either decode.
        if (this.#decoder?.closed) this.#emit({ type: "error", category: "unknown", recoverable: false });
      }).finally(() => { this.#preview = undefined; });
    }, 700);
  }

  appendAudio(chunk: AudioChunk): void {
    const view = new DataView(chunk.data);
    const size = view.byteLength / 2;
    const maximum = rate * MAXIMUM_AUDIO_DURATION_MS / 1000;
    if (!Number.isInteger(size) || this.#closed || this.#flushing || !this.#decoder || this.#total + size > maximum) throw unavailable();
    if (this.#length + size > this.#buffer.length) {
      const next = new Float32Array(Math.min(maximum, Math.max(this.#length + size, this.#buffer.length * 2)));
      next.set(this.#buffer);
      this.#buffer.fill(0);
      this.#buffer = next;
    }
    for (let i = 0; i < size; i++) this.#buffer[this.#length++] = view.getInt16(i * 2, true) / 32768;
    this.#total += size;
  }

  async #step(final: boolean): Promise<void> {
    const length = this.#length;
    if (!length || this.#closed) return;
    const commit = final || length >= rate * 12;
    const limit = final ? rate * 28 : rate * 12;
    const cut = length > limit || (!final && length === limit)
      ? quietSpeechCut(this.#buffer, final ? rate * 18 : rate * 6, limit) : length;
    const text = await this.#decoder!.decode(this.#buffer.slice(0, cut));
    if (this.#closed) return;
    const draft = joinSpeech(this.#committed, text);
    if (commit) {
      this.#committed = draft;
      this.#buffer.copyWithin(0, cut, this.#length);
      this.#buffer.fill(0, this.#length - cut, this.#length);
      this.#length -= cut;
      this.#previewed = 0;
    }
    if (!final && !this.#flushing && draft && draft !== this.#lastPartial) {
      this.#lastPartial = draft;
      this.#emit({ type: "partial", text: draft });
    }
  }
  async flushAudio(): Promise<void> {
    if (this.#flushing || this.#closed) return;
    this.#flushing = true;
    clearInterval(this.#timer);
    await this.#preview;
    while (!this.#closed && this.#length > 0) await this.#step(true);
    this.#emit({ type: "stable", text: this.#committed });
  }
  async stop(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    clearInterval(this.#timer);
    this.#buffer.fill(0);
    this.#buffer = new Float32Array();
    this.#length = 0;
    this.#committed = "";
    this.#lastPartial = "";
    this.#listeners.clear();
    await this.#decoder?.close();
  }
}
