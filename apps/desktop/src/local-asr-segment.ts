export const rate = 16_000;
const width = rate / 5;
const step = rate / 50;

// Search 200 ms energy windows in 20 ms steps. Prefer the latest equally
// quiet interval to avoid needlessly short segments in a continuous phrase.
export function quietSpeechCut(samples: Float32Array, begin: number, end: number): number {
  let best = Infinity, cut = end;
  for (let offset = begin; offset + width <= end; offset += step) {
    let energy = 0;
    for (let i = offset; i < offset + width; i++) energy += samples[i]! ** 2;
    if (energy <= best) { best = energy; cut = offset + width / 2; }
  }
  return cut;
}

export function speechDecoderInput(samples: Float32Array): Float32Array {
  // Use one complete quiet window at both hard boundaries. The last IPC
  // chunk may end partway through a frame. Complete it with decoder-only
  // silence so the final word gets the same context as an interior cut.
  const aligned = Math.ceil(samples.length / step) * step;
  const segment = new Float32Array(width + aligned + width);
  segment.set(samples, width);
  return segment;
}
