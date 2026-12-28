import { expect, it } from "vitest";
import { regionScrollOffset, ScrollingRegion } from "./region-capture-scroll.js";

const width = 160, height = 90;

function frame(origin: number, seed = 0) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let row = 0; row < height; row++) {
    for (let column = 0; column < width; column++) {
      const index = (row * width + column) * 4, y = row + origin;
      data[index] = (y * (y + 47) + column * 33 + seed) % 251;
      data[index + 1] = (y * 19 + column * 13) % 253;
      data[index + 2] = (y * y * 17 + column * 3) % 255;
      data[index + 3] = 255;
    }
  }
  return { width, height, data };
}

it("joins only new rows in either scroll direction and ignores unchanged frames", () => {
  const original = frame(15), lower = frame(39), higher = frame(6);
  expect(regionScrollOffset(original, original)).toBe(0);
  expect(regionScrollOffset(original, lower)).toBe(24);
  expect(regionScrollOffset(original, higher)).toBe(-9);
  expect(regionScrollOffset(lower, original)).toBe(-24);
});

it("rejects unconnected or insufficiently overlapping content", () => {
  expect(regionScrollOffset(frame(0), frame(77))).toBeUndefined();
  expect(regionScrollOffset(frame(0), frame(13, 90))).toBeUndefined();
  expect(regionScrollOffset(frame(0), { ...frame(23), width: 181 })).toBeUndefined();
});

function pinned(origin: number) {
  const picture = frame(origin);
  const stationary = frame(211);
  for (let y = 0; y < height; y++) {
    const from = y * width * 4;
    if (y < 14 || y >= height - 12) picture.data.set(stationary.data.subarray(from, from + width * 4), from);
    else picture.data.set(stationary.data.subarray(0, 85 * 4), from);
  }
  return picture;
}

it("keeps stationary bars once and extends only unseen rows after reversing and revisiting", () => {
  const region = new ScrollingRegion(pinned(30));
  expect(region.add(pinned(54))).toEqual({ offset: 24, before: 0, after: 24 });
  expect(region.add(pinned(51))).toEqual({ offset: -3, before: 0, after: 0 });
  expect(region.add(pinned(55))).toEqual({ offset: 4, before: 0, after: 1 });
  expect(region.add(pinned(28))).toEqual({ offset: -27, before: 2, after: 0 });
  expect(region.add(pinned(15))).toEqual({ offset: -13, before: 13, after: 0 });
  expect(region.add(pinned(27))).toEqual({ offset: 12, before: 0, after: 0 });
  expect(region.height).toBe(130);
  const bytes = Buffer.concat(region.parts.map(part => Buffer.from(part.data)));
  const stride = width * 4;
  expect(bytes.byteLength).toBe(region.height * stride);
  const start = pinned(15), finish = pinned(55);
  expect(bytes.equals(Buffer.concat([Buffer.from(start.data.subarray(0, (height - 12) * stride)),
    Buffer.from(finish.data.subarray((height - 12 - 40) * stride))]))).toBe(true);
});

it("ignores a caret repaint, rejects periodic and disconnected frames and resumes at the last known position", () => {
  const origin = pinned(15), caret = pinned(15);
  caret.data.fill(255, 40 * width * 4, 42 * width * 4);
  const region = new ScrollingRegion(origin);
  expect(region.add(caret)).toEqual({ offset: 0, before: 0, after: 0 });
  expect(region.add(frame(60, 99))).toBeUndefined();
  expect(region.add(pinned(17))).toEqual({ offset: 2, before: 0, after: 2 });
  expect(region.height).toBe(92);
  const stripes = (phase: number) => {
    const image = frame(0);
    for (let row = 0; row < height; row++) image.data.fill((row + phase) % 8 * 30, row * width * 4, (row + 1) * width * 4);
    return image;
  };
  expect(regionScrollOffset(stripes(0), stripes(4))).toBeUndefined();
});

it("retains the last complete original-resolution strip at the long screenshot limit", () => {
  const region = new ScrollingRegion(frame(0));
  const end = 32_768 - height;
  for (let position = 56; position < end; position += 56) region.add(frame(position));
  region.add(frame(end));
  expect(region.height).toBe(32_768);
  expect(region.add(frame(end + 1))).toBe("limit");
  expect(region.parts.reduce((sum, strip) => sum + strip.height, 0)).toBe(32_768);
  expect(region.add(frame(end - 5))).toEqual({ offset: -5, before: 0, after: 0 });
});
