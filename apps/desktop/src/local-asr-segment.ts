export const rate = 16_000;
const width = rate / 5;
const step = rate / 50;
const featureStep = rate / 100;
// SenseVoice stacks 10 ms features with a stride of six frames.
const decoderStep = featureStep * 6;
// Match the voiced RMS threshold used by the 16 kHz PCM capture path.
const voicedRms = 0.012;

function windowEnergy(samples: Float32Array, offset: number, length = width): number {
  let energy = 0;
  for (let i = offset; i < offset + length; i++) energy += samples[i]! ** 2;
  return energy;
}

// Search 200 ms energy windows in 20 ms steps. Prefer the latest equally
// quiet interval to avoid needlessly short segments in a continuous phrase.
export function quietSpeechCut(samples: Float32Array, begin: number, end: number): number {
  let best = Infinity, cut = end;
  for (let offset = begin; offset + width <= end; offset += step) {
    const energy = windowEnergy(samples, offset);
    if (energy <= best) { best = energy; cut = offset + width / 2; }
  }
  return cut;
}

function speechOnsetPadding(samples: Float32Array): number {
  const threshold = featureStep * voicedRms ** 2;
  for (let offset = 0; offset + featureStep <= samples.length; offset += featureStep) {
    if (windowEnergy(samples, offset, featureStep) >= threshold) {
      // Center the first voiced feature within a decoder frame so incidental
      // capture lead-in does not move speech across its boundary.
      return (decoderStep + decoderStep / 2 - offset % decoderStep) % decoderStep;
    }
  }
  return 0;
}

export function speechDecoderInput(samples: Float32Array, language: string): Float32Array {
  // Keep the entire recording and pad hard cuts. Stabilize the English
  // onset without shifting the native feature grid for other languages.
  const quiet = (offset: number) => samples.length >= width && windowEnergy(samples, offset) < width * voicedRms ** 2;
  const prefix = !quiet(0) ? width : language === "en" ? speechOnsetPadding(samples) : 0;
  const end = quiet(samples.length - width) ? samples.length : Math.ceil(samples.length / step) * step + width;
  const segment = new Float32Array(prefix + end);
  segment.set(samples, prefix);
  return segment;
}
