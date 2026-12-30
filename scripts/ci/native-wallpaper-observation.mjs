import { writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const require = createRequire(new URL("../../apps/orchestrator/package.json", import.meta.url));
export const wallpaperTestWords = ["QUARRY", "CEDAR", "GRANITE", "COBALT"];

export async function writeWallpaperTestImage(path, bands = false) {
  const sharp = require("sharp");
  const width = 300, height = 600;
  const row = Buffer.alloc(width * 3), detail = Buffer.alloc(width * 3);
  for (let x = 0; x < width; x++) {
    row.set(x < width / 2 ? [242, 16, 222] : [18, 232, 46], x * 3);
    detail.set(x < width / 2 ? [190, 40, 180] : [44, 202, 70], x * 3);
  }
  await writeFile(path, await sharp(Buffer.concat(Array.from({ length: height }, (_, y) => bands && y % 6 >= 3 ? detail : row)),
    { raw: { width, height, channels: 3 } }).png().toBuffer());
}

const channelLinear = Array.from({ length: 256 }, (_, value) => {
  const srgb = value / 255;
  return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
});

function luminance(red, green, blue) {
  return 0.2126 * channelLinear[red] + 0.7152 * channelLinear[green] + 0.0722 * channelLinear[blue];
}

function contrast(data, width, height, word, dark) {
  const [x, y, w, h] = word.bounds;
  const left = Math.max(0, Math.floor(x * width)), top = Math.max(0, Math.floor(y * height));
  const right = Math.min(width, Math.ceil((x + w) * width)), bottom = Math.min(height, Math.ceil((y + h) * height));
  const colors = new Map(), pixels = [];
  for (let row = top; row < bottom; row++) {
    for (let column = left; column < right; column++) {
      const start = (row * width + column) * 3;
      const red = data[start], green = data[start + 1], blue = data[start + 2];
      const value = luminance(red, green, blue);
      pixels.push(value);
      const color = (red >> 2) << 12 | (green >> 2) << 6 | (blue >> 2);
      const frequency = colors.get(color);
      if (frequency) frequency.count++;
      else colors.set(color, { count: 1, value });
    }
  }
  const background = [...colors.values()].sort((a, b) => b.count - a.count)[0]?.value;
  if (pixels.length < 80 || background === undefined || (dark ? background > 0.24 : background < 0.55)) return 0;
  // Use several foreground pixels from the rendered glyphs, so one strong edge or a noisy pixel cannot satisfy AA.
  pixels.sort((a, b) => dark ? b - a : a - b);
  const ink = pixels[Math.floor(pixels.length * 0.08)];
  return (Math.max(ink, background) + 0.05) / (Math.min(ink, background) + 0.05);
}

export async function observeHtmlTitle(path, title, words) {
  const sharp = require("sharp");
  const { data, info: { width, height } } = await sharp(path, { limitInputPixels: 16_000_000 })
    .toColourspace("srgb").removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const terms = title.trim().toLowerCase().split(/\s+/u);
  const start = words.findIndex((_, i) => terms.every((term, offset) => words[i + offset]?.text === term));
  if (start < 0) return { passed: false, textContrast: [] };
  const textContrast = words.slice(start, start + terms.length).map(({ x, y, w, h }) => {
    const word = { bounds: [x / width, y / height, w / width, h / height] };
    return Math.max(contrast(data, width, height, word, false), contrast(data, width, height, word, true));
  });
  return { passed: textContrast.every(ratio => ratio >= 4.5), textContrast };
}

export async function observeWallpaperFrame(path, visibility, dark, words, detail) {
  const sharp = require("sharp");
  const { data, info: { width, height } } = await sharp(path, { limitInputPixels: 16_000_000 })
    .toColourspace("srgb").removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const expectedChroma = value => detail === "blurred" ? value >= 24 && value <= 52 : visibility === 0 ? value <= 12
    : visibility === 12 ? value >= 12 && value <= 40 : visibility === 90 && value >= 85;
  const hues = [[], []], margins = [[], []], differences = [[], []];
  // The Android photo has alternating three-pixel bands on both halves.
  // Sample a band apart after center-cover scaling, outside the reading card.
  const band = Math.round(3 * Math.max(width / 300, height / 600));
  function sample(x, y, side) {
    const i = (y * width + x) * 3;
    return ((data[i] + data[i + 2]) / 2 - data[i + 1]) * (side === 0 ? 1 : -1);
  }
  for (let y = Math.floor(height * 0.18); y < height * 0.78; y += 3) {
    for (let x = Math.floor(width * 0.035); x < width * 0.965; x += 3) {
      const side = x < width / 2 ? 0 : 1;
      hues[side].push(sample(x, y, side));
    }
    // A tall message and its status surfaces can cover the entire inner frame.
    // Sample the exposed canvas symmetrically, away from the screen edge.
    for (let x = Math.ceil(width * 0.01); x < width * 0.03; x += 3) {
      margins[0].push(sample(x, y, 0));
      margins[1].push(sample(width - 1 - x, y, 1));
      if (detail) {
        differences[0].push(Math.abs(sample(x, y, 0) - sample(x, y + band, 0)));
        differences[1].push(Math.abs(sample(width - 1 - x, y, 1) - sample(width - 1 - x, y + band, 1)));
      }
    }
  }
  function topChroma(values) {
    values.sort((a, b) => b - a);
    return values[Math.floor(values.length * 0.015)];
  }
  const innerChroma = hues.map(topChroma);
  const chroma = hues.map((values, side) => topChroma(values.concat(margins[side])));
  const marginCoverage = margins.map(values => values.filter(expectedChroma).length / values.length);
  // Keep the original inner upper bounds as well. A colored card or an
  // isolated stripe cannot stand in for the two halves of the selected photo.
  const wallpaperVisible = chroma.every(expectedChroma) && marginCoverage.every(fraction => fraction >= 2 / 3)
    && innerChroma.every(value => visibility === 90 || value <= (visibility === 0 ? 12 : 40));
  const textContrast = Object.fromEntries(wallpaperTestWords.map(term => {
    const word = words.find(entry => entry.text.toUpperCase() === term);
    return [term, word ? contrast(data, width, height, word, dark) : 0];
  }));
  const edges = detail ? differences.map(values => values.sort((a, b) => a - b)[Math.floor(values.length * 0.75)]) : undefined;
  const detailMatches = !edges || (visibility === 90 && edges.every(delta => detail === "blurred" ? delta <= 6 : delta >= 25));
  return { visibility, dark, chroma, innerChroma, marginCoverage, wallpaperVisible, textContrast, edges,
    passed: wallpaperVisible && detailMatches && (visibility !== 90 || Object.values(textContrast).every(ratio => ratio >= 4.5)) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [, , mode, path, ...options] = process.argv;
  const [visibility, theme, words, detail] = options;
  if (mode === "fixture" && path) await writeWallpaperTestImage(path, options[0] === "bands");
  else if (mode === "html-title" && path) {
    const [title, transcript] = options;
    process.stdout.write(JSON.stringify(await observeHtmlTitle(path, title, JSON.parse(transcript))));
  }
  else if (mode === "observe" && path && ["0", "12", "90"].includes(visibility) && ["light", "dark"].includes(theme) && words
    && (detail === undefined || detail === "sharp" || detail === "blurred" && theme === "light")) {
    process.stdout.write(JSON.stringify(await observeWallpaperFrame(path, Number(visibility), theme === "dark", JSON.parse(words), detail)));
  } else throw new Error("Expected a native wallpaper fixture or observation with its exact visibility and appearance.");
}
