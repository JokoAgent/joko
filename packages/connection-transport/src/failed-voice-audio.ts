// Only post-filter, mono 16 kHz PCM enters this client-side buffer.
const BYTES_PER_MS = 32;
const MAX_BYTES = BYTES_PER_MS * 300_000;
const MIN_BYTES = BYTES_PER_MS * 120;
const BLOCK = BYTES_PER_MS * 200;
const TTL = 10 * 60_000;

interface Receipt {
  readonly id: string;
  readonly outcome?: string;
  readonly state: string;
  readonly failure?: { readonly transcriptKept: boolean };
  readonly result?: unknown;
  readonly nextChunkSequence: bigint;
  readonly acceptedAudioBytes: number;
  readonly acceptedAudioDurationMs: number;
  readonly createdAt: number;
  readonly failedAudioRetryAvailable?: boolean;
  readonly retryOfVoiceInputId?: string;
}

interface Replay<Session extends Receipt> {
  readonly signal: AbortSignal;
  readonly open: (id: string) => Promise<Session>;
  readonly append: (id: string, sequence: bigint, audio: Uint8Array, durationMs: number, voiced: boolean) => Promise<Session>;
  readonly stop: (id: string, sequence: bigint) => Promise<Session>;
  readonly cancel: (id: string) => Promise<unknown>;
  readonly progress: (session: Session) => void;
}

function audible(bytes: Uint8Array): boolean {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let energy = 0;
  for (let i = 0; i < bytes.length; i += 2) {
    const sample = view.getInt16(i, true);
    if (Math.abs(sample) >= 128) return true;
    energy += sample * sample;
  }
  return bytes.length > 0 && energy >= 32 * 32 * bytes.length / 2;
}

/** One recording, one explicit retry. No serialization or cross-window lookup. */
export class FailedVoiceAudio {
  #blocks: Uint8Array[] = [];
  #bytes = 0;
  #expiresAt = 0;
  #timer?: ReturnType<typeof setTimeout>;
  #id?: string;
  #closed = false;

  append(audio: Uint8Array): void {
    if (this.#closed || this.#id || audio.length === 0) return;
    if (audio.length % 2 !== 0) { this.clear(); return; }
    let offset = 0;
    while (offset < audio.length) {
      const position = this.#bytes % BLOCK;
      if (position === 0) {
        if (this.#bytes === MAX_BYTES) {
          this.#blocks.shift()!.fill(0);
          this.#bytes -= BLOCK;
        }
        this.#blocks.push(new Uint8Array(BLOCK));
      }
      const size = Math.min(BLOCK - position, audio.length - offset);
      this.#blocks[this.#blocks.length - 1]!.set(audio.subarray(offset, offset + size), position);
      this.#bytes += size;
      offset += size;
    }
  }

  retain(receipt: Receipt | undefined, expired: () => void): boolean {
    if (this.#closed) return false;
    if (this.#id) return this.available && this.#id === receipt?.id;
    if (!receipt?.failedAudioRetryAvailable || !receipt.id || receipt.outcome !== "failed" || receipt.result !== undefined
      || receipt.failure?.transcriptKept !== false || this.#bytes < MIN_BYTES
      || !this.#blocks.some((block, index) => audible(block.subarray(0, this.#bytes - index * BLOCK)))) {
      this.clear();
      return false;
    }
    this.#id = receipt.id;
    this.#expiresAt = Date.now() + TTL;
    this.#timer = setTimeout(() => { this.clear(); expired(); }, TTL);
    return true;
  }

  get available(): boolean {
    return !!this.#id && Date.now() < this.#expiresAt;
  }

  async replay<Session extends Receipt>(options: Replay<Session>): Promise<Session> {
    if (!this.available || options.signal.aborted) throw new Error("Audio retry unavailable.");
    const original = this.#id!;
    this.#id = undefined;
    this.#closed = true;
    let id: string | undefined;
    let createdAt: number;
    let sequence = 1n, bytes = 0, duration = 0;
    let published = false;
    const verify = (session: Session) => {
      if (options.signal.aborted || Date.now() >= this.#expiresAt || !id || session.id !== id
        || session.retryOfVoiceInputId !== original || session.id === original || session.createdAt !== createdAt) {
        throw new Error("Audio retry ownership changed.");
      }
      if (session.acceptedAudioBytes !== bytes || session.acceptedAudioDurationMs !== duration
        || session.nextChunkSequence !== sequence) throw new Error("Invalid audio receipt.");
    };
    const discard = () => this.clear();
    options.signal.addEventListener("abort", discard, { once: true });
    try {
      let session = await options.open(original);
      if (session.retryOfVoiceInputId === original && session.id !== original) id = session.id;
      createdAt = session.createdAt;
      verify(session);
      if (!id || session.state !== "listening" || session.outcome) throw new Error("Invalid audio retry.");
      options.progress(session);
      published = true;
      for (const block of this.#blocks) {
        verify(session);
        const audio = block.slice(0, Math.min(this.#bytes, BLOCK));
        this.#bytes -= audio.byteLength;
        block.fill(0);
        const durationMs = Math.max(1, Math.round(audio.length / BYTES_PER_MS));
        bytes += audio.byteLength;
        duration += durationMs;
        session = await options.append(id, sequence++, audio, durationMs, audible(audio));
        verify(session);
        if (session.outcome && session.outcome !== "success") return session;
        if (session.state !== "listening" || session.outcome) throw new Error("Premature audio result.");
        options.progress(session);
      }
      verify(session);
      const final = await options.stop(id, sequence);
      verify(final);
      if (!final.outcome && final.state === "listening") throw new Error("Missing audio stop receipt.");
      return final;
    } catch (error) {
      // Once published, the capture owns cancellation (including background
      // and transport failure). Only an unobserved open needs disposal here.
      if (id && !published) await options.cancel(id).catch(() => undefined);
      throw error;
    } finally {
      options.signal.removeEventListener("abort", discard);
      this.clear();
    }
  }

  clear(): void {
    clearTimeout(this.#timer);
    this.#id = undefined;
    this.#closed = true;
    this.#expiresAt = 0;
    for (const block of this.#blocks) block.fill(0);
    this.#blocks = [];
    this.#bytes = 0;
  }
}
