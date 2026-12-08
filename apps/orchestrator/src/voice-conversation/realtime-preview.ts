import { RealtimeVoiceSession, type RealtimeDial } from "./realtime-session.js";
import type { RealtimeConnection } from "./models.js";
import type { SpeechSynthesisSession } from "./speech.js";

interface PreviewStream {
  readonly id: string;
  readonly session: RealtimeVoiceSession;
  readonly timer: ReturnType<typeof setTimeout>;
  sequence: bigint;
  first?: ArrayBuffer;
}

/** Playback-only uses the selected realtime endpoint and voice without opening a microphone or task tools. */
export class RealtimeVoicePreview implements Pick<SpeechSynthesisSession, "start" | "read" | "cancel" | "pcmSampleRate"> {
  readonly pcmSampleRate = 24_000;
  #stream?: PreviewStream;
  constructor(readonly binding: RealtimeConnection, readonly dial: RealtimeDial, readonly assertCurrent: () => void) {}
  async start(input: Parameters<SpeechSynthesisSession["start"]>[0]) {
    this.cancel(); this.assertCurrent();
    const session = new RealtimeVoiceSession(this.binding, input.voice, "Read the requested voice sample aloud.", this.assertCurrent, () => {}, this.dial);
    const stream: PreviewStream = { id: input.requestId, session, sequence: 0n, timer: setTimeout(() => session.close(), 60_000) };
    this.#stream = stream;
    try {
      await session.open("preview"); session.startPreview(input.text);
      stream.first = await this.#next(stream);
      if (!stream.first) throw new Error("realtime_preview_empty");
      return { sampleRate: 24_000 };
    } catch (error) { if (this.#stream === stream) this.cancel(); throw error; }
  }
  async read(id: string) {
    const stream = this.#stream;
    if (!stream || stream.id !== id) throw new Error("realtime_preview");
    try {
      stream.session.check();
      const pcm = stream.first ?? await this.#next(stream); stream.first = undefined;
      if (pcm) return { done: false, pcm };
      this.cancel(); return { done: true, pcm: new ArrayBuffer(0) };
    } catch (error) { if (this.#stream === stream) this.cancel(); throw error; }
  }
  async #next(stream: PreviewStream): Promise<ArrayBuffer | undefined> {
    for (;;) {
      stream.session.check();
      if (stream.session.previewComplete) return;
      const { pcm } = await stream.session.read(++stream.sequence);
      if (this.#stream !== stream) throw new Error("realtime_preview_cancelled");
      if (pcm.length) return Uint8Array.from(pcm).buffer;
    }
  }
  cancel(): void {
    if (this.#stream) { clearTimeout(this.#stream.timer); this.#stream.session.close(); this.#stream = undefined; }
  }
}
