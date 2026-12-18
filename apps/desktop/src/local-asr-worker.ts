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
const language = locale?.toLowerCase().split("-")[0] ?? "";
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
  try {
    const stream = recognizer.createStream();
    stream.acceptWaveform({ samples, sampleRate: 16_000 });
    recognizer.decode(stream);
    const text = recognizer.getResult(stream).text ?? "";
    port.postMessage(text.replace(/<\|[^|>]+\|>/gu, "").replace(/\s+/gu, " ").trim());
  } finally { samples.fill(0); }
});
port.postMessage(null);
