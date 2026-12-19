import { createRequire } from "node:module";
import { availableParallelism } from "node:os";
import { parentPort, workerData } from "node:worker_threads";
import type { LocalAsrPaths } from "./local-asr-models.js";

interface Stream { acceptWaveform(value: { samples: Float32Array; sampleRate: number }): void }
interface OfflineRecognizer {
  createStream(): Stream;
  decode(stream: Stream): void;
  getResult(stream: Stream): { text?: string };
}
const port = parentPort;
if (!port) throw new Error("Offline speech needs a dedicated worker.");
const { model, tokens, locale } = workerData as LocalAsrPaths & { locale?: string };
const { OfflineRecognizer } = createRequire(import.meta.url)("sherpa-onnx-node") as {
  OfflineRecognizer: new (options: object) => OfflineRecognizer;
};
const language = locale?.trim().toLowerCase().split(/[-_]/u)[0] ?? "";
const recognizer = new OfflineRecognizer({
  featConfig: { sampleRate: 16_000, featureDim: 80 },
  modelConfig: {
    numThreads: Math.min(4, availableParallelism()), provider: "cpu", tokens, debug: 0,
    senseVoice: { model, language: ["zh", "en", "ja", "ko", "yue"].includes(language) ? language : "",
      useInverseTextNormalization: 1 }
  }
});
port.on("message", (samples: Float32Array) => {
  if (!(samples instanceof Float32Array) || samples.length > 16_000 * 28) throw new Error("Invalid speech segment.");
  // Decoding starts and ends at hard capture / quiet-cut boundaries. Give
  // the feature extractor eight 20 ms frames of silence on each side.
  // These frames are private to the decoder and never affect audio timing.
  const padding = 16_000 * 160 / 1000;
  const segment = new Float32Array(samples.length + padding * 2);
  try {
    segment.set(samples, padding);
    const stream = recognizer.createStream();
    stream.acceptWaveform({ samples: segment, sampleRate: 16_000 });
    recognizer.decode(stream);
    const text = recognizer.getResult(stream).text ?? "";
    port.postMessage(text.replace(/<\|[^|>]+\|>/gu, "").replace(/\s+/gu, " ").trim());
  } catch {
    // Fail this request without killing the recognizer. The owner retains
    // the original PCM until a successful commit or explicit retirement.
    port.postMessage({ failed: true });
  } finally { segment.fill(0); samples.fill(0); }
});
port.postMessage(null);
