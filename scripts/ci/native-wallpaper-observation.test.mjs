import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtemp, rm, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkoutWallpaperWords, observeRenderedWords, observeWallpaperFrame, observeWallpaperMotion, wallpaperTestWords, writeWallpaperTestImage } from "./native-wallpaper-observation.mjs";

const sharp = createRequire(new URL("../../apps/orchestrator/package.json", import.meta.url))("sharp");

test("tracks Ember across both margins while moving and returning to still", async () => {
  const frame = async (left, right = left, center = 0, width = 400) => {
    const height = 800, data = Buffer.alloc(width * height * 3);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      const side = x < width * 0.04 || x > width * 0.96;
      const offset = x < width / 2 ? left : right;
      const edge = height * 0.765 + (width / 2 - x) * 0.494 + offset;
      data.set(!side ? [center, 128, 128] : y < edge ? [222, 209, 195] : [204, 199, 193], (y * width + x) * 3);
    }
    return sharp(data, { raw: { width, height, channels: 3 } }).png().toBuffer();
  };
  const still = await frame(0), early = await frame(19), later = await frame(33);
  assert.equal((await observeWallpaperMotion(still, early, later, still)).passed, true);
  for (const sequence of [
    [still, early, early, still],
    [still, early, await frame(19, 19, 255), still],
    [still, early, await frame(19, 33), still],
    [still, early, later, later],
    [still, early, await frame(33, 33, 0, 390), still],
    [still, still, later, still]
  ]) assert.equal((await observeWallpaperMotion(...sequence)).passed, false);
});

test("requires every rendered HTML title word to have legible ink on the document canvas", async () => {
  const words = ["silver", "peak"].map((text, index) => ({ text, x: index * 64, y: 0, w: 60, h: 36 }));
  const render = async (second, ink = true) => {
    const data = Buffer.alloc(128 * 36 * 3, 255);
    for (let y = 0; y < 36; y++) {
      for (let x = 0; x < 128; x++) {
        const offset = (y * 128 + x) * 3;
        if (x >= 64) data.set(second, offset);
        if (ink && x % 8 < 2) data.fill(0, offset, offset + 3);
      }
    }
    return sharp(data, { raw: { width: 128, height: 36, channels: 3 } }).png().toBuffer();
  };
  const light = await render([255, 255, 255]);
  assert.equal((await observeRenderedWords(light, "Silver peak", words)).passed, true);
  assert.equal((await observeRenderedWords(light, "Silver stream", words)).passed, false);
  assert.equal((await observeRenderedWords(await render([21, 25, 29]), "Silver peak", words)).passed, false);
  assert.equal((await observeRenderedWords(await render([255, 255, 255], false), "Silver peak", words)).passed, false);
});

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

for (const width of [1080, 1206]) {
  test(`reads both exposed wallpaper margins around a full-height reading surface at width ${width}`, async () => {
    const { chroma, wallpaperVisible, passed } = await observe({ width, middle: 8 });
    assert.deepEqual(chroma, [25, 25]);
    assert.equal(wallpaperVisible, true);
    assert.equal(passed, true);
  });
}

test("rejects a missing side, an isolated patch, a thin edge and an incorrect level even with colored content", async () => {
  for (const options of [{ left: 0 }, { right: 0 }, { fraction: 0.4 }, { margin: 0.012 }, { right: 41 }, { left: 11 }]) {
    assert.equal((await observe({ ...options, middle: 25 })).passed, false, JSON.stringify(options));
  }
  assert.equal((await observe({ left: 0, right: 0, middle: 90 }, 0)).passed, false);
  assert.equal((await observe({ left: 0, right: 0 }, 0)).passed, true);
  assert.equal((await observe({ left: 25, right: 25 }, 0)).passed, false);
  assert.equal((await observe({ left: 25, right: 25, middle: 90 })).passed, false);
});

test("requires the original four readable words in addition to strong wallpaper color", async () => {
  const { wallpaperVisible, textContrast, passed } = await observe({ left: 195, right: 180 }, 90);
  assert.equal(wallpaperVisible, true);
  assert.deepEqual(textContrast, { QUARRY: 0, CEDAR: 0, GRANITE: 0, COBALT: 0 });
  assert.equal(passed, false);
});

test("requires both checkout words on the dark form and the original photo in both margins", async () => {
  const width = 300, height = 600;
  const frame = async (secondInk, right) => {
    const data = Buffer.alloc(width * height * 3);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      const ink = x % 8 < 2 ? (y < height / 2 ? 210 : secondInk) : 36;
      data.set(x < 15 ? [221, 12, 203] : x >= 285 && right ? [16, 212, 43] : [ink, ink, ink], (y * width + x) * 3);
    }
    return sharp(data, { raw: { width, height, channels: 3 } }).png().toBuffer();
  };
  const original = await frame(210, true), faint = await frame(60, true), missingMargin = await frame(210, false);
  for (const [name, terms] of Object.entries(checkoutWallpaperWords)) {
    const words = terms.map((text, i) => ({ text, bounds: [0.2, 0.3 + i * 0.3, 0.4, 0.06] }));
    const check = async (png, transcript) => (await observeWallpaperFrame(png, 90, true, transcript, undefined, terms)).passed;
    assert.equal(await check(original, words), true, name);
    assert.equal(await check(original, words.slice(1)), false, name);
    assert.equal(await check(faint, words), false, name);
    assert.equal(await check(missingMargin, words), false, name);
    assert.equal((await observeWallpaperFrame(original, 90, true, words)).passed, false, name);
  }
});

test("requires real picture detail on both sides, rejects tint alone and still checks all four words when blurred", async t => {
  const dir = await mkdtemp(join(tmpdir(), "joko-wallpaper-"));
  const path = join(dir, "bands.png");
  t.after(async () => { await rm(path, { force: true }); await rmdir(dir); });
  await writeWallpaperTestImage(path, true);
  const words = wallpaperTestWords.map((text, i) => ({ text, bounds: [0.2, 0.2 + i * 0.1, 0.4, 0.06] }));
  const frame = async (opacity, softened, flattenRight = false) => {
    const source = sharp(path);
    if (softened) source.blur(6);
    const pixels = await source.raw().toBuffer();
    for (let i = 0; i < pixels.length; i++) {
      const x = Math.floor(i / 3) % 300;
      const channel = flattenRight && x >= 285 ? [18, 232, 46][i % 3] : pixels[i];
      pixels[i] = x < 15 || x >= 285 ? Math.round(255 + (channel - 255) * opacity) : x % 8 < 2 ? 0 : 255;
    }
    return sharp(pixels, { raw: { width: 300, height: 600, channels: 3 } }).png().toBuffer();
  };
  const sharpFrame = await frame(0.9, false), blurred = await frame(0.2, true), tinted = await frame(0.2, false);
  assert.equal((await observeWallpaperFrame(sharpFrame, 90, false, words, "sharp")).passed, true);
  assert.equal((await observeWallpaperFrame(await frame(0.9, false, true), 90, false, words, "sharp")).passed, false);
  assert.equal((await observeWallpaperFrame(blurred, 90, false, words, "blurred")).passed, true);
  assert.equal((await observeWallpaperFrame(tinted, 90, false, words, "blurred")).passed, false);
  assert.equal((await observeWallpaperFrame(await frame(0.9, true), 90, false, words, "sharp")).passed, false);
  assert.equal((await observeWallpaperFrame(blurred, 90, false, words.slice(1), "blurred")).passed, false);
});
