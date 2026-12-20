import { createRequire } from "node:module";
import { expect, it } from "vitest";
import { observeWallpaperFrame } from "../../../scripts/ci/native-wallpaper-observation.mjs";

const sharp = createRequire(new URL("../../orchestrator/package.json", import.meta.url))("sharp");

async function observe({ width = 1080, margin = 0.04, fraction = 1, left = 25, right = 25, middle = 0 } = {}, level = 12) {
  const height = 300;
  const data = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const side = x < width / 2;
      const inset = Math.min(x, width - x - 1);
      const canvas = inset < width * margin && y < height * fraction;
      const chroma = canvas ? side ? left : right : inset < width * 0.04 ? 0 : middle;
      const i = (y * width + x) * 3;
      data[i] = data[i + 2] = side ? 245 : 245 - chroma;
      data[i + 1] = side ? 245 - chroma : 245;
    }
  }
  const png = await sharp(data, { raw: { width, height, channels: 3 } }).png().toBuffer();
  return observeWallpaperFrame(png, level, false, []);
}

it.each([1080, 1206])("reads both exposed wallpaper margins around a full-height reading surface at width %i", async width => {
  expect(await observe({ width, middle: 8 })).toMatchObject({ chroma: [25, 25], wallpaperVisible: true, passed: true });
});

it("rejects a missing side, an isolated patch, a thin edge and an incorrect level even with colored content", async () => {
  for (const options of [{ left: 0 }, { right: 0 }, { fraction: 0.4 }, { margin: 0.012 }, { right: 41 }, { left: 11 }]) {
    expect((await observe({ ...options, middle: 25 })).passed, JSON.stringify(options)).toBe(false);
  }
  expect((await observe({ left: 0, right: 0, middle: 90 }, 0)).passed).toBe(false);
  expect((await observe({ left: 0, right: 0 }, 0)).passed).toBe(true);
  expect((await observe({ left: 25, right: 25 }, 0)).passed).toBe(false);
  expect((await observe({ left: 25, right: 25, middle: 90 })).passed).toBe(false);
});

it("requires the original four readable words in addition to strong wallpaper color", async () => {
  expect(await observe({ left: 195, right: 180 }, 90)).toMatchObject({
    wallpaperVisible: true, textContrast: { QUARRY: 0, CEDAR: 0, GRANITE: 0, COBALT: 0 }, passed: false
  });
});
