import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalAsrModels } from "../dist/local-asr-models.js";
import { LocalAsrProvider, LocalSpeechWorker } from "../dist/local-asr-provider.js";

// The public English test utterance from the very same SenseVoice export.
// No live microphone, local user model cache or provider credentials.
const input = "https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/2365baeacb507f821a0c8120fcee3d484dba7a07/test_wavs/en.wav";
const root = await mkdtemp(join(tmpdir(), "joko-offline-speech-"));
try {
  const signal = AbortSignal.timeout(600_000);
  const response = await fetch(input, { signal, credentials: "omit" });
  assert.equal(response.status, 200);
  const wav = Buffer.from(await response.arrayBuffer());
  assert.equal(createHash("sha256").update(wav).digest("hex"), "eb1eb008904465b74c304aad8342e8c7d3c6e61ffe9f66adcaca9cf0f76a93f4");
  assert.equal(wav.readUInt16LE(20), 1);
  assert.equal(wav.readUInt16LE(22), 1);
  assert.equal(wav.readUInt32LE(24), 16_000);
  assert.equal(wav.readUInt16LE(34), 16);
  assert.equal(wav.toString("ascii", 36, 40), "data");
  const models = new LocalAsrModels(root, true);
  await models.download(signal);
  const status = await models.status();
  assert.equal(status.state, "ready", JSON.stringify(status));
  assert.equal(status.received, 239_549_735);
  const offline = new LocalAsrModels(root, true, async () => { throw new Error("Unexpected network access after installation."); });
  const paths = await offline.paths();
  assert.ok(paths);
  const provider = new LocalAsrProvider(locale => new LocalSpeechWorker(paths, locale));
  const events = [];
  provider.onEvent(event => events.push(event));
  try {
    await provider.start({ runId: "original", mimeType: "audio/pcm", locale: "en-US" });
    for (let offset = 44; offset < wav.length; offset += 6400) {
      const pcm = Uint8Array.from(wav.subarray(offset, offset + 6400));
      provider.appendAudio({ data: pcm.buffer, durationMs: Math.round(pcm.length / 32), voiced: true });
    }
    await provider.flushAudio();
    assert.deepEqual(events.map(event => event.type), ["connected", "stable"]);
    const text = events[1].text.toLowerCase().replace(/[^a-z0-9 ]/gu, "").replace(/\s+/gu, " ").trim();
    assert.match(text, /\bcalled for the boy\b.*\bpresented him with (?:50|fifty) pieces of gold\b/u);
    console.info("Verified SenseVoice-Small int8 and tokens, original 16 kHz utterance and single offline final result.");
  } finally { await provider.stop(); }
} finally { await rm(root, { force: true, recursive: true }); }
