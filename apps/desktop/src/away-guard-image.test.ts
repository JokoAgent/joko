import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { afterEach, beforeEach, expect, it } from "vitest";
import { AWAY_GUARD_SETTINGS_BYTES, prepareAwayGuardImage, readAwayGuardImage } from "./away-guard-image.js";
import { readDesktopSettingsJson, writeDesktopSettingsJson } from "./desktop-setup-files.js";

let directory: string;
beforeEach(async () => { directory = await mkdtemp(join(await realpath(tmpdir()), "joko-cover-")); });
afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

it("fits dense covers into the escaped overlay budget without relaxing the default private file limit", async () => {
  const path = join(directory, "selected.png");
  await writeFile(path, await sharp(randomBytes(2048 * 1024 * 3), { raw: { width: 2048, height: 1024, channels: 3 } }).png().toBuffer());
  const customImageDataUrl = await prepareAwayGuardImage(path);
  expect(encodeURIComponent(customImageDataUrl).length).toBeLessThanOrEqual(AWAY_GUARD_SETTINGS_BYTES - 4096);
  expect(customImageDataUrl.length).toBeGreaterThan(1024 * 1024);
  const target = join(directory, "guard.json");
  const record = { enabled: true, delaySeconds: 60, appearance: "custom", customImageDataUrl };
  await expect(writeDesktopSettingsJson(target, record)).rejects.toThrow();
  await writeDesktopSettingsJson(target, record, undefined, AWAY_GUARD_SETTINGS_BYTES);
  await expect(readDesktopSettingsJson(target)).rejects.toThrow();
  const saved = await readDesktopSettingsJson(target, AWAY_GUARD_SETTINGS_BYTES);
  expect(await readAwayGuardImage(saved)).toBe(customImageDataUrl);
  await writeDesktopSettingsJson(target, { enabled: true, delaySeconds: 60, appearance: "default" });
  expect(await readFile(target, "utf8")).not.toContain("data:");
}, 15_000);

it("rejects oversized sources and damaged frames even when the data URL and RIFF length look valid", async () => {
  const path = join(directory, "oversize.png");
  await writeFile(path, Buffer.alloc(20 * 1024 * 1024 + 1));
  await expect(prepareAwayGuardImage(path)).rejects.toThrow();
  const image = await sharp({ create: { width: 4, height: 2, channels: 3, background: "#123" } }).webp().toBuffer();
  const webp = image.subarray(0, 30);
  webp.writeUInt32LE(webp.length - 8, 4);
  webp.writeUInt32LE(webp.length - 20, 16);
  expect(await readAwayGuardImage({ customImageDataUrl: "data:image/webp;base64," + webp.toString("base64") })).toBeUndefined();
});
