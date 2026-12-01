import { describe, expect, it, vi } from "vitest";
import { VoiceInputController } from "./controller.js";
import { FallbackAsrProvider } from "./fallback-provider.js";
import type { AsrEvent, AsrProvider, AsrStartRequest } from "./types.js";

function createManualProvider() {
  const listeners = new Set<(event: AsrEvent) => void>();
  let flushed = false;
  const provider: AsrProvider = {
    start: async (_req: AsrStartRequest) => undefined,
    appendAudio: () => undefined,
    flushAudio: async () => { flushed = true; },
    stop: async () => undefined,
    onEvent: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }
  };
  return {
    provider,
    emit: (event: AsrEvent) => { for (const l of listeners) l(event); },
    wasFlushed: () => flushed
  };
}

describe("voice-input audit regressions", () => {
  it("waits for a newer stable event or preserves trailing partial text on multi-utterance stop", async () => {
    const manual = createManualProvider();
    const submitted: Array<{ text: string; source: string }> = [];
    const controller = new VoiceInputController({
      provider: manual.provider,
      stableWaitMs: 30,
      callbacks: {
        onSubmitted: (submission) => { submitted.push({ text: submission.text, source: submission.source }); return undefined; }
      }
    });
    await controller.start({ mimeType: "audio/pcm" });
    manual.emit({ type: "stable", text: "Hello" });
    manual.emit({ type: "partial", text: "Hello world" });

    await controller.stop();
    expect(submitted).toEqual([{ text: "Hello world", source: "partial" }]);
  });

  it("stops an in-flight connecting candidate provider when FallbackAsrProvider.stop() is called during start()", async () => {
    let releaseStart!: () => void;
    const stopSpy = vi.fn(async () => { releaseStart(); });
    const slowProvider: AsrProvider = {
      start: () => new Promise<void>((resolve) => { releaseStart = resolve; }),
      appendAudio: () => undefined,
      flushAudio: async () => undefined,
      stop: stopSpy,
      onEvent: () => () => undefined
    };
    const fallback = new FallbackAsrProvider([() => slowProvider]);
    const starting = fallback.start({ runId: "r1", mimeType: "audio/pcm" });
    await Promise.resolve();
    await fallback.stop();
    await expect(starting).rejects.toThrow();
    expect(stopSpy).toHaveBeenCalled();
  });
});
