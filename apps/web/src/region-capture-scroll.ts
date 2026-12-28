import { REGION_IMAGE_MAX_PIXELS, REGION_SCROLL_MAX_EDGE } from "@joko/contracts";

export interface ScrollFrame {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8ClampedArray<ArrayBuffer>;
}

interface Alignment {
  readonly offset: number;
  readonly header: number;
  readonly footer: number;
}

const stationary = { offset: 0, header: 0, footer: 0 };

/** Ignore stationary sidebars. On gradients or lightly shaded lists try local
 * contrast too, so that the text can move independently of the background. */
function sample(frame: ScrollFrame, columns: number, detail: boolean): Uint8ClampedArray {
  const { width, height, data } = frame;
  const samples = new Uint8ClampedArray(height * columns * 3);
  for (let column = 0; column < columns; column++) {
    const x = Math.floor(width * (0.05 + 0.9 * column / (columns - 1)));
    for (let y = 0; y < height; y++) {
      const start = (y * width + x) * 4;
      const to = (y * columns + column) * 3;
      for (let c = 0; c < 3; c++) {
        const value = data[start + c]!;
        if (!detail) { samples[to + c] = value; continue; }
        let sum = 0;
        for (let dx = -4; dx <= 4; dx++) sum += data[(y * width + Math.max(0, Math.min(x + dx, width - 1))) * 4 + c]!;
        samples[to + c] = 128 + (value - sum / 9) / 2;
      }
    }
  }
  return samples;
}

function align(previous: ScrollFrame, next: ScrollFrame, detail: boolean): Alignment | undefined {
  const { height } = previous;
  const columns = Math.min(previous.width, 32);
  const a = sample(previous, columns, detail), b = sample(next, columns, detail);
  const stride = columns * 3;
  const channels: number[] = [];
  for (let x = 0; x < stride; x += 3) {
    let motion = 0;
    for (let i = x; i < a.length; i += stride) {
      motion += Math.abs(a[i]! - b[i]!) + Math.abs(a[i + 1]! - b[i + 1]!) + Math.abs(a[i + 2]! - b[i + 2]!);
    }
    if (motion > 9 * height) channels.push(x, x + 1, x + 2);
  }
  const sparse = channels.length < 9;
  if (sparse) {
    channels.length = 0;
    for (let i = 0; i < stride; i++) channels.push(i);
  }
  const error = (row: number, other: number) => {
    let difference = 0;
    for (const index of channels) difference += Math.abs(a[row * stride + index]! - b[other * stride + index]!);
    return difference / channels.length;
  };
  let top = height, end = 0, changes = 0;
  for (let y = 0; y < height; y++) {
    if (error(y, y) < 2) continue;
    top = Math.min(top, y);
    end = y + 1;
    changes++;
  }
  if (end - top <= Math.max(4, height * 0.1)) return stationary;
  if (sparse) return undefined;
  const header = Math.min(top, Math.floor(height / 3));
  const footer = Math.min(height - end, Math.floor(height / 3));
  const body = height - header - footer;
  const maxShift = body - Math.max(24, Math.floor(body * 0.2));
  let best = Infinity, offset = 0;
  const plausible = [];
  for (let shift = -maxShift; shift <= maxShift; shift++) {
    const overlap = body - Math.abs(shift), count = Math.min(48, overlap);
    const first = header + Math.max(0, -shift);
    let sum = 0;
    for (let i = 0; i < count; i++) {
      const y = first + Math.floor((i + 0.5) * overlap / count);
      sum += error(y + shift, y);
      if (sum > count * Math.min(4.5, best + Math.max(0.15, best / 2))) break;
    }
    const distance = sum / count;
    if (distance > 4.5) continue;
    plausible.push({ shift, distance });
    if (distance < best) { best = distance; offset = shift; }
  }
  if (!offset && (best <= 3 || changes <= height / 10)) return stationary;
  if (!offset || best > 3 || plausible.some(item =>
    Math.abs(item.shift - offset) > 2 && item.distance <= best + Math.max(0.15, best / 2))) return undefined;

  // Recheck the whole overlap before committing any rows, including lines
  // skipped by the fast search. Never join a substantially repainted page.
  let total = 0, outliers = 0;
  const overlap = body - Math.abs(offset);
  for (let n = 0; n < overlap; n++) {
    const y = header + n + Math.max(0, -offset);
    const distance = error(y + offset, y);
    total += distance;
    if (distance >= 10) outliers++;
  }
  return total <= overlap * 6 && outliers * 10 <= overlap ? { offset, header, footer } : undefined;
}

function match(previous: ScrollFrame, next: ScrollFrame): Alignment | undefined {
  const { width, height } = previous;
  if (width !== next.width || height !== next.height || width < 16 || height < 32
    || previous.data.byteLength !== width * height * 4 || next.data.byteLength !== width * height * 4) return undefined;
  const colour = align(previous, next, false);
  if (colour) return colour;
  const detail = align(previous, next, true);
  return detail?.offset ? detail : undefined;
}

export function regionScrollOffset(previous: ScrollFrame, next: ScrollFrame): number | undefined {
  return match(previous, next)?.offset;
}

export class ScrollingRegion {
  readonly parts: ScrollFrame[];
  private previous: ScrollFrame;
  private position = 0;
  private top = 0;
  private bottom = 0;

  constructor(initial: ScrollFrame) {
    this.previous = initial;
    this.parts = [initial];
  }

  get height() { return this.bottom - this.top + this.previous.height; }

  add(frame: ScrollFrame) {
    const alignment = match(this.previous, frame);
    if (!alignment) return undefined;
    const { offset, header, footer } = alignment;
    const next = this.position + offset;
    const before = Math.max(0, this.top - next), after = Math.max(0, next - this.bottom);
    const height = this.height + before + after;
    if (height > REGION_SCROLL_MAX_EDGE || height * frame.width > REGION_IMAGE_MAX_PIXELS) return "limit";
    if (offset) {
      this.position = next;
      this.previous = frame;
    }
    if (before || after) {
      // Keep exactly one fixed bar at each end, even when the previous edge
      // consists of several short strips. Revisiting a position adds nothing.
      const fixed = before ? header : footer;
      let remove = fixed;
      while (remove > 0) {
        const part = (before ? this.parts.shift() : this.parts.pop())!;
        if (part.height > remove) {
          if (before) this.parts.unshift(strip(part, remove, part.height));
          else this.parts.push(strip(part, 0, part.height - remove));
        }
        remove -= part.height;
      }
      if (before) this.parts.unshift(strip(frame, 0, before + fixed));
      else this.parts.push(strip(frame, frame.height - fixed - after, frame.height));
      this.top -= before;
      this.bottom += after;
    }
    return { offset, before, after };
  }
}

function strip(frame: ScrollFrame, first: number, end: number): ScrollFrame {
  const stride = frame.width * 4;
  return { width: frame.width, height: end - first, data: frame.data.slice(first * stride, end * stride) };
}
